// Starter membership checkout route, written by `emdash-memberships init`.
//
// This is identical to the reference implementation published at
// https://emdashmemberships.com/examples.md (src/pages/membership/checkout.ts).
// `test/init-templates-match-examples.test.mjs` checks the two stay byte
// identical, since there is nothing site-specific left to trim here.
import type { APIRoute } from "astro";
import { membershipCheckoutForm } from "@simplethingsltd/emdash-memberships/site";

export const POST: APIRoute = ({ request }) => membershipCheckoutForm(request);
