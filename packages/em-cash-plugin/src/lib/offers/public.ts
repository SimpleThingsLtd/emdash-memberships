import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import type { EmCashConfig, MembershipPlan } from "../types.js";
import { availability, type OfferRepository, type OneTimeInterval } from "./repository.js";

export async function publishedOffers(repository: OfferRepository, config: Partial<Pick<EmCashConfig, "stripeSecretKey" | "stripeAllowPromotionCodes">>, plans: MembershipPlan[]) {
	// A free plan has no offers to speak of and is never filtered out for that;
	// a paid plan with none is genuinely unsellable (for example every interval retired).
	plans = plans.filter(plan => plan.kind === "free" || plan.offers.length > 0);
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey ?? null);
	if (!plans.length || (mode !== "test" && mode !== "live")) return plans;
	const [prices, codes] = await Promise.all([repository.prices(mode), repository.listCoupons(mode)]);
	if (!prices.length && !codes.some(code => code.active)) return plans;
	const indexed = new Map(prices.map(price => [price.ruleId + ":" + price.interval, price]));
	return plans.map(plan => ({
		...plan,
		...(codes.some(code => code.active && (config.stripeAllowPromotionCodes || code.ruleId === plan.ruleId)) ? { promotionCodes: true } : {}),
		offers: plan.offers.map(offer => {
			const price = indexed.get(plan.ruleId + ":" + offer.interval);
			return price ? { ...offer, availability: availability(price) } : offer;
		}),
	}));
}

/** Resolve public availability for an article, pass, gift or founding price without exposing private codes. */
export async function oneTimeOfferCatalogue(repository: OfferRepository, config: Pick<EmCashConfig, "stripeSecretKey">) {
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	const [prices, coupons] = mode === "test" || mode === "live"
		? await Promise.all([repository.prices(mode), repository.listCoupons(mode)]) : [[], []];
	return (id: string, interval: OneTimeInterval) => {
		const price = prices.find(item => item.ruleId === id && item.interval === interval);
		const codes = coupons.filter(item => item.ruleId === id && item.interval === interval);
		return { managed: !!price || codes.length > 0, promotionCodes: codes.some(item => item.active && (!item.expiresAt || Date.parse(item.expiresAt) > Date.now())),
			...(price ? { availability: availability(price) } : {}) };
	};
}
