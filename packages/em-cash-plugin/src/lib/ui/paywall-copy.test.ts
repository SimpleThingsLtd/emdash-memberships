import { describe, expect, it } from "vitest";

import { ruleModels } from "../types.js";
import { buildPaywallCopy, DEFAULT_PAYWALL_EYEBROW } from "./paywall-copy.js";

const INTERNAL_MODEL_JARGON = [
	"per-article",
	"per-article-expiring",
	"day-pass",
	"metered-free",
	"Single article unlock",
	"Timed article unlock",
	"24 hour access pass",
	"Metered access",
	"uses the",
	"model",
];

function makeInput(overrides: Partial<Parameters<typeof buildPaywallCopy>[0]> = {}) {
	return {
		model: "per-article",
		priceLabel: "$0.50",
		previewWords: 150,
		stripeEnabled: true,
		x402Enabled: false,
		offersPlans: false,
		trialDays: null,
		...overrides,
	};
}

describe("buildPaywallCopy", () => {
	it.each(ruleModels)(
		"never exposes the internal model name or x402/crypto wording for %s when x402 is off",
		(model) => {
			const copy = buildPaywallCopy(makeInput({ model, x402Enabled: false }));
			const visible = `${copy.eyebrow ?? ""} ${copy.title} ${copy.summary}`;

			for (const term of INTERNAL_MODEL_JARGON) {
				expect(visible.toLowerCase()).not.toContain(term.toLowerCase());
			}
			expect(visible).not.toMatch(/x402|crypto/i);
		},
	);

	it("uses plain card-payment language for one-off rules when only Stripe is enabled", () => {
		const copy = buildPaywallCopy(
			makeInput({ model: "per-article", priceLabel: "£2.00", previewWords: 120 }),
		);

		expect(copy.title).toBe("Continue reading for £2.00");
		expect(copy.summary).toBe("You have read the first 120 words. Pay £2.00 by card to keep reading.");
	});

	it("mentions crypto via x402 only when x402 is actually offered on a non-membership rule", () => {
		const both = buildPaywallCopy(
			makeInput({ model: "per-article", stripeEnabled: true, x402Enabled: true }),
		);
		expect(both.summary).toBe(
			"You have read the first 150 words. Pay $0.50 by card or with crypto via x402 to keep reading.",
		);

		const x402Only = buildPaywallCopy(
			makeInput({ model: "day-pass", stripeEnabled: false, x402Enabled: true }),
		);
		expect(x402Only.summary).toBe(
			"You have read the first 150 words. Pay $0.50 with crypto via x402 to keep reading.",
		);
	});

	it("never mentions x402 or crypto on a membership paywall even if x402Enabled is passed", () => {
		const copy = buildPaywallCopy(
			makeInput({ model: "subscription", x402Enabled: true, trialDays: 7 }),
		);

		expect(copy.title).toBe("Become a member to keep reading");
		expect(copy.summary).toBe(
			"This post is for members. You have read the first 150 words. First-time subscribers get a 7-day free trial. You can cancel at any time.",
		);
		expect(copy.summary).not.toMatch(/x402|crypto/i);
	});

	it("uses plain unlock language when neither Stripe nor x402 is enabled", () => {
		const copy = buildPaywallCopy(
			makeInput({ model: "per-article", stripeEnabled: false, x402Enabled: false }),
		);

		expect(copy.summary).toBe("You have read the first 150 words. Unlock this post to keep reading.");
		expect(copy.summary).not.toMatch(/x402|crypto|stripe|model/i);
	});

	it("defaults the eyebrow, allows overriding it, and hides it when empty", () => {
		expect(buildPaywallCopy(makeInput()).eyebrow).toBe(DEFAULT_PAYWALL_EYEBROW);
		expect(buildPaywallCopy(makeInput({ eyebrow: "Members only" })).eyebrow).toBe("Members only");
		expect(buildPaywallCopy(makeInput({ eyebrow: "" })).eyebrow).toBeNull();
		expect(buildPaywallCopy(makeInput({ eyebrow: "   " })).eyebrow).toBeNull();
	});
});
