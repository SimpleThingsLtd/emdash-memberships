Install Memberships 0.6.2 on EmDash 1.8.0. Use Node.js 22.16+ for Astro 6 or 22.23.4+ for Astro 7. This guide needs no permissions. The npm package handles payments and access.

```bash
pnpm add --save-exact @simplethingsltd/emdash-memberships@0.6.2
```

1. Register `emCashPlugin()` in the `plugins` array passed to `emdash()` in `astro.config.mjs`. Set `PUBLIC_SITE_URL` to your public origin. Configure a verified email sender. Local `astro dev` prints sign-in links in the terminal.
2. Set `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` on the server, or set `EMDASH_ENCRYPTION_KEY` and connect Stripe in **Memberships → Connections**. Live purchases require `EM_CASH_CHECKOUT_ENABLED=true`.
3. Send events to `/_emdash/api/plugins/em-cash/stripe-webhook`. Resend a test event from Stripe Workbench and check delivery in Connections.
4. Add account and membership pages. Render `EmCashPaywall` on gated articles. Mount `membershipCheckoutForm(request)` at `POST /membership/checkout`. Include `EmCashSignInCheck` on the account form. Pass `website` and `cf-turnstile-response` to `requestSignInLink` as `website` and `humanToken`. Confirm links with a same-site POST. [Theme files](https://emdashmemberships.com/examples.md)
5. On a new D1 site, [prepare the indexes before the first sign-in](https://emdashmemberships.com/changelog#first-sign-in). Rehearse on a copy. Skip this step if you already have members.
6. Choose a public title field. Configure `em-cash-search.json` and run `pnpm exec em-cash-protected-search local` for SQLite or use `staging` or `production` for D1. Check that a phrase from the paid body stays out of results and suggestions.

For Turnstile, set both keys for the reader hostname. The challenge requires JavaScript. [Setup instructions](https://emdashmemberships.com/start.md)

On Workers, run the timer every minute. [Test a busy hour](https://emdashmemberships.com/changelog/0.6.2). An EmDash backup can exceed 50 D1 calls. Check the archive.
