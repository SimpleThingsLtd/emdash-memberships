import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";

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

import { createTestConfig, createTestRepositories, InMemoryKv } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type RuleRecord } from "../types.js";
import {
	entitlementStateFor,
	finalizeSubscriptionCheckout,
	openBillingPortal,
	sanitizeReturnPath,
	subscriptionPaymentRef,
	syncSubscription,
} from "./subscriptions.js";

const DAY_IN_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-10T12:00:00.000Z");
const PERIOD_ONE_END = "2026-12-10T12:00:00.000Z";
const PERIOD_TWO_END = "2027-01-10T12:00:00.000Z";

function daysAfter(iso: string, days: number): string {
	return new Date(new Date(iso).getTime() + days * DAY_IN_MS).toISOString();
}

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

function snapshot(overrides: Partial<StripeSubscriptionSnapshot> = {}): StripeSubscriptionSnapshot {
	return {
		id: "sub_123",
		status: "active",
		customerId: "cus_123",
		email: "reader@example.com",
		currentPeriodEnd: PERIOD_ONE_END,
		cancelAtPeriodEnd: false,
		endedAt: null,
		interval: "month",
		intervalCount: 1,
		unitAmount: 900,
		currency: "usd",
		livemode: false,
		latestInvoicePaid: true,
		metadata: {
			ruleId: membershipRule.id,
			ruleModel: "subscription",
			ruleScopeType: "site",
			ruleScopeKey: "default",
		},
		...overrides,
	};
}

function stripeReturns(value: StripeSubscriptionSnapshot | null, error?: string) {
	stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue({
		enabled: true,
		subscription: value,
		error,
	});
}

const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	stripeWebhookSecret: "whsec_123",
	publicSiteUrl: "https://example.com",
	subscriptionGraceDays: 3,
});

async function repositoriesWithRule(rule: RuleRecord = membershipRule) {
	const repositories = createTestRepositories();
	await repositories.rules.create(rule);
	return repositories;
}

function sync(
	repositories: ReturnType<typeof createTestRepositories>,
	now: Date = NOW,
	source: "return" | "webhook" = "webhook",
) {
	return syncSubscription({ repositories, config, subscriptionId: "sub_123", source, now });
}

describe("syncSubscription", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
		stripeSubscriptionsMock.inspectStripeSubscriptionCheckout.mockReset();
		stripeSubscriptionsMock.createStripeBillingPortalSession.mockReset();
	});

	it("grants a site-wide entitlement for a new paid subscription", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());

		const outcome = await sync(repositories);

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement).toMatchObject({
			subjectType: "user",
			subjectId: "stripe:cus_123",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "subscription",
			accessType: "subscription",
			source: "stripe",
			status: "active",
			amountUsd: 9,
			expiresAt: daysAfter(PERIOD_ONE_END, 3),
		});
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({
			ruleId: membershipRule.id,
			interval: "month",
			priceUsd: 9,
			status: "active",
			paidThrough: PERIOD_ONE_END,
			stripeCustomerId: "cus_123",
			email: "reader@example.com",
		});
	});

	it("records verified price movements once, including a change within the same day", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot({ recurringAmountMinor: 900 }));
		await sync(repositories);
		stripeReturns(snapshot({ recurringAmountMinor: 600 }));
		const later = new Date(NOW.getTime() + 1000);
		await sync(repositories, later);
		await sync(repositories, later);
		stripeReturns(snapshot({ status: "canceled", endedAt: later.toISOString() }));
		await sync(repositories, new Date(NOW.getTime() + 2000));
		const saved = await repositories.subscriptions.get("sub_123");
		expect(saved?.revenueHistory?.map(row => row.annualMinor)).toEqual([10800, 7200, 0]);
		expect(saved?.priceUsd).toBe(9);
	});

	it("accepts the yearly price when the rule offers one", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot({ interval: "year", unitAmount: 9900 }));

		const outcome = await sync(repositories);

		expect(outcome).toMatchObject({ status: "synced" });
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({
			interval: "year",
			priceUsd: 99,
		});
	});

	it("ignores subscriptions EmDash Memberships did not create", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot({ metadata: {} }));

		const outcome = await sync(repositories);

		expect(outcome.status).toBe("ignored");
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
	});

	it.each([
		["the rule was deleted", snapshot({ metadata: { ...snapshot().metadata, ruleId: "gone" } })],
		[
			"the scope in the metadata differs from the rule",
			snapshot({ metadata: { ...snapshot().metadata, ruleScopeType: "collection", ruleScopeKey: "posts" } }),
		],
		["the price differs from the rule", snapshot({ unitAmount: 100 })],
		["the currency is not US dollars", snapshot({ currency: "gbp" })],
		["the rule does not offer the interval", snapshot({ interval: null })],
	])("grants nothing when %s", async (_label, value) => {
		const repositories = await repositoriesWithRule();
		stripeReturns(value);

		const outcome = await sync(repositories);

		expect(outcome.status).toBe("rejected");
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
	});

	it("rejects a yearly subscription when the rule only sells monthly", async () => {
		const repositories = await repositoriesWithRule({ ...membershipRule, yearlyPriceUsd: null });
		stripeReturns(snapshot({ interval: "year", unitAmount: 9900 }));

		expect((await sync(repositories)).status).toBe("rejected");
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("rejects a subscription billed every few months, even at the rule's price", async () => {
		const repositories = await repositoriesWithRule();
		for (const intervalCount of [3, null]) {
			stripeReturns(snapshot({ intervalCount }));
			expect((await sync(repositories)).status).toBe("rejected");
		}
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		// The same subscription billed once a month is accepted.
		stripeReturns(snapshot());
		expect((await sync(repositories)).status).toBe("synced");
	});

	it("waits when the first invoice has not been paid", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot({ status: "incomplete", latestInvoicePaid: false }));
		expect((await sync(repositories)).status).toBe("pending");

		stripeReturns(snapshot({ status: "active", latestInvoicePaid: false }));
		expect((await sync(repositories)).status).toBe("pending");

		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("grants access for a trial without recording a charge", async () => {
		const repositories = await repositoriesWithRule({ ...membershipRule, trialDays: 7 });
		const trialEnd = "2026-11-17T12:00:00.000Z";
		stripeReturns(
			snapshot({ status: "trialing", currentPeriodEnd: trialEnd, latestInvoicePaid: true }),
		);

		const outcome = await sync(repositories);

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		const paid = (await repositories.analytics.listAll()).filter(
			(event) => event.type === "stripe_paid",
		);
		expect(paid).toHaveLength(1);
		expect(paid[0]?.amountUsd).toBe(0);
		expect((await repositories.readers.listAll())[0]?.totalSpentUsd).toBe(0);
		expect(
			(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")))
				?.amountUsd,
		).toBe(0);

		// The trial ends and the first invoice is paid.
		stripeReturns(snapshot({ status: "active", currentPeriodEnd: PERIOD_ONE_END }));
		await sync(repositories, new Date("2026-11-17T12:05:00.000Z"));

		expect(
			(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")))
				?.amountUsd,
		).toBe(9);
		expect((await repositories.readers.listAll())[0]?.totalSpentUsd).toBe(9);
		expect(
			(await repositories.analytics.listAll()).filter(
				(event) => event.type === "subscription_renewed",
			),
		).toHaveLength(1);
	});

	it("asks for a retry when other requests keep changing the same subscription", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		vi.spyOn(repositories.subscriptions, "saveIfUnchanged").mockResolvedValue(null);

		expect((await sync(repositories)).status).toBe("busy");
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
		// Each attempt fetches again, because a failed save may mean Stripe moved on.
		expect(stripeSubscriptionsMock.retrieveStripeSubscription).toHaveBeenCalledTimes(5);
	});

	it("fetches from Stripe once when nothing else is writing", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());

		expect((await sync(repositories)).status).toBe("synced");
		expect(stripeSubscriptionsMock.retrieveStripeSubscription).toHaveBeenCalledTimes(1);
	});

	it("creates one entitlement however many times the same state arrives", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());

		await sync(repositories, NOW, "return");
		await sync(repositories, NOW, "webhook");
		await sync(repositories, NOW, "webhook");

		expect(await repositories.entitlements.listAll()).toHaveLength(1);
		expect(await repositories.subscriptions.listAll()).toHaveLength(1);
		const events = await repositories.analytics.listAll();
		expect(events.filter((event) => event.type === "stripe_paid")).toHaveLength(1);
		expect(events.filter((event) => event.type === "subscription_renewed")).toHaveLength(0);
		expect((await repositories.readers.listAll())[0]).toMatchObject({
			grantsCount: 1,
			totalSpentUsd: 9,
		});
	});

	it("leaves the record alone when Stripe has nothing new", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);
		const revision = await repositories.subscriptions.getRevision("sub_123");

		const later = new Date(NOW.getTime() + 60_000);
		expect((await sync(repositories, later)).status).toBe("synced");

		expect(await repositories.subscriptions.getRevision("sub_123")).toBe(revision);
	});

	it("syncs every delivery in a burst of events about one change", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		// Stripe sends the subscription, invoice and checkout events together,
		// and the reader's return arrives with them.
		const outcomes = await Promise.all(
			Array.from({ length: 8 }, (_, index) =>
				sync(repositories, NOW, index === 0 ? "return" : "webhook"),
			),
		);

		expect(outcomes.map((outcome) => outcome.status)).toEqual(Array(8).fill("synced"));
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
	});

	it("creates one entitlement when the return and the webhook race", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());

		const outcomes = await Promise.all([
			sync(repositories, NOW, "return"),
			sync(repositories, NOW, "webhook"),
		]);

		expect(outcomes.every((outcome) => outcome.status === "synced")).toBe(true);
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
		const events = await repositories.analytics.listAll();
		expect(events.filter((event) => event.type === "stripe_paid")).toHaveLength(1);
	});

	it("extends access and records revenue when a renewal is paid", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		const renewalDay = new Date("2026-12-10T12:05:00.000Z");
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: true }));
		const outcome = await sync(repositories, renewalDay);
		await sync(repositories, renewalDay);

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement?.expiresAt).toBe(daysAfter(PERIOD_TWO_END, 3));
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
		const renewals = (await repositories.analytics.listAll()).filter(
			(event) => event.type === "subscription_renewed",
		);
		expect(renewals).toHaveLength(1);
		expect(renewals[0]?.amountUsd).toBe(9);
		expect((await repositories.readers.listAll())[0]?.totalSpentUsd).toBe(18);
	});

	it("does not extend access when Stripe starts a new period that is not paid yet", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		// Stripe has moved the period forward but the renewal invoice is still open.
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false }));
		const outcome = await sync(repositories, new Date("2026-12-10T12:05:00.000Z"));

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement?.expiresAt).toBe(daysAfter(PERIOD_ONE_END, 3));
		expect((await repositories.subscriptions.get("sub_123"))?.paidThrough).toBe(PERIOD_ONE_END);
	});

	it("never moves paidThrough back when Stripe shortens the current period", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		// The owner gives the member a trial that ends tomorrow, well before
		// the end of the month they have already paid for. Seen in Stripe
		// test mode: the period then ends with the trial.
		const trialEnd = "2026-11-11T12:00:00.000Z";
		stripeReturns(snapshot({ status: "trialing", currentPeriodEnd: trialEnd }));
		await sync(repositories);
		stripeReturns(snapshot({ currentPeriodEnd: trialEnd, latestInvoicePaid: true }));
		await sync(repositories);

		expect((await repositories.subscriptions.get("sub_123"))?.paidThrough).toBe(PERIOD_ONE_END);
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement?.expiresAt).toBe(daysAfter(PERIOD_ONE_END, 3));

		// The renewal that follows fails: the grace still runs from what was paid.
		stripeReturns(
			snapshot({ status: "past_due", currentPeriodEnd: "2026-12-11T12:00:00.000Z", latestInvoicePaid: false }),
		);
		await sync(repositories);
		expect((await repositories.subscriptions.get("sub_123"))?.paidThrough).toBe(PERIOD_ONE_END);
		const renewals = (await repositories.analytics.listAll()).filter(
			(event) => event.type === "subscription_renewed",
		);
		expect(renewals).toHaveLength(0);
	});

	it("keeps a failed renewal for the grace period and no longer", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		stripeReturns(
			snapshot({ status: "past_due", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false }),
		);
		const insideGrace = await sync(repositories, new Date(daysAfter(PERIOD_ONE_END, 2)));
		expect(insideGrace).toMatchObject({ status: "synced", hasAccess: true });

		const afterGrace = await sync(repositories, new Date(daysAfter(PERIOD_ONE_END, 4)));
		expect(afterGrace).toMatchObject({ status: "synced", hasAccess: false });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement?.expiresAt).toBe(daysAfter(PERIOD_ONE_END, 3));
	});

	it("restores access when a failed renewal is paid later", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);
		stripeReturns(
			snapshot({ status: "past_due", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false }),
		);
		const lapsed = new Date(daysAfter(PERIOD_ONE_END, 5));
		expect(await sync(repositories, lapsed)).toMatchObject({ hasAccess: false });

		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: true }));
		expect(await sync(repositories, lapsed)).toMatchObject({ status: "synced", hasAccess: true });
	});

	it("keeps access to the end of the period when the reader cancels at period end", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		stripeReturns(snapshot({ cancelAtPeriodEnd: true }));
		const stillActive = await sync(repositories, new Date("2026-11-20T00:00:00.000Z"));
		expect(stillActive).toMatchObject({ status: "synced", hasAccess: true });

		stripeReturns(snapshot({ status: "canceled", endedAt: PERIOD_ONE_END }));
		const ended = await sync(repositories, new Date("2026-12-10T12:01:00.000Z"));
		expect(ended).toMatchObject({ status: "synced", hasAccess: false });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement).toMatchObject({ status: "expired", expiresAt: PERIOD_ONE_END });
		expect(
			(await repositories.analytics.listAll()).filter(
				(event) => event.type === "subscription_ended",
			),
		).toHaveLength(1);
	});

	it("ends access at once when the subscription is cancelled immediately", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		const cancelledAt = "2026-11-12T09:00:00.000Z";
		stripeReturns(snapshot({ status: "canceled", endedAt: cancelledAt }));
		const outcome = await sync(repositories, new Date("2026-11-12T09:00:05.000Z"));

		expect(outcome).toMatchObject({ status: "synced", hasAccess: false });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement).toMatchObject({ status: "expired", expiresAt: cancelledAt });
	});

	it("removes access when Stripe marks the subscription unpaid", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		stripeReturns(snapshot({ status: "unpaid", latestInvoicePaid: false }));
		const when = new Date("2026-11-15T00:00:00.000Z");
		const outcome = await sync(repositories, when);

		expect(outcome).toMatchObject({ status: "synced", hasAccess: false });
		const entitlement = await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_123"),
		);
		expect(entitlement).toMatchObject({ status: "expired", expiresAt: when.toISOString() });
	});

	it("keeps an existing subscriber on their price after the owner changes the rule", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		await repositories.rules.update(membershipRule.id, {
			priceUsd: 15,
			updatedAt: "2026-11-20T00:00:00.000Z",
		});
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: true }));
		const outcome = await sync(repositories, new Date("2026-12-10T12:05:00.000Z"));

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect((await repositories.subscriptions.get("sub_123"))?.priceUsd).toBe(9);
	});

	it("recreates a missing entitlement for a subscription it already knows", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);
		// Simulate a request that saved the subscription and stopped before the entitlement.
		const stored = await repositories.subscriptions.get("sub_123");
		const fresh = createTestRepositories();
		await fresh.rules.create(membershipRule);
		await fresh.subscriptions.upsert(stored!);

		const outcome = await sync(fresh);

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(await fresh.entitlements.listAll()).toHaveLength(1);
	});

	it("reports Stripe as disabled without touching storage", async () => {
		const repositories = await repositoriesWithRule();
		stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue({
			enabled: false,
			subscription: null,
			error: "Stripe is not configured",
		});

		expect(await sync(repositories)).toEqual({
			status: "disabled",
			message: "Stripe is not configured",
		});
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
	});

	it("records the site currency on a new dollar subscription", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());

		await sync(repositories);

		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({ currency: "usd" });
	});
});

describe("syncSubscription when two syncs interleave", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	function deferred<T>() {
		let resolve!: (value: T) => void;
		const promise = new Promise<T>((done) => {
			resolve = done;
		});
		return { promise, resolve };
	}

	async function until(condition: () => boolean) {
		for (let tick = 0; tick < 200 && !condition(); tick += 1) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}
		expect(condition()).toBe(true);
	}

	const fetchResult = (value: StripeSubscriptionSnapshot) => ({ enabled: true, subscription: value });
	const cancelledAt = "2026-11-12T09:00:00.000Z";
	const later = new Date("2026-11-12T09:00:05.000Z");

	it("does not let a snapshot fetched before a cancellation undo it", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		// Request A reads the stored record, then its Stripe fetch is held.
		const heldFetch = deferred<ReturnType<typeof fetchResult>>();
		stripeSubscriptionsMock.retrieveStripeSubscription.mockImplementationOnce(
			() => heldFetch.promise,
		);
		const requestA = sync(repositories, later);
		await until(() => stripeSubscriptionsMock.retrieveStripeSubscription.mock.calls.length === 2);

		// The subscriber cancels. Request B fetches, saves and finishes.
		stripeReturns(snapshot({ status: "canceled", endedAt: cancelledAt }));
		expect(await sync(repositories, later)).toMatchObject({ status: "synced", hasAccess: false });

		// A's fetch now returns the stale "active" snapshot it was sent before.
		heldFetch.resolve(fetchResult(snapshot()));
		const outcomeA = await requestA;

		expect(outcomeA).toMatchObject({ status: "synced", hasAccess: false });
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({ status: "canceled" });
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
		).toMatchObject({ status: "expired", expiresAt: cancelledAt });
		const ended = (await repositories.analytics.listAll()).filter(
			(event) => event.type === "subscription_ended",
		);
		expect(ended).toHaveLength(1);
	});

	/**
	 * Holds the first entitlement write made after this call until `release`
	 * is called, so another sync can run between a save and its entitlement
	 * write.
	 */
	function holdFirstEntitlementWrite(repositories: ReturnType<typeof createTestRepositories>) {
		const original = repositories.entitlements.updateByPaymentRef.bind(repositories.entitlements);
		const gate = deferred<void>();
		let held = false;
		vi.spyOn(repositories.entitlements, "updateByPaymentRef").mockImplementation(
			async (...args) => {
				if (!held) {
					held = true;
					await gate.promise;
				}
				return original(...args);
			},
		);
		return { isHeld: () => held, release: () => gate.resolve() };
	}

	it("rewrites an entitlement that an older sync wrote after a newer one", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		// Request A saves its "active" record, then stalls before the entitlement.
		const hold = holdFirstEntitlementWrite(repositories);
		const requestA = sync(repositories, later);
		await until(hold.isHeld);

		// Request B saves the cancellation and writes the expired entitlement.
		stripeReturns(snapshot({ status: "canceled", endedAt: cancelledAt }));
		expect(await sync(repositories, later)).toMatchObject({ status: "synced", hasAccess: false });
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
		).toMatchObject({ status: "expired" });

		// A's stale "active" write lands last. Its confirmation sees B's save.
		hold.release();
		const outcomeA = await requestA;

		expect(outcomeA).toMatchObject({ status: "synced", hasAccess: false });
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
		).toMatchObject({ status: "expired", expiresAt: cancelledAt });
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({ status: "canceled" });
	});

	it("counts a renewal once when the sync that recorded it goes round again", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);

		const renewalDay = new Date("2026-12-10T12:05:00.000Z");
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: true }));
		const saves = vi.spyOn(repositories.subscriptions, "saveIfUnchanged");

		// Request A saves the renewal, then stalls before the entitlement.
		const hold = holdFirstEntitlementWrite(repositories);
		const requestA = sync(repositories, renewalDay);
		await until(hold.isHeld);

		// Request B sees the same renewal already stored, so it is not new to
		// B. B also finds the reader has since asked to cancel at period end,
		// which is new, so B saves and A's confirmation fails.
		stripeReturns(
			snapshot({
				currentPeriodEnd: PERIOD_TWO_END,
				latestInvoicePaid: true,
				cancelAtPeriodEnd: true,
			}),
		);
		expect(await sync(repositories, renewalDay)).toMatchObject({ status: "synced" });

		hold.release();
		expect(await requestA).toMatchObject({ status: "synced", hasAccess: true });

		// A saved the renewal and B the cancellation. A's second pass fetched
		// again (the first sync, A, B, then A again) and found nothing new.
		expect(saves).toHaveBeenCalledTimes(2);
		expect(stripeSubscriptionsMock.retrieveStripeSubscription).toHaveBeenCalledTimes(4);
		const renewals = (await repositories.analytics.listAll()).filter(
			(event) => event.type === "subscription_renewed",
		);
		expect(renewals).toHaveLength(1);
		expect((await repositories.readers.listAll())[0]).toMatchObject({
			grantsCount: 2,
			totalSpentUsd: 18,
		});
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({
			paidThrough: PERIOD_TWO_END,
			cancelAtPeriodEnd: true,
		});
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
		).toMatchObject({ status: "active", amountUsd: 9 });
	});
});

describe("syncSubscription on a pound site", () => {
	const gbpConfig = { ...config, currency: "gbp" };

	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	function syncGbp(repositories: ReturnType<typeof createTestRepositories>) {
		return syncSubscription({
			repositories,
			config: gbpConfig,
			subscriptionId: "sub_123",
			source: "webhook",
			now: NOW,
		});
	}

	it("accepts a pound subscription and stores its currency", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot({ currency: "gbp" }));

		const outcome = await syncGbp(repositories);

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.subscriptions.get("sub_123")).toMatchObject({
			priceUsd: 9,
			currency: "gbp",
		});
	});

	it("rejects a dollar subscription and grants nothing", async () => {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot({ currency: "usd" }));

		const outcome = await syncGbp(repositories);

		expect(outcome).toEqual({
			status: "rejected",
			message: "Stripe subscription price does not match the server-side access rule.",
		});
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});
});

describe("entitlementStateFor", () => {
	it("gives no access to a subscription with no paid period", () => {
		expect(
			entitlementStateFor({
				record: { status: "paused", paidThrough: null, endedAt: null },
				graceDays: 3,
				now: NOW,
			}),
		).toEqual({ status: "expired", expiresAt: NOW.toISOString() });
	});

	it("never extends a cancelled subscription past what was paid for", () => {
		const state = entitlementStateFor({
			record: {
				status: "canceled",
				paidThrough: PERIOD_ONE_END,
				endedAt: "2027-06-01T00:00:00.000Z",
			},
			graceDays: 3,
			now: NOW,
		});
		expect(state).toEqual({ status: "expired", expiresAt: daysAfter(PERIOD_ONE_END, 3) });
	});
});

describe("finalizeSubscriptionCheckout", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
		stripeSubscriptionsMock.inspectStripeSubscriptionCheckout.mockReset();
	});

	function inspectReturns(overrides: Record<string, unknown> = {}) {
		stripeSubscriptionsMock.inspectStripeSubscriptionCheckout.mockResolvedValue({
			enabled: true,
			subscriptionId: "sub_123",
			email: "reader@example.com",
			createdAt: "2026-11-10T11:55:00.000Z",
			clientReferenceId: null,
			...overrides,
		});
	}

	function returningBrowser(readerId?: string, sessionToken?: string) {
		const cookies = [
			...(readerId ? [`em_cash_reader=${readerId}`] : []),
			...(sessionToken ? [`${EM_CASH_SESSION_COOKIE}=${sessionToken}`] : []),
		];
		return new Request("https://example.com/membership?session_id=cs_test_123", {
			headers: cookies.length ? { cookie: cookies.join("; ") } : {},
		});
	}

	it("signs the browser in as the subscriber", async () => {
		const repositories = await repositoriesWithRule();
		inspectReturns();
		stripeReturns(snapshot());

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			secureCookies: true,
			now: NOW,
		});

		expect(result).toMatchObject({ enabled: true, finalized: true });
		const cookie = result.cookies?.[0];
		expect(cookie).toMatchObject({
			name: EM_CASH_SESSION_COOKIE,
			httpOnly: true,
			secure: true,
			sameSite: "lax",
		});
		expect(cookie?.maxAge).toBe(365 * 24 * 60 * 60);
		// Held by the Stripe customer that pays, not the email typed at checkout.
		expect(await repositories.sessions.get(cookie!.value)).toMatchObject({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_123" }],
		});
	});

	it.each([
		["is not paid yet", { status: "incomplete", latestInvoicePaid: false }],
		["is for a price the rule does not charge", { unitAmount: 100 }],
	])("names no Stripe object to the reader when the membership %s", async (_label, change) => {
		const repositories = await repositoriesWithRule();
		inspectReturns();
		stripeReturns(snapshot(change as Parameters<typeof snapshot>[0]));

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			now: NOW,
		});

		expect(result.finalized).toBe(false);
		expect(result.cookies).toBeUndefined();
		expect(result.error).toBeTruthy();
		expect(result.error).not.toMatch(/sub_|cus_|cs_/);
	});

	it("signs in the browser whose reader cookie started the checkout", async () => {
		const repositories = await repositoriesWithRule();
		inspectReturns({ clientReferenceId: "reader-1" });
		stripeReturns(snapshot());

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			request: returningBrowser("reader-1"),
			now: NOW,
		});

		expect(result.finalized).toBe(true);
		expect(result.cookies?.[0]?.name).toBe(EM_CASH_SESSION_COOKIE);
	});

	it.each([
		["another browser's reader cookie", "reader-2"],
		["no reader cookie", undefined],
	])(
		"records the membership but signs nobody in when the link is opened with %s",
		async (_label, readerId) => {
			const repositories = await repositoriesWithRule();
			inspectReturns({ clientReferenceId: "reader-1" });
			stripeReturns(snapshot());

			const result = await finalizeSubscriptionCheckout({
				repositories,
				config,
				sessionId: "cs_test_123",
				request: returningBrowser(readerId),
				now: NOW,
			});

			expect(result).toEqual({
				enabled: true,
				finalized: false,
				error:
					"Your payment was received. Open this link in the browser you paid in to get access.",
			});
			expect(
				await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123")),
			).toMatchObject({ status: "active", subjectId: "stripe:cus_123" });
		},
	);

	it("never sends a malformed session ID to Stripe", async () => {
		const repositories = await repositoriesWithRule();

		for (const sessionId of ["", "not-a-session", "cs_test_", "cs_prod_123", "cs_test_../x"]) {
			const result = await finalizeSubscriptionCheckout({
				repositories,
				config,
				sessionId,
				now: NOW,
			});
			expect(result).toMatchObject({ finalized: false, error: "This checkout link is not valid." });
		}
		expect(stripeSubscriptionsMock.inspectStripeSubscriptionCheckout).not.toHaveBeenCalled();
	});

	it("adds the membership to the session the browser already holds", async () => {
		const repositories = await repositoriesWithRule();
		const earlier = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_earlier" }],
			expiresAt: null,
		});
		inspectReturns({ clientReferenceId: "reader-1" });
		stripeReturns(snapshot());

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			request: returningBrowser("reader-1", earlier.token),
			now: NOW,
		});

		expect(await repositories.sessions.get(result.cookies![0]!.value)).toMatchObject({
			subjects: [
				{ subjectType: "user", subjectId: "stripe:cus_123" },
				{ subjectType: "user", subjectId: "stripe:cus_earlier" },
			],
		});
		// The earlier token still works for what it held and gains nothing.
		expect((await repositories.sessions.get(earlier.token))?.subjects).toEqual([
			{ subjectType: "user", subjectId: "stripe:cus_earlier" },
		]);
	});

	it("uses the email from Checkout when the Stripe customer has none", async () => {
		const repositories = await repositoriesWithRule();
		inspectReturns({ email: "checkout@example.com" });
		stripeReturns(snapshot({ email: null }));

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			now: NOW,
		});

		expect(result.finalized).toBe(true);
		expect((await repositories.subscriptions.get("sub_123"))?.email).toBe(
			"checkout@example.com",
		);
	});

	it("refuses a checkout link older than the return window", async () => {
		const repositories = await repositoriesWithRule();
		inspectReturns({ createdAt: "2026-11-10T09:00:00.000Z" });
		stripeReturns(snapshot());

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			now: NOW,
		});

		expect(result).toMatchObject({ enabled: true, finalized: false });
		expect(result.cookies).toBeUndefined();
		expect(stripeSubscriptionsMock.retrieveStripeSubscription).not.toHaveBeenCalled();
	});

	it("passes on the reason when Stripe rejects the session", async () => {
		const repositories = await repositoriesWithRule();
		inspectReturns({
			subscriptionId: null,
			error: "Stripe session must use subscription mode.",
		});

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			now: NOW,
		});

		expect(result).toEqual({
			enabled: true,
			finalized: false,
			error: "Stripe session must use subscription mode.",
		});
	});

	it("does not sign in a reader whose subscription failed validation", async () => {
		const repositories = await repositoriesWithRule();
		inspectReturns();
		stripeReturns(snapshot({ unitAmount: 1 }));

		const result = await finalizeSubscriptionCheckout({
			repositories,
			config,
			sessionId: "cs_test_123",
			now: NOW,
		});

		expect(result.finalized).toBe(false);
		expect(result.cookies).toBeUndefined();
	});
});

describe("openBillingPortal", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
		stripeSubscriptionsMock.createStripeBillingPortalSession.mockReset();
		stripeSubscriptionsMock.createStripeBillingPortalSession.mockResolvedValue({
			enabled: true,
			url: "https://billing.stripe.com/session/test",
		});
	});

	async function subscribedRepositories() {
		const repositories = await repositoriesWithRule();
		stripeReturns(snapshot());
		await sync(repositories);
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_123" }],
			expiresAt: null,
		});
		return { repositories, token: session.token };
	}

	function portalRequest(token?: string) {
		return new Request("https://example.com/_emdash/api/plugins/em-cash/portal", {
			method: "POST",
			headers: token ? { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` } : {},
		});
	}

	it("opens the portal for the signed-in subscriber's Stripe customer", async () => {
		const { repositories, token } = await subscribedRepositories();

		const result = await openBillingPortal({
			repositories,
			config,
			request: portalRequest(token),
			returnPath: "/posts/demo-post",
			now: NOW,
		});

		expect(result).toEqual({ enabled: true, url: "https://billing.stripe.com/session/test" });
		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).toHaveBeenCalledWith({
			config,
			customerId: "cus_123",
			returnUrl: "https://example.com/posts/demo-post",
		});
	});

	it("refuses a browser with no session", async () => {
		const { repositories } = await subscribedRepositories();

		const result = await openBillingPortal({
			repositories,
			config,
			request: portalRequest(),
			now: NOW,
		});

		expect(result.url).toBeUndefined();
		expect(result.error).toBe("No membership is linked to this browser.");
		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).not.toHaveBeenCalled();
	});

	it("refuses a session that has no membership", async () => {
		const { repositories } = await subscribedRepositories();
		const other = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_someone_else" }],
			expiresAt: null,
		});

		const result = await openBillingPortal({
			repositories,
			config,
			request: portalRequest(other.token),
			now: NOW,
		});

		expect(result.url).toBeUndefined();
		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).not.toHaveBeenCalled();
	});

	it("refuses an expired session", async () => {
		const { repositories } = await subscribedRepositories();
		const expired = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_123" }],
			expiresAt: "2026-11-01T00:00:00.000Z",
		});

		const result = await openBillingPortal({
			repositories,
			config,
			request: portalRequest(expired.token),
			now: NOW,
		});

		expect(result.url).toBeUndefined();
	});

	it("finds no customer from a session keyed by the subscriber's email", async () => {
		const kv = new InMemoryKv();
		const repositories = createTestRepositories({ kv });
		await repositories.rules.create(membershipRule);
		stripeReturns(snapshot());
		await sync(repositories);
		await kv.set("session:email-session", {
			subjectType: "email",
			subjectId: "reader@example.com",
			createdAt: NOW.toISOString(),
			expiresAt: null,
		});

		const result = await openBillingPortal({
			repositories,
			config,
			request: portalRequest("email-session"),
			now: NOW,
		});

		expect(result.error).toBe("No membership is linked to this browser.");
		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).not.toHaveBeenCalled();
	});

	it("opens the membership named by its rule, among the session's own customers only", async () => {
		const repositories = createTestRepositories();
		const record = (
			id: string,
			stripeCustomerId: string,
			ruleId: string,
			createdAt: string,
			status: "active" | "canceled" = "active",
		) =>
			repositories.subscriptions.upsert({
				id,
				stripeCustomerId,
				email: "shared@example.com",
				ruleId,
				ruleScopeType: "site",
				ruleScopeKey: "default",
				interval: "month",
				priceUsd: 9,
				currency: "usd",
				status,
				currentPeriodEnd: PERIOD_ONE_END,
				paidThrough: PERIOD_ONE_END,
				cancelAtPeriodEnd: false,
				endedAt: null,
				createdAt,
				updatedAt: createdAt,
			});
		await record("sub_site", "cus_a", "rule-site", "2026-11-01T00:00:00.000Z");
		await record("sub_videos", "cus_b", "rule-videos", "2026-11-05T00:00:00.000Z");
		await record("sub_old", "cus_b", "rule-old", "2026-11-08T00:00:00.000Z", "canceled");
		// Another reader with the same email and the same rule.
		await record("sub_other", "cus_other", "rule-site", "2026-11-09T00:00:00.000Z");
		const { token } = await repositories.sessions.create({
			subjects: [
				{ subjectType: "user", subjectId: "stripe:cus_b" },
				{ subjectType: "user", subjectId: "stripe:cus_a" },
				{ subjectType: "wallet", subjectId: "0xwallet" },
			],
			expiresAt: null,
		});
		const open = (ruleId?: string) =>
			openBillingPortal({ repositories, config, request: portalRequest(token), ruleId, now: NOW });
		const portalCustomer = () =>
			stripeSubscriptionsMock.createStripeBillingPortalSession.mock.lastCall?.[0]?.customerId;

		await open("rule-site");
		expect(portalCustomer()).toBe("cus_a");
		await open("rule-videos");
		expect(portalCustomer()).toBe("cus_b");
		// No selector must never silently choose another billing customer.
		stripeSubscriptionsMock.createStripeBillingPortalSession.mockClear();
		expect((await open()).error).toContain("Choose the membership");
		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).not.toHaveBeenCalled();

		stripeSubscriptionsMock.createStripeBillingPortalSession.mockClear();
		expect((await open("rule-unknown")).error).toBe("No membership is linked to this browser.");
		expect((await open("rule site")).error).toBe("No membership is linked to this browser.");
		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).not.toHaveBeenCalled();
	});

	it("never sends the reader back to another site", async () => {
		const { repositories, token } = await subscribedRepositories();

		await openBillingPortal({
			repositories,
			config,
			request: portalRequest(token),
			returnPath: "//evil.example/steal",
			now: NOW,
		});

		expect(stripeSubscriptionsMock.createStripeBillingPortalSession).toHaveBeenCalledWith(
			expect.objectContaining({ returnUrl: "https://example.com/" }),
		);
	});
});

describe("sanitizeReturnPath", () => {
	it.each([
		["/posts/demo", "/posts/demo"],
		["/account?tab=billing", "/account?tab=billing"],
		["//evil.example", "/"],
		["https://evil.example", "/"],
		["/\\evil.example", "/"],
		["posts/demo", "/"],
		[undefined, "/"],
		[42, "/"],
	])("turns %j into %j", (input, expected) => {
		expect(sanitizeReturnPath(input)).toBe(expected);
	});
});
