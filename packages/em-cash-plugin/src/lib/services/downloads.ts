import { emailKeyFromMemberSubjectId } from "../email.js";
import type { KVAccess } from "emdash";
import { z } from "zod";
import { isSameSitePost } from "../http-origin.js";
import { RULE_ID_PATTERN } from "../content-locator.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { sha256Hex } from "../rate-limit.js";
import { DOWNLOAD_CATALOG, DOWNLOAD_USAGE } from "../repositories/site-state.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { CAPABILITY_NAME, canonicalPlanIds, capabilitiesForPlans, freeCapabilities } from "./named-capabilities.js";
import { teamEntitlements } from "./teams.js";
import { currentSession, expandVerifiedSessionSubjects } from "./reader-session.js";
import { isProtectionPlan } from "./protection-plan.js";

const RETRY_MS = 5 * 60_000;

export const downloadDefinitionSchema = z.object({
	id: z.string().regex(RULE_ID_PATTERN),
	objectKey: z.string().min(1).max(512).refine((key) => key.split("/").every((part) =>
		/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(part)), "Use a relative private storage key."),
	filename: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/),
	access: z.discriminatedUnion("kind", [
		z.object({ kind: z.literal("verified") }),
		z.object({ kind: z.literal("capability"), name: z.string().regex(CAPABILITY_NAME) }),
		z.object({ kind: z.literal("plan"), ruleId: z.string().regex(RULE_ID_PATTERN) }),
		z.object({ kind: z.literal("entitlement"), contentId: z.string().regex(/^[a-z][a-z0-9_-]*\/[a-z0-9][a-z0-9-]*$/) }),
	]),
	limit: z.number().int().positive().max(100000).optional(),
});
export type DownloadDefinition = z.infer<typeof downloadDefinitionSchema>;

export interface PrivateDownloadObject {
	body: ReadableStream<Uint8Array> | Blob;
	size?: number;
}

/** The adapter must read from a private store, outside EmDash media and public files. */
export interface PrivateDownloadStorage {
	get(key: string): Promise<PrivateDownloadObject | null>;
}

export function getDownload(kv: KVAccess, id: string): Promise<DownloadDefinition | null> {
	return kv.get<DownloadDefinition>(DOWNLOAD_CATALOG + id);
}

export async function listDownloads(kv: KVAccess): Promise<DownloadDefinition[]> {
	return (await kv.list(DOWNLOAD_CATALOG)).map(({ value }) => downloadDefinitionSchema.parse(value));
}

export async function saveDownload(kv: KVAccess, repositories: EmCashRepositories, definition: DownloadDefinition) {
	const parsed = downloadDefinitionSchema.parse(definition);
	if (parsed.access.kind === "plan") {
		const rule = await repositories.rules.get(parsed.access.ruleId);
		if (!rule || !isProtectionPlan(rule)) throw new Error("Choose an existing membership plan.");
	}
	await kv.set(DOWNLOAD_CATALOG + parsed.id, parsed);
}

export async function removeDownload(kv: KVAccess, id: string) {
	await kv.delete(DOWNLOAD_CATALOG + id);
}

interface DownloadReader {
	member: string;
	entryIds: Set<string>;
	planIds: Set<string>;
	capabilities: Set<string>;
}

/** Quotas belong to the verified mailbox whose holdings grant this file. */
async function downloadReaders(repositories: EmCashRepositories, kv: KVAccess, request: Request, now: Date): Promise<DownloadReader[]> {
	const session = await currentSession(repositories, request, now);
	const members = session?.session.subjects.filter(subject => subject.subjectType === "member") ?? [];
	return Promise.all(members.map(async member => {
		const subjects = await expandVerifiedSessionSubjects(repositories, [member]);
		const nowIso = now.toISOString();
		const held = [...await repositories.entitlements.listForSubjects(subjects), ...await teamEntitlements(repositories, subjects, nowIso)]
			.filter(item => isActiveEntitlement(item, nowIso));
		const allPlanIds = await canonicalPlanIds(repositories, held);
		const rules = await repositories.rules.getMany([...allPlanIds]);
		const planGrants = held.filter(item => item.contentId === "*");
		const fullPlanIds = planGrants.length === held.length ? allPlanIds : await canonicalPlanIds(repositories, planGrants);
		return {
			member: member.subjectId,
			entryIds: new Set(held.map(item => item.contentId)),
			planIds: new Set([...rules.values()].filter(rule => fullPlanIds.has(rule.id) && isProtectionPlan(rule)).map(rule => rule.id)),
			capabilities: capabilitiesForPlans(rules.values(), await freeCapabilities(kv)),
		};
	}));
}

function downloadOwner(readers: DownloadReader[], access: DownloadDefinition["access"]): string | undefined {
	return readers.find(reader => {
		switch (access.kind) {
			case "verified": return true;
			case "capability": return reader.capabilities.has(access.name);
			case "plan": return reader.planIds.has(access.ruleId);
			case "entitlement": return reader.entryIds.has(access.contentId);
		}
	})?.member;
}

interface Usage {
	count: number;
	recent: Record<string, number>;
}

async function downloadUsageKey(id: string, member: string): Promise<string> {
	return DOWNLOAD_USAGE + await sha256Hex(id + "\0" + member);
}

export interface ReaderDownload {
	id: string;
	filename: string;
	remaining: number | null;
}

export async function readerDownloads(repositories: EmCashRepositories, kv: KVAccess, request: Request, now = new Date()): Promise<ReaderDownload[]> {
	const definitions = await listDownloads(kv);
	if (!definitions.length) return [];
	const readers = await downloadReaders(repositories, kv, request, now);
	const result: ReaderDownload[] = [];
	for (const { id, filename, access, limit } of definitions) {
		const member = downloadOwner(readers, access);
		if (!member) continue;
		const usage = limit === undefined ? null : await kv.get<Usage>(await downloadUsageKey(id, member));
		result.push({ id, filename, remaining: limit === undefined ? null : Math.max(0, limit - (usage?.count ?? 0)) });
	}
	return result;
}

async function reserveDownload(kv: KVAccess, key: string, requestId: string, limit: number | undefined, now: number) {
	for (let attempt = 0; attempt < 12; attempt++) {
		const current = await kv.getVersioned<Usage>(key);
		const count = current?.value.count ?? 0;
		const recent = Object.fromEntries(Object.entries(current?.value.recent ?? {}).filter(([, until]) => until > now));
		if (Object.hasOwn(recent, requestId)) return { result: "retry" as const, until: recent[requestId] };
		if (limit !== undefined && count >= limit) return { result: "limit" as const };
		if (Object.keys(recent).length >= 256) return { result: "busy" as const };
		const next: Usage = { count: count + 1, recent: { ...recent, [requestId]: now + RETRY_MS } };
		if ((await kv.compareAndSet(key, current?.revision ?? null, next)).applied) return { result: "granted" as const, until: now + RETRY_MS };
	}
	return { result: "busy" as const };
}

const privateHeaders = {
	"cache-control": "private, no-store, max-age=0",
	"vary": "Cookie",
	"x-content-type-options": "nosniff",
	"x-robots-tag": "noindex, nofollow",
	"referrer-policy": "no-referrer",
};

function refusal(status: number, message: string) {
	return new Response(message, { status, headers: privateHeaders });
}

/** Every response is private. Obtain the object before reserving a use, then recheck access. */
export async function serveDownload(input: {
	repositories: EmCashRepositories;
	kv: KVAccess;
	storage: PrivateDownloadStorage;
	request: Request;
	id: string;
	requestId: string;
	now?: Date;
}): Promise<Response> {
	const { repositories, kv, request, id, requestId, storage } = input;
	if (request.method !== "POST") return new Response("Use POST to download.", { status: 405, headers: { ...privateHeaders, allow: "POST" } });
	if (!isSameSitePost(request)) return refusal(403, "Download unavailable.");
	if (!RULE_ID_PATTERN.test(id) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return refusal(400, "Invalid download request.");
	const audit = async (type: string, memberHash?: string) => repositories.analytics.record({
		type: `download_${type}`, contentId: `download:${id}`, method: "download", amountUsd: null,
		metadata: memberHash ? { downloadMemberHash: memberHash } : undefined,
	});
	try {
		const raw = await getDownload(kv, id);
		if (!raw) return refusal(404, "Download unavailable.");
		const definition = downloadDefinitionSchema.parse(raw);
		const member = downloadOwner(await downloadReaders(repositories, kv, request, input.now ?? new Date()), definition.access);
		if (!member) {
			await audit("denied");
			return refusal(403, "Download unavailable.");
		}
		const memberHash = await sha256Hex(member);
		const object = await storage.get(definition.objectKey);
		if (!object) return refusal(404, "Download unavailable.");
		const cancel = async () => { if (object.body instanceof ReadableStream) await object.body.cancel(); };
		try {
			// Admin edits or a refund while the object was being located must take effect.
			const current = await getDownload(kv, id);
			if (!current || JSON.stringify(current) !== JSON.stringify(raw) ||
				downloadOwner(await downloadReaders(repositories, kv, request, input.now ?? new Date()), definition.access) !== member) {
				await cancel();
				await audit("denied", memberHash);
				return refusal(403, "Download unavailable.");
			}
			const usageKey = await downloadUsageKey(id, member);
			const { result, until } = await reserveDownload(kv, usageKey, requestId, definition.limit, (input.now ?? new Date()).getTime());
			if (result === "busy" || result === "limit") {
				await cancel();
				await audit(result, memberHash);
				return refusal(result === "busy" ? 503 : 429, result === "busy" ? "Try again shortly." : "Download limit reached.");
			}
			await repositories.memberEvent({ type: "download.fetched", email: emailKeyFromMemberSubjectId(member), resource: id,
				occurrence: JSON.stringify([id, member, requestId, until]), at: new Date(until! - RETRY_MS).toISOString() });
			await audit(result, memberHash);
			return new Response(object.body, {
				headers: {
					...privateHeaders,
					"content-type": "application/octet-stream",
					"content-disposition": `attachment; filename="${definition.filename}"`,
					...(object.size === undefined ? {} : { "content-length": String(object.size) }),
				},
			});
		} catch (error) {
			await cancel();
			throw error;
		}
	} catch {
		return refusal(503, "Download unavailable. Try again shortly.");
	}
}
