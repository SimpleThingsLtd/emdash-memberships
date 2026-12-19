import { describe, expect, it } from "vitest";

import {
	BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION,
	buildBusinessDashboardData,
} from "./business-dashboard.js";

describe("buildBusinessDashboardData", () => {
	it("builds live rollups for the selected window and payment mix", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					metadata: {
						contentTitle: "A Better Demo Title",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					createdAt: "2026-04-05T10:05:00.000Z",
				},
				{
					id: "a3",
					type: "x402_payment_required",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					createdAt: "2026-04-04T09:00:00.000Z",
				},
				{
					id: "a4",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "webhook",
						paymentRef: "stripe:pi_1",
					},
					createdAt: "2026-04-05T10:10:00.000Z",
				},
				{
					id: "a5",
					type: "x402_settled",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						paymentRef: "tx-1",
					},
					createdAt: "2026-04-04T09:05:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "reader@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_1",
					createdAt: "2026-04-05T10:10:00.000Z",
					expiresAt: null,
				},
				{
					id: "e2",
					subjectType: "wallet",
					subjectId: "0xpayer",
					contentId: "posts/api-playbook",
					accessType: "pass_24h",
					source: "x402",
					status: "active",
					amountUsd: 0.02,
					paymentRef: "tx-1",
					createdAt: "2026-04-04T09:05:00.000Z",
					expiresAt: "2026-04-05T09:05:00.000Z",
				},
			],
			readers: [
				{
					id: "r1",
					wallets: [],
					stripeCustomerId: "cus_1",
					email: "reader@example.com",
					grantsCount: 1,
					totalSpentUsd: 0.01,
					createdAt: "2026-04-05T10:10:00.000Z",
					updatedAt: "2026-04-05T10:10:00.000Z",
				},
				{
					id: "r2",
					wallets: ["0xpayer"],
					stripeCustomerId: null,
					email: null,
					grantsCount: 2,
					totalSpentUsd: 0.02,
					createdAt: "2026-04-04T09:05:00.000Z",
					updatedAt: "2026-04-04T09:05:00.000Z",
				},
			],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "content",
					scopeKey: "posts/api-playbook",
					model: "day-pass",
					priceUsd: 0.02,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.summary.grossRevenueUsd).toBe(0.03);
		expect(data.summary.paidUnlocks).toBe(2);
		expect(data.summary.payingReaders).toBe(2);
		expect(data.summary.unlockConversionRate).toBe(200);
		expect(data.summary.dayPassShare).toBe(50);
		expect(data.operations.stripeCheckoutStartRate).toBe(100);
		expect(data.operations.stripeCheckoutSuccessRate).toBe(100);
		expect(data.operations.stripeWebhookShare).toBe(100);
		expect(data.operations.x402ChallengeRate).toBe(100);
		expect(data.operations.x402SettlementSuccessRate).toBe(100);
		expect(data.operations.paywallToPaymentRate).toBe(200);
		expect(data.operations.medianTimeToEntitlementSeconds).toBe(300);
		expect(data.operations.webhookLatencySeconds).toBe(300);
		expect(data.slice).toMatchObject({
			paywallViews: 1,
			stripeCheckoutStarts: 1,
			stripePaidEvents: 1,
			stripeReturnPaidEvents: 0,
			stripeWebhookPaidEvents: 1,
			x402PaymentRequests: 1,
			x402SettledEvents: 1,
			successfulPayments: 2,
			observedSignalCount: 7,
			reconciledUnlocks: 2,
			unreconciledSuccessfulPayments: 0,
			unreconciledEntitlements: 0,
			activePaymentMethodCount: 2,
			activeAccessModelCount: 2,
			activeCollectionCount: 1,
			observedSignalShare: 100,
			successfulPaymentShare: 100,
			revenueShare: 100,
		});
		expect(data.funnel).toEqual([
			{ stage: "Paywall views", value: 1 },
			{ stage: "Stripe starts", value: 1 },
			{ stage: "x402 challenges", value: 1 },
			{ stage: "Successful payments", value: 2 },
			{ stage: "Paid unlocks", value: 2 },
		]);
		expect(data.topContent[0]).toMatchObject({
			title: "Api Playbook",
			model: "day-pass",
			revenueUsd: 0.02,
		});
		expect(data.topContent[1]).toMatchObject({
			title: "A Better Demo Title",
			model: "per-article",
			revenueUsd: 0.01,
		});
		expect(data.coverage.status).toBe("decision-grade");
		expect(data.coverage.hasWebhookVisibility).toBe(true);
		expect(data.coverage.hasRevenueReconciliation).toBe(true);
		expect(data.availablePaymentMethodOptions).toEqual([
			{ value: "stripe", activityCount: 3 },
			{ value: "x402", activityCount: 3 },
		]);
		expect(data.availableAccessModels).toEqual(["per-article", "day-pass"]);
	});

	it("surfaces demand-side conversion before live payments land", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					createdAt: "2026-04-05T10:05:00.000Z",
				},
				{
					id: "a3",
					type: "x402_payment_required",
					contentId: "posts/demo-post",
					method: "x402",
					amountUsd: 0.01,
					createdAt: "2026-04-05T10:06:00.000Z",
				},
			],
			entitlements: [],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.operations.stripeCheckoutStartRate).toBe(0);
		expect(data.operations.x402ChallengeRate).toBe(50);
		expect(data.operations.paywallToPaymentRate).toBe(0);
		expect(data.opportunities[0]).toContain("x402 challenge");
		expect(data.coverage.status).toBe("partial");
	});

	it("dedupes successful payment analytics before payment rollups are computed", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						sessionId: "cs_live_1",
					},
					createdAt: "2026-04-05T10:05:00.000Z",
				},
				{
					id: "a3",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						paymentRef: "stripe:pi_dup",
						sessionId: "cs_live_1",
						finalizationSource: "return",
					},
					createdAt: "2026-04-05T10:10:00.000Z",
				},
				{
					id: "a4",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						paymentRef: "stripe:pi_dup",
						sessionId: "cs_live_1",
						finalizationSource: "return",
					},
					createdAt: "2026-04-05T10:11:00.000Z",
				},
				{
					id: "a5",
					type: "x402_payment_required",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						paymentRef: "tx-dup",
					},
					createdAt: "2026-04-04T09:00:00.000Z",
				},
				{
					id: "a6",
					type: "x402_settled",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						paymentRef: "tx-dup",
					},
					createdAt: "2026-04-04T09:05:00.000Z",
				},
				{
					id: "a7",
					type: "x402_settled",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						paymentRef: "tx-dup",
					},
					createdAt: "2026-04-04T09:06:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "reader@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_dup",
					createdAt: "2026-04-05T10:10:00.000Z",
					expiresAt: null,
				},
				{
					id: "e2",
					subjectType: "wallet",
					subjectId: "0xpayer",
					contentId: "posts/api-playbook",
					accessType: "pass_24h",
					source: "x402",
					status: "active",
					amountUsd: 0.02,
					paymentRef: "tx-dup",
					createdAt: "2026-04-04T09:05:00.000Z",
					expiresAt: "2026-04-05T09:05:00.000Z",
				},
			],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "content",
					scopeKey: "posts/api-playbook",
					model: "day-pass",
					priceUsd: 0.02,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.slice.stripePaidEvents).toBe(1);
		expect(data.slice.stripeReturnPaidEvents).toBe(1);
		expect(data.slice.x402SettledEvents).toBe(1);
		expect(data.slice.successfulPayments).toBe(2);
		expect(data.operations.stripeCheckoutSuccessRate).toBe(100);
		expect(data.operations.paywallToPaymentRate).toBe(200);
	});

	it("counts verified webhook observations even when Stripe was finalized on return first", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						sessionId: "cs_test_123",
						paymentRef: "stripe:pi_123",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "return",
						sessionId: "cs_test_123",
						paymentRef: "stripe:pi_123",
						contentTitle: "Demo Post",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:05:00.000Z",
				},
				{
					id: "a3",
					type: "stripe_webhook_observed",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "webhook",
						sessionId: "cs_test_123",
						paymentRef: "stripe:pi_123",
						contentTitle: "Demo Post",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:07:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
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
					createdAt: "2026-04-05T10:05:00.000Z",
					expiresAt: null,
				},
			],
			readers: [
				{
					id: "r1",
					wallets: [],
					stripeCustomerId: "cus_1",
					email: "reader@example.com",
					grantsCount: 1,
					totalSpentUsd: 0.01,
					createdAt: "2026-04-05T10:05:00.000Z",
					updatedAt: "2026-04-05T10:05:00.000Z",
				},
			],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.slice.stripePaidEvents).toBe(1);
		expect(data.slice.stripeWebhookPaidEvents).toBe(1);
		expect(data.slice.successfulPayments).toBe(1);
		expect(data.coverage.hasWebhookVisibility).toBe(true);
		expect(data.operations.stripeWebhookShare).toBe(100);
		expect(data.operations.webhookLatencySeconds).toBe(420);
	});

	it("dedupes Stripe successful-payment rollups when return and webhook both record the same payment", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					createdAt: "2026-04-05T09:59:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						sessionId: "cs_test_789",
						paymentRef: "stripe:pi_789",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a3",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "return",
						sessionId: "cs_test_789",
						paymentRef: "stripe:pi_789",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:05:00.000Z",
				},
				{
					id: "a4",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "webhook",
						sessionId: "cs_test_789",
						paymentRef: "stripe:pi_789",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:06:00.000Z",
				},
				{
					id: "a5",
					type: "stripe_webhook_observed",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "webhook",
						sessionId: "cs_test_789",
						paymentRef: "stripe:pi_789",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:07:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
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
					paymentRef: "stripe:pi_789",
					createdAt: "2026-04-05T10:05:30.000Z",
					expiresAt: null,
				},
			],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.slice.stripePaidEvents).toBe(1);
		expect(data.slice.stripeReturnPaidEvents).toBe(1);
		expect(data.slice.stripeWebhookPaidEvents).toBe(1);
		expect(data.slice.successfulPayments).toBe(1);
		expect(data.operations.stripeCheckoutSuccessRate).toBe(100);
		expect(data.operations.stripeWebhookShare).toBe(100);
		expect(data.slice.reconciledUnlocks).toBe(1);
		expect(data.slice.unreconciledSuccessfulPayments).toBe(0);
		expect(data.coverage.hasRevenueReconciliation).toBe(true);
		expect(data.financeRollups).toEqual([
			{
				date: "2026-04-06",
				paywallViews: 0,
				stripeCheckoutStarts: 0,
				stripePaidEvents: 0,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0,
				activeUnlocks: 1,
				refundedUnlocks: 0,
				successfulPayments: 0,
			},
			{
				date: "2026-04-05",
				paywallViews: 1,
				stripeCheckoutStarts: 1,
				stripePaidEvents: 1,
				stripeWebhookPaidEvents: 1,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0.01,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0.01,
				activeUnlocks: 1,
				refundedUnlocks: 0,
				successfulPayments: 1,
			},
		]);
	});

	it("builds recent finance rollups from active entitlements, refunds, and paid events", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a0",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.05,
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a0b",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					createdAt: "2026-04-05T10:01:00.000Z",
				},
				{
					id: "a1",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						paymentRef: "pi_1",
					},
					createdAt: "2026-04-05T10:02:00.000Z",
				},
				{
					id: "a2",
					type: "x402_payment_required",
					contentId: "posts/demo-post",
					method: "x402",
					amountUsd: 0.03,
					createdAt: "2026-04-05T12:01:00.000Z",
				},
				{
					id: "a3",
					type: "x402_settled",
					contentId: "posts/demo-post",
					method: "x402",
					amountUsd: 0.03,
					metadata: {
						paymentRef: "tx_1",
					},
					createdAt: "2026-04-05T12:02:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "reader@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "pi_1",
					createdAt: "2026-04-05T10:03:00.000Z",
					expiresAt: null,
				},
				{
					id: "e2",
					subjectType: "wallet",
					subjectId: "0x123",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "x402",
					status: "refunded",
					amountUsd: 0.03,
					paymentRef: "tx_1",
					createdAt: "2026-04-05T12:03:00.000Z",
					expiresAt: null,
				},
			],
			readers: [],
			rules: [
				{
					id: "rule-1",
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: 0.05,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.summary.grossRevenueUsd).toBe(0.08);
		expect(data.summary.netRevenueUsd).toBe(0.05);
		expect(data.financeRollups).toEqual([
			{
				date: "2026-04-06",
				paywallViews: 0,
				stripeCheckoutStarts: 0,
				stripePaidEvents: 0,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0,
				activeUnlocks: 1,
				refundedUnlocks: 0,
				successfulPayments: 0,
			},
			{
				date: "2026-04-05",
				paywallViews: 1,
				stripeCheckoutStarts: 1,
				stripePaidEvents: 1,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 1,
				x402SettledEvents: 1,
				grossRevenueUsd: 0.08,
				refundedRevenueUsd: 0.03,
				netRevenueUsd: 0.05,
				activeUnlocks: 1,
				refundedUnlocks: 1,
				successfulPayments: 2,
			},
		]);
	});

	it("uses unreconciled successful payment events as provisional revenue until entitlement persistence catches up", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.05,
					metadata: {
						contentTitle: "Demo Post",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						sessionId: "cs_test_revenue",
						paymentRef: "stripe:pi_revenue",
						contentTitle: "Demo Post",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:01:00.000Z",
				},
				{
					id: "a3",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						sessionId: "cs_test_revenue",
						paymentRef: "stripe:pi_revenue",
						contentTitle: "Demo Post",
						finalizationSource: "return",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:02:00.000Z",
				},
			],
			entitlements: [],
			readers: [],
			rules: [
				{
					id: "rule-1",
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: 0.05,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.summary.grossRevenueUsd).toBe(0.05);
		expect(data.summary.netRevenueUsd).toBe(0.05);
		expect(data.summary.paidUnlocks).toBe(0);
		expect(data.summary.averageRevenuePerBuyerUsd).toBe(0);
		expect(data.slice.successfulPayments).toBe(1);
		expect(data.slice.unreconciledSuccessfulPayments).toBe(1);
		expect(data.slice.unreconciledSuccessfulPaymentRevenueUsd).toBe(0.05);
		expect(data.coverage.hasRevenueReconciliation).toBe(false);
		expect(data.coverage.notes).toContain(
			"Buyer counts, repeat-buyer rate, audience segments, and average revenue per buyer are lower-bound until those paid events reconcile to reader identities.",
		);
		expect(data.topContent).toEqual([
			expect.objectContaining({
				title: "Demo Post",
				paywallViews: 1,
				paidUnlocks: 0,
				revenueUsd: 0.05,
			}),
		]);
		expect(data.financeRollups).toEqual([
			{
				date: "2026-04-05",
				paywallViews: 1,
				stripeCheckoutStarts: 1,
				stripePaidEvents: 1,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0.05,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0.05,
				activeUnlocks: 0,
				refundedUnlocks: 0,
				successfulPayments: 1,
			},
		]);
	});

	it("builds live window counts for the current rail, model, and collection slice", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.05,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:01:00.000Z",
				},
				{
					id: "a3",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						paymentRef: "stripe:pi_window_recent",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:02:00.000Z",
				},
				{
					id: "a4",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-03-20T10:01:00.000Z",
				},
				{
					id: "a5",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						paymentRef: "stripe:pi_window_30",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-03-20T10:02:00.000Z",
				},
				{
					id: "a6",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-02-15T10:01:00.000Z",
				},
				{
					id: "a7",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						paymentRef: "stripe:pi_window_90",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-02-15T10:02:00.000Z",
				},
				{
					id: "a8",
					type: "x402_payment_required",
					contentId: "posts/demo-post",
					method: "x402",
					amountUsd: 0.05,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:03:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "recent@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "stripe:pi_window_recent",
					createdAt: "2026-04-05T10:03:00.000Z",
					expiresAt: null,
				},
				{
					id: "e2",
					subjectType: "email",
					subjectId: "month@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "stripe:pi_window_30",
					createdAt: "2026-03-20T10:03:00.000Z",
					expiresAt: null,
				},
				{
					id: "e3",
					subjectType: "email",
					subjectId: "quarter@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "stripe:pi_window_90",
					createdAt: "2026-02-15T10:03:00.000Z",
					expiresAt: null,
				},
			],
			readers: [],
			rules: [
				{
					id: "rule-1",
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: 0.05,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-02-01T00:00:00.000Z",
					updatedAt: "2026-02-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			accessModel: "per-article",
			collection: "posts",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.availableWindowOptions).toEqual([
			{ value: 7, activityCount: 4 },
			{ value: 30, activityCount: 7 },
			{ value: 90, activityCount: 10 },
		]);
	});

	it("uses historical entitlement state for daily active unlock rollups", () => {
		const data = buildBusinessDashboardData({
			analytics: [],
			entitlements: [
				{
					id: "current-active",
					subjectType: "email",
					subjectId: "reader-a@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "pi_current_active",
					createdAt: "2026-04-05T10:00:00.000Z",
					expiresAt: null,
				},
			],
			historicalEntitlements: [
				{
					id: "carryover",
					subjectType: "email",
					subjectId: "reader-carry@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "pi_carry",
					createdAt: "2026-04-03T08:00:00.000Z",
					expiresAt: null,
				},
				{
					id: "expiring-pass",
					subjectType: "email",
					subjectId: "reader-expiring@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "expired",
					amountUsd: 0.05,
					paymentRef: "pi_expiring",
					createdAt: "2026-04-04T09:00:00.000Z",
					expiresAt: "2026-04-06T12:00:00.000Z",
				},
				{
					id: "current-active",
					subjectType: "email",
					subjectId: "reader-a@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "pi_current_active",
					createdAt: "2026-04-05T10:00:00.000Z",
					expiresAt: null,
				},
				{
					id: "refunded",
					subjectType: "email",
					subjectId: "reader-refunded@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "refunded",
					amountUsd: 0.05,
					paymentRef: "pi_refunded",
					createdAt: "2026-04-04T11:00:00.000Z",
					expiresAt: null,
				},
			],
			readers: [],
			rules: [
				{
					id: "rule-1",
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: 0.05,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 3,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.financeRollups).toEqual([
			{
				date: "2026-04-06",
				paywallViews: 0,
				stripeCheckoutStarts: 0,
				stripePaidEvents: 0,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0,
				activeUnlocks: 2,
				refundedUnlocks: 0,
				successfulPayments: 0,
			},
			{
				date: "2026-04-05",
				paywallViews: 0,
				stripeCheckoutStarts: 0,
				stripePaidEvents: 0,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0.05,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0.05,
				activeUnlocks: 3,
				refundedUnlocks: 0,
				successfulPayments: 0,
			},
			{
				date: "2026-04-04",
				paywallViews: 0,
				stripeCheckoutStarts: 0,
				stripePaidEvents: 0,
				stripeWebhookPaidEvents: 0,
				x402PaymentRequests: 0,
				x402SettledEvents: 0,
				grossRevenueUsd: 0,
				refundedRevenueUsd: 0,
				netRevenueUsd: 0,
				activeUnlocks: 2,
				refundedUnlocks: 0,
				successfulPayments: 0,
			},
		]);
	});

	it("requires matching payment references before calling revenue reconciliation complete", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "webhook",
						paymentRef: "stripe:pi_paid",
					},
					createdAt: "2026-04-05T10:03:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "reader@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_other",
					createdAt: "2026-04-05T10:04:00.000Z",
					expiresAt: null,
				},
			],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.coverage.hasRevenueReconciliation).toBe(false);
		expect(data.coverage.status).toBe("partial");
		expect(data.slice.successfulPayments).toBe(1);
		expect(data.slice.reconciledUnlocks).toBe(0);
		expect(data.slice.unreconciledSuccessfulPayments).toBe(1);
		expect(data.slice.unreconciledSuccessfulPaymentRevenueUsd).toBe(0.01);
		expect(data.slice.unreconciledEntitlements).toBe(1);
		expect(data.opportunities.join(" ")).toContain(
			"active entitlement landed without matching paid-event telemetry",
		);
	});

	it("keeps average revenue per buyer tied to identified buyers while topline revenue projects unreconciled payments", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 4,
					metadata: {
						paymentRef: "stripe:pi_unmatched",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:05:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "reader@example.com",
					contentId: "posts/demo-post",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 6,
					paymentRef: "stripe:pi_matched",
					createdAt: "2026-04-05T10:00:00.000Z",
					expiresAt: null,
				},
			],
			readers: [
				{
					id: "reader-1",
					wallets: [],
					stripeCustomerId: null,
					email: "reader@example.com",
					grantsCount: 1,
					totalSpentUsd: 6,
					createdAt: "2026-04-05T10:00:00.000Z",
					updatedAt: "2026-04-05T10:00:00.000Z",
				},
			],
			rules: [
				{
					id: "rule-1",
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: 6,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.summary.grossRevenueUsd).toBe(10);
		expect(data.summary.averageRevenuePerBuyerUsd).toBe(6);
		expect(data.slice.unreconciledSuccessfulPayments).toBe(1);
		expect(data.slice.unreconciledSuccessfulPaymentRevenueUsd).toBe(4);
	});

	it("keeps payment mix aligned to the full successful-payment set while reconciliation catches up", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						finalizationSource: "webhook",
						paymentRef: "stripe:pi_pending",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:03:00.000Z",
				},
				{
					id: "a2",
					type: "x402_settled",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						paymentRef: "tx-1",
						ruleModel: "day-pass",
						ruleScopeType: "collection",
						ruleScopeKey: "posts",
					},
					createdAt: "2026-04-05T10:04:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "wallet",
					subjectId: "0xpayer",
					contentId: "*",
					ruleScopeType: "collection",
					ruleScopeKey: "posts",
					ruleModel: "day-pass",
					accessType: "pass_24h",
					source: "x402",
					status: "active",
					amountUsd: 0.02,
					paymentRef: "tx-1",
					createdAt: "2026-04-05T10:04:30.000Z",
					expiresAt: "2026-04-06T10:04:30.000Z",
				},
			],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "collection",
					scopeKey: "posts",
					model: "day-pass",
					priceUsd: 0.02,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.slice.successfulPayments).toBe(2);
		expect(data.slice.unreconciledSuccessfulPayments).toBe(1);
		expect(data.paymentMix).toEqual([
			{ label: "Stripe", value: 50 },
			{ label: "x402", value: 50 },
		]);
	});

	it("adds provisional unreconciled revenue to rail segment rollups when the payment method is known", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "stripe_paid",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.01,
					metadata: {
						paymentRef: "stripe:pi_pending",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:03:00.000Z",
				},
				{
					id: "a2",
					type: "x402_settled",
					contentId: "*",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						paymentRef: "tx-1",
						ruleModel: "day-pass",
						ruleScopeType: "collection",
						ruleScopeKey: "posts",
					},
					createdAt: "2026-04-05T10:04:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "wallet",
					subjectId: "0xpayer",
					contentId: "*",
					ruleScopeType: "collection",
					ruleScopeKey: "posts",
					ruleModel: "day-pass",
					accessType: "pass_24h",
					source: "x402",
					status: "active",
					amountUsd: 0.02,
					paymentRef: "tx-1",
					createdAt: "2026-04-05T10:04:30.000Z",
					expiresAt: "2026-04-06T10:04:30.000Z",
				},
			],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "collection",
					scopeKey: "posts",
					model: "day-pass",
					priceUsd: 0.02,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.segments).toEqual(
			expect.arrayContaining([
				{
					segment: "Stripe readers",
					readers: 0,
					revenueUsd: 0.01,
					shareOfPayingReaders: 0,
				},
				{
					segment: "x402 readers",
					readers: 1,
					revenueUsd: 0.02,
					shareOfPayingReaders: 100,
				},
			]),
		);
	});

	it("falls back to paywall-demand slices when the window has no rail-specific activity yet", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					metadata: {
						ruleModel: "per-article",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a2",
					type: "paywall_viewed",
					contentId: "stories/launch-notes",
					method: null,
					amountUsd: 0.02,
					metadata: {
						ruleModel: "day-pass",
					},
					createdAt: "2026-04-05T11:00:00.000Z",
				},
				{
					id: "a3",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					metadata: {
						ruleModel: "per-article",
					},
					createdAt: "2026-04-05T12:00:00.000Z",
				},
			],
			entitlements: [],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "collection",
					scopeKey: "stories",
					model: "day-pass",
					priceUsd: 0.02,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.recommendedSlices).toEqual([
			{
				filters: {
					windowDays: 7,
					paymentMethod: "all",
					accessModel: "per-article",
					collection: "posts",
				},
				activityCount: 2,
				evidenceSource: "paywall-demand",
			},
			{
				filters: {
					windowDays: 7,
					paymentMethod: "all",
					accessModel: "day-pass",
					collection: "stories",
				},
				activityCount: 1,
				evidenceSource: "paywall-demand",
			},
		]);
	});

	it("fills remaining recommended slices with paywall-demand pivots when paid activity is sparse", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "x402_payment_required",
					contentId: "posts/api-playbook",
					method: "x402",
					amountUsd: 0.02,
					metadata: {
						ruleModel: "day-pass",
						ruleScopeType: "collection",
						ruleScopeKey: "posts",
					},
					createdAt: "2026-04-05T09:00:00.000Z",
				},
				{
					id: "a2",
					type: "paywall_viewed",
					contentId: "stories/launch-notes",
					method: null,
					amountUsd: 0.03,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "stories/launch-notes",
					},
					createdAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "a3",
					type: "paywall_viewed",
					contentId: "stories/launch-notes",
					method: null,
					amountUsd: 0.03,
					metadata: {
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "stories/launch-notes",
					},
					createdAt: "2026-04-05T11:00:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "wallet",
					subjectId: "0xpayer",
					contentId: "*",
					ruleScopeType: "collection",
					ruleScopeKey: "posts",
					ruleModel: "day-pass",
					accessType: "pass_24h",
					source: "x402",
					status: "active",
					amountUsd: 0.02,
					paymentRef: "tx-1",
					createdAt: "2026-04-05T09:02:00.000Z",
					expiresAt: "2026-04-06T09:02:00.000Z",
				},
			],
			readers: [],
			rules: [
				{
					id: "rule-1",
					scopeType: "collection",
					scopeKey: "posts",
					model: "day-pass",
					priceUsd: 0.02,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "content",
					scopeKey: "stories/launch-notes",
					model: "per-article",
					priceUsd: 0.03,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.recommendedSlices).toEqual([
			{
				filters: {
					windowDays: 7,
					paymentMethod: "all",
					accessModel: "per-article",
					collection: "stories",
				},
				activityCount: 2,
				evidenceSource: "paywall-demand",
			},
			{
				filters: {
					windowDays: 7,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				activityCount: 2,
				evidenceSource: "paid",
			},
		]);
	});

	it("keeps site-wide access as its own collection slice instead of collapsing into all collections", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				{
					id: "a1",
					type: "paywall_viewed",
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.05,
					metadata: {
						ruleModel: "day-pass",
						ruleScopeType: "site",
						ruleScopeKey: "default",
					},
					createdAt: "2026-04-05T09:00:00.000Z",
				},
				{
					id: "a2",
					type: "stripe_checkout_started",
					contentId: "posts/demo-post",
					method: "stripe",
					amountUsd: 0.05,
					metadata: {
						ruleModel: "day-pass",
						ruleScopeType: "site",
						ruleScopeKey: "default",
					},
					createdAt: "2026-04-05T09:01:00.000Z",
				},
			],
			entitlements: [
				{
					id: "e1",
					subjectType: "email",
					subjectId: "reader@example.com",
					contentId: "*",
					ruleScopeType: "site",
					ruleScopeKey: "default",
					ruleModel: "day-pass",
					accessType: "pass_24h",
					source: "stripe",
					status: "active",
					amountUsd: 0.05,
					paymentRef: "stripe:pi_1",
					createdAt: "2026-04-05T09:02:00.000Z",
					expiresAt: "2026-04-06T09:02:00.000Z",
				},
			],
			readers: [],
			rules: [
				{
					id: "rule-site",
					scopeType: "site",
					scopeKey: "default",
					model: "day-pass",
					priceUsd: 0.05,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: 24,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.availableCollectionOptions).toContainEqual({
			value: BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION,
			activityCount: 3,
		});
		expect(data.recommendedSlices).toContainEqual({
			filters: {
				windowDays: 7,
				paymentMethod: "stripe",
				accessModel: "day-pass",
				collection: BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION,
			},
			activityCount: 2,
			evidenceSource: "paid",
		});
	});

	it("re-sorts fallback demand slices so the busiest observed slice stays first", () => {
		const data = buildBusinessDashboardData({
			analytics: [
				...Array.from({ length: 5 }, (_, index) => ({
					id: `paywall-${index}`,
					type: "paywall_viewed" as const,
					contentId: "posts/demo-post",
					method: null,
					amountUsd: 0.01,
					metadata: {
						contentTitle: "Demo Post",
						ruleModel: "per-article" as const,
						ruleScopeType: "content" as const,
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: `2026-04-05T10:0${index}:00.000Z`,
				})),
				{
					id: "x402-1",
					type: "x402_payment_required",
					contentId: "posts/demo-post",
					method: "x402",
					amountUsd: 0.01,
					metadata: {
						contentTitle: "Demo Post",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:10:00.000Z",
				},
				{
					id: "x402-2",
					type: "x402_payment_required",
					contentId: "posts/demo-post",
					method: "x402",
					amountUsd: 0.01,
					metadata: {
						contentTitle: "Demo Post",
						ruleModel: "per-article",
						ruleScopeType: "content",
						ruleScopeKey: "posts/demo-post",
					},
					createdAt: "2026-04-05T10:11:00.000Z",
				},
			],
			entitlements: [],
			readers: [],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "all",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.recommendedSlices).toEqual([
			{
				filters: {
					windowDays: 7,
					paymentMethod: "all",
					accessModel: "per-article",
					collection: "posts",
				},
				activityCount: 5,
				evidenceSource: "paywall-demand",
			},
			{
				filters: {
					windowDays: 7,
					paymentMethod: "x402",
					accessModel: "per-article",
					collection: "posts",
				},
				activityCount: 2,
				evidenceSource: "paid",
			},
		]);
	});

	it("builds retention meters from entitlement history instead of reader grant counters", () => {
		const data = buildBusinessDashboardData({
			analytics: [],
			entitlements: [
				{
					id: "e-current-1",
					subjectType: "email",
					subjectId: "reader-1@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_current_1",
					createdAt: "2026-04-05T10:00:00.000Z",
					expiresAt: null,
				},
				{
					id: "e-current-2",
					subjectType: "email",
					subjectId: "reader-2@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_current_2",
					createdAt: "2026-04-05T11:00:00.000Z",
					expiresAt: null,
				},
			],
			historicalEntitlements: [
				{
					id: "e-prior-1",
					subjectType: "email",
					subjectId: "reader-1@example.com",
					contentId: "posts/archive-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/archive-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_prior_1",
					createdAt: "2026-03-20T09:00:00.000Z",
					expiresAt: null,
				},
				{
					id: "e-prior-2",
					subjectType: "email",
					subjectId: "reader-2@example.com",
					contentId: "posts/archive-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/archive-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_prior_2",
					createdAt: "2026-03-21T09:00:00.000Z",
					expiresAt: null,
				},
				{
					id: "e-current-1",
					subjectType: "email",
					subjectId: "reader-1@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_current_1",
					createdAt: "2026-04-05T10:00:00.000Z",
					expiresAt: null,
				},
				{
					id: "e-current-2",
					subjectType: "email",
					subjectId: "reader-2@example.com",
					contentId: "posts/demo-post",
					ruleScopeType: "content",
					ruleScopeKey: "posts/demo-post",
					ruleModel: "per-article",
					accessType: "single",
					source: "stripe",
					status: "active",
					amountUsd: 0.01,
					paymentRef: "stripe:pi_current_2",
					createdAt: "2026-04-05T11:00:00.000Z",
					expiresAt: null,
				},
			],
			readers: [
				{
					id: "r1",
					wallets: [],
					stripeCustomerId: "cus_1",
					email: "reader-1@example.com",
					grantsCount: 7,
					totalSpentUsd: 0.07,
					createdAt: "2026-03-20T09:00:00.000Z",
					updatedAt: "2026-04-05T10:00:00.000Z",
				},
				{
					id: "r2",
					wallets: [],
					stripeCustomerId: "cus_2",
					email: "reader-2@example.com",
					grantsCount: 9,
					totalSpentUsd: 0.09,
					createdAt: "2026-03-21T09:00:00.000Z",
					updatedAt: "2026-04-05T11:00:00.000Z",
				},
			],
			rules: [
				{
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
					createdAt: "2026-04-01T00:00:00.000Z",
					updatedAt: "2026-04-01T00:00:00.000Z",
				},
				{
					id: "rule-2",
					scopeType: "content",
					scopeKey: "posts/archive-post",
					model: "per-article",
					priceUsd: 0.01,
					previewMode: "truncate",
					previewWords: 150,
					ttlHours: null,
					freeCount: null,
					windowDays: null,
					createdAt: "2026-03-01T00:00:00.000Z",
					updatedAt: "2026-03-01T00:00:00.000Z",
				},
			],
			windowDays: 7,
			paymentMethod: "stripe",
			now: new Date("2026-04-06T12:00:00.000Z"),
		});

		expect(data.retentionMeters).toEqual([
			{ label: "Repeat buyers", value: 0, max: 100, customValue: "0%" },
			{ label: "Returning buyers", value: 100, max: 100, customValue: "100%" },
			{ label: "3+ historical buyers", value: 0, max: 100, customValue: "0%" },
		]);
	});
});
