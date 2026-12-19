import { checkoutStripePrice, type MembershipStripePrice } from "./stripe-prices.js";
import type Stripe from "stripe";
import { stripeRecurringAmount } from "./stripe-recurring-amount.js";
import { sha256Hex } from "../rate-limit.js";

import { getCurrencyConfigurationError, toMinorUnits } from "../money.js";
import { subscriptionPriceFor } from "../subscription-plans.js";
import {
	subscriptionIntervals,
	subscriptionStatuses,
	type EmCashConfig,
	type RuleRecord,
	type SubscriptionInterval,
	type SubscriptionStatus,
	type TrustedCheckoutContent,
} from "../types.js";
import {
	buildContentReturnUrl,
	classifyStripeSecretKeyMode,
	describeStripeCheckoutCreateError,
	getStripeClient,
	getStripeSecretKeyConfigurationError,
	normalizeBaseUrl,
	resolveCheckoutBaseUrl,
	resolveCheckoutReturnTarget,
	safeStripeMessage,
	termsCheckoutParams,
} from "./stripe.js";

/**
 * Every Stripe call that subscriptions need lives in this file and returns
 * plain data. Services never see a Stripe SDK object, so the SDK can be
 * swapped for direct REST calls (needed for the sandboxed registry edition)
 * without touching them.
 */

/** What EmDash Memberships needs to know about a Stripe subscription. */
export interface StripeSubscriptionSnapshot {
	quantity?: number;
	priceId?: string;
	productId?: string;
	itemId?: string;
	invoicePaid?: boolean;
	pendingUpdate?: boolean;
	id: string;
	status: SubscriptionStatus;
	customerId: string | null;
	email: string | null;
	/** End of Stripe's current billing period. */
	currentPeriodEnd: string | null;
	/**
	 * True when Stripe will end the subscription when the current period
	 * ends: `cancel_at_period_end`, or a `cancel_at` no later than the end of
	 * the current period.
	 */
	cancelAtPeriodEnd: boolean;
	endedAt: string | null;
	interval: SubscriptionInterval | null;
	/**
	 * How many intervals one billing period spans: 3 with a monthly interval
	 * bills every three months. Null when Stripe sent something that is not
	 * a positive whole number. EmDash Memberships only creates subscriptions with a
	 * count of 1, and refuses to track any other.
	 */
	intervalCount: number | null;
	/** Price per interval in the currency's smallest unit. */
	unitAmount: number | null;
	currency: string | null;
	livemode: boolean;
	/**
	 * True when the most recent invoice has been paid and it bills the
	 * current period. A paid invoice for an earlier period does not count:
	 * Stripe can move the period forward without invoicing (resetting the
	 * billing cycle anchor without proration does, in flexible billing mode).
	 */
	latestInvoicePaid: boolean;
	/** Amount paid for the current period, in minor units and the subscription's currency. */
	latestInvoiceAmountPaid?: number | null;
	positiveInvoicePaidAt?: string | null;
	/** Price for a whole period, including quantity and recurring discounts. */
	recurringAmountMinor?: number | null;
	trialStartedAt?: string | null;
	trialEndsAt?: string | null;
	/** Confirmed service period for an adopted membership that ended before sync. */
	canceledPayment?: { paidThrough: string | null; requiresReview: boolean; reviewUntil?: string | null; reviewKey?: string };
	metadata: Record<string, string>;
	/** Shapes a simple fixed-price membership cannot represent safely. Always populated by the adapter. */
	unsupportedFeatures?: string[];
	/*
	 * Read only for membership emails. Optional so a snapshot built without
	 * them (older callers, tests) still type-checks; missing means unknown.
	 */
	/** When Stripe created the subscription. */
	createdAt?: string | null;
	/** The Stripe customer's name, as Stripe holds it. */
	customerName?: string | null;
	/** The ID of the subscription's most recent invoice. */
	latestInvoiceId?: string | null;
	/** When a scheduled cancellation takes effect (`cancel_at`). */
	cancelAt?: string | null;
	/**
	 * Why Stripe ended or will end it (`cancellation_details.reason`):
	 * `cancellation_requested`, `payment_failed` or `payment_disputed`.
	 */
	cancellationReason?: string | null;
}

function isoFromUnix(value: unknown): string | null {
	return typeof value === "number" && Number.isFinite(value)
		? new Date(value * 1000).toISOString()
		: null;
}

/**
 * For fields only the emails read. A number outside JavaScript's date range
 * gives null instead of throwing, so it can never stop an access update.
 */
function optionalIsoFromUnix(value: unknown): string | null {
	if (typeof value !== "number" || !Number.isFinite(value)) return null;
	const date = new Date(value * 1000);
	return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function stripeObjectId(value: unknown): string | null {
	const id = typeof value === "string" ? value : asRecord(value)?.id;
	return typeof id === "string" && id ? id : null;
}

function parseStatus(value: unknown): SubscriptionStatus {
	return (subscriptionStatuses as readonly string[]).includes(String(value))
		? (value as SubscriptionStatus)
		: "incomplete";
}

function parseInterval(value: unknown): SubscriptionInterval | null {
	return (subscriptionIntervals as readonly string[]).includes(String(value))
		? (value as SubscriptionInterval)
		: null;
}

/**
 * Stripe always sends `interval_count` on a recurring price, and 1 is its
 * default, so a price without the field bills once per interval. Anything
 * present that is not a positive whole number is unreadable.
 */
function parseIntervalCount(value: unknown): number | null {
	if (value === undefined) return 1;
	return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : null;
}

/**
 * Reads a subscription defensively. Newer Stripe API versions keep the
 * billing period on the subscription item; older ones keep it on the
 * subscription. Both shapes are accepted.
 */
export function toSubscriptionSnapshot(subscription: unknown): StripeSubscriptionSnapshot | null {
	const record = asRecord(subscription);
	if (!record || typeof record.id !== "string") return null;

	const items = asRecord(record.items);
	const firstItem = Array.isArray(items?.data) ? asRecord(items.data[0]) : null;
	const price = asRecord(firstItem?.price);
	const recurring = asRecord(price?.recurring);
	const customer = record.customer;
	const customerRecord = asRecord(customer);
	const latestInvoice = asRecord(record.latest_invoice);
	const metadata: Record<string, string> = {};
	for (const [key, value] of Object.entries(asRecord(record.metadata) ?? {})) {
		if (typeof value === "string") metadata[key] = value;
	}

	const periodEndUnix =
		typeof firstItem?.current_period_end === "number"
			? firstItem.current_period_end
			: record.current_period_end;
	const unsupportedFeatures: string[] = [];
	if (!Array.isArray(items?.data) || items.data.length !== 1 || items.has_more === true) unsupportedFeatures.push("multiple_items");
	if (firstItem?.quantity !== undefined && firstItem.quantity !== 1) unsupportedFeatures.push("quantity");
	if (record.pause_collection != null) unsupportedFeatures.push("paused_collection");
	if (record.schedule != null) unsupportedFeatures.push("schedule");
	if (record.discount != null || (Array.isArray(record.discounts) && record.discounts.length > 0) ||
		(Array.isArray(firstItem?.discounts) && firstItem.discounts.length > 0)) unsupportedFeatures.push("discount");
	if (record.collection_method != null && record.collection_method !== "charge_automatically") unsupportedFeatures.push("non_automatic_collection");
	if (recurring?.usage_type === "metered") unsupportedFeatures.push("metered_price");
	if (price?.billing_scheme === "tiered") unsupportedFeatures.push("tiered_price");
	if (asRecord(record.automatic_tax)?.enabled === true ||
		(Array.isArray(record.default_tax_rates) && record.default_tax_rates.length > 0) ||
		(Array.isArray(firstItem?.tax_rates) && firstItem.tax_rates.length > 0)) unsupportedFeatures.push("tax");
	const currency = typeof price?.currency === "string" ? price.currency.toLowerCase() : null;
	const latestInvoicePaid = latestInvoice?.status === "paid" && invoiceCoversPeriod(latestInvoice, periodEndUnix);
	const amountPaid = latestInvoice?.amount_paid;

	return {
		id: record.id,
		status: parseStatus(record.status),
		customerId:
			typeof customer === "string"
				? customer
				: typeof customerRecord?.id === "string"
					? customerRecord.id
					: null,
		email: typeof customerRecord?.email === "string" ? customerRecord.email : null,
		currentPeriodEnd:
			isoFromUnix(firstItem?.current_period_end) ?? isoFromUnix(record.current_period_end),
		// Stripe's billing portal schedules a cancellation by setting
		// `cancel_at` to the end of the period, leaving `cancel_at_period_end`
		// false (seen in test mode at API version 2026-03-25.dahlia). Either
		// way the subscription ends when this period does.
		cancelAtPeriodEnd:
			record.cancel_at_period_end === true ||
			(typeof record.cancel_at === "number" &&
				typeof periodEndUnix === "number" &&
				record.cancel_at <= periodEndUnix),
		endedAt: isoFromUnix(record.ended_at),
		interval: parseInterval(recurring?.interval),
		intervalCount: parseIntervalCount(recurring?.interval_count),
		quantity: typeof firstItem?.quantity === "number" ? firstItem.quantity : 1,
		priceId: typeof price?.id === "string" ? price.id : undefined,
		productId: stripeObjectId(price?.product) ?? undefined,
		itemId: typeof firstItem?.id === "string" ? firstItem.id : undefined,
		invoicePaid: latestInvoice?.status === "paid",
		pendingUpdate: record.pending_update != null,
		unitAmount: typeof price?.unit_amount === "number" ? price.unit_amount : null,
		currency,
		livemode: record.livemode === true,
		latestInvoicePaid,
		latestInvoiceAmountPaid: latestInvoicePaid && latestInvoice?.currency === currency &&
			typeof amountPaid === "number" && Number.isSafeInteger(amountPaid) && amountPaid >= 0 ? amountPaid : null,
		positiveInvoicePaidAt: latestInvoice?.status === "paid" && typeof latestInvoice.amount_paid === "number" && latestInvoice.amount_paid > 0
			? isoFromUnix(asRecord(latestInvoice.status_transitions)?.paid_at)
			: null,
		metadata,
		trialStartedAt: optionalIsoFromUnix(record.trial_start),
		trialEndsAt: optionalIsoFromUnix(record.trial_end),
		recurringAmountMinor: stripeRecurringAmount(record),
		unsupportedFeatures,
		createdAt: optionalIsoFromUnix(record.created),
		customerName:
			typeof customerRecord?.name === "string" && customerRecord.name.trim()
				? customerRecord.name
				: null,
		latestInvoiceId:
			typeof record.latest_invoice === "string"
				? record.latest_invoice
				: typeof latestInvoice?.id === "string"
					? latestInvoice.id
					: null,
		cancelAt: optionalIsoFromUnix(record.cancel_at),
		cancellationReason: (() => {
			const reason = asRecord(record.cancellation_details)?.reason;
			return typeof reason === "string" ? reason : null;
		})(),
	};
}

/**
 * Whether a paid invoice pays for the period ending at `currentPeriodEnd`:
 * one of its lines must run to the end of that period. An invoice without
 * readable lines (an older or trimmed object) is taken at its word, as
 * before. EmDash Memberships subscriptions have one item, so Stripe's first page of
 * lines holds every line.
 */
function invoiceCoversPeriod(invoice: Record<string, unknown>, currentPeriodEnd: unknown): boolean {
	if (typeof currentPeriodEnd !== "number") return true;
	const lines = asRecord(invoice.lines);
	if (!Array.isArray(lines?.data) || lines.data.length === 0) return true;
	const ends = lines.data
		.map((line) => asRecord(asRecord(line)?.period)?.end)
		.filter((end): end is number => typeof end === "number");
	if (ends.length === 0) return true;
	return Math.max(...ends) >= currentPeriodEnd;
}

function livemodeMismatch(config: EmCashConfig, livemode: boolean): boolean {
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	return (mode === "test" && livemode) || (mode === "live" && !livemode);
}

export async function createStripeSubscriptionCheckoutSession(input: {
	config: EmCashConfig;
	request: Request;
	/**
	 * The entry checkout started from. Absent for a plan bought from a page
	 * that is not an entry; the session then carries no content fields.
	 */
	content?: TrustedCheckoutContent | null;
	origin?: string;
	rule: RuleRecord;
	interval: SubscriptionInterval;
	quantity?: number;
	readerId?: string | null;
	/** Sanitised again here. Only changes where Stripe returns the reader. */
	returnPath?: string | null;
	/** Only a member subject established by completing an emailed link may supply this. */
	verifiedEmailKey?: string;
	/** Durable attempt inputs; never accepted from the browser. */
	idempotencyKey?: string;
	expiresAt?: number;
	prepareOnly?: boolean;
	preparedParams?: Stripe.Checkout.SessionCreateParams;
}): Promise<{ enabled: boolean; redirectUrl?: string; sessionId?: string; error?: string; params?: Stripe.Checkout.SessionCreateParams; stripePrice?: MembershipStripePrice; priceUnavailable?: boolean }> {
	const stripeConfigError = getStripeSecretKeyConfigurationError(input.config.stripeSecretKey);
	if (stripeConfigError) return { enabled: false, error: stripeConfigError };
	const stripe = getStripeClient(input.config);
	if (!stripe) return { enabled: false, error: "Stripe is not configured" };
	// An unsupported code must never become a subscription in another currency.
	const currencyError = getCurrencyConfigurationError(input.config);
	if (currencyError) return { enabled: true, error: currencyError };

	const priceUsd = subscriptionPriceFor(input.rule, input.interval);
	if (priceUsd === null) {
		return {
			enabled: true,
			error: "This membership does not offer that billing interval.",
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

	const returnTarget = resolveCheckoutReturnTarget({
		baseUrl,
		contentUrl: input.content?.url,
		returnPath: input.returnPath,
	});
	if (!returnTarget) {
		return { enabled: true, error: "Checkout needs a page to return to." };
	}

	const siteOrigin = normalizeBaseUrl(baseUrl).origin;
	const content = input.content;
	const terms = termsCheckoutParams(input.config);
	const metadata: Record<string, string> = {
		...(input.origin ? { checkoutOrigin: input.origin } : {}),
		...(content
			? {
					contentId: content.contentId,
					collection: content.collection,
					entryId: content.entryId,
					slug: content.slug,
				}
			: {}),
		ruleId: input.rule.id,
		ruleModel: input.rule.model,
		ruleScopeType: input.rule.scopeType,
		ruleScopeKey: input.rule.scopeKey,
		interval: input.interval,
		priceUsd: String(priceUsd),
		...(input.verifiedEmailKey ? { verifiedEmailKey: input.verifiedEmailKey } : {}),
		...(input.rule.teamSeatsMax ? { teamSeatsMax: String(input.rule.teamSeatsMax), teamQuantity: String(input.quantity ?? 1), teamDomain: input.rule.teamDomain ?? "" } : {}),
		...terms.metadata,
	};
	const trialDays =
		typeof input.rule.trialDays === "number" && input.rule.trialDays > 0
			? Math.floor(input.rule.trialDays)
			: null;

	let price: MembershipStripePrice | undefined;
	if (!input.preparedParams) {
		try {
			price = await checkoutStripePrice(stripe, input.rule, input.interval,
				classifyStripeSecretKeyMode(input.config.stripeSecretKey) as "test" | "live", input.config.currency);
		} catch (error) {
			return { enabled: true, error: describeStripeCheckoutCreateError(error) };
		}
	}
	const params: Stripe.Checkout.SessionCreateParams = input.preparedParams ?? {
			mode: "subscription",
			...(price ? { currency: price.currency, adaptive_pricing: { enabled: false } } : {}),
			...(input.verifiedEmailKey ? { customer_email: input.verifiedEmailKey } : {}),
			...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
			// No `customer` is passed, on purpose. A customer reached through a
			// sign-in email is for reading only: anyone can create a Stripe
			// customer under someone else's email by buying something, and whoever
			// did holds a session for it, so they would get anything bought under
			// it later. Every new checkout therefore gets a customer of its own
			// (Stripe creates one for every subscription Checkout).
			// Never pass a customer found by email, or one read from the session.
			allow_promotion_codes: input.config.stripeAllowPromotionCodes,
			billing_address_collection: "auto",
			...(terms.consentCollection ? { consent_collection: terms.consentCollection } : {}),
			...(terms.customText ? { custom_text: terms.customText } : {}),
			...(input.readerId ? { client_reference_id: input.readerId } : {}),
			line_items: [price ? { price: price.id, quantity: input.quantity ?? 1 } : {
					price_data: {
						currency: input.config.currency,
						unit_amount: toMinorUnits(priceUsd),
						recurring: { interval: input.interval },
						product_data: {
							// The plan's own name when it has one, so the reader sees what
							// they chose on Stripe's page and receipt. It is the owner's
							// plain text, already cleaned and capped at 80 characters.
							name:
								input.rule.name ??
								(input.interval === "year"
									? "Yearly membership"
									: "Monthly membership"),
							description: `Membership access for ${siteOrigin}`,
						},
					},
					quantity: input.quantity ?? 1,
				},
			],
			subscription_data: {
				metadata,
				...(trialDays ? { trial_period_days: trialDays } : {}),
			},
			success_url: buildContentReturnUrl({
				baseUrl,
				contentUrl: returnTarget,
				params: {
					em_cash_checkout: "success",
					em_cash_mode: "subscription",
					session_id: "{CHECKOUT_SESSION_ID}",
				},
			}),
			cancel_url: buildContentReturnUrl({
				baseUrl,
				contentUrl: returnTarget,
				params: { em_cash_checkout: "cancelled" },
			}),
			metadata,
	};
	if (input.prepareOnly) return { enabled: true, params, ...(price ? { stripePrice: price } : {}) };
	let session: Stripe.Checkout.Session;
	try {
		session = await stripe.checkout.sessions.create(params, input.idempotencyKey
			? { idempotencyKey: input.idempotencyKey }
			: undefined);
	} catch (error) {
		const failure = error as { type?: string; statusCode?: number; param?: string } | null;
		// If Stripe specifically rejects this price before creating a session, a
		// replacement can start a fresh sale. Timeouts retain the original claim.
		if (params.line_items?.[0]?.price && failure?.type === "StripeInvalidRequestError" &&
			(failure.statusCode === 400 || failure.statusCode === 404) && failure.param === "line_items[0][price]") {
			return { enabled: true, priceUnavailable: true, error: "Stripe rejected this price. Ask the site owner to restore it or import a replacement, then retry." };
		}
		return {
			enabled: true,
			error: describeStripeCheckoutCreateError(error, {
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

/** Read-only lifecycle check before reusing or retiring a durable checkout claim. */
export async function inspectPendingSubscriptionCheckout(input: {
	config: EmCashConfig;
	sessionId: string;
}): Promise<{
	status: "open" | "complete" | "expired" | null;
	url: string | null;
	subscriptionId: string | null;
}> {
	const stripe = getStripeClient(input.config);
	if (!stripe) throw new Error("Stripe is not configured.");
	const session = await stripe.checkout.sessions.retrieve(input.sessionId);
	if (session.mode !== "subscription" || livemodeMismatch(input.config, session.livemode)) {
		throw new Error("The pending checkout does not match this site's Stripe configuration.");
	}
	return {
		status: session.status,
		url: session.url,
		subscriptionId: typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null,
	};
}

/** The processor-side session binding used to authenticate a durable sold offer. */
export interface SubscriptionCheckoutPurchaseBinding {
	id: string;
	mode: string | null;
	status: string | null;
	paymentStatus: string;
	livemode: boolean;
	subscriptionId: string | null;
	customerId: string | null;
	clientReferenceId: string | null;
	metadata: Record<string, string>;
	expiresAt: number;
	allowPromotionCodes: boolean;
	/** Each applied Checkout discount's promotion code, if it has one. */
	promotionCodeIds: (string | null)[];
	currency: string | null;
	amountSubtotal: number | null;
	amountTotal: number | null;
	amountDiscount: number | null;
	amountTax: number | null;
	amountShipping: number;
	invoiceId: string | null;
}

/** Read only; a subscription filter recovers the session when the original SDK response was lost. */
export async function readSubscriptionCheckoutPurchaseBinding(input: {
	config: EmCashConfig;
	sessionId: string | null;
	subscriptionId: string;
}): Promise<SubscriptionCheckoutPurchaseBinding | null> {
	const stripe = getStripeClient(input.config);
	if (!stripe) throw new Error("Stripe is not configured.");
	let session: Stripe.Checkout.Session;
	if (input.sessionId) session = await stripe.checkout.sessions.retrieve(input.sessionId);
	else {
		const sessions = await stripe.checkout.sessions.list({ subscription: input.subscriptionId, limit: 2 });
		if (sessions.has_more || sessions.data.length !== 1) return null;
		session = sessions.data[0]!;
	}
	return {
		id: session.id,
		mode: session.mode,
		status: session.status,
		paymentStatus: session.payment_status,
		livemode: session.livemode,
		subscriptionId: typeof session.subscription === "string" ? session.subscription : session.subscription?.id ?? null,
		customerId: typeof session.customer === "string" ? session.customer : session.customer?.id ?? null,
		clientReferenceId: session.client_reference_id,
		metadata: session.metadata ?? {},
		expiresAt: session.expires_at,
		allowPromotionCodes: session.allow_promotion_codes === true,
		promotionCodeIds: (session.discounts ?? []).map((discount) => stripeObjectId(discount.promotion_code)),
		currency: session.currency ?? null,
		amountSubtotal: session.amount_subtotal ?? null,
		amountTotal: session.amount_total ?? null,
		amountDiscount: session.total_details?.amount_discount ?? null,
		amountTax: session.total_details?.amount_tax ?? null,
		amountShipping: session.total_details?.amount_shipping ?? 0,
		invoiceId: stripeObjectId(session.invoice),
	};
}

/** Read the invoice created by the sold Checkout, which may predate the latest renewal. */
export async function readSubscriptionCheckoutInvoice(config: EmCashConfig, invoiceId: string) {
	const stripe = getStripeClient(config);
	if (!stripe) throw new Error("Stripe is not configured.");
	const invoice = await stripe.invoices.retrieve(invoiceId, { expand: ["total_discount_amounts.discount"] });
	return {
		id: invoice.id,
		customerId: stripeObjectId(invoice.customer),
		subscriptionId: subscriptionIdFromInvoice(invoice),
		livemode: invoice.livemode,
		currency: invoice.currency,
		billingReason: invoice.billing_reason,
		status: invoice.status,
		subtotal: invoice.subtotal,
		total: invoice.total,
		amountDue: invoice.amount_due,
		amountPaid: invoice.amount_paid,
		amountRemaining: invoice.amount_remaining,
		paidAt: optionalIsoFromUnix(invoice.status_transitions?.paid_at),
		discounts: (invoice.total_discount_amounts ?? []).map(({ amount, discount }) => ({
			amount,
			promotionCodeId: stripeObjectId(asRecord(discount)?.promotion_code),
		})),
	};
}

/**
 * A cancellation can shorten the current item period or create a final invoice.
 * Read the most recent paid invoice and its actual payment. Only a full,
 * single-item renewal with an unrefunded charge proves a new paid end here.
 */
async function readCanceledPayment(stripe: Stripe, subscription: Stripe.Subscription, snapshot: StripeSubscriptionSnapshot) {
	let reviewUntil = snapshot.currentPeriodEnd;
	const review = async (...evidence: unknown[]) => ({
		paidThrough: null, requiresReview: true, reviewUntil,
		reviewKey: await sha256Hex(JSON.stringify([snapshot.id, snapshot.latestInvoiceId, reviewUntil, ...evidence])),
	});
	const item = subscription.items.data[0];
	if (!item || !snapshot.customerId || snapshot.unsupportedFeatures?.length) return review("unsupported", snapshot.unsupportedFeatures);
	const invoices = await stripe.invoices.list({
		subscription: snapshot.id, customer: snapshot.customerId, status: "paid", limit: 1,
	});
	const invoice = invoices.data[0];
	if (!invoice) return { paidThrough: null, requiresReview: false };
	const ends = invoice.lines.data.map((line) => optionalIsoFromUnix(line.period?.end)).filter((end): end is string => end !== null);
	reviewUntil = invoice.lines.has_more || !ends.length ? null : [reviewUntil ?? "", ...ends].sort().at(-1)!;
	const line = invoice.lines.data[0];
	const details = line?.parent?.subscription_item_details;
	if (!invoice.id || invoice.status !== "paid" || invoice.customer !== snapshot.customerId ||
		subscriptionIdFromInvoice(invoice) !== snapshot.id || invoice.livemode !== snapshot.livemode ||
		invoice.currency !== snapshot.currency || invoice.amount_paid !== snapshot.unitAmount ||
		invoice.total !== invoice.amount_paid || invoice.amount_remaining !== 0 ||
		invoice.pre_payment_credit_notes_amount !== 0 || invoice.post_payment_credit_notes_amount !== 0 ||
		invoice.lines.has_more || invoice.lines.data.length !== 1 || !line || !details ||
		details.proration !== false || details.subscription !== snapshot.id || details.subscription_item !== item.id ||
		line.pricing?.price_details?.price !== item.price.id || line.amount !== invoice.amount_paid ||
		line.quantity !== 1 || line.currency !== invoice.currency || !(line.period.start < line.period.end)) {
		return review("invoice", invoice.id, invoice.total, invoice.amount_paid, invoice.pre_payment_credit_notes_amount,
			invoice.post_payment_credit_notes_amount, invoice.lines.data.map((row) => [row.id, row.amount, row.period]));
	}

	const payments = await stripe.invoicePayments.list({
		invoice: invoice.id, status: "paid", limit: 2,
		expand: ["data.payment.payment_intent.latest_charge", "data.payment.charge"],
	});
	const payment = payments.data[0];
	if (payments.has_more || payments.data.length !== 1 || payment?.invoice !== invoice.id ||
		payment.amount_paid !== invoice.amount_paid || payment.currency !== invoice.currency) return review("payments", invoice.id, payments.data.map((row) => row.id));
	const intent = payment.payment.payment_intent;
	const charge = payment.payment.type === "charge" ? payment.payment.charge :
		typeof intent === "object" && intent ? intent.latest_charge : null;
	if (!charge || typeof charge === "string" || charge.customer !== snapshot.customerId ||
		charge.status !== "succeeded" || charge.amount_captured !== invoice.amount_paid ||
		charge.currency !== invoice.currency || charge.amount_refunded !== 0 || charge.disputed !== false) {
		return review("charge", invoice.id, payment.id, typeof charge === "object" && charge ? [charge.id, charge.amount_refunded, charge.disputed] : null);
	}
	const end = optionalIsoFromUnix(line.period.end);
	return end ? { paidThrough: end, requiresReview: false } : review("date", invoice.id);
}

export async function retrieveStripeSubscription(input: {
	config: EmCashConfig;
	subscriptionId: string;
	checkCanceledPayment?: boolean;
}): Promise<{ enabled: boolean; subscription: StripeSubscriptionSnapshot | null; error?: string }> {
	const stripeConfigError = getStripeSecretKeyConfigurationError(input.config.stripeSecretKey);
	if (stripeConfigError) return { enabled: false, subscription: null, error: stripeConfigError };
	const stripe = getStripeClient(input.config);
	if (!stripe) return { enabled: false, subscription: null, error: "Stripe is not configured" };

	const baseFields = ["customer", "latest_invoice"];
	let subscription;
	try {
		subscription = await stripe.subscriptions.retrieve(input.subscriptionId, {
			expand: [...baseFields, "discounts.source.coupon", "items.data.discounts"],
		});
	} catch (error) {
		const code = asRecord(error)?.type;
		if (classifyStripeReadError(error) !== "unauthorized" && code !== "StripeInvalidRequestError") throw error;
		// Expanding a coupon can require additional permissions. Keep the normal
		// billing checks available and report an unobserved price where necessary.
		subscription = await stripe.subscriptions.retrieve(input.subscriptionId, { expand: baseFields });
	}
	const snapshot = toSubscriptionSnapshot(subscription);
	if (!snapshot) {
		return { enabled: true, subscription: null, error: "Stripe returned no subscription." };
	}
	if (livemodeMismatch(input.config, snapshot.livemode)) {
		return {
			enabled: true,
			subscription: null,
			error: "Stripe subscription livemode does not match the configured STRIPE_SECRET_KEY mode.",
		};
	}
	if (input.checkCanceledPayment && snapshot.status === "canceled") {
		try {
			snapshot.canceledPayment = await readCanceledPayment(stripe, subscription, snapshot);
		} catch (error) {
			if (classifyStripeReadError(error) !== "unauthorized") throw error;
			// Still record the cancellation. Staff can resolve the evidence or key permissions.
			snapshot.canceledPayment = { paidThrough: null, requiresReview: true, reviewUntil: null,
				reviewKey: await sha256Hex(JSON.stringify([snapshot.id, snapshot.latestInvoiceId, "permission"])) };
		}
	}
	return { enabled: true, subscription: snapshot };
}

/** Identifies the single account and mode a rehearsal reads. No Connect account override is used. */
export async function retrieveImportStripeAccount(config: EmCashConfig): Promise<{ id: string; mode: "test" | "live" } | null> {
	const stripe = getStripeClient(config);
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if (!stripe || (mode !== "test" && mode !== "live")) return null;
	const account = await stripe.accounts.retrieve();
	return /^acct_[A-Za-z0-9]+$/.test(account.id) ? { id: account.id, mode } : null;
}

export async function retrieveImportStripeCustomer(config: EmCashConfig, id: string): Promise<string | null> {
	const stripe = getStripeClient(config);
	if (!stripe) return null;
	const customer = await stripe.customers.retrieve(id);
	return customer.deleted || customer.id !== id || livemodeMismatch(config, customer.livemode) ? null : customer.id;
}

/**
 * What a failed Stripe read means for a caller that may try again later.
 *
 * - `temporary`: the network, a rate limit or a Stripe server error. The
 *   same request may well work in a minute.
 * - `not_found`: Stripe answered that the object does not exist.
 * - `unauthorized`: the key was refused. Every request will fail the same
 *   way until the owner fixes the key, so it says nothing about the object.
 * - `other`: any other definite answer from Stripe.
 *
 * It reads only the error's type, status and code, never its message.
 */
export type StripeReadFailure = "temporary" | "not_found" | "unauthorized" | "other";

export function classifyStripeReadError(error: unknown): StripeReadFailure {
	const record = asRecord(error);
	const type = typeof record?.type === "string" ? record.type : "";
	const code = typeof record?.code === "string" ? record.code : "";
	const status = typeof record?.statusCode === "number" ? record.statusCode : null;
	if (
		type === "StripeConnectionError" ||
		type === "StripeRateLimitError" ||
		type === "StripeAPIError" ||
		code === "rate_limit" ||
		status === 429 ||
		(status !== null && status >= 500)
	) {
		return "temporary";
	}
	if (type === "StripeAuthenticationError" || type === "StripePermissionError") {
		return "unauthorized";
	}
	if (status === 401 || status === 403) return "unauthorized";
	if (code === "resource_missing" || status === 404) return "not_found";
	if (status === null && !type) return "temporary";
	return "other";
}

/**
 * Looks at a Checkout Session a reader has just returned from and reports
 * which subscription it created. The session must be a completed
 * subscription-mode session in the same mode (test or live) as the key.
 */
export async function inspectStripeSubscriptionCheckout(input: {
	config: EmCashConfig;
	sessionId: string;
}): Promise<{
	enabled: boolean;
	subscriptionId: string | null;
	email: string | null;
	/** When Stripe created the session, as an ISO date. */
	createdAt: string | null;
	/** The reader cookie the checkout started with, if any. */
	clientReferenceId: string | null;
	error?: string;
}> {
	const disabled = (error: string) => ({
		enabled: false,
		subscriptionId: null,
		email: null,
		createdAt: null,
		clientReferenceId: null,
		error,
	});
	const stripeConfigError = getStripeSecretKeyConfigurationError(input.config.stripeSecretKey);
	if (stripeConfigError) return disabled(stripeConfigError);
	const stripe = getStripeClient(input.config);
	if (!stripe) return disabled("Stripe is not configured");

	const session = await stripe.checkout.sessions.retrieve(input.sessionId);
	const email = session.customer_details?.email ?? session.customer_email ?? null;
	const createdAt = isoFromUnix(session.created);
	const clientReferenceId =
		typeof session.client_reference_id === "string" && session.client_reference_id
			? session.client_reference_id
			: null;
	const fail = (error: string) => ({
		enabled: true,
		subscriptionId: null,
		email,
		createdAt,
		clientReferenceId,
		error,
	});

	if (session.mode !== "subscription") {
		return fail("Stripe session must use subscription mode.");
	}
	if (session.status !== "complete") {
		return fail("Stripe session must be complete before finalization.");
	}
	if (livemodeMismatch(input.config, session.livemode === true)) {
		return fail("Stripe session livemode does not match the configured STRIPE_SECRET_KEY mode.");
	}
	if (session.payment_status !== "paid" && session.payment_status !== "no_payment_required") {
		return fail(`Stripe session ${input.sessionId} is not paid`);
	}
	const subscriptionId =
		typeof session.subscription === "string"
			? session.subscription
			: (asRecord(session.subscription)?.id as string | undefined);
	if (!subscriptionId) {
		return fail("Stripe session has no subscription.");
	}
	return { enabled: true, subscriptionId, email, createdAt, clientReferenceId };
}

export async function createStripeBillingPortalSession(input: {
	config: EmCashConfig;
	customerId: string;
	returnUrl: string;
}): Promise<{ enabled: boolean; url?: string; error?: string }> {
	const stripeConfigError = getStripeSecretKeyConfigurationError(input.config.stripeSecretKey);
	if (stripeConfigError) return { enabled: false, error: stripeConfigError };
	const stripe = getStripeClient(input.config);
	if (!stripe) return { enabled: false, error: "Stripe is not configured" };

	try {
		const session = await stripe.billingPortal.sessions.create({
			customer: input.customerId,
			return_url: input.returnUrl,
		});
		return { enabled: true, url: session.url };
	} catch (error) {
		return {
			enabled: true,
			error: safeStripeMessage(error, "Stripe could not open the billing portal."),
		};
	}
}

/**
 * Finds the subscription ID an invoice belongs to. Current API versions put
 * it under `parent.subscription_details`; older ones put it on the invoice.
 */
export function subscriptionIdFromInvoice(invoice: unknown): string | null {
	const record = asRecord(invoice);
	if (!record) return null;
	const details = asRecord(asRecord(record.parent)?.subscription_details);
	const candidate = details?.subscription ?? record.subscription;
	if (typeof candidate === "string") return candidate;
	const nested = asRecord(candidate);
	return typeof nested?.id === "string" ? nested.id : null;
}
