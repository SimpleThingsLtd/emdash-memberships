import type { KVAccess } from "emdash";

import type { MeterWindowEntry } from "../types.js";

const METER_PREFIX = "meter:";

export interface MeterRepository {
	get(scopeKey: string, readerId: string): Promise<MeterWindowEntry[]>;
	save(scopeKey: string, readerId: string, entries: MeterWindowEntry[]): Promise<void>;
}

export function createMeterRepository(kv: KVAccess): MeterRepository {
	return {
		async get(scopeKey, readerId) {
			return (await kv.get<MeterWindowEntry[]>(`${METER_PREFIX}${scopeKey}:${readerId}`)) ?? [];
		},

		async save(scopeKey, readerId, entries) {
			await kv.set(`${METER_PREFIX}${scopeKey}:${readerId}`, entries);
		},
	};
}
