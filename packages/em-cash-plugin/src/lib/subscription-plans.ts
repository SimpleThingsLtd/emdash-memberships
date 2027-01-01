import type { RuleRecord, SubscriptionInterval } from "./types.js";

/**
 * Pure helpers that read what a subscription rule offers. A rule charges
 * `priceUsd` once per `interval`. A monthly rule may also offer a yearly
 * price. Nothing here trusts input from a browser.
 */

export function isSubscriptionRule(rule: Pick<RuleRecord, "model">): boolean {
	return rule.model === "subscription";
}

/** A free plan (decision: 0.7 "Joinable free plan"): joined, not bought, and never billed through Stripe. */
export function isFreePlanRule(rule: Pick<RuleRecord, "model">): boolean {
	return rule.model === "free";
}

/**
 * A rule that is a plan a reader joins or subscribes to, paid or free. Used
 * wherever several plans are allowed to share one scope, and wherever a
 * free plan must be granted or listed exactly as a paid membership is.
 */
export function isMembershipRule(rule: Pick<RuleRecord, "model">): boolean {
	return isSubscriptionRule(rule) || isFreePlanRule(rule);
}

/**
 * The saved rule that stops `candidate` from joining its scope, or null.
 * Several membership plans may share a site or collection scope (levels:
 * any of them opens the same content). Anything else is exclusive: a scope
 * cannot hold a membership and a one-off rule, two one-off rules, or more
 * than one rule for a single entry. `rulesOnScope` are the saved rules on
 * the candidate's scope; the candidate itself (same ID) is ignored.
 */
export function findScopeConflict(
	candidate: Pick<RuleRecord, "model" | "scopeType"> & { id?: string | null },
	rulesOnScope: readonly RuleRecord[],
): RuleRecord | null {
	return (
		rulesOnScope.find(
			(rule) =>
				rule.id !== candidate.id &&
				rule.model !== "reader-access" &&
				!rule.requiredPlanId &&
				(candidate.scopeType === "content" ||
					!isMembershipRule(candidate) ||
					!isMembershipRule(rule)),
		) ?? null
	);
}

export interface SubscriptionOffer {
	interval: SubscriptionInterval;
	priceUsd: number;
}

function configuredOffers(
	rule: Pick<RuleRecord, "model" | "priceUsd" | "interval" | "yearlyPriceUsd">,
): SubscriptionOffer[] {
	if (!isSubscriptionRule(rule)) return [];
	const interval = rule.interval ?? "month";
	const offers: SubscriptionOffer[] = [{ interval, priceUsd: rule.priceUsd }];
	if (
		interval === "month" &&
		typeof rule.yearlyPriceUsd === "number" &&
		rule.yearlyPriceUsd > 0
	) {
		offers.push({ interval: "year", priceUsd: rule.yearlyPriceUsd });
	}
	return offers;
}

/** Only sell open intervals. Checkout recovery can still read the configured terms below. */
export function subscriptionOffers(
	rule: Pick<RuleRecord, "model" | "priceUsd" | "interval" | "yearlyPriceUsd" | "retiredStripeIntervals">,
): SubscriptionOffer[] {
	return configuredOffers(rule).filter(offer => !rule.retiredStripeIntervals?.includes(offer.interval));
}

/** The configured amount, including intervals with an outstanding sale. */
export function subscriptionPriceFor(
	rule: Pick<RuleRecord, "model" | "priceUsd" | "interval" | "yearlyPriceUsd">,
	interval: SubscriptionInterval,
): number | null {
	return configuredOffers(rule).find((offer) => offer.interval === interval)?.priceUsd ?? null;
}

/** Price per month, for recurring-revenue totals. */
export function monthlyValueUsd(priceUsd: number, interval: SubscriptionInterval): number {
	return interval === "year" ? priceUsd / 12 : priceUsd;
}
