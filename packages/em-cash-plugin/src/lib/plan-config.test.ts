import { describe, expect, it } from "vitest";

import { resolveEmCashConfig } from "./config.js";
import { COLLECTION_SLUG_PATTERN, RULE_ID_PATTERN } from "./content-locator.js";
import { cleanPlanText, parseSeedPlans, SEED_PLANS_MAX } from "./plan-config.js";

describe("cleanPlanText", () => {
	it("removes control characters, collapses whitespace and trims", () => {
		expect(cleanPlanText("  Sup\u0000por\tter \n Plus\u0085 ", 80)).toBe("Sup por ter Plus");
		expect(cleanPlanText("‮evil⁦ name ", 80)).toBe("evil name");
	});

	it("treats empty text, whitespace and non-strings as not set", () => {
		expect(cleanPlanText("", 80)).toBeUndefined();
		expect(cleanPlanText(" \n\t\u0000 ", 80)).toBeUndefined();
		expect(cleanPlanText(undefined, 80)).toBeUndefined();
		expect(cleanPlanText(42, 80)).toBeUndefined();
	});

	it("caps by characters without splitting one", () => {
		expect(cleanPlanText("a".repeat(100), 80)).toBe("a".repeat(80));
		expect(cleanPlanText("😀".repeat(90), 80)).toBe("😀".repeat(80));
	});
});

describe("parseSeedPlans", () => {
	const valid = {
		id: "plan-bronze",
		name: "Bronze",
		scopeType: "collection",
		scopeKey: "videos",
		price: 0.3,
		interval: "month",
	};
	const parse = (value: unknown) => parseSeedPlans(JSON.stringify(value));

	it("uses the same ID and collection patterns as the rest of EmDash Memberships", () => {
		// Every RULE_ID_PATTERN match is accepted and every non-match refused.
		for (const id of ["a", "A_b-9", "x".repeat(128), "", "x".repeat(129), "bad id", "a/b"]) {
			const result = parse([{ ...valid, id }]);
			expect(result.error === null).toBe(RULE_ID_PATTERN.test(id));
		}
		for (const scopeKey of ["videos", "v", "a_b-c", "Videos", "1videos", "a/b", ""]) {
			const result = parse([{ ...valid, scopeKey }]);
			expect(result.error === null).toBe(COLLECTION_SLUG_PATTERN.test(scopeKey));
		}
	});

	it("reads Bronze, Silver and Gold on the videos collection", () => {
		const raw =
			'[{"id":"plan-bronze","name":"Bronze","scopeType":"collection","scopeKey":"videos","price":0.30,"interval":"month"},' +
			'{"id":"plan-silver","name":"Silver","scopeType":"collection","scopeKey":"videos","price":0.50,"interval":"month"},' +
			'{"id":"plan-gold","name":"Gold","scopeType":"collection","scopeKey":"videos","price":1.00,"interval":"month"}]';
		expect(parseSeedPlans(raw)).toEqual({
			error: null,
			plans: [
				{ ...valid, description: null, yearlyPrice: null, trialDays: null },
				{ ...valid, id: "plan-silver", name: "Silver", price: 0.5, description: null, yearlyPrice: null, trialDays: null },
				{ ...valid, id: "plan-gold", name: "Gold", price: 1, description: null, yearlyPrice: null, trialDays: null },
			],
		});
	});

	it("reads the optional fields and cleans the text", () => {
		expect(
			parse([
				{
					...valid,
					id: "plan-site",
					name: "  Every\u0000thing ",
					description: " All of it.\n ",
					scopeType: "site",
					scopeKey: "default",
					yearlyPrice: 9.99,
					trialDays: 14,
				},
			]).plans,
		).toEqual([
			{
				id: "plan-site",
				name: "Every thing",
				description: "All of it.",
				scopeType: "site",
				scopeKey: "default",
				price: 0.3,
				interval: "month",
				yearlyPrice: 9.99,
				trialDays: 14,
			},
		]);
	});

	it("treats an unset or empty value as no plans and no error", () => {
		expect(parseSeedPlans(undefined)).toEqual({ plans: [], error: null });
		expect(parseSeedPlans("  ")).toEqual({ plans: [], error: null });
		expect(parseSeedPlans("[]")).toEqual({ plans: [], error: null });
	});

	it.each([
		["not JSON", "{oops sk_live_123", "it is not valid JSON."],
		["not an array", '{"id":"x"}', "it must be a JSON array of plans."],
		["a plan that is not an object", "[1]", "plans[0] must be an object."],
		["an unknown field", [{ ...valid, priceUsd: 1 }], "plans[0] has a field EmDash Memberships does not know."],
		["a repeated ID", [valid, valid], "plans[1].id is used by an earlier plan."],
		["no name", [{ ...valid, name: undefined }], "plans[0].name is required."],
		["a blank name", [{ ...valid, name: " \u0000 " }], "plans[0].name is required."],
		["a long name", [{ ...valid, name: "n".repeat(81) }], "plans[0].name must be at most 80 characters."],
		["a long description", [{ ...valid, description: "d".repeat(301) }], "plans[0].description must be at most 300 characters."],
		["a content scope", [{ ...valid, scopeType: "content", scopeKey: "videos/one" }], 'plans[0].scopeType must be "site" or "collection".'],
		["a site plan not on default", [{ ...valid, scopeType: "site", scopeKey: "videos" }], 'plans[0].scopeKey must be "default" for a site plan.'],
		["a zero price", [{ ...valid, price: 0 }], "plans[0].price must be a positive number with at most two decimals."],
		["a negative price", [{ ...valid, price: -1 }], "plans[0].price must be a positive number with at most two decimals."],
		["three decimals", [{ ...valid, price: 1.005 }], "plans[0].price must be a positive number with at most two decimals."],
		["a price as text", [{ ...valid, price: "5" }], "plans[0].price must be a positive number with at most two decimals."],
		["a weekly interval", [{ ...valid, interval: "week" }], 'plans[0].interval must be "month" or "year".'],
		["a yearly price on a yearly plan", [{ ...valid, interval: "year", yearlyPrice: 10 }], "plans[0].yearlyPrice is only for a monthly plan."],
		["a fractional trial", [{ ...valid, trialDays: 1.5 }], "plans[0].trialDays must be a whole number from 1 to 365."],
		["a long trial", [{ ...valid, trialDays: 366 }], "plans[0].trialDays must be a whole number from 1 to 365."],
		["too many plans", Array.from({ length: SEED_PLANS_MAX + 1 }, (_, index) => ({ ...valid, id: `p${index}` })), `it may hold at most ${SEED_PLANS_MAX} plans.`],
	])("refuses %s, all or nothing, without repeating the value", (_label, value, reason) => {
		const raw = typeof value === "string" ? value : JSON.stringify(value);
		const result = parseSeedPlans(raw);
		expect(result.plans).toEqual([]);
		expect(result.error).toBe(
			`EM_CASH_SEED_PLANS was not used, so no plans were created from it: ${reason}`,
		);
		expect(result.error).not.toContain("sk_live_123");
		expect(result.error).not.toContain("priceUsd");
	});

	it("reaches the config through the environment variable", () => {
		const config = resolveEmCashConfig({ EM_CASH_SEED_PLANS: JSON.stringify([valid]) });
		expect(config.seedPlans).toHaveLength(1);
		expect(config.seedPlansError).toBeNull();
		const unset = resolveEmCashConfig({});
		expect(unset.seedPlans).toEqual([]);
		expect(unset.seedPlansError).toBeNull();
		const bad = resolveEmCashConfig({ EM_CASH_SEED_PLANS: "nope" });
		expect(bad.seedPlans).toEqual([]);
		expect(bad.seedPlansError).toContain("not valid JSON");
	});
});
