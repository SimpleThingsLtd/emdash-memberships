import type { StorageCollection } from "emdash";
import { ulid } from "emdash";

import { isActiveEntitlement as isActive, matchActiveEntitlements, matchesWildcardScope } from "../entitlement-match.js";
export { isActiveEntitlement, matchActiveEntitlements } from "../entitlement-match.js";

import { stackGiftEntitlements } from "../gift-access.js";
import type { EntitlementRecord, SessionSubject } from "../types.js";

export interface EntitlementsRepository {
	/**
	 * What lets a session read one entry: the first active entitlement for
	 * exactly this content, and the first active one whose wildcard scope
	 * covers it. Subjects are tried in the order given (a session's newest
	 * first), and each subject's entitlements newest first. An entitlement
	 * counts only when its subject type and ID are both one of `subjects`,
	 * and never when it is held by an email. All of it comes from one paged
	 * query (`listForSubjects`).
	 */
	findActiveForSubjects(input: {
		subjects: readonly SessionSubject[];
		nowIso: string;
		contentId: string;
		collection: string;
		/** See `matchActiveEntitlements`: a second content ID an exact purchase may be held under. */
		alsoContentId?: string;
	}): Promise<{ exact: EntitlementRecord | null; wildcard: EntitlementRecord | null }>;
	/**
	 * Every entitlement held by any of these subjects (type and ID both
	 * match), newest first. One storage query per 100 rows, however many
	 * subjects: EmDash pages a query at 100 rows.
	 */
	listForSubjects(subjects: readonly SessionSubject[]): Promise<EntitlementRecord[]>;
	/** The exact-content match of `findActiveForSubjects`, by subject ID alone. */
	findActiveForContent(subjectIds: string[], contentId: string, nowIso: string): Promise<EntitlementRecord | null>;
	/** The wildcard match of `findActiveForSubjects`, by subject ID alone. */
	findActiveWildcard(input: {
		subjectIds: string[];
		nowIso: string;
		contentId: string;
		collection: string;
	}): Promise<EntitlementRecord | null>;
	findByPaymentRef(paymentRef: string): Promise<EntitlementRecord | null>;
	/** Entitlements held by one subject, newest first. */
	listForSubject(subjectId: string): Promise<EntitlementRecord[]>;
	create(input: Omit<EntitlementRecord, "id">): Promise<EntitlementRecord>;
	createOnceForPayment(
		input: Omit<EntitlementRecord, "id">,
	): Promise<{ record: EntitlementRecord; created: boolean }>;
	/**
	 * Changes the one entitlement that belongs to a payment reference.
	 * Subscriptions use this to move the expiry forward on renewal and to
	 * end access; refunds use it to revoke. Returns null when none exists.
	 */
	updateByPaymentRef(
		paymentRef: string,
		patch: Partial<
			Pick<EntitlementRecord, "status" | "expiresAt" | "amountUsd" | "subjectType" | "subjectId" | "ruleScopeType" | "ruleScopeKey">
		>,
	): Promise<EntitlementRecord | null>;
	/**
	 * Marks the entitlement for a payment reference refunded. `changed` is
	 * true for exactly one caller, however many race, so the refund is
	 * counted once. Returns null when no entitlement exists.
	 */
	markRefunded(
		paymentRef: string,
	): Promise<{ record: EntitlementRecord; changed: boolean } | null>;
	listRecent(limit: number): Promise<EntitlementRecord[]>;
	get(id: string): Promise<EntitlementRecord | null>;
	getMany(ids: string[]): Promise<Map<string, EntitlementRecord>>;
	getVersioned(id: string): Promise<{ record: EntitlementRecord; revision: string } | null>;
	saveIfUnchanged(record: EntitlementRecord, revision: string): Promise<boolean>;
	listImportGrants(batchId: string, cursor?: string): Promise<{ items: EntitlementRecord[]; cursor?: string }>;
	/** Writes a record under its own ID. Owner grants use this; payments do not. */
	put(record: EntitlementRecord): Promise<void>;
	/**
	 * Writes a record under its own ID only if no record has that ID. False
	 * when one does. Two requests creating the same record at once make one.
	 */
	createIfAbsent(record: EntitlementRecord): Promise<boolean>;
	/** Every owner grant, live or not, newest first. */
	listGrants(): Promise<EntitlementRecord[]>;
	listComplimentaryTeams(): Promise<EntitlementRecord[]>;
	listAll(): Promise<EntitlementRecord[]>;
	listGiftRecords(): Promise<EntitlementRecord[]>;
	listSince(sinceIso: string): Promise<EntitlementRecord[]>;
	/**
	 * One page of active entitlements expiring in `[from, through]`, either
	 * owner grants (`source: "grant"`, which covers team seats too) or gifts
	 * and founding offers (`giftKind`). One indexed query on `status` plus
	 * `expiresAt`, filtered server-side to the window; `source`/`giftKind`
	 * are checked again in memory in case storage ever matched loosely.
	 * Subscription-backed entitlements are never included here: their
	 * expiry mirrors the subscription record already covered by
	 * `SubscriptionsRepository.listEndingSoon`, and listing them here too
	 * would flag an ordinarily renewing membership as "ending soon". A
	 * suspended grant (`suspendedAt` set) is excluded too: it already gives
	 * no access (`isActiveEntitlement` in entitlement-match.ts returns
	 * false once suspended), so it is not "ending soon" — it has already
	 * ended, by the owner's own action, and `status` stays `"active"` only
	 * so a later resume can restore the original end date.
	 */
	listEndingSoon(
		input: { from: string; through: string; limit: number; cursor: string | null } & (
			| { source: "grant"; giftKinds?: never }
			| { giftKinds: readonly string[]; source?: never }
		),
	): Promise<{ records: EntitlementRecord[]; cursor: string | null }>;
}

/**
 * Whether an entitlement grants access now. One held by an email address
 * never does: Stripe does not verify the email typed at checkout, so access
 * is keyed to what was paid with (a Stripe customer or a wallet), or to an
 * address proved by an emailed link (`member`), instead. Refunded, expired
 * and revoked entitlements grant nothing.
 */
export function createEntitlementsRepository(collection: StorageCollection<EntitlementRecord>): EntitlementsRepository {
	async function queryAll(options?: Parameters<StorageCollection<EntitlementRecord>["query"]>[0]) {
		const items: EntitlementRecord[] = [];
		let cursor: string | undefined;

		do {
			const result = await collection.query({
				...options,
				limit: 1000,
				cursor,
			});
			items.push(...result.items.map((item) => item.data));
			cursor = result.cursor;
		} while (cursor);

		return items;
	}

	// Every entitlement a subject holds, newest first. Access checks read all
	// of them: a membership bought long ago must still be found behind any
	// number of later purchases.
	async function listForSubject(subjectId: string): Promise<EntitlementRecord[]> {
		return stackGiftEntitlements(await queryAll({
			where: { subjectId },
			orderBy: { createdAt: "desc" },
		}));
	}

	// Proved mailboxes can expand beyond the stored session's 25 subjects.
	// Keep each indexed query below D1's 100 bound parameters; every subject's
	// entitlements remain newest first within its own page of IDs.
	async function listForSubjectIds(subjectIds: readonly string[]): Promise<EntitlementRecord[]> {
		const unique = [...new Set(subjectIds)];
		const records: EntitlementRecord[] = [];
		for (let offset = 0; offset < unique.length; offset += 50) {
			records.push(...await queryAll({
				where: { subjectId: { in: unique.slice(offset, offset + 50) } },
				orderBy: { createdAt: "desc" },
			}));
		}
		return records;
	}

	/**
	 * The entitlements grouped by the subject they belong to, in the order
	 * the subjects are given, each group newest first. `key` says which
	 * subject an entitlement belongs to, or null for none of them.
	 */
	function bySubject<K>(
		entitlements: EntitlementRecord[],
		order: readonly K[],
		key: (entitlement: EntitlementRecord) => K | null,
	): EntitlementRecord[] {
		const groups = new Map<K, EntitlementRecord[]>(order.map((subject) => [subject, []]));
		for (const entitlement of entitlements) {
			const subject = key(entitlement);
			if (subject !== null) groups.get(subject)?.push(entitlement);
		}
		return [...groups.values()].flat();
	}

	const subjectKey = (subject: Pick<EntitlementRecord, "subjectType" | "subjectId">) =>
		`${subject.subjectType}\u0000${subject.subjectId}`;

	async function listForSubjects(subjects: readonly SessionSubject[]) {
		// An email is never a subject that reads anything (decision 13). The
		// session type already excludes it; this holds for whatever storage
		// returned, and `isActiveEntitlement` refuses an email-held entitlement too.
		const allowed = subjects.filter((subject) => (subject.subjectType as string) !== "email");
		const keys = [...new Set(allowed.map(subjectKey))];
		const found = await listForSubjectIds(allowed.map((subject) => subject.subjectId));
		const wanted = new Set(keys);
		// Checked again here: the query matched the ID only, and storage could
		// in principle match loosely.
		return stackGiftEntitlements(bySubject(found, keys, (entitlement) =>
			wanted.has(subjectKey(entitlement)) ? subjectKey(entitlement) : null,
		));
	}

	const exactMatch = (contentId: string, nowIso: string) => (entitlement: EntitlementRecord) =>
		entitlement.contentId === contentId && isActive(entitlement, nowIso);
	const wildcardMatch =
		(input: { nowIso: string; contentId: string; collection: string }) =>
		(entitlement: EntitlementRecord) =>
			isActive(entitlement, input.nowIso) &&
			matchesWildcardScope({
				entitlement,
				contentId: input.contentId,
				collection: input.collection,
			});

	async function inSubjectIdOrder(subjectIds: string[]) {
		const unique = [...new Set(subjectIds)];
		return bySubject(await listForSubjectIds(unique), unique, (entitlement) =>
			unique.includes(entitlement.subjectId) ? entitlement.subjectId : null,
		);
	}

	return {
		async findActiveForSubjects(input) {
			const held = await listForSubjects(input.subjects);
			return matchActiveEntitlements(held, input);
		},

		listForSubjects,

		async findActiveForContent(subjectIds, contentId, nowIso) {
			return (await inSubjectIdOrder(subjectIds)).find(exactMatch(contentId, nowIso)) ?? null;
		},

		async findActiveWildcard(input) {
			return (await inSubjectIdOrder(input.subjectIds)).find(wildcardMatch(input)) ?? null;
		},

		async findByPaymentRef(paymentRef) {
			const result = await collection.query({
				where: { paymentRef },
				orderBy: { createdAt: "desc" },
				limit: 1,
			});
			return result.items[0]?.data ?? null;
		},

		listForSubject,

		async create(input) {
			const record: EntitlementRecord = {
				id: ulid(),
				...input,
			};
			await collection.put(record.id, record);
			return record;
		},

		async createOnceForPayment(input) {
			const existing = await this.findByPaymentRef(input.paymentRef);
			if (existing) return { record: existing, created: false };
			const record: EntitlementRecord = {
				id: `payment:${input.paymentRef}`,
				...input,
			};
			const result = await collection.compareAndSet(record.id, null, record);
			if (result.applied) return { record, created: true };
			const raced = await collection.get(record.id);
			if (!raced) {
				throw new Error("Entitlement idempotency conflict could not be resolved.");
			}
			return { record: raced, created: false };
		},

		async updateByPaymentRef(paymentRef, patch) {
			const existing = await this.findByPaymentRef(paymentRef);
			if (!existing) return null;
			const record: EntitlementRecord = { ...existing, ...patch };
			await collection.put(existing.id, record);
			return record;
		},

		async markRefunded(paymentRef) {
			const found = await this.findByPaymentRef(paymentRef);
			if (!found) return null;
			// Compare-and-set, so two requests that both saw the entitlement
			// active cannot both report that they revoked it.
			for (let attempt = 0; attempt < 5; attempt += 1) {
				const versioned = await collection.getVersioned(found.id);
				if (!versioned) return null;
				if (versioned.value.status === "refunded") {
					return { record: versioned.value, changed: false };
				}
				const record: EntitlementRecord = { ...versioned.value, status: "refunded" };
				const result = await collection.compareAndSet(found.id, versioned.revision, record);
				if (result.applied) return { record, changed: true };
			}
			throw new Error("Entitlement refund conflict could not be resolved.");
		},

		async listRecent(limit) {
			const result = await collection.query({
				orderBy: { createdAt: "desc" },
				limit,
			});
			return result.items.map((item) => item.data);
		},

		async get(id) {
			return collection.get(id);
		},

		async getMany(ids) {
		return ids.length ? collection.getMany(ids) : new Map();
		},

		async getVersioned(id) {
			const stored = await collection.getVersioned(id);
			return stored ? { record: stored.value, revision: stored.revision } : null;
		},

		async saveIfUnchanged(record, revision) {
			return (await collection.compareAndSet(record.id, revision, record)).applied;
		},

		async listImportGrants(batchId, cursor) {
			const page = await collection.query({ where: { importBatchId: batchId, source: "grant" }, cursor, limit: 15 });
			return { items: page.items.map((item) => item.data), cursor: page.cursor ?? undefined };
		},

		async put(record) {
			await collection.put(record.id, record);
		},

		async createIfAbsent(record) {
			return (await collection.compareAndSet(record.id, null, record)).applied;
		},

		async listComplimentaryTeams() {
			return queryAll({ where: { teamManaged: true }, orderBy: { createdAt: "desc" } });
		},

		async listGrants() {
			return (await queryAll({
				where: { source: "grant" },
				orderBy: { createdAt: "desc" },
			})).filter((record) => !record.gift);
		},

		async listGiftRecords() {
			return queryAll({ where: { giftKind: { in: ["gift", "founding"] } }, orderBy: { createdAt: "desc" } });
		},

		async listAll() {
			return queryAll({
				orderBy: { createdAt: "desc" },
			});
		},

		async listSince(sinceIso) {
			return queryAll({
				where: {
					createdAt: {
						gte: sinceIso,
					},
				},
				orderBy: { createdAt: "desc" },
			});
		},

		async listEndingSoon(input) {
			const result = await collection.query({
				where: {
					status: "active",
					expiresAt: { gte: input.from, lte: input.through },
					...(input.source ? { source: input.source } : { giftKind: { in: [...input.giftKinds] } }),
				},
				limit: input.limit,
				...(input.cursor ? { cursor: input.cursor } : {}),
			});
			const records = result.items
				.map((item) => item.data)
				.filter((record) => record.status === "active" && Boolean(record.expiresAt) && !record.suspendedAt &&
					(input.source ? record.source === input.source : input.giftKinds.includes(record.giftKind ?? "")));
			return { records, cursor: result.cursor ?? null };
		},
	};
}
