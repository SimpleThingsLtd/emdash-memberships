import type Stripe from "stripe";
import { z } from "zod";
import { toMinorUnits } from "../money.js";
import { classifyStripeSecretKeyMode, getStripeClient } from "../payments/stripe.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashConfig, RuleRecord } from "../types.js";
import { OfferError, type OfferInterval, type OfferRepository, type PublisherCoupon } from "./repository.js";

const codeSchema = z.string().trim().regex(/^[A-Za-z0-9]{1,48}$/).transform(code => code.toUpperCase());
export const couponDefinition = z.object({
	code: codeSchema,
	name: z.string().trim().min(1).max(64),
	kind: z.enum(["percent", "amount"]),
	amount: z.number().positive().finite(),
	duration: z.enum(["once", "repeating", "forever"]),
	months: z.number().int().positive().max(120).optional(),
	maxRedemptions: z.number().int().positive().optional(),
	expiresAt: z.string().datetime({ offset: true }).optional(),
	firstPurchase: z.boolean(),
}).superRefine((item, ctx) => {
	if (item.kind === "percent" && item.amount > 100) ctx.addIssue({ code: "custom", message: "Percent off cannot exceed 100." });
	if (Math.abs(item.amount * 100 - Math.round(item.amount * 100)) > 0.000001) ctx.addIssue({ code: "custom", message: "Use at most two decimal places." });
	if (item.duration === "repeating" && !item.months) ctx.addIssue({ code: "custom", message: "Specify how many months the coupon lasts." });
});

function connectedStripe(config: EmCashConfig) {
	const stripe = getStripeClient(config);
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if (!stripe || (mode !== "test" && mode !== "live")) throw new OfferError("Configure Stripe in Connections before managing coupons.");
	return { stripe, mode };
}

function objectId(value: unknown): string | undefined {
	if (typeof value === "string") return value;
	if (value && typeof value === "object" && "id" in value && typeof value.id === "string") return value.id;
}

export async function offerProductId(siteId: string, ruleId: string, interval?: OfferInterval) {
	const identity = interval ? [siteId, ruleId, interval] : [siteId, ruleId];
	return "prod_emcash" + (await sha256Hex(JSON.stringify(identity))).slice(0, 40);
}

export async function ensureProduct(stripe: Stripe, siteId: string, rule: Pick<RuleRecord, "id" | "name">, interval: OfferInterval, importedProduct?: string) {
	if (importedProduct) {
		const p = await stripe.products.retrieve(importedProduct);
		if (p.deleted || !p.active) throw new OfferError("The selected Stripe product is unavailable.");
		return p.id;
	}
	const id = await offerProductId(siteId, rule.id, interval);
	try {
		const p = await stripe.products.retrieve(id);
		if (p.deleted || !p.active || p.metadata.emCashSite !== siteId) throw new OfferError("The offer's Stripe product is unavailable.");
	} catch (error) {
		if ((error as { code?: string })?.code !== "resource_missing") throw error;
		await stripe.products.create({ id, name: rule.name || "Membership", metadata: { emCashSite: siteId, ruleId: rule.id, interval } }, { idempotencyKey: id });
	}
	return id;
}

export async function publishCoupon(input: {
	repository: OfferRepository; config: EmCashConfig; rule: Pick<RuleRecord, "id" | "name" | "stripePrices">; interval: OfferInterval;
	definition: z.input<typeof couponDefinition>; importedProduct?: string;
}): Promise<PublisherCoupon> {
	const definition = couponDefinition.parse(input.definition);
	const { stripe, mode } = connectedStripe(input.config);
	if (input.interval !== "month" && input.interval !== "year" && definition.duration !== "once") throw new OfferError("Choose a single-use discount duration for a one-time price.");
	const expiresAt = definition.expiresAt ? new Date(definition.expiresAt).toISOString() : null;
	if (expiresAt && Date.parse(expiresAt) <= Date.now()) throw new OfferError("Enter a future expiry time.");
	const existing = await input.repository.coupon(mode, definition.code);
	const siteId = await input.repository.siteId();
	const account = await stripe.accounts.retrieve();
	const price = input.interval === "gift" || input.interval === "founding" ? undefined : input.rule.stripePrices?.[input.interval];
	if (price && (price.mode !== mode || price.accountId !== account.id || price.currency !== input.config.currency ||
		price.productId !== input.importedProduct)) throw new OfferError("Reconnect this price to the active Stripe account and mode.");
	const productId = await ensureProduct(stripe, siteId, input.rule, input.interval, input.importedProduct);
	const signature = await sha256Hex(JSON.stringify([siteId, account.id, productId, input.rule.id, input.interval, definition]));
	const couponId = "emcash_" + signature.slice(0, 32);
	if (existing) {
		if (existing.active && existing.couponId === couponId) return existing;
		throw new OfferError("That code already exists. Use a new code for different discount terms.");
	}
	const metadata = { emCashSite: siteId, emCashDefinition: signature, ruleId: input.rule.id, interval: input.interval };
	const known = (await stripe.promotionCodes.list({ code: definition.code, active: true, limit: 2 })).data;
	if (known.length && (known.length !== 1 || known[0].metadata?.emCashDefinition !== signature)) throw new OfferError("That code is already used in this Stripe account.");
	let promotionId = known[0]?.id;
	if (!promotionId) {
		const params: Stripe.CouponCreateParams = {
			id: couponId, name: definition.name, applies_to: { products: [productId] }, metadata,
			duration: definition.duration,
			...(definition.duration === "repeating" ? { duration_in_months: definition.months } : {}),
			...(definition.kind === "percent" ? { percent_off: definition.amount } : { amount_off: toMinorUnits(definition.amount), currency: input.config.currency }),
		};
		try {
			const coupon = await stripe.coupons.retrieve(couponId);
			if (coupon.deleted || coupon.metadata?.emCashDefinition !== signature) throw new OfferError("The Stripe coupon cannot be used for this offer.");
		} catch (error) {
			if ((error as { code?: string })?.code !== "resource_missing") throw error;
			await stripe.coupons.create(params, { idempotencyKey: couponId });
		}
		// The pinned API accepts promotion[type] and promotion[coupon], newer than the SDK's generated create type.
		const created = await stripe.rawRequest("POST", "/v1/promotion_codes", {
			code: definition.code, promotion: { type: "coupon", coupon: couponId }, metadata,
			...(definition.maxRedemptions ? { max_redemptions: definition.maxRedemptions } : {}),
			...(expiresAt ? { expires_at: Math.floor(Date.parse(expiresAt) / 1000) } : {}),
			restrictions: { first_time_transaction: definition.firstPurchase },
		}, { idempotencyKey: "em-cash-code-" + signature });
		const id = objectId(created);
		if (!id) throw new OfferError("Stripe has not confirmed the promotion code. Retry the same definition.");
		promotionId = id;
	}
	const terms = (definition.kind === "percent" ? `${definition.amount}% off` : `${definition.amount} ${input.config.currency.toUpperCase()} off`) +
		(definition.duration === "repeating" ? ` for ${definition.months} months` : " " + definition.duration);
	const saved = { code: definition.code, name: definition.name, ruleId: input.rule.id, interval: input.interval, mode,
		accountId: account.id, productId, couponId, promotionId, terms,
		value: definition.kind === "percent" ? { percent: definition.amount } : { amountOff: toMinorUnits(definition.amount), currency: input.config.currency }, firstPurchase: definition.firstPurchase, expiresAt, active: true };
	await input.repository.saveCoupon(saved);
	return saved;
}

export async function editCoupon(repository: OfferRepository, config: EmCashConfig, code: string, change: { archive: true } | { name: string }) {
	const { stripe, mode } = connectedStripe(config);
	const coupon = await repository.coupon(mode, codeSchema.parse(code));
	if (!coupon || coupon.accountId !== (await stripe.accounts.retrieve()).id) throw new OfferError("Choose a code from the connected Stripe account.");
	if ("archive" in change) {
		await stripe.promotionCodes.update(coupon.promotionId, { active: false });
		await repository.saveCoupon({ ...coupon, active: false });
	} else {
		const name = z.string().trim().min(1).max(64).parse(change.name);
		await stripe.coupons.update(coupon.couponId, { name });
		await repository.saveCoupon({ ...coupon, name });
	}
}

/** Stamp a server-selected discount into the sale before its parameters become immutable. */
export async function prepareCoupon(input: {
	repository: OfferRepository; config: EmCashConfig; ruleId: string; interval: OfferInterval;
	params: Stripe.Checkout.SessionCreateParams; code?: string; previousPurchase: boolean; now: Date;
	/** One-time prices accept only a code issued for this exact offer and product. */
	oneTimeProduct?: string; verifiedBuyer?: boolean;
}) {
	const mode = classifyStripeSecretKeyMode(input.config.stripeSecretKey);
	if (mode !== "test" && mode !== "live") throw new OfferError("Stripe is unavailable.");
	const managed = await input.repository.listCoupons(mode);
	if (!input.code && !managed.some(item => item.active)) return;
	// In catalogue mode the site accepts the code before opening Stripe, so it can also check
	// the verified reader's purchase history across their distinct Stripe customers.
	delete input.params.allow_promotion_codes;
	const onPrice = managed.find(item => item.active && item.ruleId === input.ruleId && item.interval === input.interval);
	if (onPrice && !input.oneTimeProduct) {
		const line = input.params.line_items?.[0];
		if (line?.price_data) {
			delete line.price_data.product_data;
			line.price_data.product = onPrice.productId;
		}
	}
	if (!input.code) return;
	const code = codeSchema.parse(input.code);
	const known = managed.find(item => item.code === code);
	const denied = () => new OfferError("That promotion code cannot be used for this membership.");
	if (known && (!known.active || known.ruleId !== input.ruleId || known.interval !== input.interval ||
		(known.expiresAt && known.expiresAt <= input.now.toISOString()) || (known.firstPurchase && input.previousPurchase))) throw denied();
	if (!known && (!input.config.stripeAllowPromotionCodes || input.oneTimeProduct)) throw denied();
	if (known && input.oneTimeProduct && known.productId !== input.oneTimeProduct) throw denied();
	const { stripe } = connectedStripe(input.config);
	if (known && (await stripe.accounts.retrieve()).id !== known.accountId) throw denied();
	const matches = (await stripe.promotionCodes.list({ code, active: true, limit: 2 })).data;
	const promotion = matches[0];
	if (matches.length !== 1 || !promotion || promotion.customer || promotion.livemode !== (mode === "live") ||
		(known && promotion.id !== known.promotionId) ||
		(input.oneTimeProduct && known && promotion.restrictions.first_time_transaction !== known.firstPurchase) ||
		(promotion.expires_at && promotion.expires_at * 1000 <= input.now.getTime()) ||
		(promotion.max_redemptions !== null && promotion.times_redeemed >= promotion.max_redemptions) ||
		(promotion.restrictions.first_time_transaction && (input.previousPurchase || input.verifiedBuyer === false))) throw denied();
	if (known) {
		const line = input.params.line_items?.[0];
		if (!line) throw denied();
		if (line.price_data) {
			delete line.price_data.product_data;
			line.price_data.product = known.productId;
		} else if (!line.price || (!input.oneTimeProduct && objectId((await stripe.prices.retrieve(line.price)).product) !== known.productId)) throw denied();
	}
	input.params.discounts = [{ promotion_code: promotion.id }];
}
