import { normalizeEmail } from "../email.js";
import { classifyStripeSecretKeyMode, carriesTermsFlag } from "../payments/stripe.js";
import {
	readSubscriptionCheckoutInvoice,
	readSubscriptionCheckoutPurchaseBinding,
	type StripeSubscriptionSnapshot,
} from "../payments/stripe-subscriptions.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { TERMS_METADATA_KEY, type EmCashConfig, type RuleScopeType, type SubscriptionInterval } from "../types.js";
import { CHECKOUT_ATTEMPT_METADATA_KEY } from "./subscription-checkout.js";

export interface VerifiedCheckoutPurchase {
	team?: import("./team-billing.js").TeamState;
	ruleId: string;
	ruleScopeType: RuleScopeType;
	ruleScopeKey: string;
	interval: SubscriptionInterval;
	priceUsd: number;
	currency: string;
	/** The initial invoice's actual payment for a verified promotional Checkout. */
	initialChargeUsd?: number;
	initialPaidAt?: string | null;
	verifiedEmailKey: string;
	termsRequired: boolean;
	origin?: string;
}

export type CheckoutPurchaseVerification =
	| { status: "verified"; purchase: VerifiedCheckoutPurchase }
	| { status: "legacy" }
	| { status: "rejected" | "pending" | "retry"; message: string };

/**
 * Authenticate the offer actually sold, independently of today's editable
 * rule. Metadata locates a durable server record; only the processor's real
 * Checkout→subscription/customer binding authenticates that record's use.
 */
export async function verifyCheckoutPurchase(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	snapshot: StripeSubscriptionSnapshot;
}): Promise<CheckoutPurchaseVerification> {
	const { snapshot } = input;
	const id = snapshot.metadata[CHECKOUT_ATTEMPT_METADATA_KEY];
	const reject = (message: string): CheckoutPurchaseVerification => ({ status: "rejected", message });
	if (!id) {
		return snapshot.metadata.verifiedEmailKey
			? reject("The verified purchase has no durable checkout proof.")
			: { status: "legacy" };
	}
	if (!/^[a-f0-9-]{36}$/.test(id)) return reject("The checkout sale identifier is invalid.");
	const stored = await input.repositories.checkoutAttempts.getById(id);
	if (!stored || stored.record.state !== "ready") return reject("The checkout sale was not authorized by this site.");
	const attempt = stored.record;
	const params = attempt.params;
	const metadata = params.subscription_data?.metadata;
	if (!metadata || params.mode !== "subscription" || params.metadata?.[CHECKOUT_ATTEMPT_METADATA_KEY] !== id) {
		return reject("The stored checkout sale is incomplete.");
	}
	const mode = classifyStripeSecretKeyMode(input.config.stripeSecretKey);
	if (mode !== attempt.processorMode || snapshot.livemode !== (mode === "live")) {
		return reject("The checkout sale belongs to a different Stripe mode.");
	}
	// With a known session ID, retrieving that exact ID proves the account,
	// including after key rotation. Unknown response recovery requires the
	// original key fingerprint so another account can never adopt the sale.
	if (!attempt.sessionId && attempt.processorKeyFingerprint !== await sha256Hex(input.config.stripeSecretKey ?? "")) {
		return reject("The uncertain checkout sale needs reconciliation after a Stripe key change.");
	}
	const email = normalizeEmail(metadata.verifiedEmailKey);
	const line = params.line_items?.[0];
	const imported = attempt.stripePrice;
	if (imported && (imported.mode !== mode || imported.interval === "one_time" ||
		line?.price !== imported.id || line?.price_data || snapshot.quantity !== line.quantity || snapshot.priceId !== imported.id ||
		snapshot.productId !== imported.productId || (input.config.stripeAccountId && input.config.stripeAccountId !== imported.accountId))) {
		return reject("Stripe subscription does not match the price and product recorded at checkout.");
	}
	const price = imported
		? { currency: imported.currency, unit_amount: imported.unitAmount, recurring: { interval: imported.interval, interval_count: 1 } }
		: line?.price_data;
	const interval = price?.recurring?.interval;
	const amount = price?.unit_amount;
	const scope = metadata.ruleScopeType;
	const selectedPromotion = params.discounts?.[0]?.promotion_code;
	const permitsPromotion = params.allow_promotion_codes === true || typeof selectedPromotion === "string";
	const maxSeats = Number(metadata.teamSeatsMax);
	const quantity = line?.quantity ?? 1;
	const team = Number.isSafeInteger(maxSeats) && maxSeats >= 2 && maxSeats <= 500;
	if (
		!email || metadata.verifiedEmailKey !== email || params.customer_email !== email || params.customer ||
		params.line_items?.length !== 1 || (team ? !Number.isSafeInteger(quantity) || quantity < 1 || quantity > maxSeats || !snapshot.priceId || !snapshot.itemId || snapshot.quantity !== quantity : line?.quantity !== 1) ||
		!price || !Number.isSafeInteger(amount) || typeof amount !== "number" || amount <= 0 ||
		(interval !== "month" && interval !== "year") || (price.recurring?.interval_count ?? 1) !== 1 ||
		!price.currency || !metadata.ruleId || metadata.ruleModel !== "subscription" ||
		(scope !== "site" && scope !== "collection" && scope !== "content") || !metadata.ruleScopeKey ||
		metadata[CHECKOUT_ATTEMPT_METADATA_KEY] !== id
	) return reject("The stored checkout sale does not describe a supported membership.");
	const expected: Record<string, string> = {
		ruleId: String(metadata.ruleId),
		ruleModel: "subscription",
		ruleScopeType: scope,
		ruleScopeKey: String(metadata.ruleScopeKey),
		interval,
		priceUsd: String(amount / 100),
		...(team ? { teamSeatsMax: String(maxSeats), teamQuantity: String(quantity), teamDomain: String(metadata.teamDomain ?? "") } : {}),
		verifiedEmailKey: email,
		[CHECKOUT_ATTEMPT_METADATA_KEY]: id,
	};
	if (
		!snapshot.customerId || snapshot.unitAmount !== amount || snapshot.currency !== price.currency ||
		snapshot.interval !== interval || snapshot.intervalCount !== 1 ||
		snapshot.unsupportedFeatures?.some((feature) => !(team && feature === "quantity") && !(feature === "discount" && permitsPromotion)) ||
		Object.entries(expected).some(([key, value]) => metadata[key] !== value || snapshot.metadata[key] !== value || params.metadata?.[key] !== value) ||
		snapshot.metadata[TERMS_METADATA_KEY] !== metadata[TERMS_METADATA_KEY]
	) return reject("Stripe subscription does not match the offer recorded at checkout.");
	let binding;
	try {
		binding = await readSubscriptionCheckoutPurchaseBinding({ config: input.config, sessionId: attempt.sessionId, subscriptionId: snapshot.id });
	} catch {
		return { status: "retry", message: "The checkout sale could not be verified with Stripe yet. Please try again shortly." };
	}
	if (!binding) return { status: "retry", message: "The checkout sale has no unique Stripe session binding yet." };
	if (
		(attempt.sessionId !== null && binding.id !== attempt.sessionId) ||
		binding.mode !== "subscription" || binding.livemode !== snapshot.livemode ||
		binding.subscriptionId !== snapshot.id || binding.customerId !== snapshot.customerId ||
		binding.clientReferenceId !== (params.client_reference_id ?? null) || binding.expiresAt !== params.expires_at ||
		Object.entries(expected).some(([key, value]) => binding.metadata[key] !== value) ||
		binding.metadata[TERMS_METADATA_KEY] !== metadata[TERMS_METADATA_KEY]
	) return reject("Stripe Checkout does not bind this subscription to the recorded sale.");
	if (binding.status !== "complete" || !["paid", "no_payment_required"].includes(binding.paymentStatus)) {
		return { status: "pending", message: "Stripe Checkout has not completed this purchase yet." };
	}
	let payment: Pick<VerifiedCheckoutPurchase, "initialChargeUsd" | "initialPaidAt"> = {};
	if (selectedPromotion || snapshot.unsupportedFeatures?.includes("discount") || binding.promotionCodeIds.length || (binding.amountDiscount ?? 0) !== 0) {
		// A promotion is authorized by the frozen Checkout request and confirmed
		// by Stripe at redemption. A later setting change or an expired code
		// cannot invalidate a sale. The original invoice also survives renewals
		// and once-only discounts disappearing from the subscription.
		const promotionCode = binding.promotionCodeIds[0];
		const trial = (params.subscription_data?.trial_period_days ?? 0) > 0;
		const subtotal = trial ? 0 : amount * quantity;
		const discount = binding.amountDiscount;
		if (
			(selectedPromotion ? selectedPromotion !== promotionCode : !binding.allowPromotionCodes || !params.allow_promotion_codes) ||
			binding.promotionCodeIds.length !== 1 || !promotionCode || binding.currency !== price.currency ||
			binding.amountSubtotal !== subtotal || typeof discount !== "number" || !Number.isSafeInteger(discount) ||
			discount < 0 || discount > subtotal || (!trial && discount === 0) ||
			binding.amountTotal !== subtotal - discount || binding.amountTax !== 0 || binding.amountShipping !== 0
		) return reject("Stripe Checkout does not prove an authorized promotion for the recorded sale.");
		if (!binding.invoiceId) return { status: "retry", message: "The discounted checkout invoice is not available yet." };
		let invoice;
		try {
			invoice = await readSubscriptionCheckoutInvoice(input.config, binding.invoiceId);
		} catch {
			return { status: "retry", message: "The discounted checkout invoice could not be verified with Stripe yet." };
		}
		const invoiceDiscount = invoice.discounts[0];
		if (
			invoice.id !== binding.invoiceId || invoice.customerId !== snapshot.customerId ||
			invoice.subscriptionId !== snapshot.id || invoice.livemode !== snapshot.livemode ||
			invoice.currency !== price.currency || invoice.billingReason !== "subscription_create"
		) return reject("Stripe invoice does not match the recorded discounted checkout.");
		if (invoice.status === "draft" || invoice.status === "open") {
			return { status: "retry", message: "Stripe has not finalized payment of the discounted checkout invoice yet." };
		}
		if (
			invoice.subtotal !== subtotal || invoice.total !== binding.amountTotal ||
			invoice.discounts.length > 1 || (discount > 0 && !invoiceDiscount) ||
			(invoiceDiscount && (invoiceDiscount.amount !== discount || invoiceDiscount.promotionCodeId !== promotionCode))
		) return reject("Stripe invoice does not match the recorded discounted checkout.");
		if (
			invoice.status !== "paid" || invoice.amountRemaining !== 0 ||
			!Number.isSafeInteger(invoice.amountDue) || invoice.amountDue < 0 || invoice.amountDue > invoice.total ||
			invoice.amountPaid !== invoice.amountDue ||
			(binding.paymentStatus === "no_payment_required" && invoice.amountDue !== 0)
		) return reject("Stripe invoice does not confirm payment of the discounted checkout.");
		payment = { initialChargeUsd: invoice.amountPaid / 100, initialPaidAt: invoice.amountPaid > 0 ? invoice.paidAt : null };
	}
	if (!attempt.sessionId) await input.repositories.checkoutAttempts.recordSession(id, binding.id);
	if (params.metadata?.emCashLimitedOffer === "true") {
		await input.repositories.offers.settle(attempt.processorMode, expected.ruleId!, interval, id, true);
	}
	const origin = metadata.checkoutOrigin || metadata.contentId;
	return {
		status: "verified",
		purchase: {
			ruleId: expected.ruleId!,
			ruleScopeType: scope,
			ruleScopeKey: expected.ruleScopeKey!,
			interval,
			priceUsd: amount / 100,
			currency: price.currency,
			...(team ? { team: { seats: quantity, maxSeats, ...(metadata.teamDomain ? { domain: String(metadata.teamDomain) } : {}), priceId: snapshot.priceId!, itemId: snapshot.itemId!, livemode: snapshot.livemode, members: [], invites: [] } } : {}),
			...payment,
			verifiedEmailKey: email,
			termsRequired: carriesTermsFlag(metadata),
			...(typeof origin === "string" ? { origin } : {}),
		},
	};
}
