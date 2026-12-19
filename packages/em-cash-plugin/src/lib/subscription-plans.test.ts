import { describe, expect, it } from "vitest";

import {
	isSubscriptionRule,
	monthlyValueUsd,
	subscriptionOffers,
	subscriptionPriceFor,
} from "./subscription-plans.js";

describe("subscription plans", () => {
	const monthly = { model: "subscription", priceUsd: 9, interval: "month", yearlyPriceUsd: null } as const;

	it("offers nothing for rules that are not memberships", () => {
		const rule = { model: "per-article", priceUsd: 0.5, interval: null, yearlyPriceUsd: null } as const;
		expect(isSubscriptionRule(rule)).toBe(false);
		expect(subscriptionOffers(rule)).toEqual([]);
		expect(subscriptionPriceFor(rule, "month")).toBeNull();
	});

	it("offers only the rule's own interval by default", () => {
		expect(subscriptionOffers(monthly)).toEqual([{ interval: "month", priceUsd: 9 }]);
		expect(subscriptionPriceFor(monthly, "year")).toBeNull();
	});

	it("adds a yearly price to a monthly rule", () => {
		const rule = { ...monthly, yearlyPriceUsd: 99 };
		expect(subscriptionOffers(rule)).toEqual([
			{ interval: "month", priceUsd: 9 },
			{ interval: "year", priceUsd: 99 },
		]);
		expect(subscriptionPriceFor(rule, "year")).toBe(99);
	});

	it("ignores a stray yearly price on a yearly rule", () => {
		const rule = { model: "subscription", priceUsd: 99, interval: "year", yearlyPriceUsd: 50 } as const;
		expect(subscriptionOffers(rule)).toEqual([{ interval: "year", priceUsd: 99 }]);
		expect(subscriptionPriceFor(rule, "month")).toBeNull();
	});

	it("treats a membership saved without an interval as monthly", () => {
		expect(subscriptionOffers({ model: "subscription", priceUsd: 9 })).toEqual([
			{ interval: "month", priceUsd: 9 },
		]);
	});

	it("spreads a yearly price over twelve months", () => {
		expect(monthlyValueUsd(9, "month")).toBe(9);
		expect(monthlyValueUsd(120, "year")).toBe(10);
	});
});
