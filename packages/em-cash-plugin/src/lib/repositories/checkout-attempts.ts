import type { KVAccess } from "emdash";
import type Stripe from "stripe";
import type { CouponValue, OneTimeInterval } from "../offers/repository.js";
import type { MembershipStripePrice } from "../payments/stripe-prices.js";

import type { ContentLocator, RuleRecord } from "../types.js";
import { sha256Hex } from "../rate-limit.js";

/** Frozen sale parameters are retained by ID even after its mailbox reservation moves on. */
export interface CheckoutAttempt {
	id: string;
	createdAt: string;
	purchaseKey: string;
	/** Hash only: an uncertain request must not be replayed against another Stripe account. */
	processorKeyFingerprint: string;
	processorMode: "test" | "live";
	params: Stripe.Checkout.SessionCreateParams;
	/** Immutable terms of a processor price selected when this sale was prepared. */
	stripePrice?: MembershipStripePrice;
	oneTime?: {
		offerId: string; interval: OneTimeInterval; productId: string; accountId: string;
		unitAmount: number; currency: string; firstPurchase: boolean; discount?: CouponValue;
	};
	/** A terminal provider response or an attempt that never reached Stripe. */
	oneTimeClosed?: boolean;
	sessionId: string | null;
	/** Hashed mailbox identities known to belong to this reservation. Only grows. */
	identityKeys: string[];
	/** Stripe creation is forbidden until every identity has been reserved. */
	state: "preparing" | "ready" | "superseded" | "price_unavailable";
	supersededBy?: string;
}

export interface VersionedCheckoutAttempt { record: CheckoutAttempt; revision: string; }
export interface CheckoutIdentityClaim { attemptId: string; revision: string; }

export interface OneTimePriceSale extends ContentLocator {
	ruleId: string;
	model: RuleRecord["model"];
	scopeType: RuleRecord["scopeType"];
	scopeKey: string;
	price: MembershipStripePrice | { inline: true; unitAmount: number; currency: string; mode: "test" | "live" };
	clientReferenceId: string | null;
}

export interface CheckoutAttemptRepository {
	oneTimeAttemptForSession(sessionId: string): Promise<string | null>;
	recordOneTimeSale(sessionId: string, sale: OneTimePriceSale): Promise<void>;
	getOneTimeSale(sessionId: string): Promise<OneTimePriceSale | null>;
	identityKey(identity: string): Promise<string>;
	get(identity: string): Promise<VersionedCheckoutAttempt | null>;
	getById(id: string): Promise<VersionedCheckoutAttempt | null>;
	saveById(revision: string | null, record: CheckoutAttempt): Promise<string | null>;
	getClaim(identityKey: string): Promise<CheckoutIdentityClaim | null>;
	claim(identityKey: string, revision: string | null, attemptId: string): Promise<boolean>;
	markPriceUnavailable(id: string): Promise<void>;
	/** Stores only the response binding, preserving concurrent alias additions. */
	recordSession(id: string, sessionId: string): Promise<void>;
}

export function createCheckoutAttemptRepository(kv: KVAccess): CheckoutAttemptRepository {
	const byIdKey = (id: string) => `checkout:sale:${id}`;
	const claimKey = (identityKey: string) => `checkout:identity:${identityKey}`;
	const repository: CheckoutAttemptRepository = {
		oneTimeAttemptForSession: sessionId => kv.get<string>("offers:session:" + sessionId),
		async recordOneTimeSale(sessionId, sale) {
			const stored = await kv.compareAndSet("checkout:one-time:" + sessionId, null, sale);
			if (!stored.applied) throw new Error("The one-time checkout already has a recorded sale.");
		},
		getOneTimeSale: sessionId => kv.get<OneTimePriceSale>("checkout:one-time:" + sessionId),
		identityKey: sha256Hex,
		async get(identity) {
			const claim = await repository.getClaim(await repository.identityKey(identity));
			return claim ? repository.getById(claim.attemptId) : null;
		},
		async getById(id) {
			const value = await kv.getVersioned<CheckoutAttempt>(byIdKey(id));
			return value ? { record: value.value, revision: value.revision } : null;
		},
		async saveById(revision, record) {
			const result = await kv.compareAndSet(byIdKey(record.id), revision, record);
			return result.applied ? result.revision : null;
		},
		async getClaim(identityKey) {
			const value = await kv.getVersioned<{ attemptId: string }>(claimKey(identityKey));
			return value ? { attemptId: value.value.attemptId, revision: value.revision } : null;
		},
		async claim(identityKey, revision, attemptId) {
			return (await kv.compareAndSet(claimKey(identityKey), revision, { attemptId })).applied;
		},
		async markPriceUnavailable(id) {
			for (let retry = 0; retry < 8; retry++) {
				const current = await repository.getById(id);
				if (!current || current.record.state !== "ready" || current.record.sessionId) return;
				if (await repository.saveById(current.revision, { ...current.record, state: "price_unavailable" })) return;
			}
			throw new Error("The unavailable checkout price could not be recorded yet.");
		},
		async recordSession(id, sessionId) {
			for (let retry = 0; retry < 8; retry += 1) {
				const current = await repository.getById(id);
				if (!current || current.record.state !== "ready") throw new Error("The checkout reservation is not ready.");
				if (current.record.sessionId && current.record.sessionId !== sessionId) throw new Error("The checkout reservation already names a different session.");
				if (current.record.oneTime) {
					const key = "offers:session:" + sessionId;
					if (!(await kv.compareAndSet(key, null, id)).applied && (await kv.get<string>(key)) !== id) {
						throw new Error("This checkout belongs to another sale.");
					}
				}
				if (current.record.sessionId === sessionId) return;
				if (await repository.saveById(current.revision, { ...current.record, sessionId })) return;
			}
			throw new Error("The checkout response could not be recorded yet.");
		},
	};
	return repository;
}
