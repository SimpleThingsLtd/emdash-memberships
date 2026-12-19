import Stripe from "stripe";
import { OfferError } from "../offers/repository.js";
import { checkoutStripePrice, type MembershipStripePrice } from "./stripe-prices.js";

import { ENTRY_ID_PATTERN, isValidCollectionSlug } from "../content-locator.js";
import { getCurrencyConfigurationError, toMinorUnits } from "../money.js";
import { returnPathname } from "../return-path.js";
import { isLocalHostname, resolveSiteBaseUrl, type SiteUrlProblem } from "../site-url.js";
import {
	TERMS_METADATA_KEY,
	TERMS_METADATA_REQUIRED,
	TERMS_MESSAGE_MAX_LENGTH,
	type EmCashConfig,
	type CheckoutRouteOutput,
	type RuleRecord,
	type TrustedCheckoutContent,
} from "../types.js";

const stripeSupportedRuleModels = ["per-article", "day-pass"] as const;
export const STRIPE_API_VERSION = "2026-03-25.dahlia";
export type StripeSecretKeyMode = "missing" | "test" | "live" | "unknown";

export function classifyStripeSecretKeyMode(secretKey: string | null): StripeSecretKeyMode {
	if (!secretKey) return "missing";
	if (/^(?:sk|rk)_test_/.test(secretKey)) return "test";
	if (/^(?:sk|rk)_live_/.test(secretKey)) return "live";
	return "unknown";
}

export function getStripeSecretKeyConfigurationError(
	secretKey: string | null,
): string | null {
	const mode = classifyStripeSecretKeyMode(secretKey);
	if (mode === "missing") {
		return "Stripe is not configured";
	}
	if (mode === "unknown") {
		return "STRIPE_SECRET_KEY must be a Stripe secret or restricted key (sk_test_, sk_live_, rk_test_ or rk_live_).";
	}
	return null;
}

export function getStripeClient(config: EmCashConfig): Stripe | null {
	const secretKey = config.stripeSecretKey;
	if (!secretKey) return null;
	if (getStripeSecretKeyConfigurationError(secretKey)) return null;
	return new Stripe(secretKey, {
		// Stripe's runtime accepts the current API version before the SDK narrows LatestApiVersion.
		apiVersion: STRIPE_API_VERSION as unknown as Stripe.LatestApiVersion,
	});
}

/**
 * What a Checkout Session needs when buyers must agree to the owner's terms:
 * the required tick box, the owner's wording for it (only when set and within
 * Stripe's limit), and a metadata flag. The flag is how EmDash Memberships later knows
 * the session was created with the box required. Stripe will not complete
 * such a session without the tick, so a completed session with the flag is an
 * agreement. Empty when terms are off, so nothing extra is sent to Stripe.
 */
export function termsCheckoutParams(config: Pick<EmCashConfig, "requireTerms" | "termsMessage">): {
	consentCollection?: { terms_of_service: "required" };
	customText?: { terms_of_service_acceptance: { message: string } };
	metadata: Record<string, string>;
} {
	if (!config.requireTerms) return { metadata: {} };
	const message = config.termsMessage;
	return {
		consentCollection: { terms_of_service: "required" },
		...(message && message.length <= TERMS_MESSAGE_MAX_LENGTH
			? { customText: { terms_of_service_acceptance: { message } } }
			: {}),
		metadata: { [TERMS_METADATA_KEY]: TERMS_METADATA_REQUIRED },
	};
}

/** True when a Checkout Session or subscription was created with the terms box required. */
export function carriesTermsFlag(metadata: Record<string, unknown> | null | undefined): boolean {
	return metadata?.[TERMS_METADATA_KEY] === TERMS_METADATA_REQUIRED;
}

/** The reader sees this, not Stripe's text, when terms are on and Stripe refuses over them. */
const TERMS_CHECKOUT_FAILURE = "Stripe Checkout could not be created.";

export function safeStripeMessage(error: unknown, fallback: string): string {
	const record = error as { message?: unknown; statusCode?: number } | null;
	const message = typeof record?.message === "string" ? record.message.trim() : "";
	if (record?.statusCode === 401 || record?.statusCode === 403 || /(?:[rs]k_(?:test|live)_|whsec_)/i.test(message)) {
		return "Stripe credentials could not be verified. Ask the site owner to check Connections.";
	}
	return message || fallback;
}

export function describeStripeCheckoutCreateError(
	error: unknown,
	options: { termsRequired?: boolean } = {},
): string {
	if (typeof error === "object" && error !== null) {
		const record = error as { message?: unknown; code?: unknown };
		// With terms on, the likely failure is a Stripe account with no terms of
		// service URL. Stripe's wording for that points at the owner's
		// dashboard, which is of no use to a reader and not theirs to see.
		if (
			options.termsRequired &&
			typeof record.message === "string" &&
			/terms of service|terms_of_service/i.test(record.message)
		) {
			return TERMS_CHECKOUT_FAILURE;
		}
		if (typeof record.message === "string" && record.message.trim()) {
			return safeStripeMessage(error, TERMS_CHECKOUT_FAILURE);
		}
		if (typeof record.code === "string" && record.code.trim()) {
			return `Stripe Checkout could not be created (${record.code}).`;
		}
	}

	if (error instanceof Error && error.message.trim()) {
		return safeStripeMessage(error, TERMS_CHECKOUT_FAILURE);
	}

	return "Stripe Checkout could not be created.";
}

export function normalizeBaseUrl(url: string): URL {
	const parsed = new URL(url);
	parsed.search = "";
	parsed.hash = "";
	return parsed;
}

function joinBasePath(basePathname: string, contentPathname: string): string {
	const normalizedBase =
		basePathname === "/" ? "" : basePathname.replace(/\/+$/, "");
	const normalizedContent = contentPathname.startsWith("/")
		? contentPathname
		: `/${contentPathname}`;
	if (
		normalizedBase &&
		(normalizedContent === normalizedBase ||
			normalizedContent.startsWith(`${normalizedBase}/`))
	) {
		return normalizedContent;
	}
	return `${normalizedBase}${normalizedContent}` || "/";
}

export function buildContentReturnUrl(input: {
	baseUrl: string;
	contentUrl: string;
	params: Record<string, string>;
}): string {
	const destination = normalizeBaseUrl(input.baseUrl);
	const content = new URL(input.contentUrl);
	destination.pathname = joinBasePath(destination.pathname, content.pathname);
	for (const [key, value] of Object.entries(input.params)) {
		destination.searchParams.set(key, value);
	}
	return destination
		.toString()
		.replace("%7BCHECKOUT_SESSION_ID%7D", "{CHECKOUT_SESSION_ID}");
}

/**
 * The page Stripe returns the reader to. A browser-supplied return path is
 * reduced to a pathname on this site again here, so no caller of the Stripe
 * layer can widen it. Without one, the entry's own URL is used.
 */
export function resolveCheckoutReturnTarget(input: {
	baseUrl: string;
	contentUrl?: string | null;
	returnPath?: string | null;
}): string | null {
	if (typeof input.returnPath === "string") {
		return new URL(returnPathname(input.returnPath), normalizeBaseUrl(input.baseUrl)).toString();
	}
	return input.contentUrl ?? null;
}

function parseRuleScopeType(value: string | undefined): RuleRecord["scopeType"] | null {
	if (value === "site" || value === "collection" || value === "content") {
		return value;
	}
	return null;
}

/** Stripe's wording for each reason the site's base URL cannot be used. */
const CHECKOUT_BASE_URL_ERRORS: Record<SiteUrlProblem, string> = {
	invalid:
		"PUBLIC_SITE_URL must be a valid http(s) URL before Stripe Checkout can build return URLs.",
	credentials:
		"PUBLIC_SITE_URL must not include embedded credentials before Stripe Checkout can build return URLs.",
	query_or_hash:
		"PUBLIC_SITE_URL must not include a query string or fragment before Stripe Checkout can build return URLs.",
	insecure:
		"PUBLIC_SITE_URL must use https before Stripe Checkout can build production return URLs.",
	local_url_for_remote_request:
		"PUBLIC_SITE_URL still points at localhost, so Stripe Checkout cannot build production return URLs for a non-local request.",
	no_request_origin:
		"Unable to determine the request origin for Stripe Checkout return URLs.",
	not_configured:
		"PUBLIC_SITE_URL must be configured before Stripe Checkout can build production return URLs for a non-local request.",
};

/**
 * The base URL Stripe sends readers back to. The site-wide rules live in
 * `resolveSiteBaseUrl`; a live Stripe key adds one more: the configured URL
 * must exist and must not be local.
 */
export function resolveCheckoutBaseUrl(input: {
	config: EmCashConfig;
	request: Request;
}): { baseUrl?: string; error?: string } {
	const live = classifyStripeSecretKeyMode(input.config.stripeSecretKey) === "live";
	if (live && !input.config.publicSiteUrl) {
		return {
			error:
				"PUBLIC_SITE_URL must be configured to a live https domain before Stripe Checkout can use a live STRIPE_SECRET_KEY.",
		};
	}
	const resolved = resolveSiteBaseUrl({
		publicSiteUrl: input.config.publicSiteUrl,
		request: input.request,
	});
	if (resolved.problem) return { error: CHECKOUT_BASE_URL_ERRORS[resolved.problem] };
	if (live && isLocalHostname(new URL(resolved.baseUrl).hostname)) {
		return {
			error:
				"PUBLIC_SITE_URL must point at a live https domain before Stripe Checkout can use a live STRIPE_SECRET_KEY.",
		};
	}
	return { baseUrl: resolved.baseUrl };
}

function parsePaidSessionMetadata(session: Stripe.Checkout.Session): {
	contentId: string;
	collection: string;
	entryId: string;
	slug: string;
	ruleId: string;
	model: string;
	ruleScopeType: RuleRecord["scopeType"] | null;
	ruleScopeKey: string | null;
	priceUsd: number | null;
	error?: string;
} {
	const contentId = session.metadata?.contentId?.trim() ?? "";
	const collection = session.metadata?.collection?.trim() ?? "";
	const entryId = session.metadata?.entryId?.trim() ?? "";
	const slug = session.metadata?.slug?.trim() ?? "";
	const ruleId = session.metadata?.ruleId?.trim() ?? "";
	const model = session.metadata?.ruleModel?.trim() ?? "";
	const ruleScopeType = parseRuleScopeType(session.metadata?.ruleScopeType);
	const ruleScopeKey = session.metadata?.ruleScopeKey?.trim() || null;
	const rawPriceUsd = session.metadata?.priceUsd?.trim() ?? "";
	const parsedPriceUsd = rawPriceUsd ? Number(rawPriceUsd) : Number.NaN;
	const priceUsd =
		Number.isFinite(parsedPriceUsd) && parsedPriceUsd > 0
			? Number(parsedPriceUsd.toFixed(2))
			: null;

	if (!contentId || !/^[^/\s]+\/[^/\s]+$/.test(contentId)) {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata is missing a valid contentId.",
		};
	}

	if (
		!isValidCollectionSlug(collection) ||
		!ENTRY_ID_PATTERN.test(entryId) ||
		!slug ||
		contentId !== `${collection}/${slug}`
	) {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata has an inconsistent content locator.",
		};
	}

	if (!ruleId) {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata is missing a ruleId.",
		};
	}

	if (!(stripeSupportedRuleModels as readonly string[]).includes(model)) {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata is missing a supported rule model.",
		};
	}

	if (!ruleScopeType || !ruleScopeKey) {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata is missing the rule scope.",
		};
	}

	if (priceUsd === null) {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata is missing a valid priceUsd.",
		};
	}

	if (model === "day-pass" && ruleScopeType === "content") {
		return {
			contentId,
			collection,
			entryId,
			slug,
			ruleId,
			model,
			ruleScopeType,
			ruleScopeKey,
			priceUsd,
			error: "Stripe session metadata has an invalid day-pass scope.",
		};
	}

	return {
		contentId,
		collection,
		entryId,
		slug,
		ruleId,
		model,
		ruleScopeType,
		ruleScopeKey,
		priceUsd,
	};
}

export async function createStripeCheckoutSession(input: {
	openOffer?: (stripe: Stripe, params: Stripe.Checkout.SessionCreateParams) => Promise<CheckoutRouteOutput>;
	config: EmCashConfig;
	request: Request;
	content: TrustedCheckoutContent;
	rule: RuleRecord;
	/** Sanitised again below. Only changes where Stripe returns the reader. */
	returnPath?: string | null;
	/**
	 * The browser's anonymous reader cookie. Stored as the session's
	 * `client_reference_id` so the return link signs in only that browser.
	 */
	readerId?: string | null;
}): Promise<CheckoutRouteOutput> {
	const stripeConfigError = getStripeSecretKeyConfigurationError(
		input.config.stripeSecretKey,
	);
	if (stripeConfigError) {
		return { enabled: false, error: stripeConfigError };
	}
	const stripe = getStripeClient(input.config);
	if (!stripe) {
		return { enabled: false, error: "Stripe is not configured" };
	}
	// Checked before anything reaches Stripe: an unsupported code must never
	// turn into a charge in some other currency.
	const currencyError = getCurrencyConfigurationError(input.config);
	if (currencyError) {
		return { enabled: true, error: currencyError };
	}

	if (!(stripeSupportedRuleModels as readonly string[]).includes(input.rule.model)) {
		return {
			enabled: true,
			error: `Stripe checkout is only enabled for per-article and day-pass rules in v1`,
		};
	}

	if (input.rule.model === "day-pass" && input.rule.scopeType === "content") {
		return {
			enabled: true,
			error:
				"Stripe checkout requires site-wide or collection-wide day-pass rules in v1.",
		};
	}

	const { baseUrl, error } = resolveCheckoutBaseUrl({
		config: input.config,
		request: input.request,
	});
	if (!baseUrl) {
		return {
			enabled: true,
			error: error ?? "Unable to determine the Stripe Checkout return URL.",
		};
	}

	const returnTarget =
		resolveCheckoutReturnTarget({
			baseUrl,
			contentUrl: input.content.url,
			returnPath: input.returnPath,
		}) ?? input.content.url;

	const terms = termsCheckoutParams(input.config);

	let session: Stripe.Checkout.Session;
	try {
		const price = input.openOffer ? input.rule.stripePrices?.one_time : await checkoutStripePrice(stripe, input.rule, "one_time",
			classifyStripeSecretKeyMode(input.config.stripeSecretKey) as "test" | "live", input.config.currency);
		const params: Stripe.Checkout.SessionCreateParams = {
			mode: "payment",
			...(price ? { currency: price.currency, adaptive_pricing: { enabled: false } } : {}),
			allow_promotion_codes: false,
			...(terms.consentCollection ? { consent_collection: terms.consentCollection } : {}),
			...(terms.customText ? { custom_text: terms.customText } : {}),
			billing_address_collection: "auto",
			// No `customer` is passed, on purpose. A customer reached through a
			// sign-in email is for reading only: anyone can create a Stripe
			// customer under someone else's email by buying something, and whoever
			// did holds a session for it, so they would get anything bought under
			// it later. Every new checkout therefore gets a customer of its own.
			// Never pass a customer found by email, or one read from the session.
			// The purchase is held by the Stripe customer, so one must exist.
			customer_creation: "always",
			...(input.readerId ? { client_reference_id: input.readerId } : {}),
			line_items: [price ? { price: price.id, quantity: 1 } : {
					price_data: {
						currency: input.config.currency,
						unit_amount: toMinorUnits(input.rule.priceUsd),
						product_data: {
							name:
								input.rule.model === "day-pass"
									? "24 hour pass"
									: `Unlock: ${input.content.title}`,
							description:
								input.rule.model === "day-pass"
									? `24 hour access pass for ${normalizeBaseUrl(baseUrl).origin}`
									: `Single article access for ${input.content.title}`,
						},
					},
					quantity: 1,
				},
			],
			success_url: buildContentReturnUrl({
				baseUrl,
				contentUrl: returnTarget,
				params: {
					em_cash_checkout: "success",
					session_id: "{CHECKOUT_SESSION_ID}",
				},
			}),
			cancel_url: buildContentReturnUrl({
				baseUrl,
				contentUrl: returnTarget,
				params: {
					em_cash_checkout: "cancelled",
				},
			}),
			metadata: {
				contentId: input.content.contentId,
				collection: input.content.collection,
				entryId: input.content.entryId,
				slug: input.content.slug,
				ruleId: input.rule.id,
				ruleModel: input.rule.model,
				ruleScopeType: input.rule.scopeType,
				ruleScopeKey: input.rule.scopeKey,
				priceUsd: String(input.rule.priceUsd),
				...(price ? { emCashPriceId: price.id, emCashProductId: price.productId, emCashPriceAccount: price.accountId } : {}),
				...terms.metadata,
			},
		};
		if (input.openOffer) return await input.openOffer(stripe, params);
		session = await stripe.checkout.sessions.create(params);
	} catch (error) {
		return {
			enabled: true,
			error: error instanceof OfferError ? error.message : describeStripeCheckoutCreateError(error, {
				termsRequired: input.config.requireTerms,
			}),
		};
	}

	return {
		enabled: true,
		redirectUrl: session.url ?? undefined,
		sessionId: session.id,
	};
}

export async function finalizeStripeCheckoutSession(input: {
	frozenInlineCurrency?: string;
	verifyOffer?: (session: Stripe.Checkout.Session) => Promise<{ amountUsd: number; paymentRef: string } | null>;
	config: EmCashConfig;
	sessionId: string;
}): Promise<{
	enabled: boolean;
	paid: boolean;
	offerVerified?: boolean;
	stripePrice?: MembershipStripePrice;
	email: string | null;
	stripeCustomerId: string | null;
	paymentRef: string;
	amountUsd: number;
	contentId: string;
	collection: string;
	entryId: string;
	slug: string;
	ruleId: string;
	model: string;
	ruleScopeType: RuleRecord["scopeType"] | null;
	ruleScopeKey: string | null;
	/** When Stripe created the Checkout Session, as an ISO date. */
	createdAt: string | null;
	/** The reader cookie the checkout started with, if any. */
	clientReferenceId: string | null;
	/**
	 * True when the session was created with the terms tick box required, so a
	 * paid one is an agreement to the terms. Read from the session's metadata,
	 * which only EmDash Memberships writes at creation.
	 */
	termsRequired?: boolean;
	error?: string;
}> {
	const stripeConfigError = getStripeSecretKeyConfigurationError(
		input.config.stripeSecretKey,
	);
	if (stripeConfigError) {
		return {
			enabled: false,
			paid: false,
			createdAt: null,
			clientReferenceId: null,
			email: null,
			stripeCustomerId: null,
			paymentRef: "",
			amountUsd: 0,
			contentId: "",
			collection: "",
			entryId: "",
			slug: "",
			ruleId: "",
			model: "",
			ruleScopeType: null,
			ruleScopeKey: null,
			error: stripeConfigError,
		};
	}
	const stripe = getStripeClient(input.config);
	if (!stripe) {
		return {
			enabled: false,
			paid: false,
			createdAt: null,
			clientReferenceId: null,
			email: null,
			stripeCustomerId: null,
			paymentRef: "",
			amountUsd: 0,
			contentId: "",
			collection: "",
			entryId: "",
			slug: "",
			ruleId: "",
			model: "",
			ruleScopeType: null,
			ruleScopeKey: null,
			error: "Stripe is not configured",
		};
	}

	const session = await stripe.checkout.sessions.retrieve(input.sessionId);
	const metadata = parsePaidSessionMetadata(session);
	const createdAt =
		typeof session.created === "number" && Number.isFinite(session.created)
			? new Date(session.created * 1000).toISOString()
			: null;
	const clientReferenceId =
		typeof session.client_reference_id === "string" && session.client_reference_id
			? session.client_reference_id
			: null;
	const amountUsd = Number(((session.amount_total ?? 0) / 100).toFixed(2));

	if (input.verifyOffer || session.metadata?.emCashOneTimeOffer) {
		const details = { enabled: true, createdAt, clientReferenceId, email: session.customer_details?.email ?? session.customer_email ?? null,
			stripeCustomerId: typeof session.customer === "string" ? session.customer : session.customer?.id ?? null, ...metadata };
		try {
			const sale = await input.verifyOffer?.(session);
			if (sale && !metadata.error) return { ...details, paid: true, offerVerified: true, paymentRef: sale.paymentRef, amountUsd: sale.amountUsd, termsRequired: carriesTermsFlag(session.metadata) };
			if (sale || session.metadata?.emCashOneTimeOffer) throw new Error("This checkout does not match the recorded article or pass.");
		} catch (error) {
			return { ...details, paid: false, paymentRef: "", amountUsd: 0, error: safeStripeMessage(error, "The one-time offer could not be verified.") };
		}
	}
	let hardeningError = metadata.error;
	if (!hardeningError && session.mode !== "payment") {
		hardeningError = "Stripe session must use payment mode.";
	}
	if (!hardeningError && session.status !== "complete") {
		hardeningError = "Stripe session must be complete before finalization.";
	}
	const currency = input.frozenInlineCurrency ?? input.config.currency;
	if (!hardeningError && !session.metadata?.emCashPriceId &&
		(input.frozenInlineCurrency || session.currency) && session.currency?.toLowerCase() !== currency) {
		hardeningError = `Stripe session currency must be ${currency}.`;
	}
	if (!hardeningError) {
		const configuredMode = classifyStripeSecretKeyMode(input.config.stripeSecretKey);
		if (
			(configuredMode === "test" && session.livemode) ||
			(configuredMode === "live" && session.livemode === false)
		) {
			hardeningError =
				"Stripe session livemode does not match the configured STRIPE_SECRET_KEY mode.";
		}
	}
	if (
		!hardeningError &&
		metadata.priceUsd !== null &&
		toMinorUnits(amountUsd) !== toMinorUnits(metadata.priceUsd)
	) {
		hardeningError =
			"Stripe session amount_total does not match the expected metadata priceUsd.";
	}

	let soldPrice: MembershipStripePrice | undefined;
	if (!hardeningError && session.payment_status === "paid" && session.metadata?.emCashPriceId) {
		const [lines, account] = await Promise.all([
			stripe.checkout.sessions.listLineItems(session.id, { limit: 2 }), stripe.accounts.retrieve(),
		]);
		const line = lines.data[0];
		const price = line?.price;
		const productId = typeof price?.product === "string" ? price.product : price?.product?.id;
		const matchesPrice = !lines.has_more && lines.data.length === 1 && line?.quantity === 1 &&
			account.id === session.metadata.emCashPriceAccount && price?.id === session.metadata.emCashPriceId &&
			productId === session.metadata.emCashProductId && price?.type === "one_time" && price.livemode === session.livemode &&
			price.currency === session.currency && price.unit_amount === toMinorUnits(amountUsd);
		if (!matchesPrice) hardeningError = "Stripe Checkout does not match the recorded one-time price.";
		else soldPrice = {
			id: price!.id, productId: productId!, accountId: account.id, mode: session.livemode ? "live" : "test",
			currency: price!.currency, interval: "one_time", unitAmount: toMinorUnits(amountUsd),
		};
	}

	if (session.payment_status !== "paid") {
		return {
			enabled: true,
			paid: false,
			createdAt,
			clientReferenceId,
			email: session.customer_details?.email ?? session.customer_email ?? null,
			stripeCustomerId: typeof session.customer === "string" ? session.customer : null,
			paymentRef: "",
			amountUsd: 0,
			contentId: metadata.contentId,
			collection: metadata.collection,
			entryId: metadata.entryId,
			slug: metadata.slug,
			ruleId: metadata.ruleId,
			model: metadata.model,
			ruleScopeType: metadata.ruleScopeType,
			ruleScopeKey: metadata.ruleScopeKey,
			error: `Stripe session ${input.sessionId} is not paid`,
		};
	}

	if (!hardeningError && typeof session.payment_intent !== "string") {
		hardeningError =
			"Stripe session payment_intent must be present before finalization.";
	}

	const paymentRef =
		typeof session.payment_intent === "string"
			? `stripe:${session.payment_intent}`
			: "";

	return {
		enabled: true,
		paid: true,
		...(soldPrice ? { stripePrice: soldPrice } : {}),
		createdAt,
		clientReferenceId,
		email: session.customer_details?.email ?? session.customer_email ?? null,
		stripeCustomerId: typeof session.customer === "string" ? session.customer : null,
		paymentRef,
		amountUsd,
		contentId: metadata.contentId,
		collection: metadata.collection,
		entryId: metadata.entryId,
		slug: metadata.slug,
		ruleId: metadata.ruleId,
		model: metadata.model,
		ruleScopeType: metadata.ruleScopeType,
		ruleScopeKey: metadata.ruleScopeKey,
		termsRequired: carriesTermsFlag(session.metadata),
		error:
			hardeningError ??
			(amountUsd <= 0 ? "Stripe session amount_total must be greater than zero." : undefined),
	};
}
