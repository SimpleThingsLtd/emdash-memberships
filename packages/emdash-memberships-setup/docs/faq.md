## Does this plugin charge a fee?

No. The publisher keeps the Stripe revenue. There is no application fee.

## What does the free package include?

Native Memberships 0.6.1 includes Stripe subscriptions, per-article sales, metered reads, verified free reader accounts, owner grants and a Restrict Content Pro importer. A publisher can offer first-time subscription trials, take Stripe promotion codes and sell team memberships by the seat. A gift recipient verifies their email to redeem the offer. x402 is available for individual articles when the publisher enables it.

## Can I see which article brought in a subscriber?

Open **Memberships → Business → Signups by article**, or open the membership panel on a published entry. A free signup counts when the reader confirms their email. A paid signup counts on their first positive subscription payment. A free trial followed by two paid invoices gives the article one paid signup. Readers whose source is unknown appear under **Unattributed**.

## What does a free reader account open?

It lets the reader sign in by email. A paid article still requires an entitlement, such as a purchase or a publisher's grant.

## What does assisted setup cost?

Assisted launch is US$249. A Restrict Content Pro rehearsal is US$750, and the live cutover is quoted after that rehearsal.

## How do I get help?

Email support@emdashmemberships.com, for setup questions and for paid launch or migration work. Report security problems to security@emdashmemberships.com only.

## Can I change the reader cookie or sign-in limits?

Pass `readerSignIn` to `emCashPlugin()`. For example, `{ cookieName: "publication_member", linkTtlMinutes: 10, sessionTtlDays: 30 }` sets the cookie name and lifetimes for new links and sessions. `maxLinksPerEmailPerHour` and `maxLinksPerIpPerHour` set the request limits. Changing the cookie name asks existing readers to sign in again.
