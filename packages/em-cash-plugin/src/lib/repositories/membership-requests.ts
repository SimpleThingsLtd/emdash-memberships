import type { StorageCollection } from "emdash";

import { sha256Hex } from "../rate-limit.js";
import type { MembershipRequestRecord, RuleRecord } from "../types.js";

/*
 * Plans on request (decision: 0.7 "Plans on request, joinable free plans").
 * A reader's application is stored pending and grants nothing by itself; see
 * `services/membership-requests.ts` for what approving or rejecting one does.
 *
 * One pending (or approved) application per reader and plan: `idFor` is
 * deterministic, so applying twice for the same rule and address always
 * resolves to the same stored row instead of creating a second one, even
 * under a race (`createIfAbsent`'s compare-and-set has exactly one winner).
 */
export async function membershipRequestId(ruleId: string, emailKey: string): Promise<string> {
	return "req:" + (await sha256Hex(`${ruleId}\u0000${emailKey}`));
}

export interface MembershipRequestsRepository {
	/**
	 * Applies for `rule` on behalf of `emailKey`, or finds the reader already
	 * has a request for it. `applied` is false when nothing was written: an
	 * existing pending or approved request (idempotent; the reader never
	 * learns which) or a request a concurrent caller just created. A
	 * previously rejected request may be re-applied for, resetting it to
	 * pending under its same ID.
	 */
	apply(input: {
		rule: Pick<RuleRecord, "id" | "scopeType" | "scopeKey">;
		emailKey: string;
		answers: Record<string, string | boolean | string[]>;
		now: string;
	}): Promise<{ record: MembershipRequestRecord; applied: boolean }>;
	get(id: string): Promise<MembershipRequestRecord | null>;
	getVersioned(id: string): Promise<{ record: MembershipRequestRecord; revision: string } | null>;
	saveIfUnchanged(record: MembershipRequestRecord, revision: string): Promise<boolean>;
	/** Rule IDs this address has an undecided (pending) application for. */
	listPendingForEmail(emailKey: string): Promise<string[]>;
	listApprovedForEmail(emailKey: string): Promise<string[]>;
	/** A live approval for this address on this rule, if any. */
	findApproved(ruleId: string, emailKey: string): Promise<MembershipRequestRecord | null>;
	/** Pending applications, oldest first (first in, first reviewed), paged. */
	listPending(limit: number, cursor?: string): Promise<{ items: MembershipRequestRecord[]; cursor?: string }>;
	/**
	 * Every application this address has ever made, pending or decided, by
	 * ID. Erasure's own target-gathering: a request answers with the
	 * applicant's normalised email and any profile answers given, so it must
	 * be found (and removed) whether or not the reader otherwise has a
	 * reader record, an entitlement or anything else.
	 */
	listIdsForEmail(emailKey: string): Promise<string[]>;
}

export function createMembershipRequestsRepository(
	collection: StorageCollection<MembershipRequestRecord>,
): MembershipRequestsRepository {
	return {
		async apply(input) {
			const id = await membershipRequestId(input.rule.id, input.emailKey);
			const fresh: MembershipRequestRecord = {
				id,
				ruleId: input.rule.id,
				ruleScopeType: input.rule.scopeType,
				ruleScopeKey: input.rule.scopeKey,
				emailKey: input.emailKey,
				answers: input.answers,
				status: "pending",
				createdAt: input.now,
				updatedAt: input.now,
			};
			const created = await collection.compareAndSet(id, null, fresh);
			if (created.applied) return { record: fresh, applied: true };
			const existing = await collection.getVersioned(id);
			if (!existing) {
				// Deleted between the failed create and this read. Leave it be;
				// the reader sees the same fixed response either way.
				return { record: fresh, applied: false };
			}
			if (existing.value.status !== "rejected") {
				return { record: existing.value, applied: false };
			}
			const reapplied: MembershipRequestRecord = {
				...existing.value,
				answers: input.answers,
				status: "pending",
				createdAt: input.now,
				updatedAt: input.now,
				decidedAt: null,
				decidedBy: null,
				note: null,
			};
			const saved = await collection.compareAndSet(id, existing.revision, reapplied);
			return { record: saved.applied ? reapplied : existing.value, applied: saved.applied };
		},

		async get(id) {
			return (await collection.get(id)) ?? null;
		},

		async getVersioned(id) {
			const stored = await collection.getVersioned(id);
			return stored ? { record: stored.value, revision: stored.revision } : null;
		},

		async saveIfUnchanged(record, revision) {
			return (await collection.compareAndSet(record.id, revision, record)).applied;
		},

		async listPendingForEmail(emailKey) {
			const result = await collection.query({ where: { emailKey, status: "pending" }, limit: 100 });
			return result.items.map((item) => item.data.ruleId);
		},

		async listApprovedForEmail(emailKey) {
			const result = await collection.query({ where: { emailKey, status: "approved" }, limit: 100 });
			return result.items.map((item) => item.data.ruleId);
		},

		async findApproved(ruleId, emailKey) {
			const result = await collection.query({ where: { ruleId, emailKey, status: "approved" }, limit: 1 });
			return result.items[0]?.data ?? null;
		},

		async listPending(limit, cursor) {
			const page = await collection.query({ where: { status: "pending" }, orderBy: { createdAt: "asc" }, limit, cursor });
			return { items: page.items.map((item) => item.data), cursor: page.cursor ?? undefined };
		},

		async listIdsForEmail(emailKey) {
			const ids: string[] = [];
			let cursor: string | undefined;
			for (;;) {
				const page = await collection.query({ where: { emailKey }, cursor, limit: 100 });
				ids.push(...page.items.map((item) => item.id));
				if (!page.cursor) return ids;
				cursor = page.cursor;
			}
		},
	};
}
