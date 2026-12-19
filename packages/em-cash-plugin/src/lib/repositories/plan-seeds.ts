import type { KVAccess } from "emdash";

const PLAN_SEEDS_KEY = "plan-seeds";

/**
 * What EmDash Memberships remembers about the plans in EM_CASH_SEED_PLANS, in one KV
 * value. `seeded` lists every plan ID that has existed as a rule: created
 * from config, or found already there. A listed ID is never created again,
 * so a plan the owner deleted in the admin stays deleted. `skipped` is the
 * last attempt's list of plans that could not be created, for the status
 * page; they are tried again by the next process.
 */
export interface PlanSeedMarker {
	seeded: string[];
	skipped: Array<{ id: string; reason: string }>;
	updatedAt: string;
}

export interface PlanSeedsRepository {
	get(): Promise<PlanSeedMarker | null>;
	save(marker: PlanSeedMarker): Promise<void>;
}

function isMarker(value: unknown): value is PlanSeedMarker {
	return (
		typeof value === "object" &&
		value !== null &&
		Array.isArray((value as PlanSeedMarker).seeded) &&
		Array.isArray((value as PlanSeedMarker).skipped)
	);
}

export function createPlanSeedsRepository(kv: KVAccess): PlanSeedsRepository {
	return {
		async get() {
			const value = await kv.get<unknown>(PLAN_SEEDS_KEY);
			return isMarker(value) ? value : null;
		},
		async save(marker) {
			await kv.set(PLAN_SEEDS_KEY, marker);
		},
	};
}
