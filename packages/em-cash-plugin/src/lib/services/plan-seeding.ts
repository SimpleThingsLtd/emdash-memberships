import type { EmCashRepositories } from "../repositories/index.js";
import type { PlanSeedMarker } from "../repositories/plan-seeds.js";
import { formatMoney, minimumCardCharge } from "../money.js";
import { findScopeConflict } from "../subscription-plans.js";
import type { EmCashConfig, RuleRecord, SeedPlan } from "../types.js";

/*
 * Membership plans from EM_CASH_SEED_PLANS (decision 28).
 *
 * Cost. This runs before every access check, so it must not cost a query per
 * plan on every request. The plans are seeded at most once per process: the
 * first request reads one KV value (the marker of plans already seeded) and,
 * when every configured plan is in it, does nothing more. Every later
 * request in the process makes no query at all. Only a plan not yet in the
 * marker costs anything: a read of its ID, a read of its scope and a
 * compare-and-set, once, plus one write of the marker.
 *
 * "Deleted stays deleted." A plan's ID goes into the marker once it has
 * existed as a rule, whether EmDash Memberships created it or found it there. An ID in
 * the marker is never created again, so a plan deleted in the admin does not
 * come back on the next request or the next deploy. A plan that existed is
 * never updated from config either: the admin owns it from then on.
 */

/** Configurations already seeded by this process, by their JSON. */
const seededInProcess = new Set<string>();
/** A seeding in progress, so requests arriving together share one. */
const seedingInProcess = new Map<string, Promise<void>>();

/** Forget what this process seeded, as a fresh process would. Tests only. */
export function resetPlanSeedingForTests(): void {
	seededInProcess.clear();
	seedingInProcess.clear();
}

function describeScope(plan: Pick<SeedPlan, "scopeType" | "scopeKey">): string {
	return plan.scopeType === "site" ? "the site" : `the ${plan.scopeKey} collection`;
}

/**
 * The rule a seeded plan becomes. `createdAt` is offset by the plan's
 * position in the list, by a millisecond each, so plans seeded together keep
 * the order the owner listed them in, and the first listed is the oldest:
 * the one that gates an entry when several share a scope.
 */
export function ruleFromSeedPlan(
	plan: SeedPlan,
	config: Pick<EmCashConfig, "defaultPreviewWords">,
	createdAt: string,
): RuleRecord {
	return {
		id: plan.id,
		scopeType: plan.scopeType,
		scopeKey: plan.scopeKey,
		model: "subscription",
		priceUsd: plan.price,
		previewMode: "truncate",
		previewWords: config.defaultPreviewWords,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		interval: plan.interval,
		yearlyPriceUsd: plan.yearlyPrice,
		trialDays: plan.trialDays,
		name: plan.name,
		...(plan.description ? { description: plan.description } : {}),
		createdAt,
		updatedAt: createdAt,
	};
}

async function seedPlans(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	now: Date;
}): Promise<void> {
	const { repositories, config } = input;
	const marker = await repositories.planSeeds.get();
	const seeded = new Set(marker?.seeded ?? []);
	const pending = config.seedPlans
		.map((plan, index) => ({ plan, index }))
		.filter(({ plan }) => !seeded.has(plan.id));
	if (pending.length === 0) return;

	const skipped: PlanSeedMarker["skipped"] = [];
	for (const { plan, index } of pending) {
		if (await repositories.rules.get(plan.id)) {
			// It exists: made in the admin, or seeded by a request that stopped
			// before it wrote the marker. Either way it is the admin's now.
			seeded.add(plan.id);
			continue;
		}
		// A price Stripe will not charge a card could never be paid for.
		const smallest = minimumCardCharge(config.currency);
		if (plan.price < smallest || (typeof plan.yearlyPrice === "number" && plan.yearlyPrice < smallest)) {
			skipped.push({
				id: plan.id,
				reason: `its price is below ${formatMoney(smallest, config.currency)}, the smallest amount Stripe will charge a card.`,
			});
			continue;
		}
		const conflict = findScopeConflict(
			{ id: plan.id, model: "subscription", scopeType: plan.scopeType },
			await repositories.rules.listByScope(plan.scopeType, plan.scopeKey),
		);
		if (conflict) {
			skipped.push({
				id: plan.id,
				reason: `${describeScope(plan)} already has a ${conflict.model} rule, and a membership cannot share a scope with a rule that is not a membership.`,
			});
			continue;
		}
		const createdAt = new Date(input.now.getTime() + index).toISOString();
		// Created only if the ID is still free, so two requests seeding at
		// once create it once. Either way it now exists.
		await repositories.rules.createIfAbsent(ruleFromSeedPlan(plan, config, createdAt));
		seeded.add(plan.id);
	}
	await repositories.planSeeds.save({
		seeded: [...seeded],
		skipped,
		updatedAt: input.now.toISOString(),
	});
}

/**
 * Creates the plans in EM_CASH_SEED_PLANS that have never existed, once per
 * process. Free when none are configured. A failure is logged and the next
 * request tries again. Access checks require successful initialization; the
 * admin can still display configuration diagnostics.
 */
export async function ensureSeededPlans(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	now?: Date;
	requireReady?: boolean;
}): Promise<void> {
	if (input.requireReady && input.config.seedPlansError) throw new Error("Membership plan configuration is unavailable.");
	if (input.config.seedPlans.length === 0) return;
	const key = JSON.stringify(input.config.seedPlans);
	if (seededInProcess.has(key)) return;
	let running = seedingInProcess.get(key);
	if (!running) {
		running = seedPlans({
			repositories: input.repositories,
			config: input.config,
			now: input.now ?? new Date(),
		})
			.then(() => {
				seededInProcess.add(key);
			})
			.catch((error: unknown) => {
				console.error(
					"EmDash Memberships could not create the plans in EM_CASH_SEED_PLANS. It will try again on the next request.",
					error instanceof Error ? error.message : error,
				);
				throw error;
			})
			.finally(() => {
				seedingInProcess.delete(key);
			});
		seedingInProcess.set(key, running);
	}
	try { await running; }
	catch (error) { if (input.requireReady) throw error; }
}

/**
 * The rules EmDash Memberships creates without the owner: the demo rules, and the plans
 * in EM_CASH_SEED_PLANS. Called before anything reads rules to decide access.
 */
export async function ensureConfiguredRules(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	nowIso: string;
	requireReady?: boolean;
}): Promise<void> {
	await input.repositories.rules.ensureDemoRules(input.config, input.nowIso);
	await ensureSeededPlans({
		repositories: input.repositories,
		config: input.config,
		now: new Date(input.nowIso),
		requireReady: input.requireReady,
	});
}

/**
 * Status-page warnings about EM_CASH_SEED_PLANS: why the value was refused,
 * or which plans could not be created and why. Plan IDs are shown (they
 * passed the ID pattern); the raw value never is. Reads one KV value, and
 * only when plans are configured.
 */
export async function seedPlanWarnings(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
}): Promise<string[]> {
	if (input.config.seedPlansError) return [input.config.seedPlansError];
	if (input.config.seedPlans.length === 0) return [];
	const marker = await input.repositories.planSeeds.get();
	const configured = new Set(input.config.seedPlans.map((plan) => plan.id));
	return (marker?.skipped ?? [])
		.filter((item) => configured.has(item.id))
		.map(
			(item) =>
				`The plan "${item.id}" from EM_CASH_SEED_PLANS was not created: ${item.reason} Put that right and EmDash Memberships tries again after the next restart.`,
		);
}
