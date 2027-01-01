import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The attack these tests pin down: a buyer pays for the cheapest article
 * and types another reader's email into Stripe Checkout, which Stripe does
 * not verify. They must come back holding their own purchase and nothing of
 * the other reader's.
 */

const stripeMock = vi.hoisted(() => ({
	finalizeStripeCheckoutSession: vi.fn(),
	createStripeBillingPortalSession: vi.fn(),
}));

vi.mock("../payments/stripe.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe.js")>()),
	finalizeStripeCheckoutSession: stripeMock.finalizeStripeCheckoutSession,
}));

vi.mock("../payments/stripe-subscriptions.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe-subscriptions.js")>()),
	createStripeBillingPortalSession: stripeMock.createStripeBillingPortalSession,
}));

import { createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type RuleRecord } from "../types.js";
import { resolveAccess } from "./access.js";
import { handleCheckout } from "./checkout.js";
import { getMembershipStatus } from "./membership-status.js";
import { openBillingPortal, subscriptionPaymentRef } from "./subscriptions.js";

const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
	demoProtectedContentIds: [],
});

const cheapArticle = createTestContent({
	entryId: "01J00000000000000000000001",
	slug: "cheap",
	contentId: "posts/cheap",
	title: "Cheap",
	url: "https://example.com/posts/cheap",
});
const membersArticle = createTestContent({
	entryId: "01J00000000000000000000002",
	slug: "members-only",
	contentId: "posts/members-only",
	url: "https://example.com/posts/members-only",
});

function rule(overrides: Partial<RuleRecord> & Pick<RuleRecord, "id">): RuleRecord {
	return {
		scopeType: "content",
		scopeKey: "posts/cheap",
		model: "per-article",
		priceUsd: 0.01,
		previewMode: "truncate",
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
		...overrides,
	};
}

async function siteWithVictim() {
	const repositories = createTestRepositories();
	await repositories.rules.create(rule({ id: "rule-cheap" }));
	await repositories.rules.create(
		rule({
			id: "rule-site",
			scopeType: "site",
			scopeKey: "default",
			model: "subscription",
			priceUsd: 9,
			interval: "month",
		}),
	);
	// The victim's membership, as a sync stores it.
	await repositories.subscriptions.upsert({
		id: "sub_victim",
		stripeCustomerId: "cus_victim",
		email: "victim@example.com",
		ruleId: "rule-site",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 9,
		currency: "usd",
		status: "active",
		currentPeriodEnd: "2099-01-01T00:00:00.000Z",
		paidThrough: "2099-01-01T00:00:00.000Z",
		cancelAtPeriodEnd: false,
		endedAt: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
	});
	await repositories.entitlements.createOnceForPayment({
		subjectType: "user",
		subjectId: "stripe:cus_victim",
		contentId: "*",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		ruleModel: "subscription",
		accessType: "subscription",
		source: "stripe",
		status: "active",
		amountUsd: 9,
		paymentRef: subscriptionPaymentRef("sub_victim"),
		createdAt: "2026-11-01T00:00:00.000Z",
		expiresAt: "2099-01-04T00:00:00.000Z",
	});
	await repositories.readers.recordPurchase({
		email: "victim@example.com",
		stripeCustomerId: "cus_victim",
		wallet: null,
		amountUsd: 9,
	});
	return repositories;
}

describe("a buyer who types another reader's email at checkout", () => {
	beforeEach(() => {
		stripeMock.finalizeStripeCheckoutSession.mockReset();
		stripeMock.createStripeBillingPortalSession.mockReset();
		stripeMock.createStripeBillingPortalSession.mockResolvedValue({
			enabled: true,
			url: "https://billing.stripe.com/session/victim",
		});
		stripeMock.finalizeStripeCheckoutSession.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "victim@example.com",
			stripeCustomerId: "cus_attacker",
			paymentRef: "stripe:pi_attacker",
			amountUsd: 0.01,
			contentId: "posts/cheap",
			collection: "posts",
			entryId: cheapArticle.entryId,
			slug: "cheap",
			ruleId: "rule-cheap",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/cheap",
			createdAt: new Date().toISOString(),
			clientReferenceId: "attacker-reader",
		});
	});

	async function attackerSignsIn(repositories: ReturnType<typeof createTestRepositories>) {
		const result = await handleCheckout({
			repositories,
			config,
			request: new Request("https://example.com/posts/cheap?session_id=cs_test_attack", {
				headers: { cookie: "em_cash_reader=attacker-reader" },
			}),
			payload: { action: "finalize", sessionId: "cs_test_attack" },
			resolveContent: async () => cheapArticle,
		});
		expect(result.finalized).toBe(true);
		return `${EM_CASH_SESSION_COOKIE}=${result.cookies![0]!.value}; em_cash_reader=attacker-reader`;
	}

	function asAttacker(url: string, cookie: string) {
		return new Request(url, { headers: { cookie, accept: "text/html" } });
	}

	it("gets a session for their own Stripe customer only", async () => {
		const repositories = await siteWithVictim();
		const cookie = await attackerSignsIn(repositories);
		const token = cookie.split(";")[0]!.split("=")[1]!;

		expect((await repositories.sessions.get(token))?.subjects).toEqual([
			{ subjectType: "user", subjectId: "stripe:cus_attacker" },
		]);
	});

	it("sees none of the other reader's memberships", async () => {
		const repositories = await siteWithVictim();
		const cookie = await attackerSignsIn(repositories);

		const status = await getMembershipStatus({
			repositories,
			request: asAttacker("https://example.com/membership", cookie),
		});

		expect(status).toEqual({ isMember: false, signedIn: true, memberships: [], billingMemberships: [], pendingRequests: [] });
	});

	it("cannot open the other reader's billing portal", async () => {
		const repositories = await siteWithVictim();
		const cookie = await attackerSignsIn(repositories);

		for (const ruleId of [undefined, "rule-site"]) {
			const result = await openBillingPortal({
				repositories,
				config,
				request: asAttacker("https://example.com/_emdash/api/plugins/em-cash/portal", cookie),
				ruleId,
			});
			expect(result).toEqual({ enabled: true, error: "No membership is linked to this browser." });
		}
		expect(stripeMock.createStripeBillingPortalSession).not.toHaveBeenCalled();
	});

	it("cannot read content the other reader's membership covers, but can read what they bought", async () => {
		const repositories = await siteWithVictim();
		const cookie = await attackerSignsIn(repositories);

		const members = await resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: asAttacker(membersArticle.url, cookie),
			requestKind: "browser",
		});
		const bought = await resolveAccess({
			repositories,
			config,
			content: cheapArticle,
			request: asAttacker(cheapArticle.url, cookie),
			requestKind: "browser",
		});

		expect(members).toMatchObject({ allowed: false, reason: "preview" });
		expect(bought).toMatchObject({ allowed: true, reason: "entitlement_exact" });
	});
});
