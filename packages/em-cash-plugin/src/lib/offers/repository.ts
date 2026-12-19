import type { KVAccess } from "emdash";
import type { SubscriptionInterval } from "../types.js";

export type OneTimeInterval = "one_time" | "gift" | "founding";
export type OfferInterval = SubscriptionInterval | OneTimeInterval;
export type ProcessorMode = "test" | "live";

export type CouponValue = { percent: number } | { amountOff: number; currency: string };

export interface PublisherCoupon {
	value?: CouponValue;
	code: string;
	name: string;
	ruleId: string;
	interval: OfferInterval;
	mode: ProcessorMode;
	accountId: string;
	productId: string;
	couponId: string;
	promotionId: string;
	firstPurchase: boolean;
	expiresAt: string | null;
	active: boolean;
	terms: string;
}

export interface PriceOffer {
	mode: ProcessorMode;
	ruleId: string;
	interval: OfferInterval;
	limit: number | null;
	endsAt: string | null;
	sold: number;
	/** One active Stripe Checkout can finish one purchase. */
	held: Record<string, number>;
}

export interface OfferAvailability {
	remaining: number | null;
	endsAt: string | null;
	ended: boolean;
}

export function availability(offer: PriceOffer, now = new Date()): OfferAvailability {
	const remaining = offer.limit === null ? null : Math.max(0, offer.limit - offer.sold - Object.keys(offer.held).length);
	return { remaining, endsAt: offer.endsAt, ended: Boolean(offer.endsAt && Date.parse(offer.endsAt) <= now.getTime()) };
}

export class OfferError extends Error {}

export function createOfferRepository(kv: KVAccess) {
	const priceKey = (mode: ProcessorMode, ruleId: string, interval: OfferInterval) => `offers:price:${mode}:${ruleId}:${interval}`;
	const couponKey = (mode: ProcessorMode, code: string) => `offers:code:${mode}:${code.toUpperCase()}`;
	async function changePrice<T>(mode: ProcessorMode, ruleId: string, interval: OfferInterval, change: (previous: PriceOffer) => { value: T; save?: PriceOffer } | Promise<{ value: T; save?: PriceOffer }>) {
		const key = priceKey(mode, ruleId, interval);
		for (let retry = 0; retry < 12; retry++) {
			const stored = await kv.getVersioned<PriceOffer>(key);
			const previous = stored?.value ?? { mode, ruleId, interval, limit: null, endsAt: null, sold: 0, held: {} };
			const result = await change(previous);
			if (!result.save || (await kv.compareAndSet(key, stored?.revision ?? null, result.save)).applied) return result.value;
		}
		throw new OfferError("This offer is busy. Please try again.");
	}
	return {
		async siteId(): Promise<string> {
			const key = "offers:site";
			const existing = await kv.get<string>(key);
			if (existing) return existing;
			const id = crypto.randomUUID();
			if ((await kv.compareAndSet(key, null, id)).applied) return id;
			const winner = await kv.get<string>(key);
			if (!winner) throw new OfferError("Could not initialise the offer catalogue.");
			return winner;
		},
		listCoupons: async (mode: ProcessorMode) => (await kv.list(`offers:code:${mode}:`)).map(({ value }) => value as PublisherCoupon),
		coupon: (mode: ProcessorMode, code: string) => kv.get<PublisherCoupon>(couponKey(mode, code)),
		async saveCoupon(coupon: PublisherCoupon) {
			const key = couponKey(coupon.mode, coupon.code);
			const previous = await kv.getVersioned<PublisherCoupon>(key);
			if (previous && previous.value.promotionId !== coupon.promotionId) throw new OfferError("That code already belongs to a different offer.");
			if (!(await kv.compareAndSet(key, previous?.revision ?? null, { ...coupon, active: coupon.active && previous?.value.active !== false })).applied) throw new OfferError("That code changed. Refresh the catalogue and try again.");
		},
		price: (mode: ProcessorMode, ruleId: string, interval: OfferInterval) => kv.get<PriceOffer>(priceKey(mode, ruleId, interval)),
		prices: async (mode: ProcessorMode) => (await kv.list(`offers:price:${mode}:`)).map(({ value }) => value as PriceOffer),
		configure(mode: ProcessorMode, ruleId: string, interval: OfferInterval, limit: number | null, endsAt: string | null) {
			if (limit !== null && (!Number.isSafeInteger(limit) || limit < 1)) throw new OfferError("Enter a positive whole number of places.");
			if (endsAt !== null && !Number.isFinite(Date.parse(endsAt))) throw new OfferError("Enter a valid offer deadline.");
			return changePrice(mode, ruleId, interval, previous => {
				if (limit !== null && limit < previous.sold + Object.keys(previous.held).length) throw new OfferError("This limit is below the number of purchased and reserved places.");
				const save = { ...previous, limit, endsAt };
				return { value: save, save };
			});
		},
		reserve(mode: ProcessorMode, ruleId: string, interval: OfferInterval, attemptId: string, expiresAt: number, now: Date, preparingPayment?: () => Promise<boolean>) {
			return changePrice(mode, ruleId, interval, async previous => {
				// Check AFTER reading this inventory revision. A late retry cannot reserve a second place
				// for a sale another request has already marked ready, fulfilled and removed from held.
				if (preparingPayment && !await preparingPayment()) return { value: false };
				if (Object.hasOwn(previous.held, attemptId)) return { value: true };
				const state = availability(previous, now);
				if (state.ended) throw new OfferError("This membership offer has ended.");
				if (state.remaining === 0) throw new OfferError("All places for this membership offer are purchased or reserved.");
				if (previous.limit === null && !preparingPayment) return { value: false };
				return { value: true, save: { ...previous, held: { ...previous.held, [attemptId]: expiresAt } } };
			});
		},
		settle(mode: ProcessorMode, ruleId: string, interval: OfferInterval, attemptId: string, sold: boolean) {
			return changePrice(mode, ruleId, interval, previous => {
				if (!Object.hasOwn(previous.held, attemptId)) return { value: undefined };
				const held = { ...previous.held };
				delete held[attemptId];
				return { value: undefined, save: { ...previous, held, sold: previous.sold + (sold ? 1 : 0) } };
			});
		},
	};
}

export type OfferRepository = ReturnType<typeof createOfferRepository>;
