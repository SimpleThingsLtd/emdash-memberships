import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Agreeing to the owner's terms at checkout. Stripe is replaced by a fake SDK
 * so the tests see exactly what EmDash Memberships sends and how it reads a finished
 * session back; nothing here reaches the network.
 */

const createSessionMock = vi.fn();
const retrieveSessionMock = vi.fn();
const retrieveSubscriptionMock = vi.fn();

vi.mock("stripe", () => {
	class Stripe {
		checkout = { sessions: { create: createSessionMock, retrieve: retrieveSessionMock } };
		subscriptions = { retrieve: retrieveSubscriptionMock };
	}
	return { default: Stripe };
});

import { parseRequireTerms, parseTermsMessage, resolveEmCashConfig } from "./config.js";
import { createStripeCheckoutSession } from "./payments/stripe.js";
import { createStripeSubscriptionCheckoutSession } from "./payments/stripe-subscriptions.js";
import { resolveAccess } from "./services/access.js";
import { buildAdminResponse, TERMS_REQUIRED_NOTICE } from "./services/admin.js";
import { finalizeStripeEntitlement } from "./services/checkout.js";
import { getMembershipStatus } from "./services/membership-status.js";
import { syncSubscription } from "./services/subscriptions.js";
import {
	createTestConfig,
	createTestContent,
	createTestRepositories,
} from "./test-utils.js";
import {
	EM_CASH_SESSION_COOKIE,
	TERMS_MESSAGE_MAX_LENGTH,
	type RuleRecord,
} from "./types.js";

const NOW = new Date("2026-11-10T12:00:00.000Z");
const PERIOD_END_UNIX = Math.floor(new Date("2026-12-10T12:00:00.000Z").getTime() / 1000);

const baseConfig = createTestConfig({
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
});
const termsConfig = { ...baseConfig, requireTerms: true };
const content = createTestContent({ url: "https://example.com/posts/demo-post" });
const request = new Request("https://example.com/posts/demo-post");

const articleRule: RuleRecord = {
	id: "rule-1",
	scopeType: "content",
	scopeKey: content.contentId,
	model: "per-article",
	priceUsd: 0.5,
	previewMode: "truncate",
	previewWords: 150,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-04-06T00:00:00.000Z",
	updatedAt: "2026-04-06T00:00:00.000Z",
};
const membershipRule: RuleRecord = {
	...articleRule,
	id: "rule-membership",
	scopeType: "site",
	scopeKey: "default",
	model: "subscription",
	priceUsd: 9,
	interval: "month",
	yearlyPriceUsd: null,
	trialDays: null,
};

beforeEach(() => {
	createSessionMock.mockReset();
	createSessionMock.mockResolvedValue({
		id: "cs_test_terms",
		url: "https://checkout.stripe.com/c/pay/cs_test_terms",
	});
	retrieveSessionMock.mockReset();
	retrieveSubscriptionMock.mockReset();
});

function createOneOff(config = baseConfig) {
	return createStripeCheckoutSession({ config, request, content, rule: articleRule });
}

function createMembership(config = baseConfig) {
	return createStripeSubscriptionCheckoutSession({
		config,
		request,
		content,
		rule: membershipRule,
		interval: "month",
	});
}

function sentParams(): Record<string, unknown> {
	return createSessionMock.mock.calls[0]?.[0] as Record<string, unknown>;
}

describe("the terms settings", () => {
	it("are off by default", () => {
		const config = resolveEmCashConfig({});
		expect(config.requireTerms).toBe(false);
		expect(config.termsMessage).toBeNull();
	});

	it("turn on only for the word true", () => {
		expect(resolveEmCashConfig({ EM_CASH_REQUIRE_TERMS: "true" }).requireTerms).toBe(true);
		expect(resolveEmCashConfig({ EM_CASH_REQUIRE_TERMS: " TRUE " }).requireTerms).toBe(true);
		for (const value of ["", "1", "yes", "on", "false", "truee", "required"]) {
			expect(parseRequireTerms(value)).toBe(false);
		}
		expect(parseRequireTerms(undefined)).toBe(false);
	});

	it("keep a message up to 1,200 characters and ignore anything else", () => {
		expect(parseTermsMessage("I agree to the terms.")).toBe("I agree to the terms.");
		expect(parseTermsMessage("  padded  ")).toBe("padded");
		expect(parseTermsMessage("x".repeat(TERMS_MESSAGE_MAX_LENGTH))).toHaveLength(
			TERMS_MESSAGE_MAX_LENGTH,
		);
		expect(parseTermsMessage("x".repeat(TERMS_MESSAGE_MAX_LENGTH + 1))).toBeNull();
		expect(parseTermsMessage("")).toBeNull();
		expect(parseTermsMessage("   ")).toBeNull();
		expect(parseTermsMessage(undefined)).toBeNull();
		expect(
			resolveEmCashConfig({ EM_CASH_TERMS_MESSAGE: "y".repeat(1201) }).termsMessage,
		).toBeNull();
	});
});

describe("a one-off Checkout Session", () => {
	it("sends nothing about terms when they are off", async () => {
		await createOneOff();
		const params = sentParams();
		expect(params).not.toHaveProperty("consent_collection");
		expect(params).not.toHaveProperty("custom_text");
		expect(params.metadata).not.toHaveProperty("emCashTerms");
	});

	it("requires the tick box and says so in its metadata when terms are on", async () => {
		await createOneOff(termsConfig);
		const params = sentParams();
		expect(params.consent_collection).toEqual({ terms_of_service: "required" });
		expect(params.metadata).toMatchObject({ emCashTerms: "required", ruleId: "rule-1" });
		expect(params).not.toHaveProperty("custom_text");
	});

	it("sends the message only when one is set", async () => {
		await createOneOff({ ...termsConfig, termsMessage: "I agree to the [terms](https://example.com/terms)." });
		expect(sentParams().custom_text).toEqual({
			terms_of_service_acceptance: { message: "I agree to the [terms](https://example.com/terms)." },
		});
	});

	it("never sends a message over the limit, even if one reaches it", async () => {
		await createOneOff({ ...termsConfig, termsMessage: "x".repeat(TERMS_MESSAGE_MAX_LENGTH + 1) });
		expect(sentParams()).not.toHaveProperty("custom_text");
		expect(sentParams().consent_collection).toEqual({ terms_of_service: "required" });
	});

	it("gives the reader a plain message when Stripe refuses over the terms URL", async () => {
		createSessionMock.mockRejectedValue(
			new Error(
				"To enable terms of service acceptance, you must set a Terms of Service URL at https://dashboard.stripe.com/account/public-details",
			),
		);
		const result = await createOneOff(termsConfig);
		expect(result).toEqual({ enabled: true, error: "Stripe Checkout could not be created." });
	});

	it("keeps Stripe's own message for other failures", async () => {
		createSessionMock.mockRejectedValue(new Error("No such price"));
		expect(await createOneOff(termsConfig)).toEqual({ enabled: true, error: "No such price" });
	});
});

describe("a membership Checkout Session", () => {
	it("sends nothing about terms when they are off", async () => {
		await createMembership();
		const params = sentParams();
		expect(params).not.toHaveProperty("consent_collection");
		expect(params).not.toHaveProperty("custom_text");
		expect(params.metadata).not.toHaveProperty("emCashTerms");
		expect((params.subscription_data as { metadata: object }).metadata).not.toHaveProperty(
			"emCashTerms",
		);
	});

	it("requires the tick box and flags both the session and the subscription when terms are on", async () => {
		await createMembership({ ...termsConfig, termsMessage: "Please agree." });
		const params = sentParams();
		expect(params.consent_collection).toEqual({ terms_of_service: "required" });
		expect(params.custom_text).toEqual({
			terms_of_service_acceptance: { message: "Please agree." },
		});
		expect(params.metadata).toMatchObject({ emCashTerms: "required" });
		expect((params.subscription_data as { metadata: object }).metadata).toMatchObject({
			emCashTerms: "required",
			ruleId: "rule-membership",
		});
	});

	it("leaves the message out when none is set", async () => {
		await createMembership(termsConfig);
		expect(sentParams()).not.toHaveProperty("custom_text");
	});

	it("gives the reader a plain message when Stripe refuses over the terms URL", async () => {
		createSessionMock.mockRejectedValue(
			new Error("You cannot enable terms_of_service consent without a Terms of Service URL."),
		);
		expect(await createMembership(termsConfig)).toEqual({
			enabled: true,
			error: "Stripe Checkout could not be created.",
		});
	});
});

function paidSession(metadata: Record<string, string>) {
	return {
		mode: "payment",
		status: "complete",
		payment_status: "paid",
		currency: "usd",
		livemode: false,
		created: Math.floor(NOW.getTime() / 1000),
		client_reference_id: null,
		customer: "cus_terms",
		payment_intent: "pi_terms",
		amount_total: 50,
		customer_details: { email: "reader@example.com" },
		metadata: {
			contentId: content.contentId,
			collection: content.collection,
			entryId: content.entryId,
			slug: content.slug,
			ruleId: articleRule.id,
			ruleModel: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: content.contentId,
			priceUsd: "0.5",
			...metadata,
		},
	};
}

async function recordPurchase(metadata: Record<string, string>) {
	const repositories = createTestRepositories();
	await repositories.rules.create(articleRule);
	retrieveSessionMock.mockResolvedValue(paidSession(metadata));
	const result = await finalizeStripeEntitlement({
		repositories,
		config: baseConfig,
		sessionId: "cs_test_terms",
		resolveContent: async () => content,
		finalizationSource: "webhook",
		now: NOW,
	});
	expect(result.finalized).toBe(true);
	return repositories;
}

describe("recording agreement for a one-off purchase", () => {
	it("stores when it was recorded if the session was created with the box required", async () => {
		const repositories = await recordPurchase({ emCashTerms: "required" });
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_terms")).toMatchObject({
			termsAcceptedAt: NOW.toISOString(),
		});
	});

	it("stores nothing when the session carries no flag", async () => {
		const repositories = await recordPurchase({});
		const entitlement = await repositories.entitlements.findByPaymentRef("stripe:pi_terms");
		expect(entitlement).not.toBeNull();
		expect(entitlement).not.toHaveProperty("termsAcceptedAt");
	});

	it("ignores a flag with any other value", async () => {
		const repositories = await recordPurchase({ emCashTerms: "yes" });
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_terms")).not.toHaveProperty(
			"termsAcceptedAt",
		);
	});
});

function stripeSubscription(metadata: Record<string, string>) {
	return {
		id: "sub_terms",
		status: "active",
		customer: { id: "cus_terms", email: "reader@example.com" },
		cancel_at_period_end: false,
		ended_at: null,
		livemode: false,
		latest_invoice: { id: "in_1", status: "paid" },
		metadata: {
			ruleId: membershipRule.id,
			ruleModel: "subscription",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			...metadata,
		},
		items: {
			data: [
				{
					current_period_end: PERIOD_END_UNIX,
					price: { unit_amount: 900, currency: "usd", recurring: { interval: "month" } },
				},
			],
		},
	};
}

async function firstSeen(metadata: Record<string, string>) {
	const repositories = createTestRepositories();
	await repositories.rules.create(membershipRule);
	retrieveSubscriptionMock.mockResolvedValue(stripeSubscription(metadata));
	const outcome = await syncSubscription({
		repositories,
		config: baseConfig,
		subscriptionId: "sub_terms",
		source: "webhook",
		now: NOW,
	});
	expect(outcome).toMatchObject({ status: "synced" });
	return repositories;
}

describe("recording agreement for a membership", () => {
	it("stores when the subscription was first seen if it carries the flag", async () => {
		const repositories = await firstSeen({ emCashTerms: "required" });
		expect(await repositories.subscriptions.get("sub_terms")).toMatchObject({
			termsAcceptedAt: NOW.toISOString(),
		});
	});

	it("stores nothing without the flag", async () => {
		const repositories = await firstSeen({});
		expect(await repositories.subscriptions.get("sub_terms")).not.toHaveProperty(
			"termsAcceptedAt",
		);
	});

	it("keeps the first time through later syncs", async () => {
		const repositories = await firstSeen({ emCashTerms: "required" });
		const later = new Date(NOW.getTime() + 60_000);
		retrieveSubscriptionMock.mockResolvedValue(
			stripeSubscription({ emCashTerms: "required" }),
		);
		await syncSubscription({
			repositories,
			config: baseConfig,
			subscriptionId: "sub_terms",
			source: "webhook",
			now: later,
		});
		expect((await repositories.subscriptions.get("sub_terms"))?.termsAcceptedAt).toBe(
			NOW.toISOString(),
		);
	});

	it("does not loosen the checks on a first-seen subscription", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({ ...membershipRule, priceUsd: 12 });
		retrieveSubscriptionMock.mockResolvedValue(stripeSubscription({ emCashTerms: "required" }));
		const outcome = await syncSubscription({
			repositories,
			config: baseConfig,
			subscriptionId: "sub_terms",
			source: "webhook",
			now: NOW,
		});
		expect(outcome.status).toBe("rejected");
		expect(await repositories.subscriptions.get("sub_terms")).toBeNull();
	});
});

describe("what the browser can see", () => {
	it("leaves the agreement out of the membership status", async () => {
		const repositories = await firstSeen({ emCashTerms: "required" });
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_terms" }],
			expiresAt: null,
		});
		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			}),
			now: NOW,
		});

		expect(status.isMember).toBe(true);
		expect(Object.keys(status).sort()).toEqual(["billingMemberships", "isMember", "memberships", "pendingRequests", "signedIn"]);
		expect(JSON.stringify(status)).not.toMatch(/termsAccepted/);
	});

	it("leaves the agreement out of the access decision", async () => {
		const repositories = await recordPurchase({ emCashTerms: "required" });
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_terms" }],
			expiresAt: null,
		});
		const decision = await resolveAccess({
			repositories,
			config: baseConfig,
			content,
			request: new Request(content.url, {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			}),
			requestKind: "browser",
		});

		expect(decision.allowed).toBe(true);
		expect(JSON.stringify(decision)).not.toMatch(/termsAccepted/);
	});
});

describe("the admin status page", () => {
	function bannerTexts(response: Awaited<ReturnType<typeof buildAdminResponse>>): string[] {
		return response.blocks.flatMap((block) =>
			block.type === "banner" ? [String((block as { description?: string }).description)] : [],
		);
	}

	it("tells the owner about the terms URL only while terms are required", async () => {
		const off = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: baseConfig,
			page: "/status?ops=1",
		});
		const on = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: termsConfig,
			page: "/status?ops=1",
		});

		expect(TERMS_REQUIRED_NOTICE).toBe(
			"Buyers must agree to your terms at checkout. Set your terms of service URL in Stripe's public details, or checkout will fail.",
		);
		expect(bannerTexts(off)).not.toContain(TERMS_REQUIRED_NOTICE);
		expect(bannerTexts(on)).toContain(TERMS_REQUIRED_NOTICE);
	});

	it("shows the date terms were agreed in the memberships table, or a dash", async () => {
		const repositories = await firstSeen({ emCashTerms: "required" });
		const response = await buildAdminResponse({
			repositories,
			config: baseConfig,
			page: "/status",
		});
		const table = response.blocks.find(
			(block) => block.type === "table" && JSON.stringify(block).includes("subscriptions-table"),
		);
		const rows = (table && "rows" in table ? table.rows : []) as Array<Record<string, string>>;
		expect(rows[0]?.terms).toBe(NOW.toISOString());

		const plain = await firstSeenWithoutFlagRows();
		expect(plain[0]?.terms).toBe("—");
	});
});

async function firstSeenWithoutFlagRows() {
	const repositories = await firstSeen({});
	const response = await buildAdminResponse({ repositories, config: baseConfig, page: "/status" });
	const table = response.blocks.find(
		(block) => block.type === "table" && JSON.stringify(block).includes("subscriptions-table"),
	);
	return (table && "rows" in table ? table.rows : []) as Array<Record<string, string>>;
}

describe("reading a finished session", () => {
	it("reports the flag only for the exact value EmDash Memberships writes", async () => {
		const { finalizeStripeCheckoutSession } = await import("./payments/stripe.js");
		retrieveSessionMock.mockResolvedValue(paidSession({ emCashTerms: "required" }));
		expect(
			(await finalizeStripeCheckoutSession({ config: baseConfig, sessionId: "cs_test_1" }))
				.termsRequired,
		).toBe(true);
		retrieveSessionMock.mockResolvedValue(paidSession({}));
		expect(
			(await finalizeStripeCheckoutSession({ config: baseConfig, sessionId: "cs_test_1" }))
				.termsRequired,
		).toBe(false);
	});
});
