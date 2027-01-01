import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const stripeSubscriptionsMock = vi.hoisted(() => ({
	createStripeSubscriptionCheckoutSession: vi.fn(),
	retrieveStripeSubscription: vi.fn(),
	inspectStripeSubscriptionCheckout: vi.fn(),
	createStripeBillingPortalSession: vi.fn(),
}));

vi.mock("../payments/stripe-subscriptions.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../payments/stripe-subscriptions.js")>();
	return {
		...actual,
		createStripeSubscriptionCheckoutSession:
			stripeSubscriptionsMock.createStripeSubscriptionCheckoutSession,
		retrieveStripeSubscription: stripeSubscriptionsMock.retrieveStripeSubscription,
		inspectStripeSubscriptionCheckout: stripeSubscriptionsMock.inspectStripeSubscriptionCheckout,
		createStripeBillingPortalSession: stripeSubscriptionsMock.createStripeBillingPortalSession,
	};
});

import {
	createCountedTestRepositories,
	createTestConfig,
	createTestContent,
	createTestRepositories,
} from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import { protectionRuleId } from "../repositories/rules.js";
import { handleCheckout, handleStripeWebhookEvent } from "./checkout.js";
import { subscriptionPaymentRef } from "./subscriptions.js";

const content = createTestContent();
const resolveContent = vi.fn(async () => content);
const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	stripeWebhookSecret: "whsec_123",
	publicSiteUrl: "https://example.com",
});

const membershipRule: RuleRecord = {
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

const FUTURE_PERIOD_END = "2099-01-01T00:00:00.000Z";

afterEach(() => {
	vi.useRealTimers();
});

function activeSnapshot(overrides: Record<string, unknown> = {}) {
	return {
		enabled: true,
		subscription: {
			id: "sub_123",
			status: "active",
			customerId: "cus_123",
			email: "reader@example.com",
			currentPeriodEnd: FUTURE_PERIOD_END,
			cancelAtPeriodEnd: false,
			endedAt: null,
			interval: "month",
			intervalCount: 1,
			unitAmount: 900,
			currency: "usd",
			livemode: false,
			latestInvoicePaid: true,
			metadata: {
				ruleId: "rule-membership",
				ruleModel: "subscription",
				ruleScopeType: "site",
				ruleScopeKey: "default",
			},
			...overrides,
		},
	};
}

async function repositoriesWithMembership() {
	const repositories = createTestRepositories();
	await repositories.rules.create(membershipRule);
	return repositories;
}

beforeEach(() => {
	for (const mock of Object.values(stripeSubscriptionsMock)) mock.mockReset();
	stripeSubscriptionsMock.createStripeSubscriptionCheckoutSession.mockImplementation(async (input) => input.prepareOnly ? {
		enabled: true,
		params: { mode: "subscription", customer_email: input.verifiedEmailKey },
	} : {
		enabled: true,
		redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_sub",
		sessionId: "cs_test_sub",
	});
	stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(activeSnapshot());
});

describe("membership checkout", () => {
	async function createRequest(repositories: ReturnType<typeof createTestRepositories>) {
		const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
		return new Request("https://example.com/_emdash/api/plugins/em-cash/checkout", { method: "POST", headers: { cookie: `em_cash_session=${token}` } });
	}

	it("starts a subscription checkout for a membership rule", async () => {
		const repositories = await repositoriesWithMembership();

		const result = await handleCheckout({
			repositories,
			config,
			request: await createRequest(repositories),
			payload: { action: "create", collection: "posts", entryId: content.entryId, slug: content.slug },
			resolveContent,
			readerId: "reader-1",
		});

		expect(result).toMatchObject({
			enabled: true,
			redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_sub",
		});
		expect(
			stripeSubscriptionsMock.createStripeSubscriptionCheckoutSession,
		).toHaveBeenCalledWith(
			expect.objectContaining({
				rule: expect.objectContaining({ id: "rule-membership", priceUsd: 9 }),
				interval: "month",
				readerId: "reader-1",
			}),
		);
		const started = (await repositories.analytics.listAll()).find(
			(event) => event.type === "stripe_checkout_started",
		);
		expect(started).toMatchObject({
			amountUsd: 9,
			metadata: { ruleModel: "subscription", interval: "month" },
		});
	});

	it.each(["content", "tag", "category"] as const)("uses the original plan price and scope for a %s protection", async (scope) => {
		const repositories = createTestRepositories();
		const plan = { ...membershipRule, scopeType: "collection" as const, scopeKey: "videos" };
		await repositories.rules.create(plan);
		const key = scope === "content" ? content.contentId : "press";
		await repositories.rules.create({
			...plan, id: await protectionRuleId(scope, key), scopeType: scope, scopeKey: key,
			requiredPlanId: plan.id, priceUsd: 2,
		});
		const request = await createRequest(repositories);
		const result = await handleCheckout({
			repositories, config, request,
			payload: { action: "create", collection: "posts", entryId: content.entryId, slug: content.slug },
			resolveContent: async () => ({ ...content, terms: scope === "content" ? [] : [{ taxonomy: scope, id: key, label: "Press" }] }),
			readerId: "reader-1",
		});
		expect(result.redirectUrl).toBe("https://checkout.stripe.com/c/pay/cs_test_sub");
		expect(stripeSubscriptionsMock.createStripeSubscriptionCheckoutSession).toHaveBeenCalledWith(
			expect.objectContaining({ rule: plan, interval: "month" }),
		);
		expect((await repositories.analytics.listAll()).find((event) => event.type === "stripe_checkout_started"))
			.toMatchObject({ amountUsd: 9, metadata: { ruleScopeKey: "videos" } });
	});

	it("lets the browser pick the yearly interval but never the price", async () => {
		const repositories = await repositoriesWithMembership();

		await handleCheckout({
			repositories,
			config,
			request: await createRequest(repositories),
			payload: {
				action: "create",
				collection: "posts",
				entryId: content.entryId,
				slug: content.slug,
				interval: "year",
				// A hostile browser adds fields the server never reads.
				...({ priceUsd: 0.01, rule: { priceUsd: 0.01 } } as object),
			},
			resolveContent,
		});

		const call =
			stripeSubscriptionsMock.createStripeSubscriptionCheckoutSession.mock.calls[0]?.[0];
		expect(call.interval).toBe("year");
		expect(call.rule).toMatchObject({ priceUsd: 9, yearlyPriceUsd: 99 });
		const started = (await repositories.analytics.listAll()).find(
			(event) => event.type === "stripe_checkout_started",
		);
		expect(started?.amountUsd).toBe(99);
	});

	it("finalizes a returning subscriber when the return URL carries the subscription hint", async () => {
		// handleCheckout reads the clock; the period ends in 2099.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-11-10T12:00:00.000Z"));
		const repositories = await repositoriesWithMembership();
		stripeSubscriptionsMock.inspectStripeSubscriptionCheckout.mockResolvedValue({
			enabled: true,
			subscriptionId: "sub_123",
			email: "reader@example.com",
			createdAt: new Date().toISOString(),
		});

		const result = await handleCheckout({
			repositories,
			config,
			request: new Request("https://example.com/posts/demo-post"),
			payload: { action: "finalize", sessionId: "cs_test_sub", mode: "subscription" },
			resolveContent,
		});

		expect(result).toMatchObject({ enabled: true, finalized: true });
		expect(result.cookies?.[0]).toMatchObject({ name: "em_cash_session", secure: true });
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
	});
});

describe("membership webhook events", () => {
	function webhook(
		repositories: ReturnType<typeof createTestRepositories>,
		eventType: string,
		eventObject: Record<string, unknown>,
	) {
		return handleStripeWebhookEvent({
			repositories,
			config,
			eventType,
			sessionId: typeof eventObject.id === "string" ? eventObject.id : undefined,
			eventObject,
			resolveContent,
		});
	}

	it.each([
		["customer.subscription.created", { id: "sub_123" }],
		["customer.subscription.updated", { id: "sub_123" }],
		["customer.subscription.deleted", { id: "sub_123" }],
		["invoice.paid", { id: "in_1", parent: { subscription_details: { subscription: "sub_123" } } }],
		["invoice.payment_failed", { id: "in_1", subscription: "sub_123" }],
		[
			"checkout.session.completed",
			{
				id: "cs_test_sub",
				mode: "subscription",
				subscription: "sub_123",
				customer_details: { email: "reader@example.com" },
			},
		],
	])("re-reads the subscription from Stripe on %s", async (eventType, eventObject) => {
		const repositories = await repositoriesWithMembership();

		const result = await webhook(repositories, eventType, eventObject);

		expect(result).toMatchObject({
			enabled: true,
			status: "processed",
			processedSessionId: "sub_123",
		});
		expect(stripeSubscriptionsMock.retrieveStripeSubscription).toHaveBeenCalledWith({
			config,
			subscriptionId: "sub_123",
		});
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
		).toMatchObject({ status: "active", accessType: "subscription" });
	});

	it("trusts Stripe's current state, not the state in the event", async () => {
		const repositories = await repositoriesWithMembership();
		await webhook(repositories, "customer.subscription.created", { id: "sub_123" });

		// A late "active" event arrives after the subscription was cancelled.
		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ status: "canceled", endedAt: "2026-11-12T00:00:00.000Z" }),
		);
		await webhook(repositories, "customer.subscription.updated", {
			id: "sub_123",
			status: "active",
		});

		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
		).toMatchObject({ status: "expired" });
	});

	it("ignores invoices and subscriptions that are not EmDash Memberships memberships", async () => {
		const repositories = await repositoriesWithMembership();
		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ metadata: {} }),
		);

		const foreign = await webhook(repositories, "customer.subscription.created", {
			id: "sub_other",
		});
		const oneOffInvoice = await webhook(repositories, "invoice.paid", { id: "in_2", parent: null });

		expect(foreign.status).toBe("ignored");
		expect(oneOffInvoice.status).toBe("ignored");
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("reports a failure so Stripe retries when its API errors", async () => {
		const repositories = await repositoriesWithMembership();
		stripeSubscriptionsMock.retrieveStripeSubscription.mockRejectedValue(
			new Error("Stripe API timeout"),
		);

		const result = await webhook(repositories, "invoice.paid", {
			id: "in_1",
			subscription: "sub_123",
		});

		expect(result).toMatchObject({ status: "failed", message: "Stripe API timeout" });
	});

	it("stays disabled without a webhook signing secret", async () => {
		const repositories = await repositoriesWithMembership();

		const result = await handleStripeWebhookEvent({
			repositories,
			config: { ...config, stripeWebhookSecret: null },
			eventType: "customer.subscription.updated",
			sessionId: "sub_123",
			eventObject: { id: "sub_123" },
			resolveContent,
		});

		expect(result.status).toBe("disabled");
		expect(stripeSubscriptionsMock.retrieveStripeSubscription).not.toHaveBeenCalled();
	});
});

describe("signing a reader out when a webhook ends their membership outright", () => {
	async function siteWithSession() {
		const { repositories, storage, kv } = createCountedTestRepositories();
		await repositories.rules.create(membershipRule);
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_123" }],
			expiresAt: null,
		});
		return { kv, repositories, storage, token };
	}

	function webhookWithKv(
		repositories: ReturnType<typeof createCountedTestRepositories>["repositories"],
		kv: ReturnType<typeof createCountedTestRepositories>["kv"],
		eventType: string,
		eventObject: Record<string, unknown>,
		configOverrides: Partial<typeof config> = {},
	) {
		return handleStripeWebhookEvent({
			repositories,
			config: { ...config, ...configOverrides },
			eventType,
			sessionId: typeof eventObject.id === "string" ? eventObject.id : undefined,
			eventObject,
			resolveContent,
			kv,
		});
	}

	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(activeSnapshot());
	});

	it("is left alone by default, even for an outright cancellation", async () => {
		const { kv, repositories, token } = await siteWithSession();
		await webhookWithKv(repositories, kv, "customer.subscription.created", { id: "sub_123" });

		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ status: "canceled", endedAt: "2026-11-12T00:00:00.000Z" }),
		);
		await webhookWithKv(repositories, kv, "customer.subscription.deleted", { id: "sub_123" });

		expect(await repositories.sessions.get(token)).not.toBeNull();
	});

	it("revokes the session once the setting is on and the subscription ends outright", async () => {
		const { kv, repositories, token } = await siteWithSession();
		await webhookWithKv(repositories, kv, "customer.subscription.created", { id: "sub_123" });

		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ status: "canceled", endedAt: "2026-11-12T00:00:00.000Z" }),
		);
		await webhookWithKv(repositories, kv, "customer.subscription.deleted", { id: "sub_123" }, { signOutEndedSubscriptions: true });

		expect(await repositories.sessions.get(token)).toBeNull();
	});

	it("does not revoke a merely scheduled cancellation", async () => {
		const { kv, repositories, token } = await siteWithSession();
		await webhookWithKv(repositories, kv, "customer.subscription.created", { id: "sub_123" });

		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ cancelAtPeriodEnd: true }),
		);
		await webhookWithKv(repositories, kv, "customer.subscription.updated", { id: "sub_123" }, { signOutEndedSubscriptions: true });

		expect(await repositories.sessions.get(token)).not.toBeNull();
	});

	it("does not revoke a payment that is only past due, within grace", async () => {
		const { kv, repositories, token } = await siteWithSession();
		await webhookWithKv(repositories, kv, "customer.subscription.created", { id: "sub_123" });

		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ status: "past_due", latestInvoicePaid: false }),
		);
		await webhookWithKv(repositories, kv, "customer.subscription.updated", { id: "sub_123" }, { signOutEndedSubscriptions: true });

		expect(await repositories.sessions.get(token)).not.toBeNull();
	});

	it("is idempotent: a repeated or out-of-order webhook for the same ending signs out and records it once", async () => {
		const { kv, repositories, storage, token } = await siteWithSession();
		await webhookWithKv(repositories, kv, "customer.subscription.created", { id: "sub_123" });

		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue(
			activeSnapshot({ status: "canceled", endedAt: "2026-11-12T00:00:00.000Z" }),
		);
		await webhookWithKv(repositories, kv, "customer.subscription.deleted", { id: "sub_123" }, { signOutEndedSubscriptions: true });
		// Stripe redelivers the same event, and a late "updated" for the same
		// ending arrives after it.
		await webhookWithKv(repositories, kv, "customer.subscription.deleted", { id: "sub_123" }, { signOutEndedSubscriptions: true });
		await webhookWithKv(repositories, kv, "customer.subscription.updated", { id: "sub_123" }, { signOutEndedSubscriptions: true });

		expect(await repositories.sessions.get(token)).toBeNull();
		expect((await storage.member_events.query({ where: { type: "member.signed_out" } })).items).toHaveLength(1);
	});
});

describe("refund webhook events", () => {
	async function repositoriesWithPurchase() {
		const repositories = createTestRepositories();
		await repositories.entitlements.createOnceForPayment({
			subjectType: "email",
			subjectId: "reader@example.com",
			contentId: "posts/demo-post",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
			ruleModel: "per-article",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 0.5,
			paymentRef: "stripe:pi_123",
			createdAt: "2026-11-01T00:00:00.000Z",
			expiresAt: null,
		});
		return repositories;
	}

	function refund(
		repositories: ReturnType<typeof createTestRepositories>,
		charge: Record<string, unknown>,
	) {
		return handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "charge.refunded",
			sessionId: "ch_123",
			eventObject: { id: "ch_123", ...charge },
			resolveContent,
		});
	}

	it("revokes a one-off purchase when its charge is fully refunded", async () => {
		const repositories = await repositoriesWithPurchase();

		const result = await refund(repositories, { payment_intent: "pi_123", refunded: true });
		await refund(repositories, { payment_intent: "pi_123", refunded: true });

		expect(result.status).toBe("processed");
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_123")).toMatchObject({
			status: "refunded",
		});
		expect(
			await repositories.entitlements.findActiveForContent(
				["reader@example.com"],
				"posts/demo-post",
				new Date().toISOString(),
			),
		).toBeNull();
		expect(
			(await repositories.analytics.listAll()).filter((event) => event.type === "stripe_refunded"),
		).toHaveLength(1);
	});

	it("keeps access after a partial refund", async () => {
		const repositories = await repositoriesWithPurchase();

		const result = await refund(repositories, { payment_intent: "pi_123", refunded: false });

		expect(result.status).toBe("ignored");
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_123")).toMatchObject({
			status: "active",
		});
	});

	it("ignores refunds for payments EmDash Memberships did not take", async () => {
		const repositories = await repositoriesWithPurchase();

		const result = await refund(repositories, { payment_intent: "pi_other", refunded: true });

		expect(result.status).toBe("ignored");
	});
});
