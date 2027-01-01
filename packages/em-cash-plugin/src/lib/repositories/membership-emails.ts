import type { KVAccess } from "emdash";
import type { EmailTemplate } from "../lifecycle-templates.js";
import type { MembershipEmailKind } from "../membership-email-config.js";
import { readOfferConsent } from "./lifecycle-delivery.js";

/*
 * Membership emails in plugin KV: one claim per email per occurrence, and
 * the most recent sending problems for the status page.
 *
 * A claim is written with compare-and-set against "does not exist" before
 * an email is sent, so of any number of requests that decide to send the
 * same email for the same occurrence, exactly one gets to. A claim is kept
 * after a failed send: an email is sent at most once, never twice.
 *
 * Keys hold the email's kind, the Stripe subscription ID and the
 * occurrence (a date or a Stripe invoice ID). Values hold times only. No
 * address or name is stored here.
 */

const CLAIM_PREFIX = "emails:claim:";
const PROBLEMS_KEY = "emails:problems";
const HISTORY_KEY = "emails:delivery-history";
const TEMPLATE_PREFIX = "emails:template:";
const SIGN_IN_ATTEMPT_KEY = "emails:last-sign-in-attempt";
const PROBLEM_RETRIES = 3;

/** How many sending problems the status page keeps. */
export const MEMBERSHIP_EMAIL_PROBLEMS_KEPT = 10;

export interface MembershipEmailProblem {
	at: string;
	/** `member.joined`, `owner.ended`... */
	kind: string;
	/**
	 * What went wrong, without the recipient: an error's name
	 * (`TypeError`), or a fixed reason such as `no_site_url`.
	 */
	reason: string;
}

export interface EmailDelivery {
	at: string;
	kind: MembershipEmailKind;
	status: "accepted" | "retry" | "failed" | "skipped" | "unconfirmed";
	reason?: string;
	test?: boolean;
}

type MemberDelivery = Omit<EmailDelivery, "kind"> & { kind: MembershipEmailKind | "sign_in" };
interface MemberHistory { entries: MemberDelivery[]; erasedAt?: string }
const memberHistoryKey = (memberId: string) => "emails:member-history:" + memberId;

export interface MembershipEmailRepository {
	/**
	 * `locale` ("en" or omitted) reads the key a template was always stored
	 * under, so an edit made before locale support existed is read back the
	 * same way: "existing edits apply to English". Any other locale reads a
	 * key of its own, so editing the French wording never touches the
	 * English template.
	 */
	template(kind: MembershipEmailKind, locale?: string): Promise<{ value: EmailTemplate; revision: string } | null>;
	saveTemplate(kind: MembershipEmailKind, expectedRevision: string | null, template: EmailTemplate, locale?: string): Promise<boolean>;
	recordDelivery(entry: EmailDelivery, memberId?: string): Promise<void>;
	memberHistory(memberId: string): Promise<MemberDelivery[]>;
	clearMemberHistory(memberId: string, erasedAt: string): Promise<void>;
	history(): Promise<EmailDelivery[]>;
	offerConsent(email: string): ReturnType<typeof readOfferConsent>;
	/** True for exactly one caller per key. */
	claim(key: string, now: Date): Promise<boolean>;
	recordProblem(problem: MembershipEmailProblem): Promise<void>;
	/** Newest first. */
	listProblems(): Promise<MembershipEmailProblem[]>;
	recordSignInAttempt(attempt: SignInEmailAttempt, memberId?: string): Promise<void>;
	lastSignInAttempt(): Promise<SignInEmailAttempt | null>;
}

interface SignInEmailAttempt {
	at: string;
	/** Null when EmDash accepted the message. Inbox delivery is unknown. */
	errorName: string | null;
}

export function emailErrorName(error: unknown): string {
	return error instanceof Error && /^[A-Za-z]{1,60}$/.test(error.name) ? error.name : "Error";
}

function isProblem(value: unknown): value is MembershipEmailProblem {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.at === "string" &&
		typeof record.kind === "string" &&
		typeof record.reason === "string"
	);
}

export function createMembershipEmailRepository(kv: KVAccess): MembershipEmailRepository {
	async function updateMemberHistory(memberId: string, update: (previous: MemberHistory) => MemberHistory) {
		const key = memberHistoryKey(memberId);
		for (let retry = 0; retry < 10; retry++) {
			const stored = await kv.getVersioned<MemberHistory>(key);
			const previous = stored?.value ?? { entries: [] };
			const next = update(previous);
			if (next === previous || (await kv.compareAndSet(key, stored?.revision ?? null, next)).applied) return;
		}
		throw new Error("Member delivery history changed. Retry recording the outcome.");
	}
	function recordMemberDelivery(memberId: string, entry: MemberDelivery) {
		return updateMemberHistory(memberId, previous => previous.erasedAt && entry.at <= previous.erasedAt ? previous : {
			...previous, entries: [entry, ...previous.entries].sort((a, b) => b.at.localeCompare(a.at)).slice(0, 30),
		});
	}
	// "en" keeps the original key, so a template saved before locale support
	// existed is still found, and still means the English wording.
	const templateKey = (kind: MembershipEmailKind, locale?: string) =>
		!locale || locale === "en" ? TEMPLATE_PREFIX + kind : `${TEMPLATE_PREFIX}${kind}:${locale}`;
	return {
		template: (kind, locale) => kv.getVersioned<EmailTemplate>(templateKey(kind, locale)),
		async saveTemplate(kind, expectedRevision, template, locale) {
			return (await kv.compareAndSet(templateKey(kind, locale), expectedRevision, template)).applied;
		},
		offerConsent: (email) => readOfferConsent(kv, email),
		history: async () => (await kv.get<EmailDelivery[]>(HISTORY_KEY)) ?? [],
		memberHistory: async memberId => (await kv.get<MemberHistory>(memberHistoryKey(memberId)))?.entries ?? [],
		clearMemberHistory: (memberId, erasedAt) => updateMemberHistory(memberId, () => ({ entries: [], erasedAt })),
		async recordDelivery(entry, memberId) {
			if (memberId && !entry.test && entry.kind.startsWith("member.")) await recordMemberDelivery(memberId, entry);
			for (let attempt = 0; attempt < 6; attempt++) {
				const current = await kv.getVersioned<EmailDelivery[]>(HISTORY_KEY);
				const entries = [entry, ...(current?.value ?? [])].slice(0, 50);
				if ((await kv.compareAndSet(HISTORY_KEY, current?.revision ?? null, entries)).applied) return;
			}
		},
		async claim(key, now) {
			const result = await kv.compareAndSet(CLAIM_PREFIX + key, null, {
				claimedAt: now.toISOString(),
			});
			return result.applied;
		},

		async recordProblem(problem) {
			for (let attempt = 0; attempt < PROBLEM_RETRIES; attempt += 1) {
				const current = await kv.getVersioned<unknown>(PROBLEMS_KEY);
				const list = Array.isArray(current?.value) ? current.value.filter(isProblem) : [];
				const next = [problem, ...list].slice(0, MEMBERSHIP_EMAIL_PROBLEMS_KEPT);
				const write = await kv.compareAndSet(PROBLEMS_KEY, current?.revision ?? null, next);
				if (write.applied) return;
			}
		},

		async listProblems() {
			const value = await kv.get<unknown>(PROBLEMS_KEY);
			return Array.isArray(value) ? value.filter(isProblem) : [];
		},

		async recordSignInAttempt(attempt, memberId) {
			if (memberId) await recordMemberDelivery(memberId, { at: attempt.at, kind: "sign_in",
				status: attempt.errorName ? "unconfirmed" : "accepted", ...(attempt.errorName ? { reason: attempt.errorName } : {}) });
			for (let retry = 0; retry < PROBLEM_RETRIES; retry++) {
				const current = await kv.getVersioned<SignInEmailAttempt>(SIGN_IN_ATTEMPT_KEY);
				if (current && current.value.at > attempt.at) return;
				const result = await kv.compareAndSet(SIGN_IN_ATTEMPT_KEY, current?.revision ?? null, attempt);
				if (result.applied) return;
			}
		},

		lastSignInAttempt: () => kv.get<SignInEmailAttempt>(SIGN_IN_ATTEMPT_KEY),
	};
}
