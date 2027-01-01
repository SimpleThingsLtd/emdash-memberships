## Does Memberships take a cut?

No. You pay Stripe’s processing fees, hosting and email costs.

## What can I offer?

Use Memberships 0.7.0 for recurring plans, one-off purchases, free accounts, metered reading and teams. You can offer trials, promotion codes and gifts, grant access yourself and import members from Restrict Content Pro. You can also enable x402 payments for individual articles.

## Can I review applications?

Enable approval on a free plan. Readers see pending requests.

## What can a free member see?

[Open the sample course as Bea](https://sandbox.emdashmemberships.com/?as=bea). Her free account opens the first two lessons. Switch to Kit to try the course, or Maya to see the printmaker’s notes. Ellis cancelled Studio and still has the workshop they bought separately.

## Which article brought in a subscriber?

Open **Memberships → Business → Signups by article** or the membership panel on a published entry. Free signups count when the reader confirms their email. A paid signup counts on the first positive subscription payment. A trial followed by two paid invoices gives the article one paid signup. Unknown sources appear under **Unattributed**.

## Where can I see the code?

[Memberships 0.7.0 source and tests](https://github.com/SimpleThingsLtd/emdash-memberships/tree/memberships-v0.7.0) · [Report a bug](https://github.com/SimpleThingsLtd/emdash-memberships/issues)

## Can you help me set up or move a site?

Email support@emdashmemberships.com. Assisted launch costs US$249. A Restrict Content Pro rehearsal costs US$750. We quote the live move separately. Send security reports privately to security@emdashmemberships.com.

## Can I change the reader cookie or sign-in limits?

Pass `readerSignIn` to `emCashPlugin()`. Set `cookieName`, `linkTtlMinutes` and `sessionTtlDays` for new links and sessions. Set `maxLinksPerEmailPerHour` and `maxLinksPerIpPerHour` to limit requests. Changing the cookie name asks existing readers to sign in again.
