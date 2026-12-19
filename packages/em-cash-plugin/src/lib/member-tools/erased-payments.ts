import { PluginRouteError, type KVAccess } from "emdash";
import { sha256Hex } from "../rate-limit.js";
import { SUBSCRIPTION_PAYMENT_REF_PREFIX } from "../types.js";

async function markerKey(paymentRef: string) {
	if (paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX)) {
		return "member-tools:erased-subscription:" + await sha256Hex(paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length));
	}
	return "member-tools:erased-payment:" + await sha256Hex(paymentRef);
}

const priorSubscriptionKey = async (email: string) => "member-tools:prior-subscription:" + await sha256Hex(email);

/** Multiple deliveries can reconcile a payment concurrently. Erasure must wait for all of
 * them, including their reader and session writes, before removing its ownership records. */
export function paymentHistory(kv: KVAccess) {
	return {
		async whileRetained<T>(paymentRef: string, fulfill: () => Promise<T>): Promise<T | null> {
			const key = await markerKey(paymentRef);
			const lease = key + "/processing/" + crypto.randomUUID();
			await kv.set(lease, Date.now() + 30 * 60_000);
			try {
				if (await kv.get(key)) return null;
				return await fulfill();
			} finally {
				await kv.delete(lease);
			}
		},

		async erase<T>(paymentRef: string, remove: () => Promise<T>) {
			const key = await markerKey(paymentRef);
			// Publish the marker before inspecting leases. A later delivery sees the marker,
			// while one already past its marker check still has its own lease.
			const mark = await kv.compareAndSet(key, null, true);
			try {
				const active = await kv.list(key + "/processing/");
				if (active.some(({ value }) => typeof value === "number" && value > Date.now())) {
					throw new PluginRouteError("CONFLICT", "A payment is being reconciled. Retry erasure after it finishes.", 409);
				}
				await remove();
			} catch (error) {
				// A storage error can arrive after the write committed. Keep the marker
				// in that case so the erasure journal can finish safely on retry.
				if (mark.applied && error instanceof PluginRouteError && error.status === 409) {
					await kv.compareAndDelete(key, mark.revision);
				}
				throw error;
			}
		},

		async isErased(paymentRef: string) { return Boolean(await kv.get(await markerKey(paymentRef))); },
		async hadPriorSubscription(email: string) { return Boolean(await kv.get(await priorSubscriptionKey(email))); },
		async rememberPriorSubscription(email: string) { await kv.set(await priorSubscriptionKey(email), true); },
	};
}
