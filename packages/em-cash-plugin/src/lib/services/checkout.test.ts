import { beforeEach, describe, expect, it, vi } from "vitest";

const stripeMock = vi.hoisted(() => ({
	createStripeCheckoutSession: vi.fn(),
	finalizeStripeCheckoutSession: vi.fn(),
	getStripeSecretKeyConfigurationError: vi.fn((secretKey: string | null) => {
		if (!secretKey) return "Stripe is not configured";
		if (!secretKey.startsWith("sk_test_") && !secretKey.startsWith("sk_live_")) {
			return "STRIPE_SECRET_KEY must start with sk_test_ or sk_live_ before Stripe Checkout or webhook verification can run.";
		}
		return null;
	}),
}));

vi.mock("../payments/stripe.js", async (importOriginal) => ({
	...await importOriginal<typeof import("../payments/stripe.js")>(),
	createStripeCheckoutSession: stripeMock.createStripeCheckoutSession,
	finalizeStripeCheckoutSession: async (...args: unknown[]) => ({
		collection: "posts",
		entryId: "01J00000000000000000000000",
		slug: "demo-post",
		ruleId: "rule-1",
		createdAt: new Date().toISOString(),
		clientReferenceId: null,
		...(await stripeMock.finalizeStripeCheckoutSession(...args)),
	}),
	getStripeSecretKeyConfigurationError: stripeMock.getStripeSecretKeyConfigurationError,
}));

import {
	createStripeCheckoutSession,
} from "../payments/stripe.js";
import {
	createTestConfig,
	createTestContent,
	createTestRepositories as createBaseTestRepositories,
} from "../test-utils.js";
import {
	handleCheckout as handleCheckoutService,
	handleStripeWebhookEvent as handleStripeWebhookEventService,
} from "./checkout.js";

const createStripeCheckoutSessionMock = vi.mocked(createStripeCheckoutSession);
const finalizeStripeCheckoutSessionMock = stripeMock.finalizeStripeCheckoutSession;

const trustedContent = createTestContent();
const resolveContent = vi.fn(async () => trustedContent);
const defaultRule = {
	id: "rule-1",
	scopeType: "content" as const,
	scopeKey: trustedContent.contentId,
	model: "per-article" as const,
	priceUsd: 0.01,
	previewMode: "truncate" as const,
	previewWords: 150,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-04-06T00:00:00.000Z",
	updatedAt: "2026-04-06T00:00:00.000Z",
};

function createTestRepositories() {
	const repositories = createBaseTestRepositories();
	void repositories.rules.create(defaultRule);
	return repositories;
}

function handleCheckout(
	input: Omit<Parameters<typeof handleCheckoutService>[0], "resolveContent">,
) {
	return handleCheckoutService({ ...input, resolveContent });
}

function handleStripeWebhookEvent(
	input: Omit<Parameters<typeof handleStripeWebhookEventService>[0], "resolveContent">,
) {
	return handleStripeWebhookEventService({ ...input, resolveContent });
}

describe("stripe webhook handling", () => {
	beforeEach(() => {
		createStripeCheckoutSessionMock.mockReset();
		finalizeStripeCheckoutSessionMock.mockReset();
	});

	it("keeps webhook processing disabled until the signing secret is configured", async () => {
		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: null,
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: false,
			status: "disabled",
			message: "Stripe webhook signing secret is not configured.",
			processedSessionId: "cs_test_123",
		});
		expect(finalizeStripeCheckoutSessionMock).not.toHaveBeenCalled();
	});

	it("keeps webhook processing disabled when STRIPE_WEBHOOK_SECRET is not a whsec signing secret", async () => {
		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "not-a-whsec-secret",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: false,
			status: "disabled",
			message:
				"Stripe webhook signing secret must use the Stripe whsec_ format before verification can run.",
			processedSessionId: "cs_test_123",
		});
		expect(finalizeStripeCheckoutSessionMock).not.toHaveBeenCalled();
	});

	it("keeps webhook processing disabled when STRIPE_SECRET_KEY has an invalid prefix", async () => {
		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "rk_live_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: false,
			status: "disabled",
			message:
				"STRIPE_SECRET_KEY must start with sk_test_ or sk_live_ before Stripe Checkout or webhook verification can run.",
			processedSessionId: "cs_test_123",
		});
		expect(finalizeStripeCheckoutSessionMock).not.toHaveBeenCalled();
	});

	it("ignores unrelated webhook events", async () => {
		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "payment_intent.created",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			status: "ignored",
			processedSessionId: "cs_test_123",
		});
		await expect(repositories.entitlements.listRecent(10)).resolves.toHaveLength(0);
	});

	it("creates an entitlement from a verified checkout session", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});

		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			status: "processed",
			processedSessionId: "cs_test_123",
		});
		await expect(repositories.entitlements.listRecent(10)).resolves.toEqual([
			expect.objectContaining({
				subjectType: "user",
				subjectId: "stripe:cus_123",
				contentId: "posts/demo-post",
				paymentRef: "stripe:pi_123",
				source: "stripe",
				status: "active",
			}),
		]);
		expect(result.message).toBe("Stripe webhook processed cs_test_123.");
		expect(result).not.toHaveProperty("cookies");
	});

	it("does not mint browser sessions while processing webhooks", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});

		const repositories = createTestRepositories();
		const sessionCreateSpy = vi.spyOn(repositories.sessions, "create");
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			status: "processed",
			processedSessionId: "cs_test_123",
		});
		expect(sessionCreateSpy).not.toHaveBeenCalled();
	});

	it("does not double-count a replayed paid checkout session", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});

		const repositories = createTestRepositories();
		const config = createTestConfig({
			stripeSecretKey: "sk_test_123",
			stripeWebhookSecret: "whsec_123",
		});

		await handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});
		await handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		await expect(repositories.entitlements.listRecent(10)).resolves.toHaveLength(1);
		await expect(repositories.analytics.listRecent(10)).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "stripe_paid",
					contentId: "posts/demo-post",
					amountUsd: 0.01,
				}),
				expect.objectContaining({
					type: "stripe_webhook_observed",
					contentId: "posts/demo-post",
					amountUsd: 0.01,
				}),
			]),
		);
		await expect(repositories.readers.listAll()).resolves.toEqual([
			expect.objectContaining({
				email: "reader@example.com",
				grantsCount: 1,
				totalSpentUsd: 0.01,
			}),
		]);
	});

	it("records webhook visibility when the return flow already finalized the entitlement", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
			contentTitle: "Demo Post",
		});

		const repositories = createTestRepositories();
		const config = createTestConfig({
			stripeSecretKey: "sk_test_123",
			stripeWebhookSecret: "whsec_123",
		});

		await repositories.entitlements.create({
			subjectType: "email",
			subjectId: "reader@example.com",
			contentId: "posts/demo-post",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
			ruleModel: "per-article",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "stripe:pi_123",
			createdAt: "2026-04-06T10:05:00.000Z",
			expiresAt: null,
		});
		await repositories.analytics.record({
			type: "stripe_paid",
			contentId: "posts/demo-post",
			method: "stripe",
			amountUsd: 0.01,
			metadata: {
				finalizationSource: "return",
				sessionId: "cs_test_123",
				paymentRef: "stripe:pi_123",
				contentTitle: "Demo Post",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				ruleModel: "per-article",
			},
		});

		await handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});
		await handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		await expect(repositories.entitlements.listRecent(10)).resolves.toHaveLength(1);
		await expect(repositories.analytics.listRecent(10)).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "stripe_paid",
					metadata: expect.objectContaining({
						finalizationSource: "return",
						paymentRef: "stripe:pi_123",
					}),
				}),
				expect.objectContaining({
					type: "stripe_webhook_observed",
					metadata: expect.objectContaining({
						finalizationSource: "webhook",
						paymentRef: "stripe:pi_123",
					}),
				}),
			]),
		);
	});

	it("rejects paid checkout sessions with missing metadata", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "",
			model: "",
			ruleScopeType: null,
			ruleScopeKey: null,
		});

		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			status: "failed",
			message: "Stripe session metadata is incomplete.",
			processedSessionId: "cs_test_123",
		});
		await expect(repositories.entitlements.listRecent(10)).resolves.toHaveLength(0);
		await expect(repositories.analytics.listRecent(10)).resolves.toHaveLength(0);
		await expect(repositories.readers.listAll()).resolves.toHaveLength(0);
	});

	it("fails closed when a signed checkout event cannot be safely finalized", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
			error: "Stripe session livemode does not match the configured STRIPE_SECRET_KEY mode.",
		});

		const repositories = createTestRepositories();
		const result = await handleStripeWebhookEvent({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_live_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			status: "failed",
			message: "Stripe session livemode does not match the configured STRIPE_SECRET_KEY mode.",
			processedSessionId: "cs_live_123",
		});
		await expect(repositories.entitlements.listRecent(10)).resolves.toHaveLength(0);
		await expect(repositories.analytics.listRecent(10)).resolves.toHaveLength(0);
		await expect(repositories.readers.listAll()).resolves.toHaveLength(0);
	});

	it("returns a retryable failure when verified webhook finalization throws", async () => {
		finalizeStripeCheckoutSessionMock.mockRejectedValue(
			new Error("Stripe API unavailable"),
		);

		const result = await handleStripeWebhookEvent({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
			}),
			eventType: "checkout.session.completed",
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			status: "failed",
			message: "Stripe API unavailable",
			processedSessionId: "cs_test_123",
		});
	});

	it("marks checkout cookies secure on https origins", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});

		const result = await handleCheckout({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
			}),
			request: new Request("https://example.com/posts/demo-post?session_id=cs_test_123"),
			payload: {
				action: "finalize",
				sessionId: "cs_test_123",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			finalized: true,
		});
		expect(result.cookies?.[0]?.secure).toBe(true);
	});

	it("keeps localhost checkout cookies non-secure even when PUBLIC_SITE_URL is https", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});

		const result = await handleCheckout({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
			}),
			request: new Request("http://localhost:4321/posts/demo-post?session_id=cs_test_123"),
			payload: {
				action: "finalize",
				sessionId: "cs_test_123",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			finalized: true,
		});
		expect(result.cookies?.[0]?.secure).toBe(false);
	});

	it("marks checkout cookies secure when https is forwarded by a proxy header", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_123",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});

		const result = await handleCheckout({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
			}),
			request: new Request("http://internal-origin/posts/demo-post?session_id=cs_test_123", {
				headers: {
					"x-forwarded-proto": "https",
				},
			}),
			payload: {
				action: "finalize",
				sessionId: "cs_test_123",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			finalized: true,
		});
		expect(result.cookies?.[0]?.secure).toBe(true);
	});

	it("records a checkout-start analytics event when Stripe returns a redirect", async () => {
			createStripeCheckoutSessionMock.mockResolvedValue({
				enabled: true,
				redirectUrl: "https://checkout.stripe.com/pay/cs_test_123",
				sessionId: "cs_test_123",
			});

		const repositories = createTestRepositories();
		const content = createTestContent();
		const result = await handleCheckout({
			repositories,
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			request: new Request(content.url, { method: "POST" }),
			payload: {
				action: "create",
				collection: "posts",
				entryId: content.entryId,
				slug: content.slug,
			},
		});
		expect(result).toMatchObject({
			enabled: true,
			redirectUrl: "https://checkout.stripe.com/pay/cs_test_123",
			sessionId: "cs_test_123",
		});

		await expect(repositories.analytics.listRecent(5)).resolves.toEqual([
				expect.objectContaining({
					type: "stripe_checkout_started",
					contentId: content.contentId,
					method: "stripe",
					metadata: expect.objectContaining({
						sessionId: "cs_test_123",
						ruleScopeType: "content",
						ruleScopeKey: content.contentId,
						ruleModel: "per-article",
					}),
				}),
			]);
		});

	it("returns a route error without recording analytics when Stripe checkout creation fails cleanly", async () => {
		createStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			error: "The Checkout Session's total amount must convert to at least 30 pence.",
		});

		const repositories = createTestRepositories();
		const content = createTestContent();
		const result = await handleCheckout({
			repositories,
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			request: new Request(content.url, { method: "POST" }),
			payload: {
				action: "create",
				collection: "posts",
				entryId: content.entryId,
				slug: content.slug,
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			redirectUrl: undefined,
			error: "The Checkout Session's total amount must convert to at least 30 pence.",
		});
		await expect(repositories.analytics.listRecent(5)).resolves.toEqual([]);
	});

	it("ignores browser-supplied checkout price, title, URL, scope, and model", async () => {
		createStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			redirectUrl: "https://checkout.stripe.com/pay/cs_test_authoritative",
			sessionId: "cs_test_authoritative",
		});
		const repositories = createTestRepositories();
		await handleCheckoutService({
			repositories,
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			request: new Request("https://example.com/posts/demo-post", { method: "POST" }),
			resolveContent,
			payload: {
				action: "create",
				collection: "posts",
				entryId: trustedContent.entryId,
				slug: "demo-post",
				priceUsd: 0.001,
				title: "Attacker title",
				url: "https://attacker.example/return",
				scopeType: "site",
				model: "day-pass",
			} as never,
		});

		expect(createStripeCheckoutSessionMock).toHaveBeenLastCalledWith(
			expect.objectContaining({
				content: trustedContent,
				rule: expect.objectContaining({
					id: "rule-1",
					priceUsd: 0.01,
					model: "per-article",
					scopeType: "content",
				}),
			}),
		);
	});

	it("rejects paid sessions whose signed metadata disagrees with current server state", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "reader@example.com",
			stripeCustomerId: "cus_123",
			paymentRef: "stripe:pi_tampered",
			amountUsd: 0.01,
			contentId: "posts/demo-post",
			collection: "posts",
			entryId: trustedContent.entryId,
			slug: "demo-post",
			ruleId: "attacker-rule",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});
		const repositories = createTestRepositories();
		const result = await handleCheckout({
			repositories,
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			request: new Request("https://example.com/posts/demo-post"),
			payload: { action: "finalize", sessionId: "cs_test_tampered" },
		});

		expect(result).toMatchObject({
			enabled: true,
			finalized: false,
			error: "Stripe session payment metadata no longer matches the server-side access rule.",
		});
		await expect(repositories.entitlements.listRecent(10)).resolves.toEqual([]);
	});
});

describe("one-off checkout returns", () => {
	const config = createTestConfig({ stripeSecretKey: "sk_test_123" });
	const paidSession = {
		enabled: true,
		paid: true,
		email: "victim@example.com",
		stripeCustomerId: "cus_attacker",
		paymentRef: "stripe:pi_1",
		amountUsd: 0.01,
		contentId: "posts/demo-post",
		model: "per-article",
		ruleScopeType: "content",
		ruleScopeKey: "posts/demo-post",
	};

	beforeEach(() => {
		createStripeCheckoutSessionMock.mockReset();
		finalizeStripeCheckoutSessionMock.mockReset();
	});

	function returningBrowser(cookies: Record<string, string> = {}) {
		const header = Object.entries(cookies)
			.map(([name, value]) => `${name}=${value}`)
			.join("; ");
		return new Request("http://localhost:4321/posts/demo-post?session_id=cs_test_1", {
			headers: header ? { cookie: header } : {},
		});
	}

	function finalize(
		repositories: ReturnType<typeof createTestRepositories>,
		request: Request,
		sessionId = "cs_test_1",
	) {
		return handleCheckout({
			repositories,
			config,
			request,
			payload: { action: "finalize", sessionId },
		});
	}

	it("keys the purchase to the paying Stripe customer, never the email typed at checkout", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			...paidSession,
			clientReferenceId: "reader-1",
		});
		const repositories = createTestRepositories();

		const result = await finalize(repositories, returningBrowser({ em_cash_reader: "reader-1" }));

		expect(result.finalized).toBe(true);
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_1")).toMatchObject({
			subjectType: "user",
			subjectId: "stripe:cus_attacker",
		});
		const session = await repositories.sessions.get(result.cookies![0]!.value);
		expect(session?.subjects).toEqual([{ subjectType: "user", subjectId: "stripe:cus_attacker" }]);
		expect(JSON.stringify(session)).not.toContain("victim@example.com");
		expect(result.cookies?.[0]?.maxAge).toBe(365 * 24 * 60 * 60);
		// The email is still kept for the site owner.
		expect((await repositories.readers.listAll())[0]).toMatchObject({
			email: "victim@example.com",
		});
	});

	it("settles an already-paid article checkout after the publisher adds a reader requirement", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			...defaultRule, id: "archive-readers", model: "reader-access", priceUsd: 0,
			priority: 1, requirement: { kind: "capability", name: "archive" },
		});
		finalizeStripeCheckoutSessionMock.mockResolvedValue({ ...paidSession, ruleId: defaultRule.id });

		const settled = await finalize(repositories, returningBrowser());

		expect(settled.finalized).toBe(true);
		await expect(repositories.entitlements.findByPaymentRef(paidSession.paymentRef)).resolves.toMatchObject({
			accessType: "single", contentId: defaultRule.scopeKey, amountUsd: defaultRule.priceUsd,
		});
		await expect(repositories.rules.resolveForContent("posts", defaultRule.scopeKey)).resolves.toMatchObject({ id: "archive-readers" });
	});

	it("falls back to the Checkout Session ID when Stripe returns no customer", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({ ...paidSession, stripeCustomerId: null });
		const repositories = createTestRepositories();

		await finalize(repositories, returningBrowser());

		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_1")).toMatchObject({
			subjectType: "user",
			subjectId: "stripe:cs_test_1",
		});
	});

	it.each([
		["another browser's reader cookie", { em_cash_reader: "reader-2" }],
		["no reader cookie", {}],
	])("records the purchase but sets no cookie when the link is opened with %s", async (_label, cookies) => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			...paidSession,
			clientReferenceId: "reader-1",
		});
		const repositories = createTestRepositories();

		const result = await finalize(repositories, returningBrowser(cookies));

		expect(result).toEqual({
			enabled: true,
			finalized: false,
			error: "Your payment was received. Open this link in the browser you paid in to get access.",
		});
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_1")).toMatchObject({
			status: "active",
		});
	});

	it("records the purchase but sets no cookie for a link older than two hours", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({
			...paidSession,
			clientReferenceId: "reader-1",
			createdAt: new Date(Date.now() - 2 * 60 * 60 * 1000 - 60_000).toISOString(),
		});
		const repositories = createTestRepositories();

		const result = await finalize(repositories, returningBrowser({ em_cash_reader: "reader-1" }));

		expect(result.finalized).toBe(false);
		expect(result.cookies).toBeUndefined();
		expect(result.error).toMatch(/expired/);
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
	});

	it("holds a session with no reader binding to the time window alone", async () => {
		finalizeStripeCheckoutSessionMock.mockResolvedValue({ ...paidSession, clientReferenceId: null });
		const repositories = createTestRepositories();

		const result = await finalize(repositories, returningBrowser());

		expect(result.finalized).toBe(true);
	});

	it("never sends a malformed session ID to Stripe", async () => {
		const repositories = createTestRepositories();

		for (const sessionId of ["not-a-session", "cs_test_", "pi_123", "cs_test_a/b", `cs_test_${"a".repeat(300)}`]) {
			const result = await finalize(repositories, returningBrowser(), sessionId);
			expect(result).toMatchObject({ finalized: false, error: "This checkout link is not valid." });
		}
		expect(finalizeStripeCheckoutSessionMock).not.toHaveBeenCalled();
	});

	it("keeps both purchases readable after two checkouts in one browser", async () => {
		const repositories = createTestRepositories();
		finalizeStripeCheckoutSessionMock.mockResolvedValueOnce({
			...paidSession,
			stripeCustomerId: "cus_first",
			paymentRef: "stripe:pi_first",
			clientReferenceId: "reader-1",
		});
		const first = await finalize(repositories, returningBrowser({ em_cash_reader: "reader-1" }));
		const firstToken = first.cookies![0]!.value;

		finalizeStripeCheckoutSessionMock.mockResolvedValueOnce({
			...paidSession,
			stripeCustomerId: "cus_second",
			paymentRef: "stripe:pi_second",
			clientReferenceId: "reader-1",
		});
		const second = await finalize(
			repositories,
			returningBrowser({ em_cash_reader: "reader-1", em_cash_session: firstToken }),
			"cs_test_2",
		);

		const session = await repositories.sessions.get(second.cookies![0]!.value);
		expect(session?.subjects).toEqual([
			{ subjectType: "user", subjectId: "stripe:cus_second" },
			{ subjectType: "user", subjectId: "stripe:cus_first" },
		]);
		// The first token still works for the first purchase and gains nothing.
		expect((await repositories.sessions.get(firstToken))?.subjects).toEqual([
			{ subjectType: "user", subjectId: "stripe:cus_first" },
		]);
	});

	it("caps a session at twenty-five subjects, newest first", async () => {
		const repositories = createTestRepositories();
		let token: string | undefined;
		for (let index = 0; index < 27; index += 1) {
			finalizeStripeCheckoutSessionMock.mockResolvedValueOnce({
				...paidSession,
				stripeCustomerId: `cus_${index}`,
				paymentRef: `stripe:pi_${index}`,
			});
			const result = await finalize(
				repositories,
				returningBrowser(token ? { em_cash_session: token } : {}),
				`cs_test_${index}`,
			);
			token = result.cookies![0]!.value;
		}

		const subjects = (await repositories.sessions.get(token!))?.subjects ?? [];
		expect(subjects).toHaveLength(25);
		expect(subjects[0]?.subjectId).toBe("stripe:cus_26");
		expect(subjects.at(-1)?.subjectId).toBe("stripe:cus_2");
	});

	it("stores the browser's reader cookie on a one-off checkout", async () => {
		createStripeCheckoutSessionMock.mockResolvedValue({
			enabled: true,
			redirectUrl: "https://checkout.stripe.com/pay/cs_test_1",
			sessionId: "cs_test_1",
		});

		await handleCheckout({
			repositories: createTestRepositories(),
			config,
			request: new Request("http://localhost:4321/posts/demo-post", { method: "POST" }),
			payload: {
				action: "create",
				collection: "posts",
				entryId: trustedContent.entryId,
				slug: trustedContent.slug,
			},
			readerId: "reader-1",
		});

		expect(createStripeCheckoutSessionMock).toHaveBeenCalledWith(
			expect.objectContaining({ readerId: "reader-1" }),
		);
	});
});

describe("a refund that races the purchase it refunds", () => {
	const config = createTestConfig({
		stripeSecretKey: "sk_test_123",
		stripeWebhookSecret: "whsec_123",
	});
	const paidSession = {
		enabled: true,
		paid: true,
		email: "reader@example.com",
		stripeCustomerId: "cus_1",
		paymentRef: "stripe:pi_1",
		amountUsd: 0.01,
		contentId: "posts/demo-post",
		model: "per-article",
		ruleScopeType: "content",
		ruleScopeKey: "posts/demo-post",
		clientReferenceId: "reader-1",
	};
	const payingBrowser = () =>
		new Request("http://localhost:4321/posts/demo-post?session_id=cs_test_1", {
			headers: { cookie: "em_cash_reader=reader-1" },
		});

	beforeEach(() => {
		finalizeStripeCheckoutSessionMock.mockReset();
		finalizeStripeCheckoutSessionMock.mockResolvedValue(paidSession);
	});

	function refund(repositories: ReturnType<typeof createTestRepositories>, fully = true) {
		return handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "charge.refunded",
			sessionId: "ch_1",
			eventObject: { id: "ch_1", payment_intent: "pi_1", refunded: fully },
		});
	}

	function checkoutWebhook(repositories: ReturnType<typeof createTestRepositories>) {
		return handleStripeWebhookEvent({
			repositories,
			config,
			eventType: "checkout.session.completed",
			sessionId: "cs_test_1",
			eventObject: { id: "cs_test_1", mode: "payment" },
		});
	}

	function returnToSite(repositories: ReturnType<typeof createTestRepositories>) {
		return handleCheckout({
			repositories,
			config,
			request: payingBrowser(),
			payload: { action: "finalize", sessionId: "cs_test_1" },
		});
	}

	async function expectRevokedOnce(repositories: ReturnType<typeof createTestRepositories>) {
		expect(await repositories.entitlements.listAll()).toEqual([
			expect.objectContaining({ paymentRef: "stripe:pi_1", status: "refunded" }),
		]);
		expect(
			await repositories.entitlements.findActiveForContent(
				["stripe:cus_1"],
				"posts/demo-post",
				new Date().toISOString(),
			),
		).toBeNull();
		const events = await repositories.analytics.listAll();
		expect(events.filter((event) => event.type === "stripe_refunded")).toHaveLength(1);
		expect(events.filter((event) => event.type === "stripe_paid")).toHaveLength(1);
	}

	it("revokes a purchase recorded by the return after the refund arrived", async () => {
		const repositories = createTestRepositories();

		expect((await refund(repositories)).status).toBe("ignored");
		expect(await repositories.refunds.isRefunded("stripe:pi_1")).toBe(true);

		const returned = await returnToSite(repositories);
		expect(returned).toEqual({
			enabled: true,
			finalized: false,
			error: "This payment was refunded.",
		});
		expect(returned.error).not.toMatch(/pi_|ch_|cs_|cus_/);
		expect(returned.cookies).toBeUndefined();
		await expectRevokedOnce(repositories);

		// The webhook arrives late as well. Nothing to retry, nothing new to count.
		expect((await checkoutWebhook(repositories)).status).toBe("processed");
		await expectRevokedOnce(repositories);
	});

	it("revokes a purchase recorded by the webhook after the refund arrived", async () => {
		const repositories = createTestRepositories();

		await refund(repositories);
		expect((await checkoutWebhook(repositories)).status).toBe("processed");
		await expectRevokedOnce(repositories);

		// A return opened afterwards still signs nobody in.
		const returned = await returnToSite(repositories);
		expect(returned).toMatchObject({ finalized: false, error: "This payment was refunded." });
		expect(returned.cookies).toBeUndefined();
		await expectRevokedOnce(repositories);
	});

	it("revokes a purchase that was recorded before the refund", async () => {
		const repositories = createTestRepositories();

		const returned = await returnToSite(repositories);
		expect(returned.finalized).toBe(true);

		const result = await refund(repositories);
		await refund(repositories);

		expect(result.status).toBe("processed");
		await expectRevokedOnce(repositories);
	});

	it("ends revoked when the refund and the return run at the same time", async () => {
		const repositories = createTestRepositories();

		await Promise.all([refund(repositories), returnToSite(repositories), checkoutWebhook(repositories)]);

		await expectRevokedOnce(repositories);
	});

	it("writes no marker for a partial refund", async () => {
		const repositories = createTestRepositories();

		expect((await refund(repositories, false)).status).toBe("ignored");
		expect(await repositories.refunds.isRefunded("stripe:pi_1")).toBe(false);

		const returned = await returnToSite(repositories);
		expect(returned.finalized).toBe(true);
		expect(await repositories.entitlements.findByPaymentRef("stripe:pi_1")).toMatchObject({
			status: "active",
		});
	});
});
