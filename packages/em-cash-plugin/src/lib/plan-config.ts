import type { SeedPlan } from "./types.js";

/*
 * Plan names, descriptions and EM_CASH_SEED_PLANS.
 *
 * This module has no runtime imports on purpose, so a script can load it
 * straight from source under Node's type stripping, which cannot follow the
 * `.js` import paths the rest of the plugin uses.
 */

/** The longest plan name kept, in characters. */
export const PLAN_NAME_MAX_LENGTH = 80;
/** The longest plan description kept, in characters. */
export const PLAN_DESCRIPTION_MAX_LENGTH = 300;
/** The most plans EM_CASH_SEED_PLANS may hold, which bounds the one-off cost of seeding them. */
export const SEED_PLANS_MAX = 20;

/**
 * Same as RULE_ID_PATTERN in content-locator.ts (a test keeps them equal).
 * A seeded plan's ID must be one the plan checkout route accepts.
 */
const SEED_PLAN_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
/** Same as COLLECTION_SLUG_PATTERN in content-locator.ts (a test keeps them equal). */
const SEED_COLLECTION_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/*
 * Control characters (C0, DEL, C1), the Unicode line and paragraph
 * separators, and the bidirectional embedding, override and isolate marks,
 * which could make a name read differently from what it holds.
 */
const UNSAFE_TEXT = /[\u0000-\u001F\u007F-\u009F\u2028\u2029\u202A-\u202E\u2066-\u2069]/g;

/**
 * Owner-written plan text as it is stored: unsafe characters become spaces,
 * runs of whitespace become one space, and the ends are trimmed. Longer text
 * is cut to `maxLength` characters (code points, so no character is split).
 * Anything that is not a string, or nothing left after cleaning, is
 * undefined: "not set".
 */
export function cleanPlanText(value: unknown, maxLength: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const text = value.replace(UNSAFE_TEXT, " ").replace(/\s+/g, " ").trim();
	if (!text) return undefined;
	const characters = Array.from(text);
	if (characters.length <= maxLength) return text;
	return characters.slice(0, maxLength).join("").trimEnd();
}

/** A positive amount with at most two decimal places, below Stripe's ceiling. */
function isPlanAmount(value: unknown): value is number {
	return (
		typeof value === "number" &&
		Number.isFinite(value) &&
		value > 0 &&
		value <= 999_999.99 &&
		Math.abs(value * 100 - Math.round(value * 100)) < 1e-9
	);
}

const SEED_PLAN_KEYS = new Set([
	"id",
	"name",
	"description",
	"scopeType",
	"scopeKey",
	"price",
	"interval",
	"yearlyPrice",
	"trialDays",
]);

export interface SeedPlansParseResult {
	plans: SeedPlan[];
	/** Why the value was refused. It names a position and a field, never the value. */
	error: string | null;
}

function refuse(reason: string): SeedPlansParseResult {
	return {
		plans: [],
		error: `EM_CASH_SEED_PLANS was not used, so no plans were created from it: ${reason}`,
	};
}

/**
 * Reads EM_CASH_SEED_PLANS: a JSON array of membership plans. All or
 * nothing: one bad plan refuses the whole value, so a typo never seeds half
 * a price list. Unknown keys are refused too. The reason given never
 * repeats the value, which may have been pasted from somewhere private.
 */
export function parseSeedPlans(raw: string | undefined): SeedPlansParseResult {
	const text = raw?.trim() ?? "";
	if (!text) return { plans: [], error: null };
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch {
		return refuse("it is not valid JSON.");
	}
	if (!Array.isArray(parsed)) return refuse("it must be a JSON array of plans.");
	if (parsed.length > SEED_PLANS_MAX) {
		return refuse(`it may hold at most ${SEED_PLANS_MAX} plans.`);
	}
	const plans: SeedPlan[] = [];
	const ids = new Set<string>();
	for (const [index, item] of parsed.entries()) {
		const at = `plans[${index}]`;
		if (!item || typeof item !== "object" || Array.isArray(item)) {
			return refuse(`${at} must be an object.`);
		}
		const entry = item as Record<string, unknown>;
		const unknownKey = Object.keys(entry).find((key) => !SEED_PLAN_KEYS.has(key));
		if (unknownKey !== undefined) {
			// The key is not echoed either: it is part of the value.
			return refuse(`${at} has a field EmDash Memberships does not know.`);
		}
		if (typeof entry.id !== "string" || !SEED_PLAN_ID_PATTERN.test(entry.id)) {
			return refuse(`${at}.id must be 1 to 128 letters, digits, hyphens or underscores.`);
		}
		if (ids.has(entry.id)) return refuse(`${at}.id is used by an earlier plan.`);
		ids.add(entry.id);

		if (typeof entry.name !== "string") return refuse(`${at}.name is required.`);
		const name = cleanPlanText(entry.name, Number.POSITIVE_INFINITY);
		if (!name) return refuse(`${at}.name is required.`);
		if (Array.from(name).length > PLAN_NAME_MAX_LENGTH) {
			return refuse(`${at}.name must be at most ${PLAN_NAME_MAX_LENGTH} characters.`);
		}

		let description: string | null = null;
		if (entry.description !== undefined && entry.description !== null) {
			if (typeof entry.description !== "string") {
				return refuse(`${at}.description must be text.`);
			}
			const cleaned = cleanPlanText(entry.description, Number.POSITIVE_INFINITY);
			if (cleaned && Array.from(cleaned).length > PLAN_DESCRIPTION_MAX_LENGTH) {
				return refuse(
					`${at}.description must be at most ${PLAN_DESCRIPTION_MAX_LENGTH} characters.`,
				);
			}
			description = cleaned ?? null;
		}

		if (entry.scopeType !== "site" && entry.scopeType !== "collection") {
			return refuse(`${at}.scopeType must be "site" or "collection".`);
		}
		if (entry.scopeType === "site" && entry.scopeKey !== "default") {
			return refuse(`${at}.scopeKey must be "default" for a site plan.`);
		}
		if (
			entry.scopeType === "collection" &&
			(typeof entry.scopeKey !== "string" || !SEED_COLLECTION_PATTERN.test(entry.scopeKey))
		) {
			return refuse(`${at}.scopeKey must be a collection slug, such as videos.`);
		}

		if (!isPlanAmount(entry.price)) {
			return refuse(`${at}.price must be a positive number with at most two decimals.`);
		}
		if (entry.interval !== "month" && entry.interval !== "year") {
			return refuse(`${at}.interval must be "month" or "year".`);
		}

		let yearlyPrice: number | null = null;
		if (entry.yearlyPrice !== undefined && entry.yearlyPrice !== null) {
			if (entry.interval !== "month") {
				return refuse(`${at}.yearlyPrice is only for a monthly plan.`);
			}
			if (!isPlanAmount(entry.yearlyPrice)) {
				return refuse(`${at}.yearlyPrice must be a positive number with at most two decimals.`);
			}
			yearlyPrice = entry.yearlyPrice;
		}

		let trialDays: number | null = null;
		if (entry.trialDays !== undefined && entry.trialDays !== null) {
			if (
				typeof entry.trialDays !== "number" ||
				!Number.isInteger(entry.trialDays) ||
				entry.trialDays < 1 ||
				entry.trialDays > 365
			) {
				return refuse(`${at}.trialDays must be a whole number from 1 to 365.`);
			}
			trialDays = entry.trialDays;
		}

		plans.push({
			id: entry.id,
			name,
			description,
			scopeType: entry.scopeType,
			scopeKey: entry.scopeKey as string,
			price: entry.price,
			interval: entry.interval,
			yearlyPrice,
			trialDays,
		});
	}
	return { plans, error: null };
}
