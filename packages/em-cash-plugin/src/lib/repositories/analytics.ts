import type { StorageCollection } from "emdash";
import { ulid } from "emdash";

import type { AnalyticsEventRecord } from "../types.js";

export interface AnalyticsRepository {
	record(event: Omit<AnalyticsEventRecord, "id" | "createdAt">): Promise<void>;
	listRecent(limit: number): Promise<AnalyticsEventRecord[]>;
	listAll(): Promise<AnalyticsEventRecord[]>;
	listSince(sinceIso: string): Promise<AnalyticsEventRecord[]>;
}

export function createAnalyticsRepository(collection: StorageCollection<AnalyticsEventRecord>): AnalyticsRepository {
	async function queryAll(options?: Parameters<StorageCollection<AnalyticsEventRecord>["query"]>[0]) {
		const items: AnalyticsEventRecord[] = [];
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
		async record(event) {
			const record: AnalyticsEventRecord = {
				id: ulid(),
				createdAt: new Date().toISOString(),
				...event,
			};
			await collection.put(record.id, record);
		},

		async listRecent(limit) {
			const result = await collection.query({
				orderBy: { createdAt: "desc" },
				limit,
			});
			return result.items.map((item) => item.data);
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
	};
}
