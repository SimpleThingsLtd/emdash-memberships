import { beforeEach, describe, expect, it, vi } from "vitest";

const createSessionMock = vi.fn();
const retrieveSessionMock = vi.fn();
const retrieveSubscriptionMock = vi.fn();
const createPortalSessionMock = vi.fn();

vi.mock("stripe", () => {
	class Stripe {
		checkout = {
			sessions: { create: createSessionMock, retrieve: retrieveSessionMock },
		};
		subscriptions = { retrieve: retrieveSubscriptionMock };
		billingPortal = { sessions: { create: createPortalSessionMock } };
	}

	return { default: Stripe };
});

import { createTestConfig, createTestContent } from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import {
	createStripeBillingPortalSession,
	createStripeSubscriptionCheckoutSession,
	inspectStripeSubscriptionCheckout,
	retrieveStripeSubscription,
	subscriptionIdFromInvoice,
	toSubscriptionSnapshot,
} from "./stripe-subscriptions.js";

const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
});
const content = createTestContent({ url: "https://example.com/posts/demo-post" });
const request = new Request("https://example.com/posts/demo-post");

const rule: RuleRecord = {
	id: "rule-membership",
	scopeType: "site",
	scopeKey: "default",
	model: "subscription",
	priceUsd: 9,
	interval: "month",
	yearlyPriceUsd: 99,
	trialDays: null,
	previewMode: "truncate",
	previewWords: 150,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
};

const PERIOD_END_UNIX = 1_796_904_000;
const PERIOD_END_ISO = new Date(PERIOD_END_UNIX * 1000).toISOString();

function stripeSubscription(overrides: Record<string, unknown> = {}) {
	return {
		id: "sub_123",
		status: "active",
		customer: { id: "cus_123", email: "reader@example.com" },
		cancel_at_period_end: false,
		ended_at: null,
		livemode: false,
		latest_invoice: { id: "in_123", status: "paid" },
		metadata: { ruleId: "rule-membership", ruleModel: "subscription" },
		items: {
			data: [
				{
					id: "si_123",
					current_period_end: PERIOD_END_UNIX,
					price: { id: "price_123", unit_amount: 900, currency: "USD", recurring: { interval: "month" } },
				},
			],
		},
		...overrides,
	};
}

describe("createStripeSubscriptionCheckoutSession", () => {
	beforeEach(() => {
		createSessionMock.mockReset();
		createSessionMock.mockResolvedValue({
			id: "cs_test_sub",
			url: "https://checkout.stripe.com/c/pay/cs_test_sub",
		});
	});

	it("creates a subscription-mode session priced from the rule", async () => {
		const result = await createStripeSubscriptionCheckoutSession({
			config,
			request,
			content,
			rule,
			interval: "month",
			readerId: "reader-1",
		});

		expect(result).toEqual({
			enabled: true,
			redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_sub",
			sessionId: "cs_test_sub",
		});
		const params = createSessionMock.mock.calls[0]?.[0];
		expect(params).toMatchObject({
			mode: "subscription",
			allow_promotion_codes: false,
			client_reference_id: "reader-1",
			line_items: [
				{
					quantity: 1,
					price_data: {
						currency: "usd",
						unit_amount: 900,
						recurring: { interval: "month" },
					},
				},
			],
		});
		expect(params.subscription_data.metadata).toMatchObject({
			ruleId: "rule-membership",
			ruleModel: "subscription",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			interval: "month",
			priceUsd: "9",
			entryId: content.entryId,
		});
		expect(params.subscription_data.trial_period_days).toBeUndefined();
		expect(params.success_url).toBe(
			"https://example.com/posts/demo-post?em_cash_checkout=success&em_cash_mode=subscription&session_id={CHECKOUT_SESSION_ID}",
		);
		expect(params.cancel_url).toBe(
			"https://example.com/posts/demo-post?em_cash_checkout=cancelled",
		);
	});

	it("refuses a checkout with neither an entry nor a return path, without calling Stripe", async () => {
		const result = await createStripeSubscriptionCheckoutSession({
			config,
			request,
			rule,
			interval: "month",
		});

		expect(result).toEqual({ enabled: true, error: "Checkout needs a page to return to." });
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("charges the yearly price for the yearly interval", async () => {
		await createStripeSubscriptionCheckoutSession({
			config,
			request,
			content,
			rule,
			interval: "year",
		});

		const params = createSessionMock.mock.calls[0]?.[0];
		expect(params.line_items[0].price_data).toMatchObject({
			unit_amount: 9900,
			recurring: { interval: "year" },
		});
		expect(params.client_reference_id).toBeUndefined();
	});

	it("refuses an interval the rule does not offer", async () => {
		const result = await createStripeSubscriptionCheckoutSession({
			config,
			request,
			content,
			rule: { ...rule, yearlyPriceUsd: null },
			interval: "year",
		});

		expect(result).toEqual({
			enabled: true,
			error: "This membership does not offer that billing interval.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("adds a free trial and promotion codes only when configured", async () => {
		await createStripeSubscriptionCheckoutSession({
			config: { ...config, stripeAllowPromotionCodes: true },
			request,
			content,
			rule: { ...rule, trialDays: 7 },
			interval: "month",
		});

		const params = createSessionMock.mock.calls[0]?.[0];
		expect(params.allow_promotion_codes).toBe(true);
		expect(params.subscription_data.trial_period_days).toBe(7);
	});

	it("stays disabled without a Stripe key", async () => {
		const result = await createStripeSubscriptionCheckoutSession({
			config: { ...config, stripeSecretKey: null },
			request,
			content,
			rule,
			interval: "month",
		});

		expect(result).toEqual({ enabled: false, error: "Stripe is not configured" });
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("reports Stripe's error message when the session cannot be created", async () => {
		createSessionMock.mockRejectedValue(new Error("No such price"));

		const result = await createStripeSubscriptionCheckoutSession({
			config,
			request,
			content,
			rule,
			interval: "month",
		});

		expect(result).toEqual({ enabled: true, error: "No such price" });
	});

	it("bills a pound site in pounds", async () => {
		await createStripeSubscriptionCheckoutSession({
			config: { ...config, currency: "gbp" },
			request,
			content,
			rule: { ...rule, priceUsd: 25 },
			interval: "month",
		});

		expect(createSessionMock.mock.calls[0]?.[0]).toMatchObject({
			mode: "subscription",
			line_items: [
				{
					price_data: {
						currency: "gbp",
						unit_amount: 2500,
						recurring: { interval: "month" },
					},
				},
			],
		});
	});

	it("never calls Stripe when the configured currency is unsupported", async () => {
		const result = await createStripeSubscriptionCheckoutSession({
			config: { ...config, currency: "usdc" },
			request,
			content,
			rule,
			interval: "month",
		});

		expect(result.enabled).toBe(true);
		expect(result.error).toContain('EM_CASH_CURRENCY "usdc" is not supported');
		expect(createSessionMock).not.toHaveBeenCalled();
	});
});

describe("toSubscriptionSnapshot", () => {
	it("reports unsupported billing shapes instead of silently reading only the first price", () => {
		const item = stripeSubscription().items.data[0]!;
		const cases: Array<[Record<string, unknown>, string]> = [
			[{ items: { data: [item, item] } }, "multiple_items"],
			[{ items: { data: [item], has_more: true } }, "multiple_items"],
			[{ items: { data: [{ ...item, quantity: 2 }] } }, "quantity"],
			[{ pause_collection: { behavior: "void" } }, "paused_collection"],
			[{ schedule: "sub_sched_test" }, "schedule"],
			[{ discounts: ["di_test"] }, "discount"],
			[{ collection_method: "send_invoice" }, "non_automatic_collection"],
			[{ automatic_tax: { enabled: true } }, "tax"],
			[{ items: { data: [{ ...item, price: { ...item.price, recurring: { interval: "month", usage_type: "metered" } } }] } }, "metered_price"],
		];
		for (const [overrides, feature] of cases) {
			expect(toSubscriptionSnapshot(stripeSubscription(overrides))?.unsupportedFeatures).toContain(feature);
		}
	});

	it("reads the billing period from the subscription item", () => {
		expect(toSubscriptionSnapshot(stripeSubscription())).toEqual({
			id: "sub_123",
			productId: undefined,
			status: "active",
			customerId: "cus_123",
			email: "reader@example.com",
			currentPeriodEnd: PERIOD_END_ISO,
			cancelAtPeriodEnd: false,
			endedAt: null,
			interval: "month",
			intervalCount: 1,
			unitAmount: 900,
			currency: "usd",
			livemode: false,
			latestInvoicePaid: true,
			invoicePaid: true,
			itemId: "si_123",
			priceId: "price_123",
			quantity: 1,
			pendingUpdate: false,
			latestInvoiceAmountPaid: null,
			positiveInvoicePaidAt: null,
			recurringAmountMinor: 900,
			trialStartedAt: null,
			trialEndsAt: null,
			metadata: { ruleId: "rule-membership", ruleModel: "subscription" },
			unsupportedFeatures: [],
			createdAt: null,
			customerName: null,
			latestInvoiceId: "in_123",
			cancelAt: null,
			cancellationReason: null,
		});
	});

	it("reads a subscription whose email-only dates are out of range, without them", () => {
		const snapshot = toSubscriptionSnapshot(stripeSubscription({ created: 1e20, cancel_at: 1e20 }));

		expect(snapshot.createdAt).toBeNull();
		expect(snapshot.cancelAt).toBeNull();
		expect(snapshot.status).toBe("active");
	});

	it("reads what membership emails need: created, customer name, cancel date and reason", () => {
		const snapshot = toSubscriptionSnapshot(
			stripeSubscription({
				created: PERIOD_END_UNIX - 30 * 86_400,
				cancel_at: PERIOD_END_UNIX,
				cancellation_details: { reason: "cancellation_requested" },
				customer: { id: "cus_123", email: "reader@example.com", name: "Ada Reader" },
			}),
		);

		expect(snapshot).toMatchObject({
			createdAt: new Date((PERIOD_END_UNIX - 30 * 86_400) * 1000).toISOString(),
			customerName: "Ada Reader",
			cancelAt: PERIOD_END_ISO,
			cancellationReason: "cancellation_requested",
			cancelAtPeriodEnd: true,
		});
	});

	it("falls back to the period on the subscription for older API versions", () => {
		const snapshot = toSubscriptionSnapshot(
			stripeSubscription({
				current_period_end: PERIOD_END_UNIX,
				items: {
					data: [{ price: { unit_amount: 900, currency: "usd", recurring: { interval: "year" } } }],
				},
			}),
		);

		expect(snapshot?.currentPeriodEnd).toBe(PERIOD_END_ISO);
		expect(snapshot?.interval).toBe("year");
	});

	it("keeps how many intervals a billing period spans", () => {
		const quarterly = toSubscriptionSnapshot(
			stripeSubscription({
				items: {
					data: [
						{
							current_period_end: PERIOD_END_UNIX,
							price: {
								unit_amount: 2700,
								currency: "usd",
								recurring: { interval: "month", interval_count: 3 },
							},
						},
					],
				},
			}),
		);
		expect(quarterly).toMatchObject({ interval: "month", intervalCount: 3, unitAmount: 2700 });
		// A count that is not a positive whole number cannot be read.
		for (const interval_count of [0, 1.5, "3", null]) {
			const odd = toSubscriptionSnapshot(
				stripeSubscription({
					items: {
						data: [{ price: { unit_amount: 900, currency: "usd", recurring: { interval: "month", interval_count } } }],
					},
				}),
			);
			expect(odd?.intervalCount).toBeNull();
		}
	});

	it("treats an unexpanded customer and an open invoice as unknown email and unpaid", () => {
		const snapshot = toSubscriptionSnapshot(
			stripeSubscription({ customer: "cus_123", latest_invoice: { status: "open" } }),
		);

		expect(snapshot).toMatchObject({
			customerId: "cus_123",
			email: null,
			latestInvoicePaid: false,
		});
	});

	it("reads a cancellation the billing portal scheduled with cancel_at", () => {
		// Seen in Stripe test mode: the portal sets cancel_at to the period end
		// and leaves cancel_at_period_end false.
		expect(
			toSubscriptionSnapshot(
				stripeSubscription({ cancel_at_period_end: false, cancel_at: PERIOD_END_UNIX }),
			)?.cancelAtPeriodEnd,
		).toBe(true);
		expect(
			toSubscriptionSnapshot(stripeSubscription({ cancel_at_period_end: true, cancel_at: null }))
				?.cancelAtPeriodEnd,
		).toBe(true);
		// A cancellation set for a later period does not end this one.
		expect(
			toSubscriptionSnapshot(
				stripeSubscription({ cancel_at_period_end: false, cancel_at: PERIOD_END_UNIX + 86_400 * 31 }),
			)?.cancelAtPeriodEnd,
		).toBe(false);
		expect(
			toSubscriptionSnapshot(stripeSubscription({ cancel_at_period_end: false, cancel_at: null }))
				?.cancelAtPeriodEnd,
		).toBe(false);
	});

	it("counts a paid invoice only when it bills the current period", () => {
		const line = (end: number) => ({ period: { start: end - 2_592_000, end } });
		// The invoice that paid for this period.
		expect(
			toSubscriptionSnapshot(
				stripeSubscription({
					latest_invoice: { status: "paid", lines: { data: [line(PERIOD_END_UNIX)] } },
				}),
			)?.latestInvoicePaid,
		).toBe(true);
		// Seen in Stripe test mode: resetting the billing cycle anchor with no
		// proration (flexible billing mode) moves the period end on and
		// creates no invoice, so the latest paid invoice is for the old period.
		expect(
			toSubscriptionSnapshot(
				stripeSubscription({
					latest_invoice: { status: "paid", lines: { data: [line(PERIOD_END_UNIX - 7)] } },
				}),
			)?.latestInvoicePaid,
		).toBe(false);
		// A proration invoice holds a credit for the old period and a charge
		// for the new one. The charge covers the period.
		expect(
			toSubscriptionSnapshot(
				stripeSubscription({
					latest_invoice: {
						status: "paid",
						lines: { data: [line(PERIOD_END_UNIX - 7), line(PERIOD_END_UNIX)] },
					},
				}),
			)?.latestInvoicePaid,
		).toBe(true);
		// Without lines to read, a paid invoice is taken at its word.
		expect(
			toSubscriptionSnapshot(stripeSubscription({ latest_invoice: { status: "paid", lines: { data: [] } } }))
				?.latestInvoicePaid,
		).toBe(true);
	});

	it("maps an unknown status to incomplete and rejects non-subscriptions", () => {
		expect(toSubscriptionSnapshot(stripeSubscription({ status: "mystery" }))?.status).toBe(
			"incomplete",
		);
		expect(toSubscriptionSnapshot(null)).toBeNull();
		expect(toSubscriptionSnapshot({})).toBeNull();
	});
});

describe("retrieveStripeSubscription", () => {
	beforeEach(() => {
		retrieveSubscriptionMock.mockReset();
	});

	it("expands the customer and latest invoice", async () => {
		retrieveSubscriptionMock.mockResolvedValue(stripeSubscription());

		const result = await retrieveStripeSubscription({ config, subscriptionId: "sub_123" });

		expect(retrieveSubscriptionMock).toHaveBeenCalledWith("sub_123", {
			expand: ["customer", "latest_invoice", "discounts.source.coupon", "items.data.discounts"],
		});
		expect(result.subscription?.id).toBe("sub_123");
	});

	it("rejects a live subscription read with a test key", async () => {
		retrieveSubscriptionMock.mockResolvedValue(stripeSubscription({ livemode: true }));

		const result = await retrieveStripeSubscription({ config, subscriptionId: "sub_123" });

		expect(result).toMatchObject({ enabled: true, subscription: null });
		expect(result.error).toContain("livemode");
	});
});

describe("inspectStripeSubscriptionCheckout", () => {
	beforeEach(() => {
		retrieveSessionMock.mockReset();
	});

	function session(overrides: Record<string, unknown> = {}) {
		return {
			id: "cs_test_sub",
			mode: "subscription",
			status: "complete",
			payment_status: "paid",
			livemode: false,
			created: 1_794_312_000,
			subscription: "sub_123",
			customer_details: { email: "reader@example.com" },
			...overrides,
		};
	}

	it("returns the subscription a completed session created", async () => {
		retrieveSessionMock.mockResolvedValue(session());

		const result = await inspectStripeSubscriptionCheckout({ config, sessionId: "cs_test_sub" });

		expect(result).toEqual({
			enabled: true,
			subscriptionId: "sub_123",
			email: "reader@example.com",
			createdAt: new Date(1_794_312_000 * 1000).toISOString(),
			clientReferenceId: null,
		});
	});

	it("reports the reader cookie the checkout was started with", async () => {
		retrieveSessionMock.mockResolvedValue(session({ client_reference_id: "reader-1" }));

		const result = await inspectStripeSubscriptionCheckout({ config, sessionId: "cs_test_sub" });

		expect(result.clientReferenceId).toBe("reader-1");
	});

	it("accepts a trial that needed no payment", async () => {
		retrieveSessionMock.mockResolvedValue(session({ payment_status: "no_payment_required" }));

		const result = await inspectStripeSubscriptionCheckout({ config, sessionId: "cs_test_sub" });

		expect(result.subscriptionId).toBe("sub_123");
	});

	it.each([
		["a one-off payment session", { mode: "payment" }, "subscription mode"],
		["an unfinished session", { status: "open" }, "complete"],
		["an unpaid session", { payment_status: "unpaid" }, "not paid"],
		["a live session read with a test key", { livemode: true }, "livemode"],
		["a session with no subscription", { subscription: null }, "no subscription"],
	])("rejects %s", async (_label, overrides, message) => {
		retrieveSessionMock.mockResolvedValue(session(overrides));

		const result = await inspectStripeSubscriptionCheckout({ config, sessionId: "cs_test_sub" });

		expect(result.subscriptionId).toBeNull();
		expect(result.error).toContain(message);
	});
});

describe("createStripeBillingPortalSession", () => {
	beforeEach(() => {
		createPortalSessionMock.mockReset();
	});

	it("opens a portal session for the customer", async () => {
		createPortalSessionMock.mockResolvedValue({ url: "https://billing.stripe.com/p/session" });

		const result = await createStripeBillingPortalSession({
			config,
			customerId: "cus_123",
			returnUrl: "https://example.com/posts/demo-post",
		});

		expect(createPortalSessionMock).toHaveBeenCalledWith({
			customer: "cus_123",
			return_url: "https://example.com/posts/demo-post",
		});
		expect(result).toEqual({ enabled: true, url: "https://billing.stripe.com/p/session" });
	});

	it("reports Stripe's reason when the portal is not set up", async () => {
		createPortalSessionMock.mockRejectedValue(
			new Error("No configuration provided and your default has not been created."),
		);

		const result = await createStripeBillingPortalSession({
			config,
			customerId: "cus_123",
			returnUrl: "https://example.com/",
		});

		expect(result.enabled).toBe(true);
		expect(result.url).toBeUndefined();
		expect(result.error).toContain("No configuration provided");
	});
});

describe("subscriptionIdFromInvoice", () => {
	it("reads the current and the older invoice shapes", () => {
		expect(
			subscriptionIdFromInvoice({
				parent: { subscription_details: { subscription: "sub_new" } },
			}),
		).toBe("sub_new");
		expect(subscriptionIdFromInvoice({ subscription: "sub_old" })).toBe("sub_old");
		expect(subscriptionIdFromInvoice({ subscription: { id: "sub_expanded" } })).toBe(
			"sub_expanded",
		);
	});

	it("returns null for an invoice that belongs to no subscription", () => {
		expect(subscriptionIdFromInvoice({ parent: null })).toBeNull();
		expect(subscriptionIdFromInvoice(null)).toBeNull();
	});
});
