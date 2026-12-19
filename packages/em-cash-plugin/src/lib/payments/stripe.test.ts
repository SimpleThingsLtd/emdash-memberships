import { beforeEach, describe, expect, it, vi } from "vitest";

const createSessionMock = vi.fn();
const retrieveSessionMock = vi.fn();
const stripeConstructorMock = vi.fn();

vi.mock("stripe", () => {
	class Stripe {
		constructor(secretKey: string, options?: unknown) {
			stripeConstructorMock(secretKey, options);
		}

		checkout = {
			sessions: {
				create: createSessionMock,
				retrieve: async (...args: unknown[]) => {
					const session = await retrieveSessionMock(...args);
					return {
						...session,
						metadata: {
							collection: "posts",
							entryId: "01J00000000000000000000000",
							slug: "demo-post",
							ruleId: "rule-1",
							...session?.metadata,
						},
					};
				},
			},
		};
	}

	return { default: Stripe };
});

import { createTestConfig, createTestContent } from "../test-utils.js";
import {
	createStripeCheckoutSession,
	finalizeStripeCheckoutSession,
	getStripeClient,
} from "./stripe.js";

describe("stripe payment helpers", () => {
	beforeEach(() => {
		createSessionMock.mockReset();
		retrieveSessionMock.mockReset();
		stripeConstructorMock.mockReset();
	});

	it("pins the Stripe client to the hardening API version", async () => {
		createSessionMock.mockResolvedValue({
			id: "cs_test_version",
			url: "https://checkout.stripe.com/pay/cs_test_version",
		});

		await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
			}),
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({
				url: "https://example.com/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(stripeConstructorMock).toHaveBeenCalledWith("sk_test_123", {
			apiVersion: "2026-03-25.dahlia",
		});
	});

	it("does not construct a Stripe client when the secret key is missing", () => {
		const client = getStripeClient(
			createTestConfig({
				stripeSecretKey: null,
			}),
		);

		expect(client).toBeNull();
		expect(stripeConstructorMock).not.toHaveBeenCalled();
	});

	it.each(["sk_test_123", "sk_live_123", "rk_test_123", "rk_live_123"])("constructs a Stripe client for supported key %s", (key) => {
		const client = getStripeClient(
			createTestConfig({
				stripeSecretKey: key,
			}),
		);

		expect(client).not.toBeNull();
		expect(stripeConstructorMock).toHaveBeenCalledWith(key, {
			apiVersion: "2026-03-25.dahlia",
		});
	});

	it("builds success and cancel URLs without duplicating slashes", async () => {
		createSessionMock.mockResolvedValue({
			id: "cs_test_123",
			url: "https://checkout.stripe.com/pay/cs_test_123",
		});

		await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com/app/",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(createSessionMock).toHaveBeenCalledWith(
			expect.objectContaining({
				success_url:
					"https://example.com/app/posts/demo-post?em_cash_checkout=success&session_id={CHECKOUT_SESSION_ID}",
				cancel_url:
					"https://example.com/app/posts/demo-post?em_cash_checkout=cancelled",
			}),
		);
	});

	it("does not duplicate the base path when content URLs already include it", async () => {
		createSessionMock.mockResolvedValue({
			id: "cs_test_124",
			url: "https://checkout.stripe.com/pay/cs_test_124",
		});

		await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com/app/",
			}),
			request: new Request("https://example.com/app/posts/demo-post"),
			content: createTestContent({
				url: "https://example.com/app/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(createSessionMock).toHaveBeenCalledWith(
			expect.objectContaining({
				success_url:
					"https://example.com/app/posts/demo-post?em_cash_checkout=success&session_id={CHECKOUT_SESSION_ID}",
				cancel_url:
					"https://example.com/app/posts/demo-post?em_cash_checkout=cancelled",
			}),
		);
	});

	it("fails closed when PUBLIC_SITE_URL is invalid", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "not-a-url",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must be a valid http(s) URL before Stripe Checkout can build return URLs.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed when STRIPE_SECRET_KEY has an unknown prefix", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "pk_live_123",
				publicSiteUrl: "https://example.com",
			}),
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({
				url: "https://example.com/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: false,
			error:
				"STRIPE_SECRET_KEY must be a Stripe secret or restricted key (sk_test_, sk_live_, rk_test_ or rk_live_).",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
		expect(stripeConstructorMock).not.toHaveBeenCalled();
	});

	it("fails closed when PUBLIC_SITE_URL includes embedded credentials", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://reader:secret@pay.example.com",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must not include embedded credentials before Stripe Checkout can build return URLs.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed when PUBLIC_SITE_URL includes a query string or fragment", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://pay.example.com/app?preview=1#checkout",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must not include a query string or fragment before Stripe Checkout can build return URLs.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed when PUBLIC_SITE_URL is missing for a non-local request", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: null,
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
			content: createTestContent({
				url: "https://pay.example.com/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must be configured before Stripe Checkout can build production return URLs for a non-local request.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("still allows localhost Stripe Checkout without PUBLIC_SITE_URL during local development", async () => {
		createSessionMock.mockResolvedValue({
			id: "cs_test_local",
			url: "https://checkout.stripe.com/pay/cs_test_local",
		});

		await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: null,
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(createSessionMock).toHaveBeenCalledWith(
			expect.objectContaining({
				success_url:
					"http://localhost:4321/posts/demo-post?em_cash_checkout=success&session_id={CHECKOUT_SESSION_ID}",
				cancel_url:
					"http://localhost:4321/posts/demo-post?em_cash_checkout=cancelled",
			}),
		);
	});

	it("fails closed when a live Stripe key is used without PUBLIC_SITE_URL", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				publicSiteUrl: null,
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must be configured to a live https domain before Stripe Checkout can use a live STRIPE_SECRET_KEY.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed when a live Stripe key still points Checkout at localhost", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				publicSiteUrl: "http://localhost:4321",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must point at a live https domain before Stripe Checkout can use a live STRIPE_SECRET_KEY.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed when PUBLIC_SITE_URL uses http on a non-local host", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "http://pay.example.com",
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
			content: createTestContent({
				url: "https://pay.example.com/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL must use https before Stripe Checkout can build production return URLs.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed when PUBLIC_SITE_URL still points at localhost for a non-local request", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "http://localhost:4321",
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
			content: createTestContent({
				url: "https://pay.example.com/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error:
				"PUBLIC_SITE_URL still points at localhost, so Stripe Checkout cannot build production return URLs for a non-local request.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("fails closed for content-scoped day-pass rules", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
			}),
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({
				url: "https://example.com/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "day-pass",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error: "Stripe checkout requires site-wide or collection-wide day-pass rules in v1.",
		});
		expect(createSessionMock).not.toHaveBeenCalled();
	});

	it("returns a structured error when Stripe rejects session creation", async () => {
		createSessionMock.mockRejectedValue(
			Object.assign(
				new Error(
					"The Checkout Session's total amount must convert to at least 30 pence.",
				),
				{ code: "amount_too_small" },
			),
		);

		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "http://localhost:4321",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
			content: createTestContent({
				url: "http://localhost:4321/posts/demo-post",
			}),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toMatchObject({
			enabled: true,
			error: "The Checkout Session's total amount must convert to at least 30 pence.",
		});
	});

	it("returns a hardening error when a paid session carries an invalid day-pass scope", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			currency: "usd",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "day-pass",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "1.00",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error: "Stripe session metadata has an invalid day-pass scope.",
			model: "day-pass",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});
	});

	it("returns a hardening error when a paid session amount does not match metadata priceUsd", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			currency: "usd",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "0.75",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error:
				"Stripe session amount_total does not match the expected metadata priceUsd.",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});
	});

	it("returns a hardening error when a paid session uses a non-usd currency", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			currency: "eur",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "1.00",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error: "Stripe session currency must be usd.",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});
	});

	it("returns a hardening error when a test key retrieves a live session", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			livemode: true,
			payment_status: "paid",
			currency: "usd",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "1.00",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_live_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error: "Stripe session livemode does not match the configured STRIPE_SECRET_KEY mode.",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});
	});

	it("returns a hardening error when a live key retrieves a test session", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			livemode: false,
			payment_status: "paid",
			currency: "usd",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "1.00",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_live_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error: "Stripe session livemode does not match the configured STRIPE_SECRET_KEY mode.",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/demo-post",
		});
	});

	it("fails closed before session retrieval when STRIPE_SECRET_KEY has an unknown prefix", async () => {
		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "pk_live_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: false,
			paid: false,
			error:
				"STRIPE_SECRET_KEY must be a Stripe secret or restricted key (sk_test_, sk_live_, rk_test_ or rk_live_).",
		});
		expect(retrieveSessionMock).not.toHaveBeenCalled();
		expect(stripeConstructorMock).not.toHaveBeenCalled();
	});

	it("returns a hardening error when a paid session is not complete", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "open",
			payment_status: "paid",
			currency: "usd",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "1.00",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error: "Stripe session must be complete before finalization.",
			paymentRef: "stripe:pi_123",
		});
	});

	it("returns a hardening error when a paid session lacks a payment intent", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			currency: "usd",
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: null,
			amount_total: 100,
			metadata: {
				contentId: "posts/demo-post",
				contentTitle: "Demo Post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "1.00",
			},
		});

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({
			enabled: true,
			paid: true,
			error: "Stripe session payment_intent must be present before finalization.",
			paymentRef: "",
		});
	});
});

describe("site currency", () => {
	const rule = {
		id: "rule-1",
		scopeType: "content" as const,
		scopeKey: "posts/demo-post",
		model: "per-article" as const,
		priceUsd: 4.5,
		previewMode: "truncate" as const,
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-04-06T00:00:00.000Z",
		updatedAt: "2026-04-06T00:00:00.000Z",
	};

	function paidSession(currency: string) {
		return {
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			livemode: false,
			currency,
			customer_details: { email: "reader@example.com" },
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 450,
			metadata: {
				contentId: "posts/demo-post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "4.5",
			},
		};
	}

	beforeEach(() => {
		createSessionMock.mockReset();
		retrieveSessionMock.mockReset();
	});

	it("charges a pound site in pounds", async () => {
		createSessionMock.mockResolvedValue({ id: "cs_test_gbp", url: "https://checkout.stripe.com/pay/cs_test_gbp" });

		await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
				currency: "gbp",
			}),
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({ url: "https://example.com/posts/demo-post" }),
			rule,
		});

		expect(createSessionMock).toHaveBeenCalledWith(
			expect.objectContaining({
				line_items: [
					expect.objectContaining({
						price_data: expect.objectContaining({ currency: "gbp", unit_amount: 450 }),
					}),
				],
			}),
		);
	});

	it("never calls Stripe when the configured currency is unsupported", async () => {
		const result = await createStripeCheckoutSession({
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				publicSiteUrl: "https://example.com",
				currency: "jpy",
			}),
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({ url: "https://example.com/posts/demo-post" }),
			rule,
		});

		expect(createSessionMock).not.toHaveBeenCalled();
		expect(result.enabled).toBe(true);
		expect(result.error).toContain('EM_CASH_CURRENCY "jpy" is not supported');
	});

	it("rejects a dollar session on a pound site", async () => {
		retrieveSessionMock.mockResolvedValue(paidSession("usd"));

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123", currency: "gbp" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({ paid: true, error: "Stripe session currency must be gbp." });
	});

	it("accepts a pound session on a pound site", async () => {
		retrieveSessionMock.mockResolvedValue(paidSession("gbp"));

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123", currency: "gbp" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({ paid: true, amountUsd: 4.5, paymentRef: "stripe:pi_123" });
		expect(result.error).toBeUndefined();
	});

	it("still rejects a pound session on a dollar site", async () => {
		retrieveSessionMock.mockResolvedValue(paidSession("gbp"));

		const result = await finalizeStripeCheckoutSession({
			config: createTestConfig({ stripeSecretKey: "sk_test_123" }),
			sessionId: "cs_test_123",
		});

		expect(result).toMatchObject({ paid: true, error: "Stripe session currency must be usd." });
	});
});

describe("who a one-off purchase belongs to", () => {
	const rule = {
		id: "rule-1",
		scopeType: "content" as const,
		scopeKey: "posts/demo-post",
		model: "per-article" as const,
		priceUsd: 0.5,
		previewMode: "truncate" as const,
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-04-06T00:00:00.000Z",
		updatedAt: "2026-04-06T00:00:00.000Z",
	};
	const config = createTestConfig({
		stripeSecretKey: "sk_test_123",
		publicSiteUrl: "https://example.com",
	});

	beforeEach(() => {
		createSessionMock.mockReset();
		retrieveSessionMock.mockReset();
		createSessionMock.mockResolvedValue({ id: "cs_test_1", url: "https://checkout.stripe.com/c" });
	});

	it("always creates a Stripe customer and binds the session to the reader cookie", async () => {
		await createStripeCheckoutSession({
			config,
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({ url: "https://example.com/posts/demo-post" }),
			rule,
			readerId: "reader-1",
		});

		expect(createSessionMock).toHaveBeenCalledWith(
			expect.objectContaining({
				mode: "payment",
				customer_creation: "always",
				client_reference_id: "reader-1",
			}),
		);
	});

	it("leaves the binding out when the browser has no reader cookie", async () => {
		await createStripeCheckoutSession({
			config,
			request: new Request("https://example.com/posts/demo-post"),
			content: createTestContent({ url: "https://example.com/posts/demo-post" }),
			rule,
		});

		const params = createSessionMock.mock.calls[0]?.[0] as Record<string, unknown>;
		expect(params.customer_creation).toBe("always");
		expect(params).not.toHaveProperty("client_reference_id");
	});

	it("reports when the session was created and which reader started it", async () => {
		retrieveSessionMock.mockResolvedValue({
			mode: "payment",
			status: "complete",
			payment_status: "paid",
			currency: "usd",
			livemode: false,
			created: 1_794_312_000,
			client_reference_id: "reader-1",
			customer: "cus_123",
			payment_intent: "pi_123",
			amount_total: 50,
			metadata: {
				contentId: "posts/demo-post",
				ruleModel: "per-article",
				ruleScopeType: "content",
				ruleScopeKey: "posts/demo-post",
				priceUsd: "0.5",
			},
		});

		const result = await finalizeStripeCheckoutSession({ config, sessionId: "cs_test_1" });

		expect(result).toMatchObject({
			paid: true,
			stripeCustomerId: "cus_123",
			createdAt: new Date(1_794_312_000 * 1000).toISOString(),
			clientReferenceId: "reader-1",
		});
		expect(result.error).toBeUndefined();
	});
});

