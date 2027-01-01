import { stripePriceBlocks } from "../services/plan-stripe-prices.js";
import { blocks, elements } from "@emdash-cms/blocks";
import type { Block } from "@emdash-cms/blocks";

import type {
	AnalyticsEventRecord,
	BlockResponse,
	EmCashConfig,
	EntitlementRecord,
	RuleModel,
	RuleRecord,
	SubscriptionInterval,
	SubscriptionRecord,
} from "../types.js";
import {
	describeWholeMinorUnits,
	formatMoney,
	getCurrencyConfigurationError,
	isWholeMinorUnitPrice,
} from "../money.js";
import { hasPricingScope, isTermScope, type PricingScopeRule } from "../protection-terms.js";
import { siteOffersX402, X402_REQUIRES_USD_REASON } from "../payments/x402.js";
import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import { PLAN_DESCRIPTION_MAX_LENGTH, PLAN_NAME_MAX_LENGTH } from "../plan-config.js";
import { findScopeConflict, isSubscriptionRule } from "../subscription-plans.js";
import { classifyCreatorWalletStatus } from "../wallet.js";

function formatRuleSummary(rule: RuleRecord, currency: string): string {
	return `${rule.scopeType}:${rule.scopeKey} · ${rule.model} · ${formatMoney(rule.priceUsd, currency)}`;
}

function formatRuleCollisionSummary(rule: RuleRecord, currency: string): string {
	return `${rule.model} at ${formatMoney(rule.priceUsd, currency)} (updated ${rule.updatedAt})`;
}

function ruleTemplateButtons() {
	return [
		elements.button("load_rule_template", "Article unlock", {
			value: "content-unlock",
		}),
		elements.button("load_rule_template", "Timed article unlock", {
			value: "content-expiring",
		}),
		elements.button("load_rule_template", "Site pass", {
			value: "site-day-pass",
		}),
		elements.button("load_rule_template", "Collection pass", {
			value: "collection-day-pass",
		}),
		elements.button("load_rule_template", "Metered collection", {
			value: "collection-metered",
		}),
		elements.button("load_rule_template", "Site membership", {
			value: "site-membership",
		}),
		elements.button("load_rule_template", "Collection membership", {
			value: "collection-membership",
		}),
	];
}

interface RuleFormValues {
	scopeType: "site" | "collection" | "content";
	scopeKey: string;
	model: RuleModel;
	priceUsd: number;
	previewWords: number;
	ttlHours?: number;
	freeCount?: number;
	windowDays?: number;
	meterByVerifiedReader?: boolean;
	interval?: SubscriptionInterval;
	yearlyPriceUsd?: number;
	teamSeatsMax?: number;
	teamDomain?: string;
	trialDays?: number;
	/** Membership rules: the plan's name readers see. */
	name?: string;
	/** Membership rules: a line or two under the name. */
	description?: string;
}

/** Rule models that Stripe Checkout can sell. */
function stripeSupportsModel(model: RuleModel): boolean {
	return model === "per-article" || model === "day-pass" || model === "subscription";
}

function describeBillingInterval(interval: SubscriptionInterval | null | undefined): string {
	return interval === "year" ? "Yearly" : "Monthly";
}

/** "$9.00 a month, or $99.00 a year, after a 7 day free trial" */
function describeMembershipTerms(
	values: {
		priceUsd: number;
		interval?: SubscriptionInterval | null;
		yearlyPriceUsd?: number | null;
		trialDays?: number | null;
		teamSeatsMax?: number;
		teamDomain?: string;
	},
	currency: string,
): string {
	const interval = values.interval ?? "month";
	const unit = values.teamSeatsMax ? " per seat" : "";
	const parts = [`${formatMoney(values.priceUsd, currency)} a ${interval}${unit}`];
	if (interval === "month" && typeof values.yearlyPriceUsd === "number") {
		parts.push(`or ${formatMoney(values.yearlyPriceUsd, currency)} a year${unit}`);
	}
	const terms = parts.join(", ");
	return typeof values.trialDays === "number"
		? `${terms}, after a ${values.trialDays} day free trial`
		: terms;
}

function describeMembershipScope(scopeType: RuleFormValues["scopeType"]): string {
	return scopeType === "site"
		? "the whole site"
		: scopeType === "collection"
			? "the matched collection"
			: "the matched article";
}

/** What Stripe still needs before a membership can be sold in production. */
function membershipStripeBlockers(config: EmCashConfig): string[] {
	const blockers: string[] = [];
	if (config.checkoutEnabled === false) blockers.push("EM_CASH_CHECKOUT_ENABLED=true");
	if (requiresProductionStripeKey(config)) blockers.push("a live STRIPE_SECRET_KEY");
	if (!isReadyCanonicalPublicSiteUrl(classifyUrlReadiness(config.publicSiteUrl))) {
		blockers.push("a live https PUBLIC_SITE_URL");
	}
	if (classifyStripeWebhookSecretMode(config.stripeWebhookSecret) !== "valid") {
		blockers.push("STRIPE_WEBHOOK_SECRET");
	}
	return blockers;
}

const X402_OFF_FOR_CURRENCY_NOTE = "x402 is off because this site does not charge in US dollars.";
const CHECKOUT_CLOSED_NOTE = "New Checkout sessions are closed by EM_CASH_CHECKOUT_ENABLED=false. This switch does not disable existing-session finalization, webhooks, imports or billing portals.";

/**
 * Blocks every readiness field when no payment rail can work for this rule:
 * EM_CASH_CURRENCY is unsupported (card checkout refuses it), or the rule
 * model is sold through x402 only on a site that does not charge in dollars.
 * Returns null when some rail can still sell the rule.
 */
function describeCurrencyBlock(model: RuleModel, config: EmCashConfig): string | null {
	const currencyError = getCurrencyConfigurationError(config);
	if (currencyError) return `Blocked. ${currencyError}`;
	if (siteOffersX402(config) || stripeSupportsModel(model)) return null;
	return `Blocked. This rule model is sold through x402 only. ${X402_REQUIRES_USD_REASON} Or choose an article unlock, pass or membership, which Stripe Checkout sells.`;
}

/**
 * Readiness for a rule Stripe Checkout sells on a site that cannot offer
 * x402, so card checkout is the only rail to describe. Returns null on a
 * dollar site and for memberships, which are card-only and have their own text.
 */
function describeCardOnlyReadiness(
	model: RuleModel,
	config: EmCashConfig,
): { path: string; launch: string } | null {
	if (siteOffersX402(config) || model === "subscription") return null;
	if (config.checkoutEnabled === false) {
		return { path: CHECKOUT_CLOSED_NOTE, launch: CHECKOUT_CLOSED_NOTE };
	}
	if (!hasUsableStripeSecretKey(config)) {
		return {
			path: `No live payment path is configured. Add Stripe credentials for card checkout; ${X402_OFF_FOR_CURRENCY_NOTE}`,
			launch: `Blocked until Stripe credentials are configured. ${X402_OFF_FOR_CURRENCY_NOTE}`,
		};
	}
	const blockers = membershipStripeBlockers(config);
	if (blockers.length > 0) {
		return {
			path: `Stripe Checkout is available for local smoke coverage, but production still needs ${blockers.join(", ")}.`,
			launch: `Not launch-ready. Card checkout still needs ${blockers.join(", ")}.`,
		};
	}
	return {
		path: `Stripe Checkout is production-ready for this rule. ${X402_OFF_FOR_CURRENCY_NOTE}`,
		launch: `Ready for Stripe Checkout and verified webhooks. ${X402_OFF_FOR_CURRENCY_NOTE}`,
	};
}

type VerificationRuleValues = Pick<RuleFormValues, "scopeType" | "scopeKey" | "model"> & {
	ttlHours?: number | null;
	freeCount?: number | null;
	windowDays?: number | null;
};

interface ScopeShortcutPayload extends RuleFormValues {
	editingRuleId?: string;
}

interface SelectOption {
	label: string;
	value: RuleModel;
}

interface AdminRuleFilters {
	scopeType: "all" | RuleRecord["scopeType"];
	model: "all" | RuleModel;
}

interface RulePlanGroup {
	key: string;
	name: string;
	priceLabel: string;
	readerOutcome: string;
	previewLabel: string;
	targetSummary: string;
	starterRuleId: string;
}

type UrlReadiness =
	| { status: "missing" }
	| { status: "invalid" }
	| { status: "credentials" }
	| { status: "localhost" }
	| { status: "insecure" }
	| { status: "ready"; url: URL };

type StripeWebhookSecretMode = "missing" | "valid" | "invalid";

const DEFAULT_SMOKE_PATH = "/posts/building-for-the-long-term";

function isValidX402Network(network: string): boolean {
	return /^eip155:[1-9]\d*$/.test(network);
}

function classifyUrlReadiness(value: string | null): UrlReadiness {
	if (!value) {
		return { status: "missing" };
	}

	let parsed: URL;
	try {
		parsed = new URL(value);
	} catch {
		return { status: "invalid" };
	}

	if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
		return { status: "invalid" };
	}

	if (parsed.username || parsed.password) {
		return { status: "credentials" };
	}

	if (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1") {
		return { status: "localhost" };
	}

	if (parsed.protocol !== "https:") {
		return { status: "insecure" };
	}

	return { status: "ready", url: parsed };
}

function publicSiteUrlHasIgnoredParams(readiness: UrlReadiness): boolean {
	return (
		readiness.status === "ready" &&
		(readiness.url.search.length > 0 || readiness.url.hash.length > 0)
	);
}

function facilitatorUrlHasIgnoredParams(readiness: UrlReadiness): boolean {
	return (
		readiness.status === "ready" &&
		(readiness.url.search.length > 0 || readiness.url.hash.length > 0)
	);
}

function isReadyCanonicalPublicSiteUrl(readiness: UrlReadiness): boolean {
	return readiness.status === "ready" && !publicSiteUrlHasIgnoredParams(readiness);
}

function describeUrlState(readiness: UrlReadiness): string {
	switch (readiness.status) {
		case "missing":
			return "missing";
		case "invalid":
			return "invalid";
		case "credentials":
			return "embedded-credentials";
		case "localhost":
			return "localhost-only";
		case "insecure":
			return "http-only";
		case "ready":
			return publicSiteUrlHasIgnoredParams(readiness) ? "query-or-fragment" : "ready";
	}
}

function hasUsableStripeSecretKey(config: EmCashConfig): boolean {
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	return mode === "test" || mode === "live";
}

function describeStripeSecretKeyStatus(config: EmCashConfig): string {
	switch (classifyStripeSecretKeyMode(config.stripeSecretKey)) {
		case "missing":
			return "missing";
		case "test":
		case "live":
			return "set";
		case "unknown":
			return "invalid-prefix";
	}
}

function classifyStripeWebhookSecretMode(
	stripeWebhookSecret: string | null,
): StripeWebhookSecretMode {
	if (!stripeWebhookSecret) return "missing";
	return stripeWebhookSecret.startsWith("whsec_") ? "valid" : "invalid";
}

function describeStripeMode(config: EmCashConfig): string {
	switch (classifyStripeSecretKeyMode(config.stripeSecretKey)) {
		case "missing":
			return "Missing. Add a Stripe secret key before any card checkout.";
		case "test":
			return "Test mode (sk_test_ or rk_test_). Good for local Checkout and webhook verification, not production card traffic.";
		case "live":
			return "Live mode (sk_live_ or rk_live_). Pair it with an https PUBLIC_SITE_URL before production verification.";
		case "unknown":
			return "Configured, but the key prefix is unrecognized. Confirm whether it is a test or live key before production verification.";
	}
}

function buildDeploySmokeTarget(readiness: UrlReadiness): string | null {
	if (readiness.status !== "ready") {
		return null;
	}

	const target = new URL(readiness.url.toString());
	target.pathname = DEFAULT_SMOKE_PATH;
	target.search = "";
	target.hash = "";
	return target.toString();
}

function describeSmokeTargetOverrideHint(readiness: UrlReadiness, command: string): string {
	const deployTarget = buildDeploySmokeTarget(readiness);
	if (deployTarget) {
		return ` If localhost is unavailable, run EM_CASH_SMOKE_URL=${deployTarget} ${command}.`;
	}

	return ` If localhost is unavailable, set EM_CASH_SMOKE_URL to a reachable deployed post URL before rerunning ${command}.`;
}

function hasValidCreatorWallet(config: EmCashConfig): boolean {
	return classifyCreatorWalletStatus(config.creatorWallet) === "valid";
}

function describeSettlementNetwork(config: EmCashConfig): string {
	if (!isValidX402Network(config.x402Network)) {
		return `Invalid network id (${config.x402Network}). Use eip155:<chainId> before attempting x402 verification.`;
	}

	if (config.x402Network === "eip155:84532") {
		return "Base Sepolia test network. Good for smoke coverage, not production x402 settlement.";
	}

	return `Configured as ${config.x402Network}. Confirm the facilitator and asset are pointed at the intended production network.`;
}

function requiresProductionStripeKey(config: EmCashConfig): boolean {
	return classifyStripeSecretKeyMode(config.stripeSecretKey) !== "live";
}

function requiresProductionX402Network(config: EmCashConfig): boolean {
	return isValidX402Network(config.x402Network) && config.x402Network === "eip155:84532";
}

function describeStripeProductionBlocker(config: EmCashConfig): string | null {
	switch (classifyStripeSecretKeyMode(config.stripeSecretKey)) {
		case "test":
			return "a live STRIPE_SECRET_KEY for production card checkout";
		case "unknown":
			return "a confirmed Stripe secret key mode before production card checkout";
		default:
			return null;
	}
}

function describeX402ProductionBlocker(config: EmCashConfig): string | null {
	if (!isValidX402Network(config.x402Network)) {
		return "a valid EM_CASH_X402_NETWORK using eip155:<chainId> before x402 verification";
	}

	if (requiresProductionX402Network(config)) {
		return "a production x402 settlement network instead of Base Sepolia";
	}

	return null;
}

function describeScopeHint(scopeType: RuleFormValues["scopeType"]): string {
	switch (scopeType) {
		case "site":
			return 'Use the literal scope key "default" for a site-wide rule.';
		case "collection":
			return "Use the collection name only, for example posts.";
		case "content":
			return "Use collection/slug, for example posts/demo-post.";
	}
}

function buildRuleModelOptions(
	values: Pick<RuleFormValues, "scopeType" | "model">,
): SelectOption[] {
	const options: SelectOption[] = [
		{ label: "Per article", value: "per-article" },
		{ label: "Expiring article", value: "per-article-expiring" },
		{ label: "Day pass", value: "day-pass" },
		{ label: "Metered free", value: "metered-free" },
		{ label: "Membership", value: "subscription" },
	];

	if (values.scopeType !== "content") {
		return options;
	}

	const compatibleOptions = options.filter((option) => option.value !== "day-pass");
	if (values.model === "day-pass") {
		compatibleOptions.push({
			label: "Day pass (invalid for content scope)",
			value: "day-pass",
		});
	}

	return compatibleOptions;
}

function getScopeKeyExample(
	values: Pick<RuleFormValues, "scopeType">,
	config: EmCashConfig,
): string {
	const demoContentId = config.demoProtectedContentIds[0] ?? "posts/building-for-the-long-term";
	const [demoCollection = "posts"] = demoContentId.split("/");

	switch (values.scopeType) {
		case "site":
			return "default";
		case "collection":
			return demoCollection;
		case "content":
			return demoContentId;
	}
}

function describeScopeKeyStarter(
	values: Pick<RuleFormValues, "scopeType">,
	config: EmCashConfig,
): string {
	const example = getScopeKeyExample(values, config);
	switch (values.scopeType) {
		case "site":
			return 'Start with "default" to update the site-wide fallback rule.';
		case "collection":
			return `Start with ${example} to cover that entire collection.`;
		case "content":
			return `Start with ${example} to target one protected entry.`;
	}
}

function collectSuggestedCollections(input: {
	values: Pick<RuleFormValues, "scopeType" | "scopeKey">;
	config: EmCashConfig;
	rules: RuleRecord[];
	currentRuleId?: string;
}): string[] {
	const candidates: string[] = [];
	const pushCandidate = (value: string) => {
		const next = value.trim();
		if (!next || next.includes("/") || candidates.includes(next)) return;
		candidates.push(next);
	};

	if (input.values.scopeType === "collection") {
		pushCandidate(input.values.scopeKey);
	} else if (input.values.scopeType === "content") {
		const [collection] = input.values.scopeKey.split("/");
		if (collection) pushCandidate(collection);
	}

	for (const contentId of input.config.demoProtectedContentIds) {
		const [collection] = contentId.split("/");
		if (collection) pushCandidate(collection);
	}

	for (const rule of input.rules) {
		if (rule.id === input.currentRuleId) continue;
		if (rule.scopeType === "collection") {
			pushCandidate(rule.scopeKey);
		}
		if (rule.scopeType === "content") {
			const [collection] = rule.scopeKey.split("/");
			if (collection) pushCandidate(collection);
		}
	}

	return candidates.slice(0, 3);
}

function collectSuggestedContentScopeKeys(input: {
	values: Pick<RuleFormValues, "scopeType" | "scopeKey">;
	config: EmCashConfig;
	rules: RuleRecord[];
	currentRuleId?: string;
}): string[] {
	const candidates: string[] = [];
	const pushCandidate = (value: string) => {
		const next = value.trim();
		if (!/^[^/\s]+\/[^/\s]+$/.test(next) || candidates.includes(next)) return;
		candidates.push(next);
	};

	if (input.values.scopeType === "content") {
		pushCandidate(input.values.scopeKey);
	}

	for (const contentId of input.config.demoProtectedContentIds) {
		pushCandidate(contentId);
	}

	for (const rule of input.rules) {
		if (rule.id === input.currentRuleId || rule.scopeType !== "content") continue;
		pushCandidate(rule.scopeKey);
	}

	return candidates.slice(0, 3);
}

function buildScopeShortcutButtons(input: {
	values: RuleFormValues;
	config: EmCashConfig;
	rules: RuleRecord[];
	currentRuleId?: string;
}): ReturnType<typeof elements.button>[] {
	return buildScopeShortcutButtonsForValues({
		values: input.values,
		config: input.config,
		rules: input.rules,
		currentRuleId: input.currentRuleId,
	});
}

function buildScopeShortcutButtonsForValues(input: {
	values: RuleFormValues;
	config: EmCashConfig;
	rules: RuleRecord[];
	currentRuleId?: string;
}): ReturnType<typeof elements.button>[] {
	const payloadForScope = (
		scopeType: RuleFormValues["scopeType"],
		scopeKey: string,
	): ScopeShortcutPayload => ({
		scopeType,
		scopeKey,
		model: input.values.model,
		priceUsd: input.values.priceUsd,
		previewWords: input.values.previewWords,
		ttlHours: input.values.ttlHours,
		freeCount: input.values.freeCount,
		windowDays: input.values.windowDays,
		editingRuleId: input.currentRuleId,
	});
	const articleScopeKey =
		collectSuggestedContentScopeKeys(input)[0] ??
		getScopeKeyExample({ scopeType: "content" }, input.config);
	const collectionScopeKey =
		collectSuggestedCollections(input)[0] ??
		getScopeKeyExample({ scopeType: "collection" }, input.config);
	const buttons: ReturnType<typeof elements.button>[] = [];

	if (input.values.model !== "day-pass") {
		buttons.push(
			elements.button(
				"apply_rule_scope_shortcut",
				describeScopeShortcutLabel("content", articleScopeKey),
				{
					value: JSON.stringify(payloadForScope("content", articleScopeKey)),
				},
			),
		);
	}

	buttons.push(
		elements.button(
			"apply_rule_scope_shortcut",
			describeScopeShortcutLabel("collection", collectionScopeKey),
			{
				value: JSON.stringify(payloadForScope("collection", collectionScopeKey)),
			},
		),
		elements.button("apply_rule_scope_shortcut", "Apply site-wide", {
			value: JSON.stringify(payloadForScope("site", "default")),
		}),
	);

	return buttons;
}

function describeScopeShortcutLabel(
	scopeType: RuleFormValues["scopeType"],
	scopeKey: string,
): string {
	switch (scopeType) {
		case "site":
			return "Apply site-wide";
		case "collection":
			return `Apply to collection: ${scopeKey}`;
		case "content":
			return `Apply to article: ${scopeKey}`;
	}
}

function describePresetName(values: Pick<RuleRecord, "scopeType" | "model">): string {
	if (isTermScope(values.scopeType)) return "Term protection";
	if (values.scopeType === "path") return "Path protection";
	switch (values.model) {
		case "reader-access": return "Reader access";
		case "per-article":
			return values.scopeType === "content" ? "Article unlock" : "Unlock preset";
		case "per-article-expiring":
			return "Timed article unlock";
		case "day-pass":
			return values.scopeType === "site" ? "Site pass" : "Collection pass";
		case "metered-free":
			return "Metered collection";
		case "subscription":
			return values.scopeType === "site"
				? "Site membership"
				: values.scopeType === "collection"
					? "Collection membership"
					: "Article membership";
		case "free":
			// Free plans are created on their own admin page, never this form.
			return "Free membership";
	}
}

function describeApplyTargetSummary(
	values: Pick<RuleFormValues, "scopeType" | "scopeKey">,
	config: EmCashConfig,
): string {
	if (values.scopeType === "site") {
		return 'Site-wide fallback. Readers use this only when no collection or article rule overrides the "default" scope.';
	}

	const example = getScopeKeyExample(values, config);
	const scopeKey = values.scopeKey.trim() || example;

	if (values.scopeType === "collection") {
		return `Collection-wide. Start with ${scopeKey} to cover that collection unless an entry, tag or category rule overrides it.`;
	}

	if (/^[^/\s]+\/[^/\s]+$/.test(scopeKey)) {
		return `One article. Start with ${scopeKey} to target that protected entry directly.`;
	}

	return `One article. Start with ${example} to target a protected entry directly.`;
}

function describeCustomTargetGuidance(
	values: Pick<RuleFormValues, "scopeType" | "scopeKey">,
	config: EmCashConfig,
): string {
	const example = getScopeKeyExample(values, config);

	switch (values.scopeType) {
		case "site":
			return 'The site-wide shortcut is the common case. If you edit manually, keep Target name as "default".';
		case "collection":
			return `The collection shortcut is the common case. Change Target name only when you need a different collection, for example ${example}.`;
		case "content":
			return `The article shortcut is the common case. Change Target name only when you need a different article, for example ${example}.`;
	}
}

function describeRuleHeadline(
	rule: Pick<RuleRecord, "scopeType" | "scopeKey" | "model" | "name">,
): string {
	const target =
		rule.scopeType === "site"
			? "site-wide"
			: rule.scopeType === "collection"
				? rule.scopeKey
				: rule.scopeKey;

	// A membership plan with a name leads with it, so plans on one scope can
	// be told apart.
	const name = isSubscriptionRule(rule) && rule.name ? `${rule.name} · ` : "";
	return `${name}${describePresetName(rule)} · ${target}`;
}

function describeDraftSummaryTarget(values: Pick<RuleFormValues, "scopeType" | "scopeKey">): string {
	const scopeKey = values.scopeKey.trim();

	switch (values.scopeType) {
		case "site":
			return "the site";
		case "collection":
			return scopeKey ? `the ${scopeKey} collection` : "one collection";
		case "content":
			return /^[^/\s]+\/[^/\s]+$/.test(scopeKey) ? scopeKey : "one article";
	}
}

function describeRuleTarget(rule: Pick<RuleRecord, "scopeType" | "scopeKey">): string {
	switch (rule.scopeType) {
		case "term":
		case "tag":
		case "category":
		case "path":
			return `${rule.scopeType} ${rule.scopeKey}`;
		case "site":
			return "site-wide";
		case "collection":
			return `collection ${rule.scopeKey}`;
		case "content":
			return `article ${rule.scopeKey}`;
	}
}

function describeScopeCoverage(values: Pick<RuleFormValues, "scopeType" | "scopeKey">): string {
	if (values.scopeType === "collection" && !values.scopeKey.trim()) {
		return "Add a collection name to show which protected entries this rule would cover.";
	}
	if (values.scopeType === "content" && !/^[^/\s]+\/[^/\s]+$/.test(values.scopeKey)) {
		return "Add collection/slug to show which protected entry this rule would cover.";
	}

	switch (values.scopeType) {
		case "site":
			return "Covers every protected page that falls back to the default site rule.";
		case "collection":
			return `Covers every protected entry in the ${values.scopeKey} collection unless an entry, tag or category rule overrides it.`;
		case "content":
			return `Covers only ${values.scopeKey}.`;
	}
}

function priorityRankForScopeType(scopeType: RuleRecord["scopeType"]): number {
	switch (scopeType) {
		case "content":
			return 0;
		case "path":
			return 0.5;
		case "term":
		case "tag":
		case "category":
			return 1;
		case "collection":
			return 2;
		case "site":
			return 3;
	}
}

function describePriorityTier(values: Pick<RuleFormValues, "scopeType" | "scopeKey">): string {
	if (values.scopeType === "collection" && !values.scopeKey.trim()) {
		return "Tier 3 override. Add a collection scope key to compare this draft with the site default and entry or term overrides.";
	}
	if (values.scopeType === "content" && !/^[^/\s]+\/[^/\s]+$/.test(values.scopeKey)) {
		return "Tier 1 override. Add collection/slug to compare this draft with broader rules.";
	}

	switch (values.scopeType) {
		case "content":
			return `Tier 1 override. Highest-priority rule for ${values.scopeKey}.`;
		case "collection":
			return `Tier 3 override. Applies across ${values.scopeKey} unless an entry or term rule takes precedence.`;
		case "site":
			return 'Tier 4 fallback. Applies where no entry, tag, category or collection rule takes precedence.';
	}
}

function compareRulesForDisplay(left: RuleRecord, right: RuleRecord): number {
	const rankDelta =
		priorityRankForScopeType(left.scopeType) - priorityRankForScopeType(right.scopeType);
	if (rankDelta !== 0) return rankDelta;

	const scopeKeyDelta = left.scopeKey.localeCompare(right.scopeKey);
	if (scopeKeyDelta !== 0) return scopeKeyDelta;

	return right.updatedAt.localeCompare(left.updatedAt);
}

function titleizeRuleModel(model: RuleModel): string {
	switch (model) {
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

function titleizeScopeType(scopeType: RuleRecord["scopeType"]): string {
	switch (scopeType) {
		case "term": return "Taxonomy term";
		case "tag": return "Tag";
		case "path": return "Path";
		case "category": return "Category";
		case "content":
			return "Content";
		case "collection":
			return "Collection";
		case "site":
			return "Site";
	}
}

function formatRuleCount(count: number): string {
	return `${count} rule${count === 1 ? "" : "s"}`;
}

function buildFilterOptions<Value extends string>(input: {
	values: Value[];
	selectedValue: "all" | Value;
	getCount: (value: Value) => number;
	formatLabel: (value: Value) => string;
	allLabel: string;
}): Array<{ label: string; value: "all" | Value }> {
	const positiveOptions = input.values
		.map((value) => ({ value, count: input.getCount(value) }))
		.filter((option) => option.count > 0)
		.map((option) => ({
			label: `${input.formatLabel(option.value)} (${formatRuleCount(option.count)})`,
			value: option.value,
		}));

	if (
		input.selectedValue !== "all" &&
		!positiveOptions.some((option) => option.value === input.selectedValue)
	) {
		positiveOptions.push({
			label: `${input.formatLabel(input.selectedValue)} (0 rules)`,
			value: input.selectedValue,
		});
	}

	return [{ label: input.allLabel, value: "all" }, ...positiveOptions];
}

function encodeRuleFilterPreset(filters: AdminRuleFilters): string {
	return JSON.stringify(filters);
}

function topActiveAlternative<Value extends string>(input: {
	selectedValue: "all" | Value;
	options: Array<{ value: "all" | Value; label: string }>;
}): Value | null {
	for (const option of input.options) {
		if (option.value === "all" || option.value === input.selectedValue) {
			continue;
		}
		return option.value;
	}

	return null;
}

function buildRuleFilterPresetButtons(input: {
	filters: AdminRuleFilters;
	scopeTypeOptions: Array<{ label: string; value: "all" | RuleRecord["scopeType"] }>;
	modelOptions: Array<{ label: string; value: "all" | RuleModel }>;
}): ReturnType<typeof elements.button>[] {
	const { filters, scopeTypeOptions, modelOptions } = input;
	const buttons: ReturnType<typeof elements.button>[] = [];
	const hasActiveFilters = filters.scopeType !== "all" || filters.model !== "all";

	if (filters.scopeType !== "all") {
		buttons.push(
			elements.button("rule_filter_preset", "Show all scopes", {
				value: encodeRuleFilterPreset({
					...filters,
					scopeType: "all",
				}),
			}),
		);
	}

	if (filters.model !== "all") {
		buttons.push(
			elements.button("rule_filter_preset", "Show all models", {
				value: encodeRuleFilterPreset({
					...filters,
					model: "all",
				}),
			}),
		);
	}

	const alternateScopeType = topActiveAlternative({
		selectedValue: filters.scopeType,
		options: scopeTypeOptions,
	});
	if (filters.scopeType !== "all" && alternateScopeType) {
		buttons.push(
			elements.button("rule_filter_preset", `Try ${titleizeScopeType(alternateScopeType)}`, {
				value: encodeRuleFilterPreset({
					...filters,
					scopeType: alternateScopeType,
				}),
			}),
		);
	}

	const alternateModel = topActiveAlternative({
		selectedValue: filters.model,
		options: modelOptions,
	});
	if (filters.model !== "all" && alternateModel) {
		buttons.push(
			elements.button("rule_filter_preset", `Try ${titleizeRuleModel(alternateModel)}`, {
				value: encodeRuleFilterPreset({
					...filters,
					model: alternateModel,
				}),
			}),
		);
	}

	if (hasActiveFilters) {
		buttons.push(
			elements.button("rule_filter_preset", "Reset filters", {
				style: "primary",
				value: encodeRuleFilterPreset({
					scopeType: "all",
					model: "all",
				}),
			}),
		);
	}

	return buttons;
}

function filterRules(rules: RuleRecord[], filters: AdminRuleFilters): RuleRecord[] {
	return rules.filter((rule) => {
		if (filters.scopeType !== "all" && rule.scopeType !== filters.scopeType) {
			return false;
		}
		if (filters.model !== "all" && rule.model !== filters.model) {
			return false;
		}
		return true;
	});
}

function hasActiveRuleFilters(filters: AdminRuleFilters): boolean {
	return filters.scopeType !== "all" || filters.model !== "all";
}

function describeFilteredRuleSet(input: {
	filters: AdminRuleFilters;
	filteredCount: number;
	totalCount: number;
}): string {
	const { filters, filteredCount, totalCount } = input;
	if (filters.scopeType === "all" && filters.model === "all") {
		return `Showing all ${formatRuleCount(totalCount)} in precedence order.`;
	}

	const slices: string[] = [];
	if (filters.scopeType !== "all") {
		slices.push(`${titleizeScopeType(filters.scopeType).toLowerCase()} scope`);
	}
	if (filters.model !== "all") {
		slices.push(titleizeRuleModel(filters.model).toLowerCase());
	}

	return `Showing ${formatRuleCount(filteredCount)} matching ${slices.join(" + ")} filters out of ${formatRuleCount(totalCount)} total.`;
}

function countOverridingContentRules(
	rules: RuleRecord[],
	collection: string,
	currentRuleId?: string,
): number {
	return rules.filter(
		(rule) =>
			rule.id !== currentRuleId &&
			rule.scopeType === "content" &&
			rule.scopeKey.startsWith(`${collection}/`),
	).length;
}

function describeRulePrecedence(input: {
	values: Pick<RuleFormValues, "scopeType" | "scopeKey">;
	rules: RuleRecord[];
	currentRuleId?: string;
}): string {
	const { values, rules, currentRuleId } = input;
	if (values.scopeType === "collection" && !values.scopeKey.trim()) {
		return "Add a collection scope key to see whether this draft would override the site fallback or conflict with saved content rules.";
	}
	if (values.scopeType === "content" && !/^[^/\s]+\/[^/\s]+$/.test(values.scopeKey)) {
		return "Add collection/slug to see whether this draft would override a saved collection rule or the site fallback.";
	}

	const otherRules = rules.filter((rule) => rule.id !== currentRuleId);
	const siteRule = otherRules.find(
		(rule) => rule.scopeType === "site" && rule.scopeKey === "default",
	);

	switch (values.scopeType) {
		case "site": {
			const collectionCount = otherRules.filter((rule) => rule.scopeType === "collection").length;
			const contentCount = otherRules.filter((rule) => rule.scopeType === "content").length;
			const termCount = otherRules.filter((rule) => isTermScope(rule.scopeType)).length;
			if (collectionCount + contentCount + termCount === 0) {
				return "Lowest priority fallback rule. It applies everywhere that does not have a collection or content override.";
			}

			const parts: string[] = [];
			if (termCount) parts.push(`${termCount} tag or category rule${termCount === 1 ? "" : "s"}`);
			if (collectionCount > 0) {
				parts.push(`${collectionCount} collection override${collectionCount === 1 ? "" : "s"}`);
			}
			if (contentCount > 0) {
				parts.push(`${contentCount} content override${contentCount === 1 ? "" : "s"}`);
			}
			return `Lowest priority fallback rule. ${parts.join(" and ")} already take precedence over the site default.`;
		}
		case "collection": {
			if (otherRules.some((rule) => isTermScope(rule.scopeType))) {
				return `Applies across ${values.scopeKey} unless an entry, tag or category rule covers the entry.`;
			}
			const overridingContentCount = countOverridingContentRules(
				rules,
				values.scopeKey,
				currentRuleId,
			);
			if (overridingContentCount > 0 && siteRule) {
				return `Overrides the site default for ${values.scopeKey}, except ${overridingContentCount} saved content override${overridingContentCount === 1 ? "" : "s"} in this collection.`;
			}
			if (overridingContentCount > 0) {
				return `Highest saved rule for ${values.scopeKey} overall, except ${overridingContentCount} content override${overridingContentCount === 1 ? "" : "s"} in this collection.`;
			}
			if (siteRule) {
				return `Overrides the site default for every protected ${values.scopeKey} entry unless an entry or term rule takes precedence.`;
			}
			return `Highest saved rule for every protected ${values.scopeKey} entry unless an entry or term rule takes precedence.`;
		}
		case "content": {
			if (otherRules.some((rule) => isTermScope(rule.scopeType))) {
				return `Highest priority rule for ${values.scopeKey}. It overrides matching term, collection and site rules.`;
			}
			const [collection] = values.scopeKey.split("/");
			const collectionRule = otherRules.find(
				(rule) => rule.scopeType === "collection" && rule.scopeKey === collection,
			);
			if (collectionRule && siteRule) {
				return `Highest priority rule for ${values.scopeKey}. It overrides both the ${collection} collection rule and the site default for this entry.`;
			}
			if (collectionRule) {
				return `Highest priority rule for ${values.scopeKey}. It overrides the ${collection} collection rule for this entry.`;
			}
			if (siteRule) {
				return `Highest priority rule for ${values.scopeKey}. It overrides the site default for this entry.`;
			}
			return `Highest priority rule for ${values.scopeKey}. No broader saved rule currently competes with it.`;
		}
	}
}

function describeSavedScopeStatus(input: {
	values: Pick<RuleFormValues, "scopeType" | "scopeKey" | "model">;
	rules: RuleRecord[];
	currentRuleId?: string;
	currency: string;
}): string {
	const { values, rules, currentRuleId, currency } = input;
	if (values.scopeType === "collection" && !values.scopeKey.trim()) {
		return "Add a collection scope key to check whether a saved rule already exists for this collection.";
	}
	if (values.scopeType === "content" && !/^[^/\s]+\/[^/\s]+$/.test(values.scopeKey)) {
		return "Add collection/slug to check whether a saved content rule already exists for this entry.";
	}

	const rulesOnScope = rules.filter(
		(rule) => rule.scopeType === values.scopeType && rule.scopeKey === values.scopeKey,
	);
	const duplicate = findScopeConflict(
		{ id: currentRuleId, model: values.model, scopeType: values.scopeType },
		rulesOnScope,
	);
	if (duplicate) {
		return `A saved ${values.scopeType}:${values.scopeKey} rule already exists (${formatRuleCollisionSummary(duplicate, currency)}). Edit that rule instead of creating another one for the same scope.`;
	}
	const otherPlans = rulesOnScope.filter((rule) => rule.id !== currentRuleId);
	if (otherPlans.length > 0) {
		return `This scope already has ${otherPlans.length === 1 ? "a membership plan" : `${otherPlans.length} membership plans`}. This one is added beside ${otherPlans.length === 1 ? "it" : "them"}: a member of any of them can read the same content, and the oldest plan decides the preview.`;
	}

	if (values.scopeType === "content") {
		const [collection] = values.scopeKey.split("/");
		const collectionRule = rules.find(
			(rule) => rule.id !== currentRuleId && rule.scopeType === "collection" && rule.scopeKey === collection,
		);
		const siteRule = rules.find(
			(rule) => rule.id !== currentRuleId && rule.scopeType === "site" && rule.scopeKey === "default",
		);
		if (collectionRule && siteRule) {
			return `No duplicate saved scope. This draft would override both the ${collection} collection rule and the site default for one entry.`;
		}
		if (collectionRule) {
			return `No duplicate saved scope. This draft would override the ${collection} collection rule for one entry.`;
		}
		if (siteRule) {
			return "No duplicate saved scope. This draft would override the site default for one entry.";
		}
	}

	if (values.scopeType === "collection") {
		const siteRule = rules.find(
			(rule) => rule.id !== currentRuleId && rule.scopeType === "site" && rule.scopeKey === "default",
		);
		if (siteRule) {
			return `No duplicate saved scope. This draft would replace the site default across the ${values.scopeKey} collection unless an entry or term rule takes precedence.`;
		}
	}

	if (values.scopeType === "site") {
		return 'No duplicate saved scope. Saving this draft updates the fallback "default" rule for every uncovered protected page.';
	}

	return "No duplicate saved scope. This draft adds a new rule without replacing another saved scope.";
}

function describeDraftSaveStatus(input: {
	values: RuleFormValues;
	rules: RuleRecord[];
	currentRuleId?: string;
	currency: string;
}): string {
	const { values, rules, currentRuleId, currency } = input;
	const scopeKey = values.scopeKey.trim();

	if (values.scopeType === "collection") {
		if (!scopeKey) {
			return "Cannot save yet. Add a collection scope key, for example posts.";
		}
		if (scopeKey.includes("/")) {
			return "Cannot save yet. Collection rules use the collection name only, for example posts.";
		}
	}

	if (values.scopeType === "content") {
		if (!scopeKey) {
			return "Cannot save yet. Add collection/slug, for example posts/demo-post.";
		}
		if (!/^[^/\s]+\/[^/\s]+$/.test(scopeKey)) {
			return "Cannot save yet. Content rules use collection/slug, for example posts/demo-post.";
		}
	}

	if (values.model === "day-pass" && values.scopeType === "content") {
		return "Cannot save yet. Change the day-pass scope to site or collection.";
	}

	if (!isWholeMinorUnitPrice(values.priceUsd)) {
		return `Cannot save yet. Use ${describeWholeMinorUnits(currency)} for pricing, for example 0.05.`;
	}

	if (values.model === "per-article-expiring" && values.ttlHours === undefined) {
		return "Cannot save yet. Add TTL hours for the expiring unlock window.";
	}

	if (values.model === "metered-free") {
		if (values.freeCount === undefined && values.windowDays === undefined) {
			return "Cannot save yet. Add free count and window days for the meter.";
		}
		if (values.freeCount === undefined) {
			return "Cannot save yet. Add free count for the meter.";
		}
		if (values.windowDays === undefined) {
			return "Cannot save yet. Add window days for the meter.";
		}
	}

	const duplicate = findScopeConflict(
		{ id: currentRuleId, model: values.model, scopeType: values.scopeType },
		rules.filter((rule) => rule.scopeType === values.scopeType && rule.scopeKey === scopeKey),
	);
	if (duplicate) {
		return `Cannot save yet. ${values.scopeType}:${scopeKey} already exists as ${formatRuleCollisionSummary(duplicate, currency)}.`;
	}

	return currentRuleId
		? "Ready to save. This draft can update the existing rule."
		: "Ready to save. This draft can be created.";
}

function describeDraftPrimaryAction(input: {
	values: RuleFormValues;
	rules: RuleRecord[];
	currentRuleId?: string;
	currency: string;
}): string {
	const saveStatus = describeDraftSaveStatus(input);
	if (saveStatus.startsWith("Cannot save yet. ")) {
		return saveStatus.replace("Cannot save yet. ", "");
	}

	return input.currentRuleId ? "Save to update this plan." : "Save to create this plan.";
}

function describeReaderExperience(
	values: RuleFormValues,
	config: EmCashConfig,
): string {
	switch (values.model) {
		case "reader-access": return "Verified sign-in or a named capability opens this entry.";
		case "metered-free":
			if (values.freeCount === undefined && values.windowDays === undefined) {
				return "Requires free count and window days before the metered reader experience is complete.";
			}
			if (values.freeCount === undefined) {
				return `Requires free count before the ${values.windowDays ?? config.defaultWindowDays}-day meter can be saved.`;
			}
			if (values.windowDays === undefined) {
				return `Requires window days before the ${values.freeCount}-read meter can be saved.`;
			}
			return `Free ${values.freeCount ?? config.defaultFreeCount} reads every ${
				values.windowDays ?? config.defaultWindowDays
			} days before payment is required.`;
		case "day-pass":
			return "Unlocks the matched site or collection for 24 hours after payment.";
		case "per-article-expiring":
			if (values.ttlHours === undefined) {
				return "Requires TTL hours before the expiring unlock window can be saved.";
			}
			return `Unlocks a single article for ${
				values.ttlHours ?? config.defaultTtlHours
			} hours after payment.`;
		case "per-article":
			return "Unlocks a single article with no expiry.";
		case "subscription":
			return `Unlocks ${describeMembershipScope(values.scopeType)} while a membership is active: ${describeMembershipTerms(values, config.currency)}.`;
		case "free":
			// Free plans are created on their own admin page, never this form.
			return "Unlocks the plan's scope while the free membership is active.";
	}
}

function describeDraftSummary(input: {
	values: RuleFormValues;
	config: EmCashConfig;
	rules: RuleRecord[];
	currentRuleId?: string;
}): string {
	const { values, config, rules, currentRuleId } = input;

	return `${describePresetName(values)} at ${formatMoney(values.priceUsd, config.currency)} for ${describeDraftSummaryTarget(values)}. ${describeReaderExperience(values, config)} ${describeDraftPrimaryAction({
		values,
		rules,
		currentRuleId,
		currency: config.currency,
	})}`;
}

function describeRequiredInputs(values: RuleFormValues, currency: string): string {
	if (!isWholeMinorUnitPrice(values.priceUsd)) {
		return `Use ${describeWholeMinorUnits(currency)} for the price, for example 0.05.`;
	}
	if (values.model === "per-article-expiring" && values.ttlHours === undefined) {
		return "Add TTL hours to save this expiring rule.";
	}
	if (values.model === "metered-free") {
		const missing: string[] = [];
		if (values.freeCount === undefined) missing.push("free count");
		if (values.windowDays === undefined) missing.push("window days");
		if (missing.length > 0) {
			return `Add ${missing.join(" and ")} to save this metered rule.`;
		}
	}
	return "All rule-specific inputs are present.";
}

function describeCardSupport(
	model: RuleModel,
	config: EmCashConfig,
): string {
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	if (!config.stripeSecretKey) {
		return "Unavailable until STRIPE_SECRET_KEY is configured.";
	}
	if (!hasUsableStripeSecretKey(config)) {
		return "Unavailable until STRIPE_SECRET_KEY uses an sk_test_, sk_live_, rk_test_ or rk_live_ prefix.";
	}
	if (model === "metered-free" || model === "per-article-expiring") {
		return "Not supported for this rule model in Stripe v1.";
	}
	if (config.checkoutEnabled === false) return CHECKOUT_CLOSED_NOTE;
	if (stripeWebhookSecretMode === "valid") {
		return "Supported, with verified webhook completion enabled.";
	}
	if (stripeWebhookSecretMode === "invalid") {
		return "Supported, but STRIPE_WEBHOOK_SECRET format looks invalid, so verified webhook completion is blocked.";
	}
	return "Supported, but still missing STRIPE_WEBHOOK_SECRET for verified webhook completion.";
}

function describeCryptoSupport(config: EmCashConfig): string {
	switch (classifyCreatorWalletStatus(config.creatorWallet)) {
		case "valid":
			return "Enabled for programmatic x402 payment-required replays.";
		case "invalid":
			return "Unavailable until EM_CASH_CREATOR_WALLET is replaced with a valid 0x-prefixed EVM address.";
		case "missing":
			return "Unavailable until EM_CASH_CREATOR_WALLET is configured.";
	}
}

const MEMBERSHIP_X402_NOTE =
	"Not offered on membership rules. Memberships are sold by card through Stripe Billing.";

function describeCryptoSupportForModel(model: RuleModel, config: EmCashConfig): string {
	if (model === "subscription") return MEMBERSHIP_X402_NOTE;
	if (!siteOffersX402(config)) return `Not offered. ${X402_REQUIRES_USD_REASON}`;
	return describeCryptoSupport(config);
}

function describeX402PrerequisitesForModel(model: RuleModel, config: EmCashConfig): string {
	if (model === "subscription") return "Not applicable to membership rules.";
	if (!siteOffersX402(config)) {
		return "Not applicable while this site does not charge in US dollars.";
	}
	return describeX402Prerequisites(config);
}

function describeStripePrerequisites(
	values: Pick<RuleFormValues, "scopeType" | "model">,
	config: EmCashConfig,
): string {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	if (values.model === "metered-free" || values.model === "per-article-expiring") {
		return "Not applicable for this rule model in Stripe v1.";
	}
	if (values.model === "day-pass" && values.scopeType === "content") {
		return 'Blocked by rule shape. Day passes must target "site" or "collection" before Stripe can be verified.';
	}

	const statuses = [
		`STRIPE_SECRET_KEY: ${describeStripeSecretKeyStatus(config)}`,
		...(config.checkoutEnabled === false ? ["EM_CASH_CHECKOUT_ENABLED: false (new Checkout sessions closed)"] : []),
		`PUBLIC_SITE_URL: ${describeUrlState(publicSiteUrl)}`,
		`STRIPE_WEBHOOK_SECRET: ${
			stripeWebhookSecretMode === "missing"
				? "missing"
				: stripeWebhookSecretMode === "invalid"
					? "invalid-format"
					: "set"
		}`,
	];
	return statuses.join(" · ");
}

function describeX402Prerequisites(
	config: EmCashConfig,
): string {
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	return [
		`EM_CASH_CREATOR_WALLET: ${
			creatorWalletStatus === "valid"
				? "set"
				: creatorWalletStatus === "invalid"
					? "invalid-format"
					: "missing"
		}`,
		`X402_FACILITATOR_URL: ${describeUrlState(facilitatorUrl)}`,
		`EM_CASH_X402_PAYER_PRIVATE_KEY: ${config.x402PayerPrivateKeyAvailable ? "available locally for pnpm smoke:x402" : "missing locally for pnpm smoke:x402"}`,
	].join(" · ");
}

function describeRuleConstraint(values: RuleFormValues): string {
	if (values.model === "day-pass" && values.scopeType === "content") {
		return "Invalid combination. Day passes must target the site or a collection, not a single article.";
	}
	if (values.model === "per-article-expiring") {
		return "Requires TTL hours and currently relies on x402/browser-preview flows instead of Stripe Checkout.";
	}
	if (values.model === "metered-free") {
		return "Requires both free count and window days, and currently relies on x402/browser-preview flows instead of Stripe Checkout.";
	}
	if (values.model === "subscription") {
		return "Memberships renew through Stripe Billing and are sold by card only. x402 is not offered on membership rules.";
	}
	return "Valid scope and model combination for the current EmDash Memberships checkout flows.";
}

function describeRecommendedCheckoutPath(
	values: RuleFormValues,
	config: EmCashConfig,
): string {
	if (config.checkoutEnabled === false && stripeSupportsModel(values.model)) return CHECKOUT_CLOSED_NOTE;
	if (values.model === "day-pass" && values.scopeType === "content") {
		return "Change the scope to site or collection before saving this rule.";
	}
	const currencyBlock = describeCurrencyBlock(values.model, config);
	if (currencyBlock) return currencyBlock;
	const cardOnly = describeCardOnlyReadiness(values.model, config);
	if (cardOnly) return cardOnly.path;
	if (values.model === "subscription") {
		if (!hasUsableStripeSecretKey(config)) {
			return "No live payment path is configured. Memberships are sold by card, so add Stripe credentials.";
		}
		const blockers = membershipStripeBlockers(config);
		return blockers.length > 0
			? `Stripe Checkout is available for local smoke coverage, but production still needs ${blockers.join(", ")}.`
			: "Stripe Checkout is production-ready for this membership. Send the customer.subscription and invoice events to the webhook so renewals keep access current.";
	}

	const stripeSupported =
		stripeSupportsModel(values.model);
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const stripeAvailable = hasUsableStripeSecretKey(config) && stripeSupported;
	const x402Available = hasValidCreatorWallet(config);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	const stripeProductionReady =
		stripeAvailable &&
		!requiresProductionStripeKey(config) &&
		stripeWebhookSecretMode === "valid" &&
		isReadyCanonicalPublicSiteUrl(publicSiteUrl);
	const x402ProductionReady =
		x402Available &&
		facilitatorUrl.status === "ready" &&
		!facilitatorUrlHasIgnoredParams(facilitatorUrl) &&
		!requiresProductionX402Network(config);
	const productionBlockers: string[] = [];

	if (stripeAvailable && !stripeProductionReady) {
		if (requiresProductionStripeKey(config)) {
			productionBlockers.push("a live STRIPE_SECRET_KEY");
		}
		if (!isReadyCanonicalPublicSiteUrl(publicSiteUrl)) {
			productionBlockers.push("a live https PUBLIC_SITE_URL");
		}
		if (stripeWebhookSecretMode !== "valid") {
			productionBlockers.push("STRIPE_WEBHOOK_SECRET");
		}
	}

	if (x402Available && !x402ProductionReady) {
		if (facilitatorUrl.status !== "ready") {
			productionBlockers.push("a live https X402_FACILITATOR_URL");
		}
		if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
			productionBlockers.push("a clean X402_FACILITATOR_URL");
		}
		if (requiresProductionX402Network(config)) {
			productionBlockers.push("a production x402 settlement network");
		}
	}

	if (stripeProductionReady && x402ProductionReady) {
		return "Run both payment paths: Stripe Checkout for card buyers and x402 replay for programmatic buyers.";
	}
	if (stripeProductionReady) {
		return "Stripe Checkout is production-ready for this rule. Add EM_CASH_CREATOR_WALLET if you also want x402 replay.";
	}
	if (x402ProductionReady) {
		return values.model === "per-article-expiring" || values.model === "metered-free"
			? "x402 replay is the production-ready payment path for this rule model in v1."
			: "x402 replay is the only production-ready payment path until Stripe is launch-ready.";
	}
	if (stripeAvailable && x402Available) {
		return `No production-ready payment path yet. Use Stripe Checkout and x402 replay for local smoke coverage, then finish ${productionBlockers.join(", ")} before launch.`;
	}
	if (stripeAvailable) {
		return `Stripe Checkout is available for local smoke coverage, but production still needs ${productionBlockers.join(", ")}.`;
	}
	if (x402Available) {
		if (productionBlockers.length > 0) {
			return `x402 replay is available for local smoke coverage, but production still needs ${productionBlockers.join(", ")}.`;
		}
		return values.model === "per-article-expiring" || values.model === "metered-free"
			? "x402 replay is the live payment path for this rule model in v1."
			: "x402 replay is the only live payment path until Stripe credentials are configured.";
	}
	if (values.model === "per-article-expiring" || values.model === "metered-free") {
		return "No live payment path is configured. Add EM_CASH_CREATOR_WALLET to test this rule model end to end.";
	}
	return "No live payment path is configured. Add Stripe credentials for card checkout or EM_CASH_CREATOR_WALLET for x402 replay.";
}

function describeLaunchReadiness(
	values: Pick<RuleFormValues, "scopeType" | "model">,
	config: EmCashConfig,
): string {
	if (config.checkoutEnabled === false && stripeSupportsModel(values.model)) return CHECKOUT_CLOSED_NOTE;
	if (values.model === "day-pass" && values.scopeType === "content") {
		return "Blocked until the scope changes to site or collection.";
	}
	const currencyBlock = describeCurrencyBlock(values.model, config);
	if (currencyBlock) return currencyBlock;
	const cardOnly = describeCardOnlyReadiness(values.model, config);
	if (cardOnly) return cardOnly.launch;
	if (values.model === "subscription") {
		if (!hasUsableStripeSecretKey(config)) {
			return "Blocked until Stripe credentials are configured. Memberships are sold by card only.";
		}
		const blockers = membershipStripeBlockers(config);
		return blockers.length > 0
			? `Not launch-ready. Memberships still need ${blockers.join(", ")}.`
			: "Ready for Stripe Checkout and verified webhooks. Memberships are sold by card only.";
	}

	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const stripeModelSupported =
		stripeSupportsModel(values.model);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	const stripeReady =
		stripeModelSupported &&
		!requiresProductionStripeKey(config) &&
		stripeWebhookSecretMode === "valid" &&
		isReadyCanonicalPublicSiteUrl(publicSiteUrl);
	const x402Ready =
		hasValidCreatorWallet(config) &&
		facilitatorUrl.status === "ready" &&
		!facilitatorUrlHasIgnoredParams(facilitatorUrl) &&
		!requiresProductionX402Network(config);

	if (stripeReady && x402Ready) {
		return "Ready for Stripe Checkout, verified webhooks, and x402 replay.";
	}

	if (!stripeModelSupported) {
		if (x402Ready) {
			return "Ready for x402 replay only. Stripe Checkout does not support this rule model in v1.";
		}

		const missing: string[] = [];
		if (classifyCreatorWalletStatus(config.creatorWallet) === "missing") {
			missing.push("EM_CASH_CREATOR_WALLET for x402 replay");
		}
		if (classifyCreatorWalletStatus(config.creatorWallet) === "invalid") {
			missing.push("a valid EM_CASH_CREATOR_WALLET for x402 replay");
		}
		if (hasValidCreatorWallet(config) && facilitatorUrl.status === "invalid") {
			missing.push("a valid X402_FACILITATOR_URL for x402 verification");
		}
		if (hasValidCreatorWallet(config) && facilitatorUrl.status === "credentials") {
			missing.push("an X402_FACILITATOR_URL without embedded credentials for x402 verification");
		}
		if (hasValidCreatorWallet(config) && facilitatorUrl.status === "localhost") {
			missing.push("a non-local X402_FACILITATOR_URL for live x402 verification");
		}
		if (hasValidCreatorWallet(config) && facilitatorUrl.status === "insecure") {
			missing.push("an https X402_FACILITATOR_URL for secure x402 verification");
		}
		if (hasValidCreatorWallet(config) && facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
			missing.push("a clean X402_FACILITATOR_URL for x402 verification");
		}
		const x402Blocker = describeX402ProductionBlocker(config);
		if (hasValidCreatorWallet(config) && x402Blocker) {
			missing.push(x402Blocker);
		}

		return `Not launch-ready. Needs ${missing.join(", ")}; Stripe Checkout does not support this rule model in v1.`;
	}

	const missing: string[] = [];
	if (!config.stripeSecretKey) {
		missing.push("STRIPE_SECRET_KEY for card checkout");
	}
	if (config.stripeSecretKey && !hasUsableStripeSecretKey(config)) {
		missing.push("a valid STRIPE_SECRET_KEY with sk_test_, sk_live_, rk_test_ or rk_live_ prefix");
	}
	const stripeProductionBlocker = describeStripeProductionBlocker(config);
	if (config.stripeSecretKey && stripeProductionBlocker) {
		missing.push(stripeProductionBlocker);
	}
	if (config.stripeSecretKey && publicSiteUrl.status === "missing") {
		missing.push("PUBLIC_SITE_URL for canonical Stripe redirects");
	}
	if (config.stripeSecretKey && publicSiteUrl.status === "invalid") {
		missing.push("a valid PUBLIC_SITE_URL for canonical Stripe redirects");
	}
	if (config.stripeSecretKey && publicSiteUrl.status === "credentials") {
		missing.push("a PUBLIC_SITE_URL without embedded credentials for canonical Stripe redirects");
	}
	if (config.stripeSecretKey && publicSiteUrl.status === "localhost") {
		missing.push("a live https PUBLIC_SITE_URL instead of localhost for Stripe verification");
	}
	if (config.stripeSecretKey && publicSiteUrl.status === "insecure") {
		missing.push("an https PUBLIC_SITE_URL for secure Stripe redirects");
	}
	if (config.stripeSecretKey && publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		missing.push("a clean PUBLIC_SITE_URL without query strings or fragments");
	}
	if (config.stripeSecretKey && stripeWebhookSecretMode === "missing") {
		missing.push("STRIPE_WEBHOOK_SECRET for verified webhook completion");
	}
	if (config.stripeSecretKey && stripeWebhookSecretMode === "invalid") {
		missing.push("a valid STRIPE_WEBHOOK_SECRET for verified webhook completion");
	}
	if (classifyCreatorWalletStatus(config.creatorWallet) === "missing") {
		missing.push("EM_CASH_CREATOR_WALLET for x402 replay");
	}
	if (classifyCreatorWalletStatus(config.creatorWallet) === "invalid") {
		missing.push("a valid EM_CASH_CREATOR_WALLET for x402 replay");
	}
	if (hasValidCreatorWallet(config) && facilitatorUrl.status === "invalid") {
		missing.push("a valid X402_FACILITATOR_URL for x402 verification");
	}
	if (hasValidCreatorWallet(config) && facilitatorUrl.status === "credentials") {
		missing.push("an X402_FACILITATOR_URL without embedded credentials for x402 verification");
	}
	if (hasValidCreatorWallet(config) && facilitatorUrl.status === "localhost") {
		missing.push("a non-local X402_FACILITATOR_URL for live x402 verification");
	}
	if (hasValidCreatorWallet(config) && facilitatorUrl.status === "insecure") {
		missing.push("an https X402_FACILITATOR_URL for secure x402 verification");
	}
	if (hasValidCreatorWallet(config) && facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		missing.push("a clean X402_FACILITATOR_URL for x402 verification");
	}
	const x402ProductionBlocker = describeX402ProductionBlocker(config);
	if (hasValidCreatorWallet(config) && x402ProductionBlocker) {
		missing.push(x402ProductionBlocker);
	}

	if (missing.length === 0) {
		return stripeReady
			? "Ready for verified Stripe Checkout."
			: "Ready for the currently configured live payment path.";
	}

	return `Needs ${missing.join(", ")}.`;
}

function describeNextVerificationStep(
	values: VerificationRuleValues,
	config: EmCashConfig,
): string {
	if (config.checkoutEnabled === false && stripeSupportsModel(values.model)) return CHECKOUT_CLOSED_NOTE;
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);

	if (values.model === "day-pass" && values.scopeType === "content") {
		return "Change the scope to site or collection, then reload the draft before verifying a payment flow.";
	}

	const currencyBlock = describeCurrencyBlock(values.model, config);
	if (currencyBlock) return currencyBlock;
	// Card checkout is the only rail on a site that does not charge in dollars.
	const x402Offered = siteOffersX402(config);

	if (values.model === "subscription") {
		if (!hasUsableStripeSecretKey(config)) {
			return "Add a test STRIPE_SECRET_KEY (sk_test_ or rk_test_), then subscribe with a Stripe test card.";
		}
		if (stripeWebhookSecretMode !== "valid") {
			return "Set STRIPE_WEBHOOK_SECRET first. Renewals, failed payments and cancellations only reach EmDash Memberships through the webhook.";
		}
		return "Subscribe with a Stripe test card, then advance a Stripe test clock and confirm that renewal, a failed payment and cancellation each change access.";
	}

	if (values.model === "per-article-expiring" && values.ttlHours === undefined) {
		return "Add TTL hours, save the rule, then verify preview expiry with an x402 replay.";
	}

	if (values.model === "metered-free") {
		if (values.freeCount === undefined || values.windowDays === undefined) {
			return "Add free count and window days, save the rule, then walk the free-read limit before replaying x402.";
		}
		if (!hasValidCreatorWallet(config)) {
			return "Add EM_CASH_CREATOR_WALLET and a local payer key, then run pnpm smoke:x402 because this rule model has no Stripe Checkout path in v1.";
		}
		if (facilitatorUrl.status === "invalid") {
			return "Fix X402_FACILITATOR_URL first, then run pnpm smoke:x402 because this rule model has no Stripe Checkout path in v1.";
		}
		if (facilitatorUrl.status === "credentials") {
			return "Remove embedded credentials from X402_FACILITATOR_URL first, then run pnpm smoke:x402 because this rule model has no Stripe Checkout path in v1.";
		}
		if (facilitatorUrl.status === "localhost") {
			return "Point X402_FACILITATOR_URL at a non-local facilitator before live x402 verification, then run pnpm smoke:x402.";
		}
		if (facilitatorUrl.status === "insecure") {
			return "Move X402_FACILITATOR_URL to https before live x402 verification, then run pnpm smoke:x402.";
		}
		if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
			return "Remove any X402_FACILITATOR_URL query string or fragment before live x402 verification so the facilitator endpoint stays canonical.";
		}
		if (hasValidCreatorWallet(config)) {
			return "Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY set, then confirm the meter rolls into an entitlement after the paid replay.";
		}
	}

	const stripeSupported =
		stripeSupportsModel(values.model);

	if (stripeSupported && config.stripeSecretKey) {
		if (!hasUsableStripeSecretKey(config)) {
			return "Replace STRIPE_SECRET_KEY with an sk_test_, sk_live_, rk_test_ or rk_live_ key before verifying Stripe Checkout.";
		}
		if (publicSiteUrl.status === "missing") {
			return "Set PUBLIC_SITE_URL before verifying Stripe so success and cancel redirects stay on the intended domain.";
		}
		if (publicSiteUrl.status === "invalid") {
			return "Fix PUBLIC_SITE_URL before verifying Stripe so success and cancel redirects use a valid canonical origin.";
		}
		if (publicSiteUrl.status === "credentials") {
			return "Remove embedded credentials from PUBLIC_SITE_URL before verifying Stripe so success and cancel redirects use a safe canonical origin.";
		}
		if (publicSiteUrl.status === "localhost") {
			return "Replace PUBLIC_SITE_URL localhost with the live https domain before verifying Stripe Checkout.";
		}
		if (publicSiteUrl.status === "insecure") {
			return "Move PUBLIC_SITE_URL to https before verifying Stripe Checkout on a production domain.";
		}
		if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
			return "Remove any PUBLIC_SITE_URL query string or fragment before verifying Stripe so the canonical return origin stays stable.";
		}
		if (stripeWebhookSecretMode === "missing") {
			return "Run a Stripe Checkout return-flow test now, then add STRIPE_WEBHOOK_SECRET before relying on webhook delivery.";
		}
		if (stripeWebhookSecretMode === "invalid") {
			return "Run a Stripe Checkout return-flow test now, then replace STRIPE_WEBHOOK_SECRET with the exact Stripe whsec signing secret before relying on webhook delivery.";
		}
		if (!x402Offered) {
			return "Complete a live Stripe Checkout and confirm the webhook returns 200.";
		}
		if (
			hasValidCreatorWallet(config) &&
			(facilitatorUrl.status === "invalid" ||
				facilitatorUrl.status === "credentials" ||
				facilitatorUrl.status === "localhost" ||
				facilitatorUrl.status === "insecure" ||
				facilitatorUrlHasIgnoredParams(facilitatorUrl))
		) {
			return "Complete a live Stripe Checkout first, then fix X402_FACILITATOR_URL before attempting x402 replay coverage.";
		}
		if (hasValidCreatorWallet(config)) {
			return "Verify both rails: complete a live Stripe Checkout, confirm the webhook returns 200, then run pnpm smoke:x402 with a payer key.";
		}
		return "Complete a live Stripe Checkout and confirm the webhook returns 200, then add EM_CASH_CREATOR_WALLET if you also want x402 replay coverage.";
	}

	if (!x402Offered) {
		return "Add a test STRIPE_SECRET_KEY (sk_test_ or rk_test_), then buy with a Stripe test card. This site sells by card only.";
	}

	if (hasValidCreatorWallet(config)) {
		if (facilitatorUrl.status === "invalid") {
			return "Fix X402_FACILITATOR_URL before running pnpm smoke:x402 so payment verification reaches a real facilitator.";
		}
		if (facilitatorUrl.status === "credentials") {
			return "Remove embedded credentials from X402_FACILITATOR_URL before running pnpm smoke:x402 so payment verification reaches a safe facilitator origin.";
		}
		if (facilitatorUrl.status === "localhost") {
			return "Point X402_FACILITATOR_URL at a non-local facilitator before running pnpm smoke:x402 for live verification.";
		}
		if (facilitatorUrl.status === "insecure") {
			return "Move X402_FACILITATOR_URL to https before running pnpm smoke:x402 for live verification.";
		}
		if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
			return "Remove any X402_FACILITATOR_URL query string or fragment before running pnpm smoke:x402 so the facilitator endpoint stays canonical.";
		}
		return stripeSupported
			? "Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY set while Stripe remains disabled, then compare access against the browser preview flow."
			: "Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY set to verify paid replay and entitlement persistence.";
	}

	if (stripeSupported) {
		return "Choose a rail to verify first: add Stripe credentials for card checkout, or add EM_CASH_CREATOR_WALLET plus a payer key for x402 replay.";
	}

	return "Add EM_CASH_CREATOR_WALLET and a payer key, then run pnpm smoke:x402 because this rule model currently depends on x402 replay.";
}

function describeX402RailStatus(config: EmCashConfig): string {
	if (!siteOffersX402(config)) return `Not offered. ${X402_REQUIRES_USD_REASON}`;
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	if (creatorWalletStatus === "missing") {
		return "Blocked. Add EM_CASH_CREATOR_WALLET to expose x402 payment requirements, then supply EM_CASH_X402_PAYER_PRIVATE_KEY locally for paid replay.";
	}
	if (creatorWalletStatus === "invalid") {
		return "Blocked. Replace EM_CASH_CREATOR_WALLET with a valid 0x-prefixed EVM address before exposing x402 payment requirements.";
	}
	if (facilitatorUrl.status === "invalid") {
		return "Blocked. X402_FACILITATOR_URL is invalid, so x402 payment verification cannot reach a real facilitator.";
	}
	if (facilitatorUrl.status === "credentials") {
		return "Blocked. X402_FACILITATOR_URL includes embedded credentials, so x402 payment verification cannot rely on that facilitator origin.";
	}
	if (facilitatorUrl.status === "localhost") {
		return "Blocked for live verification. Replace localhost X402_FACILITATOR_URL before running a production-facing paid replay.";
	}
	if (facilitatorUrl.status === "insecure") {
		return "Needs https. Move X402_FACILITATOR_URL to https before live x402 paid replay verification.";
	}
	if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		return "Needs a clean facilitator URL. Remove any X402_FACILITATOR_URL query string or fragment before live x402 paid replay verification.";
	}
	if (!config.x402PayerPrivateKeyAvailable) {
		return "Runtime-ready, but local replay is blocked. Set EM_CASH_X402_PAYER_PRIVATE_KEY in this process before running pnpm smoke:x402.";
	}
	return "Ready. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY to verify paid replay.";
}

function describeStripeCheckoutStatus(config: EmCashConfig): string {
	if (config.checkoutEnabled === false) return CHECKOUT_CLOSED_NOTE;
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	if (!config.stripeSecretKey) {
		return "Blocked. Add STRIPE_SECRET_KEY to enable card checkout for per-article and day-pass rules.";
	}
	if (!hasUsableStripeSecretKey(config)) {
		return "Blocked. STRIPE_SECRET_KEY must use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix before Stripe Checkout can run.";
	}
	if (publicSiteUrl.status === "missing") {
		return "Needs PUBLIC_SITE_URL before production verification so Stripe redirects return to the canonical domain.";
	}
	if (publicSiteUrl.status === "invalid") {
		return "Blocked. PUBLIC_SITE_URL is invalid, so Stripe Checkout cannot be verified against a canonical origin.";
	}
	if (publicSiteUrl.status === "credentials") {
		return "Blocked. PUBLIC_SITE_URL includes embedded credentials, so Stripe Checkout cannot be verified against a safe canonical origin.";
	}
	if (publicSiteUrl.status === "localhost") {
		return "Blocked for production verification. Replace localhost PUBLIC_SITE_URL with the live https domain before testing Checkout.";
	}
	if (publicSiteUrl.status === "insecure") {
		return "Needs https. Move PUBLIC_SITE_URL to https before verifying Stripe Checkout on a production domain.";
	}
	if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		return "Needs a clean canonical origin. Remove any PUBLIC_SITE_URL query string or fragment before testing Checkout.";
	}
	if (stripeWebhookSecretMode === "missing") {
		return "Ready for return-flow testing, but add STRIPE_WEBHOOK_SECRET before relying on webhook delivery.";
	}
	if (stripeWebhookSecretMode === "invalid") {
		return "Ready for return-flow testing, but replace STRIPE_WEBHOOK_SECRET with the exact Stripe whsec signing secret before relying on webhook delivery.";
	}
	return "Ready. Run pnpm smoke:stripe to create a Checkout Session, then rerun it with the paid session id to confirm the verified webhook returns 200.";
}

function describeStripeWebhookStatus(config: EmCashConfig): string {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	if (!config.stripeSecretKey) {
		return "Blocked. Stripe webhooks stay disabled until STRIPE_SECRET_KEY is configured.";
	}
	if (!hasUsableStripeSecretKey(config)) {
		return "Blocked. STRIPE_SECRET_KEY must use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix before Stripe webhook verification can run.";
	}
	if (stripeWebhookSecretMode === "missing") {
		return "Blocked. Add STRIPE_WEBHOOK_SECRET to verify Stripe-Signature and process webhook events.";
	}
	if (stripeWebhookSecretMode === "invalid") {
		return "Blocked. STRIPE_WEBHOOK_SECRET does not look like a Stripe whsec signing secret, so webhook verification cannot succeed yet.";
	}
	if (publicSiteUrl.status === "invalid") {
		return "Ready for signed event verification, but fix PUBLIC_SITE_URL before claiming end-to-end Stripe readiness.";
	}
	if (publicSiteUrl.status === "credentials") {
		return "Ready for signed event verification, but remove embedded credentials from PUBLIC_SITE_URL before claiming end-to-end Stripe readiness.";
	}
	if (publicSiteUrl.status === "localhost") {
		return "Ready for signed event verification, but replace localhost PUBLIC_SITE_URL before end-to-end Stripe testing.";
	}
	if (publicSiteUrl.status === "insecure") {
		return "Ready for signed event verification, but move PUBLIC_SITE_URL to https before end-to-end Stripe testing.";
	}
	if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		return "Ready for signed event verification, but remove any PUBLIC_SITE_URL query string or fragment before end-to-end Stripe testing.";
	}
	return "Ready. Webhook signature verification is enabled at /_emdash/api/plugins/em-cash/stripe-webhook.";
}

function buildRailReadinessFields(config: EmCashConfig) {
	return [
		{ label: "x402 paid replay", value: describeX402RailStatus(config) },
		{ label: "Stripe Checkout", value: describeStripeCheckoutStatus(config) },
		{ label: "Stripe webhook", value: describeStripeWebhookStatus(config) },
	];
}

function describeX402VerificationQueueItem(config: EmCashConfig): string {
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	if (creatorWalletStatus === "missing") {
		return "Blocked on EM_CASH_CREATOR_WALLET. After that, set EM_CASH_X402_PAYER_PRIVATE_KEY locally and run pnpm smoke:x402 to confirm the paid replay settles an entitlement.";
	}
	if (creatorWalletStatus === "invalid") {
		return "Blocked on a valid EM_CASH_CREATOR_WALLET. Replace it with a 0x-prefixed EVM address before running pnpm smoke:x402.";
	}
	if (facilitatorUrl.status === "invalid") {
		return "Blocked on X402_FACILITATOR_URL. Fix it before running pnpm smoke:x402 so payment verification reaches a real facilitator.";
	}
	if (facilitatorUrl.status === "credentials") {
		return "Blocked on a clean X402_FACILITATOR_URL. Remove embedded credentials before running pnpm smoke:x402.";
	}
	if (facilitatorUrl.status === "localhost") {
		return "Blocked on a live X402_FACILITATOR_URL. Replace localhost before verifying a production-facing paid replay.";
	}
	if (facilitatorUrl.status === "insecure") {
		return "Blocked on https X402_FACILITATOR_URL. Move the facilitator URL to https before live verification.";
	}
	if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		return "Blocked on a clean X402_FACILITATOR_URL. Remove any query string or fragment before live verification.";
	}
	if (!isValidX402Network(config.x402Network)) {
		return "Blocked on a valid EM_CASH_X402_NETWORK. Use eip155:<chainId> before claiming x402 readiness.";
	}
	if (!config.x402PayerPrivateKeyAvailable) {
		return "Blocked on a local EM_CASH_X402_PAYER_PRIVATE_KEY. Add it to this process before running pnpm smoke:x402.";
	}
	if (requiresProductionX402Network(config)) {
		return "Ready to verify locally. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY set, then replace Base Sepolia before claiming live x402 replay.";
	}

	return "Ready to verify. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY set and confirm the paid replay creates an entitlement.";
}

function describeStripeCheckoutVerificationQueueItem(config: EmCashConfig): string {
	if (config.checkoutEnabled === false) return CHECKOUT_CLOSED_NOTE;
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	if (!config.stripeSecretKey) {
		return "Blocked on STRIPE_SECRET_KEY. Add it before attempting any live card checkout.";
	}
	if (!hasUsableStripeSecretKey(config)) {
		return "Blocked on a valid STRIPE_SECRET_KEY. Replace it with an sk_test_, sk_live_, rk_test_ or rk_live_ key before attempting Stripe Checkout.";
	}
	if (publicSiteUrl.status === "missing") {
		return "Blocked on PUBLIC_SITE_URL. Set the canonical https origin before verifying live Checkout redirects.";
	}
	if (publicSiteUrl.status === "invalid") {
		return "Blocked on a valid PUBLIC_SITE_URL. Fix it before verifying live Checkout redirects.";
	}
	if (publicSiteUrl.status === "credentials") {
		return "Blocked on a clean PUBLIC_SITE_URL. Remove embedded credentials before verifying live Checkout redirects.";
	}
	if (publicSiteUrl.status === "localhost") {
		return "Blocked on a live https PUBLIC_SITE_URL. Replace localhost before verifying live Checkout redirects.";
	}
	if (publicSiteUrl.status === "insecure") {
		return "Blocked on https PUBLIC_SITE_URL. Move the canonical origin to https before verifying live Checkout redirects.";
	}
	if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		return "Blocked on a clean PUBLIC_SITE_URL. Remove any query string or fragment before verifying live Checkout redirects.";
	}
	if (requiresProductionStripeKey(config)) {
		return "Ready to verify locally. Run pnpm smoke:stripe on a per-article or day-pass rule, complete the hosted Checkout, then swap to a live STRIPE_SECRET_KEY before claiming live Checkout redirects.";
	}

	return "Ready to verify. Run pnpm smoke:stripe on a per-article or day-pass rule, complete the hosted Checkout, then rerun it with the paid session id to confirm return-flow access.";
}

function describeStripeWebhookVerificationQueueItem(config: EmCashConfig): string {
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	if (!config.stripeSecretKey) {
		return "Blocked on STRIPE_SECRET_KEY. Stripe webhooks stay disabled until card checkout is configured.";
	}
	if (!hasUsableStripeSecretKey(config)) {
		return "Blocked on a valid STRIPE_SECRET_KEY. Replace it with an sk_test_, sk_live_, rk_test_ or rk_live_ key before relying on Stripe webhooks.";
	}
	if (stripeWebhookSecretMode === "missing") {
		return "Blocked on STRIPE_WEBHOOK_SECRET. Add it before relying on Stripe-Signature verification at /_emdash/api/plugins/em-cash/stripe-webhook.";
	}
	if (stripeWebhookSecretMode === "invalid") {
		return "Blocked on a valid STRIPE_WEBHOOK_SECRET. Replace it with the exact Stripe whsec signing secret before relying on /_emdash/api/plugins/em-cash/stripe-webhook.";
	}
	if (requiresProductionStripeKey(config)) {
		return "Ready to verify locally. Deliver a signed checkout.session.completed test event, then replace STRIPE_SECRET_KEY with a live key before claiming live webhook coverage.";
	}

	return "Ready to verify. Deliver a signed checkout.session.completed event and confirm /_emdash/api/plugins/em-cash/stripe-webhook returns HTTP 200.";
}

function buildVerificationQueueFields(config: EmCashConfig) {
	return [
		{ label: "1. x402 paid replay", value: describeX402VerificationQueueItem(config) },
		{ label: "2. Stripe Checkout", value: describeStripeCheckoutVerificationQueueItem(config) },
		{ label: "3. Stripe webhook", value: describeStripeWebhookVerificationQueueItem(config) },
	];
}

function describeSecretChecklistField(input: {
	label:
		| "EM_CASH_CREATOR_WALLET"
		| "EM_CASH_X402_PAYER_PRIVATE_KEY"
		| "STRIPE_SECRET_KEY"
		| "STRIPE_WEBHOOK_SECRET"
		| "PUBLIC_SITE_URL"
		| "X402_FACILITATOR_URL";
	config: EmCashConfig;
}): string {
	const publicSiteUrl = classifyUrlReadiness(input.config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(input.config.x402FacilitatorUrl);

	switch (input.label) {
		case "EM_CASH_CREATOR_WALLET":
			switch (classifyCreatorWalletStatus(input.config.creatorWallet)) {
				case "valid":
					return "Set. Runtime x402 payment requirements and settlement are enabled.";
				case "invalid":
					return "Invalid format. Replace it with a 0x-prefixed EVM address before any live x402 paid replay.";
				case "missing":
					return "Missing. Add it as a runtime secret before any live x402 paid replay.";
			}
		case "EM_CASH_X402_PAYER_PRIVATE_KEY":
			return input.config.x402PayerPrivateKeyAvailable
				? "Available in this process for pnpm smoke:x402. Keep it local and out of deployed runtime secrets."
				: "Missing locally. Keep it out of deployed runtime secrets and add it only when you need pnpm smoke:x402 paid replay verification.";
		case "STRIPE_SECRET_KEY":
			switch (classifyStripeSecretKeyMode(input.config.stripeSecretKey)) {
				case "missing":
					return "Missing. Add it as a runtime secret before any live card checkout.";
				case "test":
				case "live":
					return input.config.checkoutEnabled === false
						? `Set. ${CHECKOUT_CLOSED_NOTE}`
						: "Set. Runtime Stripe Checkout creation and webhook session lookup are enabled.";
				case "unknown":
					return "Invalid format. Replace it with a Stripe secret key that starts with sk_test_, sk_live_, rk_test_ or rk_live_ before relying on Checkout or webhook verification.";
			}
		case "STRIPE_WEBHOOK_SECRET":
			switch (classifyStripeWebhookSecretMode(input.config.stripeWebhookSecret)) {
				case "valid":
					return "Set. Signed Stripe webhook verification is enabled.";
				case "invalid":
					return "Invalid format. Replace it with the exact Stripe whsec signing secret before relying on Stripe-Signature verification.";
				case "missing":
					return "Missing. Add it as a runtime secret before relying on Stripe-Signature verification.";
			}
		case "PUBLIC_SITE_URL":
			return publicSiteUrl.status === "missing"
				? "Missing. Set the canonical https origin before production Stripe verification."
				: publicSiteUrl.status === "invalid"
					? "Invalid. Use a full http(s) URL so Checkout redirects and cookies target the intended origin."
					: publicSiteUrl.status === "credentials"
						? "Unsafe. Remove any embedded username or password before using PUBLIC_SITE_URL for Stripe redirects."
					: publicSiteUrl.status === "localhost"
						? "Local-only. Replace localhost with the deployed https origin before production Stripe verification."
						: publicSiteUrl.status === "insecure"
							? "Needs https. Move the canonical origin to https before production Stripe verification."
							: publicSiteUrlHasIgnoredParams(publicSiteUrl)
								? "Needs cleanup. Remove any query string or fragment so Checkout redirects use a stable canonical origin."
								: "Ready. Canonical Stripe redirects point at a production-safe https origin.";
		case "X402_FACILITATOR_URL":
			return facilitatorUrl.status === "missing"
				? "Missing. Set the facilitator URL before x402 verification."
				: facilitatorUrl.status === "invalid"
					? "Invalid. Use a full http(s) URL so x402 verification reaches a real facilitator."
					: facilitatorUrl.status === "credentials"
						? "Unsafe. Remove any embedded username or password before using X402_FACILITATOR_URL for x402 verification."
					: facilitatorUrl.status === "localhost"
						? "Local-only. Replace localhost with the live https facilitator before production x402 replay."
						: facilitatorUrl.status === "insecure"
							? "Needs https. Move the facilitator URL to https before production x402 replay."
							: facilitatorUrlHasIgnoredParams(facilitatorUrl)
								? "Needs cleanup. Remove any query string or fragment so x402 verification uses a stable facilitator endpoint."
							: "Ready. x402 verification points at a production-safe https facilitator.";
	}
}

function buildSecretChecklistFields(config: EmCashConfig) {
	return [
		{
			label: "EM_CASH_CREATOR_WALLET",
			value: describeSecretChecklistField({ label: "EM_CASH_CREATOR_WALLET", config }),
		},
		{
			label: "EM_CASH_X402_PAYER_PRIVATE_KEY",
			value: describeSecretChecklistField({
				label: "EM_CASH_X402_PAYER_PRIVATE_KEY",
				config,
			}),
		},
		{
			label: "STRIPE_SECRET_KEY",
			value: describeSecretChecklistField({ label: "STRIPE_SECRET_KEY", config }),
		},
		{
			label: "STRIPE_WEBHOOK_SECRET",
			value: describeSecretChecklistField({ label: "STRIPE_WEBHOOK_SECRET", config }),
		},
		{
			label: "PUBLIC_SITE_URL",
			value: describeSecretChecklistField({ label: "PUBLIC_SITE_URL", config }),
		},
		{
			label: "X402_FACILITATOR_URL",
			value: describeSecretChecklistField({ label: "X402_FACILITATOR_URL", config }),
		},
	];
}

function describeRuntimeSecretsStatus(config: EmCashConfig): string {
	const missing: string[] = [];
	const invalid: string[] = [];
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	if (creatorWalletStatus === "missing") missing.push("EM_CASH_CREATOR_WALLET");
	if (creatorWalletStatus === "invalid") invalid.push("EM_CASH_CREATOR_WALLET");
	if (!config.stripeSecretKey) missing.push("STRIPE_SECRET_KEY");
	if (config.stripeSecretKey && !hasUsableStripeSecretKey(config)) {
		invalid.push("STRIPE_SECRET_KEY");
	}
	if (stripeWebhookSecretMode === "missing") missing.push("STRIPE_WEBHOOK_SECRET");
	if (stripeWebhookSecretMode === "invalid") {
		invalid.push("STRIPE_WEBHOOK_SECRET");
	}

	if (missing.length === 0 && invalid.length === 0) {
		return "Ready. All runtime payment secrets are configured.";
	}

	const parts: string[] = [];
	if (missing.length > 0) {
		parts.push(`Missing ${missing.join(", ")}`);
	}
	if (invalid.length > 0) {
		parts.push(`Invalid ${invalid.join(", ")} format`);
	}

	return `${parts.join(". ")}.`;
}

function describeLocalVerificationStatus(config: EmCashConfig): string {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);

	const stripeStatus = (() => {
		if (config.checkoutEnabled === false) {
			return `${CHECKOUT_CLOSED_NOTE} Webhook: ${describeStripeWebhookStatus(config)}`;
		}
		if (!config.stripeSecretKey) {
			return "Stripe blocked on STRIPE_SECRET_KEY.";
		}
		if (!hasUsableStripeSecretKey(config)) {
			return "Stripe blocked on a valid STRIPE_SECRET_KEY.";
		}
		if (publicSiteUrl.status === "invalid") {
			return "Stripe blocked on a valid PUBLIC_SITE_URL.";
		}
		if (publicSiteUrl.status === "credentials") {
			return "Stripe blocked on a PUBLIC_SITE_URL without embedded credentials.";
		}
		if (publicSiteUrl.status === "insecure") {
			return "Stripe blocked on an https PUBLIC_SITE_URL.";
		}
		if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
			return "Stripe blocked on a clean PUBLIC_SITE_URL without query strings or fragments.";
		}
		if (stripeWebhookSecretMode === "valid") {
			return "Stripe ready for local Checkout and signed webhook smoke.";
		}
		if (stripeWebhookSecretMode === "invalid") {
			return "Stripe ready for local Checkout smoke; fix STRIPE_WEBHOOK_SECRET format before signed webhook verification.";
		}
		return "Stripe ready for local Checkout smoke; add STRIPE_WEBHOOK_SECRET for signed webhook verification.";
	})();

	const x402Status = (() => {
		const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
		if (creatorWalletStatus === "missing") {
			return "x402 blocked on EM_CASH_CREATOR_WALLET.";
		}
		if (creatorWalletStatus === "invalid") {
			return "x402 blocked on a valid EM_CASH_CREATOR_WALLET.";
		}
		if (
			facilitatorUrl.status === "missing" ||
			facilitatorUrl.status === "invalid" ||
			facilitatorUrl.status === "credentials"
		) {
			return "x402 blocked on a valid X402_FACILITATOR_URL.";
		}
		if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
			return "x402 blocked on a clean X402_FACILITATOR_URL without query strings or fragments.";
		}
		if (!config.x402PayerPrivateKeyAvailable) {
			return "x402 blocked on a local EM_CASH_X402_PAYER_PRIVATE_KEY.";
		}
		return "x402 ready for local paid replay.";
	})();

	return `${stripeStatus} ${x402Status}`;
}

function isStripeLocallyVerifiable(config: EmCashConfig): boolean {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	return (
		config.checkoutEnabled !== false &&
		hasUsableStripeSecretKey(config) &&
		publicSiteUrl.status !== "invalid" &&
		publicSiteUrl.status !== "credentials" &&
		publicSiteUrl.status !== "insecure" &&
		!publicSiteUrlHasIgnoredParams(publicSiteUrl)
	);
}

function isX402LocallyVerifiable(config: EmCashConfig): boolean {
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	return (
		siteOffersX402(config) &&
		hasValidCreatorWallet(config) &&
		facilitatorUrl.status !== "missing" &&
		facilitatorUrl.status !== "invalid" &&
		facilitatorUrl.status !== "credentials" &&
		!facilitatorUrlHasIgnoredParams(facilitatorUrl) &&
		config.x402PayerPrivateKeyAvailable
	);
}

function describeVerificationStage(config: EmCashConfig): string {
	if (config.checkoutEnabled === false) {
		return `${CHECKOUT_CLOSED_NOTE} Other payment paths retain their own configuration requirements.`;
	}
	const stripeLocalReady = isStripeLocallyVerifiable(config);
	const x402LocalReady = isX402LocallyVerifiable(config);
	const liveBlockers = describeLiveVerificationBlockers(config);
	const liveReady = liveBlockers === "None. Live x402 replay, Stripe Checkout, and verified webhook testing are all unblocked.";

	if (liveReady) {
		return "Live-ready. Complete x402 paid replay first, then verify Stripe Checkout and the signed webhook against production config.";
	}

	if (stripeLocalReady && x402LocalReady) {
		return "Local rehearsal ready. Both rails can be smoke-tested here, but production promotion is still blocked by the live blockers below.";
	}

	if (x402LocalReady) {
		return "Partial local rehearsal. x402 can be verified here now; Stripe still needs production-safe redirect config or a stronger key state before promotion.";
	}

	if (stripeLocalReady) {
		return "Partial local rehearsal. Stripe can be verified here now; x402 still needs runtime or facilitator cleanup before promotion.";
	}

	return "Setup-blocked. Clear the immediate priority item before either rail is ready for smoke verification.";
}

function describeCanonicalUrlSafety(config: EmCashConfig): string {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const blockers: string[] = [];

	if (publicSiteUrl.status === "missing") {
		blockers.push("PUBLIC_SITE_URL missing");
	} else if (publicSiteUrl.status === "invalid") {
		blockers.push("PUBLIC_SITE_URL invalid");
	} else if (publicSiteUrl.status === "credentials") {
		blockers.push("PUBLIC_SITE_URL embedded-credentials");
	} else if (publicSiteUrl.status === "localhost") {
		blockers.push("PUBLIC_SITE_URL localhost-only");
	} else if (publicSiteUrl.status === "insecure") {
		blockers.push("PUBLIC_SITE_URL http-only");
	} else if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		blockers.push("PUBLIC_SITE_URL query-or-fragment");
	}

	if (facilitatorUrl.status === "missing") {
		blockers.push("X402_FACILITATOR_URL missing");
	} else if (facilitatorUrl.status === "invalid") {
		blockers.push("X402_FACILITATOR_URL invalid");
	} else if (facilitatorUrl.status === "credentials") {
		blockers.push("X402_FACILITATOR_URL embedded-credentials");
	} else if (facilitatorUrl.status === "localhost") {
		blockers.push("X402_FACILITATOR_URL localhost-only");
	} else if (facilitatorUrl.status === "insecure") {
		blockers.push("X402_FACILITATOR_URL http-only");
	} else if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		blockers.push("X402_FACILITATOR_URL query-or-fragment");
	}

	if (blockers.length === 0) {
		return "Ready. Canonical Stripe redirects and x402 verification both point at production-safe https origins.";
	}

	return `Needs ${blockers.join(", ")}.`;
}

function describeLiveVerificationBlockers(config: EmCashConfig): string {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const blockers: string[] = [];
	if (config.checkoutEnabled === false) blockers.push("EM_CASH_CHECKOUT_ENABLED=false (new Checkout sessions closed)");

	if (classifyCreatorWalletStatus(config.creatorWallet) === "missing") {
		blockers.push("EM_CASH_CREATOR_WALLET missing");
	}
	if (classifyCreatorWalletStatus(config.creatorWallet) === "invalid") {
		blockers.push("EM_CASH_CREATOR_WALLET invalid");
	}
	if (facilitatorUrl.status === "missing") {
		blockers.push("X402_FACILITATOR_URL missing");
	} else if (facilitatorUrl.status === "invalid") {
		blockers.push("X402_FACILITATOR_URL invalid");
	} else if (facilitatorUrl.status === "credentials") {
		blockers.push("X402_FACILITATOR_URL embedded-credentials");
	} else if (facilitatorUrl.status === "localhost") {
		blockers.push("X402_FACILITATOR_URL localhost-only");
	} else if (facilitatorUrl.status === "insecure") {
		blockers.push("X402_FACILITATOR_URL http-only");
	} else if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		blockers.push("X402_FACILITATOR_URL query-or-fragment");
	}
	if (requiresProductionX402Network(config)) {
		blockers.push("x402 settlement still on Base Sepolia");
	} else if (!isValidX402Network(config.x402Network)) {
		blockers.push("EM_CASH_X402_NETWORK invalid");
	}

	if (!config.stripeSecretKey) {
		blockers.push("STRIPE_SECRET_KEY missing");
	} else if (!hasUsableStripeSecretKey(config)) {
		blockers.push("STRIPE_SECRET_KEY invalid");
	} else if (requiresProductionStripeKey(config)) {
		blockers.push("STRIPE_SECRET_KEY not live");
	}
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	if (stripeWebhookSecretMode === "missing") {
		blockers.push("STRIPE_WEBHOOK_SECRET missing");
	}
	if (stripeWebhookSecretMode === "invalid") {
		blockers.push("STRIPE_WEBHOOK_SECRET invalid");
	}
	if (publicSiteUrl.status === "missing") {
		blockers.push("PUBLIC_SITE_URL missing");
	} else if (publicSiteUrl.status === "invalid") {
		blockers.push("PUBLIC_SITE_URL invalid");
	} else if (publicSiteUrl.status === "credentials") {
		blockers.push("PUBLIC_SITE_URL embedded-credentials");
	} else if (publicSiteUrl.status === "localhost") {
		blockers.push("PUBLIC_SITE_URL localhost-only");
	} else if (publicSiteUrl.status === "insecure") {
		blockers.push("PUBLIC_SITE_URL http-only");
	} else if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		blockers.push("PUBLIC_SITE_URL query-or-fragment");
	}

	if (blockers.length === 0) {
		return "None. Live x402 replay, Stripe Checkout, and verified webhook testing are all unblocked.";
	}

	return blockers.join(" · ");
}

function describeSecretBackedBlockers(config: EmCashConfig): string {
	const blockers: string[] = [];
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);

	if (creatorWalletStatus === "missing") {
		blockers.push("EM_CASH_CREATOR_WALLET missing");
	} else if (creatorWalletStatus === "invalid") {
		blockers.push("EM_CASH_CREATOR_WALLET invalid");
	}

	if (!config.x402PayerPrivateKeyAvailable) {
		blockers.push("EM_CASH_X402_PAYER_PRIVATE_KEY missing locally");
	}

	if (!config.stripeSecretKey) {
		blockers.push("STRIPE_SECRET_KEY missing");
	} else if (!hasUsableStripeSecretKey(config)) {
		blockers.push("STRIPE_SECRET_KEY invalid");
	} else if (requiresProductionStripeKey(config)) {
		blockers.push("STRIPE_SECRET_KEY not live");
	}

	if (stripeWebhookSecretMode === "missing") {
		blockers.push("STRIPE_WEBHOOK_SECRET missing");
	} else if (stripeWebhookSecretMode === "invalid") {
		blockers.push("STRIPE_WEBHOOK_SECRET invalid");
	}

	if (blockers.length === 0) {
		return "Ready. Secret-backed runtime inputs are present for local rehearsal and production verification.";
	}

	return `Needs ${blockers.join(", ")}.`;
}

function describeConfigCleanupBlockers(config: EmCashConfig): string {
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const blockers: string[] = [];
	if (config.checkoutEnabled === false) blockers.push("EM_CASH_CHECKOUT_ENABLED=false (new Checkout sessions closed)");

	if (publicSiteUrl.status === "missing") {
		blockers.push("PUBLIC_SITE_URL missing");
	} else if (publicSiteUrl.status === "invalid") {
		blockers.push("PUBLIC_SITE_URL invalid");
	} else if (publicSiteUrl.status === "credentials") {
		blockers.push("PUBLIC_SITE_URL embedded-credentials");
	} else if (publicSiteUrl.status === "localhost") {
		blockers.push("PUBLIC_SITE_URL localhost-only");
	} else if (publicSiteUrl.status === "insecure") {
		blockers.push("PUBLIC_SITE_URL http-only");
	} else if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		blockers.push("PUBLIC_SITE_URL query-or-fragment");
	}

	if (facilitatorUrl.status === "missing") {
		blockers.push("X402_FACILITATOR_URL missing");
	} else if (facilitatorUrl.status === "invalid") {
		blockers.push("X402_FACILITATOR_URL invalid");
	} else if (facilitatorUrl.status === "credentials") {
		blockers.push("X402_FACILITATOR_URL embedded-credentials");
	} else if (facilitatorUrl.status === "localhost") {
		blockers.push("X402_FACILITATOR_URL localhost-only");
	} else if (facilitatorUrl.status === "insecure") {
		blockers.push("X402_FACILITATOR_URL http-only");
	} else if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		blockers.push("X402_FACILITATOR_URL query-or-fragment");
	}

	if (!isValidX402Network(config.x402Network)) {
		blockers.push("EM_CASH_X402_NETWORK invalid");
	} else if (requiresProductionX402Network(config)) {
		blockers.push("x402 settlement still on Base Sepolia");
	}

	if (blockers.length === 0) {
		return "Ready. URL and network configuration are production-safe.";
	}

	return `Needs ${blockers.join(", ")}.`;
}

function describeProductionPriority(config: EmCashConfig): string {
	if (config.checkoutEnabled === false) return CHECKOUT_CLOSED_NOTE;
	const x402Step = describeX402VerificationQueueItem(config);
	if (
		!x402Step.startsWith("Ready to verify.") &&
		!x402Step.startsWith("Ready to verify locally.")
	) {
		return x402Step;
	}
	if (requiresProductionX402Network(config)) {
		return "Blocked on a production x402 settlement network. Replace Base Sepolia before claiming live x402 readiness.";
	}
	if (!isValidX402Network(config.x402Network)) {
		return "Blocked on a valid EM_CASH_X402_NETWORK. Use eip155:<chainId> before claiming x402 readiness.";
	}

	const stripeCheckoutStep = describeStripeCheckoutVerificationQueueItem(config);
	if (
		!stripeCheckoutStep.startsWith("Ready to verify.") &&
		!stripeCheckoutStep.startsWith("Ready to verify locally.")
	) {
		return stripeCheckoutStep;
	}
	if (requiresProductionStripeKey(config)) {
		return "Blocked on a live STRIPE_SECRET_KEY. Replace the current key before claiming production Stripe readiness.";
	}

	const stripeWebhookStep = describeStripeWebhookVerificationQueueItem(config);
	if (
		!stripeWebhookStep.startsWith("Ready to verify.") &&
		!stripeWebhookStep.startsWith("Ready to verify locally.")
	) {
		return stripeWebhookStep;
	}

	return "Ready. Complete x402 paid replay first, then run pnpm smoke:stripe through Checkout and signed webhook verification.";
}

function buildProductionHardeningFields(config: EmCashConfig) {
	return [
		{ label: "Verification stage", value: describeVerificationStage(config) },
		{ label: "Runtime secrets", value: describeRuntimeSecretsStatus(config) },
		{ label: "Secret-backed blockers", value: describeSecretBackedBlockers(config) },
		{ label: "Local verification", value: describeLocalVerificationStatus(config) },
		{ label: "Stripe mode", value: describeStripeMode(config) },
		{ label: "Settlement network", value: describeSettlementNetwork(config) },
		{ label: "Canonical URLs", value: describeCanonicalUrlSafety(config) },
		{ label: "Config cleanup blockers", value: describeConfigCleanupBlockers(config) },
		{ label: "Live blockers", value: describeLiveVerificationBlockers(config) },
		{ label: "Immediate priority", value: describeProductionPriority(config) },
	];
}

function buildOperatorSummaryFields(config: EmCashConfig) {
	return [
		{ label: "Verification stage", value: describeVerificationStage(config) },
		{ label: "Immediate priority", value: describeProductionPriority(config) },
		{ label: "Secret-backed blockers", value: describeSecretBackedBlockers(config) },
		{ label: "Config cleanup blockers", value: describeConfigCleanupBlockers(config) },
		{ label: "Live blockers", value: describeLiveVerificationBlockers(config) },
	];
}

function describeVerificationSequence(
	values: VerificationRuleValues,
	config: EmCashConfig,
): string {
	if (config.checkoutEnabled === false && stripeSupportsModel(values.model)) return CHECKOUT_CLOSED_NOTE;
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const stripeSupported = stripeSupportsModel(values.model);
	const x402Ready =
		siteOffersX402(config) &&
		hasValidCreatorWallet(config) &&
		facilitatorUrl.status === "ready" &&
		!facilitatorUrlHasIgnoredParams(facilitatorUrl);

	if (values.model === "day-pass" && values.scopeType === "content") {
		return "1. Change the scope to site or collection. 2. Save the rule. 3. Verify the supported payment rail.";
	}

	const currencyBlock = describeCurrencyBlock(values.model, config);
	if (currencyBlock) return currencyBlock;

	if (values.model === "subscription") {
		return "1. Save the rule. 2. Send checkout.session.completed, customer.subscription.* and invoice.* events to the Stripe webhook. 3. Subscribe with a test card. 4. Advance a Stripe test clock to check renewal, a failed payment and cancellation.";
	}

	if (values.model === "per-article-expiring" && values.ttlHours === undefined) {
		return "1. Add TTL hours. 2. Save the rule. 3. Verify preview expiry. 4. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY.";
	}

	if (values.model === "metered-free" && (values.freeCount === undefined || values.windowDays === undefined)) {
		return "1. Add free count and window days. 2. Save the rule. 3. Exhaust the free-read window. 4. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY.";
	}

	const steps = ["1. Save the rule."];
	let stepNumber = 2;

	if (stripeSupported) {
		if (!config.stripeSecretKey) {
			steps.push(`${stepNumber}. Add STRIPE_SECRET_KEY.`);
			stepNumber += 1;
		} else if (!hasUsableStripeSecretKey(config)) {
			steps.push(
				`${stepNumber}. Replace STRIPE_SECRET_KEY with an sk_test_, sk_live_, rk_test_ or rk_live_ key.`,
			);
			stepNumber += 1;
		}
		if (publicSiteUrl.status !== "ready") {
			steps.push(`${stepNumber}. Fix PUBLIC_SITE_URL for a live https origin.`);
			stepNumber += 1;
		} else if (publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
			steps.push(
				`${stepNumber}. Remove any PUBLIC_SITE_URL query string or fragment so Checkout uses a stable canonical origin.`,
			);
			stepNumber += 1;
		}
		steps.push(
			`${stepNumber}. Run pnpm smoke:stripe to create a Checkout Session, complete the hosted payment, then rerun it with the paid session id. If localhost is unavailable, rerun the same Stripe smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.`,
		);
		stepNumber += 1;
		if (classifyStripeWebhookSecretMode(config.stripeWebhookSecret) === "valid") {
			steps.push(
				`${stepNumber}. Deliver a signed checkout.session.completed webhook and confirm /_emdash/api/plugins/em-cash/stripe-webhook returns 200.`,
			);
			stepNumber += 1;
		} else if (classifyStripeWebhookSecretMode(config.stripeWebhookSecret) === "invalid") {
			steps.push(
				`${stepNumber}. Replace STRIPE_WEBHOOK_SECRET with the exact Stripe whsec signing secret before claiming verified webhook coverage.`,
			);
			stepNumber += 1;
		} else {
			steps.push(`${stepNumber}. Add STRIPE_WEBHOOK_SECRET before claiming verified webhook coverage.`);
			stepNumber += 1;
		}
	}

	if (values.model === "metered-free" || values.model === "per-article-expiring" || x402Ready) {
		if (!hasValidCreatorWallet(config)) {
			steps.push(`${stepNumber}. Add EM_CASH_CREATOR_WALLET.`);
			stepNumber += 1;
		}
		if (facilitatorUrl.status !== "ready") {
			steps.push(`${stepNumber}. Fix X402_FACILITATOR_URL for a live https facilitator.`);
			stepNumber += 1;
		} else if (facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
			steps.push(
				`${stepNumber}. Remove any X402_FACILITATOR_URL query string or fragment so x402 verification uses a stable facilitator endpoint.`,
			);
			stepNumber += 1;
		}
		steps.push(
			`${stepNumber}. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY and confirm entitlement persistence. If localhost is unavailable, rerun the x402 smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.`,
		);
	}

	return steps.join(" ");
}

function describeNextRunnableCommand(
	values: VerificationRuleValues,
	config: EmCashConfig,
): string {
	if (config.checkoutEnabled === false && stripeSupportsModel(values.model)) return CHECKOUT_CLOSED_NOTE;
	const publicSiteUrl = classifyUrlReadiness(config.publicSiteUrl);
	const facilitatorUrl = classifyUrlReadiness(config.x402FacilitatorUrl);
	const stripeSupported = stripeSupportsModel(values.model);
	const stripeReady =
		stripeSupported &&
		hasUsableStripeSecretKey(config) &&
		isReadyCanonicalPublicSiteUrl(publicSiteUrl);
	const x402ModelSupported =
		siteOffersX402(config) &&
		(values.model === "per-article" ||
			values.model === "day-pass" ||
			values.model === "per-article-expiring" ||
			values.model === "metered-free");
	const x402Ready =
		siteOffersX402(config) &&
		hasValidCreatorWallet(config) &&
		facilitatorUrl.status === "ready" &&
		!facilitatorUrlHasIgnoredParams(facilitatorUrl);

	if (values.model === "day-pass" && values.scopeType === "content") {
		return 'No command yet. Change the scope to "site" or "collection" first.';
	}

	const currencyBlock = describeCurrencyBlock(values.model, config);
	if (currencyBlock) return currencyBlock;

	if (values.model === "subscription") {
		return "No smoke script covers memberships yet. Subscribe through the paywall with a Stripe test card and use a Stripe test clock for renewals.";
	}

	if (values.model === "per-article-expiring" && values.ttlHours === undefined) {
		return "No command yet. Add TTL hours and save the rule before running smoke coverage.";
	}

	if (values.model === "metered-free" && (values.freeCount === undefined || values.windowDays === undefined)) {
		return "No command yet. Add free count and window days, then save the rule before running smoke coverage.";
	}

	if (x402Ready && stripeReady) {
		return `Priority 1: EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402.${describeSmokeTargetOverrideHint(publicSiteUrl, "pnpm smoke:x402")} Priority 2: pnpm smoke:stripe, then EM_CASH_STRIPE_SESSION_ID=<paid-session-id> pnpm smoke:stripe after Checkout payment.${describeSmokeTargetOverrideHint(publicSiteUrl, "pnpm smoke:stripe")}`;
	}

	if (stripeReady) {
		return `Next: pnpm smoke:stripe, then EM_CASH_STRIPE_SESSION_ID=<paid-session-id> pnpm smoke:stripe after completing the hosted Checkout payment.${describeSmokeTargetOverrideHint(publicSiteUrl, "pnpm smoke:stripe")}`;
	}

	if (x402Ready) {
		return config.x402PayerPrivateKeyAvailable
			? `Next: pnpm smoke:x402.${describeSmokeTargetOverrideHint(publicSiteUrl, "pnpm smoke:x402")}`
			: `Next: EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402.${describeSmokeTargetOverrideHint(publicSiteUrl, "pnpm smoke:x402")}`;
	}

	if (stripeSupported && !config.stripeSecretKey) {
		return "Blocked on STRIPE_SECRET_KEY. Add it before running pnpm smoke:stripe.";
	}
	if (stripeSupported && config.stripeSecretKey && !hasUsableStripeSecretKey(config)) {
		return "Blocked on a valid STRIPE_SECRET_KEY. Replace it with an sk_test_, sk_live_, rk_test_ or rk_live_ key before running pnpm smoke:stripe.";
	}

	if (stripeSupported && publicSiteUrl.status === "missing") {
		return "Blocked on PUBLIC_SITE_URL. Set the canonical https origin before running pnpm smoke:stripe against a non-local deploy.";
	}

	if (stripeSupported && publicSiteUrl.status === "invalid") {
		return "Blocked on a valid PUBLIC_SITE_URL. Fix it before running pnpm smoke:stripe.";
	}
	if (stripeSupported && publicSiteUrl.status === "credentials") {
		return "Blocked on a clean PUBLIC_SITE_URL. Remove embedded credentials before running pnpm smoke:stripe.";
	}

	if (stripeSupported && publicSiteUrl.status === "localhost") {
		return "Blocked on a live https PUBLIC_SITE_URL. Replace localhost before running pnpm smoke:stripe for production coverage, or set EM_CASH_SMOKE_URL to a reachable deployed post URL.";
	}

	if (stripeSupported && publicSiteUrl.status === "insecure") {
		return "Blocked on an https PUBLIC_SITE_URL. Move it to https before running pnpm smoke:stripe for production coverage.";
	}
	if (stripeSupported && publicSiteUrlHasIgnoredParams(publicSiteUrl)) {
		return "Blocked on a clean PUBLIC_SITE_URL. Remove any query string or fragment before running pnpm smoke:stripe.";
	}

	if (x402ModelSupported && !hasValidCreatorWallet(config)) {
		return "Blocked on runtime x402 setup. Add EM_CASH_CREATOR_WALLET, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}

	if (x402ModelSupported && facilitatorUrl.status === "missing") {
		return "Blocked on X402_FACILITATOR_URL. Set it, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}

	if (x402ModelSupported && facilitatorUrl.status === "invalid") {
		return "Blocked on a valid X402_FACILITATOR_URL. Fix it, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}
	if (x402ModelSupported && facilitatorUrl.status === "credentials") {
		return "Blocked on a clean X402_FACILITATOR_URL. Remove embedded credentials, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}

	if (x402ModelSupported && facilitatorUrl.status === "localhost") {
		return "Blocked on a live X402_FACILITATOR_URL. Replace localhost, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}

	if (x402ModelSupported && facilitatorUrl.status === "insecure") {
		return "Blocked on an https X402_FACILITATOR_URL. Move it to https, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}
	if (x402ModelSupported && facilitatorUrlHasIgnoredParams(facilitatorUrl)) {
		return "Blocked on a clean X402_FACILITATOR_URL. Remove any query string or fragment, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.";
	}

	return "No smoke command is ready yet. Finish the setup blockers above, save the rule, then rerun the matching smoke script.";
}

function draftRuleFields(
	values: RuleFormValues,
	config: EmCashConfig,
	rules: RuleRecord[],
	currentRuleId?: string,
) {
	return [
		{
			label: "Access plan",
			value: describePresetName(values),
		},
		{
			label: "Applies to",
			value: describeApplyTargetSummary(values, config),
		},
		{
			label: "Reader outcome",
			value: describeReaderExperience(values, config),
		},
		{
			label: "Save status",
			value: describeDraftSaveStatus({
				values,
				rules,
				currentRuleId,
				currency: config.currency,
			}),
		},
		{ label: "Price", value: formatMoney(values.priceUsd, config.currency) },
		{ label: "Preview", value: `${values.previewWords} preview words` },
		...draftRuleSettingFields(values, config.currency),
	];
}

function draftRuleSettingFields(values: RuleFormValues, currency: string) {
	if (values.model === "per-article-expiring") {
		return [
			{
				label: "TTL",
				value:
					typeof values.ttlHours === "number"
						? `${values.ttlHours}h`
						: "Missing until TTL hours is set",
			},
		];
	}

	if (values.model === "metered-free") {
		return [
			{
				label: "Free count",
				value:
					typeof values.freeCount === "number"
						? String(values.freeCount)
						: "Missing until free count is set",
			},
			{
				label: "Window",
				value:
					typeof values.windowDays === "number"
						? `${values.windowDays} days`
						: "Missing until window days is set",
			},
		];
	}

	if (values.model === "subscription") {
		return membershipSettingFields(values, currency);
	}

	return [];
}

function membershipSettingFields(
	values: {
		interval?: SubscriptionInterval | null;
		yearlyPriceUsd?: number | null;
		trialDays?: number | null;
		teamSeatsMax?: number;
		teamDomain?: string;
	},
	currency: string,
) {
	const fields = [{ label: "Billing", value: describeBillingInterval(values.interval) }];
	if (values.teamSeatsMax) fields.push({ label: "Per-seat pricing", value: `Up to ${values.teamSeatsMax} seats` });
	if (values.teamDomain) fields.push({ label: "Verified joining domain", value: values.teamDomain });
	if (typeof values.yearlyPriceUsd === "number") {
		fields.push({ label: "Yearly price", value: formatMoney(values.yearlyPriceUsd, currency) });
	}
	if (typeof values.trialDays === "number") {
		fields.push({ label: "Free trial", value: `${values.trialDays} days` });
	}
	return fields;
}

function draftRuleOperatorFields(
	values: RuleFormValues,
	config: EmCashConfig,
) {
	return [
		{
			label: "Rule priority",
			value: describePriorityTier(values),
		},
		{
			label: "Scope coverage",
			value: describeScopeCoverage(values),
		},
		{
			label: "Card checkout",
			value: describeCardSupport(values.model, config),
		},
		{
			label: "Stripe prerequisites",
			value: describeStripePrerequisites(values, config),
		},
		{
			label: "x402 replay",
			value: describeCryptoSupportForModel(values.model, config),
		},
		{
			label: "x402 prerequisites",
			value: describeX402PrerequisitesForModel(values.model, config),
		},
		{
			label: "Launch readiness",
			value: describeLaunchReadiness(values, config),
		},
		{
			label: "Next verification step",
			value: describeNextVerificationStep(values, config),
		},
		{
			label: "Verification sequence",
			value: describeVerificationSequence(values, config),
		},
		{
			label: "Next runnable command",
			value: describeNextRunnableCommand(values, config),
		},
	];
}

function savedRuleFields(
	rule: PricingScopeRule,
	config: EmCashConfig,
	rules: RuleRecord[],
) {
	void rules;
	return [
		...(isSubscriptionRule(rule) && rule.name
			? [{ label: "Plan name", value: rule.name }]
			: []),
		...(isSubscriptionRule(rule) && rule.description
			? [{ label: "Plan description", value: rule.description }]
			: []),
		{
			label: "Access plan",
			value: describePresetName(rule),
		},
		{
			label: "Applies to",
			value: describeApplyTargetSummary(rule, config),
		},
		{
			label: "Reader outcome",
			value:
				rule.model === "subscription"
					? `Access to ${describeMembershipScope(rule.scopeType)} while a membership is active`
					: rule.model === "metered-free"
					? `Free ${rule.freeCount ?? config.defaultFreeCount} reads every ${rule.windowDays ?? config.defaultWindowDays} days`
					: rule.model === "day-pass"
						? "24 hour pass across the matched scope"
						: rule.model === "per-article-expiring"
							? `Single article unlock for ${rule.ttlHours ?? config.defaultTtlHours} hours`
							: "Permanent single article unlock",
		},
		{ label: "Price", value: formatMoney(rule.priceUsd, config.currency) },
		{ label: "Preview", value: `${rule.previewWords} preview words` },
		...savedRuleSettingFields(rule, config.currency),
	];
}

function savedRuleOperatorFields(rule: PricingScopeRule, config: EmCashConfig) {
	return [
		{
			label: "Rule priority",
			value: describePriorityTier(rule),
		},
		{
			label: "Scope coverage",
			value: describeScopeCoverage(rule),
		},
		{ label: "Updated", value: rule.updatedAt },
		...savedRuleSettingFields(rule, config.currency),
		{
			label: "Card checkout",
			value: describeCardSupport(rule.model, config),
		},
		{
			label: "Stripe prerequisites",
			value: describeStripePrerequisites(rule, config),
		},
		{ label: "x402 replay", value: describeCryptoSupportForModel(rule.model, config) },
		{
			label: "x402 prerequisites",
			value: describeX402PrerequisitesForModel(rule.model, config),
		},
		{
			label: "Launch readiness",
			value: describeLaunchReadiness(rule, config),
		},
		{
			label: "Next verification step",
			value: describeNextVerificationStep(rule, config),
		},
		{
			label: "Verification sequence",
			value: describeVerificationSequence(rule, config),
		},
		{
			label: "Next runnable command",
			value: describeNextRunnableCommand(rule, config),
		},
	];
}

function savedRuleSettingFields(rule: RuleRecord, currency: string) {
	const fields: Array<{ label: string; value: string }> = [];
	if (rule.free) fields.push({ label: "Public access", value: "Always free" });
	if (rule.freeFrom && rule.freeUntil) fields.push({ label: "Free window", value: `${rule.freeFrom} – ${rule.freeUntil}` });
	if (rule.freeFlagField) fields.push({ label: "Free when checked", value: rule.freeFlagField });
	if (rule.freeWindow) fields.push({ label: "Entry free window", value: `${rule.freeWindow.hours} hours from ${rule.freeWindow.dateField}` });
	if (rule.dripDays) fields.push({ label: "Drip", value: `${rule.dripDays} days after joining` });

	if (typeof rule.ttlHours === "number") {
		fields.push({ label: "TTL", value: `${rule.ttlHours}h` });
	}

	if (typeof rule.freeCount === "number") {
		fields.push({ label: "Free count", value: String(rule.freeCount) });
	}

	if (typeof rule.windowDays === "number") {
		fields.push({ label: "Window", value: `${rule.windowDays} days` });
	}

	if (rule.meterByVerifiedReader) {
		fields.push({ label: "Metered by", value: "Proved email address when signed in" });
	}

	if (rule.model === "subscription") {
		fields.push(...membershipSettingFields(rule, currency));
	}

	return fields;
}

function rulePlanGroupKey(rule: RuleRecord): string {
	return [
		rule.scopeType,
		rule.model,
		rule.priceUsd.toFixed(2),
		rule.previewWords,
		rule.ttlHours ?? "",
		rule.freeCount ?? "",
		rule.windowDays ?? "",
	].join("|");
}

function summarizeRulePlanTargets(rules: RuleRecord[]): string {
	const targets = rules.map((rule) => describeRuleTarget(rule));
	if (targets.length === 1) {
		return `Used once: ${targets[0]}.`;
	}

	const preview = targets.slice(0, 3).join(", ");
	if (targets.length <= 3) {
		return `Used in ${targets.length} places: ${preview}.`;
	}

	return `Used in ${targets.length} places: ${preview}, and ${targets.length - 3} more.`;
}

function buildRulePlanGroups(
	rules: PricingScopeRule[],
	config: EmCashConfig,
): RulePlanGroup[] {
	const groups = new Map<string, PricingScopeRule[]>();

	for (const rule of rules) {
		const key = rulePlanGroupKey(rule);
		const existing = groups.get(key);
		if (existing) {
			existing.push(rule);
		} else {
			groups.set(key, [rule]);
		}
	}

	return Array.from(groups.entries())
		.map(([key, groupedRules]) => {
			const starterRule = groupedRules[0];
			return {
				key,
				name: describePresetName(starterRule),
				priceLabel: formatMoney(starterRule.priceUsd, config.currency),
				readerOutcome:
					starterRule.model === "subscription"
						? `Access to ${describeMembershipScope(starterRule.scopeType)} while a membership is active`
						: starterRule.model === "metered-free"
						? `Free ${starterRule.freeCount ?? config.defaultFreeCount} reads every ${starterRule.windowDays ?? config.defaultWindowDays} days`
						: starterRule.model === "day-pass"
							? "24 hour pass across the matched scope"
							: starterRule.model === "per-article-expiring"
								? `Single article unlock for ${starterRule.ttlHours ?? config.defaultTtlHours} hours`
								: "Permanent single article unlock",
				previewLabel: `${starterRule.previewWords} preview words`,
				targetSummary: summarizeRulePlanTargets(groupedRules),
				starterRuleId: starterRule.id,
			};
		})
		.sort((left, right) => {
			const countDelta =
				(groups.get(right.key)?.length ?? 0) - (groups.get(left.key)?.length ?? 0);
			if (countDelta !== 0) return countDelta;
			return left.name.localeCompare(right.name);
		});
}

function buildDraftGuidanceBanners(input: {
	values: RuleFormValues;
	config: EmCashConfig;
	rules: RuleRecord[];
	currentRuleId?: string;
}): Block[] {
	const { values, config, rules, currentRuleId } = input;
	const banners: Block[] = [];
	const savedScopeStatus = describeSavedScopeStatus({
		values,
		rules,
		currentRuleId,
		currency: config.currency,
	});
	const constraintCheck = describeRuleConstraint(values);
	const requiredInputs = describeRequiredInputs(values, config.currency);
	const launchReadiness = describeLaunchReadiness(values, config);
	const nextRunnableCommand = describeNextRunnableCommand(values, config);

	if (savedScopeStatus.startsWith("A saved ")) {
		banners.push(
			blocks.banner({
				title: "Duplicate scope",
				description: savedScopeStatus,
				variant: "alert",
			}),
		);
	}

	if (constraintCheck.startsWith("Invalid combination.")) {
		banners.push(
			blocks.banner({
				title: "Invalid rule shape",
				description: constraintCheck,
				variant: "alert",
			}),
		);
	}

	if (requiredInputs !== "All rule-specific inputs are present.") {
		banners.push(
			blocks.banner({
				title: "Missing rule input",
				description: requiredInputs,
				variant: "alert",
			}),
		);
	}

	if (launchReadiness.startsWith("Needs ") || launchReadiness.startsWith("Not launch-ready.")) {
		banners.push(
			blocks.banner({
				title: "Live verification blocked",
				description: `${launchReadiness} ${describeNextVerificationStep(values, config)}`,
				variant: "default",
			}),
		);
	}

	if (
		nextRunnableCommand.startsWith("Next:") ||
		nextRunnableCommand.startsWith("Priority 1:")
	) {
		banners.push(
			blocks.banner({
				title: "Smoke verification ready",
				description: nextRunnableCommand,
				variant: "default",
			}),
		);
	}

	return banners;
}

export function buildAdminPage(input: {
	canManageStripePrices?: boolean;
	config: EmCashConfig;
	rules: RuleRecord[];
	editorPlans?: ReadonlyMap<string, RuleRecord>;
	ruleFilters: AdminRuleFilters;
	opsVisibility: "hidden" | "visible";
	entitlements: EntitlementRecord[];
	/** Most recently changed memberships. Optional so older callers keep working. */
	subscriptions?: SubscriptionRecord[];
	analytics: AnalyticsEventRecord[];
	warnings: string[];
	editingRule: RuleRecord | null;
	formValues?: RuleFormValues;
	submittedPriceText?: { priceUsd: string; yearlyPriceUsd: string };
	toast?: BlockResponse["toast"];
	/** The "Membership emails" section, shown after the memberships table. */
	membershipEmailBlocks?: Block[];
}): BlockResponse {
	const {
		config,
		rules,
		ruleFilters,
		opsVisibility,
		entitlements,
		subscriptions = [],
		analytics,
		warnings,
		editingRule,
		formValues,
		toast,
		membershipEmailBlocks = [],
	} =
		input;
	const sortedRules = [...rules].sort(compareRulesForDisplay);
	const filteredRules = filterRules(sortedRules, ruleFilters);
	const reusableRulePlanGroups = buildRulePlanGroups(filteredRules.filter(hasPricingScope).filter((rule) => !rule.requiredPlanId), config);
	const showReusableRulePlanGroups =
		reusableRulePlanGroups.length > 0 && filteredRules.length > 0;
	const scopeTypeOptions = buildFilterOptions({
		values: ["content", "path", "tag", "category", "collection", "site"] satisfies RuleRecord["scopeType"][],
		selectedValue: ruleFilters.scopeType,
		getCount: (scopeType) => sortedRules.filter((rule) => rule.scopeType === scopeType).length,
		formatLabel: titleizeScopeType,
		allLabel: "All scopes",
	});
	const modelOptions = buildFilterOptions({
		values: [
			"per-article",
			"per-article-expiring",
			"day-pass",
			"metered-free",
			"subscription",
		] satisfies RuleModel[],
		selectedValue: ruleFilters.model,
		getCount: (model) => sortedRules.filter((rule) => rule.model === model).length,
		formatLabel: titleizeRuleModel,
		allLabel: "All models",
	});
	const ruleFilterPresetButtons = buildRuleFilterPresetButtons({
		filters: ruleFilters,
		scopeTypeOptions,
		modelOptions,
	});

	const ruleFormActionId = editingRule ? `save_rule:${editingRule.id}` : "save_rule";
	const activeFormValues: RuleFormValues = formValues ?? {
		scopeType: editingRule && hasPricingScope(editingRule) ? editingRule.scopeType : "content",
		scopeKey: editingRule?.scopeKey ?? "",
		model: editingRule?.model ?? config.defaultModel,
		priceUsd: editingRule?.priceUsd ?? config.defaultPriceUsd,
		previewWords: editingRule?.previewWords ?? config.defaultPreviewWords,
		ttlHours: editingRule?.ttlHours ?? undefined,
		freeCount: editingRule?.freeCount ?? undefined,
		windowDays: editingRule?.windowDays ?? undefined,
		interval: editingRule?.interval ?? undefined,
		yearlyPriceUsd: editingRule?.yearlyPriceUsd ?? undefined,
		teamSeatsMax: editingRule?.teamSeatsMax,
		teamDomain: editingRule?.teamDomain,
		trialDays: editingRule?.trialDays ?? undefined,
		name: editingRule?.name,
		description: editingRule?.description,
	};
	const outputBlocks: Block[] = [
		blocks.header("EmDash Memberships"),
		blocks.context("Build the access plan first. Payment diagnostics stay in the secondary ops sections so the default view stays focused on what readers can buy and where it applies."),
		blocks.stats([
			{ label: "Rules", value: rules.length },
			{ label: "Entitlements", value: entitlements.length },
			{
				label: "Stripe",
				value: !config.stripeSecretKey
					? "Disabled"
					: hasUsableStripeSecretKey(config)
						? config.checkoutEnabled === false ? "Configured; Checkout closed" : "Enabled"
						: "Needs valid key",
			},
			{
				label: "x402",
				value: !siteOffersX402(config)
					? "Off (US dollars only)"
					: hasValidCreatorWallet(config)
					? "Enabled"
					: classifyCreatorWalletStatus(config.creatorWallet) === "invalid"
						? "Needs valid wallet"
						: "Needs wallet",
			},
		]),
		blocks.section(editingRule ? "Update access plan" : "Create access plan"),
		blocks.context("1. Pick an access plan. 2. Choose where it applies. 3. Save it. 4. Open ops only when you are ready to verify Checkout or x402."),
		blocks.actions(ruleTemplateButtons()),
		blocks.context("Then choose where this draft should apply. These shortcuts update the target without changing the rest of the draft."),
		blocks.actions(
			buildScopeShortcutButtons({
				values: activeFormValues,
				config,
				rules,
				currentRuleId: editingRule?.id,
			}),
		),
		blocks.banner({
			title: editingRule ? "Current draft update" : "Current draft",
			description: describeDraftSummary({
				values: activeFormValues,
				config,
				rules,
				currentRuleId: editingRule?.id,
			}),
			variant: "default",
		}),
		blocks.fields([
			{
				label: "Access plan",
				value: describePresetName(activeFormValues),
			},
			{
				label: "Applies to",
				value: describeApplyTargetSummary(activeFormValues, config),
			},
			{
				label: "Custom target",
				value: describeCustomTargetGuidance(activeFormValues, config),
			},
		]),
		...(showReusableRulePlanGroups
			? [
				blocks.divider(),
				blocks.section("Reusable plan groups"),
				blocks.context(
					hasActiveRuleFilters(ruleFilters)
						? "These plan starters match the current scope/model filters. Copy a plan into the draft, then point it at the article, collection, or site you want to monetise."
						: "Start from one of these saved pricing plans when you want the same reader offer in another place. Copy a plan into the draft, then point it at the article, collection, or site you want to monetise.",
				),
			]
			: []),
		...reusableRulePlanGroups.flatMap((group) => {
			const starterRule = rules.find((rule) => rule.id === group.starterRuleId);
			const blocksForGroup: Block[] = [
				blocks.section(group.name, {
					accessory: elements.button("load_saved_plan", "Copy into draft", {
						value: group.starterRuleId,
					}),
				}),
				blocks.fields([
					{ label: "Reader outcome", value: group.readerOutcome },
					{ label: "Price", value: group.priceLabel },
					{ label: "Preview", value: group.previewLabel },
					{ label: "Used in", value: group.targetSummary },
				]),
			];
			if (starterRule && hasPricingScope(starterRule)) {
				blocksForGroup.push(
					blocks.actions(
						buildScopeShortcutButtonsForValues({
							values: {
								scopeType: starterRule.scopeType,
								scopeKey: starterRule.scopeKey,
								model: starterRule.model,
								priceUsd: starterRule.priceUsd,
								previewWords: starterRule.previewWords,
								ttlHours: starterRule.ttlHours ?? undefined,
								freeCount: starterRule.freeCount ?? undefined,
								windowDays: starterRule.windowDays ?? undefined,
								interval: starterRule.interval ?? undefined,
								yearlyPriceUsd: starterRule.yearlyPriceUsd ?? undefined,
								trialDays: starterRule.trialDays ?? undefined,
							},
							config,
							rules,
						}),
					),
				);
			}
			return blocksForGroup;
		}),
		blocks.divider(),
		blocks.context("Use the buttons above for the common case. Only edit the fields below when you need a custom target. Clear form exits edit mode. Refresh reloads the latest rules, entitlements, and analytics."),
		blocks.section(editingRule ? "Draft access update" : "Draft access plan"),
		blocks.fields(draftRuleFields(activeFormValues, config, rules, editingRule?.id)),
		blocks.form({
			blockId: "rule-form",
			fields: [
				elements.select(
					"scopeType",
					"Apply to",
					[
						{ label: "Content", value: "content" },
						{ label: "Collection", value: "collection" },
						{ label: "Site", value: "site" },
					],
					{
						initialValue: activeFormValues.scopeType,
					},
				),
				elements.textInput("scopeKey", "Target name", {
					placeholder: getScopeKeyExample(activeFormValues, config),
					initialValue: activeFormValues.scopeKey,
				}),
				elements.select(
					"model",
					"Access model",
					buildRuleModelOptions(activeFormValues),
					{
						initialValue: activeFormValues.model,
					},
				),
				// Block Kit number inputs have an implicit HTML step of 1. Use
				// decimal text for money and validate it in the save handler.
				elements.textInput("priceUsd", `Price (${config.currency.toUpperCase()})`, {
					initialValue: input.submittedPriceText?.priceUsd ?? String(activeFormValues.priceUsd),
					placeholder: "5.00",
				}),
				elements.numberInput("previewWords", "Preview words", {
					initialValue: activeFormValues.previewWords,
					min: 1,
				}),
				{
					...elements.numberInput("ttlHours", "TTL hours", {
						initialValue: activeFormValues.ttlHours,
						min: 1,
					}),
					condition: { field: "model", eq: "per-article-expiring" },
				},
				{
					...elements.numberInput("freeCount", "Free count", {
						initialValue: activeFormValues.freeCount,
						min: 1,
					}),
					condition: { field: "model", eq: "metered-free" },
				},
				{
					...elements.numberInput("windowDays", "Window days", {
						initialValue: activeFormValues.windowDays,
						min: 1,
					}),
					condition: { field: "model", eq: "metered-free" },
				},
				{
					...elements.select(
						"meterByVerifiedReader",
						"Count a signed-in reader's free reads by",
						[
							{ label: "Their browser cookie (default)", value: "false" },
							{ label: "Their proved email address, once they sign in", value: "true" },
						],
						{ initialValue: String(activeFormValues.meterByVerifiedReader === true) },
					),
					condition: { field: "model", eq: "metered-free" },
				},
				{
					...elements.select(
						"interval",
						"Billing interval",
						[
							{ label: "Monthly", value: "month" },
							{ label: "Yearly", value: "year" },
						],
						{ initialValue: activeFormValues.interval ?? "month" },
					),
					condition: { field: "model", eq: "subscription" },
				},
				{
					...elements.textInput(
						"yearlyPriceUsd",
						`Yearly price (${config.currency.toUpperCase()}, optional)`,
						{
							initialValue: input.submittedPriceText?.yearlyPriceUsd
								?? activeFormValues.yearlyPriceUsd?.toString()
								?? "",
							placeholder: "50.00",
						},
					),
					condition: { field: "model", eq: "subscription" },
				},
				{
					...elements.numberInput("teamSeatsMax", "Maximum seats (optional, per-seat pricing)", { initialValue: activeFormValues.teamSeatsMax, min: 2, max: 500 }),
					condition: { field: "model", eq: "subscription" },
				},
				{
					...elements.textInput("teamDomain", "Verified email domain allowed to join (optional)", { initialValue: activeFormValues.teamDomain ?? "" }),
					condition: { field: "model", eq: "subscription" },
				},
				{
					...elements.numberInput("trialDays", "Free trial days (optional)", {
						initialValue: activeFormValues.trialDays,
						min: 1,
					}),
					condition: { field: "model", eq: "subscription" },
				},
				{
					...elements.textInput(
						"name",
						`Plan name readers see (optional, up to ${PLAN_NAME_MAX_LENGTH} characters)`,
						{
							placeholder: "Supporter",
							initialValue: activeFormValues.name ?? "",
						},
					),
					condition: { field: "model", eq: "subscription" },
				},
				{
					...elements.textInput(
						"description",
						`Plan description (optional, up to ${PLAN_DESCRIPTION_MAX_LENGTH} characters)`,
						{
							placeholder: "Every video, plus a thank-you in the credits.",
							initialValue: activeFormValues.description ?? "",
							multiline: true,
						},
					),
					condition: { field: "model", eq: "subscription" },
				},
			],
			submit: {
				label: editingRule ? "Update rule" : "Create rule",
				actionId: ruleFormActionId,
			},
		}),
		blocks.actions([
			elements.button("new_rule", "Clear form"),
			elements.button("refresh_admin", "Refresh", { style: "primary" }),
		]),
		...buildDraftGuidanceBanners({
			values: activeFormValues,
			config,
			rules,
			currentRuleId: editingRule?.id,
		}),
		blocks.divider(),
		blocks.header("Saved access plans"),
		blocks.context(describeFilteredRuleSet({
			filters: ruleFilters,
			filteredCount: filteredRules.length,
			totalCount: sortedRules.length,
		})),
		blocks.form({
			blockId: "rule-filter-form",
			fields: [
				elements.select("scopeType", "Filter by scope", scopeTypeOptions, {
					initialValue: ruleFilters.scopeType,
				}),
				elements.select("model", "Filter by model", modelOptions, {
					initialValue: ruleFilters.model,
				}),
			],
			submit: {
				label: "Apply rule filters",
				actionId: "rule_filters",
			},
		}),
		...(ruleFilterPresetButtons.length > 0
			? [blocks.actions(ruleFilterPresetButtons)]
			: []),
		blocks.context("Saved access plans stay in precedence order. Copy one into the draft when you want to reuse it somewhere else, or use Edit to change the existing saved rule."),
	];

	if (editingRule) {
		outputBlocks.push(...stripePriceBlocks(editingRule, config.currency, input.canManageStripePrices === true));
		outputBlocks.push(
			blocks.banner({
				title: "Editing rule",
				description: `Updating ${describeRuleHeadline(editingRule)}. Use Clear form to switch back to create mode.`,
				variant: "default",
			}),
		);
	}

	if (sortedRules.length === 0) {
		outputBlocks.push(blocks.context("No rules yet. Create your first access rule above."));
	} else if (filteredRules.length === 0) {
		outputBlocks.push(
			blocks.context("No saved rules match the current scope/model filters. Adjust the filters or clear them to review the full precedence stack."),
		);
	} else {
		const termCount = filteredRules.filter((rule) => isTermScope(rule.scopeType)).length;
		if (termCount) {
			outputBlocks.push(blocks.section(`${formatRuleCount(termCount)} on tags and categories`, {
				accessory: elements.link("Manage protection", { kind: "plugin-page", path: "/taxonomy-protection" }),
			}));
		}
		for (const rule of filteredRules) {
			if (!hasPricingScope(rule)) continue;
			if (rule.requiredPlanId) {
				const plan = input.editorPlans?.get(rule.requiredPlanId);
				outputBlocks.push(
					blocks.section(`Editor protection for ${rule.scopeKey}`),
					blocks.context(plan
						? `Selected plan: ${plan.name ?? plan.id}. Existing entitlements for this entry also apply.`
						: `Plan unavailable: ${rule.requiredPlanId}. Select a replacement or remove this protection in the content editor.`),
					blocks.actions([elements.button("delete_rule", "Remove protection", {
						style: "danger", value: rule.id,
						confirm: {
							title: "Remove editor protection?",
							text: "The next applicable access rule takes effect. Without one, this content becomes public.",
							confirm: "Remove", deny: "Cancel", style: "danger",
						},
					})]),
				);
				continue;
			}
			outputBlocks.push(
				blocks.section(describeRuleHeadline(rule), {
					accessory: elements.button("load_saved_plan", "Copy into draft", {
						value: rule.id,
					}),
				}),
			);
			outputBlocks.push(
				blocks.fields(savedRuleFields(rule, config, rules)),
			);
			if (opsVisibility === "visible") {
				outputBlocks.push(
					blocks.fields(savedRuleOperatorFields(rule, config)),
					blocks.context(
						"Use Edit to load this saved plan back into the draft workspace when you want to change the rule or rerun the operator checks against a modified target.",
					),
				);
			}
			outputBlocks.push(
				blocks.actions([
					elements.button("edit_rule", "Edit", { value: rule.id }),
					elements.button("delete_rule", "Delete", {
						style: "danger",
						value: rule.id,
						confirm: {
							title: "Delete rule?",
							text: `Remove ${formatRuleSummary(rule, config.currency)} from EmDash Memberships.`,
							confirm: "Delete",
							deny: "Cancel",
							style: "danger",
						},
					}),
				]),
			);
		}
	}

	outputBlocks.push(
		blocks.divider(),
		blocks.section("Operator diagnostics"),
		blocks.fields(buildOperatorSummaryFields(config)),
		blocks.context(
			opsVisibility === "visible"
				? warnings.length > 0
					? `Advanced payment verification and launch-readiness details are open below for operators, including ${warnings.length} setup warning${warnings.length === 1 ? "" : "s"}.`
					: "Advanced payment verification and launch-readiness details are open below for operators."
				: warnings.length > 0
					? `Hidden by default. ${warnings.length} setup warning${warnings.length === 1 ? " is" : "s are"} waiting in diagnostics when you are ready to verify Checkout, webhooks, x402 replay, or production readiness.`
					: "Hidden by default. Open this only when you are ready to verify Checkout, webhooks, x402 replay, or production readiness.",
		),
		blocks.actions([
			opsVisibility === "visible"
				? elements.button("hide_ops", "Hide diagnostics")
				: elements.button("show_ops", "Open diagnostics", { style: "primary" }),
		]),
	);

	if (opsVisibility === "visible") {
		outputBlocks.push(
			blocks.section("Draft payment ops"),
			blocks.context("Optional operator details for the current draft. Open this only when the plan shape is correct and you are ready to verify Checkout, webhooks, x402 replay, or launch readiness."),
			blocks.fields(draftRuleOperatorFields(activeFormValues, config)),
			blocks.divider(),
			blocks.section("Rail ops and diagnostics"),
			blocks.context("Secondary operator section for secret state, verification order, and production hardening after the reader-facing access plan is decided."),
			...(warnings.length > 0
				? [
					blocks.section("Setup warnings"),
					blocks.context("These runtime and URL warnings are operator-facing. Fix them before claiming production readiness."),
					...warnings.map((warning) =>
						blocks.banner({
							title: "Setup warning",
							description: warning,
							variant: "alert",
						}),
					),
				]
				: []),
			blocks.section("Rail readiness"),
			blocks.fields(buildRailReadinessFields(config)),
			blocks.section("Verification queue"),
			blocks.fields(buildVerificationQueueFields(config)),
			blocks.section("Secret checklist"),
			blocks.fields(buildSecretChecklistFields(config)),
			blocks.section("Production hardening"),
			blocks.fields(buildProductionHardeningFields(config)),
			blocks.fields([
				{ label: "Network", value: `${config.x402Network} / ${config.asset}` },
				{ label: "Facilitator", value: config.x402FacilitatorUrl },
				{ label: "Public site URL", value: config.publicSiteUrl ?? "Using request origin" },
			]),
		);
	}

	outputBlocks.push(
		blocks.header("Recent entitlements"),
		blocks.table({
			blockId: "entitlements-table",
			pageActionId: "noop_page",
			columns: [
			{ key: "subject", label: "Subject" },
			{ key: "content", label: "Content" },
			{ key: "source", label: "Source" },
			{ key: "amount", label: "Amount" },
			{ key: "status", label: "Status" },
			{ key: "createdAt", label: "Created" },
			],
			rows: entitlements.map((entitlement) => ({
				// A member subject ID already reads `member:<address>`.
				subject:
					entitlement.subjectType === "member"
						? entitlement.subjectId
						: `${entitlement.subjectType}:${entitlement.subjectId}`,
				content: entitlement.contentId,
				source: entitlement.source,
				// x402 settles in USDC, so its amounts are dollars whatever the site currency.
				amount: formatMoney(
					entitlement.amountUsd,
					entitlement.source === "x402" ? "usd" : config.currency,
				),
				status: entitlement.status,
				createdAt: entitlement.createdAt,
			})),
			emptyText: "No entitlements yet",
		}),
		blocks.header("Memberships"),
		blocks.table({
			blockId: "subscriptions-table",
			pageActionId: "noop_page",
			columns: [
				{ key: "reader", label: "Reader" },
				{ key: "plan", label: "Plan" },
				{ key: "price", label: "Price" },
				{ key: "status", label: "Status" },
				{ key: "renews", label: "Paid through" },
				{ key: "terms", label: "Terms agreed" },
			],
			rows: subscriptions.map((subscription) => ({
				reader: subscription.email ?? subscription.stripeCustomerId ?? subscription.id,
				plan: `${describePresetName({
					scopeType: subscription.ruleScopeType,
					model: "subscription",
				})} · ${subscription.ruleScopeType === "site" ? "site-wide" : subscription.ruleScopeKey}`,
				// A membership bills in the currency it was sold in. Records from
				// before currencies existed have none and are in dollars.
				price: `${formatMoney(subscription.priceUsd, subscription.currency ?? "usd")} a ${subscription.interval}`,
				status: subscription.cancelAtPeriodEnd
					? `${subscription.status} (cancels at period end)`
					: subscription.status,
				renews: subscription.paidThrough ?? "—",
				terms: subscription.termsAcceptedAt ?? "—",
			})),
			emptyText: "No memberships yet",
		}),
		...membershipEmailBlocks,
		blocks.header("Analytics"),
		blocks.table({
			blockId: "analytics-table",
			pageActionId: "noop_page",
			columns: [
			{ key: "type", label: "Type" },
			{ key: "contentId", label: "Content" },
			{ key: "method", label: "Method" },
			{ key: "amountUsd", label: "Amount" },
			{ key: "createdAt", label: "Created" },
			],
			rows: analytics.map((event) => ({
				type: event.type,
				contentId: event.contentId ?? "—",
				method: event.method ?? "—",
				amountUsd:
					event.amountUsd === null
						? "—"
						: formatMoney(event.amountUsd, event.method === "x402" ? "usd" : config.currency),
				createdAt: event.createdAt,
			})),
			emptyText: "No analytics yet",
		}),
	);

	return { blocks: outputBlocks, toast };
}

export function buildStatusWidget(input: {
	config: EmCashConfig;
	ruleCount: number;
	entitlementCount: number;
}): BlockResponse {
	return {
		blocks: [
			blocks.header("EmDash Memberships"),
			blocks.stats([
				{ label: "Rules", value: input.ruleCount },
				{ label: "Entitlements", value: input.entitlementCount },
				{
					label: "Card",
					value: !input.config.stripeSecretKey
						? "Off"
						: hasUsableStripeSecretKey(input.config)
							? input.config.checkoutEnabled === false ? "Checkout closed" : "On"
							: "Needs key",
				},
				{
					label: "Crypto",
					value: !siteOffersX402(input.config)
						? "Off (US dollars only)"
						: hasValidCreatorWallet(input.config)
						? "On"
						: classifyCreatorWalletStatus(input.config.creatorWallet) === "invalid"
							? "Needs valid wallet"
							: "Needs wallet",
				},
			]),
		],
	};
}
