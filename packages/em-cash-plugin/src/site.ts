import { getPluginSetting } from "emdash";
import type { PortableTextBlock } from "emdash";
import { getDb } from "emdash/runtime";
import { siteState } from "./lib/repositories/site-state.js";

import { checkoutInputSchema } from "./lib/services/plugin.js";
import {
	buildPaymentRequiredHttpResponse,
	buildServiceUnavailableResponse,
} from "./lib/ui/http.js";
export {
	getStripeClient,
	getStripeSecretKeyConfigurationError,
	STRIPE_API_VERSION,
} from "./lib/payments/stripe.js";
import { contentIdFor, isCheckoutSessionId } from "./lib/content-locator.js";
import { isSameSitePost, requestUsesSecureTransport } from "./lib/http-origin.js";
import { collapseLeadingSlashes, returnPathname, sanitizeReturnPath } from "./lib/return-path.js";
import { getEmCashConfig } from "./lib/config.js";
import {
	clearedSessionCookie,
	readerCookie,
	readerIdFrom,
	RETURN_LINK_INVALID,
	RETURN_UNAVAILABLE,
	SIGNIN_EMAIL_INVALID,
	SIGNIN_FAILED,
	SIGNIN_LINK_INVALID,
} from "./lib/services/reader-session.js";
import { blocksForAccess } from "./lib/ui/preview.js";
import { subscriptionOffers, type SubscriptionOffer } from "./lib/subscription-plans.js";
import {
	EM_CASH_PLUGIN_ID,
	type AccessContent,
	type AccessDecision,
	type AccessRouteOutput,
	type CheckoutEntryCreateInput,
	type CheckoutPlanCreateInput,
	type CheckoutRouteOutput,
	type ContentLocator,
	type ContentReference,
	type CookieInstruction,
	type MembershipPlan,
	type MembershipRouteOutput,
	type PlansRouteOutput,
	type PreviewGate,
	type RuleRecord,
	type SignInRouteOutput,
	type SubscriptionInterval,
} from "./lib/types.js";

export type { ReaderCapabilities } from "./lib/services/named-capabilities.js";
export type { SubscriptionOffer } from "./lib/subscription-plans.js";
export type {
	BillingMembershipSummary,
	CookieInstruction,
	MembershipPlan,
	MembershipSummary,
	ReaderRequirement,
	LockedView,
	RuleRecord,
	RuleScopeType,
	SubscriptionInterval,
} from "./lib/types.js";
export { formatMoney } from "./lib/money.js";
/**
 * The query parameter an emailed sign-in link carries its token in. The
 * sign-in page reads it and puts it in a form that POSTs to `completeSignIn`.
 */
export { EM_CASH_SIGNIN_TOKEN_PARAM } from "./lib/types.js";
export { coversScope } from "./lib/services/membership-status.js";
export { returnPathname } from "./lib/return-path.js";
export {
	buildPaywallCopy,
	DEFAULT_PAYWALL_EYEBROW,
	type PaywallCopy,
	type PaywallCopyInput,
} from "./lib/ui/paywall-copy.js";

/** Structured data for a theme's Article. The rendered paid section uses this CSS class. */
export function articleAccessMarkup(gate: Pick<EntryAccessResult, "rule" | "publicForAll">) {
	return gate.rule && !gate.publicForAll ? {
		isAccessibleForFree: false,
		hasPart: { "@type": "WebPageElement", isAccessibleForFree: false, cssSelector: ".membership-restricted" },
	} : { isAccessibleForFree: true };
}

/**
 * The checkout request a browser sends from an entry. It names the entry
 * and, for a membership, which billing interval the reader picked. It never
 * carries a price: the server reads that from the rule. `returnPath` only
 * changes where Stripe sends the reader back to.
 */
export function buildCheckoutRequest(input: {
	collection: string;
	entryId: string;
	slug: string;
	interval?: SubscriptionInterval;
	returnPath?: string;
}): CheckoutEntryCreateInput {
	return {
		action: "create",
		collection: input.collection,
		entryId: input.entryId,
		slug: input.slug,
		...(input.interval ? { interval: input.interval } : {}),
		...(input.returnPath ? { returnPath: input.returnPath } : {}),
	};
}

/**
 * The checkout request a plan button sends from a page that is not an
 * entry, such as a membership page. It names the rule and nothing about it:
 * the server reads the price, interval options and scope from the rule.
 */
export function buildPlanCheckoutRequest(input: {
	ruleId: string;
	returnPath: string;
	interval?: SubscriptionInterval;
	origin?: CheckoutPlanCreateInput["origin"];
}): CheckoutPlanCreateInput {
	return {
		action: "create",
		ruleId: input.ruleId,
		...(input.origin ? { origin: input.origin } : {}),
		...(input.interval ? { interval: input.interval } : {}),
		returnPath: input.returnPath,
	};
}

export function selectPostResponseBlocks(input: {
	hasAccess: boolean;
	content: PortableTextBlock[];
	previewBlocks: PortableTextBlock[];
}): PortableTextBlock[] {
	return input.hasAccess === true ? input.content : input.previewBlocks;
}

/**
 * Theme calls go through the site's configured runtime. Constructing a
 * second plugin manager here could see default options while the actual
 * plugin descriptor is still loading (or has been disabled). Its route
 * decision must be authoritative before the theme renders paid content.
 */
async function invokeRoute<T>(
	request: Request,
	route: string,
	body: unknown,
	failure: string,
): Promise<T> {
	const { withEmDashRuntime } = await import("emdash/middleware");
	const method = body === undefined ? "GET" : "POST";
	const headers = new Headers(request.headers);
	headers.delete("content-length");
	headers.delete("content-encoding");
	if (body !== undefined) headers.set("content-type", "application/json");
	// Theme forms may have consumed the original body. Keep Cloudflare's
	// request metadata so EmDash can recognise its trusted edge IP on the new request.
	const routedRequest = body === undefined && request.method === "GET"
		? request
		: new Request(request.url, {
			method, headers,
			...("cf" in request && request.cf ? { cf: request.cf } : {}),
			...(body !== undefined ? { body: JSON.stringify(body) } : {}),
		});
	const result = await withEmDashRuntime(runtime => runtime.handlePluginApiRoute(
		EM_CASH_PLUGIN_ID, method, "/" + route, routedRequest,
	));
	if (!result.success || !result.data) {
		const error = result.error as { code?: unknown; message?: unknown } | undefined;
		throw new RouteFailure(
			typeof error?.message === "string" ? error.message : failure,
			typeof error?.code === "string" ? error.code : null,
		);
	}
	return result.data as T;
}

/** A plugin route that did not answer, with the route's own error code if it gave one. */
class RouteFailure extends Error {
	constructor(
		message: string,
		readonly code: string | null,
	) {
		super(message);
		this.name = "RouteFailure";
	}
}

/**
 * What to tell a reader when a checkout return could not be completed. Only
 * the rate limit's own wording is passed on. Any other failure may carry
 * detail meant for the site owner's logs, so the reader gets a fixed line.
 */
function checkoutFailureMessage(error: unknown): string {
	return error instanceof RouteFailure && error.code === "RATE_LIMITED"
		? error.message
		: RETURN_UNAVAILABLE;
}

/**
 * Sends only the entry's locator. The route loads the published entry
 * itself, so nothing the theme passes about it decides access or price.
 */
async function invokeAccessRoute(
	request: Request,
	content: AccessContent,
	requestKind: "browser" | "programmatic",
): Promise<AccessRouteOutput> {
	return invokeRoute<AccessRouteOutput>(
		request,
		"access",
		{
			locator: {
				collection: content.collection,
				entryId: content.entryId,
				slug: content.slug,
			},
			requestKind,
		},
		"Failed to resolve EmDash Memberships access",
	);
}

async function invokeCheckoutFinalize(
	request: Request,
	sessionId: string,
	mode: "subscription" | null,
): Promise<CheckoutRouteOutput> {
	return invokeRoute<CheckoutRouteOutput>(
		request,
		"checkout",
		{ action: "finalize", sessionId, ...(mode ? { mode } : {}) },
		"Failed to finalize Stripe checkout",
	);
}

function detectRequestKind(request: Request): "browser" | "programmatic" {
	const accept = request.headers.get("accept") ?? "";
	if (accept.includes("text/html")) return "browser";
	return "programmatic";
}

/** What a theme may show about the price of an entry a reader cannot open yet. */
export interface PaywallDetails {
	oneTimeOffer?: PreviewGate["oneTimeOffer"];
	requirement?: RuleRecord["requirement"];
	lockedView?: RuleRecord["lockedView"];
	refusalReason?: "sign_in_required" | "capability_required" | "drip";
	/** In `currency` despite the name. */
	priceUsd: number;
	/** Lowercase ISO 4217 code from server config. Display only: checkout never reads it. */
	currency: string;
	model: string;
	previewWords: number;
	stripeEnabled: boolean;
	x402Enabled: boolean;
	x402DisabledReason?: string;
	contentId: string;
	/** Membership prices on offer. Empty for every other rule model. */
	offers: SubscriptionOffer[];
	trialDays: number | null;
	dripDays?: number;
	/**
	 * Every membership plan on the scope that gates this entry, oldest first,
	 * when that scope is a site or collection with membership plans. Any one
	 * opens the entry. When there are several, offer each by its rule ID with
	 * `buildPlanCheckoutRequest`, returning to the entry's path. Empty for
	 * every other rule.
	 */
	plans: MembershipPlan[];
}

/**
 * Whether the reader may open an entry. The theme decides what a reader
 * without access sees: a preview, a redirect, or the page with a field left
 * out. EmDash Memberships only reports access.
 */
export interface EntryAccessResult {
	/** Public for all readers after evaluating publication rules. A metered read still belongs to a gated article. */
	publicForAll?: boolean;
	/**
	 * A complete response to return as is: the x402 402 for programmatic
	 * requests, or a 503 when x402 cannot be offered to them.
	 */
	response?: Response;
	/** Same-site redirect after a finalized Checkout or when a rule chooses a refusal destination. */
	redirectTo?: string;
	/**
	 * Why a Stripe return did not sign this browser in, for example because
	 * the link was opened in another browser. Safe to show the reader.
	 */
	checkoutError?: string;
	cookies: CookieInstruction[];
	headers: Record<string, string>;
	hasAccess: boolean;
	/** True when the reader got in through an active membership. */
	isMember: boolean;
	/** Server-side only. Never serialise it into the page. */
	rule: RuleRecord | null;
	paywall: PaywallDetails | null;
}

export interface PostGateResult extends EntryAccessResult {
	previewBlocks: PortableTextBlock[];
}

function noAccess(
	rule: RuleRecord | null,
	extra: Pick<EntryAccessResult, "response" | "redirectTo"> & { cookies?: CookieInstruction[] },
): EntryAccessResult {
	return {
		...extra,
		cookies: extra.cookies ?? [],
		headers: {},
		hasAccess: false,
		isMember: false,
		rule,
		paywall: null,
	};
}

/**
 * Turns the plugin's access decision into what a page needs. Kept pure so
 * the projection, and what it leaves out, can be tested without a runtime.
 */
export function projectAccessDecision(input: {
	decision: AccessDecision;
	requestKind: "browser" | "programmatic";
	contentId: string;
}): EntryAccessResult {
	const { decision } = input;

	if (decision.allowed === true) {
		return {
			cookies: decision.cookies,
			headers: decision.headers,
			hasAccess: true,
			isMember: decision.reason === "entitlement_subscription",
			publicForAll: !decision.rule || ["public_override", "free_window"].includes(decision.reason),
			rule: decision.rule,
			paywall: null,
		};
	}

	if (decision.reason === "payment_required") {
		return noAccess(decision.rule, {
			response: buildPaymentRequiredHttpResponse({
				payload: decision.paymentRequired,
				header: decision.paymentRequiredHeader,
				cookies: decision.cookies,
			}),
		});
	}

	if (input.requestKind === "browser" && decision.redirectTo) {
		return noAccess(decision.rule, { redirectTo: decision.redirectTo, cookies: decision.cookies });
	}
	if (input.requestKind === "programmatic" && (decision.rule.requirement || decision.rule.model === "reader-access")) {
		return noAccess(decision.rule, {
			response: new Response(null, { status: decision.reason === "sign_in_required" ? 401 : 403,
				headers: { "Cache-Control": "private, no-store" } }),
		});
	}
	if (input.requestKind === "programmatic" && !decision.x402Enabled) {
		return noAccess(decision.rule, {
			response: buildServiceUnavailableResponse(
				decision.x402DisabledReason ??
					"EmDash Memberships is not ready to accept x402 payments for this request.",
			),
		});
	}

	const selectedPlan = decision.rule.requiredPlanId ? decision.plans?.[0] : undefined;
	const offers = selectedPlan
		? selectedPlan.offers.map((offer) => ({ interval: offer.interval, priceUsd: offer.price }))
		: subscriptionOffers(decision.rule);
	return {
		cookies: decision.cookies,
		headers: {},
		hasAccess: false,
		isMember: false,
		rule: decision.rule,
		paywall: {
			...(decision.rule.requirement ? { requirement: decision.rule.requirement } : {}),
			...(decision.rule.lockedView ? { lockedView: decision.rule.lockedView } : {}),
			...(decision.reason !== "preview" ? { refusalReason: decision.reason } : {}),
			priceUsd: offers[0]?.priceUsd ?? decision.rule.priceUsd,
			currency: decision.currency,
			model: decision.rule.model,
			previewWords: decision.rule.previewWords,
			stripeEnabled: decision.stripeEnabled,
			...(decision.oneTimeOffer ? { oneTimeOffer: decision.oneTimeOffer } : {}),
			x402Enabled: decision.x402Enabled,
			x402DisabledReason: decision.x402DisabledReason,
			contentId: input.contentId,
			offers,
			trialDays: selectedPlan ? selectedPlan.trialDays : decision.rule.trialDays ?? null,
			...(decision.rule.dripDays ? { dripDays: decision.rule.dripDays } : {}),
			// Older plugin builds answered without plans.
			plans: decision.plans ?? [],
		},
	};
}

/**
 * What a verified preview gets: the whole entry, with no gate consulted and
 * nothing a shared cache may keep.
 */
function previewAccess(): EntryAccessResult {
	return {
		cookies: [],
		headers: { "Cache-Control": "private, no-store" },
		hasAccess: true,
		isMember: false,
		rule: null,
		paywall: null,
	};
}

function unavailableEntryAccess(): EntryAccessResult {
	const response = buildServiceUnavailableResponse("Entry access could not be verified.");
	response.headers.set("Cache-Control", "private, no-store");
	return noAccess(null, { response });
}

async function resolveAccessFor(input: {
	request: Request;
	content: AccessContent;
	stripeSessionId?: string | null;
	checkoutMode?: string | null;
	isPreview?: boolean;
}): Promise<EntryAccessResult> {
	if (input.isPreview === true) return previewAccess();
	if (!input.request || !input.content?.collection || !input.content.entryId || !input.content.slug ||
		input.content.contentId !== contentIdFor(input.content.collection, input.content.slug)) {
		return unavailableEntryAccess();
	}
	let checkoutError: string | undefined;
	if (input.stripeSessionId) {
		// A return that cannot be finalised, for any reason including the
		// rate limit, falls through to the ordinary access check below, so
		// the reader sees the page's normal gate rather than an error page.
		if (!isCheckoutSessionId(input.stripeSessionId)) {
			checkoutError = RETURN_LINK_INVALID;
		} else {
			try {
				const finalized = await invokeCheckoutFinalize(
					input.request,
					input.stripeSessionId,
					input.checkoutMode === "subscription" ? "subscription" : null,
				);
				if (finalized.finalized) {
					return noAccess(null, {
						redirectTo: new URL(input.content.url).pathname,
						cookies: finalized.cookies ?? [],
					});
				}
				checkoutError = finalized.error;
			} catch (error) {
				checkoutError = checkoutFailureMessage(error);
			}
		}
	}

	const requestKind = detectRequestKind(input.request);
	try {
		const result = await invokeAccessRoute(input.request, input.content, requestKind);
		const decision = result.decision;
		if (!decision || typeof decision.allowed !== "boolean") return unavailableEntryAccess();
		if (decision.allowed && !["unprotected", "public_override", "free_window", "entitlement_exact", "entitlement_day_pass",
			"entitlement_subscription", "signed_in", "capability", "metered_free", "x402_payment", "stripe_session"].includes(decision.reason)) {
			return unavailableEntryAccess();
		}
		if (!decision.allowed && (!decision.rule || !["preview", "payment_required", "sign_in_required", "capability_required", "drip"].includes(decision.reason))) {
			return unavailableEntryAccess();
		}
		if (decision.allowed && decision.reason !== "unprotected" && !decision.rule) return unavailableEntryAccess();
		const projected = projectAccessDecision({ decision, requestKind, contentId: input.content.contentId });
		return checkoutError ? { ...projected, checkoutError } : projected;
	} catch {
		return unavailableEntryAccess();
	}
}

/**
 * Reports whether the reader may open an entry in any collection, without
 * loading its body. Use it to redirect non-members, or to leave a field
 * such as a video embed out of the page. Set `Cache-Control: private,
 * no-store` on any page whose output depends on the result.
 *
 * `url` is the entry's public URL; a path is resolved against the request.
 */
export async function resolveEntryAccess(input: {
	request: Request;
	collection: string;
	entryId: string;
	slug: string;
	title: string;
	url: string | URL;
	stripeSessionId?: string | null;
	/** The `em_cash_mode` query value Stripe Checkout returned with, if any. */
	checkoutMode?: string | null;
	/**
	 * Pass `isPreview` from `getEmDashEntry`. EmDash sets it only after it
	 * has verified a preview token for this entry, or for an editor in edit
	 * mode. Such a visitor is shown the whole entry and the gate is not
	 * consulted: an unpublished draft cannot be bought yet, and an editor has
	 * to see what they are editing. Never derive it from the URL yourself.
	 */
	isPreview?: boolean;
}): Promise<EntryAccessResult> {
	if (!input.request || !input.url) return unavailableEntryAccess();
	const title = (typeof input.title === "string" ? input.title.trim() : "") || input.slug;
	return resolveAccessFor({
		request: input.request,
		content: {
			collection: input.collection,
			entryId: input.entryId,
			slug: input.slug,
			contentId: contentIdFor(input.collection, input.slug),
			title,
			url: new URL(String(input.url), input.request.url).toString(),
		},
		stripeSessionId: input.stripeSessionId,
		checkoutMode: input.checkoutMode,
		isPreview: input.isPreview,
	});
}

/**
 * The entry gate with a Portable Text preview: `resolveEntryAccess` plus the
 * blocks a reader without access may see.
 */
export async function resolveProtectedPostRequest(input: {
	request: Request;
	content: ContentReference;
	stripeSessionId?: string | null;
	/** The `em_cash_mode` query value Stripe Checkout returned with, if any. */
	checkoutMode?: string | null;
	/** See `resolveEntryAccess`: pass `isPreview` from `getEmDashEntry`. */
	isPreview?: boolean;
}): Promise<PostGateResult> {
	if (!input.content) return { ...unavailableEntryAccess(), previewBlocks: [] };
	// The body stays on this side: the access decision never needs it.
	const { content: blocks, ...identity } = input.content;
	const access = await resolveAccessFor({
		request: input.request,
		content: identity,
		stripeSessionId: input.stripeSessionId,
		checkoutMode: input.checkoutMode,
		isPreview: input.isPreview,
	});
	const previewBlocks = blocksForAccess(blocks, access.hasAccess, access.paywall?.previewWords, access.paywall?.lockedView);
	return { ...access, previewBlocks };
}

/** Entries whose descriptions should be withheld from a public feed or export. */
export async function protectedSlugsForDistribution(
	request: Request, collection: string, slugs: string[],
): Promise<Set<string>> {
	try {
		const result = await invokeRoute<{ slugs: string[] }>(
			request, "protected-distribution", { collection, slugs }, "Unable to check entry protection.",
		);
		return new Set(result.slugs);
	} catch {
		return new Set(slugs);
	}
}

const CHECKOUT_RETURN_PARAMS = ["session_id", "em_cash_checkout", "em_cash_mode"];

/**
 * The same page without Stripe's return parameters, as a path on this site.
 * Leading slashes are collapsed so the result can never be read as a
 * protocol-relative URL to another host.
 */
export function stripCheckoutParams(url: string | URL): string {
	const parsed = new URL(String(url));
	for (const name of CHECKOUT_RETURN_PARAMS) parsed.searchParams.delete(name);
	const search = parsed.searchParams.toString();
	return `${collapseLeadingSlashes(parsed.pathname) || "/"}${search ? `?${search}` : ""}`;
}

export interface CheckoutReturnResult {
	finalized: boolean;
	cookies: CookieInstruction[];
	/** The page without the checkout parameters, or null when this was not a Stripe return. */
	redirectTo: string | null;
	error?: string;
}

/**
 * Completes a Stripe Checkout return on any page, such as a membership page.
 * Without a `session_id` in the URL nothing is called. Otherwise the session
 * is finalised (as a membership when `em_cash_mode=subscription`); set the
 * returned cookies and redirect to `redirectTo` so the session ID does not
 * stay in the address bar. What is granted comes only from the Stripe
 * session and the rule on the server, never from this URL.
 */
export async function finalizeCheckoutReturn(input: {
	request: Request;
	url: string | URL;
}): Promise<CheckoutReturnResult> {
	const url = new URL(String(input.url), input.request.url);
	const sessionId = url.searchParams.get("session_id");
	if (!sessionId) return { finalized: false, cookies: [], redirectTo: null };
	const mode = url.searchParams.get("em_cash_mode") === "subscription" ? "subscription" : null;
	const redirectTo = stripCheckoutParams(url);
	if (!isCheckoutSessionId(sessionId)) {
		return { finalized: false, cookies: [], redirectTo, error: RETURN_LINK_INVALID };
	}
	try {
		const result = await invokeCheckoutFinalize(input.request, sessionId, mode);
		return {
			finalized: result.finalized === true,
			cookies: result.cookies ?? [],
			redirectTo,
			...(result.error ? { error: result.error } : {}),
		};
	} catch (error) {
		return {
			finalized: false,
			cookies: [],
			redirectTo,
			error: checkoutFailureMessage(error),
		};
	}
}

export { isSameSitePost };

/** Mount as a POST endpoint for the membership components' native HTML forms. */
export async function membershipCheckoutForm(request: Request): Promise<Response> {
	const headers = new Headers({ "Cache-Control": "private, no-store", "Referrer-Policy": "same-origin", "Content-Type": "text/plain; charset=utf-8" });
	if (request.method !== "POST") {
		headers.set("Allow", "POST");
		return new Response("Submit a membership offer to start Checkout.", { status: 405, headers });
	}
	if (!isSameSitePost(request)) return new Response("Open the offer on this site and try again.", { status: 403, headers });
	if (!request.headers.get("content-type")?.startsWith("application/x-www-form-urlencoded")) {
		return new Response("Submit the checkout form on the offer page.", { status: 415, headers });
	}
	let payload;
	let verificationFrom: string | null = null;
	try {
		const data = await request.formData();
		const from = data.get("verificationFrom");
		if (typeof from === "string" && sanitizeReturnPath(from) === from) verificationFrom = returnPathname(from);
		const value = data.get("checkout");
		if (typeof value !== "string" || value.length > 4096) throw new Error();
		const quantity = data.get("quantity");
		const code = data.get("promotionCode");
		payload = checkoutInputSchema.parse({
			...JSON.parse(value),
			...(typeof code === "string" && code.trim() ? { promotionCode: code } : {}),
			...(typeof quantity === "string" ? { quantity: Number(quantity) } : {}),
		});
		if (payload.action !== "create") throw new Error();
	} catch {
		return new Response("Choose a valid offer and try again.", { status: 400, headers });
	}
	try {
		const result = await invokeRoute<CheckoutRouteOutput>(request, "checkout", payload, "Unable to open Checkout.");
		let location = result.redirectUrl ?? result.verificationUrl ?? result.managementUrl;
		if (result.verificationRequired && result.verificationUrl && verificationFrom) {
			const verify = new URL(result.verificationUrl, request.url);
			verify.searchParams.set("from", verificationFrom);
			location = verify.pathname + verify.search;
		}
		if (location) {
			headers.set("Location", location);
			return new Response(null, { status: 303, headers });
		}
		return new Response(result.error ?? "Checkout is unavailable. Return to the offer and try again.", { status: result.enabled ? 409 : 503, headers });
	} catch {
		return new Response("Checkout is unavailable. Return to the offer and try again.", { status: 503, headers });
	}
}

/**
 * The anonymous reader cookie to set when this request has none. A Stripe
 * Checkout started from this browser stores the cookie's value, and the
 * return link signs in only a browser that still holds it. Gated entry
 * pages get the cookie from `resolveEntryAccess`; call this on any other
 * page a reader can buy from, such as a membership page.
 */
export function ensureReaderCookie(request: Request): CookieInstruction | null {
	if (readerIdFrom(request)) return null;
	return readerCookie(crypto.randomUUID(), requestUsesSecureTransport(request));
}

export type MembershipStatus = MembershipRouteOutput;

/**
 * The live memberships of the reader making this request, read from the Em
 * Cash session cookie. It never includes an email address or Stripe ID.
 * The answer is per reader: set `Cache-Control: private, no-store` on any
 * page that renders differently because of it.
 */
export async function getMembershipStatus(request: Request): Promise<MembershipStatus> {
	return invokeRoute<MembershipRouteOutput>(
		request,
		"membership",
		undefined,
		"Failed to read EmDash Memberships membership status",
	);
}

/** The verified reader's named capabilities. Pages using this response must be private and uncached. */
export async function getReaderCapabilities(request: Request) {
	return invokeRoute<import("./lib/services/named-capabilities.js").ReaderCapabilities>(
		request, "capabilities", undefined, "Failed to read membership capabilities",
	);
}

export async function hasMembershipCapability(request: Request, name: string): Promise<boolean> {
	return (await getReaderCapabilities(request)).capabilities.includes(name);
}

export type MemberOnlyAccess = { allowed: boolean; message: string | null };

/**
 * Whether the reader making this request may use a members-only feature
 * gated by a named capability (Memberships -> Named entitlements), and what
 * to tell them when they may not. Built for gating a comment form and list
 * together (see README.md > "Comments for members only"), but the check
 * itself is generic: any named capability works.
 *
 * This is a thin helper, not a new access decision: it calls
 * hasMembershipCapability() for the grant and getMembershipStatus() only to
 * choose which of two messages to show, so a page does not have to spell
 * out both calls and both messages itself. Pages using it must still send
 * `Cache-Control: private, no-store`, like any other reader-specific check.
 *
 * UI convenience, not a data-layer gate: this governs only the themed page
 * built around it. EmDash's own `/_emdash/api/comments/:collection/:id`
 * (GET to list, POST to submit) is public and carries no Memberships hook,
 * so it stays reachable by anyone who knows or guesses the collection and
 * content ID, whatever this check decides -- the same disclosed limitation
 * decision 17 records for search (docs/SECURITY_BOUNDARIES.md > "Search and
 * gated collections"). Do not rely on this for comments that must actually
 * stay private; see README.md > "Comments for members only" before use.
 */
export async function memberOnlyAccess(request: Request, capability: string): Promise<MemberOnlyAccess> {
	if (await hasMembershipCapability(request, capability)) return { allowed: true, message: null };
	const status = await getMembershipStatus(request);
	return {
		allowed: false,
		message: status.signedIn
			? "Your membership does not include this. See /membership to find a plan that does."
			: "Sign in with a membership that includes this to continue.",
	};
}

/** Membership plans that can be bought from a plan button, for a membership page. */
export async function listMembershipPlans(request: Request): Promise<MembershipPlan[]> {
	const result = await invokeRoute<PlansRouteOutput>(
		request,
		"plans",
		undefined,
		"Failed to list EmDash Memberships membership plans",
	);
	return result.plans;
}

export async function memberProfile(request: Request, values?: Record<string, unknown>, revision?: string | null) {
	return invokeRoute<{ verified: boolean; questions: import("./lib/member-tools/profile.js").Question[];
		answers: import("./lib/member-tools/profile.js").Answers; revision: string | null }>(
		request, "member-profile", { action: values ? "save" : "read", values, revision }, "Could not load member profile",
	);
}

export function profileFormValues(form: FormData) {
	const entries: Record<string, string | string[]> = {};
	form.forEach((_value, key) => {
		if (!key.startsWith("profile_")) return;
		const values = form.getAll(key).map(String);
		entries[key.slice(8)] = values.length > 1 ? values : values[0] ?? "";
	});
	return entries;
}

export async function billingChangeOptions(request: Request) {
	return invokeRoute<{ memberships: import("./lib/services/retention-policy.js").ReaderBillingMembership[] }>(
		request, "billing-changes", { action: "list" }, "Could not load billing changes",
	);
}

export async function submitBillingChange(request: Request, form: FormData): Promise<{ message: string }> {
	if (request.method !== "POST" || !isSameSitePost(request)) return { message: "Change membership billing from your account on this site." };
	const field = (key: string) => typeof form.get(key) === "string" ? String(form.get(key)) : undefined;
	try {
		const selectedPlan: unknown = field("plan") ? JSON.parse(field("plan")!) : null;
		const plan = Array.isArray(selectedPlan) && selectedPlan.length === 3 ? selectedPlan : [];
		const input = field("choice") === "withdraw" ? { action: "withdraw", membershipKey: field("membershipKey"), id: field("changeId") } : {
			action: "change", membershipKey: field("membershipKey"), requestId: field("requestId"), choice: field("choice"), reasonId: field("reasonId") || undefined,
			...(plan.length ? { ruleId: plan[0], interval: plan[1], quote: plan[2] } : { quote: field("quote") }),
		};
		return await invokeRoute<{ message: string }>(request, "billing-changes", input, "Could not confirm the membership change.");
	} catch (error) {
		const safe = error instanceof RouteFailure && ["BILLING_CHANGE", "CONFLICT", "NOT_FOUND", "FORBIDDEN", "RATE_LIMITED"].includes(error.code ?? "");
		return { message: safe ? error.message : "The change could not be confirmed. Check your recent requests before trying again." };
	}
}

export async function membershipOfferPreference(request: Request, enabled?: boolean) {
	return invokeRoute<{ available: boolean; enabled: boolean }>(
		request, "membership-offers-preference", { enabled }, "Could not load membership offer preferences",
	);
}

export async function mailingPreference(request: Request, enabled?: boolean) {
	return invokeRoute<{ available: boolean; enabled: boolean; pending?: boolean; confirming?: boolean; withdrawnAtProvider?: boolean }>(
		request, "mailing-preference", { enabled }, "Could not load newsletter preferences",
	);
}

/** What `requestSignInLink` reports. `message` is safe to show the reader. */
export interface SignInLinkRequestResult {
	/**
	 * True when the request was accepted. It does not mean the address is
	 * known: the answer is the same either way, and a link is mailed only to
	 * a known address. False when the address is not an address, email is not
	 * set up on this site, or too many requests came from this browser.
	 */
	ok: boolean;
	message: string;
}

export async function signInChallengeSiteKey(): Promise<string | null> {
	try {
		const saved = await getPluginSetting<string>(EM_CASH_PLUGIN_ID, "turnstileSiteKey");
		if (saved) return saved;
	} catch {
		// Isolated component renderers have no EmDash database. An environment
		// setup still has a public key; the sign-in handler verifies every request.
	}
	return getEmCashConfig().turnstileSiteKey || null;
}

/**
 * The site's own default reader locale (EM_CASH_READER_LOCALE, default
 * "en"), for `resolveReaderLocale()` when a request carries no EmDash/Astro
 * i18n locale and no component overrides it.
 */
export function readerDefaultLocale(): string {
	return getEmCashConfig().readerLocale;
}

export {
	formatReaderDate,
	formatReaderDateTime,
	formatReaderMoney,
	interpolate,
	readerLocales,
	readerMessages,
	resolveReaderLocale,
	READER_LOCALES,
	type ReaderLocale,
	type ReaderMessages,
} from "./lib/ui/locale/index.js";

/**
 * Asks for a sign-in link to be mailed to `email`. Typing an address grants
 * nothing: the reader must open the link from that mailbox. `returnPath` is
 * where they go after signing in; it is reduced to a path on this site.
 * Render `message` as it is. It never says whether the address is known.
 */
export async function requestSignInLink(input: {
	website?: string;
	humanToken?: string;
	request: Request;
	email: string;
	/** New buyers also prove their mailbox before they may start Checkout. */
	purpose?: "signin" | "purchase" | "signup";
	answers?: Record<string, unknown>;
	returnPath?: string | null;
	origin?: ContentLocator;
}): Promise<SignInLinkRequestResult> {
	try {
		const result = await invokeRoute<SignInRouteOutput>(
			input.request,
			"signin",
			{
				...(input.purpose === "signup" && input.answers ? { answers: input.answers } : {}),
				action: input.purpose === "purchase" ? "request-purchase" : input.purpose === "signup" ? "request-signup" : "request",
				email: typeof input.email === "string" ? input.email : "",
				...(input.website ? { website: input.website } : {}),
				...(input.humanToken ? { humanToken: input.humanToken } : {}),
				...(input.purpose === "signup" && input.origin ? { origin: input.origin } : {}),
				...(input.returnPath ? { returnPath: returnPathname(input.returnPath) } : {}),
			},
			"Failed to request an EmDash Memberships sign-in link",
		);
		return { ok: result.ok, message: result.message };
	} catch (error) {
		return { ok: false, message: signInFailureMessage(error, SIGNIN_EMAIL_INVALID) };
	}
}

/** What `completeSignIn` reports. */
export interface SignInResult {
	ok: boolean;
	/** Safe to show the reader. One fixed message for every link that does not work. */
	message: string;
	/** Set every one on the response. Empty unless `ok`. */
	cookies: CookieInstruction[];
	/** Where to send the reader now: a path on this site. Null unless `ok`. */
	returnPath: string | null;
}

/**
 * Completes sign-in with the token from an emailed link. Call it only from a
 * POST (a button on the sign-in page), never on a GET: mail scanners open
 * links, and loading the page must not use the link up. On success, set the
 * cookies and redirect to `returnPath`.
 */
export async function completeSignIn(input: {
	request: Request;
	token: string;
}): Promise<SignInResult> {
	try {
		const result = await invokeRoute<SignInRouteOutput>(
			input.request,
			"signin",
			{ action: "complete", token: typeof input.token === "string" ? input.token : "" },
			"Failed to complete EmDash Memberships sign-in",
		);
		return {
			ok: result.ok,
			message: result.message,
			cookies: result.ok ? (result.cookies ?? []) : [],
			returnPath: result.ok ? returnPathname(result.returnPath ?? "/") : null,
		};
	} catch (error) {
		return {
			ok: false,
			message: signInFailureMessage(error, SIGNIN_LINK_INVALID),
			cookies: [],
			returnPath: null,
		};
	}
}

/** What `signOut` reports. */
export interface SignOutResult {
	ok: boolean;
	message: string;
	/** Clears the session cookie. Set it on the response even when `ok` is false. */
	cookies: CookieInstruction[];
}

/**
 * Signs this browser out: the session its cookie points at is deleted, and
 * the returned cookie clears it. Call it from a POST.
 */
export async function signOut(request: Request): Promise<SignOutResult> {
	try {
		const result = await invokeRoute<SignInRouteOutput>(
			request,
			"signin",
			{ action: "signout" },
			"Failed to sign out of EmDash Memberships",
		);
		return { ok: result.ok, message: result.message, cookies: result.cookies ?? [] };
	} catch {
		return {
			ok: false,
			message: SIGNIN_FAILED,
			cookies: [clearedSessionCookie(requestUsesSecureTransport(request))],
		};
	}
}

/** What `signOutOtherSessions` reports. */
export interface SignOutOtherSessionsResult {
	ok: boolean;
	/** Safe to show the reader. Never says how many devices, if any, were signed out. */
	message: string;
	/**
	 * Set only on success: a fresh session cookie for this browser, so it
	 * keeps working after every other session for the reader is revoked.
	 */
	cookies: CookieInstruction[];
}

/**
 * "Sign out of my other devices": revokes every other session holding any
 * subject this browser's own session holds, and keeps this browser signed
 * in under a new session. Call it from a POST, from a signed-in reader.
 * Rate limited like the rest of the `signin` route.
 */
export async function signOutOtherSessions(request: Request): Promise<SignOutOtherSessionsResult> {
	try {
		const result = await invokeRoute<SignInRouteOutput>(
			request,
			"signin",
			{ action: "signout-others" },
			"Failed to sign out other devices",
		);
		return { ok: result.ok, message: result.message, cookies: result.ok ? (result.cookies ?? []) : [] };
	} catch (error) {
		return { ok: false, message: signInFailureMessage(error, SIGNIN_FAILED), cookies: [] };
	}
}

/**
 * What to tell a reader when the sign-in route did not answer normally. The
 * rate limit's own wording is passed on; a refused input gets the message
 * for that input; anything else gets a fixed line, because it may carry
 * detail meant for the owner's log.
 */
function signInFailureMessage(error: unknown, onInvalidInput: string): string {
	if (error instanceof RouteFailure) {
		if (error.code === "RATE_LIMITED") return error.message;
		if (error.code === "VALIDATION_ERROR") return onInvalidInput;
	}
	return SIGNIN_FAILED;
}


export type { PrivateDownloadStorage } from "./lib/services/downloads.js";

/** Supply a dedicated private R2 binding. Never use the public media bucket. */
export function privateR2Storage(bucket: {
	get(key: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
}): import("./lib/services/downloads.js").PrivateDownloadStorage {
	return { get: (key) => bucket.get(key) };
}

async function downloadContext() {
	const [{ PluginStorageRepository, OptionsRepository }, { createRepositories }, { emCashStorage }] = await Promise.all([
		import("emdash"),
		import("./lib/repositories/index.js"),
		import("./lib/services/plugin.js"),
	]);
	const db = await getDb();
	const kv = siteState(new OptionsRepository(db));
	const collection = <T,>(name: keyof typeof emCashStorage) =>
		new PluginStorageRepository<T>(db, EM_CASH_PLUGIN_ID, name, emCashStorage[name].indexes);
	const repositories = createRepositories({
		kv,
		storage: {
			entitlements: collection("entitlements"), rules: collection("rules"), readers: collection("readers"),
			analytics_events: collection("analytics_events"), subscriptions: collection("subscriptions"),
			import_chunks: collection("import_chunks"), lifecycle_jobs: collection("lifecycle_jobs"),
			retention_changes: collection("retention_changes"),
			member_events: collection("member_events"), member_event_deliveries: collection("member_event_deliveries"),
		},
	});
	return { repositories, kv };
}

export type { ReaderDownload } from "./lib/services/downloads.js";

/** Only safe metadata and the verified reader's own allowance are returned. */
export async function listMembershipDownloads(request: Request) {
	const [{ repositories, kv }, { readerDownloads }] = await Promise.all([downloadContext(), import("./lib/services/downloads.js")]);
	return readerDownloads(repositories, kv, request);
}

/** Server-only download endpoint. The form supplies an ID and retry UUID; the server loads its definition. */
export async function serveMembershipDownload(input: {
	request: Request;
	id: string;
	requestId: string;
	storage: import("./lib/services/downloads.js").PrivateDownloadStorage;
}): Promise<Response> {
	try {
		const [{ repositories, kv }, { serveDownload }] = await Promise.all([downloadContext(), import("./lib/services/downloads.js")]);
		return await serveDownload({ ...input, repositories, kv });
	} catch {
		return new Response("Download unavailable. Try again shortly.", {
			status: 503, headers: { "cache-control": "private, no-store", "vary": "Cookie" },
		});
	}
}
