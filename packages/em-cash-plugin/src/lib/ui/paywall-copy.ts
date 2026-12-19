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
}

export interface PaywallCopy {
	eyebrow: string | null;
	title: string;
	summary: string;
}

/**
 * Plain-language reader copy for EmCashPaywall. Never exposes internal rule
 * model names, and mentions x402/crypto only when x402 is actually offered on
 * that rule.
 */
export function buildPaywallCopy(input: PaywallCopyInput): PaywallCopy {
	const rawEyebrow = input.eyebrow === undefined ? DEFAULT_PAYWALL_EYEBROW : input.eyebrow;
	const eyebrow = rawEyebrow.trim() || null;
	const previewLine = input.teaserBlocks === undefined ? `You have read the first ${input.previewWords} words.`
		: input.teaserBlocks > 0 ? `This preview includes up to ${input.teaserBlocks} ${input.teaserBlocks === 1 ? "block" : "blocks"}.` : "";

	if (input.model === "subscription") {
		if (input.dripDays) {
			return {
				eyebrow,
				title: "This post opens after joining",
				summary: `Verified members can read this post after ${input.dripDays} days of membership. Sign in to check your access.`,
			};
		}
		const extra = input.offersPlans
			? " Any of the plans below opens it."
			: input.trialDays
				? ` First-time subscribers get a ${input.trialDays}-day free trial.`
				: "";
		return {
			eyebrow,
			title: "Become a member to keep reading",
			summary: [`This post is for members.`, previewLine + extra, "You can cancel at any time."].filter(Boolean).join(" "),
		};
	}

	const offerLine =
		input.stripeEnabled && input.x402Enabled
			? `Pay ${input.priceLabel} by card or with crypto via x402 to keep reading.`
			: input.stripeEnabled
				? `Pay ${input.priceLabel} by card to keep reading.`
				: input.x402Enabled
					? `Pay ${input.priceLabel} with crypto via x402 to keep reading.`
					: "Unlock this post to keep reading.";

	return {
		eyebrow,
		title: `Continue reading for ${input.priceLabel}`,
		summary: [previewLine, offerLine].filter(Boolean).join(" "),
	};
}
