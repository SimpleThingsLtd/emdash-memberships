import type { KVAccess } from "emdash";

const REFUND_PREFIX = "refund:";

/**
 * A durable note that a Stripe payment was fully refunded.
 *
 * Stripe can report a refund before EmDash Memberships has recorded the purchase it
 * refunds (a late webhook retry, or a reader opening the return link after
 * the refund). The note outlives that gap: whichever of the refund handler
 * and the purchase finaliser runs second sees the other's write and revokes
 * the entitlement.
 */
export interface RefundMarker {
	paymentRef: string;
	chargeId: string | null;
	refundedAt: string;
}

export interface RefundsRepository {
	/** Records that `paymentRef` was fully refunded. Writing it twice is harmless. */
	markRefunded(input: { paymentRef: string; chargeId: string | null; refundedAt: string }): Promise<void>;
	isRefunded(paymentRef: string): Promise<boolean>;
}

export function createRefundsRepository(kv: KVAccess): RefundsRepository {
	return {
		async markRefunded({ paymentRef, chargeId, refundedAt }) {
			const marker: RefundMarker = { paymentRef, chargeId, refundedAt };
			await kv.set(`${REFUND_PREFIX}${paymentRef}`, marker);
		},

		async isRefunded(paymentRef) {
			if (!paymentRef) return false;
			// `!= null` on purpose: a store that answers `undefined` for a missing
			// key must not make every payment look refunded.
			return (await kv.get<RefundMarker>(`${REFUND_PREFIX}${paymentRef}`)) != null;
		},
	};
}
