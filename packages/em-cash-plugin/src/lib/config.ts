import { z } from "zod";

import {
	TERMS_MESSAGE_MAX_LENGTH,
	type EmCashConfig,
	previewModes,
	ruleModels,
} from "./types.js";
import { parseSeedPlans } from "./plan-config.js";
import { parseMembershipEmailSettings } from "./membership-email-config.js";
import { DEFAULT_CURRENCY } from "./money.js";
import { sanitizeReturnPath } from "./return-path.js";
import { normalizeEmail } from "./email.js";
import { DEFAULT_READER_SIGN_IN, readerSignInOptions } from "./reader-signin-policy.js";

function loadLocalEnvFile() {
	try {
		// Workers supply string bindings through process.env with nodejs_compat.
		process.loadEnvFile?.();
	} catch (error) {
		const code =
			typeof error === "object" && error && "code" in error
				? String((error as { code?: string }).code)
				: null;
		if (code !== "ENOENT") {
			throw error;
		}
	}
}

loadLocalEnvFile();

export const emCashConfigSchema = z.object({
	EM_CASH_TURNSTILE_SITE_KEY: z.string().trim().optional(),
	EM_CASH_TURNSTILE_SECRET_KEY: z.string().trim().optional(),
	EM_CASH_CREATOR_WALLET: z.string().trim().min(1).optional(),
	EM_CASH_X402_PAYER_PRIVATE_KEY: z.string().trim().min(1).optional(),
	EM_CASH_X402_NETWORK: z.string().trim().min(1).optional(),
	// Keep URL-like config permissive here so invalid env values surface as admin/runtime
	// hardening warnings instead of crashing process startup.
	X402_FACILITATOR_URL: z.string().trim().min(1).optional(),
	STRIPE_SECRET_KEY: z.string().trim().min(1).optional(),
	STRIPE_WEBHOOK_SECRET: z.string().trim().min(1).optional(),
	EM_CASH_CHECKOUT_ENABLED: z.string().trim().optional(),
	PUBLIC_SITE_URL: z.string().trim().min(1).optional(),
	EM_CASH_STRIPE_PROMOTION_CODES: z.string().trim().optional(),
	EM_CASH_SUBSCRIPTION_GRACE_DAYS: z.string().trim().optional(),
	EM_CASH_CURRENCY: z.string().trim().optional(),
	EM_CASH_SIGNIN_PATH: z.string().trim().optional(),
	EM_CASH_EDITOR_COVERAGE: z.enum(["demo", "field-notes"]).optional().catch(undefined),
	EM_CASH_SUPPORT_EMAILS: z.string().trim().optional(),
	EM_CASH_IMPORT_BATCH_SIZE: z.string().trim().optional(),
	EM_CASH_REQUIRE_TERMS: z.string().trim().optional(),
	EM_CASH_TERMS_MESSAGE: z.string().trim().optional(),
	EM_CASH_SIGN_OUT_ENDED_SUBSCRIPTIONS: z.string().trim().optional(),
	// Checked by parseSeedPlans, which reports a bad value on the status page
	// instead of failing startup.
	EM_CASH_SEED_PLANS: z.string().optional(),
	// Membership emails. Checked by parseMembershipEmailSettings, which
	// reports a bad value on the status page instead of failing startup.
	EM_CASH_EMAILS: z.string().optional(),
	EM_CASH_OWNER_EMAILS: z.string().optional(),
	EM_CASH_WELCOME_PATH: z.string().optional(),
	EM_CASH_READER_LOCALE: z.string().trim().optional(),
	EM_CASH_ACCESS_ENDING_DAYS: z.string().trim().optional(),
});

export const DEFAULT_SUBSCRIPTION_GRACE_DAYS = 3;

/** Optional public support contacts, in owner-supplied order. Invalid lists fail closed. */
function parseSupportEmails(value: string | undefined): string[] {
	if (!value) return [];
	const addresses = value.split(",").map(normalizeEmail);
	if (addresses.some((address) => address === null)) return [];
	const unique = [...new Set(addresses)] as string[];
	return unique.length <= 5 ? unique : [];
}

function parseBooleanFlag(value: string | undefined): boolean {
	return value !== undefined && ["1", "true", "yes", "on"].includes(value.toLowerCase());
}

/** Whole days from 0 to 30. Anything else falls back to the default. */
function parseGraceDays(value: string | undefined): number {
	if (value === undefined || value === "") return DEFAULT_SUBSCRIPTION_GRACE_DAYS;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 30) {
		return DEFAULT_SUBSCRIPTION_GRACE_DAYS;
	}
	return parsed;
}

/**
 * Lowercases the code and keeps it even when unsupported. Validation happens
 * where money moves, so a typo disables card checkout with a clear error
 * rather than quietly charging in dollars.
 */
function parseCurrency(value: string | undefined): string {
	return value ? value.toLowerCase() : DEFAULT_CURRENCY;
}

export const DEFAULT_READER_LOCALE = "en";

/**
 * A plain language tag ("fr", "pt-BR"), lower-cased, or the default when
 * unset or not shaped like one. Not checked against the locales shipped in
 * `lib/ui/locale`: an unrecognised one simply renders as English, the same
 * way an unrecognised `locale` component prop does.
 */
export function parseReaderLocale(value: string | undefined): string {
	const trimmed = value?.trim().toLowerCase();
	return trimmed && /^[a-z]{2}(?:-[a-z0-9]+)*$/.test(trimmed) ? trimmed : DEFAULT_READER_LOCALE;
}

export const DEFAULT_ACCESS_ENDING_DAYS = 3;

/** Whole days from 0 to 90. Anything else falls back to the default. */
export function parseAccessEndingDays(value: string | undefined): number {
	if (value === undefined || value === "") return DEFAULT_ACCESS_ENDING_DAYS;
	const parsed = Number(value);
	if (!Number.isInteger(parsed) || parsed < 0 || parsed > 90) return DEFAULT_ACCESS_ENDING_DAYS;
	return parsed;
}

export const DEFAULT_SIGNIN_PATH = "/account";

/**
 * The page an emailed sign-in link opens. It must be a path on this site
 * (one leading slash, nothing that could change the host). Anything else
 * falls back to the default rather than to a path the owner did not choose.
 */
export function parseSignInPath(value: string | undefined): string {
	if (!value) return DEFAULT_SIGNIN_PATH;
	return sanitizeReturnPath(value) === value ? value : DEFAULT_SIGNIN_PATH;
}

/** Legacy imports use this size directly. On Workers Free use 4 or less for legacy batches and 2 for rehearsed apply. */
export const IMPORT_BATCH_SIZE_DEFAULT = 20;
export const IMPORT_BATCH_SIZE_MAX = 50;

/** Whole numbers from 1 to 50. Anything else falls back to the default. */
export function parseImportBatchSize(value: string | undefined): number {
	if (value === undefined || value === "") return IMPORT_BATCH_SIZE_DEFAULT;
	if (!/^\d+$/.test(value)) return IMPORT_BATCH_SIZE_DEFAULT;
	const parsed = Number(value);
	return parsed >= 1 && parsed <= IMPORT_BATCH_SIZE_MAX ? parsed : IMPORT_BATCH_SIZE_DEFAULT;
}

/** Only the word `true` (any case) turns the terms tick box on. */
export function parseRequireTerms(value: string | undefined): boolean {
	return value !== undefined && value.trim().toLowerCase() === "true";
}

/**
 * The tick-box wording: the text as given, or null when it is missing, empty
 * or longer than Stripe's 1,200 characters. A message that is too long is
 * dropped rather than cut, so a sentence is never sent half finished.
 */
export function parseTermsMessage(value: string | undefined): string | null {
	const text = value?.trim() ?? "";
	return text.length > 0 && text.length <= TERMS_MESSAGE_MAX_LENGTH ? text : null;
}

/*
 * Settings that are either a value or absent. A line such as
 * `STRIPE_SECRET_KEY=` in a copied .env.example means "not set", and must
 * not stop the site starting. Only these keys: for the others an empty
 * value keeps whatever meaning its own parser gives it.
 */
const BLANK_MEANS_UNSET = [
	"EM_CASH_CREATOR_WALLET",
	"EM_CASH_X402_PAYER_PRIVATE_KEY",
	"EM_CASH_X402_NETWORK",
	"X402_FACILITATOR_URL",
	"STRIPE_SECRET_KEY",
	"STRIPE_WEBHOOK_SECRET",
	"PUBLIC_SITE_URL",
] as const;

function parseEnv(env: Record<string, string | undefined>) {
	const cleaned: Record<string, string | undefined> = { ...env };
	for (const key of BLANK_MEANS_UNSET) {
		if (typeof cleaned[key] === "string" && cleaned[key].trim() === "") cleaned[key] = undefined;
	}
	return emCashConfigSchema.parse(cleaned);
}

/*
 * The defaults a site can change through `emCashPlugin({ ... })` in its
 * astro.config. They used to be written into the build from the demo's
 * `em-cash.config.ts`; they now live here, in the package (decision 30).
 *
 * Precedence, unchanged: an environment variable wins where one exists
 * (`X402_FACILITATOR_URL`, `EM_CASH_X402_NETWORK`), then the site's option,
 * then the value below. Everything else that is configured by environment
 * (currency, Stripe keys, grace days, seed plans...) is not an option.
 */
export const EM_CASH_DEFAULTS = Object.freeze({
	x402FacilitatorUrl: "https://x402.org/facilitator",
	x402Network: "eip155:84532",
	asset: "USDC",
	defaultPreviewMode: "truncate",
	defaultPreviewWords: 150,
	defaultPriceUsd: 0.5,
	defaultModel: "per-article",
	defaultTtlHours: 24,
	defaultFreeCount: 3,
	defaultWindowDays: 30,
	// Entries that get a rule on first start, so a demo has something to
	// buy. Empty for a real site; the demo in this repo passes its one post.
	demoProtectedContentIds: [] as readonly string[],
} satisfies EmCashDefaults);

const httpUrlOption = z
	.url()
	.refine((url) => url.startsWith("http://") || url.startsWith("https://"), {
		message: "URL must use http or https.",
	});

/**
 * The options `emCashPlugin()` takes. Each one is checked as the defaults
 * were checked before, and an unknown key is an error, so a typo fails the
 * build instead of being ignored.
 */
export const emCashOptionsSchema = z
	.object({
		x402FacilitatorUrl: httpUrlOption.optional(),
		x402Network: z.string().min(1).optional(),
		asset: z.string().min(1).optional(),
		defaultPreviewMode: z.enum(previewModes).optional(),
		defaultPreviewWords: z.number().int().positive().optional(),
		defaultPriceUsd: z.number().positive().optional(),
		defaultModel: z.enum(ruleModels).optional(),
		defaultTtlHours: z.number().int().positive().optional(),
		defaultFreeCount: z.number().int().positive().optional(),
		defaultWindowDays: z.number().int().positive().optional(),
		demoProtectedContentIds: z.array(z.string().trim().min(1)).optional(),
		editorCoverage: z.enum(["demo", "field-notes"]).optional(),
		readerSignIn: readerSignInOptions.optional(),
	})
	.strict();

export type EmCashOptions = z.input<typeof emCashOptionsSchema>;

export interface EmCashDefaults {
	x402FacilitatorUrl: string;
	x402Network: string;
	asset: string;
	defaultPreviewMode: EmCashConfig["defaultPreviewMode"];
	defaultPreviewWords: number;
	defaultPriceUsd: number;
	defaultModel: EmCashConfig["defaultModel"];
	defaultTtlHours: number;
	defaultFreeCount: number;
	defaultWindowDays: number;
	demoProtectedContentIds: readonly string[];
}

/**
 * Checks a site's options and returns only the keys it set, ready to be
 * serialised into the build. Throws on anything invalid.
 */
export function parseEmCashOptions(options: unknown): z.output<typeof emCashOptionsSchema> {
	const result = emCashOptionsSchema.safeParse(options ?? {});
	if (!result.success) {
		const problems = result.error.issues
			.map((issue) => `${issue.path.join(".") || "options"}: ${issue.message}`)
			.join("; ");
		throw new Error(`Invalid EmDash Memberships options: ${problems}`);
	}
	return result.data;
}

function resolveDefaults(parsed: EmCashOptions): EmCashDefaults {
	return {
		x402FacilitatorUrl: parsed.x402FacilitatorUrl ?? EM_CASH_DEFAULTS.x402FacilitatorUrl,
		x402Network: parsed.x402Network ?? EM_CASH_DEFAULTS.x402Network,
		asset: parsed.asset ?? EM_CASH_DEFAULTS.asset,
		defaultPreviewMode: parsed.defaultPreviewMode ?? EM_CASH_DEFAULTS.defaultPreviewMode,
		defaultPreviewWords: parsed.defaultPreviewWords ?? EM_CASH_DEFAULTS.defaultPreviewWords,
		defaultPriceUsd: parsed.defaultPriceUsd ?? EM_CASH_DEFAULTS.defaultPriceUsd,
		defaultModel: parsed.defaultModel ?? EM_CASH_DEFAULTS.defaultModel,
		defaultTtlHours: parsed.defaultTtlHours ?? EM_CASH_DEFAULTS.defaultTtlHours,
		defaultFreeCount: parsed.defaultFreeCount ?? EM_CASH_DEFAULTS.defaultFreeCount,
		defaultWindowDays: parsed.defaultWindowDays ?? EM_CASH_DEFAULTS.defaultWindowDays,
		demoProtectedContentIds:
			parsed.demoProtectedContentIds ?? EM_CASH_DEFAULTS.demoProtectedContentIds,
	};
}

export function resolveEmCashConfig(
	env: Record<string, string | undefined>,
	options: EmCashOptions = {},
): EmCashConfig {
	const parsed = parseEnv(env);
	const siteOptions = parseEmCashOptions(options);
	const defaults = resolveDefaults(siteOptions);
	const seedPlans = parseSeedPlans(parsed.EM_CASH_SEED_PLANS);
	const editorCoverage = siteOptions.editorCoverage ?? parsed.EM_CASH_EDITOR_COVERAGE;
	return {
		...(editorCoverage ? { editorCoverage } : {}),
		readerSignIn: siteOptions.readerSignIn ?? DEFAULT_READER_SIGN_IN,
		...(parsed.EM_CASH_TURNSTILE_SITE_KEY ? { turnstileSiteKey: parsed.EM_CASH_TURNSTILE_SITE_KEY } : {}),
		...(parsed.EM_CASH_TURNSTILE_SECRET_KEY ? { turnstileSecretKey: parsed.EM_CASH_TURNSTILE_SECRET_KEY } : {}),
		creatorWallet: parsed.EM_CASH_CREATOR_WALLET ?? null,
		x402PayerPrivateKeyAvailable: Boolean(parsed.EM_CASH_X402_PAYER_PRIVATE_KEY),
		x402FacilitatorUrl: parsed.X402_FACILITATOR_URL ?? defaults.x402FacilitatorUrl,
		x402Network: parsed.EM_CASH_X402_NETWORK ?? defaults.x402Network,
		asset: defaults.asset,
		defaultPreviewMode: defaults.defaultPreviewMode,
		defaultPreviewWords: defaults.defaultPreviewWords,
		defaultPriceUsd: defaults.defaultPriceUsd,
		defaultModel: defaults.defaultModel,
		defaultTtlHours: defaults.defaultTtlHours,
		defaultFreeCount: defaults.defaultFreeCount,
		defaultWindowDays: defaults.defaultWindowDays,
		publicSiteUrl: parsed.PUBLIC_SITE_URL ?? null,
		stripeSecretKey: parsed.STRIPE_SECRET_KEY ?? null,
		stripeWebhookSecret: parsed.STRIPE_WEBHOOK_SECRET ?? null,
		// Installing a live key alone must never open purchases during cutover.
		// A malformed explicit flag fails closed; test mode remains convenient.
		...(parsed.EM_CASH_CHECKOUT_ENABLED !== undefined ? { checkoutEnabledOverride: parseBooleanFlag(parsed.EM_CASH_CHECKOUT_ENABLED) } : {}),
		checkoutEnabled: parsed.EM_CASH_CHECKOUT_ENABLED === undefined
			? !/^(?:sk|rk)_live_/.test(parsed.STRIPE_SECRET_KEY ?? "")
			: parseBooleanFlag(parsed.EM_CASH_CHECKOUT_ENABLED),
		stripeAllowPromotionCodes: parseBooleanFlag(parsed.EM_CASH_STRIPE_PROMOTION_CODES),
		subscriptionGraceDays: parseGraceDays(parsed.EM_CASH_SUBSCRIPTION_GRACE_DAYS),
		demoProtectedContentIds: [...defaults.demoProtectedContentIds],
		currency: parseCurrency(parsed.EM_CASH_CURRENCY),
		signInPath: parseSignInPath(parsed.EM_CASH_SIGNIN_PATH),
		supportEmails: parseSupportEmails(parsed.EM_CASH_SUPPORT_EMAILS),
		importBatchSize: parseImportBatchSize(parsed.EM_CASH_IMPORT_BATCH_SIZE),
		requireTerms: parseRequireTerms(parsed.EM_CASH_REQUIRE_TERMS),
		termsMessage: parseTermsMessage(parsed.EM_CASH_TERMS_MESSAGE),
		seedPlans: seedPlans.plans,
		seedPlansError: seedPlans.error,
		membershipEmails: parseMembershipEmailSettings(parsed),
		signOutEndedSubscriptions: parseBooleanFlag(parsed.EM_CASH_SIGN_OUT_ENDED_SUBSCRIPTIONS),
		readerLocale: parseReaderLocale(parsed.EM_CASH_READER_LOCALE),
		accessEndingDays: parseAccessEndingDays(parsed.EM_CASH_ACCESS_ENDING_DAYS),
	};
}

/*
 * EmDash serialises the descriptor's `options` into its generated plugins
 * module and calls `createPlugin(options)` with them when the site starts
 * (see `generatePluginsModule` in emdash). `createPlugin` hands them here.
 * The route handlers and the theme helpers share this module, so they all
 * read the same configuration.
 */
let configuredOptions: EmCashOptions = {};
let cachedConfig: EmCashConfig | null = null;

/** Records the site's options. Throws on invalid options, so a bad build cannot start. */
export function configureEmCash(options: unknown): void {
	configuredOptions = parseEmCashOptions(options);
	cachedConfig = null;
}

export function getEmCashConfig(
	env: Record<string, string | undefined> = process.env,
): EmCashConfig {
	if (!cachedConfig) {
		cachedConfig = resolveEmCashConfig(env, configuredOptions);
	}
	return cachedConfig;
}
