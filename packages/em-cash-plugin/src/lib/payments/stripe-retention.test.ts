import { beforeEach, expect, it, vi } from "vitest";
import { createTestConfig } from "../test-utils.js";
import type { BillingChange } from "../services/retention-policy.js";
import { stripeBillingProvider, type PublishedPromotion } from "./stripe-retention.js";
import type { RuleRecord } from "../types.js";

const stripe = vi.hoisted(() => ({
	subscriptions: { retrieve: vi.fn(), update: vi.fn(), cancel: vi.fn(), resume: vi.fn() },
	prices: { create: vi.fn(), retrieve: vi.fn() }, accounts: { retrieve: vi.fn() }, coupons: { retrieve: vi.fn() }, promotionCodes: { retrieve: vi.fn() },
}));
vi.mock("./stripe.js", async (original) => ({ ...await original<typeof import("./stripe.js")>(), getStripeClient: () => stripe }));
const config = createTestConfig({ stripeSecretKey: "sk_test_retention" });
const raw = {
	id: "sub_1", customer: "cus_1", status: "active", livemode: false, cancel_at_period_end: false, cancel_at: null,
	items: { data:[{ id: "si_1", quantity: 3, price: { id: "price_month", product: "prod_month", currency: "gbp", unit_amount: 1200, recurring: { interval: "month", interval_count: 1 } } }], has_more: false },
	discounts: [{ id: "di_existing", promotion_code: "promo_existing", source: { coupon: { id: "coupon_existing" } } }],
};
const change: BillingChange = {
	id: "command-one", subscriptionId: raw.id, customerId: raw.customer, membershipKey: "key", requestHash: "request",
	requestedAt: "2026-12-01T10:00:00Z", updatedAt: "2026-12-01T10:00:00Z", dueAt: "2026-12-01T10:00:00Z", state: "working",
	operation: "switch", title: "Switch", startRule: "news", startInterval: "month", startAmount: 1200, startQuantity: 3, currency: "gbp", mode: "test",
	proration: "always_invoice", attempts: 1, target: { ruleId: "news", name: "News", scopeType: "site", scopeKey: "default", currency: "gbp", amount: 12500, interval: "year" },
};
const promotion: PublishedPromotion = {
	code: "STAY", name: "Stay offer", ruleId: "news", interval: "month", mode: "test", accountId: "acct_ours", productId: "prod_offer", couponId: "coupon_ours", promotionId: "promo_ours",
	firstPurchase: false, expiresAt: null, active: true, terms: "10% off",
};
const code = { id: "promo_ours", active: true, code: "STAY", livemode: false, promotion: { type: "coupon", coupon: "coupon_ours" }, restrictions: { first_time_transaction: false }, max_redemptions: 1, times_redeemed: 0 };
beforeEach(() => {
	vi.resetAllMocks();
	stripe.subscriptions.retrieve.mockResolvedValue(raw);
	stripe.accounts.retrieve.mockResolvedValue({ id: "acct_ours" });
	stripe.promotionCodes.retrieve.mockResolvedValue(code);
	stripe.coupons.retrieve.mockResolvedValue({ id: "coupon_ours", valid: true, applies_to: { products: ["prod_offer"] } });
});
it("creates the publisher-selected Stripe price, preserves the subscription item and seats, and invoices prorations once", async () => {
	const provider = stripeBillingProvider(config);
	const current = await provider.read(raw.id);
	stripe.prices.create.mockResolvedValue({ id: "price_year", active: true, livemode: false, currency: "gbp", unit_amount: 12500, recurring: { interval: "year", interval_count: 1 }, product: "prod_month" });
	const priceId = await provider.price(change, current);
	await provider.change({ ...change, priceId }, current);
	expect(stripe.prices.create).toHaveBeenCalledWith({ currency: "gbp", unit_amount: 12500, product: "prod_month", recurring: { interval: "year" } }, { idempotencyKey: "emdash-membership-price-command-one" });
	expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", { items: [{ id: "si_1", price: "price_year", quantity: 3 }], proration_behavior: "always_invoice", payment_behavior: "error_if_incomplete" }, { idempotencyKey: "emdash-membership-change-command-one" });
});
it("checks account, product, first-purchase status and remaining redemptions before attaching a promotion", async () => {
	const provider = stripeBillingProvider(config);
	const current = await provider.read(raw.id);
	const now = new Date();
	await provider.validatePromotion(promotion, current, now);
	for (const bad of [{ accountId: "acct_other" }, { couponId: "foreign_coupon" }, { productId: "prod_other" }]) {
		await expect(provider.validatePromotion({ ...promotion, ...bad }, current, now)).rejects.toThrow("unavailable");
	}
	for (const patch of [{ times_redeemed: 1 }, { restrictions: { first_time_transaction: true } }, { customer: "cus_other" }, { expires_at: 1 }, { livemode: true }]) {
		stripe.promotionCodes.retrieve.mockResolvedValueOnce({ ...code, ...patch });
		await expect(provider.validatePromotion(promotion, current, now)).rejects.toThrow("unavailable");
	}
	stripe.coupons.retrieve.mockResolvedValueOnce({ id: "coupon_ours", valid: true, amount_off: 100, currency: "usd", applies_to: { products: ["prod_offer"] } });
	await expect(provider.validatePromotion(promotion, current, now)).rejects.toThrow("unavailable");
	await provider.change({ ...change, operation: "discount", target: undefined, promotionId: "promo_ours", priceId: "price_offer" }, current);
	expect(stripe.subscriptions.update).toHaveBeenCalledWith("sub_1", {
		items: [{ id: "si_1", price: "price_offer", quantity: 3 }], discounts: [{ discount: "di_existing" }, { promotion_code: "promo_ours" }],
		proration_behavior: "none", payment_behavior: "error_if_incomplete",
	}, expect.anything());
});

it("keeps ordinary billing management available when a restricted key cannot expand coupon details", async () => {
	stripe.subscriptions.retrieve.mockRejectedValueOnce({ type: "StripePermissionError" });
	const current = await stripeBillingProvider(config).read(raw.id);
	expect(current.customer).toBe("cus_1");
	expect(stripe.subscriptions.retrieve).toHaveBeenLastCalledWith(raw.id, { expand: ["discounts"] });
});
it("distinguishes scheduled cancellation, a Stripe billing pause and resuming collection", async () => {
	const provider = stripeBillingProvider(config);
	const current = await provider.read(raw.id);
	await provider.change({ ...change, operation: "cancel_at_end" }, current);
	await provider.change({ ...change, operation: "resume" }, { ...current, cancelAtPeriodEnd: true, cancelAt: 1800000000 });
	await provider.change({ ...change, operation: "pause", response: "accepted" }, { ...current, cancelAt: 1800000000 });
	await provider.change({ ...change, operation: "resume" }, { ...current, paused: true });
	await provider.change({ ...change, operation: "cancel_now" }, current);
	await provider.change({ ...change, operation: "resume" }, { ...current, status: "paused", paused: true });
	expect(stripe.subscriptions.update.mock.calls.map(call => call[1])).toEqual([
		{ cancel_at_period_end: true }, { cancel_at_period_end: false }, { pause_collection: { behavior: "void" }, cancel_at: "" }, { pause_collection: "" },
	]);
	expect(stripe.subscriptions.cancel).toHaveBeenCalledWith(raw.id, { invoice_now: false, prorate: false }, expect.anything());
	expect(stripe.subscriptions.resume).toHaveBeenCalledWith(raw.id, { billing_cycle_anchor: "now" }, expect.anything());
});

it("preserves existing product-scoped and item discounts when selecting the price for a retention offer", async () => {
	const provider = stripeBillingProvider(config);
	const base = await provider.read(raw.id);
	const restricted = { ...base, discounts: [{ id: "di_old", promotion: null, products: ["prod_month"] }] };
	for (const current of [restricted, { ...base, itemDiscounted: true }, { ...base, discounts: [{ id: "di_old", promotion: null }] }]) {
		await expect(provider.price({ ...change, target: undefined }, current, "prod_offer")).rejects.toThrow("existing product-specific discount");
	}
	expect(await provider.price({ ...change, target: undefined }, restricted, "prod_month")).toBe("price_month");
	expect(stripe.prices.create).not.toHaveBeenCalled();
});

it("reuses the publisher's imported Stripe price after checking its live product, account, currency and amount", async () => {
	const provider = stripeBillingProvider(config);
	const current = await provider.read(raw.id);
	const stored = { id: "price_imported", productId: "prod_imported", accountId: "acct_ours", mode: "test" as const, interval: "year" as const, currency: "gbp", unitAmount: 12500 };
	const plan: RuleRecord = { id: "news", scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 12, interval: "month", yearlyPriceUsd: 125,
		createdAt: change.requestedAt, updatedAt: change.requestedAt, previewMode: "truncate", previewWords: 120, freeCount: null, windowDays: null, ttlHours: null, stripePrices: { year: stored } };
	const price = { id: stored.id, active: true, livemode: false, product: { id: stored.productId, active: true, livemode: false }, currency: "gbp", unit_amount: stored.unitAmount,
		billing_scheme: "per_unit", type: "recurring", recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } };
	stripe.prices.retrieve.mockResolvedValue(price);
	const cmd = { ...change, target: { ...change.target!, stripePrice: stored } };
	expect(await provider.price(cmd, current, undefined, plan)).toBe(stored.id);
	for (const patch of [{ active: false }, { unit_amount: 99000 }, { livemode: true }, { product: { ...price.product, id: "prod_foreign" } }]) {
		stripe.prices.retrieve.mockResolvedValueOnce({ ...price, ...patch });
		await expect(provider.price(cmd, current, undefined, plan)).rejects.toThrow();
	}
	expect(stripe.prices.create).not.toHaveBeenCalled();
});
