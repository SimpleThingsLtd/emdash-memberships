import { experimental_AstroContainer as AstroContainer } from "astro/container";
import { describe, expect, it, vi } from "vitest";

import EmCashPaywall from "../components/EmCashPaywall.astro";

// The standalone Astro container has no EmDash settings database.
vi.mock("emdash", async (importOriginal) => ({
	...(await importOriginal<typeof import("emdash")>()),
	getPluginSetting: async () => null,
}));

const locator = {
	collection: "posts",
	entryId: "01J00000000000000000000001",
	slug: "demo-post",
};

function makePaywall(overrides: Record<string, unknown> = {}) {
	return {
		priceUsd: 0.5,
		currency: "usd",
		model: "per-article",
		previewWords: 150,
		stripeEnabled: true,
		x402Enabled: false,
		contentId: "posts/demo-post",
		offers: [],
		trialDays: null,
		plans: [],
		...overrides,
	};
}

/** Visible markup inside the paywall <aside>, excluding the inline <script>. */
function asideHtml(rendered: string): string {
	const match = rendered.match(/<aside[\s\S]*?<\/aside>/);
	if (!match) throw new Error(`Expected <aside> in rendered output:\n${rendered}`);
	return match[0];
}

async function renderPaywall(props: Record<string, unknown>) {
	const container = await AstroContainer.create();
	return container.renderToString(EmCashPaywall, {
		props,
		request: new Request("https://example.com/posts/demo-post"),
	});
}

describe("EmCashPaywall component", () => {
	it("renders the one-time card price, deadline, places and optional code in the native purchase form", async () => {
		const endsAt = "2027-01-02T12:00:00.000Z";
		const html = asideHtml(await renderPaywall({ locator, paywall: makePaywall({ oneTimeOffer: {
			promotionCodes: true, availability: { remaining: 3, ended: false, endsAt },
		} }) }));
		expect(html).toContain("3 places available.");
		expect(html).toContain(`datetime="${endsAt}"`);
		expect(html).toContain('name="promotionCode"');
		expect(html).toContain('action="/membership/checkout"');
		expect(html).toContain("data-em-cash-purchase-verification");
	});

	it.each(["per-article", "per-article-expiring", "day-pass", "metered-free"])(
		"shows plain reader copy without model jargon or x402/crypto wording for %s when x402 is off",
		async (model) => {
			const html = asideHtml(
				await renderPaywall({
					locator,
					paywall: makePaywall({ model, x402Enabled: false }),
				}),
			);

			expect(html).toContain("Continue reading for $0.50");
			expect(html).toContain("You have read the first 150 words. Pay $0.50 by card to keep reading.");
			expect(html).toContain("Pay by card");
			expect(html).not.toMatch(/uses the|single article unlock|timed article unlock|24 hour access pass|metered access|\bmodel\b/i);
			expect(html).not.toContain(model);
			expect(html).not.toMatch(/x402|crypto/i);
		},
	);

	it("offers x402/crypto wording, button, and panel when x402 is enabled on a non-membership rule", async () => {
		const html = asideHtml(
			await renderPaywall({
				locator,
				paywall: makePaywall({ model: "per-article", x402Enabled: true }),
			}),
		);

		expect(html).toContain("Pay $0.50 by card or with crypto via x402 to keep reading.");
		expect(html).toContain("Pay with crypto");
		expect(html).toContain("PAYMENT-REQUIRED");
		expect(html).not.toMatch(/uses the|single article unlock|\bmodel\b/i);
	});

	it("never offers x402/crypto on a membership rule", async () => {
		const html = asideHtml(
			await renderPaywall({
				locator,
				paywall: makePaywall({
					model: "subscription",
					x402Enabled: true,
					offers: [{ interval: "month", priceUsd: 9 }],
				}),
			}),
		);

		expect(html).toContain("Become a member to keep reading");
		expect(html).not.toMatch(/x402|crypto/i);
	});

	it("carries the article locator on each multi-plan checkout button", async () => {
		const plans = ["plan-one", "plan-two"].map((ruleId) => ({
			ruleId, name: ruleId, scopeType: "site", scopeKey: "default",
			currency: "usd", offers: [{ interval: "month", price: 10 }],
		}));
		const html = asideHtml(await renderPaywall({ locator, paywall: makePaywall({ model: "subscription", plans }) }));
		const checkouts = [...html.matchAll(/data-em-cash-plan[^>]*data-checkout-payload="([^"]+)"/g)]
			.map((match) => JSON.parse(match[1]!.replace(/&(?:quot|#34|#x22);/g, '"')));
		expect(checkouts).toMatchObject(plans.map(({ ruleId }) => ({ ruleId, origin: locator })));
	});

	it("renders the default eyebrow, supports overriding it, and hides it when empty", async () => {
		const defaultHtml = asideHtml(await renderPaywall({ locator, paywall: makePaywall() }));
		expect(defaultHtml).toMatch(
			/<div class="em-cash-paywall__eyebrow"[^>]*>Protected by EmDash Memberships<\/div>/,
		);

		const customHtml = asideHtml(
			await renderPaywall({ locator, paywall: makePaywall(), eyebrow: "Subscriber exclusive" }),
		);
		expect(customHtml).toMatch(
			/<div class="em-cash-paywall__eyebrow"[^>]*>Subscriber exclusive<\/div>/,
		);
		expect(customHtml).not.toContain("Protected by EmDash Memberships");

		const hiddenHtml = asideHtml(
			await renderPaywall({ locator, paywall: makePaywall(), eyebrow: "" }),
		);
		expect(hiddenHtml).not.toContain("em-cash-paywall__eyebrow");
		expect(hiddenHtml).not.toContain("Protected by EmDash Memberships");
	});
});
