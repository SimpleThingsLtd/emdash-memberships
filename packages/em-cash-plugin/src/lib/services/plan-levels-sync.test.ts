import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";

/*
 * A subscription seen for the first time is checked against the rule named
 * in its metadata, and only that rule. With several plans on one scope, a
 * subscription for one plan cannot be accepted at another plan's price.
 */
const stripeSubscriptionsMock = vi.hoisted(() => ({
	retrieveStripeSubscription: vi.fn(),
	inspectStripeSubscriptionCheckout: vi.fn(),
	createStripeBillingPortalSession: vi.fn(),
}));

vi.mock("../payments/stripe-subscriptions.js", () => ({
	retrieveStripeSubscription: stripeSubscriptionsMock.retrieveStripeSubscription,
	inspectStripeSubscriptionCheckout: stripeSubscriptionsMock.inspectStripeSubscriptionCheckout,
	createStripeBillingPortalSession: stripeSubscriptionsMock.createStripeBillingPortalSession,
}));

import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import { syncSubscription } from "./subscriptions.js";

const NOW = new Date("2026-11-10T12:00:00.000Z");
const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	stripeWebhookSecret: "whsec_123",
	publicSiteUrl: "https://example.com",
});

function plan(id: string, priceUsd: number, createdAt: string): RuleRecord {
	return {
		id,
		scopeType: "collection",
		scopeKey: "videos",
		model: "subscription",
		priceUsd,
		interval: "month",
		yearlyPriceUsd: null,
		trialDays: null,
		previewMode: "truncate",
		previewWords: 20,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt,
		updatedAt: createdAt,
	};
}

const planA = plan("plan-a", 5, "2026-11-01T00:00:00.000Z");
const planB = plan("plan-b", 12, "2026-11-02T00:00:00.000Z");

function snapshot(ruleId: string, unitAmount: number): StripeSubscriptionSnapshot {
	return {
		id: "sub_123",
		status: "active",
		customerId: "cus_123",
		email: null,
		currentPeriodEnd: "2026-12-10T12:00:00.000Z",
		cancelAtPeriodEnd: false,
		endedAt: null,
		interval: "month",
		intervalCount: 1,
		unitAmount,
		currency: "usd",
		livemode: false,
		latestInvoicePaid: true,
		metadata: {
			ruleId,
			ruleModel: "subscription",
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
		},
	};
}

async function syncWith(value: StripeSubscriptionSnapshot) {
	const repositories = createTestRepositories();
	await repositories.rules.create(planA);
	await repositories.rules.create(planB);
	stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue({
		enabled: true,
		subscription: value,
	});
	const outcome = await syncSubscription({
		repositories,
		config,
		subscriptionId: "sub_123",
		source: "webhook",
		now: NOW,
	});
	return { repositories, outcome };
}

describe("first sight of a subscription when a scope has several plans", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	it.each([
		[planA, 500],
		[planB, 1200],
	])("accepts a subscription for $id at its own price", async (chosen, amount) => {
		const { repositories, outcome } = await syncWith(snapshot(chosen.id, amount));

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({
			ruleId: chosen.id,
			priceUsd: chosen.priceUsd,
		});
	});

	it("rejects a subscription for plan B at plan A's price, and grants nothing", async () => {
		const { repositories, outcome } = await syncWith(snapshot(planB.id, 500));

		expect(outcome).toEqual({
			status: "rejected",
			message: "Stripe subscription price does not match the server-side access rule.",
		});
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});
});
