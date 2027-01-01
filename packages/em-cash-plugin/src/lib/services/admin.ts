import { z } from "zod";

import { recurringRevenueBlocks } from "../ui/recurring-revenue.js";
import { priceFitsRule } from "../payments/stripe-prices.js";

import { hasPricingScope, isTermScope, type PricingScopeRule } from "../protection-terms.js";

import { ruleModels, type BlockResponse, type EmCashConfig } from "../types.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { RuleModel, RuleRecord, SubscriptionInterval } from "../types.js";
import { buildBusinessDashboardData, businessWindowStart } from "./business-dashboard.js";
import { buildAdminPage, buildStatusWidget } from "../ui/admin.js";
import { membershipPopulation, summarizeMemberships, withArticleAcquisition, withMembershipTiles } from "./memberships-summary.js";
import { grantMembership, revokeGrant, toGrantRow } from "./grants.js";
import { buildMembersPage, EMAIL_SIGNIN_UNAVAILABLE_WARNING } from "../ui/members.js";
import { buildMembershipEmailBlocks, membershipEmailWarnings } from "../ui/membership-emails.js";
import { buildImportResponse } from "./import-page.js";
import { ensureConfiguredRules, seedPlanWarnings } from "./plan-seeding.js";
import { findScopeConflict, isSubscriptionRule } from "../subscription-plans.js";
import { isProtectionPlan } from "./protection-plan.js";
import {
	cleanPlanText,
	PLAN_DESCRIPTION_MAX_LENGTH,
	PLAN_NAME_MAX_LENGTH,
} from "../plan-config.js";
import {
	describeWholeMinorUnits,
	formatMoney,
	getCurrencyConfigurationError,
	isWholeMinorUnitPrice,
	minimumCardCharge,
} from "../money.js";
import { classifyCreatorWalletStatus } from "../wallet.js";
import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import {
	isX402TestNetwork,
	siteOffersX402,
	usesPublicTestFacilitator,
	X402_REQUIRES_USD_REASON,
	X402_TEST_FACILITATOR_ON_MAINNET_REASON,
} from "../payments/x402.js";
import {
	buildBusinessDashboardPage,
	buildBusinessDashboardWidget,
} from "../ui/business-dashboard.js";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

function referencedPlanMessage(protection: RuleRecord): string {
	if (protection.scopeType === "path") return "This plan protects a path. Remove or change the path rule in Access conditions first.";
	if (isTermScope(protection.scopeType)) return `This plan protects a ${protection.scopeType}. In Tags and categories, change or remove that protection before changing or deleting the plan.`;
	return `This plan is used by editor protection for ${protection.scopeKey}. In the content editor, change or remove that protection before changing this plan’s access model or scope, or deleting it.`;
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
	/** Metered-free rules: count a signed-in reader's free reads by their proved email instead of their cookie. */
	meterByVerifiedReader?: boolean;
	/** Membership rules: how often `priceUsd` is charged. */
	interval?: SubscriptionInterval;
	/** Membership rules: optional yearly price beside a monthly one. */
	yearlyPriceUsd?: number;
	teamSeatsMax?: number;
	teamDomain?: string;
	/** Membership rules: optional free trial before the first charge. */
	trialDays?: number;
	/** Membership rules: the plan's name readers see. Plain text, cleaned and capped. */
	name?: string;
	/** Membership rules: a line or two under the name. Plain text, cleaned and capped. */
	description?: string;
}

const MAX_TRIAL_DAYS = 365;

function isRuleModelValue(value: unknown): value is RuleModel {
	return (
		value === "per-article" ||
		value === "per-article-expiring" ||
		value === "day-pass" ||
		value === "metered-free" ||
		value === "subscription"
	);
}

interface AdminRuleFilters {
	scopeType: "all" | RuleRecord["scopeType"];
	model: "all" | RuleModel;
}

type AdminOpsVisibility = "hidden" | "visible";

const ruleTemplateIds = [
	"content-unlock",
	"content-expiring",
	"site-day-pass",
	"collection-day-pass",
	"collection-metered",
	"site-membership",
	"collection-membership",
] as const;

type RuleTemplateId = (typeof ruleTemplateIds)[number];

interface ScopeShortcutPayload {
	scopeType?: RuleFormValues["scopeType"];
	scopeKey?: string;
	model?: RuleFormValues["model"];
	priceUsd?: number;
	previewWords?: number;
	ttlHours?: number;
	freeCount?: number;
	windowDays?: number;
	interval?: RuleFormValues["interval"];
	yearlyPriceUsd?: number;
	teamSeatsMax?: number;
	teamDomain?: string;
	trialDays?: number;
	name?: string;
	description?: string;
	editingRuleId?: string;
}

const emptyStringToUndefined = (value: unknown) => {
	if (typeof value === "string" && value.trim() === "") return undefined;
	return value;
};

const optionalPositiveInt = z.preprocess(
	(value) => {
		const next = emptyStringToUndefined(value);
		return next === undefined ? undefined : Number(next);
	},
	z.number().int().positive().optional(),
);

// Text inputs submit the decimal as typed. Older Block Kit clients submit numbers.
function parsePriceInput(value: unknown): unknown {
	if (value == null) return undefined;
	if (typeof value !== "string") return value;
	const text = value.trim();
	if (!text) return undefined;
	// Only trailing zeroes may follow the second decimal place. Check the text
	// before converting it so a sub-cent fraction cannot disappear in rounding.
	return /^(?:\d+(?:\.\d{0,2}0*)?|\.\d{1,2}0*)$/.test(text) ? Number(text) : text;
}

function priceInputText(value: unknown): string {
	return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

type StripeWebhookSecretMode = "missing" | "valid" | "invalid";

function isValidX402Network(network: string): boolean {
	return /^eip155:[1-9]\d*$/.test(network);
}

function normalizeScopeKeyForScopeType(
	scopeType: RuleFormValues["scopeType"],
	scopeKey: string,
): string {
	return scopeType === "site" ? "default" : scopeKey;
}

function classifyStripeWebhookSecretMode(
	stripeWebhookSecret: string | null,
): StripeWebhookSecretMode {
	if (!stripeWebhookSecret) return "missing";
	return stripeWebhookSecret.startsWith("whsec_") ? "valid" : "invalid";
}

/**
 * Built per request because validation messages name the site's currency.
 * The rules themselves do not depend on it: every supported currency has
 * two decimal places.
 */
function buildRuleFormSchema(currency: string) {
	const units = describeWholeMinorUnits(currency);
	return z.object({
		scopeType: z.enum(["site", "collection", "content"]),
		scopeKey: z.string().trim().min(1, "Scope key is required"),
		model: z.enum([
			"per-article",
			"per-article-expiring",
			"day-pass",
			"metered-free",
			"subscription",
		]),
		priceUsd: z.preprocess(
			parsePriceInput,
			z.number({ error: `Price must be in ${units}, for example 0.05.` })
				.positive("Price must be positive"),
		),
		previewWords: z.coerce.number().int().positive("Preview words must be positive"),
		ttlHours: optionalPositiveInt,
		freeCount: optionalPositiveInt,
		windowDays: optionalPositiveInt,
		meterByVerifiedReader: z.boolean().optional(),
		interval: z.preprocess(emptyStringToUndefined, z.enum(["month", "year"]).optional()),
		yearlyPriceUsd: z.preprocess(
			parsePriceInput,
			z.number({ error: `Yearly price must be in ${units}, for example 99.00.` })
				.positive("Yearly price must be positive")
				.optional(),
		),
		trialDays: optionalPositiveInt,
		teamSeatsMax: z.preprocess(emptyStringToUndefined, z.coerce.number().int().min(2).max(500).optional()),
		teamDomain: z.preprocess(emptyStringToUndefined, z.string().regex(/^(?:[a-z0-9-]+\.)+[a-z]{2,63}$/).optional()),
		// Already cleaned and capped by toRuleFormValues.
		name: z.string().optional(),
		description: z.string().optional(),
	}).superRefine((values, context) => {
		if (values.model === "subscription") {
			if (values.interval === undefined) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["interval"],
					message: "Billing interval is required for membership rules.",
				});
			}
			if (values.yearlyPriceUsd !== undefined) {
				if (values.interval === "year") {
					context.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["yearlyPriceUsd"],
						message:
							"A yearly membership already charges its price once a year. Clear the extra yearly price.",
					});
				} else if (!isWholeMinorUnitPrice(values.yearlyPriceUsd)) {
					context.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["yearlyPriceUsd"],
						message: `Yearly price must be in ${describeWholeMinorUnits(currency)}, for example 99.00.`,
					});
				}
			}
			if (values.trialDays !== undefined && values.trialDays > MAX_TRIAL_DAYS) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["trialDays"],
					message: `Free trials can run for at most ${MAX_TRIAL_DAYS} days.`,
				});
			}
			// Stripe will not charge a card less than a set amount, which
			// differs by currency: 30p in pounds, 50 cents in dollars.
			const smallest = minimumCardCharge(currency);
			const priceBelowMinimum = values.priceUsd < smallest;
			if (priceBelowMinimum || (values.yearlyPriceUsd !== undefined && values.yearlyPriceUsd < smallest)) {
				context.addIssue({
					code: z.ZodIssueCode.custom,
					path: [priceBelowMinimum ? "priceUsd" : "yearlyPriceUsd"],
					message: `Membership prices must be at least ${formatMoney(smallest, currency)}, the smallest amount Stripe will charge a card.`,
				});
			}
		}

		if (values.scopeType === "site" && values.scopeKey !== "default") {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["scopeKey"],
				message: 'Site rules must use the scope key "default".',
			});
		}

		if (values.scopeType === "collection" && values.scopeKey.includes("/")) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["scopeKey"],
				message: "Collection rules should use the collection name only, for example posts.",
			});
		}

		if (
			values.scopeType === "content" &&
			!/^[^/\s]+\/[^/\s]+$/.test(values.scopeKey)
		) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["scopeKey"],
				message: "Content rules must use collection/slug, for example posts/demo-post.",
			});
		}

		if (values.model === "day-pass" && values.scopeType === "content") {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["model"],
				message: "Day passes must be site-wide or collection-wide so the entitlement scope stays consistent.",
			});
		}

		if (!isWholeMinorUnitPrice(values.priceUsd)) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["priceUsd"],
				message: `Price must be in ${describeWholeMinorUnits(currency)}, for example 0.05.`,
			});
		}

		if (values.model === "per-article-expiring" && values.ttlHours === undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["ttlHours"],
				message: "TTL hours is required for expiring article rules.",
			});
		}

		if (values.model === "metered-free" && values.freeCount === undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["freeCount"],
				message: "Free count is required for metered rules.",
			});
		}

		if (values.model === "metered-free" && values.windowDays === undefined) {
			context.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["windowDays"],
				message: "Window days is required for metered rules.",
			});
		}
	});
}

type RuleFormData = z.infer<ReturnType<typeof buildRuleFormSchema>>;

/** Shown while buyers must agree to the owner's terms: Stripe fails checkout without a terms URL. */
export const TERMS_REQUIRED_NOTICE =
	"Buyers must agree to your terms at checkout. Set your terms of service URL in Stripe's public details, or checkout will fail.";

function warnings(config: EmCashConfig, emailAvailable?: boolean): string[] {
	const items: string[] = [];
	// Unknown (undefined) says nothing; only a site known to lack a provider is warned.
	if (emailAvailable === false) {
		items.push(EMAIL_SIGNIN_UNAVAILABLE_WARNING);
	}
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	const publicSiteUrl = safeParseUrl(config.publicSiteUrl);
	const facilitatorUrl = safeParseUrl(config.x402FacilitatorUrl);
	const stripeWebhookSecretMode = classifyStripeWebhookSecretMode(
		config.stripeWebhookSecret,
	);
	const stripeSecretKeyMode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	const publicSiteUrlUsesLocalhost =
		publicSiteUrl?.hostname === "localhost" || publicSiteUrl?.hostname === "127.0.0.1";
	const facilitatorUrlUsesLocalhost =
		facilitatorUrl?.hostname === "localhost" || facilitatorUrl?.hostname === "127.0.0.1";
	const currencyError = getCurrencyConfigurationError(config);
	if (currencyError) {
		items.push(currencyError);
	}
	if (config.requireTerms) {
		items.push(TERMS_REQUIRED_NOTICE);
	}
	// A non-dollar site cannot offer x402, so suggesting a wallet would mislead.
	// A wallet left configured there gets the reason x402 stays off instead.
	const x402Offered = siteOffersX402(config);
	if (!x402Offered && creatorWalletStatus !== "missing") {
		items.push(X402_REQUIRES_USD_REASON);
	}
	if (x402Offered && creatorWalletStatus === "missing") {
		items.push("Set EM_CASH_CREATOR_WALLET to enable the x402 crypto paywall flow.");
	}
	if (x402Offered && creatorWalletStatus === "invalid") {
		items.push(
			"EM_CASH_CREATOR_WALLET must be a valid 0x-prefixed EVM address before EmDash Memberships can expose the x402 crypto paywall flow.",
		);
	}
	if (config.x402PayerPrivateKeyAvailable) {
		items.push(
			"EM_CASH_X402_PAYER_PRIVATE_KEY is loaded in the current runtime. Keep that payer key local-only for pnpm smoke:x402 and remove it from deployed environments.",
		);
	}
	if (!config.stripeSecretKey) {
		items.push("Stripe is disabled until STRIPE_SECRET_KEY is configured.");
	}
	if (config.checkoutEnabled === false) {
		items.push("New Checkout sessions are closed by EM_CASH_CHECKOUT_ENABLED=false. This switch does not disable existing-session finalization, webhooks, imports or billing portals.");
	}
	if (stripeSecretKeyMode === "test") {
		items.push(
			"STRIPE_SECRET_KEY is using Stripe test mode. Keep it for local verification, but switch to a live key (sk_live_ or rk_live_) before claiming production card readiness.",
		);
	}
	if (stripeSecretKeyMode === "unknown") {
		items.push(
			"STRIPE_SECRET_KEY does not use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix. Stripe Checkout and webhook verification stay disabled until it is replaced with a valid key.",
		);
	}
	if (config.stripeSecretKey && !config.publicSiteUrl) {
		items.push(
			"PUBLIC_SITE_URL is missing. Stripe Checkout stays blocked for non-local requests until you set a canonical https site URL for success and cancel redirects.",
		);
	}
	if (config.stripeSecretKey && publicSiteUrlUsesLocalhost) {
		items.push(
			"PUBLIC_SITE_URL still points at localhost. Set it to your live https domain before production Stripe verification so Checkout redirects and cookies return to the deploy readers actually use.",
		);
	}
	if (config.stripeSecretKey && stripeWebhookSecretMode === "missing") {
		items.push(
			"STRIPE_WEBHOOK_SECRET is missing. Checkout return finalization still works, but the verified webhook endpoint stays disabled until the signing secret is configured.",
		);
	}
	if (config.stripeSecretKey && stripeWebhookSecretMode === "invalid") {
		items.push(
			'STRIPE_WEBHOOK_SECRET does not look like a Stripe signing secret. Use the exact `whsec_...` value from the Stripe Dashboard before relying on webhook verification.',
		);
	}
	if (config.publicSiteUrl && !publicSiteUrl) {
		items.push(
			"PUBLIC_SITE_URL is invalid. Use a full http(s) URL so Stripe redirects and EmDash Memberships cookies resolve against the intended origin.",
		);
	}
	if (hasEmbeddedCredentials(publicSiteUrl)) {
		items.push(
			"PUBLIC_SITE_URL should not include embedded credentials. Remove any username or password before using it for Stripe redirects.",
		);
	}
	if (
		publicSiteUrl &&
		publicSiteUrl.protocol !== "https:" &&
		publicSiteUrl.hostname !== "localhost" &&
		publicSiteUrl.hostname !== "127.0.0.1"
	) {
		items.push(
			"PUBLIC_SITE_URL should use https in production so Stripe redirects and EmDash Memberships cookies stay on a secure origin.",
		);
	}
	if (config.publicSiteUrl && hasQueryOrHash(publicSiteUrl)) {
		items.push(
			"PUBLIC_SITE_URL should not include a query string or fragment. Stripe Checkout strips them from return URLs, so keep the canonical origin stable in config.",
		);
	}
	if (!facilitatorUrl) {
		items.push(
			"X402_FACILITATOR_URL is invalid. Use a full http(s) URL so x402 payment verification points at a real facilitator.",
		);
	}
	if (hasEmbeddedCredentials(facilitatorUrl)) {
		items.push(
			"X402_FACILITATOR_URL should not include embedded credentials. Remove any username or password before using it for x402 verification.",
		);
	}
	if (hasQueryOrHash(facilitatorUrl)) {
		items.push(
			"X402_FACILITATOR_URL should not include a query string or fragment. Keep the facilitator endpoint canonical so x402 verification replays against the expected URL.",
		);
	}
	if (x402Offered && config.creatorWallet && facilitatorUrlUsesLocalhost) {
		items.push(
			"X402_FACILITATOR_URL still points at localhost. Set it to the live https facilitator before production x402 verification so paid replays hit the real settlement service.",
		);
	}
	if (
		facilitatorUrl &&
		facilitatorUrl.protocol !== "https:" &&
		facilitatorUrl.hostname !== "localhost" &&
		facilitatorUrl.hostname !== "127.0.0.1"
	) {
		items.push(
			"X402_FACILITATOR_URL should use https in production so payment verification is not exposed over plain http.",
		);
	}
	if (x402Offered && config.creatorWallet && !isValidX402Network(config.x402Network)) {
		items.push(
			`EM_CASH_X402_NETWORK is invalid (${config.x402Network}). Use eip155:<chainId> before running x402 verification.`,
		);
	}
	if (
		x402Offered &&
		config.creatorWallet &&
		isValidX402Network(config.x402Network) &&
		usesPublicTestFacilitator(config.x402FacilitatorUrl) &&
		!isX402TestNetwork(config.x402Network)
	) {
		items.push(X402_TEST_FACILITATOR_ON_MAINNET_REASON);
	}
	if (x402Offered && config.creatorWallet && config.x402Network === "eip155:84532") {
		items.push(
			"EmDash Memberships is still targeting Base Sepolia (eip155:84532). Keep it for smoke coverage, but move x402 settlement to a production network before launch.",
		);
	}
	return items;
}

function startOfUtcDay(date: Date): Date {
	return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

function businessDashboardSinceIso(windowDays: 7 | 30 | 90, now: Date): string {
	const lookbackDays = Math.max(90, windowDays * 2);
	return new Date(startOfUtcDay(now).getTime() - lookbackDays * DAY_IN_MS).toISOString();
}

function safeParseUrl(value: string | null): URL | null {
	if (!value) return null;
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

function hasQueryOrHash(url: URL | null): boolean {
	return Boolean(url && (url.search.length > 0 || url.hash.length > 0));
}

function hasEmbeddedCredentials(url: URL | null): boolean {
	return Boolean(url && (url.username || url.password));
}

function coercePositiveNumber(
	value: unknown,
	fallback: number | undefined,
): number | undefined {
	const next = emptyStringToUndefined(value);
	if (next === undefined) return fallback;
	const numeric = Number(next);
	return Number.isFinite(numeric) ? numeric : fallback;
}

function coerceConditionalNumberInput(
	values: Record<string, unknown> | undefined,
	key: "ttlHours" | "freeCount" | "windowDays",
	fallback: number | undefined,
	options?: { requireValue?: boolean },
): number | undefined {
	if (!values) {
		return fallback;
	}
	if (!Object.prototype.hasOwnProperty.call(values, key)) {
		return options?.requireValue ? undefined : fallback;
	}
	const next = emptyStringToUndefined(values[key]);
	if (next === undefined) return undefined;
	const numeric = Number(next);
	return Number.isFinite(numeric) ? numeric : undefined;
}

function toRuleFormValues(input: {
	values?: Record<string, unknown>;
	editingRule: RuleRecord | null;
	config: EmCashConfig;
}): RuleFormValues {
	const { values, config } = input;
	const editingRule = input.editingRule && hasPricingScope(input.editingRule) ? input.editingRule : null;
	const scopeType =
		values?.scopeType === "site" ||
		values?.scopeType === "collection" ||
		values?.scopeType === "content"
			? values.scopeType
			: (editingRule?.scopeType ?? "content");
	const model = isRuleModelValue(values?.model)
		? values.model
		: (editingRule?.model ?? config.defaultModel);
	const submittedInterval = values?.interval;
	const interval: RuleFormValues["interval"] =
		model !== "subscription"
			? undefined
			: submittedInterval === "month" || submittedInterval === "year"
				? submittedInterval
				: (editingRule?.interval ?? "month");

	return {
		scopeType,
		scopeKey:
			normalizeScopeKeyForScopeType(
				scopeType,
				typeof values?.scopeKey === "string"
					? values.scopeKey
					: (editingRule?.scopeKey ?? ""),
			),
		model,
		priceUsd:
			coercePositiveNumber(
				values?.priceUsd,
				editingRule?.priceUsd ?? config.defaultPriceUsd,
			) ?? config.defaultPriceUsd,
		previewWords:
			coercePositiveNumber(
				values?.previewWords,
				editingRule?.previewWords ?? config.defaultPreviewWords,
			) ?? config.defaultPreviewWords,
		ttlHours: coerceConditionalNumberInput(
			values,
			"ttlHours",
			editingRule?.ttlHours ?? undefined,
			{ requireValue: model === "per-article-expiring" },
		),
		freeCount: coerceConditionalNumberInput(
			values,
			"freeCount",
			editingRule?.freeCount ?? undefined,
			{ requireValue: model === "metered-free" },
		),
		windowDays: coerceConditionalNumberInput(
			values,
			"windowDays",
			editingRule?.windowDays ?? undefined,
			{ requireValue: model === "metered-free" },
		),
		meterByVerifiedReader:
			values && Object.prototype.hasOwnProperty.call(values, "meterByVerifiedReader")
				? values.meterByVerifiedReader === "true" || values.meterByVerifiedReader === true
				: (editingRule?.meterByVerifiedReader ?? false),
		...(model === "subscription"
			? {
					interval,
					yearlyPriceUsd: coerceOptionalMembershipNumber(
						values,
						"yearlyPriceUsd",
						editingRule?.yearlyPriceUsd ?? undefined,
					),
					teamSeatsMax: coerceOptionalMembershipNumber(values, "teamSeatsMax", editingRule?.teamSeatsMax),
					teamDomain: typeof values?.teamDomain === "string" ? values.teamDomain.trim().toLowerCase() : editingRule?.teamDomain,
					trialDays: coerceOptionalMembershipNumber(
						values,
						"trialDays",
						editingRule?.trialDays ?? undefined,
					),
					name: coerceOptionalPlanText(values, "name", editingRule?.name, PLAN_NAME_MAX_LENGTH),
					description: coerceOptionalPlanText(
						values,
						"description",
						editingRule?.description,
						PLAN_DESCRIPTION_MAX_LENGTH,
					),
				}
			: {}),
	};
}

/**
 * A plan's name or description from the form, as it will be stored: control
 * characters removed, trimmed, cut to `maxLength`. A submitted form that
 * leaves it blank clears it; a draft with no such field keeps the saved one.
 */
function coerceOptionalPlanText(
	values: Record<string, unknown> | undefined,
	key: "name" | "description",
	fallback: string | undefined,
	maxLength: number,
): string | undefined {
	if (!values || !Object.prototype.hasOwnProperty.call(values, key)) {
		return cleanPlanText(fallback, maxLength);
	}
	return cleanPlanText(values[key], maxLength);
}

/**
 * Optional membership fields. A submitted form that leaves the field blank
 * clears it; a draft with no such field keeps the saved value.
 */
function coerceOptionalMembershipNumber(
	values: Record<string, unknown> | undefined,
	key: "yearlyPriceUsd" | "trialDays" | "teamSeatsMax",
	fallback: number | undefined,
): number | undefined {
	if (!values || !Object.prototype.hasOwnProperty.call(values, key)) return fallback;
	const next = emptyStringToUndefined(values[key]);
	if (next === undefined || next === null) return undefined;
	const numeric = Number(next);
	return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

/** Starting prices for the membership presets. Owners change them before saving. */
const DEFAULT_MEMBERSHIP_MONTHLY_USD = 9;
const DEFAULT_MEMBERSHIP_YEARLY_USD = 99;

function isRuleTemplateId(value: unknown): value is RuleTemplateId {
	return typeof value === "string" && ruleTemplateIds.includes(value as RuleTemplateId);
}

function buildRuleTemplateFormValues(
	templateId: RuleTemplateId,
	config: EmCashConfig,
): RuleFormValues {
	const demoContentId = config.demoProtectedContentIds[0] ?? "posts/building-for-the-long-term";
	const [demoCollection = "posts"] = demoContentId.split("/");
	const baseValues = {
		priceUsd: config.defaultPriceUsd,
		previewWords: config.defaultPreviewWords,
	} satisfies Pick<RuleFormValues, "priceUsd" | "previewWords">;

	switch (templateId) {
		case "content-unlock":
			return {
				scopeType: "content",
				scopeKey: demoContentId,
				model: "per-article",
				...baseValues,
			};
		case "content-expiring":
			return {
				scopeType: "content",
				scopeKey: demoContentId,
				model: "per-article-expiring",
				ttlHours: config.defaultTtlHours,
				...baseValues,
			};
		case "site-day-pass":
			return {
				scopeType: "site",
				scopeKey: "default",
				model: "day-pass",
				...baseValues,
			};
		case "collection-day-pass":
			return {
				scopeType: "collection",
				scopeKey: demoCollection,
				model: "day-pass",
				...baseValues,
			};
		case "collection-metered":
			return {
				scopeType: "collection",
				scopeKey: demoCollection,
				model: "metered-free",
				freeCount: config.defaultFreeCount,
				windowDays: config.defaultWindowDays,
				...baseValues,
			};
		case "site-membership":
			return {
				scopeType: "site",
				scopeKey: "default",
				model: "subscription",
				interval: "month",
				previewWords: config.defaultPreviewWords,
				priceUsd: DEFAULT_MEMBERSHIP_MONTHLY_USD,
				yearlyPriceUsd: DEFAULT_MEMBERSHIP_YEARLY_USD,
			};
		case "collection-membership":
			return {
				scopeType: "collection",
				scopeKey: demoCollection,
				model: "subscription",
				interval: "month",
				previewWords: config.defaultPreviewWords,
				priceUsd: DEFAULT_MEMBERSHIP_MONTHLY_USD,
				yearlyPriceUsd: DEFAULT_MEMBERSHIP_YEARLY_USD,
			};
	}
}

function buildSavedRulePlanFormValues(rule: PricingScopeRule): RuleFormValues {
	return {
		scopeType: rule.scopeType,
		scopeKey: rule.scopeKey,
		model: rule.model,
		priceUsd: rule.priceUsd,
		previewWords: rule.previewWords,
		ttlHours: rule.ttlHours ?? undefined,
		freeCount: rule.freeCount ?? undefined,
		windowDays: rule.windowDays ?? undefined,
		...(rule.model === "subscription"
			? {
					interval: rule.interval ?? "month",
					yearlyPriceUsd: rule.yearlyPriceUsd ?? undefined,
					teamSeatsMax: rule.teamSeatsMax,
					teamDomain: rule.teamDomain,
					trialDays: rule.trialDays ?? undefined,
				}
			: {}),
	};
}

function describeRuleTemplate(templateId: RuleTemplateId): string {
	switch (templateId) {
		case "content-unlock":
			return "Loaded the article unlock preset.";
		case "content-expiring":
			return "Loaded the timed article unlock preset.";
		case "site-day-pass":
			return "Loaded the site pass preset.";
		case "collection-day-pass":
			return "Loaded the collection pass preset.";
		case "collection-metered":
			return "Loaded the metered collection preset.";
		case "site-membership":
			return "Loaded the site membership preset.";
		case "collection-membership":
			return "Loaded the collection membership preset.";
	}
}

function parseScopeShortcutPayload(value: unknown): ScopeShortcutPayload | null {
	if (typeof value !== "string") return null;

	try {
		const parsed = JSON.parse(value) as ScopeShortcutPayload;
		return parsed && typeof parsed === "object" ? parsed : null;
	} catch {
		return null;
	}
}

function parseBusinessFilters(input: {
	page: string;
	interaction?: {
		type: "page_load" | "block_action" | "form_submit";
		action_id?: string;
		value?: unknown;
		values?: Record<string, unknown>;
	};
}) {
	const pageUrl = new URL(`https://em.cash${input.page}`);
	const queryWindow = pageUrl.searchParams.get("window");
	const queryMethod = pageUrl.searchParams.get("method");
	const queryAccessModel = pageUrl.searchParams.get("access_model");
	const queryCollection = pageUrl.searchParams.get("collection");
	const submittedWindow =
		input.interaction?.type === "form_submit" && input.interaction.action_id === "business_filters"
			? input.interaction.values?.windowDays
			: undefined;
	const submittedMethod =
		input.interaction?.type === "form_submit" && input.interaction.action_id === "business_filters"
			? input.interaction.values?.paymentMethod
			: undefined;
	const submittedAccessModel =
		input.interaction?.type === "form_submit" && input.interaction.action_id === "business_filters"
			? input.interaction.values?.accessModel
			: undefined;
	const submittedCollection =
		input.interaction?.type === "form_submit" && input.interaction.action_id === "business_filters"
			? input.interaction.values?.collection
			: undefined;
	const blockPreset =
		input.interaction?.type === "block_action" &&
		input.interaction.action_id === "business_filter_preset" &&
		typeof input.interaction.value === "string"
			? (() => {
					try {
						const parsed = JSON.parse(input.interaction.value) as {
							windowDays?: unknown;
							paymentMethod?: unknown;
							accessModel?: unknown;
							collection?: unknown;
						};
						return parsed;
					} catch {
						return null;
					}
				})()
			: null;

	const windowValue = String(submittedWindow ?? blockPreset?.windowDays ?? queryWindow ?? "30");
	const methodValue = String(submittedMethod ?? blockPreset?.paymentMethod ?? queryMethod ?? "all");
	const accessModelValue = String(
		submittedAccessModel ?? blockPreset?.accessModel ?? queryAccessModel ?? "all",
	);
	const collectionValue = String(
		submittedCollection ?? blockPreset?.collection ?? queryCollection ?? "all",
	);

	return {
		windowDays:
			windowValue === "7" || windowValue === "90"
				? (Number(windowValue) as 7 | 90)
				: 30,
		paymentMethod:
			methodValue === "stripe" || methodValue === "x402" ? methodValue : "all",
		accessModel: accessModelValue === "reader-access" || isRuleModelValue(accessModelValue) ? accessModelValue : "all",
		collection: collectionValue && collectionValue !== "all" ? collectionValue : "all",
	} satisfies {
		windowDays: 7 | 30 | 90;
		paymentMethod: "all" | "stripe" | "x402";
		accessModel: "all" | RuleModel;
		collection: "all" | string;
	};
}

function parseAdminRuleFilters(input: {
	page: string;
	interaction?: {
		type: "page_load" | "block_action" | "form_submit";
		action_id?: string;
		value?: unknown;
		values?: Record<string, unknown>;
	};
}): AdminRuleFilters {
	const pageUrl = new URL(`https://em.cash${input.page}`);
	const queryScopeType = pageUrl.searchParams.get("rule_scope");
	const queryModel = pageUrl.searchParams.get("rule_model");
	const blockPreset =
		input.interaction?.type === "block_action" &&
		input.interaction.action_id === "rule_filter_preset" &&
		typeof input.interaction.value === "string"
			? (() => {
					try {
						const parsed = JSON.parse(input.interaction.value) as {
							scopeType?: unknown;
							model?: unknown;
						};
						return parsed;
					} catch {
						return null;
					}
				})()
			: null;
	const submittedScopeType =
		input.interaction?.type === "form_submit" && input.interaction.action_id === "rule_filters"
			? input.interaction.values?.scopeType
			: undefined;
	const submittedModel =
		input.interaction?.type === "form_submit" && input.interaction.action_id === "rule_filters"
			? input.interaction.values?.model
			: undefined;

	const scopeTypeValue = String(submittedScopeType ?? blockPreset?.scopeType ?? queryScopeType ?? "all");
	const modelValue = String(submittedModel ?? blockPreset?.model ?? queryModel ?? "all");
	const scopeType =
		scopeTypeValue === "site" ||
		scopeTypeValue === "collection" ||
		scopeTypeValue === "content" || scopeTypeValue === "path" || isTermScope(scopeTypeValue)
			? scopeTypeValue
			: "all";
	const model = isRuleModelValue(modelValue) ? modelValue : "all";

	return { scopeType, model };
}

function parseAdminOpsVisibility(input: {
	page: string;
	interaction?: {
		type: "page_load" | "block_action" | "form_submit";
		action_id?: string;
	};
}): AdminOpsVisibility {
	if (input.interaction?.type === "block_action") {
		if (input.interaction.action_id === "show_ops") return "visible";
		if (input.interaction.action_id === "hide_ops") return "hidden";
		return "visible";
	}

	if (input.interaction?.type === "form_submit") {
		return "visible";
	}

	const pageUrl = new URL(`https://em.cash${input.page}`);
	switch (pageUrl.searchParams.get("ops")) {
		case "1":
		case "open":
			return "visible";
		case "0":
		case "hide":
			return "hidden";
		default:
			return "hidden";
	}
}

function parseRuleDraftValuesFromPage(input: {
	page: string;
	config: EmCashConfig;
}): RuleFormValues | undefined {
	const pageUrl = new URL(`https://em.cash${input.page}`);
	const draftEntries = Array.from(pageUrl.searchParams.entries()).filter(([key]) =>
		key.startsWith("draft_"),
	);
	if (draftEntries.length === 0) {
		return undefined;
	}

	const values = Object.fromEntries(
		draftEntries.map(([key, value]) => [key.slice("draft_".length), value]),
	);
	return toRuleFormValues({
		values,
		editingRule: null,
		config: input.config,
	});
}

async function parseEditingRuleFromPage(input: {
	page: string;
	repositories: EmCashRepositories;
}): Promise<RuleRecord | null> {
	const pageUrl = new URL(`https://em.cash${input.page}`);
	const ruleId = pageUrl.searchParams.get("edit_rule");
	if (!ruleId) {
		return null;
	}

	const rule = await input.repositories.rules.get(ruleId);
	return rule?.requiredPlanId || rule?.model === "reader-access" ? null : rule;
}

/**
 * Why a rule cannot be saved on its scope. A membership may join other
 * memberships on a site or collection scope; nothing else shares a scope.
 */
function describeScopeConflict(
	values: Pick<RuleFormData, "scopeType" | "scopeKey" | "model">,
	conflicting: RuleRecord,
): string {
	const scope = `${values.scopeType}:${values.scopeKey}`;
	if (values.scopeType === "content") {
		return `A rule already exists for ${scope}. Edit the existing rule instead.`;
	}
	if (values.model === "subscription") {
		return `${scope} already has a ${conflicting.model} rule. Several membership plans can share a scope, but a membership cannot share one with a rule that is not a membership. Edit or delete that rule first.`;
	}
	if (conflicting.model === "subscription") {
		return `${scope} already has membership plans. Only another membership plan can be added to it. Edit or delete those plans first.`;
	}
	return `A rule already exists for ${scope}. Only membership plans can share a scope. Edit the existing rule instead.`;
}

function buildRuleRecord(input: {
	existing: RuleRecord | null;
	values: RuleFormData;
	config: EmCashConfig;
	nowIso: string;
}): Omit<RuleRecord, "id"> {
	const { existing, values, config, nowIso } = input;
	return {
		scopeType: values.scopeType,
		scopeKey: values.scopeKey,
		model: values.model,
		dripDays: values.model === "subscription" ? existing?.dripDays : undefined,
		priceUsd: Number(values.priceUsd.toFixed(2)),
		previewMode: "truncate",
		previewWords: values.previewWords,
		ttlHours:
			values.model === "per-article-expiring"
				? values.ttlHours ?? existing?.ttlHours ?? config.defaultTtlHours
				: null,
		freeCount:
			values.model === "metered-free"
				? values.freeCount ?? existing?.freeCount ?? config.defaultFreeCount
				: null,
		windowDays:
			values.model === "metered-free"
				? values.windowDays ?? existing?.windowDays ?? config.defaultWindowDays
				: null,
		meterByVerifiedReader:
			values.model === "metered-free" && values.meterByVerifiedReader === true ? true : undefined,
		interval: values.model === "subscription" ? (values.interval ?? "month") : null,
		yearlyPriceUsd:
			values.model === "subscription" && values.yearlyPriceUsd !== undefined
				? Number(values.yearlyPriceUsd.toFixed(2))
				: null,
		teamSeatsMax: values.model === "subscription" ? values.teamSeatsMax : undefined,
		teamDomain: values.model === "subscription" && values.teamSeatsMax ? values.teamDomain : undefined,
		trialDays:
			values.model === "subscription" && values.trialDays !== undefined
				? values.trialDays
				: null,
		// Undefined removes the key, so a one-off rule never carries a plan
		// name, and clearing the field clears the stored name.
		name:
			values.model === "subscription"
				? cleanPlanText(values.name, PLAN_NAME_MAX_LENGTH)
				: undefined,
		description:
			values.model === "subscription"
				? cleanPlanText(values.description, PLAN_DESCRIPTION_MAX_LENGTH)
				: undefined,
		createdAt: existing?.createdAt ?? nowIso,
		updatedAt: nowIso,
	};
}

/**
 * The Members page: give and revoke access by hand. Admin only: EmDash
 * authenticates the admin route before any of this runs.
 */
async function buildMembersResponse(input: {
	repositories: EmCashRepositories;
	interaction?: {
		type: "page_load" | "block_action" | "form_submit";
		action_id?: string;
		value?: unknown;
		values?: Record<string, unknown>;
	};
	emailAvailable?: boolean;
	actorId?: string | null;
	now?: Date;
}): Promise<BlockResponse> {
	const now = input.now ?? new Date();
	let toast: BlockResponse["toast"] | undefined;
	const interaction = input.interaction;
	if (interaction?.type === "form_submit" && interaction.action_id === "grant_access") {
		const values = interaction.values ?? {};
		const result = await grantMembership({
			repositories: input.repositories,
			email: values.email,
			ruleId: values.ruleId,
			endsOn: values.endsOn,
			note: values.note,
			grantedBy: input.actorId ?? null,
			now,
		});
		toast = result.ok
			? {
					type: "success",
					message: result.updated
						? "That member already had this plan. Their grant was updated."
						: "Access given.",
				}
			: { type: "error", message: result.error };
	}
	if (interaction?.type === "block_action" && interaction.action_id === "revoke_grant") {
		const result = await revokeGrant({ repositories: input.repositories, id: interaction.value, actor: input.actorId, now });
		toast = result.ok
			? { type: "success", message: "Access revoked." }
			: { type: "error", message: result.error };
	}
	const nowIso = now.toISOString();
	const [rules, grants] = await Promise.all([
		input.repositories.rules.listByModel("subscription"),
		input.repositories.entitlements.listGrants(),
	]);
	return buildMembersPage({
		membershipRules: rules.filter((rule) => !rule.requiredPlanId && isSubscriptionRule(rule)),
		grants: grants.map((grant) => toGrantRow(grant, nowIso)),
		emailAvailable: input.emailAvailable,
		toast,
	});
}

export async function buildAdminResponse(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	page: string;
	interaction?: {
		type: "page_load" | "block_action" | "form_submit";
		action_id?: string;
		block_id?: string;
		value?: unknown;
		values?: Record<string, unknown>;
	};
	/**
	 * Whether EmDash gave EmDash Memberships a way to send email. False adds a warning
	 * that members cannot sign in by email. Undefined means unknown.
	 */
	emailAvailable?: boolean;
	/** The EmDash user making the request, recorded on grants they give. */
	actorId?: string | null;
	canDownloadReport?: boolean;
	canManageStripePrices?: boolean;
	/** The current time. Tests pass a fixed one; the route leaves it to the clock. */
	now?: Date;
}): Promise<BlockResponse> {
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	await ensureConfiguredRules({ repositories: input.repositories, config: input.config, nowIso });

	if (input.page.startsWith("/members")) {
		return buildMembersResponse(input);
	}

	if (input.page.startsWith("/import")) {
		return buildImportResponse(input);
	}

	if (input.page === "widget:em-cash-status") {
		const rules = await input.repositories.rules.list();
		const entitlements = await input.repositories.entitlements.listRecent(10);
		return buildStatusWidget({
			config: input.config,
			ruleCount: rules.length,
			entitlementCount: entitlements.length,
		});
	}

	if (input.page === "widget:em-cash-business") {
		const filters = parseBusinessFilters({
			page: "/business",
			interaction: input.interaction,
		});
		const sinceIso = businessDashboardSinceIso(filters.windowDays, now);
		const [analytics, entitlements, historicalEntitlements, readers, rules, subscriptions] = await Promise.all([
			input.repositories.analytics.listSince(sinceIso),
			input.repositories.entitlements.listSince(sinceIso),
			input.repositories.entitlements.listAll(),
			input.repositories.readers.listAll(),
			input.repositories.rules.list(100),
			input.repositories.subscriptions.listAll(),
		]);
		return withMembershipTiles(
			buildBusinessDashboardWidget({
				data: buildBusinessDashboardData({
					now,
					analytics,
					entitlements,
					historicalEntitlements,
					readers,
					rules,
					windowDays: filters.windowDays,
					paymentMethod: filters.paymentMethod,
					accessModel: filters.accessModel,
					collection: filters.collection,
				}),
				currency: input.config.currency,
			}),
			membershipPopulation(readers, subscriptions, historicalEntitlements, now, filters.windowDays),
			summarizeMemberships(subscriptions, input.config.currency),
			input.config.currency, true,
		);
	}

	if (input.page.startsWith("/business")) {
		const filters = parseBusinessFilters(input);
		const sinceIso = businessDashboardSinceIso(filters.windowDays, now);
		const [analytics, entitlements, historicalEntitlements, readers, rules, subscriptions] = await Promise.all([
			input.repositories.analytics.listSince(sinceIso),
			input.repositories.entitlements.listSince(sinceIso),
			input.repositories.entitlements.listAll(),
			input.repositories.readers.listAll(),
			input.repositories.rules.list(100),
			input.repositories.subscriptions.listAll(),
		]);
		// EmDash's plugin page router passes the pathname to Block Kit on page loads and form submissions.
		const selectedSource = /^\/business\/article\/([^/]+\/[^/]+)\/?$/.exec(
			new URL(input.page, "https://em.cash").pathname,
		)?.[1] ?? null;
		const periodStart = businessWindowStart(filters.windowDays, now).toISOString();
		const response = buildBusinessDashboardPage({
			data: buildBusinessDashboardData({
				now, analytics, entitlements, historicalEntitlements, readers, rules,
				windowDays: filters.windowDays, paymentMethod: filters.paymentMethod,
				accessModel: filters.accessModel, collection: filters.collection,
			}),
			currency: input.config.currency,
		});
		if (!selectedSource && (subscriptions.length || readers.some(reader => reader.id.startsWith("free:")))) {
			response.blocks.splice(1, 0, ...recurringRevenueBlocks(readers, subscriptions, periodStart, nowIso));
		}
		const acquisition = withArticleAcquisition(response, readers, subscriptions, periodStart, selectedSource, nowIso);
		if (selectedSource) return acquisition;
		return withMembershipTiles(acquisition,
			membershipPopulation(readers, subscriptions, historicalEntitlements, now, filters.windowDays),
			summarizeMemberships(subscriptions, input.config.currency), input.config.currency);
	}

	let toast: BlockResponse["toast"] | undefined;
	let editingRule: RuleRecord | null = null;
	let formValues: RuleFormValues | undefined;
	let submittedPriceText: { priceUsd: string; yearlyPriceUsd: string } | undefined;

	if (input.interaction?.type === "block_action") {
		if (input.interaction.action_id === "apply_rule_scope_shortcut") {
			const payload = parseScopeShortcutPayload(input.interaction.value);
			if (!payload?.scopeType || typeof payload.scopeKey !== "string") {
				toast = { type: "error", message: "That scope shortcut could not be loaded." };
			} else {
				editingRule =
					typeof payload.editingRuleId === "string"
						? await input.repositories.rules.get(payload.editingRuleId)
						: null;
				formValues = toRuleFormValues({
					values: payload as Record<string, unknown>,
					editingRule,
					config: input.config,
				});
				toast = {
					type: "info",
					message:
						formValues.scopeType === "site"
							? "Draft now applies site-wide."
							: `Draft now applies to ${formValues.scopeKey}.`,
				};
			}
		}

		if (input.interaction.action_id === "load_rule_template") {
			if (!isRuleTemplateId(input.interaction.value)) {
				toast = { type: "error", message: "That rule template could not be loaded." };
			} else {
				formValues = buildRuleTemplateFormValues(input.interaction.value, input.config);
				editingRule = null;
				toast = {
					type: "info",
					message: describeRuleTemplate(input.interaction.value),
				};
			}
		}

		if (input.interaction.action_id === "edit_rule") {
			const ruleId =
				typeof input.interaction.value === "string" ? input.interaction.value : null;
			editingRule = ruleId ? await input.repositories.rules.get(ruleId) : null;
			if (!editingRule || editingRule.requiredPlanId || editingRule.model === "reader-access") {
				editingRule = null;
				toast = { type: "error", message: "That rule could not be loaded." };
			} else {
				formValues = toRuleFormValues({
					editingRule,
					config: input.config,
				});
			}
		}

		if (input.interaction.action_id === "load_saved_plan") {
			const ruleId =
				typeof input.interaction.value === "string" ? input.interaction.value : null;
			const sourceRule = ruleId ? await input.repositories.rules.get(ruleId) : null;
			if (!sourceRule || sourceRule.requiredPlanId || sourceRule.model === "reader-access" || !hasPricingScope(sourceRule)) {
				toast = { type: "error", message: "That saved plan could not be loaded." };
			} else {
				editingRule = null;
				formValues = buildSavedRulePlanFormValues(sourceRule);
				toast = {
					type: "info",
					message: "Saved plan copied into the draft. Change the target or use Edit if you meant to update the existing rule.",
				};
			}
		}

		if (input.interaction.action_id === "delete_rule") {
			const ruleId =
				typeof input.interaction.value === "string" ? input.interaction.value : null;
			const rules = input.repositories.rules;
			toast = await rules.withMutation(async () => {
				const target = ruleId ? await rules.get(ruleId) : null;
				if (target?.model === "reader-access") return { type: "error", message: "Manage this reader rule on the Access conditions page." };
				if (target && (isTermScope(target.scopeType) || target.scopeType === "path")) {
					return { type: "error", message: target.scopeType === "path" ? "Manage this rule on the Access conditions page." : "Manage this rule on the Tags and categories page." };
				}
				const reference = ruleId ? await rules.findProtectionForPlan(ruleId) : null;
				if (reference) return { type: "error", message: referencedPlanMessage(reference) };
				return ruleId && await rules.delete(ruleId)
					? { type: "success", message: "Rule deleted." }
					: { type: "error", message: "That rule could not be deleted." };
			});
		}

		if (input.interaction.action_id === "new_rule") {
			toast = { type: "info", message: "Rule form cleared." };
		}

		if (input.interaction.action_id === "refresh_admin") {
			toast = { type: "success", message: "Admin data refreshed." };
		}
	}

	if (
		input.interaction?.type === "form_submit" &&
		input.interaction.action_id?.startsWith("save_rule")
	) {
		const editingRuleId = input.interaction.action_id.startsWith("save_rule:")
			? input.interaction.action_id.slice("save_rule:".length)
			: null;
		const existing = editingRuleId
			? await input.repositories.rules.get(editingRuleId)
			: null;
		editingRule = existing;
		formValues = toRuleFormValues({
			values: input.interaction.values,
			editingRule,
			config: input.config,
		});
		const submitted = input.interaction.values ?? {};
		const yearlyPrice = formValues.model === "subscription" && Object.hasOwn(submitted, "yearlyPriceUsd")
			? submitted.yearlyPriceUsd
			: formValues.yearlyPriceUsd;
		// Draft defaults are useful when displaying a plan. Validate the actual
		// price fields on save so an empty or malformed price never saves a default.
		const parsed = buildRuleFormSchema(input.config.currency).safeParse({
			...formValues,
			priceUsd: submitted.priceUsd,
			yearlyPriceUsd: yearlyPrice,
		});
		if (existing?.model === "reader-access") {
			toast = { type: "error", message: "Manage this reader rule on the Access conditions page." };
		} else if (existing?.requiredPlanId) {
			editingRule = null;
			formValues = undefined;
			toast = { type: "error", message: "Manage this protection from the content editor." };
		} else if (!parsed.success) {
			submittedPriceText = {
				priceUsd: priceInputText(submitted.priceUsd),
				yearlyPriceUsd: priceInputText(yearlyPrice),
			};
			toast = {
				type: "error",
				message: parsed.error.issues[0]?.message ?? "Unable to save rule.",
			};
		} else {
			const rules = input.repositories.rules;
			toast = await rules.withMutation(async () => {
				const current = editingRuleId ? await rules.get(editingRuleId) : null;
				if (editingRuleId && !current) {
					return { type: "error", message: "That rule no longer exists. Refresh and try again." };
				}
				const nextRule = buildRuleRecord({
					existing: current, values: parsed.data, config: input.config, nowIso,
				});
				if (Object.values(current?.stripePrices ?? {}).some(price => !priceFitsRule(nextRule, price))) {
					return { type: "error", message: "This offer uses a Stripe price. Import a replacement or switch it to inline pricing before changing the amount or interval." };
				}
				if (current && (nextRule.model !== current.model || nextRule.scopeType !== current.scopeType ||
					nextRule.scopeKey !== current.scopeKey)) {
					const reference = await rules.findProtectionForPlan(current.id);
					if (reference) return { type: "error", message: referencedPlanMessage(reference) };
				}
				// Several membership plans may share a site or collection scope;
				// anything else is one rule per scope (decision 27).
				const conflicting = findScopeConflict(
					{ id: editingRuleId, model: parsed.data.model, scopeType: parsed.data.scopeType },
					await rules.listByScope(parsed.data.scopeType, parsed.data.scopeKey),
				);
				if (conflicting) {
					return { type: "error", message: describeScopeConflict(parsed.data, conflicting) };
				}
				if (current) await rules.update(current.id, nextRule);
				else await rules.create(nextRule);
				return { type: "success", message: current ? "Rule updated." : "Rule created." };
			});
			if (toast.type === "success") {
				editingRule = null;
				formValues = undefined;
			}
		}
	}

	if (!input.interaction || input.interaction.type === "page_load") {
		const pageEditingRule = await parseEditingRuleFromPage({
			page: input.page,
			repositories: input.repositories,
		});
		if (pageEditingRule) {
			editingRule = pageEditingRule;
			formValues = toRuleFormValues({
				editingRule: pageEditingRule,
				config: input.config,
			});
		} else if (!formValues) {
			formValues = parseRuleDraftValuesFromPage({
				page: input.page,
				config: input.config,
			});
		}
	}

	const rules = await input.repositories.rules.list(100, ruleModels);
	const editorPlans = await input.repositories.rules.getMany(rules.flatMap((rule) =>
		rule.requiredPlanId ? [rule.requiredPlanId] : []));
	const entitlements = await input.repositories.entitlements.listRecent(10);
	const subscriptions = await input.repositories.subscriptions.listRecent(25);
	const analytics = await input.repositories.analytics.listRecent(10);
	const ruleFilters = parseAdminRuleFilters(input);
	const opsVisibility = parseAdminOpsVisibility(input);

	return buildAdminPage({
		canManageStripePrices: input.canManageStripePrices,
		config: input.config,
		rules,
		editorPlans: new Map([...editorPlans].filter(([, plan]) => isProtectionPlan(plan))),
		ruleFilters,
		opsVisibility,
		entitlements,
		subscriptions,
		analytics,
		warnings: [
			...warnings(input.config, input.emailAvailable),
			...(await seedPlanWarnings({ repositories: input.repositories, config: input.config })),
			...membershipEmailWarnings({
				settings: input.config.membershipEmails,
				emailAvailable: input.emailAvailable,
			}),
		],
		editingRule,
		formValues,
		submittedPriceText,
		toast,
		membershipEmailBlocks: buildMembershipEmailBlocks({
			settings: input.config.membershipEmails,
			emailAvailable: input.emailAvailable,
			problems: await input.repositories.membershipEmails.listProblems(),
		}),
	});
}
