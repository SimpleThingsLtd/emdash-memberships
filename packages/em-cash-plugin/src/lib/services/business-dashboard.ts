import type {
	AnalyticsEventRecord,
	EntitlementRecord,
	ReaderRecord,
	RuleRecord,
	RuleModel,
} from "../types.js";
import { accessRuleModels } from "../types.js";

export interface BusinessDashboardSummary {
	grossRevenueUsd: number;
	netRevenueUsd: number;
	paidUnlocks: number;
	payingReaders: number;
	unlockConversionRate: number | null;
	repeatBuyerRate: number | null;
	averageRevenuePerBuyerUsd: number;
	dayPassShare: number | null;
}

export interface BusinessDashboardContentRow {
	title: string;
	model: string;
	paywallViews: number;
	paidUnlocks: number;
	conversionRate: number | null;
	revenueUsd: number;
}

export interface BusinessDashboardSegmentRow {
	segment: string;
	readers: number;
	revenueUsd: number;
	shareOfPayingReaders: number | null;
}

export interface BusinessDashboardFinanceRollupRow {
	date: string;
	paywallViews: number;
	stripeCheckoutStarts: number;
	stripePaidEvents: number;
	stripeWebhookPaidEvents: number;
	x402PaymentRequests: number;
	x402SettledEvents: number;
	grossRevenueUsd: number;
	refundedRevenueUsd: number;
	netRevenueUsd: number;
	activeUnlocks: number;
	refundedUnlocks: number;
	successfulPayments: number;
}

export interface BusinessDashboardFilterOption<Value extends string | number = string> {
	value: Value;
	activityCount: number;
}

export interface BusinessDashboardFilters {
	windowDays: 7 | 30 | 90;
	paymentMethod: "all" | "stripe" | "x402";
	accessModel: "all" | RuleModel;
	collection: "all" | string;
}

export interface BusinessDashboardRecommendedSlice {
	filters: BusinessDashboardFilters;
	activityCount: number;
	evidenceSource?: "paid" | "paywall-demand";
}

export const BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION = "__site_wide__";

export interface BusinessDashboardData {
	generatedAt: string;
	windowLabel: string;
	dataSourceLabel: string;
	filters: BusinessDashboardFilters;
	availableWindowOptions: BusinessDashboardFilterOption<7 | 30 | 90>[];
	availablePaymentMethodOptions: BusinessDashboardFilterOption<"stripe" | "x402">[];
	availableAccessModels: RuleModel[];
	availableAccessModelOptions: BusinessDashboardFilterOption<RuleModel>[];
	availableCollections: string[];
	availableCollectionOptions: BusinessDashboardFilterOption<string>[];
	recommendedSlices: BusinessDashboardRecommendedSlice[];
	coverage: {
		status: "partial" | "decision-grade";
		hasPaywallViews: boolean;
		hasStripeCheckoutStarts: boolean;
		hasX402PaymentRequests: boolean;
		hasWebhookVisibility: boolean;
		hasRevenueReconciliation: boolean;
		notes: string[];
	};
	slice: {
		paywallViews: number;
		stripeCheckoutStarts: number;
		stripePaidEvents: number;
		stripeReturnPaidEvents: number;
		stripeWebhookPaidEvents: number;
		x402PaymentRequests: number;
		x402SettledEvents: number;
		successfulPayments: number;
		observedSignalCount: number;
		reconciledUnlocks: number;
		unreconciledSuccessfulPayments: number;
		unreconciledSuccessfulPaymentRevenueUsd: number;
		unreconciledEntitlements: number;
		monetisingContentCount: number;
		activePaymentMethodCount: number;
		activeAccessModelCount: number;
		activeCollectionCount: number;
		observedSignalShare: number | null;
		successfulPaymentShare: number | null;
		revenueShare: number | null;
	};
	summary: BusinessDashboardSummary;
	comparison: {
		previousWindowLabel: string;
		previousSummary: BusinessDashboardSummary;
		delta: {
			grossRevenueUsd: number;
			paidUnlocks: number;
			payingReaders: number;
			unlockConversionRate: number | null;
		};
	};
	revenueSeries: Array<[number, number]>;
	unlockSeries: Array<[number, number]>;
	funnel: Array<{ stage: string; value: number }>;
	paymentMix: Array<{ label: string; value: number }>;
	retentionMeters: Array<{ label: string; value: number; max: number; customValue: string }>;
	topContent: BusinessDashboardContentRow[];
	segments: BusinessDashboardSegmentRow[];
	financeRollups: BusinessDashboardFinanceRollupRow[];
	operations: {
		stripeCheckoutStartRate: number | null;
		stripeCheckoutSuccessRate: number | null;
		stripeWebhookShare: number | null;
		x402ChallengeRate: number | null;
		x402SettlementSuccessRate: number | null;
		paywallToPaymentRate: number | null;
		refundRate: number | null;
		medianTimeToEntitlementSeconds: number | null;
		webhookLatencySeconds: number | null;
	};
	opportunities: string[];
}

function sortAscendingByCreatedAt<T extends { createdAt: string }>(items: T[]): T[] {
	return [...items].sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

function median(values: number[]): number | null {
	if (values.length === 0) return null;

	const sorted = [...values].sort((left, right) => left - right);
	const middle = Math.floor(sorted.length / 2);
	if (sorted.length % 2 === 1) return sorted[middle] ?? null;

	const left = sorted[middle - 1];
	const right = sorted[middle];
	if (left === undefined || right === undefined) return null;
	return Number(((left + right) / 2).toFixed(1));
}

function pairLatencySamples(input: {
	starts: AnalyticsEventRecord[];
	completions: Array<AnalyticsEventRecord | EntitlementRecord>;
}): number[] {
	const starts = sortAscendingByCreatedAt(input.starts);
	const completions = sortAscendingByCreatedAt(input.completions);
	const samples: number[] = [];
	const unmatchedCompletions = [...completions];

	for (const start of starts) {
		const startSessionId = "metadata" in start ? start.metadata?.sessionId : undefined;
		const startPaymentRef = "metadata" in start ? start.metadata?.paymentRef : undefined;
		const matchedIndex = unmatchedCompletions.findIndex((completion) => {
			const completionSessionId =
				"metadata" in completion ? completion.metadata?.sessionId : undefined;
			const completionPaymentRef =
				"metadata" in completion ? completion.metadata?.paymentRef : undefined;
			if (startSessionId && completionSessionId) return startSessionId === completionSessionId;
			if (startPaymentRef && completionPaymentRef) return startPaymentRef === completionPaymentRef;
			return false;
		});
		const completion =
			matchedIndex >= 0 ? unmatchedCompletions.splice(matchedIndex, 1)[0] : unmatchedCompletions.shift();
		if (!completion) continue;

		const deltaSeconds =
			(new Date(completion.createdAt).getTime() - new Date(start.createdAt).getTime()) / 1000;
		if (deltaSeconds >= 0) {
			samples.push(Number(deltaSeconds.toFixed(1)));
		}
	}

	return samples;
}

function stripeWebhookCompletionKey(event: AnalyticsEventRecord): string {
	return (
		event.metadata?.paymentRef ??
		event.metadata?.sessionId ??
		`${event.type}:${event.contentId ?? "*"}:${event.createdAt}:${event.amountUsd ?? 0}`
	);
}

function dedupeStripeWebhookCompletions(
	analytics: AnalyticsEventRecord[],
): AnalyticsEventRecord[] {
	const dedupedByPayment = new Map<string, AnalyticsEventRecord>();

	for (const event of analytics) {
		const isWebhookCompletion =
			event.type === "stripe_webhook_observed" ||
			(event.type === "stripe_paid" && event.metadata?.finalizationSource === "webhook");
		if (!isWebhookCompletion) continue;

		const key = stripeWebhookCompletionKey(event);
		const existing = dedupedByPayment.get(key);
		if (!existing || event.createdAt < existing.createdAt) {
			dedupedByPayment.set(key, event);
		}
	}

	return Array.from(dedupedByPayment.values());
}

function successfulPaymentEventKey(event: AnalyticsEventRecord): string {
	if (event.type === "stripe_paid") {
		return (
			event.metadata?.paymentRef ??
			event.metadata?.sessionId ??
			`${event.type}:${event.contentId ?? "*"}:${event.createdAt}:${event.amountUsd ?? 0}`
		);
	}

	return (
		event.metadata?.paymentRef ??
		`${event.type}:${event.contentId ?? "*"}:${event.createdAt}:${event.amountUsd ?? 0}`
	);
}

function dedupeSuccessfulPaymentEvents(
	analytics: AnalyticsEventRecord[],
): AnalyticsEventRecord[] {
	const dedupedByPayment = new Map<string, AnalyticsEventRecord>();

	for (const event of analytics) {
		if (event.type !== "stripe_paid" && event.type !== "x402_settled") continue;

		const key = successfulPaymentEventKey(event);
		const existing = dedupedByPayment.get(key);
		if (!existing || event.createdAt < existing.createdAt) {
			dedupedByPayment.set(key, event);
		}
	}

	return Array.from(dedupedByPayment.values());
}

interface PaymentReconciliationResult {
	matchedPairCount: number;
	unmatchedSuccessfulPaymentCount: number;
	unmatchedEntitlementCount: number;
	matchedSuccessfulPayments: AnalyticsEventRecord[];
	unmatchedSuccessfulPayments: AnalyticsEventRecord[];
	unmatchedEntitlements: EntitlementRecord[];
}

function sameUsdAmount(left: number | null | undefined, right: number | null | undefined): boolean {
	if (left == null || right == null) return false;
	return roundCurrency(left) === roundCurrency(right);
}

function reconcileSuccessfulPayments(input: {
	successfulPayments: AnalyticsEventRecord[];
	paidEntitlements: EntitlementRecord[];
}): PaymentReconciliationResult {
	const successfulPayments = sortAscendingByCreatedAt(input.successfulPayments);
	const unmatchedEntitlements = sortAscendingByCreatedAt(input.paidEntitlements);
	const matchedSuccessfulPayments: AnalyticsEventRecord[] = [];
	const unmatchedSuccessfulPayments: AnalyticsEventRecord[] = [];
	let matchedPairCount = 0;

	const takeMatchedEntitlement = (
		matcher: (entitlement: EntitlementRecord) => boolean,
	): EntitlementRecord | null => {
		const matchedIndex = unmatchedEntitlements.findIndex(matcher);
		if (matchedIndex < 0) return null;
		return unmatchedEntitlements.splice(matchedIndex, 1)[0] ?? null;
	};

	for (const paymentEvent of successfulPayments) {
		const paymentRef = paymentEvent.metadata?.paymentRef;
		const exactMatch = paymentRef
			? takeMatchedEntitlement((entitlement) => entitlement.paymentRef === paymentRef)
			: null;
		if (exactMatch) {
			matchedPairCount += 1;
			matchedSuccessfulPayments.push(paymentEvent);
			continue;
		}
		if (paymentRef) {
			unmatchedSuccessfulPayments.push(paymentEvent);
			continue;
		}

		const eventTimestamp = new Date(paymentEvent.createdAt).getTime();
		const heuristicMatch = takeMatchedEntitlement((entitlement) => {
			if (entitlement.source !== paymentEvent.method) return false;
			if (entitlement.contentId !== paymentEvent.contentId) return false;
			if (!sameUsdAmount(entitlement.amountUsd, paymentEvent.amountUsd)) return false;

			const entitlementTimestamp = new Date(entitlement.createdAt).getTime();
			const deltaMs = entitlementTimestamp - eventTimestamp;
			return deltaMs >= 0 && deltaMs <= 24 * 60 * 60 * 1000;
		});
		if (heuristicMatch) {
			matchedPairCount += 1;
			matchedSuccessfulPayments.push(paymentEvent);
			continue;
		}

		unmatchedSuccessfulPayments.push(paymentEvent);
	}

	return {
		matchedPairCount,
		unmatchedSuccessfulPaymentCount: Math.max(successfulPayments.length - matchedPairCount, 0),
		unmatchedEntitlementCount: unmatchedEntitlements.length,
		matchedSuccessfulPayments,
		unmatchedSuccessfulPayments,
		unmatchedEntitlements,
	};
}

function roundCurrency(value: number): number {
	return Number(value.toFixed(2));
}

function roundPercent(value: number): number {
	return Number(value.toFixed(1));
}

function ratio(numerator: number, denominator: number): number | null {
	if (denominator <= 0) return null;
	return roundPercent((numerator / denominator) * 100);
}

function startOfUtcDay(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** First UTC midnight included in the selected publisher reporting period. */
export function businessWindowStart(windowDays: number, now: Date): Date {
	return new Date(startOfUtcDay(now).getTime() - (windowDays - 1) * 86_400_000);
}

function titleize(rawValue: string): string {
	return rawValue
		.split("-")
		.filter(Boolean)
		.map((part) => part[0]?.toUpperCase() + part.slice(1))
		.join(" ");
}

function titleFromContentId(contentId: string): string {
	if (contentId === "*") return "Site-wide access";
	const [, rawSlug = contentId] = contentId.split("/");
	return titleize(rawSlug);
}

function contentRollupKey(entitlement: EntitlementRecord): string {
	if (entitlement.contentId !== "*") return entitlement.contentId;
	if (entitlement.ruleScopeType === "collection" && entitlement.ruleScopeKey) {
		return `collection:${entitlement.ruleScopeKey}`;
	}
	if (entitlement.ruleScopeType === "content" && entitlement.ruleScopeKey) {
		return entitlement.ruleScopeKey;
	}
	return "*";
}

function titleFromRollupKey(rollupKey: string): string {
	if (rollupKey === "*") return "Site-wide access";
	if (rollupKey.startsWith("collection:")) {
		return `${titleize(rollupKey.slice("collection:".length))} collection pass`;
	}
	return titleFromContentId(rollupKey);
}

function resolveRuleForRollupKey(rollupKey: string, ruleByScope: Map<string, RuleRecord>): RuleRecord | null {
	if (rollupKey === "*") return ruleByScope.get("site:default") ?? null;
	if (rollupKey.startsWith("collection:")) {
		return ruleByScope.get(`collection:${rollupKey.slice("collection:".length)}`) ?? null;
	}
	return resolveRuleForContentId(rollupKey, ruleByScope);
}

function matchesPaymentMethod(method: string | null | undefined, filter: "all" | "stripe" | "x402") {
	return filter === "all" || method == null || method === filter;
}

function contentCollectionFromContentId(contentId: string | null | undefined): string | null {
	if (!contentId || contentId === "*") return null;
	return contentId.split("/")[0] ?? null;
}

function entitlementCollection(entitlement: EntitlementRecord): string | null {
	if (entitlement.ruleScopeType === "site") {
		return BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION;
	}
	if (entitlement.ruleScopeType === "collection") {
		return entitlement.ruleScopeKey ?? null;
	}
	if (entitlement.ruleScopeType === "content") {
		return contentCollectionFromContentId(entitlement.ruleScopeKey);
	}
	return entitlement.contentId === "*"
		? BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION
		: contentCollectionFromContentId(entitlement.contentId);
}

function analyticsCollection(event: AnalyticsEventRecord): string | null {
	if (event.metadata?.ruleScopeType === "site") {
		return BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION;
	}
	if (event.metadata?.ruleScopeType === "collection") {
		return event.metadata.ruleScopeKey ?? null;
	}
	if (event.metadata?.ruleScopeType === "content") {
		return contentCollectionFromContentId(event.metadata.ruleScopeKey);
	}
	return event.contentId === "*"
		? BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION
		: contentCollectionFromContentId(event.contentId);
}

function analyticsRollupKey(event: AnalyticsEventRecord): string {
	if (event.metadata?.ruleScopeType === "collection" && event.metadata.ruleScopeKey) {
		return `collection:${event.metadata.ruleScopeKey}`;
	}
	if (event.metadata?.ruleScopeType === "content" && event.metadata.ruleScopeKey) {
		return event.metadata.ruleScopeKey;
	}
	return event.contentId ?? "*";
}

function shouldUseAnalyticsContentTitleForRollup(event: AnalyticsEventRecord, rollupKey: string): boolean {
	if (!event.metadata?.contentTitle) return false;
	if (rollupKey === "*") return false;
	if (rollupKey.startsWith("collection:")) return false;
	return event.contentId === rollupKey;
}

function buildAvailablePaymentMethods(input: {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	ruleByScope: Map<string, RuleRecord>;
	windowStart: Date;
	windowEndExclusive: Date;
	accessModel: "all" | RuleModel;
	collection: "all" | string;
}): BusinessDashboardFilterOption<"stripe" | "x402">[] {
	const counts = new Map<"stripe" | "x402", number>([
		["stripe", 0],
		["x402", 0],
	]);

	for (const event of input.analytics) {
		if (!isWithinWindow(event.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (event.method !== "stripe" && event.method !== "x402") continue;
		if (!matchesCollection(analyticsCollection(event), input.collection)) continue;
		if (!matchesAccessModel(resolveAnalyticsModel(event, input.ruleByScope), input.accessModel)) continue;
		counts.set(event.method, (counts.get(event.method) ?? 0) + 1);
	}

	for (const entitlement of input.entitlements) {
		if (!isWithinWindow(entitlement.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (!matchesCollection(entitlementCollection(entitlement), input.collection)) continue;
		if (!matchesAccessModel(resolveEntitlementModel(entitlement, input.ruleByScope), input.accessModel)) continue;
		// Grants are removed before the dashboard is built; never a payment method.
		if (entitlement.source === "grant") continue;
		counts.set(entitlement.source, (counts.get(entitlement.source) ?? 0) + 1);
	}

	return Array.from(counts.entries()).map(([value, activityCount]) => ({ value, activityCount }));
}

function buildAvailableWindowOptions(input: {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	ruleByScope: Map<string, RuleRecord>;
	now: Date;
	paymentMethod: "all" | "stripe" | "x402";
	accessModel: "all" | RuleModel;
	collection: "all" | string;
}): BusinessDashboardFilterOption<7 | 30 | 90>[] {
	const end = startOfUtcDay(input.now);
	const windowEndExclusive = new Date(end.getTime() + 24 * 60 * 60 * 1000);

	return ([7, 30, 90] as const).map((windowDays) => {
		const windowStart = businessWindowStart(windowDays, input.now);
		let activityCount = 0;

		for (const event of input.analytics) {
			if (!isWithinWindow(event.createdAt, windowStart, windowEndExclusive)) continue;
			if (!matchesPaymentMethod(event.method, input.paymentMethod)) continue;
			if (!matchesCollection(analyticsCollection(event), input.collection)) continue;
			if (!matchesAccessModel(resolveAnalyticsModel(event, input.ruleByScope), input.accessModel)) {
				continue;
			}
			activityCount += 1;
		}

		for (const entitlement of input.entitlements) {
			if (!isWithinWindow(entitlement.createdAt, windowStart, windowEndExclusive)) continue;
			if (!matchesPaymentMethod(entitlement.source, input.paymentMethod)) continue;
			if (!matchesCollection(entitlementCollection(entitlement), input.collection)) continue;
			if (
				!matchesAccessModel(
					resolveEntitlementModel(entitlement, input.ruleByScope),
					input.accessModel,
				)
			) {
				continue;
			}
			activityCount += 1;
		}

		return { value: windowDays, activityCount };
	});
}

function resolveAnalyticsModel(
	event: AnalyticsEventRecord,
	ruleByScope: Map<string, RuleRecord>,
): RuleModel | null {
	if (event.metadata?.ruleModel) return event.metadata.ruleModel;
	if (event.metadata?.ruleScopeType && event.metadata.ruleScopeKey) {
		return ruleByScope.get(`${event.metadata.ruleScopeType}:${event.metadata.ruleScopeKey}`)?.model ?? null;
	}
	if (event.contentId) {
		return resolveRuleForContentId(event.contentId, ruleByScope)?.model ?? null;
	}
	return null;
}

function matchesCollection(collection: string | null, filter: "all" | string) {
	return filter === "all" || collection === filter;
}

function availableCollectionFromRule(rule: RuleRecord): string | null {
	if (rule.scopeType === "site") return BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION;
	if (rule.scopeType === "collection") return rule.scopeKey;
	if (rule.scopeType === "content") return contentCollectionFromContentId(rule.scopeKey);
	return null;
}

function buildAvailableCollections(input: {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	rules: RuleRecord[];
	ruleByScope: Map<string, RuleRecord>;
	windowStart: Date;
	windowEndExclusive: Date;
	paymentMethod: "all" | "stripe" | "x402";
	accessModel: "all" | RuleModel;
	selectedCollection: "all" | string;
}): BusinessDashboardFilterOption<string>[] {
	const counts = new Map<string, number>();
	const ensureOption = (value: string) => {
		if (!counts.has(value)) counts.set(value, 0);
	};
	const incrementOption = (value: string) => {
		counts.set(value, (counts.get(value) ?? 0) + 1);
	};

	for (const event of input.analytics) {
		if (!isWithinWindow(event.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (!matchesPaymentMethod(event.method, input.paymentMethod)) continue;
		if (!matchesAccessModel(resolveAnalyticsModel(event, input.ruleByScope), input.accessModel)) continue;
		const collection = analyticsCollection(event);
		if (!collection) continue;
		incrementOption(collection);
	}

	for (const entitlement of input.entitlements) {
		if (!isWithinWindow(entitlement.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (!matchesPaymentMethod(entitlement.source, input.paymentMethod)) continue;
		if (!matchesAccessModel(resolveEntitlementModel(entitlement, input.ruleByScope), input.accessModel)) continue;
		const collection = entitlementCollection(entitlement);
		if (!collection) continue;
		incrementOption(collection);
	}

	for (const rule of input.rules) {
		if (!matchesAccessModel(rule.model, input.accessModel)) continue;
		const collection = availableCollectionFromRule(rule);
		if (!collection) continue;
		ensureOption(collection);
	}

	if (input.selectedCollection !== "all") {
		ensureOption(input.selectedCollection);
	}

	return Array.from(counts.entries())
		.map(([value, activityCount]) => ({ value, activityCount }))
		.sort((left, right) => left.value.localeCompare(right.value));
}

function buildAvailableAccessModels(input: {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	rules: RuleRecord[];
	ruleByScope: Map<string, RuleRecord>;
	windowStart: Date;
	windowEndExclusive: Date;
	paymentMethod: "all" | "stripe" | "x402";
	collection: "all" | string;
	selectedAccessModel: "all" | RuleModel;
}): BusinessDashboardFilterOption<RuleModel>[] {
	const counts = new Map<RuleModel, number>();
	const ensureOption = (value: RuleModel) => {
		if (!counts.has(value)) counts.set(value, 0);
	};
	const incrementOption = (value: RuleModel) => {
		counts.set(value, (counts.get(value) ?? 0) + 1);
	};

	for (const event of input.analytics) {
		if (!isWithinWindow(event.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (!matchesPaymentMethod(event.method, input.paymentMethod)) continue;
		if (!matchesCollection(analyticsCollection(event), input.collection)) continue;
		const model = resolveAnalyticsModel(event, input.ruleByScope);
		if (!model) continue;
		incrementOption(model);
	}

	for (const entitlement of input.entitlements) {
		if (!isWithinWindow(entitlement.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (!matchesPaymentMethod(entitlement.source, input.paymentMethod)) continue;
		if (!matchesCollection(entitlementCollection(entitlement), input.collection)) continue;
		const model = resolveEntitlementModel(entitlement, input.ruleByScope);
		if (!model) continue;
		incrementOption(model);
	}

	for (const rule of input.rules) {
		if (!matchesCollection(availableCollectionFromRule(rule), input.collection)) continue;
		ensureOption(rule.model);
	}

	if (input.selectedAccessModel !== "all") {
		ensureOption(input.selectedAccessModel);
	}

	return Array.from(counts.entries())
		.map(([value, activityCount]) => ({ value, activityCount }))
		.sort((left, right) => accessRuleModels.indexOf(left.value) - accessRuleModels.indexOf(right.value));
}

function resolveRuleForContentId(contentId: string, ruleByScope: Map<string, RuleRecord>): RuleRecord | null {
	if (contentId === "*") {
		return ruleByScope.get("site:default") ?? null;
	}

	const collection = contentId.split("/")[0] ?? "site";
	return (
		ruleByScope.get(`content:${contentId}`) ??
		ruleByScope.get(`collection:${collection}`) ??
		ruleByScope.get("site:default") ??
		null
	);
}

function resolveEntitlementModel(
	entitlement: EntitlementRecord,
	ruleByScope: Map<string, RuleRecord>,
): RuleModel | null {
	if (entitlement.ruleModel) return entitlement.ruleModel;
	if (entitlement.accessType.startsWith("pass_")) return "day-pass";
	if (entitlement.ruleScopeType && entitlement.ruleScopeKey) {
		return ruleByScope.get(`${entitlement.ruleScopeType}:${entitlement.ruleScopeKey}`)?.model ?? null;
	}
	if (entitlement.accessType === "single") {
		return resolveRuleForContentId(entitlement.contentId, ruleByScope)?.model ?? "per-article";
	}
	return resolveRuleForContentId(entitlement.contentId, ruleByScope)?.model ?? null;
}

function matchesAccessModel(model: RuleModel | null, filter: "all" | RuleModel) {
	return filter === "all" || model === filter;
}

/**
 * Maps an entitlement's subject to the reader record that paid for it. A
 * reader is a payment identity: a Stripe customer (`stripe:cus_...`) or a
 * wallet. Entitlements stored under an email by older versions are matched
 * by email only when exactly one reader has that email, because two Stripe
 * customers can type the same address and an email proves nothing.
 */
function buildSubjectToReaderIdIndex(readers: ReaderRecord[]): Map<string, string> {
	const index = new Map<string, string>();
	const readersByEmail = new Map<string, string[]>();

	for (const reader of readers) {
		index.set(reader.id, reader.id);
		if (reader.stripeCustomerId) index.set(`stripe:${reader.stripeCustomerId}`, reader.id);
		for (const wallet of reader.wallets) {
			index.set(wallet, reader.id);
		}
		if (reader.email) {
			readersByEmail.set(reader.email, [...(readersByEmail.get(reader.email) ?? []), reader.id]);
		}
	}
	for (const [email, readerIds] of readersByEmail) {
		if (readerIds.length === 1 && !index.has(email)) index.set(email, readerIds[0]!);
	}

	return index;
}

function canonicalReaderIdForSubject(
	subjectId: string,
	subjectToReaderId: Map<string, string>,
): string {
	return subjectToReaderId.get(subjectId) ?? subjectId;
}

function buildEmptySeries(start: Date, days: number): Array<[number, number]> {
	return Array.from({ length: days }, (_, index) => [
		start.getTime() + index * 24 * 60 * 60 * 1000,
		0,
	]);
}

function formatIsoDate(date: Date): string {
	return date.toISOString().slice(0, 10);
}

function buildCoverageNotes(input: {
	hasPaywallViews: boolean;
	hasStripeCheckoutStarts: boolean;
	hasX402PaymentRequests: boolean;
	hasWebhookVisibility: boolean;
	hasRevenueReconciliation: boolean;
}): string[] {
	const notes: string[] = [
		"Revenue, unlocks, content ranking, and payment mix are computed from live entitlement and analytics records. Buyer counts and retention stay entitlement-backed until payment reconciliation is clean.",
	];

	if (!input.hasPaywallViews) {
		notes.push("Unlock conversion will remain partial until paywall-view traffic lands in the selected window.");
	}
	if (!input.hasStripeCheckoutStarts) {
		notes.push("Stripe success rate needs live checkout-start events before it becomes decision-grade.");
	}
	if (!input.hasX402PaymentRequests) {
		notes.push("x402 success rate needs live 402 challenge traffic before it becomes decision-grade.");
	}
	if (!input.hasWebhookVisibility) {
		notes.push("Webhook latency is still unavailable because no verified Stripe webhook timing is stored yet.");
	}
	if (input.hasWebhookVisibility) {
		notes.push("Webhook latency now reflects verified Stripe webhook completions observed in this window.");
	}
	if (!input.hasRevenueReconciliation) {
		notes.push(
			"Some paid events in this slice have not reconciled cleanly to active entitlements yet, so treat revenue confidence as partial until both sides align.",
		);
		notes.push(
			"Buyer counts, repeat-buyer rate, audience segments, and average revenue per buyer are lower-bound until those paid events reconcile to reader identities.",
		);
	}

	return notes;
}

function buildPaymentMix(input: {
	reconciliation: PaymentReconciliationResult;
	paymentMethod: "all" | "stripe" | "x402";
}): Array<{ label: string; value: number }> {
	const counts = new Map<"stripe" | "x402", number>([
		["stripe", 0],
		["x402", 0],
	]);
	const increment = (method: string | null | undefined) => {
		if (method !== "stripe" && method !== "x402") return;
		counts.set(method, (counts.get(method) ?? 0) + 1);
	};

	for (const event of input.reconciliation.matchedSuccessfulPayments) {
		increment(event.method);
	}
	for (const event of input.reconciliation.unmatchedSuccessfulPayments) {
		increment(event.method);
	}
	for (const entitlement of input.reconciliation.unmatchedEntitlements) {
		increment(entitlement.source);
	}

	const total = Array.from(counts.values()).reduce((sum, count) => sum + count, 0);
	return [
		{
			label: "Stripe",
			value: total === 0 ? 0 : roundPercent(((counts.get("stripe") ?? 0) / total) * 100),
		},
		{
			label: "x402",
			value: total === 0 ? 0 : roundPercent(((counts.get("x402") ?? 0) / total) * 100),
		},
	].filter((item) => input.paymentMethod === "all" || item.label.toLowerCase() === input.paymentMethod);
}

function buildRecommendedSlices(input: {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	ruleByScope: Map<string, RuleRecord>;
	windowStart: Date;
	windowEndExclusive: Date;
	windowDays: 7 | 30 | 90;
}): BusinessDashboardRecommendedSlice[] {
	const counts = new Map<string, BusinessDashboardRecommendedSlice>();
	const paywallDemandCounts = new Map<string, BusinessDashboardRecommendedSlice>();
	const multiRailAggregateMethods = new Map<string, Set<"stripe" | "x402">>();
	const increment = (
		target: Map<string, BusinessDashboardRecommendedSlice>,
		paymentMethod: "all" | "stripe" | "x402",
		accessModel: RuleModel | null,
		collection: string | null,
	) => {
		const filters: BusinessDashboardFilters = {
			windowDays: input.windowDays,
			paymentMethod,
			accessModel: accessModel ?? "all",
			collection: collection ?? "all",
		};
		const key = JSON.stringify(filters);
		const current = target.get(key);
		if (current) {
			current.activityCount += 1;
			return;
		}
		target.set(key, {
			filters,
			activityCount: 1,
			evidenceSource: target === paywallDemandCounts ? "paywall-demand" : "paid",
		});
	};
	const incrementPaidSlice = (
		paymentMethod: "stripe" | "x402",
		accessModel: RuleModel | null,
		collection: string | null,
	) => {
		increment(counts, paymentMethod, accessModel, collection);

		const aggregateFilters: BusinessDashboardFilters = {
			windowDays: input.windowDays,
			paymentMethod: "all",
			accessModel: accessModel ?? "all",
			collection: collection ?? "all",
		};
		const aggregateKey = JSON.stringify(aggregateFilters);
		increment(counts, "all", accessModel, collection);
		const methods = multiRailAggregateMethods.get(aggregateKey) ?? new Set<"stripe" | "x402">();
		methods.add(paymentMethod);
		multiRailAggregateMethods.set(aggregateKey, methods);
	};

	for (const event of input.analytics) {
		if (!isWithinWindow(event.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (event.method !== "stripe" && event.method !== "x402") continue;
		incrementPaidSlice(
			event.method,
			resolveAnalyticsModel(event, input.ruleByScope),
			analyticsCollection(event),
		);
	}

	for (const entitlement of input.entitlements) {
		if (!isWithinWindow(entitlement.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (entitlement.source === "grant") continue;
		incrementPaidSlice(
			entitlement.source,
			resolveEntitlementModel(entitlement, input.ruleByScope),
			entitlementCollection(entitlement),
		);
	}

	// When paid activity is sparse, still surface the strongest paywall-demand slices
	// so filter shortcuts can pivot toward the content drawing attention right now.
	for (const event of input.analytics) {
		if (!isWithinWindow(event.createdAt, input.windowStart, input.windowEndExclusive)) continue;
		if (event.type !== "paywall_viewed") continue;
		increment(
			paywallDemandCounts,
			"all",
			resolveAnalyticsModel(event, input.ruleByScope),
			analyticsCollection(event),
		);
	}

	const recommended = Array.from(counts.values())
		.filter((slice) => {
			if (slice.filters.paymentMethod !== "all") return true;
			return (multiRailAggregateMethods.get(JSON.stringify(slice.filters))?.size ?? 0) > 1;
		})
		.sort((left, right) => {
			return (
				right.activityCount - left.activityCount ||
				left.filters.paymentMethod.localeCompare(right.filters.paymentMethod) ||
				left.filters.accessModel.localeCompare(right.filters.accessModel) ||
				left.filters.collection.localeCompare(right.filters.collection)
			);
		})
		.slice(0, 3);

	if (recommended.length >= 3) {
		return recommended;
	}

	for (const slice of Array.from(paywallDemandCounts.values()).sort((left, right) => {
		return (
			right.activityCount - left.activityCount ||
			left.filters.accessModel.localeCompare(right.filters.accessModel) ||
			left.filters.collection.localeCompare(right.filters.collection)
		);
	})) {
		if (recommended.some((existing) => sameRecommendedSlice(existing.filters, slice.filters))) continue;
		recommended.push(slice);
		if (recommended.length >= 3) break;
	}

	return recommended.sort((left, right) => {
		return (
			right.activityCount - left.activityCount ||
			left.filters.paymentMethod.localeCompare(right.filters.paymentMethod) ||
			left.filters.accessModel.localeCompare(right.filters.accessModel) ||
			left.filters.collection.localeCompare(right.filters.collection)
		);
	});
}

function sameRecommendedSlice(
	left: BusinessDashboardFilters,
	right: BusinessDashboardFilters,
): boolean {
	return (
		left.windowDays === right.windowDays &&
		left.paymentMethod === right.paymentMethod &&
		left.accessModel === right.accessModel &&
		left.collection === right.collection
	);
}

function calculateMultiPurchaseRate(subjectCounts: Map<string, number>, threshold: number): number {
	const total = subjectCounts.size;
	if (total === 0) return 0;

	const matched = Array.from(subjectCounts.values()).filter((count) => count >= threshold).length;
	return roundPercent((matched / total) * 100);
}

function isWithinWindow(createdAt: string, start: Date, endExclusive: Date): boolean {
	const timestamp = new Date(createdAt).getTime();
	return timestamp >= start.getTime() && timestamp < endExclusive.getTime();
}

function isEntitlementActiveAt(
	entitlement: EntitlementRecord,
	checkpointExclusive: Date,
): boolean {
	const createdAt = new Date(entitlement.createdAt).getTime();
	if (createdAt >= checkpointExclusive.getTime()) return false;
	if (entitlement.status === "refunded") return false;
	if (!entitlement.expiresAt) return true;

	return new Date(entitlement.expiresAt).getTime() >= checkpointExclusive.getTime();
}

interface DashboardWindowSnapshot {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	paidEntitlements: EntitlementRecord[];
	summary: BusinessDashboardSummary;
	slice: BusinessDashboardData["slice"];
}

function buildWindowSnapshot(input: {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	readers: ReaderRecord[];
	ruleByScope: Map<string, RuleRecord>;
	windowStart: Date;
	windowEndExclusive: Date;
	paymentMethod: "all" | "stripe" | "x402";
	accessModel: "all" | RuleModel;
	collection: "all" | string;
}): DashboardWindowSnapshot {
	const analytics = input.analytics
		.filter((event) => isWithinWindow(event.createdAt, input.windowStart, input.windowEndExclusive))
		.filter((event) => matchesPaymentMethod(event.method, input.paymentMethod))
		.filter((event) => matchesCollection(analyticsCollection(event), input.collection))
		.filter((event) =>
			matchesAccessModel(resolveAnalyticsModel(event, input.ruleByScope), input.accessModel),
		);
	const entitlements = input.entitlements
		.filter((entitlement) =>
			isWithinWindow(entitlement.createdAt, input.windowStart, input.windowEndExclusive),
		)
		.filter((entitlement) => matchesPaymentMethod(entitlement.source, input.paymentMethod))
		.filter((entitlement) => matchesCollection(entitlementCollection(entitlement), input.collection))
		.filter((entitlement) =>
			matchesAccessModel(resolveEntitlementModel(entitlement, input.ruleByScope), input.accessModel),
		);
	const paidEntitlements = entitlements.filter((entitlement) => entitlement.status === "active");
	const refundedEntitlements = entitlements.filter(
		(entitlement) => entitlement.status === "refunded",
	);
	const successfulPaymentEvents = dedupeSuccessfulPaymentEvents(analytics);
	const revenueReconciliation = reconcileSuccessfulPayments({
		successfulPayments: successfulPaymentEvents,
		paidEntitlements: entitlements,
	});
	const unreconciledSuccessfulPaymentRevenueUsd = roundCurrency(
		revenueReconciliation.unmatchedSuccessfulPayments.reduce(
			(total, event) => total + Math.max(event.amountUsd ?? 0, 0),
			0,
		),
	);

	const grossRevenueUsd = roundCurrency(
		entitlements.reduce((total, entitlement) => total + entitlement.amountUsd, 0) +
			unreconciledSuccessfulPaymentRevenueUsd,
	);
	const refundedRevenueUsd = roundCurrency(
		refundedEntitlements.reduce((total, entitlement) => total + entitlement.amountUsd, 0),
	);

	const subjectToReaderId = buildSubjectToReaderIdIndex(input.readers);
	const subjectCounts = new Map<string, number>();
	for (const entitlement of paidEntitlements) {
		const canonicalSubjectId = canonicalReaderIdForSubject(
			entitlement.subjectId,
			subjectToReaderId,
		);
		subjectCounts.set(canonicalSubjectId, (subjectCounts.get(canonicalSubjectId) ?? 0) + 1);
	}

	const payingReaders = subjectCounts.size;
	const paidUnlocks = paidEntitlements.length;
	const paywallViews = analytics.filter((event) => event.type === "paywall_viewed").length;
	const stripeCheckoutStarts = analytics.filter((event) => event.type === "stripe_checkout_started").length;
	const stripePaidAnalytics = successfulPaymentEvents.filter(
		(event) => event.type === "stripe_paid",
	);
	const stripeWebhookCompletions = dedupeStripeWebhookCompletions(analytics);
	const stripePaidEvents = stripePaidAnalytics.length;
	const stripeReturnPaidEvents = stripePaidAnalytics.filter(
		(event) => (event.metadata?.finalizationSource ?? "return") === "return",
	).length;
	const stripeWebhookPaidEvents = stripeWebhookCompletions.length;
	const x402PaymentRequests = analytics.filter((event) => event.type === "x402_payment_required").length;
	const x402SettledEvents = successfulPaymentEvents.filter(
		(event) => event.type === "x402_settled",
	).length;

	return {
		analytics,
		entitlements,
		paidEntitlements,
		summary: {
			grossRevenueUsd,
			netRevenueUsd: roundCurrency(grossRevenueUsd - refundedRevenueUsd),
			paidUnlocks,
			payingReaders,
			unlockConversionRate: ratio(paidUnlocks, paywallViews),
			repeatBuyerRate: ratio(
				Array.from(subjectCounts.values()).filter((count) => count > 1).length,
				payingReaders,
			),
			averageRevenuePerBuyerUsd:
				payingReaders === 0
					? 0
					: roundCurrency(
							paidEntitlements.reduce((total, entitlement) => total + entitlement.amountUsd, 0) /
								payingReaders,
						),
			dayPassShare: ratio(
				paidEntitlements.filter((entitlement) => entitlement.accessType.startsWith("pass_")).length,
				paidUnlocks,
			),
		},
		slice: {
			paywallViews,
			stripeCheckoutStarts,
			stripePaidEvents,
			stripeReturnPaidEvents,
			stripeWebhookPaidEvents,
			x402PaymentRequests,
			x402SettledEvents,
			successfulPayments: stripePaidEvents + x402SettledEvents,
			observedSignalCount: analytics.length + entitlements.length,
			reconciledUnlocks: 0,
			unreconciledSuccessfulPayments: 0,
			unreconciledSuccessfulPaymentRevenueUsd,
			unreconciledEntitlements: 0,
			monetisingContentCount: 0,
			activePaymentMethodCount: 0,
			activeAccessModelCount: 0,
			activeCollectionCount: 0,
			observedSignalShare: null,
			successfulPaymentShare: null,
			revenueShare: null,
		},
	};
}

type BusinessDashboardInput = {
	analytics: AnalyticsEventRecord[];
	entitlements: EntitlementRecord[];
	historicalEntitlements?: EntitlementRecord[];
	readers: ReaderRecord[];
	rules: RuleRecord[];
	windowDays: 7 | 30 | 90;
	paymentMethod: "all" | "stripe" | "x402";
	accessModel?: "all" | RuleModel;
	collection?: "all" | string;
	now?: Date;
};

/**
 * The owner's business figures. They are built from purchases only: access
 * the owner granted by hand (source `grant`) is removed before anything is
 * counted, so a grant never adds to revenue, purchase counts, buyers or the
 * payment mix. Granted members are counted with the memberships instead.
 *
 * An imported membership's entitlement is left out in the same way until its
 * first renewal here: an import is not a sale, so it starts at zero and would
 * otherwise show every moved member as a purchase on the day of the import.
 * Once a renewal is paid, the sync sets its amount and it counts like any
 * other membership. Imported members are counted with the memberships.
 */
export function buildBusinessDashboardData(input: BusinessDashboardInput): BusinessDashboardData {
	const purchased = (entitlements: EntitlementRecord[]) =>
		entitlements.filter(
			(entitlement) =>
				entitlement.source !== "grant" &&
				entitlement.gift?.state !== "pending" &&
				!(entitlement.importedAt && entitlement.amountUsd === 0),
		);
	return buildPurchaseDashboardData({
		...input,
		entitlements: purchased(input.entitlements),
		...(input.historicalEntitlements
			? { historicalEntitlements: purchased(input.historicalEntitlements) }
			: {}),
	});
}

function buildPurchaseDashboardData(input: BusinessDashboardInput): BusinessDashboardData {
	const now = input.now ?? new Date();
	const accessModel = input.accessModel ?? "all";
	const collection = input.collection ?? "all";
	const end = startOfUtcDay(now);
	const windowStart = businessWindowStart(input.windowDays, now);
	const windowEndExclusive = new Date(end.getTime() + 24 * 60 * 60 * 1000);
	const previousWindowEndExclusive = windowStart;
	const previousWindowStart = new Date(
		windowStart.getTime() - input.windowDays * 24 * 60 * 60 * 1000,
	);
	const ruleByScope = new Map(
		input.rules.map((rule) => [`${rule.scopeType}:${rule.scopeKey}`, rule] as const),
	);

	const currentWindow = buildWindowSnapshot({
		analytics: input.analytics,
		entitlements: input.entitlements,
		readers: input.readers,
		ruleByScope,
		windowStart,
		windowEndExclusive,
		paymentMethod: input.paymentMethod,
		accessModel,
		collection,
	});
	const benchmarkWindow = buildWindowSnapshot({
		analytics: input.analytics,
		entitlements: input.entitlements,
		readers: input.readers,
		ruleByScope,
		windowStart,
		windowEndExclusive,
		paymentMethod: "all",
		accessModel: "all",
		collection: "all",
	});
	const previousWindow = buildWindowSnapshot({
		analytics: input.analytics,
		entitlements: input.entitlements,
		readers: input.readers,
		ruleByScope,
		windowStart: previousWindowStart,
		windowEndExclusive: previousWindowEndExclusive,
		paymentMethod: input.paymentMethod,
		accessModel,
		collection,
	});

	const availableCollectionOptions = buildAvailableCollections({
		analytics: input.analytics,
		entitlements: input.entitlements,
		rules: input.rules,
		ruleByScope,
		windowStart,
		windowEndExclusive,
		paymentMethod: input.paymentMethod,
		accessModel,
		selectedCollection: collection,
	});
	const availableCollections = availableCollectionOptions.map((option) => option.value);
	const availableWindowOptions = buildAvailableWindowOptions({
		analytics: input.analytics,
		entitlements: input.entitlements,
		ruleByScope,
		now,
		paymentMethod: input.paymentMethod,
		accessModel,
		collection,
	});
	const availablePaymentMethodOptions = buildAvailablePaymentMethods({
		analytics: input.analytics,
		entitlements: input.entitlements,
		ruleByScope,
		windowStart,
		windowEndExclusive,
		accessModel,
		collection,
	});
	const availableAccessModelOptions = buildAvailableAccessModels({
		analytics: input.analytics,
		entitlements: input.entitlements,
		rules: input.rules,
		ruleByScope,
		windowStart,
		windowEndExclusive,
		paymentMethod: input.paymentMethod,
		collection,
		selectedAccessModel: accessModel,
	});
	const availableAccessModels = availableAccessModelOptions.map((option) => option.value);
	const recommendedSlices = buildRecommendedSlices({
		analytics: input.analytics,
		entitlements: input.entitlements,
		ruleByScope,
		windowStart,
		windowEndExclusive,
		windowDays: input.windowDays,
	});

	const analytics = currentWindow.analytics;
	const entitlements = currentWindow.entitlements;
	const paidEntitlements = currentWindow.paidEntitlements;
	const historicalEntitlements = input.historicalEntitlements ?? input.entitlements;
	const historicalSliceEntitlements = historicalEntitlements
		.filter((entitlement) => matchesPaymentMethod(entitlement.source, input.paymentMethod))
		.filter((entitlement) => matchesCollection(entitlementCollection(entitlement), collection))
		.filter((entitlement) =>
			matchesAccessModel(resolveEntitlementModel(entitlement, ruleByScope), accessModel),
		);
	const paywallViews = currentWindow.slice.paywallViews;
	const stripeCheckoutStarts = currentWindow.slice.stripeCheckoutStarts;
	const stripePaidEvents = currentWindow.slice.stripePaidEvents;
	const stripeReturnPaidEvents = currentWindow.slice.stripeReturnPaidEvents;
	const stripeWebhookPaidEvents = currentWindow.slice.stripeWebhookPaidEvents;
	const x402PaymentRequests = currentWindow.slice.x402PaymentRequests;
	const x402SettledEvents = currentWindow.slice.x402SettledEvents;
	const successfulPayments = stripePaidEvents + x402SettledEvents;
	const successfulPaymentEvents = dedupeSuccessfulPaymentEvents(analytics);
	const dedupedStripeWebhookCompletions = dedupeStripeWebhookCompletions(analytics);
	const reconciliation = reconcileSuccessfulPayments({
		successfulPayments: successfulPaymentEvents,
		paidEntitlements,
	});
	const revenueProjectionReconciliation = reconcileSuccessfulPayments({
		successfulPayments: successfulPaymentEvents,
		paidEntitlements: entitlements,
	});
	const {
		grossRevenueUsd,
		netRevenueUsd,
		paidUnlocks,
		payingReaders,
		unlockConversionRate,
		repeatBuyerRate,
		averageRevenuePerBuyerUsd,
		dayPassShare,
	} = currentWindow.summary;

	const revenueSeries = buildEmptySeries(windowStart, input.windowDays);
	const unlockSeries = buildEmptySeries(windowStart, input.windowDays);
	const indexByDay = new Map(revenueSeries.map((point, index) => [point[0], index]));
	const financeRollups = revenueSeries.map(([timestamp]) => ({
		date: formatIsoDate(new Date(timestamp)),
		paywallViews: 0,
		stripeCheckoutStarts: 0,
		stripePaidEvents: 0,
		stripeWebhookPaidEvents: 0,
		x402PaymentRequests: 0,
		x402SettledEvents: 0,
		grossRevenueUsd: 0,
		refundedRevenueUsd: 0,
		netRevenueUsd: 0,
		activeUnlocks: 0,
		refundedUnlocks: 0,
		successfulPayments: 0,
	}));

	for (const entitlement of entitlements) {
		const dayTimestamp = startOfUtcDay(new Date(entitlement.createdAt)).getTime();
		const index = indexByDay.get(dayTimestamp);
		if (index === undefined) continue;

		revenueSeries[index]![1] = roundCurrency(revenueSeries[index]![1] + entitlement.amountUsd);
		financeRollups[index]!.grossRevenueUsd = roundCurrency(
			financeRollups[index]!.grossRevenueUsd + entitlement.amountUsd,
		);
		financeRollups[index]!.netRevenueUsd = roundCurrency(
			financeRollups[index]!.netRevenueUsd + entitlement.amountUsd,
		);
		if (entitlement.status !== "active") continue;

		unlockSeries[index]![1] += 1;
		financeRollups[index]!.activeUnlocks += 1;
	}

	for (const entitlement of entitlements.filter((item) => item.status === "refunded")) {
		const dayTimestamp = startOfUtcDay(new Date(entitlement.createdAt)).getTime();
		const index = indexByDay.get(dayTimestamp);
		if (index === undefined) continue;

		financeRollups[index]!.refundedRevenueUsd = roundCurrency(
			financeRollups[index]!.refundedRevenueUsd + entitlement.amountUsd,
		);
		financeRollups[index]!.netRevenueUsd = roundCurrency(
			financeRollups[index]!.netRevenueUsd - entitlement.amountUsd,
		);
		financeRollups[index]!.refundedUnlocks += 1;
	}

	for (const event of analytics) {
		const dayTimestamp = startOfUtcDay(new Date(event.createdAt)).getTime();
		const index = indexByDay.get(dayTimestamp);
		if (index === undefined) continue;

		if (event.type === "paywall_viewed") {
			financeRollups[index]!.paywallViews += 1;
			continue;
		}
		if (event.type === "stripe_checkout_started") {
			financeRollups[index]!.stripeCheckoutStarts += 1;
			continue;
		}
		if (event.type === "x402_payment_required") {
			financeRollups[index]!.x402PaymentRequests += 1;
			continue;
		}
	}

	for (const event of successfulPaymentEvents) {
		const dayTimestamp = startOfUtcDay(new Date(event.createdAt)).getTime();
		const index = indexByDay.get(dayTimestamp);
		if (index === undefined) continue;

		if (event.type === "stripe_paid") {
			financeRollups[index]!.stripePaidEvents += 1;
		}
		if (event.type === "x402_settled") {
			financeRollups[index]!.x402SettledEvents += 1;
		}
		financeRollups[index]!.successfulPayments += 1;
	}

	for (const event of dedupedStripeWebhookCompletions) {
		const dayTimestamp = startOfUtcDay(new Date(event.createdAt)).getTime();
		const index = indexByDay.get(dayTimestamp);
		if (index === undefined) continue;
		financeRollups[index]!.stripeWebhookPaidEvents += 1;
	}

	for (const event of revenueProjectionReconciliation.unmatchedSuccessfulPayments) {
		const amountUsd = Math.max(event.amountUsd ?? 0, 0);
		if (amountUsd <= 0) continue;

		const dayTimestamp = startOfUtcDay(new Date(event.createdAt)).getTime();
		const index = indexByDay.get(dayTimestamp);
		if (index === undefined) continue;

		financeRollups[index]!.grossRevenueUsd = roundCurrency(
			financeRollups[index]!.grossRevenueUsd + amountUsd,
		);
		financeRollups[index]!.netRevenueUsd = roundCurrency(
			financeRollups[index]!.netRevenueUsd + amountUsd,
		);
	}

	for (const rollup of financeRollups) {
		const dayEndExclusive = new Date(`${rollup.date}T00:00:00.000Z`);
		dayEndExclusive.setUTCDate(dayEndExclusive.getUTCDate() + 1);
		rollup.activeUnlocks = historicalSliceEntitlements.filter((entitlement) =>
			isEntitlementActiveAt(entitlement, dayEndExclusive),
		).length;
	}

	const contentRollups = new Map<
		string,
		{
			paywallViews: number;
			paidUnlocks: number;
			revenueUsd: number;
		}
	>();
	const rollupTitles = new Map<string, string>();

	for (const event of analytics) {
		if (!event.contentId) continue;
		const rollupKey = analyticsRollupKey(event);
		if (shouldUseAnalyticsContentTitleForRollup(event, rollupKey)) {
			rollupTitles.set(rollupKey, event.metadata!.contentTitle!);
		}
		const current = contentRollups.get(rollupKey) ?? {
			paywallViews: 0,
			paidUnlocks: 0,
			revenueUsd: 0,
		};
		if (event.type === "paywall_viewed") {
			current.paywallViews += 1;
		}
		contentRollups.set(rollupKey, current);
	}

	for (const entitlement of paidEntitlements) {
		const rollupKey = contentRollupKey(entitlement);
		const current = contentRollups.get(rollupKey) ?? {
			paywallViews: 0,
			paidUnlocks: 0,
			revenueUsd: 0,
		};
		current.paidUnlocks += 1;
		current.revenueUsd = roundCurrency(current.revenueUsd + entitlement.amountUsd);
		contentRollups.set(rollupKey, current);
	}

	for (const event of revenueProjectionReconciliation.unmatchedSuccessfulPayments) {
		const amountUsd = Math.max(event.amountUsd ?? 0, 0);
		if (amountUsd <= 0) continue;

		const rollupKey = analyticsRollupKey(event);
		if (shouldUseAnalyticsContentTitleForRollup(event, rollupKey)) {
			rollupTitles.set(rollupKey, event.metadata!.contentTitle!);
		}
		const current = contentRollups.get(rollupKey) ?? {
			paywallViews: 0,
			paidUnlocks: 0,
			revenueUsd: 0,
		};
		current.revenueUsd = roundCurrency(current.revenueUsd + amountUsd);
		contentRollups.set(rollupKey, current);
	}

	const contentPerformanceRows = Array.from(contentRollups.entries())
		.map(([rollupKey, current]) => {
			const rule = resolveRuleForRollupKey(rollupKey, ruleByScope);
			return {
				title: rollupTitles.get(rollupKey) ?? titleFromRollupKey(rollupKey),
				model: rule?.model ?? "unknown",
				paywallViews: current.paywallViews,
				paidUnlocks: current.paidUnlocks,
				conversionRate: ratio(current.paidUnlocks, current.paywallViews),
				revenueUsd: current.revenueUsd,
			};
		})
		.filter((row) => row.paywallViews > 0 || row.revenueUsd > 0 || row.paidUnlocks > 0)
		.sort(
			(left, right) =>
				right.revenueUsd - left.revenueUsd ||
				right.paidUnlocks - left.paidUnlocks ||
				right.paywallViews - left.paywallViews,
		);
	const topContent = contentPerformanceRows.slice(0, 6);
	currentWindow.slice.monetisingContentCount = contentPerformanceRows.filter(
		(row) => row.revenueUsd > 0 || row.paidUnlocks > 0,
	).length;

	const subjectToReaderId = buildSubjectToReaderIdIndex(input.readers);
	const stripeEntitlements = paidEntitlements.filter((entitlement) => entitlement.source === "stripe");
	const x402Entitlements = paidEntitlements.filter((entitlement) => entitlement.source === "x402");
	const subjectCounts = new Map<string, number>();
	for (const entitlement of paidEntitlements) {
		const canonicalSubjectId = canonicalReaderIdForSubject(
			entitlement.subjectId,
			subjectToReaderId,
		);
		subjectCounts.set(canonicalSubjectId, (subjectCounts.get(canonicalSubjectId) ?? 0) + 1);
	}
	const repeatBuyerCount = Array.from(subjectCounts.values()).filter((count) => count > 1).length;
	const oneTimeBuyerCount = Array.from(subjectCounts.values()).filter((count) => count === 1).length;
	const priorPaidSubjectCounts = new Map<string, number>();
	const historicalPaidSubjectCounts = new Map<string, number>();
	for (const entitlement of historicalEntitlements) {
		if (entitlement.status !== "active") continue;
		if (!matchesPaymentMethod(entitlement.source, input.paymentMethod)) continue;
		if (!matchesCollection(entitlementCollection(entitlement), collection)) continue;
		if (!matchesAccessModel(resolveEntitlementModel(entitlement, ruleByScope), accessModel)) continue;

		const canonicalSubjectId = canonicalReaderIdForSubject(
			entitlement.subjectId,
			subjectToReaderId,
		);
		historicalPaidSubjectCounts.set(
			canonicalSubjectId,
			(historicalPaidSubjectCounts.get(canonicalSubjectId) ?? 0) + 1,
		);
	}
	for (const entitlement of historicalEntitlements) {
		if (entitlement.status !== "active") continue;
		if (!matchesPaymentMethod(entitlement.source, input.paymentMethod)) continue;
		if (!matchesCollection(entitlementCollection(entitlement), collection)) continue;
		if (!matchesAccessModel(resolveEntitlementModel(entitlement, ruleByScope), accessModel)) continue;
		if (new Date(entitlement.createdAt).getTime() >= windowStart.getTime()) continue;

		const canonicalSubjectId = canonicalReaderIdForSubject(
			entitlement.subjectId,
			subjectToReaderId,
		);
		priorPaidSubjectCounts.set(
			canonicalSubjectId,
			(priorPaidSubjectCounts.get(canonicalSubjectId) ?? 0) + 1,
		);
	}
	const returningBuyerIds = new Set(
		Array.from(subjectCounts.keys()).filter((subjectId) => (priorPaidSubjectCounts.get(subjectId) ?? 0) > 0),
	);
	const newBuyerIds = new Set(
		Array.from(subjectCounts.keys()).filter((subjectId) => !returningBuyerIds.has(subjectId)),
	);
	const revenueForBuyerGroup = (buyerIds: Set<string>) =>
		roundCurrency(
			paidEntitlements
				.filter((entitlement) =>
					buyerIds.has(canonicalReaderIdForSubject(entitlement.subjectId, subjectToReaderId)),
				)
				.reduce((total, entitlement) => total + entitlement.amountUsd, 0),
		);
	const provisionalRevenueByMethod = new Map<"stripe" | "x402", number>([
		["stripe", 0],
		["x402", 0],
	]);
	for (const event of reconciliation.unmatchedSuccessfulPayments) {
		if (event.method !== "stripe" && event.method !== "x402") continue;
		provisionalRevenueByMethod.set(
			event.method,
			roundCurrency(
				(provisionalRevenueByMethod.get(event.method) ?? 0) + Math.max(event.amountUsd ?? 0, 0),
			),
		);
	}

	const stripeReaderIds = new Set(
		stripeEntitlements.map((entitlement) =>
			canonicalReaderIdForSubject(entitlement.subjectId, subjectToReaderId),
		),
	);
	const x402ReaderIds = new Set(
		x402Entitlements.map((entitlement) =>
			canonicalReaderIdForSubject(entitlement.subjectId, subjectToReaderId),
		),
	);

	const segments: BusinessDashboardSegmentRow[] = [
		{
			segment: "Stripe readers",
			readers: stripeReaderIds.size,
			revenueUsd: roundCurrency(
				stripeEntitlements.reduce((total, entitlement) => total + entitlement.amountUsd, 0) +
					(provisionalRevenueByMethod.get("stripe") ?? 0),
			),
			shareOfPayingReaders: ratio(stripeReaderIds.size, payingReaders),
		},
		{
			segment: "x402 readers",
			readers: x402ReaderIds.size,
			revenueUsd: roundCurrency(
				x402Entitlements.reduce((total, entitlement) => total + entitlement.amountUsd, 0) +
					(provisionalRevenueByMethod.get("x402") ?? 0),
			),
			shareOfPayingReaders: ratio(x402ReaderIds.size, payingReaders),
		},
		{
			segment: "Repeat buyers",
			readers: repeatBuyerCount,
			revenueUsd: roundCurrency(
				paidEntitlements
					.filter((entitlement) => {
						const canonicalSubjectId = canonicalReaderIdForSubject(
							entitlement.subjectId,
							subjectToReaderId,
						);
						return (subjectCounts.get(canonicalSubjectId) ?? 0) > 1;
					})
					.reduce((total, entitlement) => total + entitlement.amountUsd, 0),
			),
			shareOfPayingReaders: ratio(repeatBuyerCount, payingReaders),
		},
		{
			segment: "Returning buyers",
			readers: returningBuyerIds.size,
			revenueUsd: revenueForBuyerGroup(returningBuyerIds),
			shareOfPayingReaders: ratio(returningBuyerIds.size, payingReaders),
		},
		{
			segment: "New buyers",
			readers: newBuyerIds.size,
			revenueUsd: revenueForBuyerGroup(newBuyerIds),
			shareOfPayingReaders: ratio(newBuyerIds.size, payingReaders),
		},
		{
			segment: "One-time buyers",
			readers: oneTimeBuyerCount,
			revenueUsd: roundCurrency(
				paidEntitlements
					.filter((entitlement) => {
						const canonicalSubjectId = canonicalReaderIdForSubject(
							entitlement.subjectId,
							subjectToReaderId,
						);
						return (subjectCounts.get(canonicalSubjectId) ?? 0) === 1;
					})
					.reduce((total, entitlement) => total + entitlement.amountUsd, 0),
			),
			shareOfPayingReaders: ratio(oneTimeBuyerCount, payingReaders),
		},
	].filter((segment) => segment.readers > 0 || segment.revenueUsd > 0);

	const paymentMix = buildPaymentMix({
		reconciliation,
		paymentMethod: input.paymentMethod,
	});

	const hasPaywallViews = paywallViews > 0;
	const hasStripeCheckoutStarts = stripeCheckoutStarts > 0;
	const hasX402PaymentRequests = x402PaymentRequests > 0;
	const hasWebhookVisibility = dedupedStripeWebhookCompletions.length > 0;
	const hasRevenueReconciliation =
		reconciliation.unmatchedSuccessfulPaymentCount === 0 &&
		reconciliation.unmatchedEntitlementCount === 0;
	const hasPartialCoverage =
		!hasPaywallViews ||
		(input.paymentMethod !== "x402" && !hasStripeCheckoutStarts) ||
		(input.paymentMethod !== "stripe" && !hasX402PaymentRequests) ||
		(input.paymentMethod !== "x402" && !hasWebhookVisibility) ||
		!hasRevenueReconciliation;

	const entitlementLatencySamples = [
		...pairLatencySamples({
			starts: analytics.filter((event) => event.type === "stripe_checkout_started"),
			completions: stripeEntitlements,
		}),
		...pairLatencySamples({
			starts: analytics.filter((event) => event.type === "x402_payment_required"),
			completions: x402Entitlements,
		}),
	];
	const webhookLatencySamples = pairLatencySamples({
		starts: analytics.filter((event) => event.type === "stripe_checkout_started"),
		completions: dedupedStripeWebhookCompletions,
	});

	const repeatHistoricalBuyerRate = calculateMultiPurchaseRate(historicalPaidSubjectCounts, 2);
	const tripleHistoricalBuyerRate = calculateMultiPurchaseRate(historicalPaidSubjectCounts, 3);

	const opportunities: string[] = [];
	const stripeStartRate = ratio(stripeCheckoutStarts, paywallViews);
	const stripeRate = ratio(stripePaidEvents, stripeCheckoutStarts);
	const x402ChallengeRate = ratio(x402PaymentRequests, paywallViews);
	const x402Rate = ratio(x402SettledEvents, x402PaymentRequests);
	const paywallToPaymentRate = ratio(successfulPayments, paywallViews);
	if (
		x402ChallengeRate !== null &&
		x402ChallengeRate > 0 &&
		x402SettledEvents === 0
	) {
		opportunities.push(
			`${x402ChallengeRate}% of paywall views are reaching an x402 challenge in this window, but no settled x402 payments have landed yet. Complete the paid replay to verify live entitlement persistence before scaling this rail.`,
		);
	}
	if (
		stripeStartRate !== null &&
		stripeStartRate > 0 &&
		stripePaidEvents === 0
	) {
		opportunities.push(
			`${stripeStartRate}% of paywall views are reaching Stripe Checkout in this window, but no paid Stripe events have landed yet. Finish a live Checkout pass before treating the card rail as launch-ready.`,
		);
	}
	if (stripeRate !== null && stripeRate < 100) {
		opportunities.push(
			`Stripe checkout completion is ${stripeRate}%. Tighten the card CTA and return-page handling before scaling more traffic.`,
		);
	}
	const stripeWebhookShare = ratio(stripeWebhookPaidEvents, stripePaidEvents);
	if (stripeWebhookShare !== null && stripeWebhookShare < 50) {
		opportunities.push(
			`Only ${stripeWebhookShare}% of Stripe paid events were finalized by webhook in this window. Keep validating the signed webhook path before relying on return-page finalization in production.`,
		);
	}
	if (x402Rate !== null && x402Rate < 100) {
		opportunities.push(
			`x402 settlement completion is ${x402Rate}%. The replay path is wired, but it still needs real payer credentials to validate the live flow.`,
		);
	}
	if (!hasRevenueReconciliation) {
		if (reconciliation.unmatchedSuccessfulPaymentCount > 0) {
			opportunities.push(
				`${reconciliation.unmatchedSuccessfulPaymentCount} successful payment event${reconciliation.unmatchedSuccessfulPaymentCount === 1 ? "" : "s"} did not reconcile to an active entitlement in this window. Inspect checkout finalization and webhook persistence before trusting the topline.`,
			);
		}
		if (reconciliation.unmatchedEntitlementCount > 0) {
			opportunities.push(
				`${reconciliation.unmatchedEntitlementCount} active entitlement${reconciliation.unmatchedEntitlementCount === 1 ? "" : "s"} landed without matching paid-event telemetry in this slice. Backfill or tighten analytics emission before leaning on funnel conversion.`,
			);
		}
	}
	if (topContent[0]) {
		if (topContent[0].revenueUsd > 0 || topContent[0].paidUnlocks > 0) {
			opportunities.push(
				`${topContent[0].title} is the top monetising content in this window. Reuse its paywall pattern on the next protected post.`,
			);
		} else if (topContent[0].paywallViews > 0) {
			opportunities.push(
				`${topContent[0].title} is drawing the strongest live paywall interest in this window. Prioritise its checkout instrumentation before scaling the next protected post.`,
			);
		}
	}
	if (opportunities.length === 0) {
		opportunities.push(
			"Revenue is live, but this window still needs more instrumented paywall and payment traffic before broader optimisation calls become reliable.",
		);
	}
	if (median(entitlementLatencySamples) !== null) {
		opportunities.push(
			`Median time from checkout challenge to entitlement is ${median(entitlementLatencySamples)}s. Keep return and fulfillment handling lean while traffic is still low enough to inspect manually.`,
		);
	}

	return {
		generatedAt: now.toISOString(),
		windowLabel: `Last ${input.windowDays} days`,
		dataSourceLabel: "Live rollups from EmDash Memberships entitlements, readers, and analytics events",
		filters: {
			windowDays: input.windowDays,
			paymentMethod: input.paymentMethod,
			accessModel,
			collection,
		},
		recommendedSlices,
		availableWindowOptions,
		availablePaymentMethodOptions,
		availableAccessModels,
		availableAccessModelOptions,
		availableCollections,
		availableCollectionOptions,
		coverage: {
			status: hasPartialCoverage ? "partial" : "decision-grade",
			hasPaywallViews,
			hasStripeCheckoutStarts,
			hasX402PaymentRequests,
			hasWebhookVisibility,
			hasRevenueReconciliation,
			notes: buildCoverageNotes({
				hasPaywallViews,
				hasStripeCheckoutStarts,
				hasX402PaymentRequests,
				hasWebhookVisibility,
				hasRevenueReconciliation,
			}),
		},
		slice: {
			paywallViews,
			stripeCheckoutStarts,
			stripePaidEvents,
			stripeReturnPaidEvents,
			stripeWebhookPaidEvents,
			x402PaymentRequests,
			x402SettledEvents,
			successfulPayments,
			observedSignalCount: analytics.length + entitlements.length,
			reconciledUnlocks: reconciliation.matchedPairCount,
			unreconciledSuccessfulPayments: reconciliation.unmatchedSuccessfulPaymentCount,
			unreconciledSuccessfulPaymentRevenueUsd: roundCurrency(
				reconciliation.unmatchedSuccessfulPayments.reduce(
					(total, event) => total + Math.max(event.amountUsd ?? 0, 0),
					0,
				),
			),
			unreconciledEntitlements: reconciliation.unmatchedEntitlementCount,
			monetisingContentCount: currentWindow.slice.monetisingContentCount,
			activePaymentMethodCount: availablePaymentMethodOptions.filter(
				(option) => option.activityCount > 0,
			).length,
			activeAccessModelCount: availableAccessModelOptions.filter(
				(option) => option.activityCount > 0,
			).length,
			activeCollectionCount: availableCollectionOptions.filter(
				(option) => option.activityCount > 0,
			).length,
			observedSignalShare: ratio(
				currentWindow.slice.observedSignalCount,
				benchmarkWindow.slice.observedSignalCount,
			),
			successfulPaymentShare: ratio(
				currentWindow.slice.successfulPayments,
				benchmarkWindow.slice.successfulPayments,
			),
			revenueShare: ratio(
				currentWindow.summary.grossRevenueUsd,
				benchmarkWindow.summary.grossRevenueUsd,
			),
		},
		summary: {
			grossRevenueUsd,
			netRevenueUsd,
			paidUnlocks,
			payingReaders,
			unlockConversionRate,
			repeatBuyerRate,
			averageRevenuePerBuyerUsd,
			dayPassShare,
		},
		comparison: {
			previousWindowLabel: `Previous ${input.windowDays} days`,
			previousSummary: previousWindow.summary,
			delta: {
				grossRevenueUsd: roundCurrency(
					currentWindow.summary.grossRevenueUsd - previousWindow.summary.grossRevenueUsd,
				),
				paidUnlocks: currentWindow.summary.paidUnlocks - previousWindow.summary.paidUnlocks,
				payingReaders: currentWindow.summary.payingReaders - previousWindow.summary.payingReaders,
				unlockConversionRate:
					currentWindow.summary.unlockConversionRate === null ||
					previousWindow.summary.unlockConversionRate === null
						? null
						: roundPercent(
								currentWindow.summary.unlockConversionRate -
									previousWindow.summary.unlockConversionRate,
							),
			},
		},
		revenueSeries,
		unlockSeries,
		funnel:
			input.paymentMethod === "stripe"
				? [
						{ stage: "Paywall views", value: paywallViews },
						{ stage: "Stripe starts", value: stripeCheckoutStarts },
						{ stage: "Stripe paid", value: stripePaidEvents },
						{ stage: "Paid unlocks", value: stripeEntitlements.length },
					]
				: input.paymentMethod === "x402"
					? [
							{ stage: "Paywall views", value: paywallViews },
							{ stage: "x402 challenges", value: x402PaymentRequests },
							{ stage: "x402 settled", value: x402SettledEvents },
							{ stage: "Paid unlocks", value: x402Entitlements.length },
						]
					: [
							{ stage: "Paywall views", value: paywallViews },
							{ stage: "Stripe starts", value: stripeCheckoutStarts },
							{ stage: "x402 challenges", value: x402PaymentRequests },
							{ stage: "Successful payments", value: successfulPayments },
							{ stage: "Paid unlocks", value: paidUnlocks },
						],
		paymentMix,
		retentionMeters: [
			{
				label: "Repeat buyers",
				value: repeatBuyerRate ?? 0,
				max: 100,
				customValue: repeatBuyerRate === null ? "N/A" : `${repeatBuyerRate}%`,
			},
			{
				label: "Returning buyers",
				value: ratio(returningBuyerIds.size, payingReaders) ?? 0,
				max: 100,
				customValue:
					payingReaders === 0
						? "N/A"
						: `${ratio(returningBuyerIds.size, payingReaders) ?? 0}%`,
			},
			{
				label: "3+ historical buyers",
				value: tripleHistoricalBuyerRate,
				max: 100,
				customValue:
					historicalPaidSubjectCounts.size === 0 ? "N/A" : `${tripleHistoricalBuyerRate}%`,
			},
		],
		topContent,
		segments,
		financeRollups: financeRollups
			.filter(
				(row) =>
					row.paywallViews > 0 ||
					row.stripeCheckoutStarts > 0 ||
					row.stripePaidEvents > 0 ||
					row.stripeWebhookPaidEvents > 0 ||
					row.x402PaymentRequests > 0 ||
					row.x402SettledEvents > 0 ||
					row.grossRevenueUsd > 0 ||
					row.refundedRevenueUsd > 0 ||
					row.activeUnlocks > 0 ||
					row.refundedUnlocks > 0 ||
					row.successfulPayments > 0,
			)
			.reverse()
			.slice(0, 7),
		operations: {
			stripeCheckoutStartRate: stripeStartRate,
			stripeCheckoutSuccessRate: stripeRate,
			stripeWebhookShare,
			x402ChallengeRate,
			x402SettlementSuccessRate: x402Rate,
			paywallToPaymentRate,
			refundRate: ratio(
				entitlements.filter((entitlement) => entitlement.status === "refunded").length,
				entitlements.length,
			),
			medianTimeToEntitlementSeconds: median(entitlementLatencySamples),
			webhookLatencySeconds: median(webhookLatencySamples),
		},
		opportunities,
	};
}
