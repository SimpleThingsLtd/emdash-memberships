import type Stripe from "stripe";
import { isSupportedCurrency, minimumCardCharge, toMinorUnits } from "../money.js";
import { hasPricingScope } from "../protection-terms.js";
import { subscriptionPriceFor } from "../subscription-plans.js";
import type { RuleRecord, SubscriptionInterval } from "../types.js";

export type StripePriceInterval = SubscriptionInterval | "one_time";
export interface MembershipStripePrice {
	id: string;
	productId: string;
	accountId: string;
	mode: "test" | "live";
	interval: StripePriceInterval;
	currency: string;
	unitAmount: number;
	/** Present only on Prices this installation published through the owner editor. */
	managed?: { lookupKey: string; operation: string };
}

const OPTIONS = { timeout: 8_000, maxNetworkRetries: 0 };
export class StripePriceError extends Error {}

export async function readMembershipStripePrice(
	stripe: Stripe, id: string, mode: "test" | "live", currency: string, accountId?: string, importingSite?: string,
): Promise<MembershipStripePrice> {
	if (!/^price_[A-Za-z0-9]{1,250}$/.test(id)) throw new StripePriceError("Enter a Stripe price ID beginning with price_.");
	try {
		const [price, account] = await Promise.all([
			stripe.prices.retrieve(id, { expand: ["product", "currency_options"] }, OPTIONS),
			stripe.accounts.retrieve({}, OPTIONS),
		]);
		if (accountId && account.id !== accountId) throw new StripePriceError("The price belongs to a different Stripe account or mode.");
		if (importingSite && price.metadata?.emCashSite === importingSite && price.metadata.emCashPriceChange) {
			throw new StripePriceError("Manage this site-published Price on its original plan and interval.");
		}
		return membershipStripePrice(price, id, account.id, mode, currency);
	} catch (error) {
		if (error instanceof StripePriceError) throw error;
		const code = (error as { statusCode?: number } | null)?.statusCode;
		if (code === 404) throw new StripePriceError("This price was not found in the connected account and mode. Import an active replacement or switch this offer to inline pricing.");
		if (code === 401 || code === 403) throw new StripePriceError("Check the Stripe key and its account, Prices and Products read permissions in Connections.");
		throw new StripePriceError("Stripe could not verify this price. Check the connection and try again.");
	}
}

/** Validate the same expanded provider object for imports, Checkout and a catalogue change. */
export function membershipStripePrice(
	price: Stripe.Price, id: string, accountId: string, mode: "test" | "live", currency: string, allowInactive = false,
): MembershipStripePrice {
	const product = price.product;
	if (!/^acct_[A-Za-z0-9]+$/.test(accountId) || price.id !== id || price.livemode !== (mode === "live")) {
		throw new StripePriceError("The price belongs to a different Stripe account or mode.");
	}
	if (!product || typeof product === "string" || product.deleted || (!allowInactive && (!price.active || !product.active)) ||
		product.livemode !== price.livemode || !product.id) {
		throw new StripePriceError("The price or its product is unavailable. Restore it in Stripe or import an active replacement.");
	}
	const unitAmount = price.unit_amount;
	if (price.currency !== currency || !isSupportedCurrency(currency) ||
		Object.keys(price.currency_options ?? {}).some(code => code !== currency)) {
		throw new StripePriceError("Choose a single-currency Stripe price in the site's checkout currency.");
	}
	if (price.billing_scheme !== "per_unit" || price.custom_unit_amount || price.transform_quantity ||
		typeof unitAmount !== "number" || !Number.isSafeInteger(unitAmount) || unitAmount < toMinorUnits(minimumCardCharge(currency)) ||
		(price.unit_amount_decimal != null && Number(price.unit_amount_decimal) !== unitAmount)) {
		throw new StripePriceError("Choose a fixed per-unit price in whole minor units above the card minimum.");
	}
	let interval: StripePriceInterval = "one_time";
	if (price.type === "recurring") {
		const recurring = price.recurring;
		if (!recurring || recurring.interval_count !== 1 || recurring.usage_type !== "licensed" || recurring.trial_period_days ||
			(recurring.interval !== "month" && recurring.interval !== "year")) {
			throw new StripePriceError("Choose a monthly or yearly licensed price with one billing interval. Configure trials on the membership plan.");
		}
		interval = recurring.interval;
	} else if (price.type !== "one_time" || price.recurring) {
		throw new StripePriceError("This Stripe billing shape is unsupported.");
	}
	return { id, productId: product.id, accountId, mode, interval, currency, unitAmount };
}

export function acceptsPrice(rule: Pick<RuleRecord, "requiredPlanId" | "model" | "scopeType" | "interval">, interval: StripePriceInterval) {
	if (rule.requiredPlanId || !hasPricingScope(rule)) return false;
	if (interval === "one_time") return rule.model === "per-article" || (rule.model === "day-pass" && rule.scopeType !== "content");
	return rule.model === "subscription" && (interval === "year" || (rule.interval ?? "month") === "month");
}

export function priceFitsRule(rule: Omit<RuleRecord, "id">, price: MembershipStripePrice) {
	const amount = price.interval === "one_time" ? rule.priceUsd : subscriptionPriceFor(rule, price.interval);
	return acceptsPrice(rule, price.interval) && amount != null && toMinorUnits(amount) === price.unitAmount;
}

/** Shared resolver for Checkout and other billing workflows. Absence of a binding explicitly selects inline pricing. */
export async function checkoutStripePrice(
	stripe: Stripe, rule: RuleRecord, interval: StripePriceInterval, mode: "test" | "live", currency: string,
): Promise<MembershipStripePrice | undefined> {
	if (rule.retiredStripeIntervals?.includes(interval)) throw new StripePriceError("This price is retired for new purchases.");
	const saved = rule.stripePrices?.[interval];
	if (!saved) return;
	if (saved.mode !== mode || saved.currency !== currency || saved.interval !== interval || !priceFitsRule(rule, saved)) {
		throw new StripePriceError("The saved price no longer matches this offer. Ask the site owner to check Stripe prices.");
	}
	const price = await readMembershipStripePrice(stripe, saved.id, mode, currency, saved.accountId);
	if (price.productId !== saved.productId || price.unitAmount !== saved.unitAmount || price.interval !== interval) {
		throw new StripePriceError("Stripe returned a different price for this offer. Ask the site owner to review it.");
	}
	return price;
}
