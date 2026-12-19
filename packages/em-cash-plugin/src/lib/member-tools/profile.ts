import { PluginRouteError, type KVAccess } from "emdash";
import { z } from "zod";
import { sha256Hex } from "../rate-limit.js";

const fieldKey = z.string().regex(/^[a-z][a-z0-9_]{0,39}$/).refine((value) => !Object.hasOwn(Object.prototype, value));
export const questionSchema = z.object({
	key: fieldKey, label: z.string().trim().min(1).max(120),
	type: z.enum(["text", "textarea", "url", "select", "multiselect", "checkbox"]),
	required: z.boolean(), atSignup: z.boolean(), options: z.array(z.string().trim().min(1).max(100)).max(30).default([]),
}).strict().refine((q) => !["select", "multiselect"].includes(q.type) || (q.options.length > 0 && new Set(q.options).size === q.options.length),
	"Choice questions need distinct options.");
export const questionsSchema = z.array(questionSchema).max(24).refine((qs) => new Set(qs.map((q) => q.key)).size === qs.length, "Question keys must be unique.");
export type Question = z.infer<typeof questionSchema>;
export type Answers = Record<string, string | boolean | string[]>;
const QUESTIONS = "member-tools:questions";
const profileKey = async (email: string) => "member-tools:profile:" + await sha256Hex(email);

export async function readQuestions(kv: KVAccess) {
	const stored = await kv.getVersioned<Question[]>(QUESTIONS);
	return { questions: stored?.value ?? [], revision: stored?.revision ?? null };
}

export async function saveQuestions(kv: KVAccess, questions: Question[], revision: string | null) {
	if (!(await kv.compareAndSet(QUESTIONS, revision, questionsSchema.parse(questions))).applied) {
		throw new PluginRouteError("CONFLICT", "The questions changed. Reload before saving.", 409);
	}
}

function invalid(field: Question): never {
	throw new PluginRouteError("INVALID_ANSWER", "Check the answer to “" + field.label + "”.", 400);
}

export function validateAnswers(questions: Question[], input: Record<string, unknown>, requireAll: boolean): Answers {
	const answers: Answers = {};
	for (const field of questions) {
		const raw = input[field.key];
		if (raw === undefined || raw === "" || raw === null || (Array.isArray(raw) && !raw.length)) {
			if (requireAll && field.required) invalid(field);
			continue;
		}
		if (field.type === "checkbox") {
			if (![true, false, "true", "false", "yes", "no", "on", "off", "1", "0"].includes(raw as string)) invalid(field);
			answers[field.key] = [true, "true", "yes", "on", "1"].includes(raw as string);
		} else if (field.type === "multiselect") {
			const choices = Array.isArray(raw) ? raw : typeof raw === "string" ? raw.split(";").map((v) => v.trim()) : [];
			if (!choices.length || choices.length > field.options.length || choices.some((v) => typeof v !== "string" || !field.options.includes(v))) invalid(field);
			answers[field.key] = [...new Set(choices)];
		} else {
			if (typeof raw !== "string" || !raw.trim() || raw.length > (field.type === "textarea" ? 1500 : 300)) invalid(field);
			const value = raw.trim();
			if (field.type === "url" && !/^https?:\/\//i.test(value)) invalid(field);
			if (field.type === "url" && !URL.canParse(value)) invalid(field);
			if (field.type === "select" && !field.options.includes(value)) invalid(field);
			answers[field.key] = value;
		}
	}
	return answers;
}

export async function readAnswers(kv: KVAccess, email: string): Promise<Answers> {
	return await kv.get<Answers>(await profileKey(email)) ?? {};
}

export async function saveAnswers(kv: KVAccess, email: string, values: Answers, options: { fillOnly?: boolean; replaceKeys?: string[] } = {}) {
	const key = await profileKey(email);
	for (let attempt = 0; attempt < 5; attempt++) {
		const stored = await kv.getVersioned<Answers>(key);
		const previous = stored?.value ?? {};
		const retained = Object.fromEntries(Object.entries(previous).filter(([name]) => !options.replaceKeys?.includes(name)));
		const next = options.fillOnly ? { ...values, ...previous } : { ...retained, ...values };
		if (JSON.stringify(previous) === JSON.stringify(next)) return stored?.revision ?? null;
		const saved = await kv.compareAndSet(key, stored?.revision ?? null, next);
		if (saved.applied) return saved.revision;
	}
	throw new PluginRouteError("CONFLICT", "The profile changed. Try again.", 409);
}

export async function eraseAnswers(kv: KVAccess, email: string) {
	await kv.delete(await profileKey(email));
}
