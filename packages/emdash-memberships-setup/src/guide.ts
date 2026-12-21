import type { BlockResponse } from "@emdash-cms/blocks";

export const SETUP_STEPS = [
	"pnpm add --save-exact @simplethingsltd/emdash-memberships@0.6.2",
	"On EmDash 1.8.0, register emCashPlugin() in astro.config.mjs and use server output.",
	"Set PUBLIC_SITE_URL to the site origin. Configure a verified email sender and keep STRIPE_SECRET_KEY and STRIPE_WEBHOOK_SECRET on the server. Test with Stripe in sandbox mode.",
	"Send Stripe webhooks to /_emdash/api/plugins/em-cash/stripe-webhook.",
	"Add /membership, /account and POST /membership/checkout. The Field Notes theme files at https://emdashmemberships.com/examples.md show the purchase form, email check and Article markup.",
	"On a new D1 site, prepare the indexes before the first sign-in. Skip this on an existing membership site. See https://emdashmemberships.com/changelog#first-sign-in",
	"After gating a post, run em-cash-protected-search with local, staging, or production. Use a public title field. Check that a phrase from the paid body stays out of results and suggestions.",
	"On Cloudflare Workers, run the timer every minute. Check a restart and your busiest hour on a copy. An EmDash backup can exceed 50 D1 calls. Check the archive. See https://emdashmemberships.com/changelog/0.6.2",
] as const;

export function renderSetupGuide(): BlockResponse {
	return {
		blocks: [
			{ type: "header", text: "EmDash Memberships" },
			{
				type: "section",
				text: "This page does not install the paywall. It requests no permissions. Install @simplethingsltd/emdash-memberships from npm and register it as a native plugin.",
			},
			...SETUP_STEPS.map((step, index) => ({
				type: "section" as const,
				text: `${index + 1}. ${step}`,
			})),
		],
	};
}
