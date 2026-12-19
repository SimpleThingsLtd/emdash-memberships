import type { KVAccess } from "emdash";
import type { GiftOffer } from "../services/gifts.js";

const KEY = "state:gift-offers";
export type GiftDispute = { state: "open" | "lost" | "won"; eventAt: number };
const disputeKey = (paymentRef: string) => `gift-dispute:${paymentRef}`;
export function createGiftOffersRepository(kv: KVAccess) {
	return {
		async list() {
			return (await kv.get<GiftOffer[]>(KEY)) ?? [];
		},
		async getDispute(paymentRef: string) {
			return await kv.get<GiftDispute>(disputeKey(paymentRef));
		},
		async recordDispute(paymentRef: string, marker: GiftDispute) {
			const key = disputeKey(paymentRef);
			for (let attempt = 0; attempt < 5; attempt++) {
				const previous = await kv.getVersioned<GiftDispute>(key);
				if (
					previous &&
					(previous.value.eventAt > marker.eventAt ||
						(previous.value.eventAt === marker.eventAt && previous.value.state !== "open"))
				)
					return previous.value;
				if ((await kv.compareAndSet(key, previous?.revision ?? null, marker)).applied)
					return marker;
			}
			throw new Error("Gift dispute state changed. Retry webhook.");
		},
		/** Once a paid launch has been scheduled for an offer, later retries preserve its grace deadline. */
		async startLaunch(launchAt: string, graceDays: number): Promise<boolean> {
			const previous = await kv.getVersioned<GiftOffer[]>(KEY);
			if (!previous?.value.some((offer) => offer.kind === "founding" && !offer.launchAt))
				return true;
			const next = previous.value.map((offer) =>
				offer.kind === "founding" && !offer.launchAt ? { ...offer, launchAt, graceDays } : offer,
			);
			return (await kv.compareAndSet(KEY, previous.revision, next)).applied;
		},
		async save(offer: GiftOffer, now = new Date()): Promise<boolean> {
			const previous = await kv.getVersioned<GiftOffer[]>(KEY);
			const existing = previous?.value.find((item) => item.id === offer.id);
			if (
				existing &&
				(existing.kind !== offer.kind ||
					existing.planId !== offer.planId ||
					(existing.launchAt &&
						(!offer.launchAt ||
							(existing.launchAt <= now.toISOString() &&
								(existing.launchAt !== offer.launchAt || existing.graceDays !== offer.graceDays)))))
			)
				return false;
			const next = [...(previous?.value ?? []).filter((item) => item.id !== offer.id), offer];
			return (await kv.compareAndSet(KEY, previous?.revision ?? null, next)).applied;
		},
	};
}
export type GiftOffersRepository = ReturnType<typeof createGiftOffersRepository>;
