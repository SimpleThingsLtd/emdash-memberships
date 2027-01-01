import { interpolate, readerMessages, type ReaderLocale } from "./locale/index.js";

export const DEFAULT_PAYWALL_EYEBROW = "Protected by EmDash Memberships";

export interface PaywallCopyInput {
	model: string;
	priceLabel: string;
	previewWords: number;
	teaserBlocks?: number;
	stripeEnabled: boolean;
	x402Enabled: boolean;
	offersPlans: boolean;
	trialDays: number | null;
	dripDays?: number;
	eyebrow?: string;
	/** The reader's locale. Defaults to English, unchanged from before locale support existed. */
	locale?: ReaderLocale | string;
}

export interface PaywallCopy {
	eyebrow: string | null;
	title: string;
	summary: string;
}

/**
 * Plain-language reader copy for EmCashPaywall, in the reader's locale.
 * Never exposes internal rule model names, and mentions x402/crypto only
 * when x402 is actually offered on that rule.
 */
export function buildPaywallCopy(input: PaywallCopyInput): PaywallCopy {
	const t = readerMessages(input.locale).paywall;
	const rawEyebrow = input.eyebrow === undefined ? t.eyebrowDefault : input.eyebrow;
	const eyebrow = rawEyebrow.trim() || null;
	const previewLine =
		input.teaserBlocks === undefined
			? interpolate(t.previewWords, { words: input.previewWords })
			: input.teaserBlocks > 0
				? interpolate(input.teaserBlocks === 1 ? t.previewBlocksOne : t.previewBlocksOther, {
						count: input.teaserBlocks,
					})
				: "";

	if (input.model === "subscription") {
		if (input.dripDays) {
			return {
				eyebrow,
				title: t.dripTitle,
				summary: interpolate(t.dripSummary, { days: input.dripDays }),
			};
		}
		const extra = input.offersPlans
			? t.membershipOffersPlans
			: input.trialDays
				? interpolate(t.membershipTrial, { days: input.trialDays })
				: "";
		return {
			eyebrow,
			title: t.membershipTitle,
			summary: [t.membershipForMembers, previewLine + extra, t.membershipCancelAnytime]
				.filter(Boolean)
				.join(" "),
		};
	}

	const offerLine =
		input.stripeEnabled && input.x402Enabled
			? interpolate(t.offerBoth, { price: input.priceLabel })
			: input.stripeEnabled
				? interpolate(t.offerStripeOnly, { price: input.priceLabel })
				: input.x402Enabled
					? interpolate(t.offerX402Only, { price: input.priceLabel })
					: t.offerNone;

	return {
		eyebrow,
		title: interpolate(t.priceTitle, { price: input.priceLabel }),
		summary: [previewLine, offerLine].filter(Boolean).join(" "),
	};
}
