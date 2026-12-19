import { beforeEach, describe, expect, it, vi } from "vitest";

const stripe = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn(), list: vi.fn(), subscription: vi.fn(), update: vi.fn(), invoice: vi.fn() }));
vi.mock("stripe", () => ({ default: class {
	checkout = { sessions: stripe };
	subscriptions = { retrieve: stripe.subscription, update: stripe.update };
	invoices = { retrieve: stripe.invoice };
} }));

import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import { toSubscriptionSnapshot, type StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { startVerifiedSubscriptionCheckout } from "./subscription-checkout.js";
import { handleStripeWebhookEvent } from "./checkout.js";
import { syncSubscription } from "./subscriptions.js";
import { handleTeamAction } from "./teams.js";
import { verifyCheckoutPurchase } from "./verified-checkout-purchase.js";

const config = createTestConfig({ stripeSecretKey: "sk_test_sale", stripeWebhookSecret: "whsec_test", publicSiteUrl: "https://example.com", currency: "gbp" });
const rule: RuleRecord = {
	id: "rule-original", scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 25,
	interval: "month", yearlyPriceUsd: 250, trialDays: null, previewMode: "truncate", previewWords: 20,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: "2026-11-17T00:00:00.000Z", updatedAt: "2026-11-17T00:00:00.000Z",
};
const NOW = new Date("2026-12-08T12:00:00.000Z");
const PERIOD_END = new Date("2027-01-08T12:00:00.000Z");
const RENEWAL_END = new Date("2027-02-08T12:00:00.000Z");

async function soldCheckout(options: { lostResponse?: boolean; origin?: string; promotionCodes?: boolean; trialDays?: number; teamSeats?: number } = {}) {
	const repositories = createTestRepositories();
	const soldRule = { ...rule, trialDays: options.trialDays ?? null, ...(options.teamSeats ? { teamSeatsMax: 10, teamDomain: "example.com" } : {}) };
	const saleConfig = { ...config, stripeAllowPromotionCodes: options.promotionCodes ?? false };
	await repositories.rules.create(soldRule);
	const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
	if (options.lostResponse) stripe.create.mockRejectedValueOnce({ type: "StripeConnectionError" });
	await startVerifiedSubscriptionCheckout({
		repositories, config: saleConfig, request: new Request("https://example.com", { headers: { cookie: `em_cash_session=${token}` } }),
		rule: soldRule, interval: "month", quantity: options.teamSeats, returnPath: "/membership", readerId: "reader-original", origin: options.origin, now: NOW,
	});
	const params = stripe.create.mock.calls[0]![0];
	const snapshot: StripeSubscriptionSnapshot = {
		id: "sub_paid", customerId: "cus_paid", email: "editable-stripe@example.com", status: "active",
		currentPeriodEnd: "2099-01-01T00:00:00.000Z", cancelAtPeriodEnd: false, endedAt: null,
		interval: "month", intervalCount: 1, unitAmount: 2500, currency: "gbp", livemode: false,
		latestInvoicePaid: true, ...(options.teamSeats ? { quantity: options.teamSeats, priceId: "price_seat", itemId: "si_seat" } : {}), unsupportedFeatures: options.teamSeats ? ["quantity"] : [], metadata: { ...params.subscription_data.metadata },
	};
	const session = {
		id: "cs_test_paid", mode: "subscription", status: "complete", payment_status: "paid", livemode: false,
		subscription: "sub_paid", customer: "cus_paid", client_reference_id: "reader-original",
		metadata: { ...params.metadata }, expires_at: params.expires_at,
		allow_promotion_codes: saleConfig.stripeAllowPromotionCodes, currency: "gbp", discounts: null,
		amount_subtotal: 2500, amount_total: 2500, total_details: { amount_discount: 0, amount_tax: 0, amount_shipping: null },
	};
	stripe.retrieve.mockResolvedValue(session);
	stripe.list.mockResolvedValue({ has_more: false, data: [session] });
	return { repositories, config: saleConfig, snapshot, params, session };
}

type CouponFixture = { percent_off: number } | { amount_off: number; currency: "gbp" };

async function promotedCheckout(coupon: CouponFixture, options: { promotionCodes?: boolean; lostResponse?: boolean; trialDays?: number; duration?: "once" | "forever" } = {}) {
	const input = await soldCheckout({ promotionCodes: true, ...options });
	const subtotal = options.trialDays ? 0 : 2500;
	const discount = "percent_off" in coupon ? Math.round(subtotal * coupon.percent_off / 100) : Math.min(subtotal, coupon.amount_off);
	const total = subtotal - discount;
	const periodEnd = options.trialDays ? NOW.getTime() + options.trialDays * 86_400_000 : PERIOD_END.getTime();
	const promotionCode = "promo_publisher";
	const appliedDiscount = {
		id: "di_publisher", object: "discount", promotion_code: promotionCode,
		source: { type: "coupon", coupon: { id: "coupon_publisher", duration: options.duration ?? "once", ...coupon } },
		subscription: input.snapshot.id, customer: input.snapshot.customerId,
	};
	const invoice = {
		id: "in_initial", customer: "cus_paid", livemode: false,
		parent: { subscription_details: { subscription: "sub_paid" } },
		status: "paid", billing_reason: "subscription_create", currency: "gbp",
		subtotal, total, amount_due: total, amount_paid: total, amount_remaining: 0,
		total_discount_amounts: discount > 0 ? [{ amount: discount, discount: appliedDiscount }] : [],
		status_transitions: { paid_at: NOW.getTime() / 1000 },
		lines: { data: [{ period: { start: NOW.getTime() / 1000, end: periodEnd / 1000 } }] },
	};
	const session = {
		...input.session, allow_promotion_codes: true, invoice: invoice.id,
		discounts: [{ coupon: null, promotion_code: promotionCode }],
		payment_status: total === 0 ? "no_payment_required" : "paid",
		amount_subtotal: subtotal, amount_total: total,
		total_details: { amount_discount: discount, amount_tax: 0, amount_shipping: null },
	};
	const subscription = {
		id: input.snapshot.id, status: options.trialDays ? "trialing" : "active", livemode: false,
		customer: { id: input.snapshot.customerId, email: input.snapshot.email }, metadata: input.snapshot.metadata,
		discounts: [appliedDiscount.id], latest_invoice: invoice,
		items: { data: [{ quantity: 1, current_period_end: periodEnd / 1000,
			price: { unit_amount: 2500, currency: "gbp", recurring: { interval: "month", interval_count: 1 } } }] },
	};
	stripe.retrieve.mockResolvedValue(session);
	stripe.list.mockResolvedValue({ has_more: false, data: [session] });
	stripe.invoice.mockResolvedValue(invoice);
	stripe.subscription.mockResolvedValue(subscription);
	return { ...input, session, invoice, subscription, snapshot: toSubscriptionSnapshot(subscription)!, total };
}

beforeEach(() => {
	stripe.create.mockReset().mockResolvedValue({ id: "cs_test_paid", url: "https://checkout.stripe.com/paid" });
	stripe.retrieve.mockReset();
	stripe.list.mockReset();
	stripe.invoice.mockReset();
	stripe.subscription.mockReset();
	stripe.update.mockReset();
});

describe("durable sold-offer authentication", () => {
	it("requires exactly the site-selected promotion on an already discounted session", async () => {
		const input = await promotedCheckout({ percent_off: 100 });
		const id = input.snapshot.metadata.emCashCheckoutAttempt!;
		const before = await input.repositories.checkoutAttempts.getById(id);
		const params = { ...before!.record.params, allow_promotion_codes: undefined, discounts: [{ promotion_code: "promo_publisher" }] };
		await input.repositories.checkoutAttempts.saveById(before!.revision, { ...before!.record, params });
		stripe.retrieve.mockResolvedValue({ ...input.session, allow_promotion_codes: false });
		expect(await verifyCheckoutPurchase(input)).toMatchObject({ status: "verified", purchase: { initialChargeUsd: 0 } });
		stripe.retrieve.mockResolvedValue({ ...input.session, discounts: [{ promotion_code: "promo_other" }] });
		expect(await verifyCheckoutPurchase(input)).toMatchObject({ status: "rejected" });
	});

	it("authenticates three seats against the frozen quantity and per-seat price", async () => {
		const input = await soldCheckout({ teamSeats: 3 });
		expect(input.params.line_items[0].quantity).toBe(3);
		const verified = await verifyCheckoutPurchase(input);
		expect(verified).toMatchObject({ status: "verified", purchase: { priceUsd: 25, currency: "gbp", verifiedEmailKey: "buyer@example.com", team: { seats: 3, maxSeats: 10, domain: "example.com", priceId: "price_seat", itemId: "si_seat" } } });
		expect((await verifyCheckoutPurchase({ ...input, snapshot: { ...input.snapshot, quantity: 4 } })).status).toBe("rejected");
	});

	it("reconciles pending seat proration against Stripe, recovers payment and cancels access", async () => {
		const input = await soldCheckout({ teamSeats: 3 });
		function processor(quantity: number, status = "active", paid = true) {
			return {
				id: input.snapshot.id, customer: { id: input.snapshot.customerId, email: input.snapshot.email }, status, livemode: false,
				metadata: input.snapshot.metadata, latest_invoice: { status: paid ? "paid" : "open", amount_paid: paid ? quantity * 2500 : 0, currency: "gbp", lines: { data: [{ period: { end: PERIOD_END.getTime() / 1000 } }] } },
				items: { data: [{ id: "si_seat", quantity, current_period_end: PERIOD_END.getTime() / 1000, price: { id: "price_seat", unit_amount: 2500, currency: "gbp", recurring: { interval: "month", interval_count: 1 } } }] },
			};
		}
		const emails = { sender: null };
		const sync = () => syncSubscription({ repositories: input.repositories, config, subscriptionId: input.snapshot.id, source: "webhook", now: NOW, emails });
		const teamNotices = async () => (await input.repositories.lifecycleJobs.query({ limit: 100 })).items.filter(item => item.data.kind === "member.team_changed");
		stripe.subscription.mockResolvedValue(processor(3));
		expect(await sync()).toMatchObject({ status: "synced", subscription: { team: { seats: 3 } }, hasAccess: true });
		const { token } = await input.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
		const request = new Request("https://example.com/account", { headers: { cookie: `em_cash_session=${token}` } });
		const resize = (quantity: number) => handleTeamAction({ repositories: input.repositories, config, request, payload: { action: "resize", teamId: input.snapshot.id, quantity }, now: NOW, emails });
		stripe.update.mockImplementation(async () => {
			stripe.subscription.mockResolvedValue(processor(3, "active", false));
		});
		expect(await resize(4)).toMatchObject({ team: { seats: 3, pending: true } });
		expect(stripe.update).toHaveBeenCalledWith(input.snapshot.id, { items: [{ id: "si_seat", quantity: 4 }], proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete" }, { idempotencyKey: expect.stringMatching(/^em-cash-team:/) });
		const key = stripe.update.mock.calls[0]?.[2];
		expect(await resize(4)).toMatchObject({ team: { seats: 3, pending: true } });
		expect(stripe.update.mock.calls[1]?.[2]).toEqual(key);
		stripe.subscription.mockResolvedValue(processor(4));
		expect(await sync()).toMatchObject({ status: "synced", subscription: { team: { seats: 4 } }, hasAccess: true });
		expect((await input.repositories.subscriptions.get(input.snapshot.id))?.team?.pending).toBeUndefined();
		expect(await teamNotices()).toHaveLength(1);
		await sync();
		expect(await teamNotices()).toHaveLength(1);
		stripe.update.mockImplementation(async () => stripe.subscription.mockResolvedValue(processor(2)));
		expect(await resize(2)).toMatchObject({ team: { seats: 2, pending: false } });
		expect(await teamNotices()).toHaveLength(2);
		stripe.subscription.mockResolvedValue(processor(2, "past_due", false));
		expect(await sync()).toMatchObject({ status: "synced", subscription: { team: { seats: 2 }, status: "past_due" }, hasAccess: true });
		stripe.subscription.mockResolvedValue(processor(2, "canceled", false));
		expect(await sync()).toMatchObject({ status: "synced", hasAccess: false });
		stripe.subscription.mockResolvedValue({ ...processor(2), items: { data: [{ ...processor(2).items.data[0], price: { ...processor(2).items.data[0]!.price, id: "price_conflict" } }] } });
		expect(await sync()).toMatchObject({ status: "rejected" });
	});

	it("honours the frozen £25 scope and currency after the current offer changes or is deleted", async () => {
		const input = await soldCheckout();
		await input.repositories.rules.create({ ...rule, priceUsd: 30, scopeType: "collection", scopeKey: "changed" });
		const changed = { ...input, config: { ...config, currency: "usd" } };
		expect(await verifyCheckoutPurchase(changed)).toEqual({ status: "verified", purchase: {
			ruleId: rule.id, ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 25,
			currency: "gbp", verifiedEmailKey: "buyer@example.com", termsRequired: false,
		} });
		await input.repositories.rules.delete(rule.id);
		expect((await verifyCheckoutPurchase(changed)).status).toBe("verified");
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("recovers the actual checkout binding after an SDK timeout through a read-only subscription filter", async () => {
		const input = await soldCheckout({ lostResponse: true });
		expect((await verifyCheckoutPurchase(input)).status).toBe("verified");
		expect(stripe.list).toHaveBeenCalledWith({ subscription: "sub_paid", limit: 2 });
		expect(stripe.create).toHaveBeenCalledTimes(1);
		const attempt = await input.repositories.checkoutAttempts.getById(input.snapshot.metadata.emCashCheckoutAttempt!);
		expect(attempt?.record.sessionId).toBe("cs_test_paid");
	});

	it("does not accept copied metadata on another subscription", async () => {
		const input = await soldCheckout();
		input.snapshot.id = "sub_forged_metadata";
		expect(await verifyCheckoutPurchase(input)).toMatchObject({ status: "rejected", message: expect.stringContaining("does not bind") });
	});

	it.each([
		["another customer", { customer: "cus_other" }],
		["another subscription", { subscription: "sub_other" }],
		["another reader binding", { client_reference_id: "reader_other" }],
		["another Stripe mode", { livemode: true }],
		["another checkout mode", { mode: "payment" }],
		["another session ID", { id: "cs_test_other" }],
		["missing sale metadata", { metadata: {} }],
		["another expiry", { expires_at: 1 }],
	])("rejects a stored session whose actual binding names %s", async (_name, patch) => {
		const input = await soldCheckout();
		stripe.retrieve.mockResolvedValue({ ...input.session, ...patch });
		expect((await verifyCheckoutPurchase(input)).status).toBe("rejected");
	});

	it.each([
		["the amount", { unitAmount: 3000 }],
		["the currency", { currency: "usd" }],
		["the interval", { interval: "year" }],
		["the interval count", { intervalCount: 2 }],
		["an unsupported billing shape", { unsupportedFeatures: ["usage_based"] }],
	])("rejects a subscription that changes %s from the recorded offer", async (_name, patch) => {
		const input = await soldCheckout();
		expect((await verifyCheckoutPurchase({ ...input, snapshot: { ...input.snapshot, ...patch } as StripeSubscriptionSnapshot })).status).toBe("rejected");
		expect(stripe.retrieve).not.toHaveBeenCalled();
	});

	it("rejects altered scope metadata rather than granting today's or a caller's scope", async () => {
		const input = await soldCheckout();
		input.snapshot.metadata.ruleScopeType = "collection";
		input.snapshot.metadata.ruleScopeKey = "private";
		expect((await verifyCheckoutPurchase(input)).status).toBe("rejected");
	});

	it("does not fall back to editable current rules when claimed durable proof is missing", async () => {
		const input = await soldCheckout();
		input.snapshot.metadata.emCashCheckoutAttempt = crypto.randomUUID();
		expect((await verifyCheckoutPurchase(input)).status).toBe("rejected");
		delete input.snapshot.metadata.emCashCheckoutAttempt;
		expect((await verifyCheckoutPurchase(input)).status).toBe("rejected");
		delete input.snapshot.metadata.verifiedEmailKey;
		expect(await verifyCheckoutPurchase(input)).toEqual({ status: "legacy" });
	});

	it("retries a paid webhook and fulfills exactly once without the browser return", async () => {
		const { repositories, snapshot, session } = await soldCheckout({ origin: "posts/field-notes" });
		stripe.subscription.mockResolvedValue({
			id: snapshot.id, status: "active", customer: snapshot.customerId, livemode: false, metadata: snapshot.metadata,
			items: { data: [{ current_period_end: 2000000000, price: { unit_amount: 2500, currency: "gbp", recurring: { interval: "month" } } }] },
			latest_invoice: { status: "paid", amount_paid: 2500, status_transitions: { paid_at: 1900000000 } },
		});
		stripe.retrieve.mockRejectedValueOnce(new Error("transient")).mockResolvedValue(session);
		const deliver = () => handleStripeWebhookEvent({ repositories, config, eventType: "checkout.session.completed",
			eventObject: session, resolveContent: async () => null });
		expect(await deliver()).toMatchObject({ status: "failed" });
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		expect(await deliver()).toMatchObject({ status: "processed" });
		expect(await deliver()).toMatchObject({ status: "processed" });
		expect(await repositories.subscriptions.listAll()).toMatchObject([{
			id: "sub_paid", checkoutOrigin: "posts/field-notes", firstPaidAt: new Date(1900000000 * 1000).toISOString(),
		}]);
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
		expect(await repositories.readers.listByEmailKey("buyer@example.com")).toHaveLength(1);
	});

	it("marks temporary processor failures retryable without accepting metadata alone", async () => {
		const input = await soldCheckout();
		stripe.retrieve.mockRejectedValue(new Error("Stripe temporarily unavailable"));
		expect((await verifyCheckoutPurchase(input)).status).toBe("retry");
	});

	it.each([
		{ has_more: false, data: [] },
		{ has_more: true, data: [] },
	])("does not accept an uncertain checkout without one unique session result", async (result) => {
		const input = await soldCheckout({ lostResponse: true });
		stripe.list.mockResolvedValue(result);
		expect((await verifyCheckoutPurchase(input)).status).toBe("retry");
	});

	it("requires the original account key for uncertain recovery, while exact known-session retrieval supports rotation", async () => {
		const unknown = await soldCheckout({ lostResponse: true });
		expect((await verifyCheckoutPurchase({ ...unknown, config: { ...config, stripeSecretKey: "sk_test_other" } })).status).toBe("rejected");
		expect(stripe.list).not.toHaveBeenCalled();
		expect((await verifyCheckoutPurchase(unknown)).status).toBe("verified");
		expect((await verifyCheckoutPurchase({ ...unknown, config: { ...config, stripeSecretKey: "sk_test_rotated_same_account" } })).status).toBe("verified");
		expect(stripe.retrieve).toHaveBeenCalledWith("cs_test_paid");
	});

	it("keeps an unpaid or unfinished checkout pending even if its subscription metadata matches", async () => {
		const input = await soldCheckout();
		stripe.retrieve.mockResolvedValue({ ...input.session, status: "open", payment_status: "unpaid" });
		expect((await verifyCheckoutPurchase(input)).status).toBe("pending");
	});
});

describe("promotional Checkout fulfillment", () => {
	it.each([
		{ name: "20% off", coupon: { percent_off: 20 }, paid: 20 },
		{ name: "£7.50 off", coupon: { amount_off: 750, currency: "gbp" as const }, paid: 17.5 },
		{ name: "100% off", coupon: { percent_off: 100 }, paid: 0 },
	])("fulfills $name from Stripe's paid initial invoice at the frozen base price", async ({ coupon, paid }) => {
		const input = await promotedCheckout(coupon);
		expect(input.snapshot.unsupportedFeatures).toEqual(["discount"]);
		// The authorization belongs to the saved sale even if the offer and
		// promotion-code setting have since changed.
		await input.repositories.rules.delete(rule.id);
		const sync = () => syncSubscription({
			...input, config: { ...input.config, stripeAllowPromotionCodes: false, currency: "usd" },
			subscriptionId: input.snapshot.id, source: "webhook", now: NOW,
		});
		expect(await sync()).toMatchObject({
			status: "synced", hasAccess: true,
			subscription: {
				stripeCustomerId: "cus_paid", verifiedCheckoutEmail: "buyer@example.com", priceUsd: 25,
				currency: "gbp", interval: "month", ruleScopeType: "site", ruleScopeKey: "default",
				paidThrough: PERIOD_END.toISOString(), firstPaidAt: paid > 0 ? NOW.toISOString() : null,
			},
			entitlement: { subjectId: "stripe:cus_paid", status: "active", amountUsd: paid },
		});
		expect(await sync()).toMatchObject({ status: "synced", hasAccess: true });
		expect(stripe.invoice).toHaveBeenCalledExactlyOnceWith("in_initial", { expand: ["total_discount_amounts.discount"] });
		expect(await input.repositories.entitlements.listAll()).toHaveLength(1);
		expect(await input.repositories.readers.listByEmailKey("buyer@example.com")).toMatchObject([{ totalSpentUsd: paid }]);
		expect(await input.repositories.readers.listByEmailKey("editable-stripe@example.com")).toHaveLength(0);
		expect((await input.repositories.analytics.listAll()).filter((event) => event.type === "stripe_paid")).toMatchObject([{ amountUsd: paid }]);
	});

	it.each([
		{ name: "a zero-due membership", percentOff: 100, initialPayment: 0, renewalPayment: 2500 },
		{ name: "a membership with a continuing discount", percentOff: 20, initialPayment: 2000, renewalPayment: 2000 },
	])("extends $name on renewal and records its actual payment once", async ({ percentOff, initialPayment, renewalPayment }) => {
		const input = await promotedCheckout({ percent_off: percentOff }, { duration: renewalPayment === 2500 ? "once" : "forever" });
		const sync = (now: Date) => syncSubscription({ ...input, subscriptionId: input.snapshot.id, source: "webhook", now });
		const firstPaidAt = initialPayment > 0 ? NOW.toISOString() : null;
		expect(await sync(NOW)).toMatchObject({ status: "synced", hasAccess: true, subscription: { firstPaidAt } });
		stripe.subscription.mockResolvedValue({
			...input.subscription, discounts: renewalPayment === 2500 ? [] : input.subscription.discounts,
			items: { data: [{ ...input.subscription.items.data[0], current_period_end: RENEWAL_END.getTime() / 1000 }] },
			latest_invoice: {
				...input.invoice, id: "in_renewal", billing_reason: "subscription_cycle", total: renewalPayment,
				amount_paid: renewalPayment, amount_due: renewalPayment,
				total_discount_amounts: renewalPayment === 2500 ? [] : input.invoice.total_discount_amounts,
				status_transitions: { paid_at: PERIOD_END.getTime() / 1000 },
				lines: { data: [{ period: { start: PERIOD_END.getTime() / 1000, end: RENEWAL_END.getTime() / 1000 } }] },
			},
		});
		expect(await sync(PERIOD_END)).toMatchObject({
			status: "synced", hasAccess: true,
			subscription: { priceUsd: 25, firstPaidAt: firstPaidAt ?? PERIOD_END.toISOString(), paidThrough: RENEWAL_END.toISOString() },
			entitlement: { amountUsd: renewalPayment / 100 },
		});
		await sync(PERIOD_END);
		expect(await input.repositories.entitlements.listAll()).toHaveLength(1);
		expect(await input.repositories.readers.listByEmailKey("buyer@example.com")).toMatchObject([{ totalSpentUsd: (initialPayment + renewalPayment) / 100 }]);
		expect((await input.repositories.analytics.listAll()).filter((event) => event.type === "subscription_renewed")).toMatchObject([{ amountUsd: renewalPayment / 100 }]);
	});

	it("honors a once-only promotion when first seen after the discount has disappeared", async () => {
		const input = await promotedCheckout({ percent_off: 20 });
		const snapshot = { ...input.snapshot, unsupportedFeatures: [], positiveInvoicePaidAt: PERIOD_END.toISOString() };
		expect(await verifyCheckoutPurchase({ ...input, snapshot })).toMatchObject({
			status: "verified", purchase: { priceUsd: 25, initialChargeUsd: 20, initialPaidAt: NOW.toISOString() },
		});
		expect(stripe.invoice).toHaveBeenCalledWith("in_initial", { expand: ["total_discount_amounts.discount"] });
	});

	it("honors a promotion redeemed with a sold free trial even before it reduces an invoice", async () => {
		const input = await promotedCheckout({ percent_off: 20 }, { trialDays: 7 });
		expect(await syncSubscription({ ...input, subscriptionId: input.snapshot.id, source: "webhook", now: NOW })).toMatchObject({
			status: "synced", hasAccess: true, subscription: { priceUsd: 25, status: "trialing", firstPaidAt: null },
			entitlement: { amountUsd: 0 },
		});
	});

	it("rejects discounts when promotions were disabled in the durable sale", async () => {
		const input = await promotedCheckout({ percent_off: 20 }, { promotionCodes: false });
		expect(await verifyCheckoutPurchase({ ...input, config: { ...input.config, stripeAllowPromotionCodes: true } })).toMatchObject({ status: "rejected" });
		expect(stripe.invoice).not.toHaveBeenCalled();
	});

	it.each([
		["a session without an applied code", { discounts: [], total_details: { amount_discount: 0, amount_tax: 0 }, amount_total: 2500 }],
		["a coupon applied outside the promotion-code flow", { discounts: [{ coupon: "coupon_other", promotion_code: null }] }],
		["a promotion-disabled session", { allow_promotion_codes: false }],
		["a different base amount", { amount_subtotal: 3500 }],
		["a different currency", { currency: "usd" }],
		["a mismatched total", { amount_total: 1 }],
		["a non-applicable promotion", { total_details: { amount_discount: 0, amount_tax: 0 }, amount_total: 2500 }],
		["another customer's Checkout", { customer: "cus_other" }],
	])("rejects %s before reading the invoice", async (_name, patch) => {
		const input = await promotedCheckout({ percent_off: 20 });
		stripe.retrieve.mockResolvedValue({ ...input.session, ...patch });
		expect(await syncSubscription({ ...input, subscriptionId: input.snapshot.id, source: "webhook", now: NOW })).toMatchObject({ status: "rejected" });
		expect(stripe.invoice).not.toHaveBeenCalled();
		expect(await input.repositories.entitlements.listAll()).toHaveLength(0);
	});

	it.each([
		["another invoice", { id: "in_foreign" }],
		["another subscription", { parent: { subscription_details: { subscription: "sub_other" } } }],
		["another customer", { customer: "cus_other" }],
		["another mode", { livemode: true }],
		["another currency", { currency: "usd" }],
		["a renewal invoice", { billing_reason: "subscription_cycle" }],
		["a different discount", { total_discount_amounts: [{ amount: 500, discount: { promotion_code: "promo_other" } }] }],
		["an inconsistent discount amount", { total_discount_amounts: [{ amount: 400, discount: { promotion_code: "promo_publisher" } }] }],
		["a different total", { total: 2200 }],
		["an uncollectible invoice", { status: "uncollectible" }],
		["an outstanding payment", { amount_remaining: 2000, amount_paid: 0 }],
	])("rejects %s as evidence of the discounted sale", async (_name, patch) => {
		const input = await promotedCheckout({ percent_off: 20 });
		stripe.invoice.mockResolvedValue({ ...input.invoice, ...patch });
		expect(await syncSubscription({ ...input, subscriptionId: input.snapshot.id, source: "webhook", now: NOW })).toMatchObject({ status: "rejected" });
		expect(await input.repositories.subscriptions.listAll()).toHaveLength(0);
		expect(await input.repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("continues rejecting other unsupported billing features even with a valid promotion", async () => {
		const input = await promotedCheckout({ percent_off: 20 });
		const snapshot = { ...input.snapshot, unsupportedFeatures: ["discount", "quantity"] };
		expect(await verifyCheckoutPurchase({ ...input, snapshot })).toMatchObject({ status: "rejected" });
		expect(stripe.retrieve).not.toHaveBeenCalled();
	});

	it("retries a temporary invoice read failure during lost response recovery", async () => {
		const input = await promotedCheckout({ percent_off: 20 }, { lostResponse: true });
		stripe.invoice.mockRejectedValueOnce(new Error("Stripe temporarily unavailable"));
		const deliver = () => handleStripeWebhookEvent({ ...input, eventType: "checkout.session.completed", eventObject: input.session, resolveContent: async () => null });
		expect(await deliver()).toMatchObject({ status: "failed" });
		expect(await input.repositories.entitlements.listAll()).toHaveLength(0);
		const attemptId = input.snapshot.metadata.emCashCheckoutAttempt!;
		expect((await input.repositories.checkoutAttempts.getById(attemptId))?.record.sessionId).toBeNull();
		expect(await deliver()).toMatchObject({ status: "processed" });
		expect((await input.repositories.checkoutAttempts.getById(attemptId))?.record.sessionId).toBe(input.session.id);
		expect(await input.repositories.entitlements.listAll()).toHaveLength(1);
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("retries an initial invoice that has not finished payment", async () => {
		const input = await promotedCheckout({ amount_off: 750, currency: "gbp" });
		stripe.invoice.mockResolvedValueOnce({ ...input.invoice, status: "open", amount_paid: 0, amount_remaining: input.total });
		const sync = () => syncSubscription({ ...input, subscriptionId: input.snapshot.id, source: "webhook", now: NOW });
		expect(await sync()).toMatchObject({ status: "retry" });
		expect(await input.repositories.entitlements.listAll()).toHaveLength(0);
		expect(await sync()).toMatchObject({ status: "synced", hasAccess: true, entitlement: { amountUsd: 17.5 } });
	});

	it("retains the promotional payment amount when entitlement creation needs a retry", async () => {
		const input = await promotedCheckout({ percent_off: 20 });
		vi.spyOn(input.repositories.entitlements, "createOnceForPayment").mockRejectedValueOnce(new Error("Storage interrupted"));
		const sync = () => syncSubscription({ ...input, subscriptionId: input.snapshot.id, source: "webhook", now: NOW });
		await expect(sync()).rejects.toThrow("Storage interrupted");
		expect(await input.repositories.subscriptions.get(input.snapshot.id)).toMatchObject({ priceUsd: 25, initialChargeUsd: 20 });
		expect(await sync()).toMatchObject({ status: "synced", hasAccess: true, entitlement: { amountUsd: 20 } });
		expect(stripe.invoice).toHaveBeenCalledTimes(1);
		expect(await input.repositories.readers.listByEmailKey("buyer@example.com")).toMatchObject([{ totalSpentUsd: 20 }]);
	});

	it.each([false, true])("keeps full-price Checkout verification with promotion codes enabled=%s", async (promotionCodes) => {
		const input = await soldCheckout({ promotionCodes });
		expect(await verifyCheckoutPurchase(input)).toMatchObject({ status: "verified", purchase: { priceUsd: 25, currency: "gbp" } });
		expect(stripe.invoice).not.toHaveBeenCalled();
	});
});
