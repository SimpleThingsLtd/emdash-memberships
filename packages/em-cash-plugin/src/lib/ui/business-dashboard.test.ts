import { describe, expect, it } from "vitest";

import { buildBusinessDashboardPage, buildBusinessDashboardWidget } from "./business-dashboard.js";
import { BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION } from "../services/business-dashboard.js";
import type { BusinessDashboardData } from "../services/business-dashboard.js";

function createData(
	overrides: Partial<BusinessDashboardData> & {
		slice?: Partial<BusinessDashboardData["slice"]>;
	} = {},
): BusinessDashboardData {
	const base: BusinessDashboardData = {
		generatedAt: "2026-04-07T00:00:00.000Z",
		windowLabel: "Last 30 days",
		dataSourceLabel: "Live rollups",
		filters: {
			windowDays: 30,
			paymentMethod: "all",
			accessModel: "all",
			collection: "all",
		},
		availableWindowOptions: [
			{ value: 7, activityCount: 4 },
			{ value: 30, activityCount: 7 },
			{ value: 90, activityCount: 9 },
		],
		availablePaymentMethodOptions: [
			{ value: "stripe", activityCount: 4 },
			{ value: "x402", activityCount: 3 },
		],
		availableAccessModels: ["per-article", "day-pass"],
		availableAccessModelOptions: [
			{ value: "per-article", activityCount: 4 },
			{ value: "day-pass", activityCount: 2 },
		],
		availableCollections: ["posts"],
		availableCollectionOptions: [{ value: "posts", activityCount: 6 }],
		recommendedSlices: [
			{
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				activityCount: 5,
			},
			{
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				activityCount: 3,
			},
		],
		coverage: {
			status: "decision-grade",
			hasPaywallViews: true,
			hasStripeCheckoutStarts: true,
			hasX402PaymentRequests: true,
			hasWebhookVisibility: true,
			hasRevenueReconciliation: true,
			notes: ["Computed from live records."],
		},
		slice: {
			paywallViews: 10,
			stripeCheckoutStarts: 4,
			stripePaidEvents: 2,
			stripeReturnPaidEvents: 1,
			stripeWebhookPaidEvents: 1,
			x402PaymentRequests: 3,
			x402SettledEvents: 2,
			successfulPayments: 4,
			observedSignalCount: 14,
			reconciledUnlocks: 4,
			unreconciledSuccessfulPayments: 0,
			unreconciledSuccessfulPaymentRevenueUsd: 0,
			unreconciledEntitlements: 0,
			monetisingContentCount: 1,
			activePaymentMethodCount: 2,
			activeAccessModelCount: 2,
			activeCollectionCount: 1,
			observedSignalShare: 100,
			successfulPaymentShare: 100,
			revenueShare: 100,
		},
		summary: {
			grossRevenueUsd: 12,
			netRevenueUsd: 12,
			paidUnlocks: 4,
			payingReaders: 3,
			unlockConversionRate: 40,
			repeatBuyerRate: 33.3,
			averageRevenuePerBuyerUsd: 4,
			dayPassShare: 50,
		},
		comparison: {
			previousWindowLabel: "Previous 30 days",
			previousSummary: {
				grossRevenueUsd: 10,
				netRevenueUsd: 10,
				paidUnlocks: 3,
				payingReaders: 2,
				unlockConversionRate: 30,
				repeatBuyerRate: 0,
				averageRevenuePerBuyerUsd: 5,
				dayPassShare: 33.3,
			},
			delta: {
				grossRevenueUsd: 2,
				paidUnlocks: 1,
				payingReaders: 1,
				unlockConversionRate: 10,
			},
		},
		revenueSeries: [[1, 12]],
		unlockSeries: [[1, 4]],
		funnel: [{ stage: "Paywall views", value: 10 }],
		paymentMix: [{ label: "Stripe", value: 50 }],
		retentionMeters: [{ label: "Repeat buyers", value: 33.3, max: 100, customValue: "33.3%" }],
		topContent: [
			{
				title: "Demo Post",
				model: "per-article",
				paywallViews: 10,
				paidUnlocks: 4,
				conversionRate: 40,
				revenueUsd: 12,
			},
		],
		segments: [{ segment: "Stripe readers", readers: 3, revenueUsd: 12, shareOfPayingReaders: 33.3 }],
		financeRollups: [
			{
				date: "2026-04-07",
				paywallViews: 10,
				stripeCheckoutStarts: 4,
				stripePaidEvents: 2,
				stripeWebhookPaidEvents: 1,
				x402PaymentRequests: 3,
				x402SettledEvents: 2,
				grossRevenueUsd: 12,
				refundedRevenueUsd: 0,
				netRevenueUsd: 12,
				activeUnlocks: 4,
				refundedUnlocks: 0,
				successfulPayments: 4,
			},
		],
		operations: {
			stripeCheckoutStartRate: 40,
			stripeCheckoutSuccessRate: 50,
			stripeWebhookShare: 50,
			x402ChallengeRate: 30,
			x402SettlementSuccessRate: 66.7,
			paywallToPaymentRate: 40,
			refundRate: 0,
			medianTimeToEntitlementSeconds: 12,
			webhookLatencySeconds: 8,
		},
		opportunities: ["Tighten return flow."],
	};

	return {
		...base,
		...overrides,
		slice: {
			...base.slice,
			...overrides.slice,
		},
	};
}

describe("buildBusinessDashboardPage", () => {
	it("shows payment method filter counts from live signal", () => {
		const response = buildBusinessDashboardPage({
			data: createData(),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const paymentMethodField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "paymentMethod",
					)
				: undefined;

		expect(paymentMethodField && "options" in paymentMethodField ? paymentMethodField.options : []).toEqual([
			{ label: "All (7 live signals)", value: "all" },
			{ label: "Stripe (4 live signals)", value: "stripe" },
			{ label: "x402 (3 live signals)", value: "x402" },
		]);
	});

	it("shows window filter counts from live signal", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "all",
					accessModel: "all",
					collection: "all",
				},
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const windowField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "windowDays",
					)
				: undefined;

		expect(windowField && "options" in windowField ? windowField.options : []).toEqual([
			{ label: "7 days (4 live signals)", value: "7" },
			{ label: "30 days (7 live signals)", value: "30" },
			{ label: "90 days (9 live signals)", value: "90" },
		]);
	});

	it("surfaces the live slice footprint for rails, models, and collections", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				availableCollectionOptions: [
					{ value: "posts", activityCount: 6 },
					{ value: "briefings", activityCount: 2 },
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Live rail footprint",
							value: "Stripe (4 live signals) · x402 (3 live signals)",
						},
						{
							label: "Live model footprint",
							value: "Per article (4 live signals) · Day pass (2 live signals)",
						},
						{
							label: "Live collection footprint",
							value: "Posts (6 live signals) · Briefings (2 live signals)",
						},
					]),
				}),
			]),
		);
	});

	it("shows reader deltas alongside the prior-window benchmark", () => {
		const response = buildBusinessDashboardPage({
			data: createData(),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Benchmark window", value: "Previous 30 days" },
						{ label: "Revenue vs previous", value: "+$2.00 from $10.00" },
						{ label: "Unlocks vs previous", value: "+1 from 3" },
						{ label: "Readers vs previous", value: "+1 from 2" },
						{ label: "Conversion vs previous", value: "+10.0 pts from 30.0%" },
					]),
				}),
			]),
		);
	});

	it("renders active slice chips that make each narrowed filter obvious", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 90,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "default",
					title: "Focused slice: Stripe only · Day pass · Posts",
					description:
						"4 active filters. Payment: Stripe · Model: Day pass · Collection: Posts · Window: Last 90 days. 14 live records · 4 successful payments · 100.0% of observed records.",
				}),
				expect.objectContaining({
					type: "context",
					text: "Focused slice summary",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Matched live signals", value: "14 live signals" },
						{ label: "Focused window", value: "90 days (9 live signals)" },
						{ label: "Focused payment rail", value: "Stripe (4 live signals)" },
						{ label: "Focused access model", value: "Day pass (2 live signals)" },
						{ label: "Focused collection", value: "Posts (6 live signals)" },
					]),
				}),
			]),
		);
		const activeChipContext = response.blocks.find(
			(block) =>
				block.type === "context" &&
				"text" in block &&
				block.text === "Active filter chips (click to clear)",
		);
		expect(activeChipContext).toBeDefined();
		const activeChipActionsIndex = response.blocks.findIndex(
			(block) =>
				block.type === "context" &&
				"text" in block &&
				block.text === "Active filter chips (click to clear)",
		);
		const activeChipActions = response.blocks[activeChipActionsIndex + 1];
		expect(activeChipActions).toMatchObject({
			type: "actions",
			elements: expect.arrayContaining([
				expect.objectContaining({
					label: "Reset to baseline (4 changes)",
					action_id: "business_filter_preset",
					style: "primary",
					value: JSON.stringify({
						windowDays: 30,
						paymentMethod: "all",
						accessModel: "all",
						collection: "all",
					}),
				}),
				expect.objectContaining({
					label: "Reset slice filters, keep window (3 changes)",
					action_id: "business_filter_preset",
					value: JSON.stringify({
						windowDays: 90,
						paymentMethod: "all",
						accessModel: "all",
						collection: "all",
					}),
				}),
				expect.objectContaining({
					label: "Active payment: Stripe (4 live signals)",
					action_id: "business_filter_preset",
					value: JSON.stringify({
						windowDays: 90,
						paymentMethod: "all",
						accessModel: "day-pass",
						collection: "posts",
					}),
				}),
				expect.objectContaining({
					label: "Active model: Day pass (2 live signals)",
					action_id: "business_filter_preset",
					value: JSON.stringify({
						windowDays: 90,
						paymentMethod: "stripe",
						accessModel: "all",
						collection: "posts",
					}),
				}),
				expect.objectContaining({
					label: "Active collection: Posts (6 live signals)",
					action_id: "business_filter_preset",
					value: JSON.stringify({
						windowDays: 90,
						paymentMethod: "stripe",
						accessModel: "day-pass",
						collection: "all",
					}),
				}),
				expect.objectContaining({
					label: "Active window: Last 90 days (9 live signals)",
					action_id: "business_filter_preset",
					value: JSON.stringify({
						windowDays: 30,
						paymentMethod: "stripe",
						accessModel: "day-pass",
						collection: "posts",
					}),
				}),
			]),
		});
	});

	it("makes empty focused slices obvious in the filter banner", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				windowLabel: "Last 7 days",
				filters: {
					windowDays: 7,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledSuccessfulPaymentRevenueUsd: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 0,
					activeAccessModelCount: 0,
					activeCollectionCount: 0,
					observedSignalShare: null,
					successfulPaymentShare: null,
					revenueShare: null,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Focused slice: x402 only · Day pass · Posts",
					description:
						"4 active filters. Payment: x402 · Model: Day pass · Collection: Posts · Window: Last 7 days. 0 live records · 0 successful payments in last 7 days. Reset to baseline or jump to a live slice shortcut.",
				}),
			]),
		);
	});

	it("recommends the nearest live slice when the current page slice is empty", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				windowLabel: "Last 7 days",
				filters: {
					windowDays: 7,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 7,
							paymentMethod: "stripe",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 4,
					},
				],
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledSuccessfulPaymentRevenueUsd: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 0,
					activeAccessModelCount: 0,
					activeCollectionCount: 0,
					observedSignalShare: null,
					successfulPaymentShare: null,
					revenueShare: null,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Recommended next move: recover to the nearest live slice",
					description:
						"This slice is empty. Closest live slice: Stripe · Day pass · Posts (4 live signals). Payment -> Stripe. Apply that recovery first before widening every filter at once.",
				}),
			]),
		);
	});

	it("hides zero-signal payment rails unless that slice is currently selected", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 4 },
					{ value: "x402", activityCount: 0 },
				],
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const paymentMethodField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "paymentMethod",
					)
				: undefined;

		expect(paymentMethodField && "options" in paymentMethodField ? paymentMethodField.options : []).toEqual([
			{ label: "All (4 live signals)", value: "all" },
			{ label: "Stripe (4 live signals)", value: "stripe" },
		]);
	});

	it("keeps a selected zero-signal payment rail available in the filter form", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "all",
					collection: "all",
				},
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 4 },
					{ value: "x402", activityCount: 0 },
				],
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const paymentMethodField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "paymentMethod",
					)
				: undefined;

		expect(paymentMethodField && "options" in paymentMethodField ? paymentMethodField.options : []).toEqual([
			{ label: "All (4 live signals)", value: "all" },
			{ label: "Stripe (4 live signals)", value: "stripe" },
			{ label: "x402 (0 live signals)", value: "x402" },
		]);
	});

	it("shows only available access model filters", () => {
		const response = buildBusinessDashboardPage({
			data: createData(),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const accessModelField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "accessModel",
					)
				: undefined;

		expect(accessModelField && "options" in accessModelField ? accessModelField.options : []).toEqual([
			{ label: "All (6 live signals)", value: "all" },
			{ label: "Per article (4 live signals)", value: "per-article" },
			{ label: "Day pass (2 live signals)", value: "day-pass" },
		]);
	});

	it("sorts collection filters by live activity so the strongest slices show first", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				availableCollectionOptions: [
					{ value: "stories", activityCount: 2 },
					{ value: "posts", activityCount: 6 },
					{ value: "briefings", activityCount: 4 },
				],
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const collectionField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "collection",
					)
				: undefined;

		expect(collectionField && "options" in collectionField ? collectionField.options : []).toEqual([
			{ label: "All collections (12 live signals)", value: "all" },
			{ label: "Posts (6 live signals)", value: "posts" },
			{ label: "Briefings (4 live signals)", value: "briefings" },
			{ label: "Stories (2 live signals)", value: "stories" },
		]);
	});

	it("uses the busiest access model and collection in the live slice highlights", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 2 },
					{ value: "day-pass", activityCount: 5 },
				],
				availableCollectionOptions: [
					{ value: "stories", activityCount: 7 },
					{ value: "posts", activityCount: 3 },
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Busiest model",
							value: "Day pass (5 live signals)",
						}),
						expect.objectContaining({
							label: "Busiest collection",
							value: "Stories (7 live signals)",
						}),
					]),
				}),
			]),
		);
	});

	it("shows demand-side conversion rollups sourced from live analytics", () => {
		const response = buildBusinessDashboardPage({
			data: createData(),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Paywall -> Stripe start", value: "40.0%" },
						{ label: "Paywall -> x402 challenge", value: "30.0%" },
						{ label: "Paywall -> payment", value: "40.0%" },
					]),
				}),
			]),
		);
	});

	it("recommends comparing against the busiest live slice when the current slice is active but secondary", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "all",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 8,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 4,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "default",
					title: "Recommended next move: compare with the busiest live slice",
					description:
						"Current filters have live activity, but the busiest slice is All payment methods · Per article · Posts (8 live signals). Payment -> All payment methods · Model -> Per article. Compare the two before broadening decisions.",
				}),
			]),
		);
	});

	it("flags slices that only have paywall demand and no rail-confirmed activity yet", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				slice: {
					paywallViews: 10,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 10,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: 0,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Signal quality", value: "Top-of-funnel only" },
					]),
				}),
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Signal quality: Top-of-funnel only",
					description:
						"Paywall demand is live, but Stripe has not produced a checkout start or paid event in this slice yet.",
				}),
			]),
		);
	});

	it("warns when buyer metrics are still pending payment reconciliation", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				slice: {
					paywallViews: 1,
					stripeCheckoutStarts: 1,
					stripePaidEvents: 1,
					stripeReturnPaidEvents: 1,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 1,
					observedSignalCount: 2,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 1,
					unreconciledSuccessfulPaymentRevenueUsd: 12,
					unreconciledEntitlements: 0,
					monetisingContentCount: 1,
					activePaymentMethodCount: 1,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
					observedSignalShare: 100,
					successfulPaymentShare: 100,
					revenueShare: 100,
				},
				summary: {
					grossRevenueUsd: 12,
					netRevenueUsd: 12,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: 0,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Buyer metrics are still a lower bound",
					description:
						"1 successful payment is not reconciled to reader identities yet. Paying readers, repeat-buyer rate, audience segments, and average revenue per buyer only reflect identified buyers in this slice.",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Average revenue per buyer",
							value: "Pending reconciliation",
						},
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Projected unreconciled revenue",
							value: "$12.00",
						},
					]),
				}),
			]),
		);
	});

	it("keeps buyer metrics pending when some payments are still unreconciled", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				slice: {
					unreconciledSuccessfulPayments: 1,
					unreconciledSuccessfulPaymentRevenueUsd: 3,
				},
				summary: {
					grossRevenueUsd: 15,
					netRevenueUsd: 15,
					paidUnlocks: 4,
					payingReaders: 3,
					unlockConversionRate: 40,
					repeatBuyerRate: 33.3,
					averageRevenuePerBuyerUsd: 4,
					dayPassShare: 50,
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Average revenue per buyer",
							value: "Pending reconciliation",
						},
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Projected unreconciled revenue",
							value: "$3.00",
						},
					]),
				}),
			]),
		);
	});

	it("shows quick adjustment actions when non-default filters are active", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
			}),
		});

		expect(response.blocks).toContainEqual(
			expect.objectContaining({
				type: "context",
				text: "Quick adjustments",
			}),
		);

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(actionLabels).toContainEqual(expect.stringContaining("Switch window to 30 days"));
		expect(actionLabels).toContainEqual(expect.stringContaining("Switch window to 90 days"));
		expect(actionLabels).toContainEqual(expect.stringContaining("Try rail to x402"));
		expect(actionLabels).toContainEqual(expect.stringContaining("Try model to Day pass"));
		expect(actionLabels).not.toContain("Show all payments (7 live signals)");
		expect(actionLabels).not.toContain("Show all models (6 live signals)");
		expect(actionLabels).not.toContain("Show all collections (6 live signals)");
		expect(actionLabels).not.toContain("Reset filters");
	});

	it("prioritises live window pivots over empty ones in quick adjustments", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				availableWindowOptions: [
					{ value: 7, activityCount: 4 },
					{ value: 30, activityCount: 0 },
					{ value: 90, activityCount: 12 },
				],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(actionLabels).toContain("Switch window to 90 days (12 live signals)");
		expect(actionLabels).not.toContain("Switch window to 30 days (0 live signals)");
	});

	it("surfaces the busiest live slice and one-click focus actions", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 7 },
					{ value: "x402", activityCount: 3 },
				],
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 8 },
					{ value: "day-pass", activityCount: 2 },
				],
				availableCollectionOptions: [
					{ value: "posts", activityCount: 6 },
					{ value: "stories", activityCount: 4 },
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Busiest observed slice",
							value: "Stripe · Per article · Posts (9 live signals)",
						},
						{ label: "Busiest rail", value: "Stripe (7 live signals)" },
						{ label: "Busiest model", value: "Per article (8 live signals)" },
						{ label: "Busiest collection", value: "Posts (6 live signals)" },
					]),
				}),
				expect.objectContaining({
					type: "context",
					text: "Recommended live slices",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Top live slice",
							value: "Stripe · Per article · Posts (9 live signals)",
						},
					]),
				}),
				expect.objectContaining({
					type: "context",
					text: "Live slice shortcuts",
				}),
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							label: "Compare busiest: Stripe · Per article · Posts (3 changes)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch rail to Stripe (7 live signals)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch model to Per article (8 live signals)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch collection to Posts (6 live signals)",
							action_id: "business_filter_preset",
						}),
					]),
				}),
			]),
		);
	});

	it("promotes the busiest live slice and top pivots into quick adjustments", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 7 },
					{ value: "x402", activityCount: 3 },
				],
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 8 },
					{ value: "day-pass", activityCount: 2 },
				],
				availableCollectionOptions: [
					{ value: "posts", activityCount: 6 },
					{ value: "stories", activityCount: 4 },
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: "Quick adjustments",
				}),
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							label: "Compare busiest: Stripe · Per article · Posts (3 changes)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch rail to Stripe (7 live signals)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch model to Per article (8 live signals)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch collection to Posts (6 live signals)",
							action_id: "business_filter_preset",
						}),
					]),
				}),
			]),
		);
	});

	it("says when the current page slice is already the busiest observed one", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Current slice standing",
							value: "Current slice is the busiest observed one (9 live signals).",
						},
					]),
				}),
			]),
		);
	});

	it("renders recommended live slice presets as direct actions", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 4,
						evidenceSource: "paywall-demand",
					},
				],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(actionLabels).toContain("Compare busiest: Stripe · Per article · Posts (3 changes)");
		expect(actionLabels).toContain("Focus x402 · Day pass · Posts (4 live signals, demand only)");
	});

	it("renders combined all-payments slice presets when both rails contribute to the same cohort", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "all",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 5,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							label: "Compare busiest: All payment methods · Per article · Posts (2 changes)",
							action_id: "business_filter_preset",
						}),
					]),
				}),
			]),
		);
	});

	it("shows paywall-demand slice presets when live activity has not reached a payment rail yet", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "all",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 5,
						evidenceSource: "paywall-demand",
					},
				],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(actionLabels).toContain(
			"Compare busiest: All payment methods · Per article · Posts (2 changes)",
		);
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Busiest observed slice",
							value: "All payment methods · Per article · Posts (5 live signals, demand only)",
						},
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Top live slice",
							value: "All payment methods · Per article · Posts (5 live signals, demand only)",
						},
					]),
				}),
			]),
		);
	});

	it("prioritises the closest live slice before the busiest slice when recovering an empty view", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "per-article",
							collection: "stories",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 6,
					},
				],
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 2,
					activeAccessModelCount: 1,
					activeCollectionCount: 2,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		const fieldValues = response.blocks
			.filter((block) => block.type === "fields")
			.flatMap((block) => ("fields" in block ? block.fields : []));
		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(fieldValues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					label: "Closest live slice",
					value: "Stripe · Per article · Posts (6 live signals) · Model -> Per article",
				}),
			]),
		);
		expect(actionLabels).toContain("Recover nearest: Stripe · Per article · Posts (1 change)");
		expect(actionLabels).toContain("Recover busiest: x402 · Per article · Stories (3 changes)");
	});

	it("explains how the top recommended slice changes the current focus", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "stories",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Focus shift",
							value: "Payment -> Stripe · Model -> Per article · Collection -> Posts",
						},
					]),
				}),
			]),
		);
	});

	it("matches the coverage banner to the partial coverage state", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "all",
					collection: "all",
				},
				coverage: {
					status: "partial",
					hasPaywallViews: true,
					hasStripeCheckoutStarts: true,
					hasX402PaymentRequests: true,
					hasWebhookVisibility: false,
					hasRevenueReconciliation: true,
					notes: ["Webhook timing is still missing."],
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Partial live rollups for stripe only",
					description: "Webhook timing is still missing.",
				}),
			]),
		);
	});

	it("shows a compact slice snapshot for the active filter scope", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Focused slice",
							value: "Stripe only · Per article · Posts",
						},
						{ label: "Active filter state", value: "4 active filters" },
						{
							label: "Active filters",
							value: "Payment: Stripe · Model: Per article · Collection: Posts · Window: Last 7 days",
						},
						{ label: "Matched live signals", value: "14 live signals" },
						{ label: "Signal share", value: "100.0%" },
						{ label: "Payment share", value: "100.0%" },
						{ label: "Revenue share", value: "100.0%" },
						{ label: "Observed records", value: "14" },
						{ label: "Successful payments", value: "4" },
						{ label: "Reconciled unlocks", value: "4" },
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Observed payment rails", value: "2" },
						{ label: "Observed access models", value: "2" },
						{ label: "Observed collections", value: "1" },
						{ label: "Revenue-bearing rows", value: "1" },
						{ label: "Unreconciled payments", value: "0" },
						{ label: "Unreconciled entitlements", value: "0" },
					]),
				}),
			]),
		);
	});

	it("warns when a focused page slice only captures a narrow share of the live window", () => {
		const expectedClosestSlicePreset = JSON.stringify({
			windowDays: 30,
			paymentMethod: "stripe",
			accessModel: "day-pass",
			collection: "posts",
		});
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				slice: {
					observedSignalShare: 28.6,
					successfulPaymentShare: 25,
					revenueShare: 20,
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "per-article",
							collection: "stories",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 6,
					},
				],
			}),
		});

		const narrowBanner = response.blocks.find(
			(block) =>
				block.type === "banner" &&
				"title" in block &&
				block.title === "Focused slice is narrower than the live window",
		);
		const actionElements = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) => ("elements" in block ? block.elements : []));

		expect(narrowBanner).toMatchObject({
			type: "banner",
			variant: "default",
			title: "Focused slice is narrower than the live window",
			description:
				"This focus captures 28.6% of observed records, 25.0% of successful payments, and 20.0% of gross revenue in last 30 days. Use the live slice shortcuts below before making broader rollout calls.",
		});
		expect(actionElements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					label: "Compare closest: Stripe · Day pass · Posts (1 change)",
					action_id: "business_filter_preset",
					value: expectedClosestSlicePreset,
				}),
			]),
		);
	});

	it("makes the default page view explicit when no filters are narrowed", () => {
		const response = buildBusinessDashboardPage({
			data: createData(),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Active filter state", value: "Default view" },
						{
							label: "Active filters",
							value: "No filters narrowed beyond the baseline 30-day all-traffic view.",
						},
						{ label: "Matched live signals", value: "14 live signals" },
					]),
				}),
			]),
		);
	});

	it("surfaces reconciliation gaps directly in the page diagnostics", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				coverage: {
					status: "partial",
					hasPaywallViews: true,
					hasStripeCheckoutStarts: true,
					hasX402PaymentRequests: false,
					hasWebhookVisibility: true,
					hasRevenueReconciliation: false,
					notes: ["Reconciliation is incomplete."],
				},
				slice: {
					paywallViews: 10,
					stripeCheckoutStarts: 4,
					stripePaidEvents: 2,
					stripeReturnPaidEvents: 1,
					stripeWebhookPaidEvents: 1,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 2,
					observedSignalCount: 12,
					reconciledUnlocks: 1,
					unreconciledSuccessfulPayments: 1,
					unreconciledEntitlements: 2,
					monetisingContentCount: 1,
					activePaymentMethodCount: 1,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Reconciliation gap",
							value: "1 payment event and 2 entitlements still need matching telemetry in this slice.",
						},
					]),
				}),
			]),
		);
	});

	it("keeps zero-activity collection filters selectable for quiet configured slices", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "all",
					accessModel: "all",
					collection: "posts",
				},
				availableCollectionOptions: [
					{ value: "posts", activityCount: 0 },
					{ value: "stories", activityCount: 5 },
					{ value: "briefings", activityCount: 2 },
				],
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const collectionField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "collection",
					)
				: undefined;

		expect(collectionField && "options" in collectionField ? collectionField.options : []).toEqual([
			{ label: "All collections (7 live signals)", value: "all" },
			{ label: "Stories (5 live signals)", value: "stories" },
			{ label: "Briefings (2 live signals)", value: "briefings" },
			{ label: "Posts (0 live signals)", value: "posts" },
		]);
	});

	it("keeps zero-activity access models selectable for quiet configured slices", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "all",
					accessModel: "all",
					collection: "all",
				},
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 4 },
					{ value: "day-pass", activityCount: 0 },
					{ value: "metered-free", activityCount: 0 },
				],
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const accessModelField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "accessModel",
					)
				: undefined;

		expect(accessModelField && "options" in accessModelField ? accessModelField.options : []).toEqual([
			{ label: "All (4 live signals)", value: "all" },
			{ label: "Per article (4 live signals)", value: "per-article" },
			{ label: "Day pass (0 live signals)", value: "day-pass" },
			{ label: "Metered free (0 live signals)", value: "metered-free" },
		]);
	});

	it("labels site-wide activity as its own collection filter and live slice", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION,
				},
				availableCollectionOptions: [
					{ value: BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION, activityCount: 4 },
					{ value: "posts", activityCount: 2 },
				],
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "day-pass",
							collection: BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION,
						},
						activityCount: 4,
					},
				],
			}),
		});

		const form = response.blocks.find((block) => block.type === "form");
		const collectionField =
			form && "fields" in form
				? form.fields.find(
						(field) => "action_id" in field && field.action_id === "collection",
					)
				: undefined;

		expect(collectionField && "options" in collectionField ? collectionField.options : []).toEqual([
			{ label: "All collections (6 live signals)", value: "all" },
			{ label: "Site-wide (4 live signals)", value: BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION },
			{ label: "Posts (2 live signals)", value: "posts" },
		]);
		const fieldValues = response.blocks
			.filter((block) => block.type === "fields")
			.flatMap((block) => ("fields" in block ? block.fields : []));

		expect(fieldValues).toEqual(
			expect.arrayContaining([
				{ label: "Collection", value: "Site-wide" },
				{ label: "Focused slice", value: "Stripe only · Day pass · Site-wide" },
				{
					label: "Current slice standing",
					value: "Current slice is the busiest observed one (4 live signals).",
				},
			]),
		);
	});

	it("surfaces an explicit empty-slice warning when filters match no live activity", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 2,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
					observedSignalShare: 0,
					successfulPaymentShare: 0,
					revenueShare: 0,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: expect.stringContaining("No live activity matched stripe only, day pass, and posts"),
				}),
				expect.objectContaining({
					type: "banner",
					title: "No live activity for this slice",
				}),
			]),
		);
	});

	it("shows coverage checklist fields so operators can see what is instrumented", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				coverage: {
					status: "partial",
					hasPaywallViews: true,
					hasStripeCheckoutStarts: false,
					hasX402PaymentRequests: true,
					hasWebhookVisibility: false,
					hasRevenueReconciliation: false,
					notes: ["Partial slice."],
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Paywall views", value: "Observed" },
						{ label: "Stripe starts", value: "Not yet observed" },
						{ label: "x402 challenges", value: "Observed" },
						{ label: "Webhook completions", value: "Not yet observed" },
						{ label: "Revenue reconciliation", value: "Needs review" },
					]),
				}),
			]),
		);
	});

	it("labels the content table as protected-content activity so paywall-only demand fits the UX", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				topContent: [
					{
						title: "Building for the Long Term",
						model: "per-article",
						paywallViews: 5,
						paidUnlocks: 0,
						conversionRate: 0,
						revenueUsd: 0,
					},
				],
				slice: {
					paywallViews: 5,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 5,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 0,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "header",
					text: "Top protected content",
				}),
				expect.objectContaining({
					type: "table",
					rows: expect.arrayContaining([
						expect.objectContaining({
							title: "Building for the Long Term",
							paywallViews: 5,
							paidUnlocks: 0,
							revenueUsd: "$0.00",
						}),
					]),
				}),
			]),
		);
	});

	it("renders recent demand and finance rollups from live entitlement and payment records", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				financeRollups: [
					{
						date: "2026-04-07",
						paywallViews: 7,
						stripeCheckoutStarts: 3,
						stripePaidEvents: 2,
						stripeWebhookPaidEvents: 1,
						x402PaymentRequests: 2,
						x402SettledEvents: 2,
						grossRevenueUsd: 12,
						refundedRevenueUsd: 2,
						netRevenueUsd: 10,
						activeUnlocks: 4,
						refundedUnlocks: 1,
						successfulPayments: 5,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "header",
					text: "Recent demand and finance rollups",
					}),
				expect.objectContaining({
					type: "table",
					block_id: "finance-rollups",
					rows: expect.arrayContaining([
						expect.objectContaining({
							date: "2026-04-07",
							paywallViews: 7,
							stripeCheckoutStarts: 3,
							stripePaidEvents: 2,
							stripeWebhookPaidEvents: 1,
							x402PaymentRequests: 2,
							x402SettledEvents: 2,
							grossRevenueUsd: "$12.00",
							refundedRevenueUsd: "$2.00",
							netRevenueUsd: "$10.00",
							activeUnlocks: 4,
							refundedUnlocks: 1,
							successfulPayments: 5,
						}),
					]),
				}),
			]),
		);
	});

	it("labels audience segments with buyer share instead of repeat-buyer rate", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				segments: [
					{
						segment: "Returning buyers",
						readers: 2,
						revenueUsd: 8,
						shareOfPayingReaders: 66.7,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "table",
					block_id: "segment-table",
					columns: expect.arrayContaining([
						expect.objectContaining({
							key: "shareOfPayingReaders",
							label: "Buyer share",
						}),
					]),
					rows: expect.arrayContaining([
						expect.objectContaining({
							segment: "Returning buyers",
							shareOfPayingReaders: "66.7%",
						}),
					]),
				}),
			]),
		);
	});

	it("suggests broader filters when a narrow slice has no live activity", () => {
		const expectedSlicePreset = JSON.stringify({
			windowDays: 30,
			paymentMethod: "x402",
			accessModel: "day-pass",
			collection: "posts",
		});
		const response = buildBusinessDashboardPage({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
				availableAccessModels: ["per-article", "day-pass"],
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 7 },
					{ value: "day-pass", activityCount: 0 },
				],
				availableCollections: ["posts", "stories"],
				availableCollectionOptions: [
					{ value: "posts", activityCount: 0 },
					{ value: "stories", activityCount: 5 },
				],
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 4,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "stories",
						},
						activityCount: 3,
					},
				],
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 2,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
					observedSignalShare: 0,
					successfulPaymentShare: 0,
					revenueShare: 0,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		const diagnosticsBanner = response.blocks.find(
			(block) =>
				block.type === "banner" &&
				"title" in block &&
				block.title === "Filter diagnostics",
		);

		const suggestedRecoveryIndex = response.blocks.findIndex(
			(block) => block.type === "context" && "text" in block && block.text === "Suggested recovery",
		);
		expect(suggestedRecoveryIndex).toBeGreaterThan(-1);

		const suggestedRecoveryActions = response.blocks[suggestedRecoveryIndex + 1];
		const suggestedRecoveryElements =
			suggestedRecoveryActions &&
			suggestedRecoveryActions.type === "actions" &&
			"elements" in suggestedRecoveryActions
				? suggestedRecoveryActions.elements
				: [];
		const suggestedRecoveryLabels = suggestedRecoveryElements
			.map((element) => ("label" in element ? element.label : null))
			.filter((label): label is string => Boolean(label));
		expect(suggestedRecoveryActions).toMatchObject({ type: "actions" });
		expect(suggestedRecoveryElements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					label: "Recover busiest: x402 · Day pass · Posts (1 change)",
					action_id: "business_filter_preset",
					value: expectedSlicePreset,
				}),
			]),
		);
		expect(suggestedRecoveryLabels).toContain("Try window to 90 days (9 live signals)");
		expect(suggestedRecoveryLabels).toContain("Try model to Per article (7 live signals)");
		expect(suggestedRecoveryLabels).toContain("Try collection to Stories (5 live signals)");
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Best payment recovery", value: "x402 (3 live signals)" },
						{ label: "Best model recovery", value: "Per article (7 live signals)" },
						{ label: "Best collection recovery", value: "Stories (5 live signals)" },
						{
							label: "Window guidance",
							value: "Expand to 90 days before assuming the rail is quiet",
						},
					]),
				}),
			]),
		);
		expect(diagnosticsBanner).toEqual(
			expect.objectContaining({
				type: "banner",
				title: "Filter diagnostics",
				description: expect.stringContaining(
					"Observed payment methods for this access-model and collection slice: stripe (4 live signals), x402 (3 live signals).",
				),
			}),
		);
		expect(diagnosticsBanner).toEqual(
			expect.objectContaining({
				description: expect.stringContaining(
					"Observed access models for this payment and collection slice: per article.",
				),
			}),
		);
		expect(diagnosticsBanner).toEqual(
			expect.objectContaining({
				description: expect.stringContaining(
					"Observed collections for this payment and access-model slice: Stories.",
				),
			}),
		);
		expect(diagnosticsBanner).toEqual(
			expect.objectContaining({
				description: expect.stringContaining(
					"Broaden payment method to x402 (3 live signals).",
				),
			}),
		);
		expect(diagnosticsBanner).toEqual(
			expect.objectContaining({
				description: expect.stringContaining(
					"Broaden access model to Per article (7 live signals).",
				),
			}),
		);
		expect(diagnosticsBanner).toEqual(
			expect.objectContaining({
				description: expect.stringContaining(
					"Broaden collection to Stories (5 live signals).",
				),
			}),
		);
	});
});

describe("buildBusinessDashboardWidget", () => {
	it("shows the active slice labels and observed stats for a focused widget view", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				slice: {
					paywallViews: 5,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 3,
					x402SettledEvents: 2,
					successfulPayments: 2,
					observedSignalCount: 7,
					reconciledUnlocks: 2,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 1,
					activePaymentMethodCount: 1,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: "Focused slice summary",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Focused window", value: "30 days (7 live signals)" },
						{ label: "Focused payment rail", value: "x402 (3 live signals)" },
						{ label: "Focused access model", value: "Day pass (2 live signals)" },
						{ label: "Focused collection", value: "Posts (6 live signals)" },
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Channel focus", value: "x402 only" },
						{ label: "Access model", value: "Day pass" },
						{ label: "Collection", value: "Posts" },
						{ label: "Benchmark window", value: "Previous 30 days" },
						{ label: "Revenue vs previous", value: "+$2.00 from $10.00" },
						{ label: "Unlocks vs previous", value: "+1 from 3" },
						{ label: "Readers vs previous", value: "+1 from 2" },
						{ label: "Conversion vs previous", value: "+10.0 pts from 30.0%" },
						{ label: "Active filter state", value: "3 active filters" },
						{
							label: "Active filters",
							value: "Payment: x402 · Model: Day pass · Collection: Posts",
						},
						{ label: "Observed records", value: "7" },
						{ label: "Successful payments", value: "2" },
						{ label: "Unreconciled payments", value: "0" },
						{ label: "Unreconciled entitlements", value: "0" },
						{ label: "Focused slice", value: "x402 only · Day pass · Posts" },
					]),
				}),
				expect.objectContaining({
					type: "stats",
					items: expect.arrayContaining([
						{ label: "Paywall views", value: 5 },
						{ label: "x402 challenges", value: 3 },
						{ label: "x402 settled", value: 2 },
						{ label: "Revenue rows", value: 1 },
					]),
				}),
			]),
		);
	});

	it("warns in the widget when buyer metrics are still pending payment reconciliation", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				slice: {
					paywallViews: 1,
					stripeCheckoutStarts: 1,
					stripePaidEvents: 1,
					stripeReturnPaidEvents: 1,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 1,
					observedSignalCount: 2,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 1,
					unreconciledSuccessfulPaymentRevenueUsd: 12,
					unreconciledEntitlements: 0,
					monetisingContentCount: 1,
					activePaymentMethodCount: 1,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
				},
				summary: {
					grossRevenueUsd: 12,
					netRevenueUsd: 12,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: 0,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Buyer metrics are still a lower bound",
					description:
						"1 successful payment is not reconciled to reader identities yet. Paying readers, repeat-buyer rate, audience segments, and average revenue per buyer only reflect identified buyers in this slice.",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Projected unreconciled revenue",
							value: "$12.00",
						},
					]),
				}),
			]),
		);
	});

	it("adds active slice chips to the widget for quick filter recovery", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 90,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
			}),
		});

		const activeChipContext = response.blocks.find(
			(block) =>
				block.type === "context" &&
				"text" in block &&
				block.text === "Active filter chips (click to clear)",
		);
		expect(activeChipContext).toBeDefined();
		const activeChipActionsIndex = response.blocks.findIndex(
			(block) =>
				block.type === "context" &&
				"text" in block &&
				block.text === "Active filter chips (click to clear)",
		);
		const activeChipActions = response.blocks[activeChipActionsIndex + 1];
		expect(activeChipActions).toMatchObject({
			type: "actions",
			elements: expect.arrayContaining([
				expect.objectContaining({
					label: "Active payment: Stripe (4 live signals)",
					action_id: "business_filter_preset",
				}),
				expect.objectContaining({
					label: "Active model: Day pass (2 live signals)",
					action_id: "business_filter_preset",
				}),
				expect.objectContaining({
					label: "Active collection: Posts (6 live signals)",
					action_id: "business_filter_preset",
				}),
				expect.objectContaining({
					label: "Active window: Last 90 days (9 live signals)",
					action_id: "business_filter_preset",
				}),
				expect.objectContaining({
					label: "Reset to baseline (4 changes)",
					action_id: "business_filter_preset",
					style: "primary",
				}),
				expect.objectContaining({
					label: "Reset slice filters, keep window (3 changes)",
					action_id: "business_filter_preset",
					value: JSON.stringify({
						windowDays: 90,
						paymentMethod: "all",
						accessModel: "all",
						collection: "all",
					}),
				}),
			]),
		});
	});

	it("marks widget slices as top-of-funnel only when paywall demand lacks rail confirmation", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				slice: {
					paywallViews: 8,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 8,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: 0,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Signal quality: Top-of-funnel only",
					description:
						"Paywall demand is live, but Stripe has not produced a checkout start or paid event in this slice yet.",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Signal quality", value: "Top-of-funnel only" },
					]),
				}),
			]),
		);
	});

	it("warns when a focused widget slice only captures a narrow share of the live window", () => {
		const expectedClosestSlicePreset = JSON.stringify({
			windowDays: 30,
			paymentMethod: "stripe",
			accessModel: "day-pass",
			collection: "posts",
		});
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "posts",
				},
				slice: {
					observedSignalShare: 28.6,
					successfulPaymentShare: 25,
					revenueShare: 20,
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "per-article",
							collection: "stories",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 6,
					},
				],
			}),
		});

		const narrowBanner = response.blocks.find(
			(block) =>
				block.type === "banner" &&
				"title" in block &&
				block.title === "Focused widget slice is narrow",
		);
		const actionElements = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) => ("elements" in block ? block.elements : []));

		expect(narrowBanner).toMatchObject({
			type: "banner",
			variant: "default",
			title: "Focused widget slice is narrow",
			description:
				"This widget focus captures 28.6% of observed records, 25.0% of successful payments, and 20.0% of gross revenue in last 30 days.",
		});
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: "Closest live recovery",
				}),
			]),
		);
		expect(actionElements).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					label: "Compare closest: Stripe · Day pass · Posts (1 change)",
					action_id: "business_filter_preset",
					value: expectedClosestSlicePreset,
				}),
			]),
		);
	});

	it("offers live-slice shortcut actions in the widget when a better focused view exists", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "day-pass",
					collection: "briefings",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 7 },
					{ value: "x402", activityCount: 3 },
				],
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 8 },
					{ value: "day-pass", activityCount: 2 },
				],
				availableCollectionOptions: [
					{ value: "stories", activityCount: 6 },
					{ value: "posts", activityCount: 4 },
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Busiest live slice",
							value: "Stripe · Per article · Posts (9 live signals)",
						},
						{
							label: "Closest live slice",
							value: "Stripe · Per article · Posts (9 live signals) · Payment -> Stripe · Model -> Per article · Collection -> Posts",
						},
					]),
				}),
				expect.objectContaining({
					type: "context",
					text: "Live widget shortcuts",
				}),
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							label: "Compare busiest: Stripe · Per article · Posts (3 changes)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch rail to Stripe (7 live signals)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch model to Per article (8 live signals)",
							action_id: "business_filter_preset",
						}),
						expect.objectContaining({
							label: "Switch collection to Stories (6 live signals)",
							action_id: "business_filter_preset",
						}),
					]),
				}),
			]),
		);
	});

	it("dedupes widget shortcut buttons that resolve to the same preset via different labels", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "x402",
					accessModel: "per-article",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 7 },
					{ value: "x402", activityCount: 3 },
				],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(
			actionLabels.filter((label) => label.startsWith("Compare busiest: Stripe · Per article · Posts")),
		).toHaveLength(1);
		expect(actionLabels).not.toContain("Switch rail to Stripe (7 live signals)");
	});

	it("says when the current widget slice is already the busiest observed one", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
				],
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Current slice standing",
							value: "Current slice is the busiest observed one (9 live signals).",
						},
					]),
				}),
			]),
		);
	});

	it("keeps window shortcuts and reset available in the widget for non-default live windows", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 90,
					paymentMethod: "all",
					accessModel: "all",
					collection: "all",
				},
			}),
		});

		expect(response.blocks).toContainEqual(
			expect.objectContaining({
				type: "context",
				text: "Live widget shortcuts",
			}),
		);

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(actionLabels).toContain("Switch window to 7 days (4 live signals)");
		expect(actionLabels).toContain("Switch window to 30 days (7 live signals)");
		expect(actionLabels).not.toContain("Reset widget");
	});

	it("prioritises live window pivots over empty ones in widget shortcuts", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 90,
					paymentMethod: "all",
					accessModel: "all",
					collection: "all",
				},
				availableWindowOptions: [
					{ value: 7, activityCount: 0 },
					{ value: 30, activityCount: 7 },
					{ value: 90, activityCount: 12 },
				],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(actionLabels).toContain("Switch window to 30 days (7 live signals)");
		expect(actionLabels).not.toContain("Switch window to 7 days (0 live signals)");
	});

	it("shows when the widget is still on the default all-traffic view", () => {
		const response = buildBusinessDashboardWidget({
			data: createData(),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Active filter state", value: "Default view" },
						{
							label: "Active filters",
							value: "No filters narrowed beyond the baseline 30-day all-traffic view.",
						},
					]),
				}),
			]),
		);
	});

	it("shows widget recovery actions when the focused slice has no live activity", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 7,
							paymentMethod: "x402",
							accessModel: "per-article",
							collection: "stories",
						},
						activityCount: 9,
					},
				],
				availablePaymentMethodOptions: [
					{ value: "stripe", activityCount: 4 },
					{ value: "x402", activityCount: 6 },
				],
				availableAccessModelOptions: [
					{ value: "per-article", activityCount: 8 },
					{ value: "day-pass", activityCount: 0 },
				],
				availableCollectionOptions: [
					{ value: "stories", activityCount: 5 },
					{ value: "posts", activityCount: 0 },
				],
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 2,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "No live activity for this widget slice",
					description: expect.stringContaining("stripe only, day pass, and posts"),
				}),
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Widget filter diagnostics",
					description:
						"Observed payment methods for this access-model and collection slice: stripe (4 live signals), x402 (6 live signals). Observed access models for this payment and collection slice: per article. Observed collections for this payment and access-model slice: Stories. Broaden payment method to x402 (6 live signals). Broaden access model to Per article (8 live signals). Broaden collection to Stories (5 live signals).",
				}),
				expect.objectContaining({
					type: "banner",
					variant: "alert",
					title: "Recommended next move: recover to the nearest live slice",
					description:
						"This slice is empty. Closest live slice: x402 · Per article · Stories (9 live signals). Payment -> x402 · Model -> Per article · Collection -> Stories. Apply that recovery first before widening every filter at once.",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Best payment recovery",
							value: "x402 (6 live signals)",
						},
						{
							label: "Best model recovery",
							value: "Per article (8 live signals)",
						},
						{
							label: "Best collection recovery",
							value: "Stories (5 live signals)",
						},
						{
							label: "Window guidance",
							value: "Expand to 90 days before assuming the rail is quiet",
						},
					]),
				}),
				expect.objectContaining({
					type: "context",
					text: "Widget recovery shortcuts",
				}),
			]),
		);
		expect(actionLabels).toContain("Recover busiest: x402 · Per article · Stories (3 changes)");
		expect(actionLabels).toContain("Switch window to 30 days (7 live signals)");
		expect(actionLabels).toContain("Switch window to 90 days (9 live signals)");
		expect(actionLabels).toContain("Switch rail to x402 (6 live signals)");
		expect(actionLabels).toContain("Switch model to Per article (8 live signals)");
		expect(actionLabels).toContain("Switch collection to Stories (5 live signals)");
	});

	it("dedupes repeated widget slice shortcuts when alternate recommendations collapse to the same action", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 30,
					paymentMethod: "all",
					accessModel: "all",
					collection: "all",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 30,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 5,
					},
					{
						filters: {
							windowDays: 30,
							paymentMethod: "x402",
							accessModel: "day-pass",
							collection: "posts",
						},
						activityCount: 5,
					},
				],
			}),
		});

		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(
			actionLabels.filter(
				(label) => label === "Focus x402 · Day pass · Posts (5 live signals)",
			),
		).toHaveLength(1);
		expect(
			actionLabels.filter((label) => label.startsWith("Compare busiest: Stripe · Per article · Posts")),
		).toHaveLength(1);
	});

	it("shows the closest live widget slice when it needs fewer filter changes than the busiest slice", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "day-pass",
					collection: "posts",
				},
				recommendedSlices: [
					{
						filters: {
							windowDays: 7,
							paymentMethod: "x402",
							accessModel: "per-article",
							collection: "stories",
						},
						activityCount: 9,
					},
					{
						filters: {
							windowDays: 7,
							paymentMethod: "stripe",
							accessModel: "per-article",
							collection: "posts",
						},
						activityCount: 6,
					},
				],
				slice: {
					paywallViews: 0,
					stripeCheckoutStarts: 0,
					stripePaidEvents: 0,
					stripeReturnPaidEvents: 0,
					stripeWebhookPaidEvents: 0,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 0,
					observedSignalCount: 0,
					reconciledUnlocks: 0,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 0,
					activePaymentMethodCount: 2,
					activeAccessModelCount: 1,
					activeCollectionCount: 2,
				},
				summary: {
					grossRevenueUsd: 0,
					netRevenueUsd: 0,
					paidUnlocks: 0,
					payingReaders: 0,
					unlockConversionRate: null,
					repeatBuyerRate: null,
					averageRevenuePerBuyerUsd: 0,
					dayPassShare: null,
				},
				topContent: [],
				segments: [],
			}),
		});

		const fieldValues = response.blocks
			.filter((block) => block.type === "fields")
			.flatMap((block) => ("fields" in block ? block.fields : []));
		const actionLabels = response.blocks
			.filter((block) => block.type === "actions")
			.flatMap((block) =>
				"elements" in block ? block.elements.map((element) => ("label" in element ? element.label : null)) : [],
			)
			.filter((label): label is string => Boolean(label));

		expect(fieldValues).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					label: "Closest live slice",
					value: "Stripe · Per article · Posts (6 live signals) · Model -> Per article",
				}),
			]),
		);
		expect(actionLabels).toContain("Recover nearest: Stripe · Per article · Posts (1 change)");
		expect(actionLabels).toContain("Recover busiest: x402 · Per article · Stories (3 changes)");
	});
});

describe("buildBusinessDashboardWidget", () => {
	it("surfaces live slice context and coverage state in the compact widget", () => {
		const response = buildBusinessDashboardWidget({
			data: createData({
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
				coverage: {
					status: "partial",
					hasPaywallViews: true,
					hasStripeCheckoutStarts: true,
					hasX402PaymentRequests: false,
					hasWebhookVisibility: false,
					hasRevenueReconciliation: true,
					notes: ["Webhook timing is still missing."],
				},
				slice: {
					paywallViews: 10,
					stripeCheckoutStarts: 4,
					stripePaidEvents: 2,
					stripeReturnPaidEvents: 1,
					stripeWebhookPaidEvents: 1,
					x402PaymentRequests: 0,
					x402SettledEvents: 0,
					successfulPayments: 2,
					observedSignalCount: 12,
					reconciledUnlocks: 2,
					unreconciledSuccessfulPayments: 0,
					unreconciledEntitlements: 0,
					monetisingContentCount: 1,
					activePaymentMethodCount: 1,
					activeAccessModelCount: 1,
					activeCollectionCount: 1,
				},
			}),
		});

		expect(
			response.blocks.some(
				(block) =>
					block.type === "banner" &&
					"title" in block &&
					block.title === "Partial live business snapshot" &&
					"description" in block &&
					block.description === "Webhook timing is still missing.",
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "banner" &&
					"title" in block &&
					block.title === "Focused slice: Stripe only · Per article · Posts" &&
					"description" in block &&
					block.description ===
						"4 active filters. Payment: Stripe · Model: Per article · Collection: Posts · Window: Last 7 days. 12 live records · 2 successful payments · 100.0% of observed records.",
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "fields" &&
					"fields" in block &&
					block.fields.some((field) => field.label === "Matched live signals" && field.value === "12 live signals") &&
					block.fields.some((field) => field.label === "Coverage" && field.value === "Partial coverage") &&
					block.fields.some((field) => field.label === "Reconciliation" && field.value === "Aligned") &&
					block.fields.some((field) => field.label === "Signal quality" && field.value === "Revenue-confirmed"),
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "stats" &&
					"items" in block &&
					block.items.some((item) => item.label === "Paywall views" && item.value === 10) &&
					block.items.some((item) => item.label === "Stripe starts" && item.value === 4) &&
					block.items.some((item) => item.label === "Stripe paid" && item.value === 2) &&
					block.items.some((item) => item.label === "Webhook-paid" && item.value === 1),
			),
		).toBe(true);
	});

	it("shows matched live-signal counts in the filter banner copy", () => {
		const response = buildBusinessDashboardPage({
			data: createData({
				windowLabel: "Last 7 days",
				filters: {
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				},
			}),
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					variant: "default",
					title: "Focused slice: Stripe only · Per article · Posts",
					description:
						"4 active filters. Payment: Stripe · Model: Per article · Collection: Posts · Window: Last 7 days. 14 live records · 4 successful payments · 100.0% of observed records.",
				}),
			]),
		);
	});
});
