import { membershipRequestId } from "../repositories/membership-requests.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * The Stripe SDK itself is mocked, so these tests run the real service and
 * the real Stripe layer and see exactly what would be sent to Stripe.
 */
const createSessionMock = vi.fn();
const retrieveSessionMock = vi.fn();

vi.mock("stripe", () => {
	class Stripe {
		checkout = {
			sessions: { create: createSessionMock, retrieve: retrieveSessionMock },
		};
		subscriptions = { retrieve: vi.fn() };
	}

	return { default: Stripe };
});

import { createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import type { CheckoutRouteInput, RuleRecord, TrustedCheckoutContent } from "../types.js";
import { handleCheckout } from "./checkout.js";

const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
});
const request = new Request("https://example.com/_emdash/api/plugins/em-cash/checkout", {
	method: "POST",
});
const postContent: TrustedCheckoutContent = createTestContent({
	url: "https://example.com/posts/demo-post",
});

function rule(overrides: Partial<RuleRecord> & Pick<RuleRecord, "id">): RuleRecord {
	return {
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
		...overrides,
	};
}

const sitePlan = rule({ id: "rule-site" });
const videosPlan = rule({
	id: "rule-videos",
	scopeType: "collection",
	scopeKey: "videos",
	priceUsd: 12,
	yearlyPriceUsd: null,
});
const contentMembership = rule({
	id: "rule-content-membership",
	scopeType: "content",
	scopeKey: "videos/morning-flow",
});
const dayPass = rule({ id: "rule-day-pass", model: "day-pass", priceUsd: 2 });
const perArticle = rule({
	id: "rule-per-article",
	scopeType: "content",
	scopeKey: "posts/demo-post",
	model: "per-article",
	priceUsd: 3,
	interval: null,
	yearlyPriceUsd: null,
});

async function repositoriesWith(...rules: RuleRecord[]) {
	const repositories = createTestRepositories();
	for (const item of rules) await repositories.rules.create(item);
	return repositories;
}

async function verifiedRequest(repositories: ReturnType<typeof createTestRepositories>) {
	const { token } = await repositories.sessions.create({
		subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }],
		expiresAt: null,
	});
	return new Request(request, { headers: { cookie: `em_cash_session=${token}` } });
}

async function run(
	repositories: ReturnType<typeof createTestRepositories>,
	payload: unknown,
	resolveContent = vi.fn(async () => postContent),
) {
	return handleCheckout({
		repositories,
		config,
		request: await verifiedRequest(repositories),
		payload: payload as CheckoutRouteInput,
		resolveContent,
		readerId: "reader-1",
	});
}

function sentToStripe(): Record<string, any> {
	expect(createSessionMock).toHaveBeenCalledOnce();
	return createSessionMock.mock.calls[0]?.[0];
}

beforeEach(() => {
	createSessionMock.mockReset();
	retrieveSessionMock.mockReset();
	createSessionMock.mockResolvedValue({
		id: "cs_test_plan",
		url: "https://checkout.stripe.com/c/pay/cs_test_plan",
	});
});

describe("plan checkout", () => {
	it.each([
		["an unknown rule", "rule-missing"],
		["a rule that is not a membership", "rule-day-pass"],
		["a membership for one entry", "rule-content-membership"],
	])("refuses %s without calling Stripe", async (_label, ruleId) => {
		const repositories = await repositoriesWith(sitePlan, dayPass, contentMembership);
		const resolveContent = vi.fn(async () => postContent);

		const result = await run(
			repositories,
			{ action: "create", ruleId, returnPath: "/membership" },
			resolveContent,
		);

		expect(result).toEqual({ enabled: true, error: "This plan is not available." });
		expect(createSessionMock).not.toHaveBeenCalled();
		expect(resolveContent).not.toHaveBeenCalled();
		expect(await repositories.analytics.listAll()).toEqual([]);
	});

	it("starts a site membership without any content and prices it from the rule", async () => {
		const repositories = await repositoriesWith(sitePlan);
		const resolveContent = vi.fn(async () => postContent);

		const result = await run(
			repositories,
			{ action: "create", ruleId: "rule-site", returnPath: "/membership" },
			resolveContent,
		);

		expect(result).toEqual({
			enabled: true,
			redirectUrl: "https://checkout.stripe.com/c/pay/cs_test_plan",
			sessionId: "cs_test_plan",
			error: undefined,
		});
		expect(resolveContent).not.toHaveBeenCalled();
		const params = sentToStripe();
		expect(params.mode).toBe("subscription");
		expect(params.client_reference_id).toBe("reader-1");
		expect(params.line_items[0].price_data).toMatchObject({
			currency: "usd",
			unit_amount: 900,
			recurring: { interval: "month" },
		});
		const expectedMetadata = {
			ruleId: "rule-site",
			ruleModel: "subscription",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			interval: "month",
			priceUsd: "9",
			verifiedEmailKey: "buyer@example.com",
			emCashCheckoutAttempt: expect.any(String),
		};
		expect(params.metadata).toEqual(expectedMetadata);
		expect(params.subscription_data.metadata).toEqual(expectedMetadata);
		expect(params.success_url).toBe(
			"https://example.com/membership?em_cash_checkout=success&em_cash_mode=subscription&session_id={CHECKOUT_SESSION_ID}",
		);
		expect(params.cancel_url).toBe("https://example.com/membership?em_cash_checkout=cancelled");

		const events = await repositories.analytics.listAll();
		expect(events).toHaveLength(1);
		expect(events[0]).toMatchObject({
			type: "stripe_checkout_started",
			contentId: null,
			method: "stripe",
			amountUsd: 9,
			metadata: {
				sessionId: "cs_test_plan",
				ruleScopeType: "site",
				ruleScopeKey: "default",
				ruleModel: "subscription",
				interval: "month",
			},
		});
	});

	it("charges the rule's yearly price when the reader picks a year", async () => {
		const repositories = await repositoriesWith(sitePlan);

		await run(repositories, {
			action: "create",
			ruleId: "rule-site",
			interval: "year",
			returnPath: "/membership",
		});

		expect(sentToStripe().line_items[0].price_data).toMatchObject({
			unit_amount: 9900,
			recurring: { interval: "year" },
		});
	});

	it("sells a collection membership", async () => {
		const repositories = await repositoriesWith(videosPlan);

		await run(repositories, { action: "create", ruleId: "rule-videos", returnPath: "/join" });

		const params = sentToStripe();
		expect(params.line_items[0].price_data.unit_amount).toBe(1200);
		expect(params.metadata).toMatchObject({
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
		});
	});

	it("refuses an interval the rule does not offer without calling Stripe", async () => {
		const repositories = await repositoriesWith(videosPlan);

		const result = await run(repositories, {
			action: "create",
			ruleId: "rule-videos",
			interval: "year",
			returnPath: "/join",
		});

		expect(result).toEqual({
			enabled: true,
			error: "This membership does not offer that billing interval.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("ignores a hostile price, currency, scope and title in the payload", async () => {
		const repositories = await repositoriesWith(sitePlan);

		await run(repositories, {
			action: "create",
			ruleId: "rule-site",
			returnPath: "/membership",
			priceUsd: 0.01,
			yearlyPriceUsd: 0.01,
			currency: "jpy",
			scopeType: "collection",
			scopeKey: "videos",
			title: "Free",
			trialDays: 365,
		});

		const params = sentToStripe();
		expect(params.line_items[0].price_data).toMatchObject({ currency: "usd", unit_amount: 900 });
		expect(params.metadata).toMatchObject({
			priceUsd: "9",
			ruleScopeType: "site",
			ruleScopeKey: "default",
		});
		expect(params.subscription_data.trial_period_days).toBeUndefined();
	});
});

describe("a plan that needs approval (plans on request)", () => {
	const approvalPlan = rule({ id: "rule-approval", requiresApproval: true });

	it("checks approval on the article paywall before contacting Stripe", async () => {
		const repositories = await repositoriesWith(approvalPlan);
		const payload = { action: "create", collection: "posts", entryId: postContent.entryId, slug: postContent.slug };
		expect(await run(repositories, payload)).toMatchObject({ error: expect.stringContaining("needs approval") });
		expect(createSessionMock).not.toHaveBeenCalled();
		const emailKey = "buyer@example.com";
		await repositories.membershipRequests.apply({ rule: approvalPlan, emailKey, answers: {}, now: new Date().toISOString() });
		const stored = await repositories.membershipRequests.getVersioned(await membershipRequestId(approvalPlan.id, emailKey));
		await repositories.membershipRequests.saveIfUnchanged({ ...stored!.record, status: "approved" }, stored!.revision);
		const { token } = await repositories.sessions.create({
			subjects: ["buyer", "other"].map(name => ({ subjectType: "member" as const, subjectId: "member:" + name + "@example.com" })),
			expiresAt: null,
		});
		const ambiguous = await handleCheckout({
			repositories, config, payload: payload as CheckoutRouteInput, resolveContent: async () => postContent,
			request: new Request(request, { headers: { cookie: "em_cash_session=" + token } }), readerId: "reader-1",
		});
		expect(ambiguous).toMatchObject({ error: expect.stringContaining("needs approval") });
		expect(createSessionMock).not.toHaveBeenCalled();
		await run(repositories, payload);
		expect(createSessionMock).toHaveBeenCalledOnce();
	});

	it("refuses checkout without a live approval for this reader and plan, never calling Stripe", async () => {
		const repositories = await repositoriesWith(approvalPlan);

		const result = await run(repositories, { action: "create", ruleId: "rule-approval", returnPath: "/membership" });

		expect(result).toEqual({
			enabled: true,
			error: "This plan needs approval before you can join. Apply from the membership page.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("refuses checkout for a different reader's approval", async () => {
		const repositories = await repositoriesWith(approvalPlan);
		const otherId = await membershipRequestId("rule-approval", "someoneelse@example.com");
		await repositories.membershipRequests.apply({
			rule: approvalPlan,
			emailKey: "someoneelse@example.com",
			answers: {},
			now: "2026-11-05T00:00:00.000Z",
		});
		const stored = await repositories.membershipRequests.getVersioned(otherId);
		await repositories.membershipRequests.saveIfUnchanged(
			{ ...stored!.record, status: "approved", decidedAt: "2026-11-06T00:00:00.000Z", decidedBy: "admin-1" },
			stored!.revision,
		);

		// The approval belongs to someoneelse@example.com, not the buyer
		// starting this checkout.
		const result = await run(repositories, { action: "create", ruleId: "rule-approval", returnPath: "/membership" });
		expect(result).toEqual({
			enabled: true,
			error: "This plan needs approval before you can join. Apply from the membership page.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("allows checkout once this reader's application for this exact plan is approved", async () => {
		const repositories = await repositoriesWith(approvalPlan);
		const id = await membershipRequestId("rule-approval", "buyer@example.com");
		const applied = await repositories.membershipRequests.apply({
			rule: approvalPlan,
			emailKey: "buyer@example.com",
			answers: {},
			now: "2026-11-05T00:00:00.000Z",
		});
		expect(applied.record.id).toBe(id);
		const stored = await repositories.membershipRequests.getVersioned(id);
		await repositories.membershipRequests.saveIfUnchanged(
			{ ...stored!.record, status: "approved", decidedAt: "2026-11-06T00:00:00.000Z", decidedBy: "admin-1" },
			stored!.revision,
		);

		const result = await run(repositories, { action: "create", ruleId: "rule-approval", returnPath: "/membership" });

		expect(result.enabled).toBe(true);
		expect(result.error).toBeUndefined();
		expect(createSessionMock).toHaveBeenCalledOnce();
	});

	it("still refuses once the application is rejected", async () => {
		const repositories = await repositoriesWith(approvalPlan);
		const id = await membershipRequestId("rule-approval", "buyer@example.com");
		await repositories.membershipRequests.apply({
			rule: approvalPlan,
			emailKey: "buyer@example.com",
			answers: {},
			now: "2026-11-05T00:00:00.000Z",
		});
		const stored = await repositories.membershipRequests.getVersioned(id);
		await repositories.membershipRequests.saveIfUnchanged(
			{ ...stored!.record, status: "rejected", decidedAt: "2026-11-06T00:00:00.000Z", decidedBy: "admin-1" },
			stored!.revision,
		);

		const result = await run(repositories, { action: "create", ruleId: "rule-approval", returnPath: "/membership" });
		expect(result).toEqual({
			enabled: true,
			error: "This plan needs approval before you can join. Apply from the membership page.",
		});
	});
});

describe("return path", () => {
	const hostileCases: Array<[string, unknown, string]> = [
		["a protocol-relative URL", "//evil.example", "/"],
		["an absolute URL", "https://evil.example", "/"],
		["a backslash path", "/\\evil.example", "/"],
		["a path with a session_id query", "/membership?session_id=x", "/membership"],
		["a path with a fragment", "/membership#session_id=x", "/membership"],
		["a tab that a URL parser would drop", "/\t/evil.example", "/"],
		["a dot segment that hides a second slash", "/.//evil.example", "/evil.example"],
	];

	describe.each(hostileCases)("given %s", (_label, returnPath, expectedPath) => {
		it("keeps a subscription plan's return on this site", async () => {
			const repositories = await repositoriesWith(sitePlan);

			await run(repositories, { action: "create", ruleId: "rule-site", returnPath });

			const params = sentToStripe();
			expect(params.success_url).toBe(
				`https://example.com${expectedPath}?em_cash_checkout=success&em_cash_mode=subscription&session_id={CHECKOUT_SESSION_ID}`,
			);
			expect(params.cancel_url).toBe(
				`https://example.com${expectedPath}?em_cash_checkout=cancelled`,
			);
		});

		it("keeps a one-off purchase's return on this site", async () => {
			const repositories = await repositoriesWith(perArticle);

			await run(repositories, {
				action: "create",
				collection: "posts",
				entryId: postContent.entryId,
				slug: postContent.slug,
				returnPath,
			});

			const params = sentToStripe();
			expect(params.mode).toBe("payment");
			expect(params.success_url).toBe(
				`https://example.com${expectedPath}?em_cash_checkout=success&session_id={CHECKOUT_SESSION_ID}`,
			);
			expect(params.cancel_url).toBe(
				`https://example.com${expectedPath}?em_cash_checkout=cancelled`,
			);
		});
	});

	it("sends a non-string plan return path to the home page", async () => {
		const repositories = await repositoriesWith(sitePlan);

		await run(repositories, { action: "create", ruleId: "rule-site", returnPath: 42 });

		const params = sentToStripe();
		expect(params.success_url).toBe(
			"https://example.com/?em_cash_checkout=success&em_cash_mode=subscription&session_id={CHECKOUT_SESSION_ID}",
		);
		expect(params.cancel_url).toBe("https://example.com/?em_cash_checkout=cancelled");
	});

	it("falls back to the entry's own URL for a non-string one-off return path", async () => {
		const repositories = await repositoriesWith(perArticle);

		await run(repositories, {
			action: "create",
			collection: "posts",
			entryId: postContent.entryId,
			slug: postContent.slug,
			returnPath: 42,
		});

		const params = sentToStripe();
		expect(params.success_url).toBe(
			"https://example.com/posts/demo-post?em_cash_checkout=success&session_id={CHECKOUT_SESSION_ID}",
		);
		expect(params.cancel_url).toBe(
			"https://example.com/posts/demo-post?em_cash_checkout=cancelled",
		);
	});

	it("returns a membership bought on an entry to the page it was started from", async () => {
		const repositories = await repositoriesWith(sitePlan);

		await run(repositories, {
			action: "create",
			collection: "posts",
			entryId: postContent.entryId,
			slug: postContent.slug,
			returnPath: "/members/welcome?session_id=forged",
		});

		const params = sentToStripe();
		expect(params.success_url).toBe(
			"https://example.com/members/welcome?em_cash_checkout=success&em_cash_mode=subscription&session_id={CHECKOUT_SESSION_ID}",
		);
		// The entry still decides what is sold.
		expect(params.metadata).toMatchObject({
			contentId: "posts/demo-post",
			ruleId: "rule-site",
			priceUsd: "9",
		});
	});

	it("keeps a site base path in front of the return path", async () => {
		const repositories = await repositoriesWith(sitePlan);

		await handleCheckout({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com/blog/",
			}),
			request: await verifiedRequest(repositories),
			payload: { action: "create", ruleId: "rule-site", returnPath: "/membership" },
			resolveContent: vi.fn(async () => postContent),
		});

		expect(sentToStripe().cancel_url).toBe(
			"https://example.com/blog/membership?em_cash_checkout=cancelled",
		);
	});

	it("leaves the entry's own URL in place when no return path is sent", async () => {
		const repositories = await repositoriesWith(perArticle);

		await run(repositories, {
			action: "create",
			collection: "posts",
			entryId: postContent.entryId,
			slug: postContent.slug,
		});

		expect(sentToStripe().cancel_url).toBe(
			"https://example.com/posts/demo-post?em_cash_checkout=cancelled",
		);
	});
});

describe("entries in other collections", () => {
	const videoEntryId = "01J00000000000000000000001";
	const videoContent: TrustedCheckoutContent = {
		collection: "videos",
		entryId: videoEntryId,
		slug: "morning-flow",
		contentId: "videos/morning-flow",
		title: "Morning flow",
		url: "https://example.com/classes/morning-flow",
	};
	const videoRule = rule({
		id: "rule-video",
		scopeType: "content",
		scopeKey: "videos/morning-flow",
		model: "per-article",
		priceUsd: 5,
		interval: null,
		yearlyPriceUsd: null,
	});

	function paidVideoSession(metadata: Record<string, string> = {}) {
		return {
			id: "cs_test_video",
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			currency: "usd",
			livemode: false,
			created: Math.floor(Date.now() / 1000),
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_video",
			amount_total: 500,
			metadata: {
				contentId: "videos/morning-flow",
				collection: "videos",
				entryId: videoEntryId,
				slug: "morning-flow",
				ruleId: "rule-video",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "videos/morning-flow",
				priceUsd: "5",
				...metadata,
			},
		};
	}

	it("sells a videos entry and returns to its own URL", async () => {
		const repositories = await repositoriesWith(videoRule);
		const resolveContent = vi.fn(async () => videoContent);

		await run(
			repositories,
			{ action: "create", collection: "videos", entryId: videoEntryId, slug: "morning-flow" },
			resolveContent,
		);

		expect(resolveContent).toHaveBeenCalledWith({
			collection: "videos",
			entryId: videoEntryId,
			slug: "morning-flow",
		});
		const params = sentToStripe();
		expect(params.metadata).toMatchObject({
			contentId: "videos/morning-flow",
			collection: "videos",
		});
		expect(params.cancel_url).toBe(
			"https://example.com/classes/morning-flow?em_cash_checkout=cancelled",
		);
	});

	it("finalises a paid videos entry", async () => {
		retrieveSessionMock.mockResolvedValue(paidVideoSession());
		const repositories = await repositoriesWith(videoRule);
		const resolveContent = vi.fn(async () => videoContent);

		const result = await run(
			repositories,
			{ action: "finalize", sessionId: "cs_test_video" },
			resolveContent,
		);

		expect(result).toMatchObject({ enabled: true, finalized: true });
		expect(resolveContent).toHaveBeenCalledWith({
			collection: "videos",
			entryId: videoEntryId,
			slug: "morning-flow",
		});
		expect(await repositories.entitlements.listAll()).toEqual([
			expect.objectContaining({
				contentId: "videos/morning-flow",
				paymentRef: "stripe:pi_video",
				status: "active",
			}),
		]);
	});

	it.each([
		["a content ID from another collection", { contentId: "posts/morning-flow" }],
		["a content ID with another slug", { contentId: "videos/evening-flow" }],
		["a collection that is not a slug", { collection: "Videos!", contentId: "Videos!/morning-flow" }],
		["a missing collection", { collection: "", contentId: "/morning-flow" }],
	])("rejects %s", async (_label, metadata) => {
		retrieveSessionMock.mockResolvedValue(paidVideoSession(metadata));
		const repositories = await repositoriesWith(videoRule);
		const resolveContent = vi.fn(async () => videoContent);

		const result = await run(
			repositories,
			{ action: "finalize", sessionId: "cs_test_video" },
			resolveContent,
		);

		expect(result.finalized).toBe(false);
		expect(result.error).toMatch(/content locator|contentId/);
		expect(resolveContent).not.toHaveBeenCalled();
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});

	it("rejects a videos session when the entry now resolves elsewhere", async () => {
		retrieveSessionMock.mockResolvedValue(paidVideoSession());
		const repositories = await repositoriesWith(videoRule);

		const result = await run(
			repositories,
			{ action: "finalize", sessionId: "cs_test_video" },
			vi.fn(async () => null),
		);

		expect(result).toMatchObject({
			finalized: false,
			error: "Stripe session refers to content that is not published or no longer exists.",
		});
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});
});
