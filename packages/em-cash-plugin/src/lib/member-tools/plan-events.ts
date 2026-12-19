import { type StorageCollection } from "emdash";
import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { canonicalPlanIds } from "../services/named-capabilities.js";
import { expandVerifiedSessionSubjects } from "../services/reader-session.js";
import { teamEntitlements } from "../services/teams.js";
import type { PlanChange, StoredEvent } from "./events.js";

export type PlanRefresh = { now?: Date; erased?: boolean; baseline?: boolean; checkAfterWrite?: boolean };
export interface MemberPlanState {
	email: string;
	plans: string[];
	nextCheck?: string;
	lastChangeAt?: string;
	unsettled?: boolean;
	pending?: { occurrence: string; at: string; change: PlanChange };
}
/** A member may hold overlapping plans through several subjects. Use the same access calculation as the reader. */
export async function refreshMemberPlans(store: StorageCollection<MemberPlanState>, repos: EmCashRepositories, email: string, { now = new Date(), erased = false, baseline = false, checkAfterWrite = false }: PlanRefresh = {}) {
	const id = await sha256Hex(email), at = now.toISOString();
	const followUp = checkAfterWrite ? new Date(+now + 60_000).toISOString() : undefined;
	for (let attempt = 0; attempt < 8; attempt++) {
		const prior = await store.getVersioned(id);
		if (baseline && prior) {
			// Ownership transfer removes the former owner's link to the team. Arm
			// their saved standing before that write so cron can repair a lost response.
			if (followUp && (!prior.value.nextCheck || prior.value.nextCheck > followUp) &&
				!(await store.compareAndSet(id, prior.revision, { ...prior.value, nextCheck: followUp })).applied) continue;
			return;
		}
		if (prior?.value.pending) {
			const { pending, unsettled, ...rest } = prior.value;
			await repos.memberEvent({ type: "member.plans_changed", email, occurrence: pending.occurrence, at: pending.at, planChange: pending.change });
			if (!(await store.compareAndSet(id, prior.revision, rest)).applied) continue;
			continue;
		}
		let plans: string[] = [], nextCheck: string | undefined;
		if (!erased) {
			const subjects = await expandVerifiedSessionSubjects(repos, [{ subjectType: "member", subjectId: memberSubjectId(email) }]);
			const held = [...await repos.entitlements.listForSubjects(subjects), ...await teamEntitlements(repos, subjects, at)];
			plans = [...await canonicalPlanIds(repos, held.filter(item => isActiveEntitlement(item, at)))].sort();
			nextCheck = held.filter(item => item.accessType === "subscription" && item.status === "active").flatMap(item => [item.startsAt, item.expiresAt])
				.filter((date): date is string => !!date && date > at).sort()[0];
		}
		if (followUp && (!nextCheck || nextCheck > followUp)) nextCheck = followUp;
		const before = prior?.value.plans ?? [];
		const changed = JSON.stringify(before) !== JSON.stringify(plans);
		if (!changed && erased && prior) {
			if (!(await store.compareAndDelete(id, prior.revision)).applied) continue;
			return;
		}
		// A persisted empty baseline distinguishes a first grant retry from
		// an existing paid member first encountered during an upgrade.
		const needsBaseline = baseline && !prior;
		if (!changed && !needsBaseline && prior?.value.nextCheck === nextCheck) return;
		const lastChangeAt = changed ? new Date(Math.max(+now, (prior?.value.lastChangeAt ? Date.parse(prior.value.lastChangeAt) : 0) + 1)).toISOString() : prior?.value.lastChangeAt;
		const next: MemberPlanState = { email, plans, nextCheck, lastChangeAt, ...(changed && !baseline && { unsettled: true, pending: {
			occurrence: id + "/" + crypto.randomUUID(), at: lastChangeAt!, change: { before, after: plans },
		} }) };
		if (!(await store.compareAndSet(id, prior?.revision ?? null, next)).applied) continue;
		if (!changed || baseline) return;
	}
	throw new Error("Member plans changed concurrently. Retry the event.");
}

export async function settleMemberPlans(store: StorageCollection<MemberPlanState>, repos: EmCashRepositories, events: StorageCollection<StoredEvent>, now = new Date()) {
	// Bulk imports and Stripe reconciliation already page within the host query budget.
	// Their event is the durable instruction to recalculate after the batch.
	let seatsRemaining = 5;
	const delayed = await events.query({ where: { planPending: true }, limit: 5 });
	for (const { id } of delayed.items) {
		const row = await events.getVersioned(id);
		if (!row?.value.planPending) continue;
		const { deferPlan, planPending, planDependents = [], ...event } = row.value;
		if (deferPlan) {
			const email = deferPlan.kind === "grant" ? emailKeyFromMemberSubjectId((await repos.entitlements.get(deferPlan.id))?.subjectId ?? "") : normalizeEmail((await repos.subscriptions.get(deferPlan.id))?.email);
			if (email && await sha256Hex(email) === event.memberId) await refreshMemberPlans(store, repos, email, { now });
		}
		// Revoking one team can change hundreds of seated members. Revisit only
		// known membership snapshots and keep the remaining IDs across cron runs.
		const batch = planDependents.slice(0, seatsRemaining);
		if (batch.length) {
			const members = await store.getMany(batch);
			for (const member of members.values()) await refreshMemberPlans(store, repos, member.email, { now });
			seatsRemaining -= batch.length;
		}
		const remaining = planDependents.slice(batch.length);
		await events.compareAndSet(id, row.revision, remaining.length ? { ...event, planPending: true, planDependents: remaining } : event);
		if (!seatsRemaining) break;
	}
	// Pending events also need recovery when there is no future start or expiration date.
	const pending = await store.query({ where: { unsettled: true }, limit: 5 });
	const due = await store.query({ where: { nextCheck: { gt: "", lte: now.toISOString() } }, orderBy: { nextCheck: "asc" }, limit: 10 });
	for (const email of new Set([...pending.items, ...due.items].map(r => r.data.email))) await refreshMemberPlans(store, repos, email, { now });
}
