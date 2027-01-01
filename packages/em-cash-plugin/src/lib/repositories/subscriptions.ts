import type { StorageCollection } from "emdash";

import type { SubscriptionRecord, SubscriptionStatus } from "../types.js";

export interface SubscriptionsRepository {
	get(id: string): Promise<SubscriptionRecord | null>;
	/** The records with these IDs, by ID; missing ones are left out. One query per 50 IDs. */
	getMany(ids: readonly string[]): Promise<Map<string, SubscriptionRecord>>;
	/** The record plus the revision to pass to `saveIfUnchanged`. */
	getVersioned(id: string): Promise<{ record: SubscriptionRecord; revision: string } | null>;
	/** The stored revision alone, or null when there is no record. */
	getRevision(id: string): Promise<string | null>;
	/** Stores the record under its Stripe subscription ID, replacing any earlier copy. */
	upsert(record: SubscriptionRecord): Promise<SubscriptionRecord>;
	/**
	 * Stores the record only if nobody else has written it since it was read.
	 * Pass `null` as the revision when the record should not exist yet.
	 * Returns the new revision when the record was stored, or null when
	 * another write got there first. Two webhook deliveries racing each other
	 * use this so only one of them records a renewal.
	 */
	saveIfUnchanged(
		record: SubscriptionRecord,
		expectedRevision: string | null,
	): Promise<string | null>;
	listByCustomer(stripeCustomerId: string): Promise<SubscriptionRecord[]>;
	listByEmail(email: string): Promise<SubscriptionRecord[]>;
	/** Billing records for owned customers, one paged query per 50 customer IDs. */
	listByCustomers(stripeCustomerIds: readonly string[]): Promise<SubscriptionRecord[]>;
	listRecent(limit: number): Promise<SubscriptionRecord[]>;
	listAll(): Promise<SubscriptionRecord[]>;
	listTeams(): Promise<SubscriptionRecord[]>;
	/**
	 * One page of the records the Restrict Content Pro importer adopted, in
	 * storage order. One query. Pass the returned cursor to get the next
	 * page; it is null after the last.
	 */
	listImported(input: {
		limit: number;
		cursor: string | null;
	}): Promise<{ records: SubscriptionRecord[]; cursor: string | null }>;
	/**
	 * One page of records with one of these statuses, in storage order. One
	 * indexed query on `status`; the `members_expiring` MCP tool and the
	 * "Ending soon" admin panel filter the page to a date window in memory.
	 */
	listEndingSoon(input: {
		statuses: readonly SubscriptionStatus[];
		limit: number;
		cursor: string | null;
	}): Promise<{ records: SubscriptionRecord[]; cursor: string | null }>;
}

export function createSubscriptionsRepository(
	collection: StorageCollection<SubscriptionRecord>,
): SubscriptionsRepository {
	async function queryAll(
		options?: Parameters<StorageCollection<SubscriptionRecord>["query"]>[0],
	) {
		const items: SubscriptionRecord[] = [];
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

	return {
		async get(id) {
			return (await collection.get(id)) ?? null;
		},

		async getMany(ids) {
			const unique = [...new Set(ids)];
			if (unique.length === 0) return new Map();
			return collection.getMany(unique);
		},

		async getVersioned(id) {
			const versioned = await collection.getVersioned(id);
			return versioned ? { record: versioned.value, revision: versioned.revision } : null;
		},

		async getRevision(id) {
			return (await collection.getVersioned(id))?.revision ?? null;
		},

		async upsert(record) {
			await collection.put(record.id, record);
			return record;
		},

		async saveIfUnchanged(record, expectedRevision) {
			const result = await collection.compareAndSet(record.id, expectedRevision, record);
			return result.applied ? result.revision : null;
		},

		async listByCustomer(stripeCustomerId) {
			return queryAll({
				where: { stripeCustomerId },
				orderBy: { updatedAt: "desc" },
			});
		},

		async listByEmail(email) {
			return queryAll({ where: { email } });
		},

		async listByCustomers(stripeCustomerIds) {
			const ids = [...new Set(stripeCustomerIds)];
			const records: SubscriptionRecord[] = [];
			for (let offset = 0; offset < ids.length; offset += 50) {
				records.push(...await queryAll({
					where: { stripeCustomerId: { in: ids.slice(offset, offset + 50) } },
					orderBy: { updatedAt: "desc" },
				}));
			}
			return records;
		},

		async listRecent(limit) {
			const result = await collection.query({
				orderBy: { updatedAt: "desc" },
				limit,
			});
			return result.items.map((item) => item.data);
		},

		async listTeams() {
			return queryAll({ where: { teamManaged: true } });
		},
		async listAll() {
			return queryAll({
				orderBy: { updatedAt: "desc" },
			});
		},

		async listImported({ limit, cursor }) {
			const result = await collection.query({
				where: { importSource: "restrict-content-pro" },
				limit,
				...(cursor ? { cursor } : {}),
			});
			return {
				// Checked again in case storage ever matched loosely.
				records: result.items
					.map((item) => item.data)
					.filter((record) => record.importSource === "restrict-content-pro"),
				cursor: result.cursor ?? null,
			};
		},

		async listEndingSoon({ statuses, limit, cursor }) {
			const result = await collection.query({
				where: { status: { in: [...statuses] } },
				limit,
				...(cursor ? { cursor } : {}),
			});
			return {
				records: result.items
					.map((item) => item.data)
					.filter((record) => (statuses as readonly string[]).includes(record.status)),
				cursor: result.cursor ?? null,
			};
		},
	};
}
