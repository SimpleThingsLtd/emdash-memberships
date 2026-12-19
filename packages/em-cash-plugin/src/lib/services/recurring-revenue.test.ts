import { describe, expect, it } from "vitest";

import { stripeRecurringAmount } from "../payments/stripe-recurring-amount.js";
import type { ReaderRecord, SubscriptionRecord } from "../types.js";
import { conversionCohorts, recurringRevenueReport } from "./recurring-revenue.js";

const dec = (day: number) => new Date(Date.UTC(2026, 11, day)).toISOString();
function member(id: string, extra: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
	return {
		id, email: id + "@example.invalid", stripeCustomerId: id, ruleId: "plan", ruleScopeType: "site",
		ruleScopeKey: "default", interval: "month", priceUsd: 10, currency: "gbp", status: "active",
		currentPeriodEnd: dec(32), paidThrough: dec(32), cancelAtPeriodEnd: false, endedAt: null,
		createdAt: dec(3), updatedAt: dec(3), ...extra,
	};
}

describe("recurring revenue", () => {
	it("separates currencies and existing balances and captures same-period changes and reactivations", () => {
		const known = member("known", { revenueHistory: [
			{ at: dec(1), annualMinor: 12000 }, { at: dec(4), annualMinor: 18000 },
			{ at: dec(4), annualMinor: 15000 }, { at: dec(5), annualMinor: 0 }, { at: dec(6), annualMinor: 6000 },
		] });
		const rows = [known, member("import", { importSource: "restrict-content-pro" }),
			member("new", { revenueHistory: [{ at: dec(6), annualMinor: 10000 }] }),
			member("unknown", { revenueHistory: [{ at: dec(6), annualMinor: null }] }),
			member("other", { currency: "eur", priceUsd: 20 }), member("trial", { firstPaidAt: null })];
		const [eur, gbp] = recurringRevenueReport(rows, dec(2), dec(10));
		expect(eur).toMatchObject({ currency: "eur", annualMinor: 24000 });
		expect(gbp).toMatchObject({ currency: "gbp", annualMinor: 28000, paying: 3, unknown: 1, startedWith: 1, churnedFromStart: 1,
			movements: { opening: 12000, new: 10000, expansion: 6000, contraction: -3000, churn: -15000, reactivation: 6000 } });
		expect(gbp!.series.at(-1)).toMatchObject({ month: "2026-12", annualMinor: 28000, unknown: true });
		expect(gbp!.series[0]).toMatchObject({ month: "2026-01", observed: false });
	});

	it("counts conversions from confirmed cohorts and excludes existing members and future payments", () => {
		const free = (name: string): ReaderRecord => ({ id: "free:" + name, createdAt: dec(4), updatedAt: dec(4),
			email: name + "@example.invalid", wallets: [], stripeCustomerId: null, grantsCount: 0, totalSpentUsd: 0 });
		const result = conversionCohorts(["new", "prior", "adopted", "future"].map(free), [
			member("new", { firstPaidAt: dec(7), trialStartedAt: dec(4) }),
			member("prior", { firstPaidAt: dec(3) }), member("adopted", { importSource: "restrict-content-pro" }),
			member("future", { firstPaidAt: dec(11), trialStartedAt: dec(7) }),
		], dec(1), dec(10));
		expect(result).toEqual({ free: { started: 2, converted: 1 }, trials: { started: 2, converted: 1 } });
	});

	it("uses seat quantity and eligible recurring discounts including fixed currency options", () => {
		const item = { quantity: 3, price: { unit_amount: 900, currency: "gbp", product: "prod_1", recurring: { interval: "month" } } };
		const base = { items: { data: [item] } };
		const discount = (coupon: object) => ({ source: { coupon } });
		expect(stripeRecurringAmount({ ...base, discounts: [
			discount({ duration: "forever", percent_off: 10 }),
			discount({ duration: "repeating", amount_off: 500, currency: "eur", currency_options: { gbp: { amount_off: 300 } } }),
			discount({ duration: "once", percent_off: 100 }),
			discount({ duration: "forever", percent_off: 100, applies_to: { products: ["prod_other"] } }),
		] })).toBe(2130);
		expect(stripeRecurringAmount({ ...base, discounts: ["unexpanded"] })).toBeNull();
		expect(stripeRecurringAmount({ ...base, pause_collection: {} })).toBe(0);
	});
});
