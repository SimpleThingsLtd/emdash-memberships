import type Stripe from "stripe";
import { normalizeEmail } from "../email.js";
import { classifyStripeSecretKeyMode, getStripeClient } from "../payments/stripe.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { EmCashConfig } from "../types.js";
import { OfferError, type CouponValue } from "./repository.js";

export const ONE_TIME_ATTEMPT = "emCashOneTimeOffer";
const mismatch = () => new OfferError("Stripe Checkout does not match the recorded one-time offer.");
const objectId = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;

/** Stripe rounds a line's percentage discount to the nearest minor currency unit. */
export function oneTimeDiscount(unitAmount: number, terms: CouponValue) {
	return "percent" in terms
		? Math.round(unitAmount * Math.round(terms.percent * 100) / 10000)
		: Math.min(unitAmount, terms.amountOff);
}

function boundSession(record: CheckoutAttempt, session: Stripe.Checkout.Session) {
	if ((record.sessionId && record.sessionId !== session.id) || session.metadata?.[ONE_TIME_ATTEMPT] !== record.id ||
		session.mode !== "payment" || session.livemode !== (record.processorMode === "live") ||
		session.expires_at !== record.params.expires_at || session.client_reference_id !== record.params.client_reference_id) throw mismatch();
	return session;
}

export async function createOfferSession(stripe: Stripe, record: CheckoutAttempt) {
	const session = await stripe.checkout.sessions.create(record.params, { idempotencyKey: `em-cash-payment:${record.id}` });
	return boundSession(record, session);
}

/** An interrupted create can have committed at Stripe. After expiry the frozen params cannot create a new session. */
export async function locateOfferSession(stripe: Stripe, record: CheckoutAttempt, now: Date) {
	if (record.sessionId) return boundSession(record, await stripe.checkout.sessions.retrieve(record.sessionId));
	if (record.state !== "ready" || record.oneTimeClosed) return null;
	const expiry = record.params.expires_at!;
	if (now.getTime() < expiry * 1000) return createOfferSession(stripe, record);
	const created = { gte: Math.floor(Date.parse(record.createdAt) / 1000) - 60, lte: expiry + 60 };
	let found: Stripe.Checkout.Session | null = null;
	for await (const session of stripe.checkout.sessions.list({ created, limit: 100 })) {
		if (session.metadata?.[ONE_TIME_ATTEMPT] !== record.id) continue;
		if (found) throw mismatch();
		found = boundSession(record, session);
	}
	return found;
}

export async function closeOneTimeAttempt(repositories: EmCashRepositories, record: CheckoutAttempt) {
	// Close before releasing the place. An interrupted write is finished on retry.
	for (let retry = 0; ; retry++) {
		if (retry === 12) throw new OfferError("The checkout is changing. Try again shortly.");
		const stored = await repositories.checkoutAttempts.getById(record.id);
		if (!stored || !stored.record.oneTime) throw mismatch();
		if (stored.record.oneTimeClosed || await repositories.checkoutAttempts.saveById(stored.revision, { ...stored.record, oneTimeClosed: true })) break;
	}
	const offer = record.oneTime!;
	await repositories.offers.settle(record.processorMode, offer.offerId, offer.interval, record.id, false);
}

export async function verifyOneTimeSale(repositories: EmCashRepositories, config: EmCashConfig, session: Stripe.Checkout.Session) {
	const id = session.metadata?.[ONE_TIME_ATTEMPT];
	const recorded = await repositories.checkoutAttempts.oneTimeAttemptForSession(session.id);
	if (!id && !recorded) return null; // Sessions opened before managed offers keep their original proof.
	if (!id || (recorded && recorded !== id)) throw mismatch();
	const attempt = (await repositories.checkoutAttempts.getById(id))?.record;
	const offer = attempt?.oneTime;
	const stripe = getStripeClient(config);
	if (!attempt || !offer || !stripe || attempt.state !== "ready" || attempt.oneTimeClosed ||
		!attempt.params.client_reference_id || (offer.firstPurchase && !normalizeEmail(attempt.params.customer_email)) ||
		classifyStripeSecretKeyMode(config.stripeSecretKey) !== attempt.processorMode ||
		session.livemode !== (attempt.processorMode === "live") || session.mode !== "payment" ||
		session.status !== "complete" || session.expires_at !== attempt.params.expires_at ||
		session.currency !== offer.currency || session.allow_promotion_codes === true ||
		(session.client_reference_id ?? null) !== (attempt.params.client_reference_id ?? null) ||
		Object.entries(attempt.params.metadata ?? {}).some(([key, value]) => session.metadata?.[key] !== value) ||
		!objectId(session.customer) || (attempt.params.customer_email && normalizeEmail(session.customer_details?.email ?? session.customer_email) !== attempt.params.customer_email)) throw mismatch();
	if ((await stripe.accounts.retrieve()).id !== offer.accountId) throw mismatch();
	if (!attempt.sessionId) {
		if ((await locateOfferSession(stripe, attempt, new Date()))?.id !== session.id) throw mismatch();
		await repositories.checkoutAttempts.recordSession(attempt.id, session.id);
	} else if (attempt.sessionId !== session.id) throw mismatch();

	const lines = await stripe.checkout.sessions.listLineItems(session.id, { limit: 2 });
	const line = lines.data[0];
	const price = line?.price;
	const selectedPrice = attempt.params.line_items?.[0]?.price;
	const code = attempt.params.discounts?.[0]?.promotion_code;
	const discounts = session.discounts ?? [];
	const discount = session.total_details?.amount_discount;
	const total = session.amount_total;
	const terms = offer.discount;
	const expectedDiscount = terms && oneTimeDiscount(offer.unitAmount, terms);
	if (lines.has_more || lines.data.length !== 1 || line.quantity !== 1 || !price ||
		price.type !== "one_time" || price.recurring || price.livemode !== session.livemode ||
		price.unit_amount !== offer.unitAmount || price.currency !== offer.currency || objectId(price.product) !== offer.productId ||
		(selectedPrice && price.id !== selectedPrice) || session.amount_subtotal !== offer.unitAmount ||
		line.amount_subtotal !== offer.unitAmount || line.amount_total !== total || line.currency !== offer.currency ||
		(expectedDiscount !== undefined && expectedDiscount !== discount) || line.amount_discount !== discount ||
		typeof discount !== "number" || !Number.isSafeInteger(discount) || discount < 0 || discount > offer.unitAmount ||
		session.total_details?.amount_shipping !== 0 || session.total_details?.amount_tax !== 0 ||
		total !== offer.unitAmount - discount || (code ? discounts.length !== 1 || objectId(discounts[0].promotion_code) !== code || discount === 0 : discounts.length !== 0 || discount !== 0)) throw mismatch();
	const intent = objectId(session.payment_intent);
	const free = total === 0 && !!code;
	if (!(session.payment_status === "paid" || (free && session.payment_status === "no_payment_required")) || (!free && !intent)) {
		throw new OfferError("This one-time Checkout has not been paid.");
	}
	await repositories.offers.settle(attempt.processorMode, offer.offerId, offer.interval, attempt.id, true);
	return { attempt, paymentRef: `stripe:${intent ?? session.id}`, amountUsd: total / 100 };
}

/** A complete session may still be awaiting an asynchronous payment. Keep that place until Stripe proves the outcome. */
export async function recoverOneTimePlace(repositories: EmCashRepositories, config: EmCashConfig, attempt: CheckoutAttempt, now: Date) {
	if (attempt.oneTimeClosed || attempt.state !== "ready") return closeOneTimeAttempt(repositories, attempt);
	const stripe = getStripeClient(config);
	if (!stripe || (await stripe.accounts.retrieve()).id !== attempt.oneTime?.accountId || classifyStripeSecretKeyMode(config.stripeSecretKey) !== attempt.processorMode) throw mismatch();
	const session = await locateOfferSession(stripe, attempt, now);
	if (session && (session.metadata?.[ONE_TIME_ATTEMPT] !== attempt.id || session.livemode !== (attempt.processorMode === "live") || session.expires_at !== attempt.params.expires_at)) throw mismatch();
	if (!session || session.status === "expired") return closeOneTimeAttempt(repositories, attempt);
	if (session.status === "complete" && session.payment_status !== "unpaid") await verifyOneTimeSale(repositories, config, session);
}

/** A verified expiry or terminal failed-payment event frees the place before the next reader checks out. */
export async function releaseAbandonedOffer(repositories: EmCashRepositories, config: EmCashConfig, event: Stripe.Event) {
	if (event.type !== "checkout.session.expired" && event.type !== "checkout.session.async_payment_failed") return false;
	const notice = event.data.object;
	const id = notice.metadata?.[ONE_TIME_ATTEMPT];
	if (!id) return false;
	if (await repositories.paymentHistory.isErased("checkout:" + notice.id)) return true;
	const record = (await repositories.checkoutAttempts.getById(id))?.record;
	const stripe = getStripeClient(config);
	if (!record?.oneTime || !stripe || notice.mode !== "payment" || notice.livemode !== (record.processorMode === "live") ||
		classifyStripeSecretKeyMode(config.stripeSecretKey) !== record.processorMode ||
		(await stripe.accounts.retrieve()).id !== record.oneTime.accountId) throw mismatch();
	if (record.oneTimeClosed) {
		await closeOneTimeAttempt(repositories, record);
		return true;
	}
	const session = await locateOfferSession(stripe, record, new Date());
	if (session?.id !== notice.id || session.metadata?.[ONE_TIME_ATTEMPT] !== id || session.expires_at !== record.params.expires_at) throw mismatch();
	if ((event.type === "checkout.session.expired" && session.status === "expired") ||
		(event.type === "checkout.session.async_payment_failed" && session.status === "complete" && session.payment_status === "unpaid")) {
		await closeOneTimeAttempt(repositories, record);
	}
	return true;
}
