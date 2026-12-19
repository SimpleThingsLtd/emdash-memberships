import { PluginRouteError, type KVAccess } from "emdash";
import { memberSubjectId, normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { DAY_PASS_CONTENT_ID, GRANT_PAYMENT_REF_PREFIX, type EntitlementRecord, type RuleScopeType } from "../types.js";
import { isCapabilityPlan } from "./named-capabilities.js";
import { GRANT_NOTE_MAX_LENGTH } from "./grants.js";
import { withConcurrentMemberWrite } from "../member-tools/member-write.js";

const DAY_MS = 86_400_000;
const conflict = (message: string): never => { throw new PluginRouteError("COMP_TIME_CONFLICT", message, 409); };

interface Claim {
	id: string;
	digest: string;
	createdAt: string;
	ruleScopeType: RuleScopeType;
	ruleScopeKey: string;
	finished?: boolean;
}
interface Interval {
	id: string;
	startsAt: string;
	expiresAt: string;
}

/**
 * A global request key binds the intended grant. A separate CAS schedule
 * serializes intervals for the member and plan. The durable interval is
 * reserved before the entitlement row is created, so a retry after either
 * write cannot extend access again. The schedule stores dates and opaque
 * identifiers; the entitlement stores the reason, actor and mailbox.
 */
interface CompTimeInput {
	repositories: EmCashRepositories;
	kv: KVAccess;
	email: unknown;
	planId: string;
	days: number;
	key: string;
	reason: string;
	actor: string;
	now?: Date;
	review?: { at: string; scopeType: RuleScopeType; scopeKey: string };
}

export async function grantCompTime(input: CompTimeInput): Promise<EntitlementRecord> {
	const email = normalizeEmail(input.email);
	const reason = input.reason.trim();
	if (!email || !Number.isSafeInteger(input.days) || input.days < 1 || input.days > 3650 ||
		!input.key.trim() || input.key.length > 128 || !input.actor || !reason || reason.length > GRANT_NOTE_MAX_LENGTH) {
		throw new PluginRouteError("INVALID_COMP_TIME", "Enter a member email, a grant duration of 1–3650 days, an operation key and a reason up to 500 characters.", 400);
	}
	return withConcurrentMemberWrite(input.kv, email, async () => {
		const record = await reserveTime(input, email, reason);
		await input.repositories.memberEvent({ type: "member.granted", email, actor: input.actor, resource: record.id,
			occurrence: "comp-time/" + record.id, at: record.createdAt });
		return record;
	});
}

async function reserveTime(input: CompTimeInput, email: string, reason: string): Promise<EntitlementRecord> {
	const { repositories, kv, planId, actor, days } = input;
	const key = input.key.trim();
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const digest = await sha256Hex(JSON.stringify([email, planId, days, reason, actor]));
	const id = "comp-" + await sha256Hex(key);
	const claimKey = "membership:comp-claim:" + id;
	let claim = await kv.get<Claim>(claimKey);
	if (!claim) {
		const rule = await repositories.rules.get(planId);
		if (input.review && (!rule || !isCapabilityPlan(rule) || rule.scopeType !== input.review.scopeType || rule.scopeKey !== input.review.scopeKey)) {
			return conflict("The reviewed plan changed. Review the remaining recipients against the current plan.");
		}
		if (!rule || !isCapabilityPlan(rule)) throw new PluginRouteError("INVALID_PLAN", "Choose a saved membership plan.", 400);
		const next: Claim = { id, digest, createdAt: nowIso, ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey };
		const saved = await kv.compareAndSet(claimKey, null, next);
		claim = saved.applied ? next : await kv.get<Claim>(claimKey);
	}
	if (!claim || claim.digest !== digest) return conflict("This operation key was already used for a different grant.");
	const existing = await repositories.entitlements.get(id);
	if (existing) {
		if (!claim.finished) await kv.set(claimKey, { ...claim, finished: true });
		return existing;
	}
	if (claim.finished) return conflict("This grant was already completed and its record has been removed.");
	// The member-operations erasure fence survives deletion of entitlements.
	// An interrupted old command must not restore a deleted member's grant.
	const cutoff = await kv.get<string>("member-tools:erased-before:" + await sha256Hex(email));
	if (cutoff && (claim.createdAt <= cutoff || (input.review && input.review.at <= cutoff))) return conflict("This grant predates the member's account erasure. Start a new operation.");
	const scheduleKey = "membership:comp-schedule:" + await sha256Hex(JSON.stringify([email, planId]));
	const subjectId = memberSubjectId(email);
	let interval: Interval | undefined;
	for (let retry = 0; retry < 16; retry++) {
		const stored = await kv.getVersioned<Interval[]>(scheduleKey);
		const intervals = stored?.value ?? [];
		interval = intervals.find(entry => entry.id === id);
		if (interval) break;
		const rows = await repositories.entitlements.listForSubject(subjectId);
		// Reserve behind all finite live or scheduled grants for this plan
		// and any in-flight intervals. Revoked intervals no longer constrain
		// a new operation; existing booked intervals remain frozen.
		const revoked = new Set(rows.filter(row => row.status !== "active").map(row => row.id));
		const present = new Set(rows.map(row => row.id));
		// A removed completed grant (for example account erasure) cannot
		// delay a future reward to a newly created account.
		for (const entry of intervals) {
			if (present.has(entry.id) || entry.expiresAt <= claim.createdAt) continue;
			const prior = await kv.get<Claim>("membership:comp-claim:" + entry.id);
			if (prior?.finished || (prior && cutoff && prior.createdAt <= cutoff)) revoked.add(entry.id);
		}
		const ends = [
			...intervals.filter(entry => !revoked.has(entry.id)).map(entry => entry.expiresAt),
			...rows.filter(row => row.subjectType === "member" && row.ruleId === planId && row.source === "grant" &&
				row.status === "active" && !row.gift && !row.complimentaryTeam && row.expiresAt).map(row => row.expiresAt!),
		];
		const start = ends.reduce((latest, end) => end > latest ? end : latest, claim.createdAt);
		const proposed = { id, startsAt: start, expiresAt: new Date(Date.parse(start) + days * DAY_MS).toISOString() };
		const saved = await kv.compareAndSet(scheduleKey, stored?.revision ?? null, [...intervals, proposed]);
		if (saved.applied) { interval = proposed; break; }
	}
	if (!interval) return conflict("Another grant is being reserved. Retry the same operation key.");
	const record: EntitlementRecord = {
		id, subjectType: "member", subjectId, contentId: DAY_PASS_CONTENT_ID,
		ruleId: planId, ruleScopeType: claim.ruleScopeType, ruleScopeKey: claim.ruleScopeKey, ruleModel: "subscription",
		accessType: "subscription", source: "grant", status: "active", amountUsd: 0,
		paymentRef: GRANT_PAYMENT_REF_PREFIX + id, createdAt: claim.createdAt,
		startsAt: interval.startsAt, expiresAt: interval.expiresAt,
		note: reason, grantedBy: actor, compTime: true,
	};
	await repositories.refreshMemberPlans(email, { baseline: true });
	const created = await repositories.entitlements.createIfAbsent(record);
	const result = created ? record : await repositories.entitlements.get(id);
	if (!result) return conflict("The grant could not be confirmed. Retry the same operation key.");
	await kv.set(claimKey, { ...claim, finished: true });
	return result;
}
