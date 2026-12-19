import type Stripe from "stripe";
import type { EmCashConfig, RuleRecord } from "../types.js";
import type { PublisherCoupon } from "../offers/repository.js";
import { checkoutStripePrice, StripePriceError } from "./stripe-prices.js";
import type { BillingChange } from "../services/retention-policy.js";
import { getStripeClient } from "./stripe.js";
import { classifyStripeReadError, toSubscriptionSnapshot } from "./stripe-subscriptions.js";

export class BillingChangeError extends Error {}

export type PublishedPromotion = PublisherCoupon;

export interface ProcessorMembership {
	id: string; customer: string | null; live: boolean; status: string; paused: boolean; pendingUpdate: boolean; cancelling: boolean; cancelAtPeriodEnd: boolean; cancelAt: number | null; periodEnd: number | null;
	itemId: string; priceId: string; productId: string; quantity: number; unitAmount: number | null; currency: string | null; interval: string | null;
	itemDiscounted?: boolean;
	discounts: { id: string; promotion: string | null; products?: string[] }[];
}

export interface BillingProvider {
	read(subscriptionId: string): Promise<ProcessorMembership>;
	price(change: BillingChange, current: ProcessorMembership, product?: string, rule?: RuleRecord): Promise<string>;
	validatePromotion(promotion: PublishedPromotion, current: ProcessorMembership, now: Date): Promise<void>;
	change(change: BillingChange, current: ProcessorMembership): Promise<void>;
}

function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? value as Record<string, unknown> : null;
}
function id(value: unknown): string | null {
	const key = typeof value === "string" ? value : object(value)?.id;
	return typeof key === "string" ? key : null;
}

function discountTerms(value: unknown): ProcessorMembership["discounts"][number] {
	const discount = object(value);
	const coupon = object(object(discount?.source)?.coupon ?? discount?.coupon);
	const products = object(coupon?.applies_to)?.products ?? [];
	return { id: id(value) ?? "", promotion: id(discount?.promotion_code),
		...(coupon && !coupon.deleted && Array.isArray(products) && products.every(value => typeof value === "string") ? { products } : {}) };
}

function preservesDiscounts(current: ProcessorMembership, newProduct?: string): boolean {
	if (newProduct === current.productId) return true;
	return !current.itemDiscounted && current.discounts.every(discount =>
		discount.products !== undefined && (discount.products.length === 0 || newProduct && discount.products.includes(newProduct)));
}

function membership(raw: Stripe.Subscription): ProcessorMembership {
	const sub = toSubscriptionSnapshot(raw);
	const item = raw.items.data[0];
	const legacyDiscount = object(raw)?.discount;
	if (!sub || !item || raw.items.has_more || raw.items.data.length !== 1 || !sub.interval || sub.intervalCount !== 1 ||
		sub.unsupportedFeatures?.some((part) => !["quantity", "discount", "paused_collection"].includes(part))) {
		throw new BillingChangeError("This Stripe subscription has billing terms that require an operator.");
	}
	return {
		id: raw.id, customer: sub.customerId, live: raw.livemode, status: raw.status, pendingUpdate: Boolean(sub.pendingUpdate),
		paused: raw.pause_collection != null || raw.status === "paused", cancelling: sub.cancelAtPeriodEnd || raw.cancel_at != null, cancelAtPeriodEnd: raw.cancel_at_period_end, cancelAt: raw.cancel_at,
		periodEnd: sub.currentPeriodEnd ? Date.parse(sub.currentPeriodEnd) / 1000 : null,
		itemId: item.id, priceId: item.price.id, productId: id(item.price.product) ?? "", quantity: item.quantity ?? 1,
		unitAmount: sub.unitAmount, currency: sub.currency, interval: sub.interval,
		itemDiscounted: Boolean(item.discounts?.length),
		discounts: (raw.discounts ?? (legacyDiscount ? [legacyDiscount] : [])).map(discountTerms),
	};
}

export function stripeBillingProvider(config: EmCashConfig): BillingProvider {
	const stripe = getStripeClient(config);
	if (!stripe) throw new BillingChangeError("Stripe billing is unavailable.");
	return {
		async read(subscriptionId) {
			try {
				return membership(await stripe.subscriptions.retrieve(subscriptionId, { expand: ["discounts.source.coupon"] }));
			} catch (error) {
				if (classifyStripeReadError(error) !== "unauthorized" && object(error)?.type !== "StripeInvalidRequestError") throw error;
				return membership(await stripe.subscriptions.retrieve(subscriptionId, { expand: ["discounts"] }));
			}
		},
		async price(change, current, product, rule) {
			const terms = change.target;
			const amount = terms?.amount ?? change.startAmount;
			const interval = terms?.interval ?? change.startInterval;
			if (terms?.stripePrice) {
				if (!rule || rule.id !== terms.ruleId) throw new BillingChangeError("The publisher's imported plan price is unavailable.");
				try {
					const imported = await checkoutStripePrice(stripe, rule, interval, change.mode, change.currency);
					if (!imported || imported.id !== terms.stripePrice.id || imported.unitAmount !== amount || !preservesDiscounts(current, imported.productId)) {
						throw new BillingChangeError("The imported price or an existing discount changed. Ask the publisher to review this plan.");
					}
					return imported.id;
				} catch (error) {
					if (error instanceof StripePriceError) throw new BillingChangeError(error.message);
					throw error;
				}
			}
			const targetProduct = product ?? (terms?.ruleId === change.startRule ? current.productId : undefined);
			if (!preservesDiscounts(current, targetProduct)) throw new BillingChangeError("An existing product-specific discount needs publisher review before changing plans.");
			// A discount for an existing purchase keeps its frozen price and points the item at the publisher's matching product.
			if (product === current.productId && current.unitAmount === amount && current.interval === interval) return current.priceId;
			const params: Stripe.PriceCreateParams = {
				unit_amount: amount, currency: change.currency, recurring: { interval },
				...(product ? { product } : terms?.ruleId === change.startRule ? { product: current.productId }
					: { product_data: { name: terms?.name ?? "Membership", metadata: { membership_rule: terms!.ruleId } } }),
			};
			const price = await stripe.prices.create(params, { idempotencyKey: "emdash-membership-price-" + change.id });
			if (!price.active || price.livemode !== (change.mode === "live") || price.currency !== change.currency || price.unit_amount !== amount || price.recurring?.interval !== interval ||
				price.recurring.interval_count !== 1 || !id(price.product) || (targetProduct && id(price.product) !== targetProduct)) throw new BillingChangeError("Stripe returned a different membership price.");
			return price.id;
		},
		async validatePromotion(promotion, current, now) {
			const [account, code, coupon] = await Promise.all([
				stripe.accounts.retrieve(), stripe.promotionCodes.retrieve(promotion.promotionId), stripe.coupons.retrieve(promotion.couponId),
			]);
			const raw = object(code)!;
			const couponId = id(object(raw.promotion)?.coupon ?? raw.coupon);
			const products = coupon.applies_to?.products ?? [];
			const appliesInCurrency = coupon.amount_off == null || coupon.currency === current.currency || Boolean(current.currency && coupon.currency_options?.[current.currency]?.amount_off);
			if (account.id !== promotion.accountId || code.id !== promotion.promotionId || coupon.id !== promotion.couponId || code.livemode !== current.live || !code.active || couponId !== promotion.couponId ||
				code.code.toUpperCase() !== promotion.code.toUpperCase() || !coupon.valid || !appliesInCurrency ||
				!products.includes(promotion.productId) || code.restrictions.first_time_transaction ||
				code.restrictions.minimum_amount != null || (coupon.redeem_by && coupon.redeem_by * 1000 <= now.getTime()) ||
				(code.customer && id(code.customer) !== current.customer) ||
				(code.expires_at && code.expires_at * 1000 <= now.getTime()) ||
				(code.max_redemptions !== null && code.times_redeemed >= code.max_redemptions)) {
				throw new BillingChangeError("This retention discount is unavailable for this membership.");
			}
			if (current.discounts.some((discount) => !discount.id || discount.promotion === promotion.promotionId)) {
				throw new BillingChangeError("This membership already has the offer or an unrecognised discount.");
			}
		},
		async change(change, current) {
			const opts = { idempotencyKey: "emdash-membership-change-" + change.id };
			if (change.operation === "cancel_now") {
				await stripe.subscriptions.cancel(current.id, { invoice_now: false, prorate: false }, opts);
				return;
			}
			if (change.operation === "resume" && current.status === "paused") {
				await stripe.subscriptions.resume(current.id, { billing_cycle_anchor: "now" }, opts);
				return;
			}
			const clearCancellation: Stripe.SubscriptionUpdateParams = current.cancelAtPeriodEnd ? { cancel_at_period_end: false } : current.cancelAt ? { cancel_at: "" } : {};
			let patch: Stripe.SubscriptionUpdateParams;
			switch (change.operation) {
				case "cancel_at_end": patch = { cancel_at_period_end: true }; break;
				case "pause": patch = { pause_collection: { behavior: "void" }, ...(change.response === "accepted" ? clearCancellation : {}) }; break;
				case "resume":
					patch = { ...(current.paused ? { pause_collection: "" as const } : {}), ...clearCancellation };
					break;
				case "switch":
				case "discount":
					patch = {
						items: [{ id: current.itemId, price: change.priceId!, quantity: current.quantity }],
						...(change.response === "accepted" ? clearCancellation : {}),
						proration_behavior: change.operation === "discount" ? "none" : change.proration,
						payment_behavior: "error_if_incomplete",
						...(change.operation === "discount" ? { discounts: [
							...current.discounts.map((discount) => ({ discount: discount.id })), { promotion_code: change.promotionId! },
						] } : {}),
					};
					break;
			}
			await stripe.subscriptions.update(current.id, patch, opts);
		},
	};
}
