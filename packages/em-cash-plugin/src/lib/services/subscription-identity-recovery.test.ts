import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { RuleRecord, SubscriptionRecord } from "../types.js";
import { subscriptionPaymentRef, syncSubscription } from "./subscriptions.js";

const stripe = vi.hoisted(() => ({ retrieve: vi.fn() }));
vi.mock("../payments/stripe-subscriptions.js", async (original) => ({
	...await original<typeof import("../payments/stripe-subscriptions.js")>(),
	retrieveStripeSubscription: stripe.retrieve,
}));

const now = new Date("2026-11-17T12:00:00.000Z");
const end = "2026-12-17T12:00:00.000Z";
const config = createTestConfig({ stripeSecretKey: "sk_test_identity", publicSiteUrl: "https://example.com" });
const rule: RuleRecord = {
	id: "rule-identity", scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 25,
	interval: "month", yearlyPriceUsd: null, trialDays: null, previewMode: "truncate", previewWords: 10,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const record: SubscriptionRecord = {
	id: "sub_identity", stripeCustomerId: "cus_identity", email: "owner@example.com", ruleId: rule.id,
	ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 25, currency: "usd",
	status: "active", currentPeriodEnd: end, paidThrough: end, cancelAtPeriodEnd: false, endedAt: null,
	createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const snapshot: StripeSubscriptionSnapshot = {
	id: record.id, customerId: record.stripeCustomerId, email: record.email, status: "active",
	currentPeriodEnd: end, cancelAtPeriodEnd: false, endedAt: null, interval: "month", intervalCount: 1,
	unitAmount: 2500, currency: "usd", livemode: false, latestInvoicePaid: true,
	metadata: { ruleId: rule.id, ruleModel: "subscription", ruleScopeType: "site", ruleScopeKey: "default" },
};
function sync(repositories: ReturnType<typeof createTestRepositories>) {
	return syncSubscription({ repositories, config, subscriptionId: record.id, source: "webhook", now });
}
async function setup() {
	const repositories = createTestRepositories();
	await repositories.rules.create(rule);
	return repositories;
}
async function existingEntitlement(repositories: ReturnType<typeof createTestRepositories>) {
	await repositories.entitlements.createOnceForPayment({
		subjectType: "user", subjectId: "stripe:cus_identity", contentId: "*", ruleScopeType: "site",
		ruleScopeKey: "default", ruleModel: "subscription", accessType: "subscription", source: "stripe",
		status: "active", amountUsd: 25, paymentRef: subscriptionPaymentRef(record.id),
		createdAt: now.toISOString(), expiresAt: end,
	});
}
beforeEach(() => stripe.retrieve.mockReset().mockResolvedValue({ enabled: true, subscription: snapshot }));

describe("subscription reader identity recovery", () => {
	it("repairs a purchase interrupted after saving its subscription and counts the sale once", async () => {
		const repositories = await setup();
		vi.spyOn(repositories.readers, "recordIdentity").mockRejectedValueOnce(new Error("storage timeout"));
		await expect(sync(repositories)).rejects.toThrow("storage timeout");
		expect(await repositories.subscriptions.get(record.id)).not.toBeNull();
		expect(await repositories.readers.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
		expect(await sync(repositories)).toMatchObject({ status: "synced", hasAccess: true });
		await sync(repositories);
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toEqual([
			expect.objectContaining({ stripeCustomerId: "cus_identity", grantsCount: 1, totalSpentUsd: 25 }),
		]);
		expect((await repositories.analytics.listAll()).filter((event) => event.type === "stripe_paid")).toHaveLength(1);
	});

	it("keeps the sign-in identity available when purchase accounting fails after granting access", async () => {
		const repositories = await setup();
		vi.spyOn(repositories.readers, "recordPurchase").mockRejectedValueOnce(new Error("accounting timeout"));
		await expect(sync(repositories)).rejects.toThrow("accounting timeout");
		expect(await sync(repositories)).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toEqual([
			expect.objectContaining({ stripeCustomerId: "cus_identity" }),
		]);
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
	});

	it.each([false, true])("repairs an imported reader identity when its entitlement already exists: %s", async (hasEntitlement) => {
		const repositories = await setup();
		await repositories.subscriptions.upsert({ ...record, importSource: "restrict-content-pro", importedAt: now.toISOString() });
		if (hasEntitlement) await existingEntitlement(repositories);
		expect(await sync(repositories)).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toEqual([
			expect.objectContaining({ stripeCustomerId: "cus_identity", grantsCount: 0, totalSpentUsd: 0 }),
		]);
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
		expect(await repositories.analytics.listAll()).toEqual([]);
	});

	it("repairs a previously interrupted purchase whose entitlement already exists", async () => {
		const repositories = await setup();
		await repositories.subscriptions.upsert(record);
		await existingEntitlement(repositories);
		expect(await sync(repositories)).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toHaveLength(1);
		expect(await repositories.analytics.listAll()).toEqual([]);
	});

	it("refuses a conflicting reader identity before updating access or moving the mapping", async () => {
		const repositories = await setup();
		await repositories.subscriptions.upsert(record);
		await repositories.readers.recordIdentity({ email: "other@example.com", stripeCustomerId: "cus_identity", now });
		expect(await sync(repositories)).toMatchObject({ status: "rejected", message: expect.stringContaining("identity") });
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toEqual([]);
		expect(await repositories.readers.listByEmailKey("other@example.com")).toHaveLength(1);
		expect(await repositories.entitlements.listAll()).toEqual([]);
		expect(await repositories.subscriptions.get(record.id)).toEqual(record);
	});

	it("checks a competing identity write instead of overwriting its winner with sale accounting", async () => {
		const repositories = await setup();
		const recordIdentity = repositories.readers.recordIdentity.bind(repositories.readers);
		vi.spyOn(repositories.readers, "recordIdentity").mockImplementationOnce((input) =>
			recordIdentity({ ...input, email: "other@example.com" }));
		expect(await sync(repositories)).toMatchObject({ status: "rejected", message: expect.stringContaining("identity") });
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toEqual([]);
		expect(await repositories.readers.listByEmailKey("other@example.com")).toHaveLength(1);
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});

	it("keeps the canonical mailbox through a renewal despite a changed Stripe customer email", async () => {
		const repositories = await setup();
		await repositories.subscriptions.upsert(record);
		await existingEntitlement(repositories);
		stripe.retrieve.mockResolvedValue({ enabled: true, subscription: {
			...snapshot, email: "unverified@example.com", currentPeriodEnd: "2027-01-17T12:00:00.000Z",
		} });
		expect(await sync(repositories)).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.readers.listByEmailKey("owner@example.com")).toEqual([
			expect.objectContaining({ grantsCount: 1, totalSpentUsd: 25 }),
		]);
		expect(await repositories.readers.listByEmailKey("unverified@example.com")).toEqual([]);
	});

	it("refuses a changed Stripe customer on a saved subscription", async () => {
		const repositories = await setup();
		await repositories.subscriptions.upsert(record);
		stripe.retrieve.mockResolvedValue({ enabled: true, subscription: { ...snapshot, customerId: "cus_other" } });
		expect(await sync(repositories)).toMatchObject({ status: "rejected", message: expect.stringContaining("customer") });
		expect(await repositories.subscriptions.get(record.id)).toEqual(record);
		expect(await repositories.readers.listAll()).toEqual([]);
	});
});
