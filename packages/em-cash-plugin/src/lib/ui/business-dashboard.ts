import { blocks, elements } from "@emdash-cms/blocks";
import { formatMoney } from "../money.js";
import type { BlockResponse } from "../types.js";
import type {
	BusinessDashboardData,
	BusinessDashboardFilters,
	BusinessDashboardRecommendedSlice,
} from "../services/business-dashboard.js";
import { BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION } from "../services/business-dashboard.js";
import type { RuleModel } from "../types.js";

/** Builders take the currency as an optional input, defaulting to dollars. */
const DEFAULT_DASHBOARD_CURRENCY = "usd";

function percent(value: number): string {
	return `${value.toFixed(1)}%`;
}

function maybePercent(value: number | null): string {
	return value === null ? "N/A" : percent(value);
}

function buyerMetricCurrency(input: {
	value: number;
	payingReaders: number;
	unreconciledSuccessfulPayments: number;
	currency: string;
}): string {
	if (input.unreconciledSuccessfulPayments > 0) return "Pending reconciliation";
	if (input.payingReaders > 0) return formatMoney(input.value, input.currency);
	return formatMoney(0, input.currency);
}

function maybeSeconds(value: number | null): string {
	return value === null ? "Not yet observed" : `${value.toFixed(1)}s`;
}

function describeSliceShareBreakdown(input: {
	observedSignalShare: number | null;
	successfulPaymentShare: number | null;
	revenueShare: number | null;
}): string {
	const metrics: string[] = [];
	if (input.observedSignalShare !== null) {
		metrics.push(`${percent(input.observedSignalShare)} of observed records`);
	}
	if (input.successfulPaymentShare !== null) {
		metrics.push(`${percent(input.successfulPaymentShare)} of successful payments`);
	}
	if (input.revenueShare !== null) {
		metrics.push(`${percent(input.revenueShare)} of gross revenue`);
	}

	if (metrics.length === 0) return "a narrow share of the live window";
	if (metrics.length === 1) return metrics[0]!;
	if (metrics.length === 2) return `${metrics[0]} and ${metrics[1]}`;
	return `${metrics[0]}, ${metrics[1]}, and ${metrics[2]}`;
}

function signedCurrency(value: number, currency: string): string {
	if (value === 0) return formatMoney(0, currency);
	return `${value > 0 ? "+" : "-"}${formatMoney(Math.abs(value), currency)}`;
}

function signedNumber(value: number): string {
	if (value === 0) return "0";
	return `${value > 0 ? "+" : ""}${value}`;
}

function signedPercentagePoints(value: number | null): string {
	if (value === null) return "N/A";
	if (value === 0) return "0.0 pts";
	return `${value > 0 ? "+" : ""}${value.toFixed(1)} pts`;
}

function titleize(value: string): string {
	if (value === BUSINESS_DASHBOARD_SITE_WIDE_COLLECTION) return "Site-wide";
	return value
		.split(/[-_]/)
		.filter(Boolean)
		.map((part) => part[0]?.toUpperCase() + part.slice(1))
		.join(" ");
}

function formatAccessModelLabel(value: "all" | RuleModel): string {
	if (value === "all") return "All access models";
	switch (value) {
		case "reader-access": return "Reader access";
		case "per-article":
			return "Per article";
		case "per-article-expiring":
			return "Expiring article";
		case "day-pass":
			return "Day pass";
		case "metered-free":
			return "Metered free";
		case "subscription":
			return "Membership";
		case "free":
			return "Free membership";
	}
}

function formatCollectionLabel(value: "all" | string): string {
	return value === "all" ? "All collections" : titleize(value);
}

function buildSelectOptions<Value extends string>(input: {
	options: Array<{ value: Value; activityCount: number }>;
	selectedValue: "all" | Value;
	formatLabel: (value: Value) => string;
	allLabel: string;
}): Array<{ label: string; value: "all" | Value }> {
	const rankedOptions = sortByActivityCount(input.options).map((option) => ({
		label:
			option.activityCount > 0
				? `${input.formatLabel(option.value)} (${formatActivityCount(option.activityCount)})`
				: `${input.formatLabel(option.value)} (0 live signals)`,
		value: option.value,
	}));

	const allActivityCount = totalActivityCount(input.options);

	return [
		{
			label:
				allActivityCount > 0
					? `${input.allLabel} (${formatActivityCount(allActivityCount)})`
					: input.allLabel,
			value: "all",
		},
		...rankedOptions,
	];
}

function formatActivityCount(value: number): string {
	return `${value} live signal${value === 1 ? "" : "s"}`;
}

function formatMatchedSignalLabel(value: number): string {
	return `${formatActivityCount(value)} matched`;
}

function withActivityCountLabel(label: string, activityCount: number | null | undefined): string {
	if (activityCount == null || activityCount <= 0) return label;
	return `${label} (${formatActivityCount(activityCount)})`;
}

function totalActivityCount<Value extends string | number>(
	options: Array<{ value: Value; activityCount: number }>,
): number {
	return options.reduce((total, option) => total + Math.max(option.activityCount, 0), 0);
}

function selectedActivityCount<Value extends string | number>(input: {
	options: Array<{ value: Value; activityCount: number }>;
	selectedValue: "all" | Value;
}): number {
	if (input.selectedValue === "all") {
		return totalActivityCount(input.options);
	}

	return (
		input.options.find((option) => option.value === input.selectedValue)?.activityCount ?? 0
	);
}

function describeSelectedActivity<Value extends string | number>(input: {
	options: Array<{ value: Value; activityCount: number }>;
	selectedValue: "all" | Value;
	allLabel: string;
}): string {
	const count = selectedActivityCount(input);
	if (input.selectedValue === "all") {
		return `${formatActivityCount(count)} across ${input.allLabel}`;
	}

	return formatActivityCount(count);
}

function formatWindowLabel(windowDays: BusinessDashboardFilters["windowDays"]): string {
	return `Last ${windowDays} days`;
}

function formatWindowOptionLabel(
	windowDays: BusinessDashboardFilters["windowDays"],
	options?: BusinessDashboardData["availableWindowOptions"],
): string {
	const base = `${windowDays} days`;
	const count = options?.find((option) => option.value === windowDays)?.activityCount;
	if (count === undefined || count <= 0) return base;
	return `${base} (${formatActivityCount(count)})`;
}

function buildWindowOptions(input: {
	options?: BusinessDashboardData["availableWindowOptions"];
	selectedValue: BusinessDashboardFilters["windowDays"];
}): Array<{ label: string; value: string }> {
	const options = input.options ?? [];
	return ([7, 30, 90] as const).map((windowDays) => {
		const count = options.find((option) => option.value === windowDays)?.activityCount ?? 0;
		const shouldShowCount = count > 0 || input.selectedValue === windowDays;
		return {
			label: shouldShowCount
				? `${windowDays} days (${formatActivityCount(count)})`
				: `${windowDays} days`,
			value: String(windowDays),
		};
	});
}

function activeFilterSegments(filters: BusinessDashboardFilters): string[] {
	const segments: string[] = [];
	if (filters.paymentMethod !== "all") {
		segments.push(`Payment: ${formatPaymentMethodLabel(filters.paymentMethod)}`);
	}
	if (filters.accessModel !== "all") {
		segments.push(`Model: ${formatAccessModelLabel(filters.accessModel)}`);
	}
	if (filters.collection !== "all") {
		segments.push(`Collection: ${formatCollectionLabel(filters.collection)}`);
	}
	if (filters.windowDays !== 30) {
		segments.push(`Window: ${formatWindowLabel(filters.windowDays)}`);
	}
	return segments;
}

function describeActiveFilterState(filters: BusinessDashboardFilters): {
	status: string;
	summary: string;
} {
	const segments = activeFilterSegments(filters);
	if (segments.length === 0) {
		return {
			status: "Default view",
			summary: "No filters narrowed beyond the baseline 30-day all-traffic view.",
		};
	}

	return {
		status: `${segments.length} active filter${segments.length === 1 ? "" : "s"}`,
		summary: segments.join(" · "),
	};
}

function describeFilterFocusBanner(input: {
	filters: BusinessDashboardFilters;
	currentSliceLabel: string;
	hasMatchingLiveActivity: boolean;
	observedSignalCount: number;
	successfulPayments: number;
	observedSignalShare: number | null;
	windowLabel: string;
}): {
	title: string;
	description: string;
	variant: "default" | "alert";
	sliceLabel: string;
} {
	const filterState = describeActiveFilterState(input.filters);
	const hasActiveFilters =
		input.filters.windowDays !== 30 ||
		input.filters.paymentMethod !== "all" ||
		input.filters.accessModel !== "all" ||
		input.filters.collection !== "all";

	if (!hasActiveFilters) {
		return {
			title: `Baseline slice: ${input.currentSliceLabel}`,
			description: `${input.windowLabel} baseline with ${input.observedSignalCount} live record${input.observedSignalCount === 1 ? "" : "s"} and ${input.successfulPayments} successful payment${input.successfulPayments === 1 ? "" : "s"} observed.`,
			variant: "default",
			sliceLabel: "Current slice",
		};
	}

	const coverageSummary = input.hasMatchingLiveActivity
		? `${input.observedSignalCount} live record${input.observedSignalCount === 1 ? "" : "s"} · ${input.successfulPayments} successful payment${input.successfulPayments === 1 ? "" : "s"}${input.observedSignalShare === null ? "" : ` · ${percent(input.observedSignalShare)} of observed records`}`
		: `0 live records · 0 successful payments in ${input.windowLabel.toLowerCase()}`;

	return {
		title: `Focused slice: ${input.currentSliceLabel}`,
		description: `${filterState.status}. ${filterState.summary}. ${coverageSummary}${input.hasMatchingLiveActivity ? "." : ". Reset to baseline or jump to a live slice shortcut."}`,
		variant: input.hasMatchingLiveActivity ? "default" : "alert",
		sliceLabel: "Focused slice",
	};
}

function buildFocusedFilterSummaryFields(data: BusinessDashboardData): Array<{
	label: string;
	value: string;
}> {
	const selectedWindowLabel = formatWindowOptionLabel(
		data.filters.windowDays,
		data.availableWindowOptions,
	);
	const selectedWindowActivity = selectedActivityCount({
		options: data.availableWindowOptions,
		selectedValue: data.filters.windowDays,
	});
	const selectedPaymentActivity = selectedActivityCount({
		options: data.availablePaymentMethodOptions,
		selectedValue: data.filters.paymentMethod,
	});
	const selectedAccessModelActivity = selectedActivityCount({
		options: data.availableAccessModelOptions,
		selectedValue: data.filters.accessModel,
	});
	const selectedCollectionActivity = selectedActivityCount({
		options: data.availableCollectionOptions,
		selectedValue: data.filters.collection,
	});

	return [
		{
			label: "Matched live signals",
			value: formatActivityCount(data.slice.observedSignalCount),
		},
		{
			label: "Focused window",
			value:
				selectedWindowActivity > 0
					? selectedWindowLabel
					: formatWindowLabel(data.filters.windowDays),
		},
		{
			label: "Focused payment rail",
			value: withActivityCountLabel(
				formatPaymentMethodLabel(data.filters.paymentMethod),
				selectedPaymentActivity,
			),
		},
		{
			label: "Focused access model",
			value: withActivityCountLabel(
				formatAccessModelLabel(data.filters.accessModel),
				selectedAccessModelActivity,
			),
		},
		{
			label: "Focused collection",
			value: withActivityCountLabel(
				formatCollectionLabel(data.filters.collection),
				selectedCollectionActivity,
			),
		},
	];
}

function hasRailConfirmedActivity(data: BusinessDashboardData): boolean {
	if (data.summary.grossRevenueUsd > 0 || data.slice.successfulPayments > 0) return true;

	switch (data.filters.paymentMethod) {
		case "stripe":
			return (
				data.slice.stripeCheckoutStarts > 0 ||
				data.slice.stripePaidEvents > 0 ||
				data.slice.stripeWebhookPaidEvents > 0
			);
		case "x402":
			return data.slice.x402PaymentRequests > 0 || data.slice.x402SettledEvents > 0;
		case "all":
			return data.slice.stripeCheckoutStarts > 0 || data.slice.x402PaymentRequests > 0;
	}
}

function describeSignalQuality(data: BusinessDashboardData): {
	label: string;
	description: string;
	variant: "default" | "alert";
} {
	if (data.summary.grossRevenueUsd > 0 || data.slice.successfulPayments > 0) {
		return {
			label: "Revenue-confirmed",
			description:
				"Successful payments and entitlement outcomes are present in this slice, so funnel and revenue metrics are grounded in live commercial activity.",
			variant: "default",
		};
	}

	if (hasRailConfirmedActivity(data)) {
		return {
			label: "Rail-confirmed",
			description:
				data.filters.paymentMethod === "all"
					? "This slice has live payment-rail intent, but no successful payment has landed yet. Treat it as an in-progress funnel rather than settled revenue."
					: `This slice has live ${data.filters.paymentMethod} intent, but no successful ${data.filters.paymentMethod} payment has landed yet. Treat it as a rail-readiness signal rather than settled revenue.`,
			variant: "default",
		};
	}

	if (data.slice.paywallViews > 0) {
		return {
			label: "Top-of-funnel only",
			description:
				data.filters.paymentMethod === "stripe"
					? "Paywall demand is live, but Stripe has not produced a checkout start or paid event in this slice yet."
					: data.filters.paymentMethod === "x402"
						? "Paywall demand is live, but x402 has not produced a payment challenge or settlement in this slice yet."
						: "Paywall demand is live, but neither Stripe nor x402 has produced rail-confirmed intent in this slice yet.",
			variant: "alert",
		};
	}

	return {
		label: "No live activity",
		description: "No paywall, rail, or revenue signals are present in this slice yet.",
		variant: "alert",
	};
}

function describeBuyerMetricCoverage(data: BusinessDashboardData): {
	title: string;
	description: string;
	variant: "default" | "alert";
} | null {
	if (data.slice.unreconciledSuccessfulPayments <= 0) return null;

	const paymentLabel =
		data.slice.unreconciledSuccessfulPayments === 1
			? "1 successful payment is"
			: `${data.slice.unreconciledSuccessfulPayments} successful payments are`;

	return {
		title: "Buyer metrics are still a lower bound",
		description: `${paymentLabel} not reconciled to reader identities yet. Paying readers, repeat-buyer rate, audience segments, and average revenue per buyer only reflect identified buyers in this slice.`,
		variant: "alert",
	};
}

function formatObservedOptionList<Value extends string>(input: {
	options: Array<{ value: Value; activityCount: number }>;
	formatLabel: (value: Value) => string;
}): string {
	const observed = sortByActivityCount(input.options).filter((option) => option.activityCount > 0);
	if (observed.length === 0) return "No live signals yet";

	return observed
		.map(
			(option) =>
				`${input.formatLabel(option.value)} (${formatActivityCount(option.activityCount)})`,
		)
		.join(" · ");
}

function sortByActivityCount<Value extends string>(
	options: Array<{ value: Value; activityCount: number }>,
): Array<{ value: Value; activityCount: number }> {
	return [...options].sort(
		(left, right) =>
			right.activityCount - left.activityCount || String(left.value).localeCompare(String(right.value)),
	);
}

function formatPaymentMethodLabel(
	value: "all" | "stripe" | "x402",
	options?: BusinessDashboardData["availablePaymentMethodOptions"],
): string {
	if (value === "all") return "All payment methods";

	const base = value === "stripe" ? "Stripe" : "x402";
	const count = options?.find((option) => option.value === value)?.activityCount;
	return count === undefined ? base : `${base} (${formatActivityCount(count)})`;
}

function formatPaymentMethodFocusLabel(value: "stripe" | "x402"): string {
	return value === "stripe" ? "Stripe" : "x402";
}

function buildPaymentMethodOptions(input: {
	options: BusinessDashboardData["availablePaymentMethodOptions"];
	selectedValue: "all" | "stripe" | "x402";
}): Array<{ label: string; value: "all" | "stripe" | "x402" }> {
	const positiveOptions = sortByActivityCount(
		input.options.filter((option) => option.activityCount > 0),
	).map((option) => ({
		label: formatPaymentMethodLabel(option.value, input.options),
		value: option.value,
	}));
	const selectedOption =
		input.selectedValue === "all"
			? null
			: input.options.find((option) => option.value === input.selectedValue) ?? null;

	if (
		selectedOption &&
		selectedOption.activityCount === 0 &&
		!positiveOptions.some((option) => option.value === selectedOption.value)
	) {
		positiveOptions.push({
			label: `${formatPaymentMethodLabel(selectedOption.value)} (0 live signals)`,
			value: selectedOption.value,
		});
	}

	const allActivityCount = totalActivityCount(input.options);

	return [
		{
			label: allActivityCount > 0 ? `All (${formatActivityCount(allActivityCount)})` : "All",
			value: "all",
		},
		...positiveOptions,
	];
}

function dedupeActionElements<
	Element extends {
		action_id?: string;
		label?: string;
		value?: unknown;
	},
>(elements: Element[]): Element[] {
	const seen = new Set<string>();
	return elements.filter((element) => {
		// Prefer the action destination over the display label so shortcut sets do not
		// offer multiple buttons that land on the same slice.
		const key = JSON.stringify([element.action_id ?? "", element.value ?? null]);
		if (seen.has(key)) return false;
		seen.add(key);
		return true;
	});
}

function topOptionLabel<Value extends string>(input: {
	options: Array<{ value: Value; activityCount: number }>;
	format: (value: Value) => string;
	includeActivityCount?: boolean;
}): string {
	const top = sortByActivityCount(input.options).find((option) => option.activityCount > 0);
	if (!top) return "No alternate live slice yet";
	return input.includeActivityCount === false
		? input.format(top.value)
		: `${input.format(top.value)} (${formatActivityCount(top.activityCount)})`;
}

function topActiveAlternative<Value extends string>(input: {
	options: Array<{ value: Value; activityCount: number }>;
	selectedValue: "all" | Value;
}): { value: Value; activityCount: number } | null {
	return (
		sortByActivityCount(
			input.options.filter(
				(option) => option.value !== input.selectedValue && option.activityCount > 0,
			),
		)[0] ?? null
	);
}

function encodeFilterPreset(input: BusinessDashboardData["filters"]): string {
	return JSON.stringify(input);
}

function sameFilters(left: BusinessDashboardFilters, right: BusinessDashboardFilters): boolean {
	return (
		left.windowDays === right.windowDays &&
		left.paymentMethod === right.paymentMethod &&
		left.accessModel === right.accessModel &&
		left.collection === right.collection
	);
}

function filterShiftScore(input: {
	current: BusinessDashboardFilters;
	target: BusinessDashboardFilters;
}): number {
	let score = 0;
	if (input.current.paymentMethod !== input.target.paymentMethod) score += 1;
	if (input.current.accessModel !== input.target.accessModel) score += 1;
	if (input.current.collection !== input.target.collection) score += 1;
	if (input.current.windowDays !== input.target.windowDays) score += 1;
	return score;
}

function findClosestRecommendedSlice(input: {
	current: BusinessDashboardFilters;
	slices: BusinessDashboardRecommendedSlice[];
}): BusinessDashboardRecommendedSlice | null {
	const candidates = input.slices.filter((slice) => !sameFilters(slice.filters, input.current));
	if (candidates.length === 0) return null;

	return [...candidates].sort((left, right) => {
		const leftScore = filterShiftScore({
			current: input.current,
			target: left.filters,
		});
		const rightScore = filterShiftScore({
			current: input.current,
			target: right.filters,
		});
		return (
			leftScore - rightScore ||
			right.activityCount - left.activityCount ||
			JSON.stringify(left.filters).localeCompare(JSON.stringify(right.filters))
		);
	})[0] ?? null;
}

function formatRecommendedSliceLabel(input: {
	slice: BusinessDashboardRecommendedSlice;
	data: BusinessDashboardData;
}): string {
	const { slice, data } = input;
	return [
		formatPaymentMethodLabel(slice.filters.paymentMethod),
		formatAccessModelLabel(slice.filters.accessModel),
		formatCollectionLabel(slice.filters.collection),
	].join(" · ");
}

function formatRecommendedSliceActionLabel(input: {
	slice: BusinessDashboardRecommendedSlice;
	data: BusinessDashboardData;
}): string {
	const evidenceSuffix =
		input.slice.evidenceSource === "paywall-demand" ? ", demand only" : "";
	return `${formatRecommendedSliceLabel(input)} (${formatActivityCount(input.slice.activityCount)}${evidenceSuffix})`;
}

function formatRecommendedSliceShortcutLabel(input: {
	variant: "compare-busiest" | "compare-closest" | "recover-busiest" | "recover-closest";
	slice: BusinessDashboardRecommendedSlice;
	data: BusinessDashboardData;
	current: BusinessDashboardFilters;
}): string {
	const changeCount = filterShiftScore({
		current: input.current,
		target: input.slice.filters,
	});
	const prefix =
		input.variant === "compare-busiest"
			? "Compare busiest"
			: input.variant === "compare-closest"
				? "Compare closest"
				: input.variant === "recover-busiest"
					? "Recover busiest"
					: "Recover nearest";

	return `${prefix}: ${formatRecommendedSliceLabel(input)} (${changeCount} change${changeCount === 1 ? "" : "s"})`;
}

function formatRecommendedSliceButtonLabel(input: {
	slice: BusinessDashboardRecommendedSlice;
	data: BusinessDashboardData;
}): string {
	return `Focus ${formatRecommendedSliceActionLabel(input)}`;
}

function describeFilterShift(input: {
	current: BusinessDashboardFilters;
	target: BusinessDashboardFilters;
}): string {
	const changes: string[] = [];
	if (input.current.paymentMethod !== input.target.paymentMethod) {
		changes.push(`Payment -> ${formatPaymentMethodLabel(input.target.paymentMethod)}`);
	}
	if (input.current.accessModel !== input.target.accessModel) {
		changes.push(`Model -> ${formatAccessModelLabel(input.target.accessModel)}`);
	}
	if (input.current.collection !== input.target.collection) {
		changes.push(`Collection -> ${formatCollectionLabel(input.target.collection)}`);
	}
	if (input.current.windowDays !== input.target.windowDays) {
		changes.push(`Window -> Last ${input.target.windowDays} days`);
	}

	return changes.length > 0 ? changes.join(" · ") : "Already aligned with the current focus";
}

function formatFilterShiftButtonLabel(input: {
	baseLabel: string;
	current: BusinessDashboardFilters;
	target: BusinessDashboardFilters;
}): string {
	const changeCount = filterShiftScore({
		current: input.current,
		target: input.target,
	});
	if (changeCount <= 0) return input.baseLabel;
	return `${input.baseLabel} (${changeCount} change${changeCount === 1 ? "" : "s"})`;
}

function formatPaymentMethodPivotLabel(input: {
	value: "stripe" | "x402";
	activityCount: number;
	verb?: "Switch" | "Try";
}): string {
	return withActivityCountLabel(
		`${input.verb ?? "Switch"} rail to ${formatPaymentMethodFocusLabel(input.value)}`,
		input.activityCount,
	);
}

function formatAccessModelPivotLabel(input: {
	value: RuleModel;
	activityCount: number;
	verb?: "Switch" | "Try";
}): string {
	return withActivityCountLabel(
		`${input.verb ?? "Switch"} model to ${formatAccessModelLabel(input.value)}`,
		input.activityCount,
	);
}

function formatCollectionPivotLabel(input: {
	value: string;
	activityCount: number;
	verb?: "Switch" | "Try";
}): string {
	return withActivityCountLabel(
		`${input.verb ?? "Switch"} collection to ${formatCollectionLabel(input.value)}`,
		input.activityCount,
	);
}

function formatWindowPivotLabel(input: {
	windowDays: BusinessDashboardFilters["windowDays"];
	options?: BusinessDashboardData["availableWindowOptions"];
	verb?: "Switch" | "Try" | "Use";
}): string {
	return `${input.verb ?? "Switch"} window to ${formatWindowOptionLabel(
		input.windowDays,
		input.options,
	)}`;
}

function recommendedAlternateWindows(input: {
	options: BusinessDashboardData["availableWindowOptions"];
	selectedValue: BusinessDashboardFilters["windowDays"];
	preferPositiveCounts: boolean;
}): BusinessDashboardFilters["windowDays"][] {
	const candidates = ([7, 30, 90] as const)
		.filter((windowDays) => windowDays !== input.selectedValue)
		.map((windowDays) => ({
			windowDays,
			activityCount:
				input.options.find((option) => option.value === windowDays)?.activityCount ?? 0,
		}));

	const ranked = [...candidates].sort(
		(left, right) =>
			right.activityCount - left.activityCount || right.windowDays - left.windowDays,
	);
	const positive = ranked
		.filter((candidate) => candidate.activityCount > 0)
		.map((candidate) => candidate.windowDays);
	if (positive.length > 0) return positive;

	if (input.preferPositiveCounts) {
		return ranked.map((candidate) => candidate.windowDays);
	}

	return candidates.map((candidate) => candidate.windowDays);
}

function buildRecommendedNextMoveBanner(input: {
	data: BusinessDashboardData;
	hasMatchingLiveActivity: boolean;
	currentSliceIsTopRecommended: boolean;
	isNarrowSlice: boolean;
	topRecommendedSlice: BusinessDashboardRecommendedSlice | null;
	topRecommendedSliceShift: string | null;
	closestRecommendedSlice: BusinessDashboardRecommendedSlice | null;
	closestRecommendedSliceShift: string | null;
}): {
	variant: "default" | "alert";
	title: string;
	description: string;
} | null {
	const topSliceLabel = input.topRecommendedSlice
		? formatRecommendedSliceActionLabel({
				slice: {
					...input.topRecommendedSlice,
					filters: {
						...input.topRecommendedSlice.filters,
						windowDays: input.data.filters.windowDays,
					},
				},
				data: input.data,
			})
		: null;
	const closestSliceLabel = input.closestRecommendedSlice
		? formatRecommendedSliceActionLabel({
				slice: {
					...input.closestRecommendedSlice,
					filters: {
						...input.closestRecommendedSlice.filters,
						windowDays: input.data.filters.windowDays,
					},
				},
				data: input.data,
			})
		: null;

	if (!input.hasMatchingLiveActivity) {
		if (closestSliceLabel && input.closestRecommendedSliceShift) {
			return {
				variant: "alert",
				title: "Recommended next move: recover to the nearest live slice",
				description: `This slice is empty. Closest live slice: ${closestSliceLabel}. ${input.closestRecommendedSliceShift}. Apply that recovery first before widening every filter at once.`,
			};
		}

		if (topSliceLabel && input.topRecommendedSliceShift) {
			return {
				variant: "alert",
				title: "Recommended next move: jump to the busiest live slice",
				description: `This slice is empty and no closer live slice is available. Busiest live slice: ${topSliceLabel}. ${input.topRecommendedSliceShift}.`,
			};
		}

		return {
			variant: "alert",
			title: "Recommended next move: widen the observation window",
			description:
				input.data.filters.windowDays === 90
					? "This slice is still empty at 90 days, so the next step is to wait for more traffic or broaden the rail/model/collection focus."
					: "This slice is still empty. Expand to a wider window before assuming the rail or offer is quiet.",
		};
	}

	if (input.isNarrowSlice && closestSliceLabel && input.closestRecommendedSliceShift) {
		return {
			variant: "default",
			title: "Recommended next move: compare against the closest broader live slice",
			description: `This focus is active but narrow. Closest broader live slice: ${closestSliceLabel}. ${input.closestRecommendedSliceShift}. Compare both before making pricing or rollout calls.`,
		};
	}

	if (input.currentSliceIsTopRecommended) {
		return {
			variant: "default",
			title: "Recommended next move: keep this slice as the baseline",
			description:
				"This is already the busiest observed slice in the current window. Use the shortcut buttons for contrast checks, but treat this view as the operating baseline.",
		};
	}

	if (topSliceLabel && input.topRecommendedSliceShift) {
		return {
			variant: "default",
			title: "Recommended next move: compare with the busiest live slice",
			description: `Current filters have live activity, but the busiest slice is ${topSliceLabel}. ${input.topRecommendedSliceShift}. Compare the two before broadening decisions.`,
		};
	}

	return null;
}

function activeFilterButtons(data: BusinessDashboardData) {
	const buttons = [];
	const activeFilterCount = activeFilterSegments(data.filters).length;
	const sliceFilterResetTarget: BusinessDashboardFilters = {
		...data.filters,
		paymentMethod: "all",
		accessModel: "all",
		collection: "all",
	};
	const sliceFilterChangeCount = filterShiftScore({
		current: data.filters,
		target: sliceFilterResetTarget,
	});

	if (activeFilterCount > 0) {
		buttons.push(
			elements.button(
				"business_filter_preset",
				formatFilterShiftButtonLabel({
					baseLabel: "Reset to baseline",
					current: data.filters,
					target: {
						windowDays: 30,
						paymentMethod: "all",
						accessModel: "all",
						collection: "all",
					},
				}),
				{
					style: "primary",
					value: encodeFilterPreset({
						windowDays: 30,
						paymentMethod: "all",
						accessModel: "all",
						collection: "all",
					}),
				},
			),
		);
	}

	if (sliceFilterChangeCount > 0) {
		buttons.push(
			elements.button(
				"business_filter_preset",
				formatFilterShiftButtonLabel({
					baseLabel: "Reset slice filters, keep window",
					current: data.filters,
					target: sliceFilterResetTarget,
				}),
				{
					value: encodeFilterPreset(sliceFilterResetTarget),
				},
			),
		);
	}

	if (data.filters.paymentMethod !== "all") {
		buttons.push(
			elements.button(
				"business_filter_preset",
				withActivityCountLabel(
					`Active payment: ${formatPaymentMethodFocusLabel(data.filters.paymentMethod)}`,
					selectedActivityCount({
						options: data.availablePaymentMethodOptions,
						selectedValue: data.filters.paymentMethod,
					}),
				),
				{
					value: encodeFilterPreset({
						...data.filters,
						paymentMethod: "all",
					}),
				},
			),
		);
	}

	if (data.filters.accessModel !== "all") {
		buttons.push(
			elements.button(
				"business_filter_preset",
				withActivityCountLabel(
					`Active model: ${formatAccessModelLabel(data.filters.accessModel)}`,
					selectedActivityCount({
						options: data.availableAccessModelOptions,
						selectedValue: data.filters.accessModel,
					}),
				),
				{
					value: encodeFilterPreset({
						...data.filters,
						accessModel: "all",
					}),
				},
			),
		);
	}

	if (data.filters.collection !== "all") {
		buttons.push(
			elements.button(
				"business_filter_preset",
				withActivityCountLabel(
					`Active collection: ${formatCollectionLabel(data.filters.collection)}`,
					selectedActivityCount({
						options: data.availableCollectionOptions,
						selectedValue: data.filters.collection,
					}),
				),
				{
					value: encodeFilterPreset({
						...data.filters,
						collection: "all",
					}),
				},
			),
		);
	}

	if (data.filters.windowDays !== 30) {
		buttons.push(
			elements.button(
				"business_filter_preset",
				withActivityCountLabel(
					`Active window: ${formatWindowLabel(data.filters.windowDays)}`,
					selectedActivityCount({
						options: data.availableWindowOptions,
						selectedValue: data.filters.windowDays,
					}),
				),
				{
					value: encodeFilterPreset({
						...data.filters,
						windowDays: 30,
					}),
				},
			),
		);
	}

	return buttons;
}

export function buildBusinessDashboardPage(input: {
	data: BusinessDashboardData;
	/** Lowercase ISO 4217 code the site charges in. Defaults to "usd". */
	currency?: string;
}): BlockResponse {
	const { data } = input;
	const currency = input.currency ?? DEFAULT_DASHBOARD_CURRENCY;
	const money = (value: number) => formatMoney(value, currency);
	const filterState = describeActiveFilterState(data.filters);
	const accessModelLabel = formatAccessModelLabel(data.filters.accessModel);
	const paymentMethodLabel =
		data.filters.paymentMethod === "all"
			? "All payment methods"
			: data.filters.paymentMethod === "stripe"
				? "Stripe only"
				: "x402 only";
	const collectionLabel = formatCollectionLabel(data.filters.collection);
	const currentSliceLabel = `${paymentMethodLabel} · ${accessModelLabel} · ${collectionLabel}`;
	const dataConfidenceLabel =
		data.coverage.status === "partial" ? "Partial coverage" : "Decision-grade for this slice";
	const coverageVariant = data.coverage.status === "decision-grade" ? "default" : "alert";
	const coverageTitle =
		data.coverage.status === "decision-grade"
			? `Decision-grade live rollups for ${paymentMethodLabel.toLowerCase()}`
			: `Partial live rollups for ${paymentMethodLabel.toLowerCase()}`;
	const observedSliceFields =
		data.filters.paymentMethod === "stripe"
			? [
					{ label: "Paywall views", value: data.slice.paywallViews },
					{ label: "Stripe starts", value: data.slice.stripeCheckoutStarts },
					{ label: "Stripe paid", value: data.slice.stripePaidEvents },
					{ label: "Webhook-paid", value: data.slice.stripeWebhookPaidEvents },
				]
			: data.filters.paymentMethod === "x402"
				? [
						{ label: "Paywall views", value: data.slice.paywallViews },
						{ label: "x402 challenges", value: data.slice.x402PaymentRequests },
						{ label: "x402 settled", value: data.slice.x402SettledEvents },
						{ label: "Monetising content", value: data.slice.monetisingContentCount },
					]
				: [
						{ label: "Paywall views", value: data.slice.paywallViews },
						{ label: "Stripe starts", value: data.slice.stripeCheckoutStarts },
						{ label: "x402 challenges", value: data.slice.x402PaymentRequests },
						{
							label: "Successful payments",
							value: data.slice.successfulPayments,
						},
					];
	const hasMatchingLiveActivity =
		observedSliceFields.some((field) => typeof field.value === "number" && field.value > 0) ||
		data.summary.grossRevenueUsd > 0 ||
		data.topContent.length > 0 ||
		data.segments.length > 0;
	const signalQuality = describeSignalQuality(data);
	const filterFocusBanner = describeFilterFocusBanner({
		filters: data.filters,
		currentSliceLabel,
		hasMatchingLiveActivity,
		observedSignalCount: data.slice.observedSignalCount,
		successfulPayments: data.slice.successfulPayments,
		observedSignalShare: data.slice.observedSignalShare,
		windowLabel: formatWindowLabel(data.filters.windowDays),
	});
	const widgetBuyerMetricCoverage = describeBuyerMetricCoverage(data);
	const accessModelOptions = buildSelectOptions({
		options: data.availableAccessModelOptions,
		selectedValue: data.filters.accessModel,
		formatLabel: formatAccessModelLabel,
		allLabel: "All",
	});
	const windowOptions = buildWindowOptions({
		options: data.availableWindowOptions,
		selectedValue: data.filters.windowDays,
	});
	const paymentMethodOptions = buildPaymentMethodOptions({
		options: data.availablePaymentMethodOptions,
		selectedValue: data.filters.paymentMethod,
	});
	const collectionOptions = buildSelectOptions({
		options: data.availableCollectionOptions,
		selectedValue: data.filters.collection,
		formatLabel: formatCollectionLabel,
		allLabel: "All collections",
	});
	const observedAccessModelOptions = data.availableAccessModelOptions.filter(
		(option) => option.activityCount > 0,
	);
	const observedCollectionOptions = data.availableCollectionOptions.filter(
		(option) => option.activityCount > 0,
	);
	const rankedAccessModelOptions = sortByActivityCount(observedAccessModelOptions);
	const rankedCollectionOptions = sortByActivityCount(observedCollectionOptions);
	const hasBroaderAccessModelOptions =
		data.filters.accessModel !== "all" &&
		observedAccessModelOptions.some((option) => option.value !== data.filters.accessModel);
	const hasBroaderCollectionOptions =
		data.filters.collection !== "all" &&
		observedCollectionOptions.some((option) => option.value !== data.filters.collection);
	const hasBroaderPaymentMethodOptions =
		data.filters.paymentMethod !== "all" &&
		data.availablePaymentMethodOptions.some(
			(option) => option.value !== data.filters.paymentMethod && option.activityCount > 0,
		);
	const filterDiagnostics: string[] = [];
	if (!hasMatchingLiveActivity && hasBroaderPaymentMethodOptions) {
		filterDiagnostics.push(
			`Observed payment methods for this access-model and collection slice: ${data.availablePaymentMethodOptions
				.filter((option) => option.activityCount > 0)
				.map((option) =>
					formatPaymentMethodLabel(option.value, data.availablePaymentMethodOptions).toLowerCase(),
				)
				.join(", ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && hasBroaderAccessModelOptions) {
		filterDiagnostics.push(
			`Observed access models for this payment and collection slice: ${observedAccessModelOptions
				.map((option) => formatAccessModelLabel(option.value).toLowerCase())
				.join(", ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && hasBroaderCollectionOptions) {
		filterDiagnostics.push(
			`Observed collections for this payment and access-model slice: ${observedCollectionOptions
				.map((option) => formatCollectionLabel(option.value))
				.join(", ")}.`,
		);
	}
	const suggestedBroaderAccessModels = data.availableAccessModelOptions
		.filter((option) => option.value !== data.filters.accessModel && option.activityCount > 0)
		.sort((left, right) => right.activityCount - left.activityCount)
		.slice(0, 2)
		.map(
			(option) =>
				`${formatAccessModelLabel(option.value)} (${formatActivityCount(option.activityCount)})`,
		);
	const suggestedBroaderCollections = data.availableCollectionOptions
		.filter((option) => option.value !== data.filters.collection && option.activityCount > 0)
		.sort((left, right) => right.activityCount - left.activityCount)
		.slice(0, 2)
		.map(
			(option) =>
				`${formatCollectionLabel(option.value)} (${formatActivityCount(option.activityCount)})`,
		);
	const suggestedBroaderPaymentMethods = data.availablePaymentMethodOptions
		.filter(
			(option) => option.value !== data.filters.paymentMethod && option.activityCount > 0,
		)
		.sort((left, right) => right.activityCount - left.activityCount)
		.map((option) => formatPaymentMethodLabel(option.value, data.availablePaymentMethodOptions));
	let recoveryHighlights: Array<{ label: string; value: string }> = [];
	const topPaymentMethod = sortByActivityCount(data.availablePaymentMethodOptions).find(
		(option) => option.activityCount > 0,
	);
	const topAccessModel = rankedAccessModelOptions[0] ?? null;
	const topCollection = rankedCollectionOptions[0] ?? null;
	const topRecommendedSlice = data.recommendedSlices[0] ?? null;
	const alternateRecommendedSlices = data.recommendedSlices
		.filter((slice) => !sameFilters(slice.filters, data.filters))
		.slice(0, 3);
	const closestRecommendedSlice = findClosestRecommendedSlice({
		current: data.filters,
		slices: data.recommendedSlices,
	});
	const recommendedSliceFields = data.recommendedSlices.slice(0, 3).map((slice, index) => ({
		label:
			index === 0
				? "Top live slice"
				: index === 1
					? "Second live slice"
					: "Third live slice",
		value: formatRecommendedSliceActionLabel({ slice, data }),
	}));
	const recommendedSliceShift =
		topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
			? describeFilterShift({
					current: data.filters,
					target: {
						...topRecommendedSlice.filters,
						windowDays: data.filters.windowDays,
					},
				})
			: null;
	const closestRecommendedSliceShift =
		closestRecommendedSlice && !sameFilters(closestRecommendedSlice.filters, data.filters)
			? describeFilterShift({
					current: data.filters,
					target: {
						...closestRecommendedSlice.filters,
						windowDays: data.filters.windowDays,
					},
				})
			: null;
	const closestSlicePreset =
		closestRecommendedSlice && !sameFilters(closestRecommendedSlice.filters, data.filters)
			? encodeFilterPreset({
					...closestRecommendedSlice.filters,
					windowDays: data.filters.windowDays,
				})
			: null;
	const topRecommendedSlicePreset =
		topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
			? encodeFilterPreset({
					...topRecommendedSlice.filters,
					windowDays: data.filters.windowDays,
				})
			: null;
	const recommendedSliceButtons = dedupeActionElements(
		alternateRecommendedSlices.flatMap((slice) => {
			const preset = encodeFilterPreset({
				...slice.filters,
				windowDays: data.filters.windowDays,
			});
			if (preset === topRecommendedSlicePreset || preset === closestSlicePreset) {
				return [];
			}

			return [
				elements.button(
					"business_filter_preset",
					formatRecommendedSliceButtonLabel({ slice, data }),
					{
						value: preset,
					},
				),
			];
		}),
	);
	const hasActiveFilters =
		data.filters.windowDays !== 30 ||
		data.filters.paymentMethod !== "all" ||
		data.filters.accessModel !== "all" ||
		data.filters.collection !== "all";
	const activeSliceButtons = activeFilterButtons(data);
	const focusedFilterSummaryFields = buildFocusedFilterSummaryFields(data);
	const currentSliceIsTopRecommended =
		topRecommendedSlice !== null && sameFilters(topRecommendedSlice.filters, data.filters);
	const narrowSliceThreshold = 50;
	const isNarrowSlice =
		hasMatchingLiveActivity &&
		hasActiveFilters &&
		!currentSliceIsTopRecommended &&
		[
			data.slice.observedSignalShare,
			data.slice.successfulPaymentShare,
			data.slice.revenueShare,
		].some((value) => value !== null && value < narrowSliceThreshold);
	const narrowSliceDescription = isNarrowSlice
		? `This focus captures ${describeSliceShareBreakdown({
				observedSignalShare: data.slice.observedSignalShare,
				successfulPaymentShare: data.slice.successfulPaymentShare,
				revenueShare: data.slice.revenueShare,
			})} in ${data.windowLabel.toLowerCase()}. Use the live slice shortcuts below before making broader rollout calls.`
		: null;
	const recommendedNextMoveBanner = buildRecommendedNextMoveBanner({
		data,
		hasMatchingLiveActivity,
		currentSliceIsTopRecommended,
		isNarrowSlice,
		topRecommendedSlice,
		topRecommendedSliceShift: recommendedSliceShift,
		closestRecommendedSlice,
		closestRecommendedSliceShift: closestRecommendedSliceShift,
	});
	recoveryHighlights = !hasMatchingLiveActivity
		? [
				{
					label: "Closest live slice",
					value:
						closestRecommendedSlice && closestRecommendedSliceShift
							? `${formatRecommendedSliceActionLabel({
									slice: {
										...closestRecommendedSlice,
										filters: {
											...closestRecommendedSlice.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
								})} · ${closestRecommendedSliceShift}`
							: "No closer live slice yet",
				},
				{
					label: "Best payment recovery",
					value: topOptionLabel({
						options: data.availablePaymentMethodOptions.filter(
							(option) => option.value !== data.filters.paymentMethod,
						),
						format: (value) =>
							formatPaymentMethodLabel(value, data.availablePaymentMethodOptions),
						includeActivityCount: false,
					}),
				},
				{
					label: "Best model recovery",
					value: topOptionLabel({
						options: data.availableAccessModelOptions.filter(
							(option) => option.value !== data.filters.accessModel,
						),
						format: (value) => formatAccessModelLabel(value),
					}),
				},
				{
					label: "Best collection recovery",
					value: topOptionLabel({
						options: data.availableCollectionOptions.filter(
							(option) => option.value !== data.filters.collection,
						),
						format: (value) => formatCollectionLabel(value),
					}),
				},
				{
					label: "Window guidance",
					value:
						data.filters.windowDays === 90
							? "Already using the widest built-in window"
							: "Expand to 90 days before assuming the rail is quiet",
				},
			]
		: [];
	const busiestLiveSlicePreset =
		!hasMatchingLiveActivity && topRecommendedSlice
			? encodeFilterPreset({
					...topRecommendedSlice.filters,
					windowDays: data.filters.windowDays,
				})
			: null;
	const liveSliceHighlights = hasMatchingLiveActivity
		? [
				...(topRecommendedSlice
					? [
							{
								label: currentSliceIsTopRecommended
									? "Current slice standing"
									: "Busiest observed slice",
								value: currentSliceIsTopRecommended
									? `Current slice is the busiest observed one (${formatActivityCount(topRecommendedSlice.activityCount)}).`
									: formatRecommendedSliceActionLabel({
											slice: {
												...topRecommendedSlice,
												filters: {
													...topRecommendedSlice.filters,
													windowDays: data.filters.windowDays,
												},
											},
											data,
										}),
							},
						]
					: []),
				...(topPaymentMethod
					? [
							{
								label: "Busiest rail",
								value: formatPaymentMethodLabel(
									topPaymentMethod.value,
									data.availablePaymentMethodOptions,
								),
							},
						]
					: []),
				...(topAccessModel
					? [
							{
								label: "Busiest model",
								value: `${formatAccessModelLabel(topAccessModel.value)} (${formatActivityCount(topAccessModel.activityCount)})`,
							},
						]
					: []),
				...(topCollection
					? [
							{
								label: "Busiest collection",
								value: `${formatCollectionLabel(topCollection.value)} (${formatActivityCount(topCollection.activityCount)})`,
							},
						]
					: []),
			]
		: [];
	if (!hasMatchingLiveActivity && suggestedBroaderPaymentMethods.length > 0) {
		filterDiagnostics.push(
			`Broaden payment method to ${suggestedBroaderPaymentMethods.join(" or ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && suggestedBroaderAccessModels.length > 0) {
		filterDiagnostics.push(
			`Broaden access model to ${suggestedBroaderAccessModels.join(" or ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && suggestedBroaderCollections.length > 0) {
		filterDiagnostics.push(`Broaden collection to ${suggestedBroaderCollections.join(" or ")}.`);
	}
	const alternateWindowDays =
		data.filters.windowDays !== 30 || !hasMatchingLiveActivity
			? recommendedAlternateWindows({
					options: data.availableWindowOptions,
					selectedValue: data.filters.windowDays,
					preferPositiveCounts: true,
				})
			: [];
	const quickAdjustmentButtons = dedupeActionElements([
		...(hasMatchingLiveActivity && topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
			? [
					elements.button(
						"business_filter_preset",
						formatRecommendedSliceShortcutLabel({
							variant: "compare-busiest",
							slice: {
								...topRecommendedSlice,
								filters: {
									...topRecommendedSlice.filters,
									windowDays: data.filters.windowDays,
								},
							},
							data,
							current: data.filters,
						}),
						{
							style: "primary",
							value: encodeFilterPreset({
								...topRecommendedSlice.filters,
								windowDays: data.filters.windowDays,
							}),
						},
					),
				]
			: []),
		...(hasMatchingLiveActivity && topPaymentMethod && data.filters.paymentMethod !== topPaymentMethod.value
			? [
					elements.button(
						"business_filter_preset",
						formatPaymentMethodPivotLabel({
							value: topPaymentMethod.value,
							activityCount: topPaymentMethod.activityCount,
						}),
						{
							value: encodeFilterPreset({
								...data.filters,
								paymentMethod: topPaymentMethod.value,
							}),
						},
					),
				]
			: []),
		...(hasMatchingLiveActivity && topAccessModel && data.filters.accessModel !== topAccessModel.value
			? [
					elements.button(
						"business_filter_preset",
						formatAccessModelPivotLabel({
							value: topAccessModel.value,
							activityCount: topAccessModel.activityCount,
						}),
						{
							value: encodeFilterPreset({
								...data.filters,
								accessModel: topAccessModel.value,
							}),
						},
					),
				]
			: []),
		...(hasMatchingLiveActivity && topCollection && data.filters.collection !== topCollection.value
			? [
					elements.button(
						"business_filter_preset",
						formatCollectionPivotLabel({
							value: topCollection.value,
							activityCount: topCollection.activityCount,
						}),
						{
							value: encodeFilterPreset({
								...data.filters,
								collection: topCollection.value,
							}),
						},
					),
				]
			: []),
		...alternateWindowDays.map((windowDays) =>
			elements.button(
				"business_filter_preset",
				formatWindowPivotLabel({
					windowDays,
					options: data.availableWindowOptions,
					verb: "Switch",
				}),
				{
					value: encodeFilterPreset({
						...data.filters,
						windowDays,
					}),
				},
			),
		),
		...(data.filters.paymentMethod !== "all"
			? (() => {
					const alternatePaymentMethod = topActiveAlternative({
						options: data.availablePaymentMethodOptions,
						selectedValue: data.filters.paymentMethod,
					});
					if (!alternatePaymentMethod) return [];

					return [
						elements.button(
							"business_filter_preset",
							formatPaymentMethodPivotLabel({
								value: alternatePaymentMethod.value,
								activityCount: alternatePaymentMethod.activityCount,
								verb: "Try",
							}),
							{
								value: encodeFilterPreset({
									...data.filters,
									paymentMethod: alternatePaymentMethod.value,
								}),
							},
						),
					];
				})()
			: []),
		...(data.filters.accessModel !== "all"
			? (() => {
					const alternateAccessModel = topActiveAlternative({
						options: data.availableAccessModelOptions,
						selectedValue: data.filters.accessModel,
					});
					if (!alternateAccessModel) return [];

					return [
						elements.button(
							"business_filter_preset",
							formatAccessModelPivotLabel({
								value: alternateAccessModel.value,
								activityCount: alternateAccessModel.activityCount,
								verb: "Try",
							}),
							{
								value: encodeFilterPreset({
									...data.filters,
									accessModel: alternateAccessModel.value,
								}),
							},
						),
					];
				})()
			: []),
		...(data.filters.collection !== "all"
			? (() => {
					const alternateCollection = topActiveAlternative({
						options: data.availableCollectionOptions,
						selectedValue: data.filters.collection,
					});
					if (!alternateCollection) return [];

					return [
						elements.button(
							"business_filter_preset",
							formatCollectionPivotLabel({
								value: alternateCollection.value,
								activityCount: alternateCollection.activityCount,
								verb: "Try",
							}),
							{
								value: encodeFilterPreset({
									...data.filters,
									collection: alternateCollection.value,
								}),
							},
						),
					];
				})()
			: []),
	]);
	const emptySliceButtons = !hasMatchingLiveActivity
		? dedupeActionElements([
				...(closestSlicePreset && closestSlicePreset !== busiestLiveSlicePreset
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "recover-closest",
									slice: {
										...closestRecommendedSlice!,
										filters: {
											...closestRecommendedSlice!.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: closestSlicePreset,
								},
							),
						]
					: []),
				...(busiestLiveSlicePreset
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "recover-busiest",
									slice: {
										...topRecommendedSlice!,
										filters: {
											...topRecommendedSlice!.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: busiestLiveSlicePreset,
								},
							),
						]
					: []),
				...(data.filters.windowDays !== 90
					? [
							elements.button(
								"business_filter_preset",
								formatWindowPivotLabel({
									windowDays: 90,
									options: data.availableWindowOptions,
									verb: "Try",
								}),
								{
								value: encodeFilterPreset({
									...data.filters,
									windowDays: 90,
								}),
								},
							),
						]
					: []),
					...(data.availablePaymentMethodOptions
						.filter(
							(option) =>
								option.value !== data.filters.paymentMethod && option.activityCount > 0,
						)
						.sort((left, right) => right.activityCount - left.activityCount)
						.slice(0, 2)
							.map((option) =>
								elements.button(
									"business_filter_preset",
									formatPaymentMethodPivotLabel({
										value: option.value,
										activityCount: option.activityCount,
										verb: "Try",
									}),
									{
										value: encodeFilterPreset({
											...data.filters,
										paymentMethod: option.value,
									}),
								},
							),
						)),
					...(suggestedBroaderAccessModels.length > 0
					? data.availableAccessModelOptions
							.filter(
								(option) =>
									option.value !== data.filters.accessModel && option.activityCount > 0,
							)
							.sort((left, right) => right.activityCount - left.activityCount)
							.slice(0, 2)
							.map((option) =>
								elements.button(
									"business_filter_preset",
									formatAccessModelPivotLabel({
										value: option.value,
										activityCount: option.activityCount,
										verb: "Try",
									}),
									{
										value: encodeFilterPreset({
											...data.filters,
											accessModel: option.value,
										}),
									},
								),
							)
					: []),
				...(suggestedBroaderCollections.length > 0
					? data.availableCollectionOptions
							.filter(
								(option) =>
									option.value !== data.filters.collection && option.activityCount > 0,
							)
							.sort((left, right) => right.activityCount - left.activityCount)
							.slice(0, 2)
							.map((option) =>
								elements.button(
									"business_filter_preset",
									formatCollectionPivotLabel({
										value: option.value,
										activityCount: option.activityCount,
										verb: "Try",
									}),
									{
										value: encodeFilterPreset({
											...data.filters,
											collection: option.value,
										}),
									},
								),
							)
					: []),
			])
		: [];
	const liveSliceButtons = hasMatchingLiveActivity
		? dedupeActionElements([
				...(isNarrowSlice &&
				closestSlicePreset &&
				closestSlicePreset !== topRecommendedSlicePreset
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "compare-closest",
									slice: {
										...closestRecommendedSlice!,
										filters: {
											...closestRecommendedSlice!.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: closestSlicePreset,
								},
							),
						]
					: []),
				...(topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "compare-busiest",
									slice: {
										...topRecommendedSlice,
										filters: {
											...topRecommendedSlice.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: encodeFilterPreset({
										...topRecommendedSlice.filters,
										windowDays: data.filters.windowDays,
									}),
								},
							),
						]
					: []),
				...(topPaymentMethod && data.filters.paymentMethod !== topPaymentMethod.value
					? [
							elements.button(
								"business_filter_preset",
								formatPaymentMethodPivotLabel({
									value: topPaymentMethod.value,
									activityCount: topPaymentMethod.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										paymentMethod: topPaymentMethod.value,
									}),
								},
							),
						]
					: []),
				...(topAccessModel && data.filters.accessModel !== topAccessModel.value
					? [
							elements.button(
								"business_filter_preset",
								formatAccessModelPivotLabel({
									value: topAccessModel.value,
									activityCount: topAccessModel.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										accessModel: topAccessModel.value,
									}),
								},
							),
						]
					: []),
				...(topCollection && data.filters.collection !== topCollection.value
					? [
							elements.button(
								"business_filter_preset",
								formatCollectionPivotLabel({
									value: topCollection.value,
									activityCount: topCollection.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										collection: topCollection.value,
									}),
								},
							),
						]
					: []),
			])
		: [];
	const coverageChecklist = [
		{
			label: "Paywall views",
			value: data.coverage.hasPaywallViews ? "Observed" : "Not yet observed",
		},
		{
			label: "Stripe starts",
			value: data.coverage.hasStripeCheckoutStarts ? "Observed" : "Not yet observed",
		},
		{
			label: "x402 challenges",
			value: data.coverage.hasX402PaymentRequests ? "Observed" : "Not yet observed",
		},
		{
			label: "Webhook completions",
			value: data.coverage.hasWebhookVisibility ? "Observed" : "Not yet observed",
		},
		{
			label: "Revenue reconciliation",
			value: data.coverage.hasRevenueReconciliation ? "Aligned" : "Needs review",
		},
	];
	const paymentRailFootprint = formatObservedOptionList({
		options: data.availablePaymentMethodOptions,
		formatLabel: (value) => formatPaymentMethodLabel(value),
	});
	const accessModelFootprint = formatObservedOptionList({
		options: data.availableAccessModelOptions,
		formatLabel: (value) => formatAccessModelLabel(value),
	});
	const collectionFootprint = formatObservedOptionList({
		options: data.availableCollectionOptions,
		formatLabel: (value) => formatCollectionLabel(value),
	});
	const selectedRailActivity = describeSelectedActivity({
		options: data.availablePaymentMethodOptions,
		selectedValue: data.filters.paymentMethod,
		allLabel: "all rails",
	});
	const selectedModelActivity = describeSelectedActivity({
		options: data.availableAccessModelOptions,
		selectedValue: data.filters.accessModel,
		allLabel: "all models",
	});
	const selectedCollectionActivity = describeSelectedActivity({
		options: data.availableCollectionOptions,
		selectedValue: data.filters.collection,
		allLabel: "all collections",
	});

	return {
		blocks: [
			blocks.header("Business dashboard"),
			blocks.context(
				`${data.windowLabel} · ${data.dataSourceLabel} · generated ${data.generatedAt}`,
			),
			blocks.fields([
				{ label: "Window", value: data.windowLabel },
				{ label: "Channel focus", value: paymentMethodLabel },
				{ label: "Access model", value: accessModelLabel },
				{ label: "Collection", value: collectionLabel },
				{ label: "Coverage", value: dataConfidenceLabel },
			]),
			blocks.banner({
				variant: coverageVariant,
				title: coverageTitle,
				description: data.coverage.notes.join(" "),
			}),
			blocks.stats(observedSliceFields),
			blocks.form({
				blockId: "business-filters",
				fields: [
					elements.radio("windowDays", "Window", [
						...windowOptions,
					], {
						initialValue: String(data.filters.windowDays),
					}),
					elements.radio("paymentMethod", "Payment method", paymentMethodOptions, {
						initialValue: data.filters.paymentMethod,
					}),
					elements.select(
						"accessModel",
						"Access model",
						accessModelOptions,
						{
							initialValue: data.filters.accessModel,
						},
					),
					elements.select(
						"collection",
						"Collection",
						collectionOptions,
						{
							initialValue: data.filters.collection,
						},
					),
				],
				submit: {
					label: "Apply filters",
					actionId: "business_filters",
				},
			}),
			blocks.banner({
				variant: filterFocusBanner.variant,
				title: filterFocusBanner.title,
				description: filterFocusBanner.description,
			}),
			blocks.context(hasActiveFilters ? "Focused slice summary" : "Baseline slice summary"),
			blocks.fields(focusedFilterSummaryFields),
			...(activeSliceButtons.length > 0
				? [
						blocks.context("Active filter chips (click to clear)"),
						blocks.actions(activeSliceButtons),
					]
				: []),
			...(quickAdjustmentButtons.length > 0
				? [
						blocks.context("Quick adjustments"),
						blocks.actions(quickAdjustmentButtons),
					]
				: []),
			blocks.context(
				hasMatchingLiveActivity
					? `Focused on ${paymentMethodLabel.toLowerCase()}, ${accessModelLabel.toLowerCase()}, and ${collectionLabel.toLowerCase()}.`
					: `No live activity matched ${paymentMethodLabel.toLowerCase()}, ${accessModelLabel.toLowerCase()}, and ${collectionLabel.toLowerCase()} in this window. Broaden a filter or wait for more traffic.`,
			),
			blocks.fields([
				{
					label: filterFocusBanner.sliceLabel,
					value: currentSliceLabel,
				},
				{
					label: "Active filter state",
					value: filterState.status,
				},
				{
					label: "Active filters",
					value: filterState.summary,
				},
				{
					label: "Matched live signals",
					value: formatActivityCount(data.slice.observedSignalCount),
				},
				{
					label: "Signal quality",
					value: signalQuality.label,
				},
				{
					label: "Selected rail signals",
					value: selectedRailActivity,
				},
				{
					label: "Selected model signals",
					value: selectedModelActivity,
				},
				{
					label: "Selected collection signals",
					value: selectedCollectionActivity,
				},
				{
					label: "Signal share",
					value: maybePercent(data.slice.observedSignalShare),
				},
				{
					label: "Payment share",
					value: maybePercent(data.slice.successfulPaymentShare),
				},
				{
					label: "Revenue share",
					value: maybePercent(data.slice.revenueShare),
				},
				{
					label: "Observed records",
					value: String(data.slice.observedSignalCount),
				},
				{
					label: "Successful payments",
					value: String(data.slice.successfulPayments),
				},
				{
					label: "Reconciled unlocks",
					value: String(data.slice.reconciledUnlocks),
				},
			]),
			blocks.fields([
				{
					label: "Observed payment rails",
					value: String(data.slice.activePaymentMethodCount),
				},
				{
					label: "Observed access models",
					value: String(data.slice.activeAccessModelCount),
				},
				{
					label: "Observed collections",
					value: String(data.slice.activeCollectionCount),
				},
				{
					label: "Revenue-bearing rows",
					value: String(data.slice.monetisingContentCount),
				},
				{
					label: "Unreconciled payments",
					value: String(data.slice.unreconciledSuccessfulPayments),
				},
				...(data.slice.unreconciledSuccessfulPaymentRevenueUsd > 0
					? [
							{
								label: "Projected unreconciled revenue",
								value: money(data.slice.unreconciledSuccessfulPaymentRevenueUsd),
							},
						]
					: []),
				{
					label: "Unreconciled entitlements",
					value: String(data.slice.unreconciledEntitlements),
				},
			]),
			...(data.slice.unreconciledSuccessfulPayments > 0 || data.slice.unreconciledEntitlements > 0
				? [
						blocks.fields([
							{
								label: "Reconciliation gap",
								value: `${data.slice.unreconciledSuccessfulPayments} payment event${data.slice.unreconciledSuccessfulPayments === 1 ? "" : "s"} and ${data.slice.unreconciledEntitlements} entitlement${data.slice.unreconciledEntitlements === 1 ? "" : "s"} still need matching telemetry in this slice.`,
							},
						]),
					]
				: []),
			blocks.fields([
				{
					label: "Live rail footprint",
					value: paymentRailFootprint,
				},
				{
					label: "Live model footprint",
					value: accessModelFootprint,
				},
				{
					label: "Live collection footprint",
					value: collectionFootprint,
				},
			]),
			blocks.stats([
				{ label: "Gross revenue", value: money(data.summary.grossRevenueUsd) },
				{ label: "Net revenue", value: money(data.summary.netRevenueUsd) },
				{ label: "Paid unlocks", value: data.summary.paidUnlocks },
				{ label: "Paying readers", value: data.summary.payingReaders },
			]),
			...(!hasMatchingLiveActivity
				? [
						blocks.banner({
							variant: "alert",
							title: "No live activity for this slice",
							description:
								"The filters are valid, but this combination has no matching paywall, payment, or entitlement activity in the selected window yet.",
						}),
					]
				: []),
			...(hasMatchingLiveActivity
				? [
						blocks.banner({
							variant: signalQuality.variant,
							title: `Signal quality: ${signalQuality.label}`,
							description: signalQuality.description,
						}),
					]
				: []),
			...(widgetBuyerMetricCoverage ? [blocks.banner(widgetBuyerMetricCoverage)] : []),
			...(narrowSliceDescription
				? [
						blocks.banner({
							variant: "default",
							title: "Focused slice is narrower than the live window",
							description: narrowSliceDescription,
						}),
					]
				: []),
			...(recommendedNextMoveBanner
				? [blocks.banner(recommendedNextMoveBanner)]
				: []),
			...(filterDiagnostics.length > 0
				? [
						blocks.banner({
							variant: "alert",
							title: "Filter diagnostics",
							description: filterDiagnostics.join(" "),
						}),
					]
				: []),
			...(liveSliceHighlights.length > 0 ? [blocks.fields(liveSliceHighlights)] : []),
			...(recommendedSliceFields.length > 0
				? [blocks.context("Recommended live slices"), blocks.fields(recommendedSliceFields)]
				: []),
			...(recommendedSliceShift
				? [
						blocks.fields([
							{
								label: "Focus shift",
								value: recommendedSliceShift,
							},
						]),
					]
				: []),
			...(recommendedSliceButtons.length > 0
				? [blocks.actions(recommendedSliceButtons)]
				: []),
			...(liveSliceButtons.length > 0
				? [
						blocks.context("Live slice shortcuts"),
						blocks.actions(liveSliceButtons),
					]
				: []),
			...(recoveryHighlights.length > 0 ? [blocks.fields(recoveryHighlights)] : []),
			...(emptySliceButtons.length > 0
				? [
						blocks.context("Suggested recovery"),
						blocks.actions(emptySliceButtons),
					]
				: []),
			blocks.fields([
				{
					label: "Unlock conversion",
					value: maybePercent(data.summary.unlockConversionRate),
				},
				{
					label: "Paywall -> Stripe start",
					value: maybePercent(data.operations.stripeCheckoutStartRate),
				},
				{
					label: "Paywall -> x402 challenge",
					value: maybePercent(data.operations.x402ChallengeRate),
				},
				{
					label: "Paywall -> payment",
					value: maybePercent(data.operations.paywallToPaymentRate),
				},
				{
					label: "Repeat buyer rate",
					value: maybePercent(data.summary.repeatBuyerRate),
				},
				{
					label: "Average revenue per buyer",
					value: buyerMetricCurrency({
						value: data.summary.averageRevenuePerBuyerUsd,
						payingReaders: data.summary.payingReaders,
						unreconciledSuccessfulPayments: data.slice.unreconciledSuccessfulPayments,
						currency,
					}),
				},
				{
					label: "Day-pass share",
					value: maybePercent(data.summary.dayPassShare),
				},
			]),
			...(data.filters.paymentMethod !== "x402" && data.slice.stripePaidEvents > 0
				? [
						blocks.fields([
							{
								label: "Stripe return-paid",
								value: String(data.slice.stripeReturnPaidEvents),
							},
							{
								label: "Stripe webhook-paid",
								value: String(data.slice.stripeWebhookPaidEvents),
							},
							{
								label: "Webhook share",
								value: maybePercent(data.operations.stripeWebhookShare),
							},
							{
								label: "Return share",
								value:
									data.operations.stripeWebhookShare === null
										? "N/A"
										: percent(100 - data.operations.stripeWebhookShare),
							},
						]),
					]
				: []),
			blocks.fields(coverageChecklist),
			blocks.fields([
				{
					label: "Benchmark window",
					value: data.comparison.previousWindowLabel,
				},
				{
					label: "Revenue vs previous",
					value: `${signedCurrency(data.comparison.delta.grossRevenueUsd, currency)} from ${money(data.comparison.previousSummary.grossRevenueUsd)}`,
				},
				{
					label: "Unlocks vs previous",
					value: `${signedNumber(data.comparison.delta.paidUnlocks)} from ${data.comparison.previousSummary.paidUnlocks}`,
				},
				{
					label: "Readers vs previous",
					value: `${signedNumber(data.comparison.delta.payingReaders)} from ${data.comparison.previousSummary.payingReaders}`,
				},
				{
					label: "Conversion vs previous",
					value: `${signedPercentagePoints(data.comparison.delta.unlockConversionRate)} from ${maybePercent(data.comparison.previousSummary.unlockConversionRate)}`,
				},
			]),
			blocks.columns([
				[
					blocks.header("Revenue trend"),
					blocks.timeseriesChart({
						blockId: "revenue-trend",
						series: [{ name: "Gross revenue", data: data.revenueSeries, color: "#0f766e" }],
						xAxisName: "Date",
						yAxisName: currency.toUpperCase(),
						gradient: true,
					}),
				],
				[
					blocks.header("Paid unlock trend"),
					blocks.timeseriesChart({
						blockId: "unlock-trend",
						series: [{ name: "Unlocks", data: data.unlockSeries, color: "#2563eb" }],
						xAxisName: "Date",
						yAxisName: "Unlocks",
					}),
				],
			]),
			blocks.columns([
				[
					blocks.header("Commercial funnel"),
					blocks.customChart({
						blockId: "funnel-chart",
						options: {
							xAxis: {
								type: "category",
								data: data.funnel.map((item) => item.stage),
								axisLabel: { rotate: 25 },
							},
							yAxis: { type: "value" },
							series: [
								{
									type: "bar",
									data: data.funnel.map((item) => item.value),
									itemStyle: { color: "#1d4ed8" },
								},
							],
							tooltip: { trigger: "axis" },
						},
					}),
				],
				[
					blocks.header("Successful payment mix"),
					blocks.customChart({
						blockId: "payment-mix",
						options: {
							tooltip: { trigger: "item" },
							series: [
								{
									type: "pie",
									radius: ["45%", "72%"],
									data: data.paymentMix.map((item) => ({
										name: item.label,
										value: item.value,
									})),
								},
							],
						},
					}),
				],
			]),
			blocks.header("Reader retention"),
			blocks.columns([
				data.retentionMeters.map((meter) =>
					blocks.meter({
						label: meter.label,
						value: meter.value,
						max: meter.max,
						customValue: meter.customValue,
					}),
				),
			]),
			blocks.header("Top protected content"),
			blocks.table({
				blockId: "top-content",
				pageActionId: "noop_page",
				columns: [
					{ key: "title", label: "Content" },
					{ key: "model", label: "Model" },
					{ key: "paywallViews", label: "Paywall views", format: "number" },
					{ key: "paidUnlocks", label: "Paid unlocks", format: "number" },
					{ key: "conversionRate", label: "Conversion" },
					{ key: "revenueUsd", label: "Revenue" },
				],
				rows: data.topContent.map((row) => ({
					title: row.title,
					model: row.model,
					paywallViews: row.paywallViews,
					paidUnlocks: row.paidUnlocks,
					conversionRate: maybePercent(row.conversionRate),
					revenueUsd: money(row.revenueUsd),
				})),
				emptyText: `No protected-content activity for ${paymentMethodLabel.toLowerCase()}, ${accessModelLabel.toLowerCase()}, and ${collectionLabel.toLowerCase()} in this window.`,
			}),
			blocks.header("Audience segments"),
			blocks.table({
				blockId: "segment-table",
				pageActionId: "noop_page",
				columns: [
					{ key: "segment", label: "Segment" },
					{ key: "readers", label: "Readers", format: "number" },
					{ key: "revenueUsd", label: "Revenue" },
					{ key: "shareOfPayingReaders", label: "Buyer share" },
				],
				rows: data.segments.map((segment) => ({
					segment: segment.segment,
					readers: segment.readers,
					revenueUsd: money(segment.revenueUsd),
					shareOfPayingReaders: maybePercent(segment.shareOfPayingReaders),
				})),
				emptyText: `No reader segments for ${paymentMethodLabel.toLowerCase()}, ${accessModelLabel.toLowerCase()}, and ${collectionLabel.toLowerCase()} in this window.`,
			}),
			blocks.header("Recent demand and finance rollups"),
			blocks.table({
				blockId: "finance-rollups",
				pageActionId: "noop_page",
				columns: [
					{ key: "date", label: "Date" },
					{ key: "paywallViews", label: "Paywall views", format: "number" },
					{ key: "stripeCheckoutStarts", label: "Stripe starts", format: "number" },
					{ key: "stripePaidEvents", label: "Stripe paid", format: "number" },
					{ key: "stripeWebhookPaidEvents", label: "Webhook-paid", format: "number" },
					{ key: "x402PaymentRequests", label: "x402 challenges", format: "number" },
					{ key: "x402SettledEvents", label: "x402 settled", format: "number" },
					{ key: "grossRevenueUsd", label: "Gross" },
					{ key: "refundedRevenueUsd", label: "Refunds" },
					{ key: "netRevenueUsd", label: "Net" },
					{ key: "activeUnlocks", label: "Active unlocks", format: "number" },
					{ key: "refundedUnlocks", label: "Refunded unlocks", format: "number" },
					{ key: "successfulPayments", label: "Payment events", format: "number" },
				],
				rows: data.financeRollups.map((row) => ({
					date: row.date,
					paywallViews: row.paywallViews,
					stripeCheckoutStarts: row.stripeCheckoutStarts,
					stripePaidEvents: row.stripePaidEvents,
					stripeWebhookPaidEvents: row.stripeWebhookPaidEvents,
					x402PaymentRequests: row.x402PaymentRequests,
					x402SettledEvents: row.x402SettledEvents,
					grossRevenueUsd: money(row.grossRevenueUsd),
					refundedRevenueUsd: money(row.refundedRevenueUsd),
					netRevenueUsd: money(row.netRevenueUsd),
					activeUnlocks: row.activeUnlocks,
					refundedUnlocks: row.refundedUnlocks,
					successfulPayments: row.successfulPayments,
				})),
				emptyText: `No demand or finance rollups for ${paymentMethodLabel.toLowerCase()}, ${accessModelLabel.toLowerCase()}, and ${collectionLabel.toLowerCase()} in this window.`,
			}),
			blocks.header("Operational health"),
			blocks.stats([
				{
					label: "Stripe checkout success",
					value: maybePercent(data.operations.stripeCheckoutSuccessRate),
				},
				{
					label: "Stripe webhook share",
					value: maybePercent(data.operations.stripeWebhookShare),
				},
				{
					label: "x402 settlement success",
					value: maybePercent(data.operations.x402SettlementSuccessRate),
				},
				{
					label: "Refund rate",
					value: maybePercent(data.operations.refundRate),
				},
			]),
			blocks.fields([
				{
					label: "Median entitlement latency",
					value: maybeSeconds(data.operations.medianTimeToEntitlementSeconds),
				},
				{
					label: "Webhook latency",
					value: maybeSeconds(data.operations.webhookLatencySeconds),
				},
				{
					label: "Interpretation",
					value:
						data.coverage.status === "partial"
							? `Demand, revenue, and operations rollups are live for ${paymentMethodLabel.toLowerCase()}, but some conversion, reconciliation, or fulfillment metrics still need more observed traffic.`
							: `Revenue, funnel, reconciliation, and operations metrics are populated from live ${paymentMethodLabel.toLowerCase()} events for ${accessModelLabel.toLowerCase()} in this window.`,
				},
			]),
			blocks.header("What I would act on next"),
			...data.opportunities.map((item) => blocks.section(item)),
		],
	};
}

export function buildBusinessDashboardWidget(input: {
	data: BusinessDashboardData;
	/** Lowercase ISO 4217 code the site charges in. Defaults to "usd". */
	currency?: string;
}): BlockResponse {
	const { data } = input;
	const currency = input.currency ?? DEFAULT_DASHBOARD_CURRENCY;
	const money = (value: number) => formatMoney(value, currency);
	const filterState = describeActiveFilterState(data.filters);
	const hasMatchingLiveActivity =
		data.slice.paywallViews > 0 ||
		data.slice.stripeCheckoutStarts > 0 ||
		data.slice.x402PaymentRequests > 0 ||
		data.slice.successfulPayments > 0 ||
		data.summary.grossRevenueUsd > 0 ||
		data.topContent.length > 0 ||
		data.segments.length > 0;
	const signalQuality = describeSignalQuality(data);
	const paymentMethodLabel =
		data.filters.paymentMethod === "all"
			? "All payment methods"
			: data.filters.paymentMethod === "stripe"
				? "Stripe only"
				: "x402 only";
	const accessModelLabel = formatAccessModelLabel(data.filters.accessModel);
	const collectionLabel = formatCollectionLabel(data.filters.collection);
	const currentSliceLabel = `${paymentMethodLabel} · ${accessModelLabel} · ${collectionLabel}`;
	const observedSliceFields =
		data.filters.paymentMethod === "stripe"
			? [
					{ label: "Paywall views", value: data.slice.paywallViews },
					{ label: "Stripe starts", value: data.slice.stripeCheckoutStarts },
					{ label: "Stripe paid", value: data.slice.stripePaidEvents },
					{ label: "Webhook-paid", value: data.slice.stripeWebhookPaidEvents },
				]
			: data.filters.paymentMethod === "x402"
				? [
						{ label: "Paywall views", value: data.slice.paywallViews },
						{ label: "x402 challenges", value: data.slice.x402PaymentRequests },
						{ label: "x402 settled", value: data.slice.x402SettledEvents },
						{ label: "Revenue rows", value: data.slice.monetisingContentCount },
					]
				: [
						{ label: "Paywall views", value: data.slice.paywallViews },
						{ label: "Stripe starts", value: data.slice.stripeCheckoutStarts },
						{ label: "x402 challenges", value: data.slice.x402PaymentRequests },
						{ label: "Successful payments", value: data.slice.successfulPayments },
					];
	const coverageVariant = data.coverage.status === "decision-grade" ? "default" : "alert";
	const coverageTitle =
		data.coverage.status === "decision-grade"
			? "Decision-grade live business snapshot"
			: "Partial live business snapshot";
	const filterFocusBanner = describeFilterFocusBanner({
		filters: data.filters,
		currentSliceLabel,
		hasMatchingLiveActivity,
		observedSignalCount: data.slice.observedSignalCount,
		successfulPayments: data.slice.successfulPayments,
		observedSignalShare: data.slice.observedSignalShare,
		windowLabel: formatWindowLabel(data.filters.windowDays),
	});
	const paymentRailFootprint = formatObservedOptionList({
		options: data.availablePaymentMethodOptions,
		formatLabel: (value) => formatPaymentMethodLabel(value),
	});
	const accessModelFootprint = formatObservedOptionList({
		options: data.availableAccessModelOptions,
		formatLabel: (value) => formatAccessModelLabel(value),
	});
	const collectionFootprint = formatObservedOptionList({
		options: data.availableCollectionOptions,
		formatLabel: (value) => formatCollectionLabel(value),
	});
	const selectedRailActivity = describeSelectedActivity({
		options: data.availablePaymentMethodOptions,
		selectedValue: data.filters.paymentMethod,
		allLabel: "all rails",
	});
	const selectedModelActivity = describeSelectedActivity({
		options: data.availableAccessModelOptions,
		selectedValue: data.filters.accessModel,
		allLabel: "all models",
	});
	const selectedCollectionActivity = describeSelectedActivity({
		options: data.availableCollectionOptions,
		selectedValue: data.filters.collection,
		allLabel: "all collections",
	});
	const topRecommendedSlice = data.recommendedSlices[0] ?? null;
	const alternateRecommendedSlices = data.recommendedSlices
		.filter((slice) => !sameFilters(slice.filters, data.filters))
		.slice(0, 2);
	const secondaryRecommendedSlices = alternateRecommendedSlices.filter(
		(slice) => !topRecommendedSlice || !sameFilters(slice.filters, topRecommendedSlice.filters),
	);
	const closestRecommendedSlice = findClosestRecommendedSlice({
		current: data.filters,
		slices: data.recommendedSlices,
	});
	const recommendedWidgetShift =
		topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
			? describeFilterShift({
					current: data.filters,
					target: {
						...topRecommendedSlice.filters,
					windowDays: data.filters.windowDays,
				},
			})
			: null;
	const closestWidgetShift =
		closestRecommendedSlice && !sameFilters(closestRecommendedSlice.filters, data.filters)
			? describeFilterShift({
					current: data.filters,
					target: {
						...closestRecommendedSlice.filters,
						windowDays: data.filters.windowDays,
					},
				})
			: null;
	const observedAccessModelOptions = data.availableAccessModelOptions.filter(
		(option) => option.activityCount > 0,
	);
	const observedCollectionOptions = data.availableCollectionOptions.filter(
		(option) => option.activityCount > 0,
	);
	const topPaymentMethod = topActiveAlternative({
		options: data.availablePaymentMethodOptions,
		selectedValue: data.filters.paymentMethod,
	});
	const topAccessModel = topActiveAlternative({
		options: observedAccessModelOptions,
		selectedValue: data.filters.accessModel,
	});
	const topCollection = topActiveAlternative({
		options: observedCollectionOptions,
		selectedValue: data.filters.collection,
	});
	const hasActiveFilters =
		data.filters.windowDays !== 30 ||
		data.filters.paymentMethod !== "all" ||
		data.filters.accessModel !== "all" ||
		data.filters.collection !== "all";
	const hasBroaderWidgetAccessModelOptions =
		data.filters.accessModel !== "all" &&
		observedAccessModelOptions.some((option) => option.value !== data.filters.accessModel);
	const hasBroaderWidgetCollectionOptions =
		data.filters.collection !== "all" &&
		observedCollectionOptions.some((option) => option.value !== data.filters.collection);
	const hasBroaderWidgetPaymentMethodOptions =
		data.filters.paymentMethod !== "all" &&
		data.availablePaymentMethodOptions.some(
			(option) => option.value !== data.filters.paymentMethod && option.activityCount > 0,
		);
	const widgetFilterDiagnostics: string[] = [];
	if (!hasMatchingLiveActivity && hasBroaderWidgetPaymentMethodOptions) {
		widgetFilterDiagnostics.push(
			`Observed payment methods for this access-model and collection slice: ${data.availablePaymentMethodOptions
				.filter((option) => option.activityCount > 0)
				.map((option) =>
					formatPaymentMethodLabel(option.value, data.availablePaymentMethodOptions).toLowerCase(),
				)
				.join(", ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && hasBroaderWidgetAccessModelOptions) {
		widgetFilterDiagnostics.push(
			`Observed access models for this payment and collection slice: ${observedAccessModelOptions
				.map((option) => formatAccessModelLabel(option.value).toLowerCase())
				.join(", ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && hasBroaderWidgetCollectionOptions) {
		widgetFilterDiagnostics.push(
			`Observed collections for this payment and access-model slice: ${observedCollectionOptions
				.map((option) => formatCollectionLabel(option.value))
				.join(", ")}.`,
		);
	}
	const suggestedWidgetBroaderAccessModels = data.availableAccessModelOptions
		.filter((option) => option.value !== data.filters.accessModel && option.activityCount > 0)
		.sort((left, right) => right.activityCount - left.activityCount)
		.slice(0, 2)
		.map(
			(option) =>
				`${formatAccessModelLabel(option.value)} (${formatActivityCount(option.activityCount)})`,
		);
	const suggestedWidgetBroaderCollections = data.availableCollectionOptions
		.filter((option) => option.value !== data.filters.collection && option.activityCount > 0)
		.sort((left, right) => right.activityCount - left.activityCount)
		.slice(0, 2)
		.map(
			(option) =>
				`${formatCollectionLabel(option.value)} (${formatActivityCount(option.activityCount)})`,
		);
	const suggestedWidgetBroaderPaymentMethods = data.availablePaymentMethodOptions
		.filter(
			(option) => option.value !== data.filters.paymentMethod && option.activityCount > 0,
		)
		.sort((left, right) => right.activityCount - left.activityCount)
		.map((option) => formatPaymentMethodLabel(option.value, data.availablePaymentMethodOptions));
	if (!hasMatchingLiveActivity && suggestedWidgetBroaderPaymentMethods.length > 0) {
		widgetFilterDiagnostics.push(
			`Broaden payment method to ${suggestedWidgetBroaderPaymentMethods.join(" or ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && suggestedWidgetBroaderAccessModels.length > 0) {
		widgetFilterDiagnostics.push(
			`Broaden access model to ${suggestedWidgetBroaderAccessModels.join(" or ")}.`,
		);
	}
	if (!hasMatchingLiveActivity && suggestedWidgetBroaderCollections.length > 0) {
		widgetFilterDiagnostics.push(
			`Broaden collection to ${suggestedWidgetBroaderCollections.join(" or ")}.`,
		);
	}
	const activeWidgetSliceButtons = activeFilterButtons(data);
	const alternateWidgetWindowDays =
		data.filters.windowDays !== 30 || !hasMatchingLiveActivity
			? recommendedAlternateWindows({
					options: data.availableWindowOptions,
					selectedValue: data.filters.windowDays,
					preferPositiveCounts: true,
				})
			: [];
	const widgetShortcutButtons = hasMatchingLiveActivity
		? dedupeActionElements([
				...(topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "compare-busiest",
									slice: {
										...topRecommendedSlice,
										filters: {
											...topRecommendedSlice.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: encodeFilterPreset({
										...topRecommendedSlice.filters,
										windowDays: data.filters.windowDays,
									}),
								},
							),
						]
					: []),
				...(topPaymentMethod && data.filters.paymentMethod !== topPaymentMethod.value
					? [
							elements.button(
								"business_filter_preset",
								formatPaymentMethodPivotLabel({
									value: topPaymentMethod.value,
									activityCount: topPaymentMethod.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										paymentMethod: topPaymentMethod.value,
									}),
								},
							),
						]
					: []),
				...(topAccessModel && data.filters.accessModel !== topAccessModel.value
					? [
							elements.button(
								"business_filter_preset",
								formatAccessModelPivotLabel({
									value: topAccessModel.value,
									activityCount: topAccessModel.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										accessModel: topAccessModel.value,
									}),
								},
							),
						]
					: []),
				...(topCollection && data.filters.collection !== topCollection.value
					? [
							elements.button(
								"business_filter_preset",
								formatCollectionPivotLabel({
									value: topCollection.value,
									activityCount: topCollection.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										collection: topCollection.value,
									}),
								},
							),
						]
					: []),
				...alternateWidgetWindowDays.map((windowDays) =>
					elements.button(
						"business_filter_preset",
						formatWindowPivotLabel({
							windowDays,
							options: data.availableWindowOptions,
							verb: "Switch",
						}),
						{
						value: encodeFilterPreset({
							...data.filters,
							windowDays,
						}),
						},
					),
				),
			])
		: [];
	const widgetRecoveryButtons = !hasMatchingLiveActivity
		? dedupeActionElements([
				...(closestRecommendedSlice &&
				closestWidgetShift &&
				(!topRecommendedSlice ||
					!sameFilters(closestRecommendedSlice.filters, topRecommendedSlice.filters))
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "recover-closest",
									slice: {
										...closestRecommendedSlice,
										filters: {
											...closestRecommendedSlice.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: encodeFilterPreset({
										...closestRecommendedSlice.filters,
										windowDays: data.filters.windowDays,
									}),
								},
							),
						]
					: []),
				...(topRecommendedSlice
					? [
							elements.button(
								"business_filter_preset",
								formatRecommendedSliceShortcutLabel({
									variant: "recover-busiest",
									slice: {
										...topRecommendedSlice,
										filters: {
											...topRecommendedSlice.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
									current: data.filters,
								}),
								{
									style: "primary",
									value: encodeFilterPreset({
										...topRecommendedSlice.filters,
										windowDays: data.filters.windowDays,
									}),
								},
							),
						]
					: []),
				...alternateWidgetWindowDays.map((windowDays) =>
					elements.button(
						"business_filter_preset",
						formatWindowPivotLabel({
							windowDays,
							options: data.availableWindowOptions,
							verb: "Switch",
						}),
						{
						value: encodeFilterPreset({
							...data.filters,
							windowDays,
						}),
						},
					),
				),
				...(topPaymentMethod
					? [
							elements.button(
								"business_filter_preset",
								formatPaymentMethodPivotLabel({
									value: topPaymentMethod.value,
									activityCount: topPaymentMethod.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										paymentMethod: topPaymentMethod.value,
									}),
								},
							),
						]
					: []),
				...(topAccessModel
					? [
							elements.button(
								"business_filter_preset",
								formatAccessModelPivotLabel({
									value: topAccessModel.value,
									activityCount: topAccessModel.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										accessModel: topAccessModel.value,
									}),
								},
							),
						]
					: []),
				...(topCollection
					? [
							elements.button(
								"business_filter_preset",
								formatCollectionPivotLabel({
									value: topCollection.value,
									activityCount: topCollection.activityCount,
								}),
								{
									value: encodeFilterPreset({
										...data.filters,
										collection: topCollection.value,
									}),
								},
							),
						]
					: []),
			])
		: [];
	const currentWidgetSliceIsTopRecommended =
		topRecommendedSlice !== null && sameFilters(topRecommendedSlice.filters, data.filters);
	const widgetIsNarrowSlice =
		hasMatchingLiveActivity &&
		hasActiveFilters &&
		!currentWidgetSliceIsTopRecommended &&
		[
			data.slice.observedSignalShare,
			data.slice.successfulPaymentShare,
			data.slice.revenueShare,
		].some((value) => value !== null && value < 50);
	const narrowWidgetDescription = widgetIsNarrowSlice
		? `This widget focus captures ${describeSliceShareBreakdown({
				observedSignalShare: data.slice.observedSignalShare,
				successfulPaymentShare: data.slice.successfulPaymentShare,
				revenueShare: data.slice.revenueShare,
			})} in ${data.windowLabel.toLowerCase()}.`
		: null;
	const closestWidgetPreset =
		closestRecommendedSlice && !sameFilters(closestRecommendedSlice.filters, data.filters)
			? encodeFilterPreset({
					...closestRecommendedSlice.filters,
					windowDays: data.filters.windowDays,
				})
			: null;
	const topRecommendedWidgetPreset =
		topRecommendedSlice && !sameFilters(topRecommendedSlice.filters, data.filters)
			? encodeFilterPreset({
					...topRecommendedSlice.filters,
					windowDays: data.filters.windowDays,
				})
			: null;
	const widgetSliceFields = [
		{ label: filterFocusBanner.sliceLabel, value: currentSliceLabel },
		{
			label: currentWidgetSliceIsTopRecommended ? "Current slice standing" : "Busiest live slice",
			value: topRecommendedSlice
				? currentWidgetSliceIsTopRecommended
					? `Current slice is the busiest observed one (${formatActivityCount(topRecommendedSlice.activityCount)}).`
					: formatRecommendedSliceActionLabel({ slice: topRecommendedSlice, data })
				: "No alternate live slice yet",
		},
		...(closestRecommendedSlice && closestWidgetShift
			? [
					{
						label: "Closest live slice",
						value: `${formatRecommendedSliceActionLabel({
							slice: {
								...closestRecommendedSlice,
								filters: {
									...closestRecommendedSlice.filters,
									windowDays: data.filters.windowDays,
								},
							},
							data,
						})} · ${closestWidgetShift}`,
					},
				]
			: []),
		...secondaryRecommendedSlices.map((slice, index) => ({
			label: index === 0 ? "Next best slice" : "Backup slice",
			value: formatRecommendedSliceActionLabel({ slice, data }),
		})),
	];
	const widgetRecoveryHighlights = !hasMatchingLiveActivity
		? [
				{
					label: "Closest live slice",
					value:
						closestRecommendedSlice && closestWidgetShift
							? `${formatRecommendedSliceActionLabel({
									slice: {
										...closestRecommendedSlice,
										filters: {
											...closestRecommendedSlice.filters,
											windowDays: data.filters.windowDays,
										},
									},
									data,
								})} · ${closestWidgetShift}`
							: "No closer live slice yet",
				},
				{
					label: "Best payment recovery",
					value: topOptionLabel({
						options: data.availablePaymentMethodOptions.filter(
							(option) => option.value !== data.filters.paymentMethod,
						),
						format: (value) =>
							formatPaymentMethodLabel(value, data.availablePaymentMethodOptions),
						includeActivityCount: false,
					}),
				},
				{
					label: "Best model recovery",
					value: topOptionLabel({
						options: data.availableAccessModelOptions.filter(
							(option) => option.value !== data.filters.accessModel,
						),
						format: (value) => formatAccessModelLabel(value),
					}),
				},
				{
					label: "Best collection recovery",
					value: topOptionLabel({
						options: data.availableCollectionOptions.filter(
							(option) => option.value !== data.filters.collection,
						),
						format: (value) => formatCollectionLabel(value),
					}),
				},
				{
					label: "Window guidance",
					value:
						data.filters.windowDays === 90
							? "Already using the widest built-in window"
							: "Expand to 90 days before assuming the rail is quiet",
				},
			]
		: [];
	const buyerMetricCoverage = describeBuyerMetricCoverage(data);
	const focusedFilterSummaryFields = buildFocusedFilterSummaryFields(data);
	const recommendedWidgetButtons = dedupeActionElements(
		secondaryRecommendedSlices.flatMap((slice) => {
			const preset = encodeFilterPreset({
				...slice.filters,
				windowDays: data.filters.windowDays,
			});
			if (preset === topRecommendedWidgetPreset || preset === closestWidgetPreset) {
				return [];
			}

			return [
				elements.button(
					"business_filter_preset",
					formatRecommendedSliceButtonLabel({ slice, data }),
					{
						value: preset,
					},
				),
			];
		}),
	);
	const narrowWidgetButtons =
		hasMatchingLiveActivity &&
		widgetIsNarrowSlice &&
		closestWidgetPreset &&
		closestWidgetPreset !== topRecommendedWidgetPreset
			? dedupeActionElements([
					elements.button(
						"business_filter_preset",
						formatRecommendedSliceShortcutLabel({
							variant: "compare-closest",
							slice: {
								...closestRecommendedSlice!,
								filters: {
									...closestRecommendedSlice!.filters,
									windowDays: data.filters.windowDays,
								},
							},
							data,
							current: data.filters,
						}),
						{
							style: "primary",
							value: closestWidgetPreset,
						},
					),
				])
			: [];
	const recommendedWidgetNextMoveBanner = buildRecommendedNextMoveBanner({
		data,
		hasMatchingLiveActivity,
		currentSliceIsTopRecommended: currentWidgetSliceIsTopRecommended,
		isNarrowSlice: widgetIsNarrowSlice,
		topRecommendedSlice,
		topRecommendedSliceShift: recommendedWidgetShift,
		closestRecommendedSlice,
		closestRecommendedSliceShift: closestWidgetShift,
	});

	return {
		blocks: [
			blocks.header("EmDash Memberships business"),
			blocks.stats([
				{ label: "Revenue", value: money(data.summary.grossRevenueUsd) },
				{ label: "Conversion", value: maybePercent(data.summary.unlockConversionRate) },
				{ label: "Repeat buyers", value: maybePercent(data.summary.repeatBuyerRate) },
				{ label: "Unlocks", value: data.summary.paidUnlocks },
			]),
			blocks.context(`${data.windowLabel} · ${data.dataSourceLabel}`),
			blocks.banner({
				variant: coverageVariant,
				title: coverageTitle,
				description: data.coverage.notes.join(" "),
			}),
			blocks.banner({
				variant: filterFocusBanner.variant,
				title: filterFocusBanner.title,
				description: filterFocusBanner.description,
			}),
			blocks.context(hasActiveFilters ? "Focused slice summary" : "Baseline slice summary"),
			blocks.fields(focusedFilterSummaryFields),
			...(buyerMetricCoverage ? [blocks.banner(buyerMetricCoverage)] : []),
			...(activeWidgetSliceButtons.length > 0
				? [
						blocks.context("Active filter chips (click to clear)"),
						blocks.actions(activeWidgetSliceButtons),
					]
				: []),
			...(!hasMatchingLiveActivity
				? [
						blocks.banner({
							variant: "alert",
							title: "No live activity for this widget slice",
							description: `No paywall, payment, or entitlement signals matched ${paymentMethodLabel.toLowerCase()}, ${accessModelLabel.toLowerCase()}, and ${collectionLabel.toLowerCase()} in this window yet.`,
						}),
					]
				: []),
			...(widgetFilterDiagnostics.length > 0
				? [
						blocks.banner({
							variant: "alert",
							title: "Widget filter diagnostics",
							description: widgetFilterDiagnostics.join(" "),
						}),
					]
				: []),
			...(narrowWidgetDescription
				? [
						blocks.banner({
							variant: "default",
							title: "Focused widget slice is narrow",
							description: narrowWidgetDescription,
						}),
					]
				: []),
			...(recommendedWidgetNextMoveBanner
				? [blocks.banner(recommendedWidgetNextMoveBanner)]
				: []),
			...(hasMatchingLiveActivity
				? [
						blocks.banner({
							variant: signalQuality.variant,
							title: `Signal quality: ${signalQuality.label}`,
							description: signalQuality.description,
						}),
					]
				: []),
			blocks.fields([
				{ label: "Channel focus", value: paymentMethodLabel },
				{ label: "Access model", value: accessModelLabel },
				{ label: "Collection", value: collectionLabel },
				{ label: "Signal quality", value: signalQuality.label },
				{ label: "Benchmark window", value: data.comparison.previousWindowLabel },
				{
					label: "Revenue vs previous",
					value: `${signedCurrency(data.comparison.delta.grossRevenueUsd, currency)} from ${money(data.comparison.previousSummary.grossRevenueUsd)}`,
				},
				{
					label: "Unlocks vs previous",
					value: `${signedNumber(data.comparison.delta.paidUnlocks)} from ${data.comparison.previousSummary.paidUnlocks}`,
				},
				{
					label: "Readers vs previous",
					value: `${signedNumber(data.comparison.delta.payingReaders)} from ${data.comparison.previousSummary.payingReaders}`,
				},
				{
					label: "Conversion vs previous",
					value: `${signedPercentagePoints(data.comparison.delta.unlockConversionRate)} from ${maybePercent(data.comparison.previousSummary.unlockConversionRate)}`,
				},
				{ label: "Active filter state", value: filterState.status },
				{ label: "Active filters", value: filterState.summary },
				{ label: "Matched live signals", value: formatActivityCount(data.slice.observedSignalCount) },
				{ label: "Selected rail signals", value: selectedRailActivity },
				{ label: "Selected model signals", value: selectedModelActivity },
				{ label: "Selected collection signals", value: selectedCollectionActivity },
				{ label: "Signal share", value: maybePercent(data.slice.observedSignalShare) },
				{ label: "Payment share", value: maybePercent(data.slice.successfulPaymentShare) },
				{ label: "Revenue share", value: maybePercent(data.slice.revenueShare) },
				{ label: "Live rail footprint", value: paymentRailFootprint },
				{ label: "Live model footprint", value: accessModelFootprint },
				{ label: "Live collection footprint", value: collectionFootprint },
				{ label: "Observed records", value: String(data.slice.observedSignalCount) },
				{ label: "Successful payments", value: String(data.slice.successfulPayments) },
				{ label: "Unreconciled payments", value: String(data.slice.unreconciledSuccessfulPayments) },
				...(data.slice.unreconciledSuccessfulPaymentRevenueUsd > 0
					? [
							{
								label: "Projected unreconciled revenue",
								value: money(data.slice.unreconciledSuccessfulPaymentRevenueUsd),
							},
						]
					: []),
				{ label: "Unreconciled entitlements", value: String(data.slice.unreconciledEntitlements) },
				...widgetSliceFields,
				{
					label: "Coverage",
					value:
						data.coverage.status === "decision-grade"
							? "Decision-grade"
							: "Partial coverage",
				},
				{
					label: "Reconciliation",
					value:
						data.coverage.hasRevenueReconciliation ? "Aligned" : "Needs review",
				},
			]),
			blocks.stats(observedSliceFields),
			...(recommendedWidgetButtons.length > 0
				? [
						blocks.context("Recommended widget slices"),
						...(recommendedWidgetShift
							? [
									blocks.fields([
										{
											label: "Focus shift",
											value: recommendedWidgetShift,
										},
									]),
								]
							: []),
						blocks.actions(recommendedWidgetButtons),
					]
				: []),
			...(narrowWidgetButtons.length > 0
				? [blocks.context("Closest live recovery"), blocks.actions(narrowWidgetButtons)]
				: []),
			...(widgetRecoveryHighlights.length > 0
				? [blocks.fields(widgetRecoveryHighlights)]
				: []),
			...(widgetShortcutButtons.length > 0
				? [blocks.context("Live widget shortcuts"), blocks.actions(widgetShortcutButtons)]
				: []),
			...(widgetRecoveryButtons.length > 0
				? [blocks.context("Widget recovery shortcuts"), blocks.actions(widgetRecoveryButtons)]
				: []),
		],
	};
}
