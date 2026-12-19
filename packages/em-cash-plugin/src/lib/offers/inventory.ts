import { recoverOneTimePlace } from "./one-time-sale.js";
import { getStripeClient } from "../payments/stripe.js";
import { inspectPendingSubscriptionCheckout } from "../payments/stripe-subscriptions.js";
import { sha256Hex } from "../rate-limit.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { EmCashConfig } from "../types.js";
import { OfferError, type PriceOffer } from "./repository.js";

type SessionState = "expired" | "complete" | "open" | null;
const BILLING_CHANGE_PREFIX = "billing-change:";
export const billingChangeHold = (id: string) => BILLING_CHANGE_PREFIX + id;

/** Stripe can create a session successfully while its HTTP response is lost. */
export async function expiredAttemptState(attempt: CheckoutAttempt, config: EmCashConfig, now: Date): Promise<SessionState> {
	const expiry = attempt.params.expires_at;
	if (!expiry || expiry * 1000 > now.getTime()) return null;
	if (attempt.sessionId) return (await inspectPendingSubscriptionCheckout({ config, sessionId: attempt.sessionId })).status;
	if (attempt.processorKeyFingerprint !== await sha256Hex(config.stripeSecretKey ?? "")) return null;
	const stripe = getStripeClient(config);
	if (!stripe) return null;
	// Creation uses a fixed expires_at. Once that instant has passed a new
	// session can no longer be created from these parameters. Check Stripe's
	// full creation window before returning an uncertain place to inventory.
	const created = { gte: Math.floor(Date.parse(attempt.createdAt) / 1000) - 60, lte: expiry + 60 };
	for await (const session of stripe.checkout.sessions.list({ created, limit: 100 })) {
		if (session.metadata?.emCashCheckoutAttempt !== attempt.id) continue;
		if (session.mode !== "subscription" || session.livemode !== (attempt.processorMode === "live") || session.expires_at !== expiry) return null;
		return session.status;
	}
	return "expired";
}

export async function recoverPlaces(repositories: EmCashRepositories, config: EmCashConfig, offer: PriceOffer, now: Date) {
	const holds = Object.entries(offer.held);
	const full = offer.limit !== null && offer.sold + holds.length >= offer.limit;
	for (const [id, expiry] of holds) {
		if (expiry * 1000 > now.getTime()) {
			// Recover a release interrupted after the mailbox winner retired its competitor.
			if (full && !id.startsWith(BILLING_CHANGE_PREFIX) && (await repositories.checkoutAttempts.getById(id))?.record.state === "superseded") {
				await repositories.offers.settle(offer.mode, offer.ruleId, offer.interval, id, false);
			}
			continue;
		}
		if (id.startsWith(BILLING_CHANGE_PREFIX)) {
			const change = await repositories.retentionChanges.get(id.slice(BILLING_CHANGE_PREFIX.length));
			if (change?.mode === offer.mode && change.target?.ruleId === offer.ruleId && change.target.interval === offer.interval &&
				["applied", "failed", "declined"].includes(change.state)) {
				await repositories.offers.settle(offer.mode, offer.ruleId, offer.interval, id, change.state === "applied");
			}
			// A disconnected subscription update may already have consumed the last place.
			continue;
		}
		const attempt = await repositories.checkoutAttempts.getById(id);
		try {
			if (attempt?.record.oneTime) {
				await recoverOneTimePlace(repositories, config, attempt.record, now);
				continue;
			}
			const state = !attempt || attempt.record.state !== "ready" ? "expired" : await expiredAttemptState(attempt.record, config, now);
			if (state === "complete" || state === "expired") {
				await repositories.offers.settle(offer.mode, offer.ruleId, offer.interval, id, state === "complete");
			}
		} catch {
			// A temporary Stripe failure keeps the last place reserved.
			throw new OfferError("A previous checkout is being confirmed. Try this offer again shortly.");
		}
	}
}
