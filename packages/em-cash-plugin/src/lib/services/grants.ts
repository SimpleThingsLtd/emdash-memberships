import { ulid } from "emdash";

import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { isActiveEntitlement } from "../repositories/entitlements.js";
import { isMembershipRule } from "../subscription-plans.js";
import {
	DAY_PASS_CONTENT_ID,
	GRANT_PAYMENT_REF_PREFIX,
	type EntitlementRecord,
	type RuleRecord,
} from "../types.js";

/*
 * Access the site owner gives by hand, with nothing in Stripe.
 *
 * A grant is an ordinary entitlement held by `member:<emailKey>`, so a reader
 * who proves that address by an emailed link reads exactly what the grant
 * covers, through the same access checks as a paid membership. It is never
 * a purchase: its amount is zero, its source is `grant`, and the business
 * figures leave it out of revenue.
 *
 * Only the admin route reaches these functions. EmDash authenticates it.
 */

export const GRANT_NOTE_MAX_LENGTH = 500;

export const GRANT_EMAIL_INVALID = "Enter a valid email address for the member.";
export const GRANT_RULE_INVALID = "Choose a membership plan to grant.";
export const GRANT_END_INVALID = "Use a valid end date, or leave it empty for no end date.";
export const GRANT_END_PAST = "The end date must be in the future.";
export const GRANT_NOTE_TOO_LONG = `Keep the note under ${GRANT_NOTE_MAX_LENGTH} characters.`;
export const REVOKE_NOT_A_GRANT =
	"Only access given by hand can be revoked here. A paid purchase is refunded or cancelled in Stripe.";
export const REVOKE_ALREADY = "That access was already revoked.";
export const GRANT_ALREADY_LIVE = "This member already has a live grant for this plan.";
const GRANT_CHANGED = "The grant changed. Try again.";

const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

/**
 * The end of access from the form. A date alone means access through the
 * end of that day (UTC). Empty means no end date.
 */
export function parseGrantEnd(
	value: unknown,
	now: Date,
): { ok: true; expiresAt: string | null } | { ok: false; error: string } {
	if (value === undefined || value === null) return { ok: true, expiresAt: null };
	if (typeof value !== "string") return { ok: false, error: GRANT_END_INVALID };
	const trimmed = value.trim();
	if (!trimmed) return { ok: true, expiresAt: null };
	const candidate = DATE_ONLY.test(trimmed) ? `${trimmed}T23:59:59.999Z` : trimmed;
	const parsed = new Date(candidate);
	if (!Number.isFinite(parsed.getTime())) return { ok: false, error: GRANT_END_INVALID };
	// "2026-02-31" parses as 3 March; refuse a date that is not the one typed.
	if (DATE_ONLY.test(trimmed) && parsed.toISOString().slice(0, 10) !== trimmed) {
		return { ok: false, error: GRANT_END_INVALID };
	}
	if (parsed.getTime() <= now.getTime()) return { ok: false, error: GRANT_END_PAST };
	return { ok: true, expiresAt: parsed.toISOString() };
}

/** Whether an entitlement is an owner grant. */
export function isGrant(entitlement: EntitlementRecord): boolean {
	return entitlement.source === "grant" && !entitlement.gift;
}

/** Whether an owner grant gives access now. */
export function isLiveGrant(entitlement: EntitlementRecord, nowIso: string): boolean {
	return (
		isGrant(entitlement) &&
		entitlement.subjectType === "member" &&
		isActiveEntitlement(entitlement, nowIso)
	);
}

export async function importedGrantFingerprint(record: EntitlementRecord): Promise<string> {
	const { importGrantOriginal: _original, ...data } = record;
	return sha256Hex(JSON.stringify(Object.entries(data).sort(([left], [right]) => left < right ? -1 : 1)));
}

export async function findLiveGrant(input: {
	repositories: EmCashRepositories;
	email: string;
	ruleId: string;
	now: Date;
}): Promise<EntitlementRecord | undefined> {
	const subjectId = memberSubjectId(input.email);
	const nowIso = input.now.toISOString();
	return (await input.repositories.entitlements.listForSubject(subjectId)).find(
		(record) => record.subjectId === subjectId && record.ruleId === input.ruleId && !record.compTime && !record.complimentaryTeam && isLiveGrant(record, nowIso),
	);
}

export type GrantResult =
	| { ok: true; record: EntitlementRecord; updated: boolean; revived?: boolean }
	| { ok: false; error: string };

/**
 * Gives `email` the membership a rule describes. Granting again for the
 * same address and rule while a grant is live updates that grant (its end
 * date and note) instead of adding a second one.
 *
 * `id` is for callers that may run the same grant twice at once (the
 * importer, from two admin tabs). A new grant is then created under that ID
 * with compare-and-set, so only one is created and the other request
 * updates it, as if it had found it live.
 */
async function writeGrant(input: {
	repositories: EmCashRepositories;
	email: unknown;
	ruleId: unknown;
	endsOn?: unknown;
	/** An operator command with its own stable ID can grant overlapping access. */
	distinct?: boolean;
	note?: unknown;
	/** The EmDash user ID of the admin granting it, when the route knows it. */
	grantedBy?: string | null;
	/** A fixed ID for a new grant. See above. */
	id?: string;
	/** Rehearsed import grants are create-only. The fixed ID is their idempotency key. */
	importBatchId?: string;
	importAppliedBy?: string;
	/** Budget plan recalculation separately from a bulk import request. */
	deferPlan?: boolean;
	/** Recheck imported access and the batch fence at the point of creation. */
	checkBeforeCreate?: (rule: RuleRecord) => Promise<string | null>;
	now?: Date;
}): Promise<GrantResult> {
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const emailKey = normalizeEmail(input.email);
	if (!emailKey) return { ok: false, error: GRANT_EMAIL_INVALID };
	const rule: RuleRecord | null =
		typeof input.ruleId === "string" && input.ruleId
			? await input.repositories.rules.get(input.ruleId)
			: null;
	if (!rule || rule.requiredPlanId || !isMembershipRule(rule)) return { ok: false, error: GRANT_RULE_INVALID };
	const end = parseGrantEnd(input.endsOn, now);
	const entitlements = input.repositories.entitlements;
	const importBatchId = input.importBatchId;
	if (importBatchId && !input.id) throw new Error("An import grant requires a fixed ID.");
	const matchesImport = (record: EntitlementRecord) =>
		record.source === "grant" && record.importBatchId === importBatchId &&
		record.subjectId === memberSubjectId(emailKey) && record.ruleId === rule.id;
	if (importBatchId) {
		const previous = await entitlements.get(input.id!);
		if (previous) {
			if (!matchesImport(previous)) throw new Error("The import grant ID is already in use.");
			return { ok: true, record: previous, updated: false };
		}
	}
	// A retry can find a completed import even after its original grant has expired.
	if (!end.ok) return end;
	const note = typeof input.note === "string" ? input.note.trim() : "";
	if (note.length > GRANT_NOTE_MAX_LENGTH) return { ok: false, error: GRANT_NOTE_TOO_LONG };

	const subjectId = memberSubjectId(emailKey);
	const captureStanding = () => {
		if (!input.deferPlan && !importBatchId) return input.repositories.refreshMemberPlans(emailKey, { baseline: true });
	};
	const existing = input.distinct ? undefined : await findLiveGrant({ repositories: input.repositories, email: emailKey, ruleId: rule.id, now });
	const shared = {
		ruleScopeType: rule.scopeType,
		ruleScopeKey: rule.scopeKey,
		ruleModel: rule.model,
		ruleId: rule.id,
		expiresAt: end.expiresAt,
		note: note || null,
		grantedBy: input.grantedBy ?? null,
		updatedAt: nowIso,
	};
	if (existing) {
		if (importBatchId) {
			if (existing.id === input.id && matchesImport(existing)) return { ok: true, record: existing, updated: false };
			return { ok: false, error: GRANT_ALREADY_LIVE };
		}
		const stored = await entitlements.getVersioned(existing.id);
		if (!stored || !isLiveGrant(stored.record, nowIso)) return { ok: false, error: GRANT_CHANGED };
		const record: EntitlementRecord = { ...stored.record, ...shared,
			...(stored.record.importBatchId ? { importGrantEdited: true } : {}),
		};
		await captureStanding();
		if (!(await entitlements.saveIfUnchanged(record, stored.revision))) return { ok: false, error: GRANT_CHANGED };
		return { ok: true, record, updated: true };
	}
	const id = input.id ?? ulid();
	const record: EntitlementRecord = {
		id,
		subjectType: "member",
		subjectId,
		contentId: DAY_PASS_CONTENT_ID,
		accessType: "subscription",
		source: "grant",
		status: "active",
		amountUsd: 0,
		paymentRef: `${GRANT_PAYMENT_REF_PREFIX}${id}`,
		createdAt: nowIso,
		...(importBatchId ? { importBatchId } : {}),
		...(input.importAppliedBy ? { importAppliedBy: input.importAppliedBy } : {}),
		...shared,
	};
	if (importBatchId) record.importGrantOriginal = await importedGrantFingerprint(record);
	const refusal = await input.checkBeforeCreate?.(rule);
	if (refusal) return { ok: false, error: refusal };
	await captureStanding();
	if (input.id === undefined) {
		await input.repositories.entitlements.put(record);
		return { ok: true, record, updated: false };
	}
	if (await input.repositories.entitlements.createIfAbsent(record)) {
		return { ok: true, record, updated: false };
	}
	// Another request created it a moment ago.
	const raced = await input.repositories.entitlements.get(id);
	if (!raced) throw new Error("The grant could not be created or found. Try again.");
	if (importBatchId) {
		if (!matchesImport(raced)) throw new Error("The import grant ID is already in use.");
		return { ok: true, record: raced, updated: false };
	}
	if (input.distinct) return raced.subjectId === subjectId && raced.ruleId === rule.id
		? { ok: true, record: raced, updated: false } : { ok: false, error: GRANT_CHANGED };
	if (raced.importBatchId) return { ok: false, error: GRANT_CHANGED };
	// The fixed ID already names a record, but it is not live: most often a
	// grant the member revoked themselves by leaving (`leaveFreePlan`), now
	// rejoined under the same deterministic ID. Reviving it (rather than
	// spreading `shared`, which carries no `status`, over the stale
	// `"revoked"` row) is what lets a reader rejoin a free plan they left.
	// A merely suspended grant (an administrator's action) is left exactly
	// as it is: suspension must not be something a reader can undo by rejoining.
	const revived = raced.status === "revoked";
	const updated: EntitlementRecord = revived
		? { ...raced, ...shared, status: "active", suspendedAt: null, suspendedBy: null }
		: { ...raced, ...shared };
	await input.repositories.entitlements.put(updated);
	return { ok: true, record: updated, updated: true, ...(revived ? { revived: true } : {}) };
}

export async function grantMembership(input: Parameters<typeof writeGrant>[0]): Promise<GrantResult> {
	const result = await writeGrant(input);
	if (result.ok) {
		const at = input.distinct ? result.record.createdAt : result.record.updatedAt;
		await input.repositories.memberEvent({ type: "member.granted", email: normalizeEmail(input.email),
			...((input.importBatchId || input.deferPlan) && { deferPlan: { kind: "grant" as const, id: result.record.id } }),
			actor: input.grantedBy, resource: result.record.id, occurrence: result.record.id + "/" + at, at });
	}
	return result;
}

/** Takes back an owner grant. A paid entitlement cannot be revoked here. */
export async function revokeGrant(input: {
	repositories: EmCashRepositories;
	id: unknown;
	actor?: string | null;
	now?: Date;
}): Promise<{ ok: true; record: EntitlementRecord } | { ok: false; error: string }> {
	const stored =
		typeof input.id === "string" && input.id
			? await input.repositories.entitlements.getVersioned(input.id)
			: null;
	if (!stored || !isGrant(stored.record)) return { ok: false, error: REVOKE_NOT_A_GRANT };
	const { record, revision } = stored;
	const email = emailKeyFromMemberSubjectId(record.subjectId);
	const recordRevoke = (row: EntitlementRecord) => input.repositories.memberEvent({ type: "member.revoked", email,
		actor: input.actor, resource: row.id, occurrence: row.id + "/" + row.updatedAt, at: row.updatedAt });
	if (record.status === "revoked") {
		if (record.updatedAt) await recordRevoke(record);
		return { ok: false, error: REVOKE_ALREADY };
	}
	if (email) await input.repositories.refreshMemberPlans(email, { baseline: true });
	const revoked: EntitlementRecord = {
		...record,
		status: "revoked",
		updatedAt: (input.now ?? new Date()).toISOString(),
	};
	if (!(await input.repositories.entitlements.saveIfUnchanged(revoked, revision))) return { ok: false, error: GRANT_CHANGED };
	await recordRevoke(revoked);
	return { ok: true, record: revoked };
}

export const SUSPEND_NOT_A_GRANT =
	"Only a complimentary or free grant can be suspended here. A paid purchase is cancelled in Stripe.";
export const SUSPEND_ALREADY = "That grant is already suspended.";
export const RESUME_NOT_SUSPENDED = "That grant is not suspended.";
const SUSPEND_CHANGED = "The grant changed. Try again.";

/**
 * Suspends a complimentary or free grant without losing its note, end date
 * or history: a paused state distinct from revoking it. A suspended grant
 * gives no access (`isActiveEntitlement` checks `suspendedAt`). Idempotent
 * under a double click or a race: a second caller that finds it already
 * suspended is told so rather than erroring.
 */
export async function suspendGrant(input: {
	repositories: EmCashRepositories;
	id: unknown;
	actor?: string | null;
	now?: Date;
}): Promise<{ ok: true; record: EntitlementRecord; already: boolean } | { ok: false; error: string }> {
	const stored =
		typeof input.id === "string" && input.id
			? await input.repositories.entitlements.getVersioned(input.id)
			: null;
	if (!stored || !isGrant(stored.record)) return { ok: false, error: SUSPEND_NOT_A_GRANT };
	const { record, revision } = stored;
	if (record.status === "revoked") return { ok: false, error: REVOKE_ALREADY };
	if (record.suspendedAt) return { ok: true, record, already: true };
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const suspended: EntitlementRecord = { ...record, suspendedAt: nowIso, suspendedBy: input.actor ?? null };
	if (!(await input.repositories.entitlements.saveIfUnchanged(suspended, revision))) return { ok: false, error: SUSPEND_CHANGED };
	const email = emailKeyFromMemberSubjectId(record.subjectId);
	if (email) await input.repositories.refreshMemberPlans(email, { baseline: true });
	await input.repositories.memberEvent({ type: "member.suspended", email, actor: input.actor,
		resource: suspended.id, occurrence: suspended.id + "/" + nowIso, at: nowIso });
	return { ok: true, record: suspended, already: false };
}

/** Resumes a suspended grant. Its note, end date and history are untouched. */
export async function resumeGrant(input: {
	repositories: EmCashRepositories;
	id: unknown;
	actor?: string | null;
	now?: Date;
}): Promise<{ ok: true; record: EntitlementRecord; already: boolean } | { ok: false; error: string }> {
	const stored =
		typeof input.id === "string" && input.id
			? await input.repositories.entitlements.getVersioned(input.id)
			: null;
	if (!stored || !isGrant(stored.record)) return { ok: false, error: SUSPEND_NOT_A_GRANT };
	const { record, revision } = stored;
	if (record.status === "revoked") return { ok: false, error: REVOKE_ALREADY };
	if (!record.suspendedAt) return { ok: true, record, already: true };
	const now = input.now ?? new Date();
	const resumed: EntitlementRecord = { ...record, suspendedAt: null, suspendedBy: null };
	if (!(await input.repositories.entitlements.saveIfUnchanged(resumed, revision))) return { ok: false, error: SUSPEND_CHANGED };
	const email = emailKeyFromMemberSubjectId(record.subjectId);
	if (email) await input.repositories.refreshMemberPlans(email, { baseline: true });
	await input.repositories.memberEvent({ type: "member.resumed", email, actor: input.actor,
		resource: resumed.id, occurrence: resumed.id + "/" + now.toISOString(), at: now.toISOString() });
	return { ok: true, record: resumed, already: false };
}

/** A grant as the owner's Members page shows it. The email is the point. */
export interface GrantRow {
	id: string;
	email: string;
	ruleId: string | null;
	scopeType: EntitlementRecord["ruleScopeType"] | null;
	scopeKey: string | null;
	expiresAt: string | null;
	status: "active" | "scheduled" | "ended" | "revoked" | "suspended";
	startsAt?: string;
	grantedBy?: string | null;
	note: string | null;
	createdAt: string;
}

export function toGrantRow(entitlement: EntitlementRecord, nowIso: string): GrantRow {
	return {
		id: entitlement.id,
		email: emailKeyFromMemberSubjectId(entitlement.subjectId) ?? entitlement.subjectId,
		ruleId: entitlement.ruleId ?? null,
		scopeType: entitlement.ruleScopeType ?? null,
		scopeKey: entitlement.ruleScopeKey ?? null,
		expiresAt: entitlement.expiresAt,
		...(entitlement.startsAt ? { startsAt: entitlement.startsAt, grantedBy: entitlement.grantedBy } : {}),
		status:
			entitlement.status === "revoked"
				? "revoked"
				: entitlement.suspendedAt
					? "suspended"
					: isLiveGrant(entitlement, nowIso)
						? "active"
						: entitlement.status === "active" && entitlement.startsAt && entitlement.startsAt > nowIso
							? "scheduled"
							: "ended",
		note: entitlement.note ?? null,
		createdAt: entitlement.createdAt,
	};
}

/** How many addresses hold a live grant now. Each counts once, however many plans. */
export function countGrantedMembers(grants: readonly EntitlementRecord[], nowIso: string): number {
	return new Set(
		grants.filter((grant) => isLiveGrant(grant, nowIso)).map((grant) => grant.subjectId),
	).size;
}
