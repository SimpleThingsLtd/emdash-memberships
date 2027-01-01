# @simplethingsltd/emdash-memberships

Give a member a class library, offer two levels of the same lesson or let
someone buy a single workshop. Members sign in by email and can come back
on another device. A separate workshop purchase survives cancellation of
their monthly plan.

The native plugin runs on EmDash with Astro, using Node/SQLite or Cloudflare
Workers/D1. Your theme checks access on the server. Stripe handles card
payments. Hosting, email and payment processing are separate costs.

Read the dated release posts for changes, supported hosts and upgrade instructions. [Website changelog](https://emdashmemberships.com/changelog) · [GitHub Releases](https://github.com/SimpleThingsLtd/emdash-memberships/releases)

Works with `emdash` 1.4 to 1.8, `astro` 6 or 7 and React 18 or 19. Astro 7 needs
Node.js 22.23.4 or newer.

Memberships 0.7.0 supports the search tables in EmDash 1.8.0 through
migration 102. Test the upgrade on a backup. After rebuilding search, check
that a public title finds the right article and a phrase from the paid body
returns nothing in either results or suggestions. [Protected search](#keep-gated-bodies-out-of-search)

On EmDash 1.4, update to 0.7.0 to list and serve private downloads. Existing
file definitions and per-member allowances carry over without a migration.

New Workers site? [Prepare D1 before the first sign-in](https://emdashmemberships.com/changelog#first-sign-in).
Only use the SQL for your exact versions on a new installation. Skip this step
if people have already joined, paid or signed in.

On Cloudflare Workers, keep the EmDash timer running every minute. With the
standard schedules, Memberships leaves the first minute of each hour for
EmDash housekeeping. Member updates resume at one minute past the hour.
Billing recovery runs at one minute past, gifts at two, queued email at
three and Mailchimp at four, where enabled. A missed check can still run
at five minutes past. Custom schedules and Node keep their own timings.

Workers check up to two queued membership emails each pass, or one when
the host has already done more work. This applies on paid Workers too.
Allow for 12 to 24 attempts an hour on the normal timer, including retries.
Node still checks up to ten per pass. Immediate mail, such as a sign-in
link, does not wait for this queue.

Test a restart and your busiest hour on a private copy. Check that EmDash
reads the backup settings and updates its scheduler heartbeat. If your
timer only runs on the hour, deliveries can take hours. Restore the
minute timer before accepting orders. A busy queue or another plugin can
still take a Worker past the account's limit.

To see which articles brought in readers, open **Memberships → Business → Signups by article**. It counts confirmed free signups and first paid
subscriptions separately. [Membership reporting](#membership-reporting)

`@emdash-cms/admin` and `@emdash-cms/blocks` are peer dependencies, so the
plugin uses the copies your `emdash` brings. pnpm does this on its own.
npm installs the newest 1.x for a missing peer, so on an older EmDash it can add
a second copy. If `npm ls @emdash-cms/admin` shows two versions, add both at your
EmDash version, for example
`npm install --save-exact @emdash-cms/admin@1.5.0 @emdash-cms/blocks@1.5.0`.
Change them together with `emdash` when you upgrade.

[Report a bug](https://github.com/SimpleThingsLtd/emdash-memberships/issues)
with a minimal example. Keep member details and credentials private.
Send security reports to security@emdashmemberships.com.

For help with setup, email support@emdashmemberships.com. Assisted launch
costs US$249. A Restrict Content Pro rehearsal costs US$750. We quote the
live move separately after the rehearsal.

## Quickstart

Get one membership page, one account page, and one gated post taking a Stripe
test payment.

### 1. Install `@simplethingsltd/emdash-memberships`

```bash
pnpm add @simplethingsltd/emdash-memberships
# or with npm:
npm install @simplethingsltd/emdash-memberships
```

`emdash`, `astro` and `react` are peer dependencies: the site's own copies
are used, so a site never has two. `better-sqlite3` and `wrangler` are
optional peers, needed only for the protected search migration below.

### 2. Register the plugin

```js
// astro.config.mjs
import { defineConfig } from "astro/config";
import emdash from "emdash/astro";
import { emCashPlugin } from "@simplethingsltd/emdash-memberships";

export default defineConfig({
	output: "server",
	integrations: [
		emdash({
			// ...database, storage
			plugins: [emCashPlugin()],
		}),
	],
});
```

### 3. Connect Stripe

**From the admin (recommended), once your host has `EMDASH_ENCRYPTION_KEY` set:** open **Memberships → Connections → Set up or recover Stripe**, enter the account ID and mode from Stripe Workbench and a restricted key, then select **Verify account and connect**. This also registers and encrypts the webhook for you, so there is no `STRIPE_WEBHOOK_SECRET` to copy by hand. EmDash Memberships never generates or stores the host encryption key itself; run `emdash secrets generate` and set it in the host's secret store first. See [Connect Stripe from the admin](#connect-stripe-from-the-admin) below for the exact key permissions and webhook events.

**With environment variables, as the alternative** (or when there is no host encryption key yet): add these three to `.env` to take a Stripe test payment. Keep `.env` out of git. In production, put the same values in the host's secret store, not in the repository:

```env
STRIPE_SECRET_KEY=sk_test_...
STRIPE_WEBHOOK_SECRET=whsec_...
PUBLIC_SITE_URL=http://localhost:4321
```

- `STRIPE_SECRET_KEY` (test secret `sk_test_...` or restricted `rk_test_...`)
  enables Stripe Checkout. Test mode is open by default; live keys also require
  `EM_CASH_CHECKOUT_ENABLED=true`.
- `STRIPE_WEBHOOK_SECRET` verifies events posted to
  `/_emdash/api/plugins/em-cash/stripe-webhook`. Locally, forward them with
  `stripe listen --forward-to http://localhost:4321/_emdash/api/plugins/em-cash/stripe-webhook`.
- `PUBLIC_SITE_URL` sets the origin for Stripe return URLs and emailed sign-in
  links.

In **Membership emails**, administrators can edit and preview plain-text templates, send a sample to their own admin address and inspect the last 50 delivery outcomes. Add `customer.subscription.trial_will_end` to the Stripe webhook for trial reminders. The EmDash scheduler checks pending email every five minutes. A former member who opted in to membership offers can receive an invitation to rejoin seven days after cancellation and the end of prepaid access. Withdrawing consent or holding another current membership suppresses that invitation. Billing notices have independent switches in `EM_CASH_EMAILS`.

A delivery marked **accepted** reached the EmDash email pipeline. A known temporary refusal is retried up to four times. If provider acceptance is uncertain, check the provider’s records before resending.

In local development, `astro dev` prints emailed sign-in links to the terminal,
so you can test the full subscription flow without configuring an email
provider first.

#### Connect Stripe from the admin

Environment credentials work on Node and on Workers with `nodejs_compat`. In **Memberships → Connections → Set up or recover Stripe**, choose **Verify environment account and mode** to check them. The Stripe account API identifies the account and its balance identifies test or live mode.

For site-managed credentials, set `PUBLIC_SITE_URL` to the site's public HTTPS base URL. Generate a host encryption key with `emdash secrets generate` and set `EMDASH_ENCRYPTION_KEY` in the host's secret store. Open **Set up or recover Stripe** as an EmDash administrator, enter the account ID and mode shown in Stripe Workbench, enter a restricted key, then select **Verify account and connect**. For this setup the key needs account and balance reads and webhook endpoint read/write access. Importing prices uses Prices and Products reads. Allow Events reads for delivery checks and for processing an adopted or manually rotated signing secret. Retain the Checkout, subscription, invoice and billing portal permissions the site uses.

Memberships registers the endpoint at the URL shown in Connections and encrypts the credential pair with the host key. It checks every page of the account's endpoint list before creating one. If setup is interrupted, refresh and reconnect to the same account. If an endpoint already exists, Stripe Workbench shows its signing secret. Paste that secret to adopt the endpoint. The endpoint must be enabled for this account and deliver all events or the following event types.

- `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `checkout.session.expired` and `checkout.session.async_payment_failed`
- `customer.subscription.created`, `updated`, `deleted`, `paused`, `resumed`, `trial_will_end`, `pending_update_applied` and `pending_update_expired` under the same prefix
- `invoice.paid`, `invoice.payment_succeeded`, `invoice.payment_failed` and `charge.refunded`
- `charge.dispute.created`, `charge.dispute.closed` and `radar.early_fraud_warning.created`

Return to **Connections** and resend a recent event from Stripe Workbench. A signed delivery, a scheduler execution and an accepted sign-in email each have their own evidence. Confirm receipt of email in the destination inbox. Live purchases require `EM_CASH_CHECKOUT_ENABLED=true` with either connection method.

To replace a revoked key, reopen setup for the same account and mode. After a signing-secret rotation, enter the current secret from the registered endpoint and resend an event. During host-key rotation, keep the previous host key in the EmDash key list until you have reconnected and saved the pair under the new key. If the key was lost, supply both Stripe credentials again or configure both environment secrets and select **Use environment credentials**. This verifies the environment account and mode and removes the encrypted connection record.

#### Publish, replace or retire a Stripe price

Open **Memberships**, edit a saved access plan, and find **Stripe prices**. A monthly membership can also offer yearly billing. A yearly-only membership accepts a yearly Price. Article and 24-hour pass rules accept a one-time Price. New plans use their inline amounts until you choose a Stripe Price.

Enter the amount for the interval and select **Review monthly price**, **Review yearly price** or **Review one-time price**. The editor shows the proposed Product, Price amount, currency, Stripe account and mode, and the current terms existing subscribers keep. An administrator selects **Publish price** to confirm. The monthly and yearly Prices share a site-owned Product. An interval with an existing product-scoped coupon keeps its original Product. The site's Stripe key needs account and balance reads, Product and Price reads, and permission to create Products and write Prices.

To replace a price, review and publish a new amount for the same interval. Stripe creates a new Price. The site's lookup key moves to it and new readers see the new amount. Existing subscriptions retain their agreed Price. A Checkout already in progress keeps its original sale and discount. A place cap and its reservations stay with the offer.

Use **Review retirement** to close the interval to new card purchases. The confirmation names the Price Stripe will archive. Stripe Payment Links that use it can stop accepting new payments. Existing subscriptions, purchased access, payments and refunds keep their records. To reopen the interval, publish a new Price, import an active one or select **Use inline pricing**. If saving was interrupted, reopen the same plan and select **Retry confirmed change**. Memberships looks up the original operation in Stripe before making another Price.

To import, enter the existing `price_…` ID. Choose an active, fixed, single-currency, per-unit Price in the site's checkout currency. Recurring Prices must bill one licensed unit monthly or yearly. Configure trials on the membership plan. Each new Checkout verifies the connected account, mode, Product and terms. If an imported Price becomes unavailable, import an active replacement or choose inline pricing.

Retiring an imported Price closes the offer on this site and leaves the provider's Price available elsewhere. When replacing an import, choose a site-owned Product or explicitly confirm permission to add a Price to the imported Product. Use the existing Product to preserve promotion codes scoped to it. Gift and founding offers use the separate **Gifts and founding memberships** editor and store the quoted one-time terms with each purchase.

### 4. Wire up the three pages

Run `npx emdash-memberships init` to write a starting membership page, account
page and one protected example page straight into `src/pages`, built from the
same [Field Notes theme files](https://emdashmemberships.com/examples.md)
published there. It refuses to overwrite a file you already have unless you
pass `--force`, supports `--dry-run`, and takes `--collection` and
`--pages-dir` for a collection or layout other than the default. It makes no
network request and needs nothing configured first. Run
`npx emdash-memberships doctor` afterwards (or any time later) to check an
existing site statically against the same contract: the three pages exist,
a page that calls a Memberships function sends `Cache-Control: private,
no-store`, a `POST` handler checks `isSameSitePost()`, the sign-in page
includes the sign-in check, and every gated collection is listed in
`em-cash-search.json`.

Or start from the theme files directly and connect these routes to your own collections and layout.

1. **Membership page (`src/pages/membership.astro`)** — calls
   `finalizeCheckoutReturn()`, `ensureReaderCookie()`, `getMembershipStatus()`,
   and `listMembershipPlans()`, sends `Cache-Control: private, no-store`, and
   renders `<EmCashSubscribe>` for available plans or `<EmCashMembership>` for
   existing members.
2. **Account & sign-in page (`src/pages/account.astro`)** — handles emailed
   sign-in links with `requestSignInLink()`, `completeSignIn()`, and
   `signOut()` (guarding every form `POST` with `isSameSitePost()`), renders
   `<EmCashMembership>` for Stripe's billing portal, and sends
   `Cache-Control: private, no-store` and `Referrer-Policy: same-origin`.
3. **Gated post page (`src/pages/posts/[slug].astro`)** — calls
   `resolveProtectedPostRequest()` (or `resolveEntryAccess()` for any
   collection), picks preview or full content with `selectPostResponseBlocks()`,
   sets `Cache-Control: private, no-store` when a rule applies, and renders
   `<EmCashPaywall>` when `!gate.hasAccess && gate.paywall`.

```astro
---
import EmCashSubscribe from "@simplethingsltd/emdash-memberships/components/EmCashSubscribe.astro";
import EmCashMembership from "@simplethingsltd/emdash-memberships/components/EmCashMembership.astro";
import EmCashPaywall from "@simplethingsltd/emdash-memberships/components/EmCashPaywall.astro";
import "@simplethingsltd/emdash-memberships/styles.css"; // optional
---
<EmCashSubscribe plans={plans} returnPath="/membership" />
<EmCashMembership returnPath="/account" ruleId={membership.ruleId} membershipKey={membership.membershipKey} />
<EmCashPaywall locator={{ collection: "posts", entryId: post.data.id, slug }} paywall={gate.paywall} />
```

Create a membership plan or protect a post in EmDash Admin (`/_emdash/admin`),
open `/membership` or the gated post, and complete a Stripe test checkout.
After you gate a post, run `em-cash-protected-search` so the paid body is
removed from the public search index. See [Keep gated bodies out of search](#keep-gated-bodies-out-of-search).

### Protect a published entry

Open a published entry in the editor and find **Membership protection** in
the access field. Choose an existing membership plan, then protect this
entry, its collection or one of its assigned tags or categories. In other collections or themes, add a string
field with the widget `em-cash:post-access-status` to expose the same controls.
EmDash editors and administrators can apply protection. The route checks
both the CMS permission and the authenticated user's role. This workflow
for entries and collections has been exercised locally on EmDash 1.4, 1.5, 1.6, 1.7 and 1.8.
The tag and category workflow has been exercised against EmDash 1.5, 1.7 and 1.8.

The chosen plan also opens the selected target. Its original scope, Stripe
prices and existing subscriptions stay in place. Active site and collection
memberships, exact article grants, purchases and passes still work wherever
they already cover the entry. A collection rule covers existing and future
entries, subject to entry and term overrides. The editor shows a preview for
an anonymous reader, a signed-in reader without access and a reader with
a selected plan. It lists all eligible plans when terms overlap. The preview never creates a reader,
grants access, records a view or starts checkout.

Select the same scope in the editor to change its plan or remove the
protection. Removing it restores the next applicable rule and may make the
entry public. A referenced plan can be renamed or repriced. Changing its
scope or access model, or deleting it, requires changing or removing its
editor protections first. If a target is already missing, the editor shows
its ID and offers a replacement or removal. Existing covering entitlements
still work while the selected plan is unavailable.

#### Quick settings: free, signed-in, or a plan

The **Membership protection** field also has a **Quick settings** panel for
this exact entry, so an editor can set the common cases without opening
**Access conditions**: **Always free**, **Any signed-in reader**, or **A
plan**, plus the teaser length shown to a refused reader, in paragraphs
(Portable Text blocks). The length selector offers 0 to 10 by default and
keeps a higher value already set on the entry (up to the existing 0–50
maximum) selectable, so switching to another quick choice does not silently
shrink it. Leaving the length unset uses the rule's plain word preview
instead of a paragraph-limited teaser.

A quick choice writes this entry's own direct rule, same as picking a plan
in the main panel; the two controls edit the same rule, so changing one is
reflected in the other after a save. Choosing **No quick setting** removes
this entry's own rule and falls back to whatever broader rule applies next
(its translation, a tag or category, the collection, or the site). The
reader preview below both controls updates immediately. **Access
conditions** is still the place for a reader requirement (verified sign-in
or a named capability), a priority, a locked-view redirect, or a free
window; the quick panel does not replace it and does not change a rule set
that way beyond its own free, signed-in or plan choice.

### Direct protection across translations

A direct, per-entry rule (**Membership protection** set on exactly this
entry) follows that entry's translations when EmDash's i18n is configured.
If the English edition of an article has its own rule and the French
edition has none, the French edition is gated by the English rule too: same
price, model and preview. An explicit rule saved on the French edition
still wins outright over the English one. The **Membership protection**
field and its **Quick settings** panel show "inherited from a translation"
in that case, and either one can set the French edition's own rule, which
then governs it from then on, exactly as before.

A purchase, pass or x402 payment made while reading the translation that
owns the rule also opens every other translation currently governed by it.
A purchase made while reading a translation that has no rule of its own
(and is only gated through this fallback) opens that translation, but not
others in the group; buy on the edition that owns the rule to open the
whole group. A site with a single locale is unaffected: this only applies
once a second locale exists for an entry.

### Protect a tag or category

An administrator can open **Tags and categories** in the EmDash plugin menu, choose a term, click **Review term**, select an existing plan and click **Save protection**. This works before any entries use the term. An editor can manage a term already assigned to a published entry in its **Membership protection** field. Changing the plan there applies across all collections using that term.

The paywall checks an entry’s own rule first, then the most specific matching path, then the directly assigned tags and categories. If several terms match, any one of their selected plans can open the entry. The paywall lists each available plan once. With no matching term or path rule, it checks the collection and then the site. Existing article purchases, grants, passes and covering memberships continue to work, subject to any explicitly configured member drip delay.

For example, protecting the **Print** category gates an article as soon as the publisher assigns **Print** to it. Removing the category makes the next applicable rule take effect. Assign a parent category directly, or protect its child separately, to include articles in a subcategory. Rules follow EmDash’s assignment IDs when a term is renamed and across its translations. A tag and a category with the same name remain independent. The plugin reads these assignments from EmDash on the server.

### Access conditions

Open **Access conditions** in the Memberships admin menu to review an existing
rule, create a path rule or make an individual entry public. Choose a plan for
a protected path. A path can also be permanently public. For an entry with an
existing rule, select that rule and change **Always free**. Remove a public-only
path to restore its inherited rule.

Under **Create a reader access rule**, name the rule and choose an entry,
collection, assigned taxonomy term, or canonical path. The term selector
includes tags, categories and site-defined taxonomies. Choose **A verified
sign-in** to admit anyone who has confirmed their email, including a free
reader or a reader whose subscription ended. To require a capability such as
`archive`, first give that name to the relevant plans or free accounts in
**Named entitlements**, then select it under **Reader must have**. Each
active plan can grant the capability independently. Losing one plan leaves
access through another in effect.

Choose **Portable Text blocks and paywall** and enter 0–50 blocks. Zero hides
the entire body. Only plain text spans from the first N original blocks are
eligible. Links, embeds and custom blocks in that range keep their payloads
private. **Redirect to a page on this site** accepts a local path such as
`/account`. A refused HTML request for `/posts/welcome` then receives a
private 302 to `/account?from=%2Fposts%2Fwelcome`. The account form carries
that path through email confirmation. If the destination is invalid, the
editor keeps the form open for correction. Readers continue to see the last
saved rule. An entry that resolves to its own destination hides the body.

**Review conditions** also lets an administrator change the requirement,
priority or refusal view on a saved rule. **Existing plan, purchase or
meter** keeps its existing entitlement and billing checks. Choosing a
reader requirement makes mailbox verification or the named capability the
test for the entry. The entry offers no individual Checkout or wallet
payment in that mode. The original plan and price records remain available
for their billing workflows.

Rules resolve in this order:

1. The entry's own `collection/slug` rule, or, with none, a sibling
   translation's own direct rule (see "Direct protection across translations" above).
2. Its canonical URL path. An exact path such as `/lessons/intro` wins over
   a recursive prefix such as `/lessons/**`. The longest matching prefix wins.
   A prefix covers the path itself and descendants on segment boundaries.
3. Directly assigned taxonomy terms.
4. Collection rules.
5. The site default.

Path comparisons are case-sensitive. Query strings, fragments and trailing
slashes are ignored. Use literal URL segments containing letters, numbers,
hyphens or underscores. `/**` matches all paths. EmDash resolves the entry's
canonical route from the published record, including collection URL patterns
and locale, on each request. For collections without a canonical route, the
plugin uses `/<collection>/<slug>`.

Within the winning scope, higher **Priority** wins. A new reader rule
defaults to 1 and stored pricing rules default to 0. Ties use the existing
editor-selected plan first, then creation time and rule ID. At equal
priority, existing pricing rules still share their offers and public
exceptions. A winning reader requirement uses its own conditions.
**Access conditions** shows overlapping rules on the selected target. The
published entry's **Membership protection** panel also explains matches
across assigned terms and previews the anonymous and verified reader responses.

A boolean public flag or an active free window on a governing rule
opens the entry to everyone. A more specific scope supersedes broader
public and paid rules. Enter both window dates with an explicit timezone
(for example `2027-01-01T09:00:00Z` or `2027-01-01T10:00:00+01:00`).
Dates are stored in UTC. The start instant is inclusive and the end is
exclusive. Public reads do not use a metered allowance. When the window ends,
the ordinary pricing and meter again apply.

To make selected articles free, choose a boolean field under **Free when this
entry’s field is checked** and save the rule. An editor can then check that
field on an article and publish the change. To give every new article its
own 72-hour window, choose **Publication date** or a custom date/time field
under **Start each entry’s free interval from**, enter `72` hours and save.
The selectors list fields from the CMS schema. Add a `boolean` or `datetime`
field to the article collection in EmDash if you need a new one.
The article is free from its own start instant until exactly 72 hours later.
Both settings can be used together. Either can open the article independently
of **Always free** and the absolute window.

For rules covering multiple collections, field choices use the field slug.
Each article must have that slug with the selected type in its own collection.
The reader, editor access preview and article Checkout use the published CMS
values. Draft changes take effect on publication. Missing fields, unchecked
flags, invalid dates and future start dates leave ordinary protection in place.
EmDash stores date/time values as instants. A stored date-only value such as
`2028-02-29` starts at midnight UTC. A stored time of day requires a timezone.

Membership rules can specify **Days after joining**. The delay on the winning
rule applies to the scope (equally ranked pricing plans retain their
original creation order). A reader must have signed in by email and hold an active covering
membership for the delay to elapse. Days are full 24-hour periods from the
original subscription creation instant verified with Stripe, or the entitlement's creation instant for complimentary memberships. Existing records without verified Stripe creation evidence use the local creation date until the next successful Stripe sync. Imports retain the verified original date separately from the date of adoption. A renewing subscription keeps its original join date. Expired, revoked or refunded
membership access does not qualify. Under the existing pricing requirement, exact entry entitlements still
open the entry, and public access takes precedence over drip. A day pass does
not satisfy a membership delay. Editor previews include a newly verified
member and a member who has reached the delay.

A capability rule can also specify **Days after joining**. The qualifying
plan must itself grant the capability and meet the delay. A default free
capability qualifies after the reader's recorded free signup reaches the
delay. A rule requiring sign-in alone opens immediately after verification.

Saved rules without these optional fields retain their original behaviour.
Entry routes must continue to disable shared caching, including while a
free window is active. The theme's `resolveEntryAccess` and
`resolveProtectedPostRequest` use the same evaluator as the access route
and editor preview.

In an Astro content route, pass the published entry and verified preview flag
to the package helper, apply its reader cookies, and handle its redirect
before rendering any body. This example uses a `posts` collection with a
Portable Text field named `content`.

```astro
---
import { getEmDashEntry } from "emdash";
import { PortableText } from "emdash/ui";
import { resolveProtectedPostRequest } from "@simplethingsltd/emdash-memberships/site";
import EmCashPaywall from "@simplethingsltd/emdash-memberships/components/EmCashPaywall.astro";

const slug = Astro.params.slug!;
const { entry, isPreview, cacheHint } = await getEmDashEntry("posts", slug);
Astro.cache.set(cacheHint);
Astro.cache.set(false);
const headers = { "Cache-Control": "private, no-store" };
Astro.response.headers.set("Cache-Control", headers["Cache-Control"]);
if (!entry) return new Response(null, { status: 404, headers });
const locator = { collection: "posts", entryId: entry.data.id, slug };
const gate = await resolveProtectedPostRequest({
  request: Astro.request, isPreview,
  content: { ...locator, contentId: `posts/${slug}`, title: entry.data.title,
    url: Astro.url.href, content: entry.data.content },
  stripeSessionId: Astro.url.searchParams.get("session_id"),
  checkoutMode: Astro.url.searchParams.get("em_cash_mode"),
});
for (const { name, value, ...options } of gate.cookies) Astro.cookies.set(name, value, options);
if (gate.redirectTo) return new Response(null, { status: 302, headers: { ...headers, Location: gate.redirectTo } });
if (gate.response) return gate.response;
for (const [name, value] of Object.entries(gate.headers)) Astro.response.headers.set(name, value);
---
<PortableText value={gate.previewBlocks} />
{!gate.hasAccess && gate.paywall && <EmCashPaywall locator={locator} paywall={gate.paywall} />}
```

The private operator tool `members_check_access` accepts the collection,
entry ID and slug, plus the optional email of a known reader. Its simulated
result includes the governing rule, refusal reason and teaser size or
same-site destination. It uses the published fields and leaves the reader's
meter untouched. Private downloads continue to check their own file policy.

### Check the public surfaces

The coverage panel labels database index fields and searchable flags as
**Measured**. It labels the bundled template behaviour as **Declared** by
the configured theme. Actual responses from other themes, exports, external
indexes and previously cached copies are **Unknown**. In M Pass, article
titles and editor-written excerpts are public in search and listings. RSS
still links to articles with an applicable protection rule and omits their descriptions, including during free windows and explicit public overrides. The feed remains conservative because feed descriptions may be retained by subscribers after access changes. Keep private
text out of public metadata fields. Run the protected-search migration
against a reviewed allowlist if the index includes private fields.

The bundled entry routes that can become protected disable shared caching
even while they are public. M Pass RSS responses also use `no-store` so
new protection takes effect on the next request. A legacy word teaser consists of
plain Portable Text spans within the word budget. It omits formatting
marks, link definitions, embeds and custom blocks. The full body keeps its
original formatting.

When the entry editor's **Membership protection** panel is set to protect
a whole collection, it also checks the database directly for a Portable
Text field that collection still flags searchable, and shows a red,
blocking-style banner naming the collection, the field and the exact
`em-cash-protected-search` command if it finds one -- the same fact the
coverage panel's `Measured` row above already states. If the plugin's
runtime cannot reach the database to check, the panel shows a separate,
muted "could not be checked" banner instead of simply showing nothing:
an unmeasured collection is never shown as though it were safe.

---

## Private downloads

A private download is an attachment in a dedicated object store, with its
access policy managed in **Private downloads**. Upload the file outside the
public media storage and add its private object key, attachment filename and
a stable download ID. Choose a verified reader, a named entitlement, one
membership plan, or an exact entry purchase (its `collection/slug` ID).
Named entitlements include the free reader defaults and those supplied by
current plans, gifts, teams and complimentary time. A reader keeps a file
while any qualifying entitlement still applies. Plan downloads check the
specific plan ID. Each request and retry checks the verified session and
current access.

The starter lists eligible files on the reader's account page. On another
private, server-rendered page, call `listMembershipDownloads(request)` from
`@simplethingsltd/emdash-memberships/site`. Each result contains `id`,
`filename` and the reader's `remaining` lifetime uses (null for unlimited).
Pass the ID and filename to `DownloadButton`.

An optional per-member lifetime limit counts distinct download requests by
verified mailbox and download ID. Simultaneous requests compete through an
atomic database compare-and-set. A retry of the same UUID within five minutes
does not consume another use, but still checks current access. A missing
object does not consume a use. Once reserved, a transfer interrupted after
the response begins may be retried with the same UUID. Changing or removing
a download definition retains its usage history, so use a new ID when a new
file should receive a fresh allowance. Download activity records grants,
retries, denials and exhausted limits in plugin analytics, with a hashed
member identifier when available.

### Theme integration

Render the button on a server-rendered member page:

```astro
---
import DownloadButton from "@simplethingsltd/emdash-memberships/components/DownloadButton.astro";
Astro.cache.set(false);
Astro.response.headers.set("Cache-Control", "private, no-store");
---
<DownloadButton id="workshop-notes" label="Download workshop notes" />
```

The component posts the ID and a retry UUID to
`/downloads/workshop-notes`. In your theme, add a
`src/pages/downloads/[id].ts` route and select the adapter for your host.

```ts
import type { APIRoute } from "astro";
import { isSameSitePost, serveMembershipDownload } from "@simplethingsltd/emdash-memberships/site";

// Supply the runtime adapter described below as storage.
export const POST: APIRoute = async ({ request, params, cache }) => {
  cache.set(false);
  if (!isSameSitePost(request)) {
    return new Response("Download unavailable", {
      status: 403, headers: { "Cache-Control": "private, no-store" },
    });
  }
  const form = await request.formData();
  return serveMembershipDownload({
    request,
    id: params.id ?? "",
    requestId: String(form.get("requestId") ?? ""),
    storage,
  });
};
```

The helper uses EmDash's plugin storage and scoped KV in the current request
database. It streams the bytes with `private, no-store`, a safe attachment
filename and `application/octet-stream`. The route does not offer public or
presigned object URLs. Use a dedicated private storage adapter and keep the
ordinary public EmDash media route on its own bucket/directory.

**Node (SQLite).** Create an absolute directory outside the web root (and
outside EmDash's uploads directory), then put files there using the keys
entered in the admin. Pass that directory to the Node adapter in your endpoint.

```ts
import { privateNodeStorage } from "@simplethingsltd/emdash-memberships/node-downloads";
const storage = privateNodeStorage("/absolute/private-downloads");
```

**Cloudflare Workers (D1 + R2).** Create a dedicated R2 bucket with public
access disabled. Add a `PRIVATE_DOWNLOADS` binding to the site's Wrangler
configuration, in every environment that will serve downloads.

```json
{ "binding": "PRIVATE_DOWNLOADS", "bucket_name": "members-private-downloads" }
```

Upload objects using their private keys. Pass the bucket binding to the Worker adapter.

```ts
import { env } from "cloudflare:workers";
import { privateR2Storage } from "@simplethingsltd/emdash-memberships/site";
const storage = privateR2Storage(env.PRIVATE_DOWNLOADS);
```

Check a private file with a permitted account and again after signing out.
If storage is unavailable, return a private 503 response. Leave the file out
of the public media library. Check that a retry within five minutes with
the same request ID only uses one download allowance.

## Membership reporting

Open **Memberships → Business** to see recurring revenue by billing currency, its monthly history and the changes in the selected UTC period. Revenue uses quantity and recurring discounts from Stripe. A once-only coupon affects the first invoice. A trial or zero-due signup enters paid conversion when Stripe confirms its first positive payment. Existing and imported balances enter the report separately. Months before the first observation and prices the configured key cannot verify appear as gaps in the chart.

The member overview counts one account per normalized mailbox across subscription owners, verified readers, publisher grants, redeemed gifts and accepted team seats. Paying owners currently hold self-funded membership access. Complimentary-only members have access solely through publisher grants or complimentary team seats. Former payers can still have other access. Founding badges survive the end of access. Scheduled cancellations and past-due figures count Stripe subscriptions, so one person can have multiple billing rows.

The daily chart groups each account’s earliest evidenced join into UTC calendar days. Original Stripe creation dates, verified signups, redeemed gifts, recorded seat acceptances and explicit original reader-import dates supply evidence. An old import or undated roster with no trustworthy original date appears under **Accounts with unknown join date**. The Business widget links to the chart, and an administrator who enables the **members_stats** MCP tool sees the same composition and the latest 30 UTC days.

The conversion figures follow verified free signups and trials that started in the reporting period. **Signups by article** shows which published entries led to a confirmed free signup or the reader’s first paid subscription. Open an entry’s membership panel for its figures. Earlier accounts without a recorded source appear under **Unattributed**. A refund or cancellation affects access and revenue while the original acquisition date is retained.

## Ending soon

Open **Memberships → Ending soon** to see who will lose access inside a chosen window (7, 14, 30, 60 or 90 days ahead): a subscription set to cancel, one past due with the date its configured grace period runs out, a trial ending, and an owner grant, gift, founding offer or team seat with an end date. An ordinarily renewing subscription is never listed. The page makes no Stripe calls and reads nothing it has not already stored. An administrator can read the same list through the **members_expiring** MCP tool, paged the same way as the other native MCP tools; see "Native MCP tools" below.

The page reads each category (subscriptions, past-due subscriptions, grants, gifts) on its own bounded budget, so one large category — typically ordinary, non-cancelling subscriptions, which have no indexed "ending soon" field — can never crowd out the others. If a category still had more to check than that budget covers, a banner says the list may be missing something, rather than leaving it looking complete. Narrow the window, or use the **members_expiring** MCP tool, which can keep paging where the admin page stops.

Below it, **Recent MCP calls** lists the last 25 calls to a native MCP tool: who called it, which tool, when, and whether it succeeded. See "MCP call audit records" below for what this keeps and why.

## Coupons and limited membership offers

Open **Memberships → Coupons and limited offers**, choose a price and select **Review price**. The selector lists monthly and yearly plans, articles, 24-hour passes, gifts and founding offers. It shows the Stripe price ID for an imported price. Create a percentage or fixed-amount coupon, choose its duration, and optionally set a redemption limit, expiry and first-purchase restriction. The reader enters the code on the membership page or paywall. Checkout shows Stripe’s discounted total. Test and live codes have separate records. The offer form lets you rename the coupon on receipts or retire its code. Create a new code to change its discount terms. Stripe keeps the agreed discount on an existing subscription.

A price can have a maximum number of purchases, a UTC deadline for opening Checkout, or both. Recurring places count from the time the limit is enabled. A one-time price counts purchases through its managed offer from the first code or limit. Each buyer reserves one place. A completed purchase consumes that place, including a fully discounted purchase or a later refund. An abandoned checkout releases it once Stripe confirms expiry. The deadline controls when a new checkout may start. A checkout already opened can finish until its session expires. The public plan list supplies `offer.availability` with the remaining places, deadline and ended status.

### One-time card offers

| Price in the offer selector | Where the reader buys | Price source |
| --- | --- | --- |
| Article on one entry, a collection or the site | **Pay by card** on a published entry. One purchase unlocks that entry. A collection or site rule shares its place count across the entries it prices. | Inline amount or an imported one-time Stripe price |
| 24-hour pass for a collection or the site | **Pay by card** on a covered entry | Inline amount or an imported one-time Stripe price |
| Gift membership | `/membership/gifts`. The buyer verifies their email. The recipient redeems from their own verified mailbox. | The one-time amount saved in **Gifts and founding memberships** |
| Founding membership | `/membership/gifts`. Confirmation credits the verified buyer. | The one-time amount saved in **Gifts and founding memberships** |

Choose **One payment** for a one-time price. Its discount must reduce the price by at least one minor currency unit, such as a penny. The paywall and gift form show the code field, remaining places and closing time when applicable. Custom themes can read `paywall.oneTimeOffer` or the public `gifts` list. Each exposes `promotionCodes` and, for configured availability, `availability.remaining`, `availability.endsAt` and `availability.ended`.

When using a restricted Stripe key, grant access to read and create Checkout Sessions and to manage coupons and promotion codes. Inline offers create dedicated Stripe products. Imported prices require read access to their Stripe price and product.

Ordinary article and pass offers accept anonymous readers. Render the reader cookie supplied by the access check so the return can sign the purchasing browser in. For a first-purchase code, the reader verifies their email first, returns to the offer and enters the code again. Memberships checks purchase history across the mailbox’s known Stripe customers and reserves first-purchase eligibility for that mailbox. A gift recipient can still receive a gift from an eligible buyer.

An interrupted Checkout resumes the original price, promotion and buyer. A delayed payment holds its place until Stripe reports success or terminal failure. A full refund removes access and keeps the original place counted. A fully discounted Checkout consumes one place after Stripe confirms the zero total and the selected promotion. The session ID identifies that purchase when Stripe creates no payment intent.

Gift and founding Checkout require a configured EmDash email transport and scheduled gift delivery. When buying an assigned gift, enter an optional recipient name of up to 100 characters to personalise the recipient notice. A gift without a recipient email remains a shareable code. The display name stays in the private gift record and recipient email, and is removed with the buyer-supplied gift message if the buyer is erased. Import a Stripe price on the article or pass rule that uses it. The gift editor supplies its own inline price. The optional x402 wallet adapter uses its own settlement path. Sharing a card offer’s codes or inventory with x402 requires an integration with that adapter. Expiring-article and metered rules also use separate access paths from these card offers.

### Purchase forms, sign-in checks and article markup

Mount this endpoint at `src/pages/membership/checkout.ts` to let the subscription and paywall components submit standard HTML forms. A theme can pass a different `checkoutFormPath` to both components. The request uses the same server-side price lookup and verified session as the JSON route.

```ts
import type { APIRoute } from "astro";
import { membershipCheckoutForm } from "@simplethingsltd/emdash-memberships/site";

export const POST: APIRoute = ({ request }) => membershipCheckoutForm(request);
```

The account page should handle `?purchase=1&from=…` and post its sign-in form with `requestSignInLink({ request, email, purpose: "purchase", returnPath })`. The starter includes this flow. Render `EmCashSignInCheck.astro` in custom sign-in and signup forms. Pass its `website` and `cf-turnstile-response` form values to `requestSignInLink` as `website` and `humanToken`. Publishers can configure both Turnstile keys in plugin settings or use `EM_CASH_TURNSTILE_SITE_KEY` and `EM_CASH_TURNSTILE_SECRET_KEY` on the host. A site with Turnstile enabled requires the widget for email requests.

For article structured data, spread `articleAccessMarkup(gate)` into the Article JSON-LD and give the gated body the `membership-restricted` class. Take the gate from the server’s access decision, and serialize article metadata with escaped HTML characters. The starter shows this in `src/pages/posts/[slug].astro`.

## Plans on request, and joinable free plans

Added for 0.7. Two related, independently optional features: a publisher can require approval before a reader joins a plan, and can offer a first-class free plan beside paid ones. Neither changes anything for a site that does not use them.

### Joinable free plans

Open **Memberships → Free plans** to create one. A free plan is its own kind of rule (`model: "free"`), not a `subscription` rule priced at zero: the ordinary rule form refuses a zero price and enforces Stripe minimums, and a free plan is never billed through Stripe at all, so it needed a kind of its own. Like a paid membership plan, it has a name, an optional description and a site or collection scope; several plans, free and paid, may share one scope (a reader joins any of them). It is deleted, renamed or redescribed on its own admin page, never the main rule form.

A verified reader (signed in with an emailed link) joins a free plan in one click from the membership page, or leaves it from the account page. Both go through the ordinary owner-grant path (`grantMembership` / `revokeGrant`), so the member register, the native MCP tools and erasure see a self-joined free plan exactly as they see an owner's hand-given grant: `source: "grant"`, `amountUsd: 0`, never counted as revenue. Leaving and rejoining the same plan reuses the same grant (it is revived, not stuck revoked); an administrator's suspension of that grant is a separate state and is never undone by a rejoin. The only difference reader-tools can check is `grantedBy`, which is `null` for a self-join and an EmDash user ID for one given by an administrator; the account page uses this (`membership.canLeave`) to show "Leave this plan" only for a plan the reader joined themselves, never for one an administrator gave by hand.

`listMembershipPlans` (the `plans` route) now reports every plan, free and paid, each with `kind: "paid" | "free"` and `requiresApproval: boolean`. The theme chooses how to render each: `EmCashSubscribe` for a paid plan that needs no approval, `EmCashFreePlan` for a free plan or any plan that does.

### Plans on request

Tick **Require approval before a reader can join** on a free plan (its own admin page) or a paid one (the ordinary rule form). A verified reader then applies instead of joining or checking out directly: the application is stored pending, with the reader's address, the plan and any profile-question answers they gave, and grants nothing by itself.

- **Approving a free plan** writes a grant through the same deterministic ID a one-click join uses, with `grantedBy: null`: the result is indistinguishable from the reader having joined it themselves, so they can leave it from the account page afterwards exactly as a direct joiner can. The approving administrator is recorded on the request (`decidedBy`), not on the grant. The grant is written before the request is saved as "approved", so a rule deleted moments earlier, or a write that loses a race, leaves the request pending (safe to retry) rather than stuck "approved" with nothing granted. The reader can read the plan's content from then on.
- **Approving a paid plan never bypasses Stripe.** It only records that this reader may now start Checkout for that plan; checkout for an approval-required plan is refused with a clear message until there is a live approval. The subscription itself is created by Stripe exactly as any other membership purchase is. The reader is emailed that they can now join (the `member.plan_approved` membership email, on by default: see "Membership emails" below).
- **Rejecting sends nothing** by default, and the reader is never told why.
- One pending (or approved) application per reader and plan. Applying again while one is pending or approved, or while signed out, gets the same fixed response either way, so the page never reveals whether an application already exists. A previously rejected application may be applied for again.
- Open **Memberships → Plan requests** to approve or reject. Decisions record the acting administrator and time, and are safe under a double click or two administrators acting at once: the second to act sees that it was already decided rather than double-processing it.
- **Erasing a member** removes every application of theirs, pending or decided — the applicant's email and any profile answers given — even for a reader who otherwise has no reader record or entitlement (someone who only ever applied for a plan requiring approval and was never granted anything).

### What was left out

A plan's profile questions are the site's one shared list (**Member tools → Settings**), the same list used at sign-up, not a set configured per plan. There is no bulk approve or reject, and the admin page shows only the pending queue, not a history of past decisions (decisions are still recorded and kept). Seeding a free plan from `EM_CASH_SEED_PLANS` is not supported; use the admin page. No database migration is needed: upgrading from 0.6.2 adds the `membership_requests` storage collection and a few optional fields to existing records, and every new behaviour is off until a publisher creates a free plan or ticks "Require approval".

## Components

| Component | Props |
| --- | --- |
| `EmCashSubscribe` | `plans: MembershipPlan[]`, `returnPath: string`, `origin?: { collection, entryId, slug }`, `verificationReturnPath?: string`, `stripeEnabled = true`, `showSignIn = true`, `signInPath = "/account"`, `verificationMode: "inline" \| "redirect" = "inline"` (use redirect when the site's account page handles email verification server-side) |
| `EmCashMembership` | `returnPath: string`, `ruleId?: string`, `membershipKey?: string` (from a billing summary), `label?: string`, `text?: string`, `canLeave = false` (renders "Leave this plan" instead of the billing portal, for a free plan the reader joined themselves — pass `membership.canLeave` from `getMembershipStatus`) |
| `EmCashFreePlan` | `plans: MembershipPlan[]` (pass plans with `kind === "free"` or `requiresApproval`; everything else belongs in `EmCashSubscribe`), `pendingRuleIds?: string[]` (`getMembershipStatus().pendingRequests`), `profile?: Awaited<ReturnType<typeof memberProfile>>` (for the apply form's optional profile questions), `signInPath = "/account"` |
| `EmCashBillingChanges` | `submittedForm?: FormData \| null` for account pages that read the request body, `action?: string` for the local account form URL (defaults to the current pathname) |
| `EmCashPaywall` | `locator: { collection, entryId, slug }`, `paywall` (`gate.paywall`), `checkoutState?: string \| null`, `signInPath = "/account"`, `eyebrow = "Protected by EmDash Memberships"` (pass `""` to hide the eyebrow) |

Every component above, plus `EmCashSignInCheck`, `EmCashGifts`, `EmCashTeams`
and `EmCashPurchaseVerification`, also takes an optional `locale?: string`
prop that overrides locale resolution (see "Locale" below).

On a plan page reached from an article, pass its published entry locator as
`origin` and its local pathname as `verificationReturnPath` to `EmCashSubscribe`.
The email link takes the reader back to that article. The `returnPath` prop
sets the destination after Stripe checkout.

The components render plain HTML with stable `em-cash-*` class names and no
styles of their own. Buttons POST to the plugin's `checkout` and `portal`
routes with a rule ID or entry locator, an interval and a return path; the
server takes every price from the rule. Plan names and descriptions are
rendered as text, never HTML.

### Member billing changes and retention

Render the billing controls once on the verified reader's server-rendered account page. The component shows each membership billed to that reader and handles its own forms without JavaScript. Keep the Stripe portal button for cards and invoices. Pass the parsed form if other account actions also read the POST body.

```astro
---
import EmCashBillingChanges from "@simplethingsltd/emdash-memberships/components/EmCashBillingChanges.astro";
import { isSameSitePost, membershipOfferPreference } from "@simplethingsltd/emdash-memberships/site";

Astro.response.headers.set("Cache-Control", "private, no-store");
const form = Astro.request.method === "POST" && isSameSitePost(Astro.request)
	? await Astro.request.formData()
	: null;
const intent = form?.get("intent");
const offers = await membershipOfferPreference(Astro.request,
	intent === "offers-opt-in" ? true : intent === "offers-opt-out" ? false : undefined);
---
<EmCashBillingChanges submittedForm={form} action={Astro.url.pathname} />
{offers.available && <form method="post">
	<button name="intent" value={offers.enabled ? "offers-opt-out" : "offers-opt-in"}>
		{offers.enabled ? "Turn off membership offer emails" : "Receive membership offer emails"}
	</button>
</form>}
```

In **Membership changes**, select whether readers can switch plans immediately or must request approval. Select whether Stripe should invoice prorated charges and credits immediately. Changing from monthly to yearly billing can start a new invoice even with proration disabled. A changed price, offer, seat quantity or approval policy requires the reader to review the current terms.

Add cancellation reasons and choose which ones present a pause, a publisher discount or another membership plan. Readers can accept the offer, decline and cancel at period end, or cancel immediately. Pausing voids newly generated invoices and suspends the associated membership access. Separately granted access keeps its expiry. The admin page shows pending requests, the original and requested billing terms and the recorded outcomes.

The scheduler checks pending Stripe changes every five minutes. It verifies the subscription before repeating an interrupted request and uses the original Stripe idempotency key. After 23 hours, an unconfirmed change appears under **Check these changes in Stripe**. Check the subscription and its invoices before closing the request. A fresh request requires fresh reader confirmation.

Administrators can also open **Member tools → Member history**, find a member, then select **Manage member billing**. Review the current price, selected change and invoice policy, then confirm. The history records the initiating administrator. Imported plan prices use the verified publisher Stripe price ID. Capped switches and Checkout share the same places. A pending approval reserves its place when the administrator approves, and an uncertain Stripe response keeps the place until the outcome is confirmed.

### Styling

`styles.css` reads custom properties, each with a fallback, so a theme sets
them to its own tokens and touches no selectors:

```css
:root {
	--em-cash-text: var(--color-text);
	--em-cash-accent: var(--color-accent);
}
```

| Property | Used for | Default |
| --- | --- | --- |
| `--em-cash-text` | text; primary button background | `#1a1a1a` |
| `--em-cash-muted` | secondary text | `#525252` |
| `--em-cash-accent` | paywall eyebrow label, focus ring | `#0066cc` |
| `--em-cash-surface` | panel background | `#f7f7f7` |
| `--em-cash-border` | panel and secondary button border | `#e5e5e5` |
| `--em-cash-radius` | panel corners | `8px` |
| `--em-cash-radius-sm` | notice and code corners | `6px` |
| `--em-cash-shadow` | panel shadow | `0 1px 2px rgba(0,0,0,.05)` |
| `--em-cash-space` | spacing unit | `1rem` |
| `--em-cash-font-size-sm` | small print | `0.875rem` |
| `--em-cash-font-size-title` | paywall heading | `1.5rem` |
| `--em-cash-font-size-plan-title` | plan heading | `1.25rem` |
| `--em-cash-button-radius` | buttons | `999px` |
| `--em-cash-button-bg` | primary button background | `var(--em-cash-text)` |
| `--em-cash-button-text` | primary button text | `#ffffff` |
| `--em-cash-notice-bg` | "checkout cancelled" note | amber tint |
| `--em-cash-code-bg` | x402 probe command | navy tint |
| `--em-cash-transition` | button hover | `120ms ease` |

## Locale

`buildPaywallCopy()` and the theme components (`EmCashPaywall`, `EmCashSubscribe`,
`EmCashMembership`, `EmCashFreePlan`, `EmCashSignInCheck`, `EmCashBillingChanges`,
`EmCashGifts`, `EmCashTeams`, `EmCashPurchaseVerification`) render their
reader-facing copy in a locale. EmDash Memberships ships English (the
fallback, unchanged from before locale support existed), French, German,
Spanish and Italian, in
`@simplethingsltd/emdash-memberships/site`'s `readerLocales` table.

Each component resolves its locale the same way, in this order:

1. its own `locale` prop, when set;
2. the request's EmDash/Astro i18n locale (`Astro.currentLocale`), when the
   site has Astro's `i18n` configured;
3. the site's default, `EM_CASH_READER_LOCALE` (default `en`).

An unrecognised locale (not shipped, and not registered by the site) falls
back to English. Money and dates in the reader-facing copy use `Intl` with
the resolved locale (`formatReaderMoney`, `formatReaderDate`,
`formatReaderDateTime`), unlike the owner-facing `formatMoney` and the fixed
admin/email date format, which stay locale-invariant on purpose.

A site overrides one phrase, replaces a whole locale, or adds a locale of
its own by assigning into `readerLocales` before rendering:

```ts
import { readerLocales } from "@simplethingsltd/emdash-memberships/site";

readerLocales.fr.paywall.payByCard = "Réglez par carte";
// or a whole new locale:
readerLocales.pt = { /* satisfies ReaderMessages */ };
```

`ReaderMessages` (also exported from `.../site`) is the full typed key set;
a locale missing a key fails typecheck.

### Membership email locale

The ten core membership emails, plus the trial-ending reminder, the win-back
invitation, the access-ending reminder and the plan-approval notice (plans
on request), are also shipped in English, French, German, Spanish and
Italian. Gift, team and founding notices are English only for now.

The email locale comes from the reader's own record (`ReaderRecord.locale`),
when something has recorded one there; absent, a site default
(`EM_CASH_READER_LOCALE`) is used. Owner notices always render in the site
default, since the owner reads their own notices.

Nothing in this release writes `ReaderRecord.locale` yet: an earlier draft
recorded it as part of completing a sign-in link, through the public
`signin` route. That route's input is fixed by design (`docs/DECISIONS.md`,
decision 19) to exactly `{ action, token }` for its "complete" action, with
nothing else read from the browser, so a locale value cannot travel on it.
Every reader therefore gets the site default locale for these emails today;
personalising it needs a capture path that does not touch that route's
input, which is additive work for later.

In the admin's **Membership emails** page, a **Locale** picker next to the
email picker chooses which locale's wording you are editing. Editing a
locale's wording there never changes another locale's: an edit you made
before locale support existed still applies to English.

## Plugin options

All options passed to `emCashPlugin()` are optional:

```js
emCashPlugin({
	defaultPriceUsd: 0.5, // in the site's currency despite the name
	defaultModel: "per-article",
	defaultPreviewMode: "truncate",
	defaultPreviewWords: 150,
	defaultTtlHours: 24,
	defaultFreeCount: 3,
	defaultWindowDays: 30,
	asset: "USDC",
	x402Network: "eip155:84532", // EM_CASH_X402_NETWORK wins
	x402FacilitatorUrl: "https://x402.org/facilitator", // X402_FACILITATOR_URL wins
	demoProtectedContentIds: [], // e.g. ["posts/hello"]: get a rule on first start
})
```

The options are checked when `emCashPlugin()` runs, so a typo or an invalid
value fails the build. EmDash writes them into the build as JSON and hands
them to the plugin when the site starts. Money, keys and anything secret are
environment variables, never options.

### Reader sign-in

A publisher can configure reader sign-in in `astro.config.mjs`. For example, a publication sharing its domain with another membership site can choose its own session cookie and expiry policy.

```js
emCashPlugin({
	readerSignIn: {
		cookieName: "publication_member",
		linkTtlMinutes: 10,
		sessionTtlDays: 30,
		maxLinksPerEmailPerHour: 5,
		maxLinksPerIpPerHour: 20,
		maxLinksPerEmailPerMinute: 2,
	},
})
```

By default the session cookie is `em_cash_session`, a new email link lasts 15 minutes, and a new session lasts 365 days. Each hourly limit is optional. The default email limit is three requests per address per 15 minutes, and, on top of that, one request per address per minute (`maxLinksPerEmailPerMinute`; 0 turns it off). The default client limit is ten requests per minute. Ordinary sign-in, free signup and purchase verification share those request limits. Confirming a link has its own ten-attempt-per-minute allowance. Every address limit counts a request whether or not the address is known, so none of them can be used to find out who has an account.

Use positive whole numbers and a cookie name distinct from the host's session, the anonymous reader cookie and other applications on the same origin. Email and client limits use fixed windows starting with the first request. On Workers, EmDash reads Cloudflare's edge client address. Self-hosted sites behind a proxy can configure EmDash's `trustedProxyHeaders` or `EMDASH_TRUSTED_PROXY_HEADERS` for the address header their proxy controls. When EmDash has no trusted address, Memberships uses the anonymous reader cookie or a shared anonymous bucket. A cookie with a secure prefix requires HTTPS.

Redeploy after changing these options. Links and sessions that were already issued keep their stored expiry. If you rename the cookie, every reader signs in again on their next visit. The previous cookie stops being read, and restoring its earlier name can recognise an unexpired session again. Membership access and billing continue to use their own records.

The theme owns the routes for sign-in, account and checkout. Mount the verification form at `EM_CASH_SIGNIN_PATH` (default `/account`) and use that same path for component sign-in links. The theme can pass a same-site return path when it requests a link and redirect there after the confirmation POST. Read membership status on the routes that need it.

### Signing out of other devices

A signed-in reader can ask to be signed out everywhere else, in case a cookie or sign-in link was shared or left on a public computer. Call `signOutOtherSessions(request)` from a POST on the account page:

```ts
import { signOutOtherSessions } from "@simplethingsltd/emdash-memberships/site";

const result = await signOutOtherSessions(Astro.request);
if (result.ok) {
	// Set result.cookies, then redirect (a fresh GET must carry the new
	// cookie before the page reads the reader's membership).
}
```

It revokes every session holding any subject the calling browser's own session holds, anywhere, and immediately reissues this browser a new session for the same subjects, returned as `result.cookies`. The browser making the request keeps working, under a new cookie; any other browser or tab that had the old one stops. An outstanding, unused sign-in link mailed to the reader's address before the request is also invalidated, the same way it would be by a password change elsewhere. It answers the same plain message either way and reveals nothing about how many devices there were. It needs a session to act on: a browser that is not signed in gets `{ ok: false }` and no cookie. It is rate limited like the rest of the `signin` route (its own ten-request-a-minute bucket), and, because each call scans the whole site's session and sign-in-link store rather than only the caller's own data, it also has a stricter cap of five calls a day per account, independent of that per-client bucket. Like every `signin` action, only a POST is accepted.

The demo account page (`src/pages/account.astro`) wires this up as a plain form button, "Sign out of my other devices", next to "Sign out" — no JavaScript needed.

### Metered reads by a verified reader

A metered-free rule's **free count a day** normally resets if the reader
clears cookies: the allowance is counted by the anonymous `em_cash_reader`
cookie. A rule can opt in to **Count a signed-in reader's free reads by
their proved email address** (in the main pricing form, next to **Free
count** and **Window days**) so that once a reader has signed in with an
emailed link, their allowance is counted by their email instead, and
clearing cookies no longer resets it. Off by default, and off unless the
reader has actually signed in: an anonymous reader is still counted by
cookie exactly as before, whatever the rule says.

Reads counted shortly before sign-in carry over rather than being reset: a
read counted in the fifteen minutes before a reader signs in is folded into
their email's count, so signing in moments after reading anonymously is
never a free reset. A read counted longer ago than that is left out of the
carry-over on purpose — on a shared or previously-borrowed browser (a
library terminal, a family computer), an old anonymous count may belong to
whoever used that browser earlier, not to whoever happens to sign in on it
next, so it is never attached to a different person's permanent,
email-keyed allowance. From then on the cookie's own count is kept in sync
with the email's, so signing out again still shows the full history rather
than a fresh allowance — toggling sign-in cannot be used to read more than
the rule allows. Switching the setting on an existing rule only changes new
reads; it does not rewrite a reader's history. No database migration: this
reuses the existing plugin KV meter, keyed by email instead of by cookie for
a verified reader.

## Theme helpers

```ts
import {
	resolveEntryAccess, // gate an entry in any collection
	resolveProtectedPostRequest, // gate a post and build preview blocks
	selectPostResponseBlocks, // choose full or preview Portable Text
	getMembershipStatus, // the reader's memberships
	coversScope, // does a membership cover a site or collection?
	listMembershipPlans, // plans to sell on a membership page
	finalizeCheckoutReturn, // the Stripe return on a membership page
	ensureReaderCookie,
	requestSignInLink, completeSignIn, signOut, signOutOtherSessions, isSameSitePost,
	EM_CASH_SIGNIN_TOKEN_PARAM,
	formatMoney, returnPathname,
} from "@simplethingsltd/emdash-memberships/site";
```

Any page whose output depends on the reader must send
`Cache-Control: private, no-store`.

## Environment variables

| Variable | |
| --- | --- |
| `STRIPE_SECRET_KEY` | Configures Stripe. Secret (`sk_`) and restricted (`rk_`) keys are supported; live purchases also require the flag below. |
| `EM_CASH_CHECKOUT_ENABLED` | `false` closes new purchases while existing sign-in, billing management, checkout returns and webhooks continue. Live keys default to closed; set `true` only after payment and migration readiness checks. Test mode defaults to open. |
| `STRIPE_WEBHOOK_SECRET` | Verifies `/_emdash/api/plugins/em-cash/stripe-webhook`. Memberships need it. |
| `PUBLIC_SITE_URL` | The site's `https://` origin, for Stripe return URLs and sign-in links. Required when deployed. |
| `EM_CASH_CURRENCY` | One currency for every price, default `usd`. An unsupported code turns card checkout off; it never falls back to dollars. |
| `EM_CASH_SEED_PLANS` | Membership plans to create once, as JSON. An invalid value creates nothing. |
| `EM_CASH_SIGNIN_PATH` | The sign-in page an emailed link opens, default `/account`. |
| `EM_CASH_SUBSCRIPTION_GRACE_DAYS` | 0 to 30, default 3. |
| `EM_CASH_STRIPE_PROMOTION_CODES` | `true` lets members enter promotion codes. With a restricted Stripe key, allow invoice reads so Memberships can verify discounted Checkout payments. |
| `EM_CASH_REQUIRE_TERMS`, `EM_CASH_TERMS_MESSAGE` | A terms tick box at checkout. |
| `EM_CASH_IMPORT_BATCH_SIZE` | Restrict Content Pro importer batch, 1 to 50, default 20. Dry-run and apply steps have smaller per-action caps. |
| `EM_CASH_EMAILS` | Which membership emails are sent, as changes to the defaults: `member.payment_failed=on,owner.cancelled=off`. `*` matches every audience or event. Unreadable, and none is sent. |
| `EM_CASH_OWNER_EMAILS` | Up to five comma-separated addresses for the owner's notices. Keep it in a secret. Empty, and no owner notice is sent. |
| `EM_CASH_SUPPORT_EMAILS` | Public support contacts shown in sign-in and lifecycle emails. |
| `EM_CASH_WELCOME_PATH` | A path on this site the welcome email links to, such as `/videos`. |
| `EM_CASH_READER_LOCALE` | The site's default reader locale (e.g. `fr`), used by `buildPaywallCopy()` and the theme components when a request carries no EmDash/Astro i18n locale and no component `locale` prop overrides it. Default `en`. |
| `EM_CASH_ACCESS_ENDING_DAYS` | Days before a membership set to cancel at period end reaches its last day that the access-ending reminder is sent, 0 to 90, default 3. Only read while `member.access_ending` is on (it is off by default). |
| `EM_CASH_CREATOR_WALLET`, `EM_CASH_X402_NETWORK`, `X402_FACILITATOR_URL` | Optional x402 settings. |
| `EM_CASH_SIGN_OUT_ENDED_SUBSCRIPTIONS` | Only `true` turns on signing a reader out when their subscription ends outright (see "Signing a reader out when their membership ends"). Off by default. |

## Membership emails

EmDash Memberships emails the member and the owner through the site's EmDash email
provider (the `email:send` capability). Without a provider nothing is sent and
the status page says so. Links are built on `PUBLIC_SITE_URL`.

| Event | To the member | To the owner |
| --- | --- | --- |
| Joined through checkout (or started a trial) | Welcome (on) | New member (on) |
| A renewal payment failed | off: verify Stripe's customer email is enabled | Renewal failed (on) |
| Cancelled at period end, or outright | Cancellation confirmed, with the date access ends (on) | Member cancelled (on) |
| Ended: cancelled outright, period ran out, or Stripe ended it unpaid | Membership ended (on) | Membership ended (on) |
| A renewal was paid | off: verify Stripe's receipt is enabled | off |
| A paid plan's application was approved (plans on request) | Application approved, with a link to join (on) | not sent |
| Access set to end soon (scheduled cancellation, `EM_CASH_ACCESS_ENDING_DAYS` before the last day) | **off** | — |

Each is sent at most once per occurrence, however Stripe repeats or reorders
its events. Importing members, "Check against Stripe", access you give by hand
and another site's subscriptions in the same Stripe account send nothing.
Email never changes access and never fails a webhook. See "Membership emails"
in the repository README for what to switch on in Stripe. The status page
flags the failed-payment sender dependency but cannot inspect Stripe's email
settings or prove delivery. Verify the correct account and mode, coordinate
senders to avoid duplicate notices, and assign follow-up for problems found
only by reconciliation.

## Signing a reader out when their membership ends

Set `EM_CASH_SIGN_OUT_ENDED_SUBSCRIPTIONS=true` to revoke a reader's sessions
the moment their subscription ends outright in Stripe: the same instant the
"Membership ended" event above is decided, not a scheduled cancellation, a
pause, or a `past_due` subscription still inside its grace period. It is off
by default.

Before revoking anything, the plugin checks whether the same reader still
holds other live access: another subscription, an owner grant, a gift, a
team seat, or a one-time purchase, under the same email, Stripe customer, or
any other subject actually held by a session this would otherwise revoke
(for example a one-off purchase's customer created under a different typed
email at checkout, decisions 13/14 — a plain email-based lookup never finds
that on its own, so the sessions about to be revoked are also checked for
what they themselves hold). If any of that is live, nothing is revoked. The
check reuses the same subject lookup sign-in and access checks already use,
plus one read of the sessions it is about to act on, so it costs no more
storage queries than a sign-out already does.

This is off by default because that check has one known gap: it still
cannot resolve an x402 wallet subject to a live entitlement unless that
wallet shares a session with the ending subscription's own customer (in
which case the check above does find it). A wallet purchase made on a
*different* browser, under an address never linked to this subscription's
email, is simply never a candidate for revocation in the first place — its
own session is never touched, because revoking only ever acts on sessions
that hold one of the subjects already in question. The gap that remains is
narrower than it looks: it is not yet proven gap-free for every arrangement
of sessions and subjects a site could end up with, so it stays off by
default until that is shown, rather than because a specific failure is
still known. Turn it on once you are satisfied it suits your site, or wait
for that proof.

Claimed once per ending, like a membership email's claim, but only once an
ending actually results in a revoke — never on a decision that found other
access live at the time. A later, unrelated ending for the same mailbox is
always free to reconsider an earlier one that was skipped for that reason,
and when it does revoke, it sweeps up every subject the mailbox's own
expansion found, not just its own subscription's — so a session an earlier
race left behind is still recovered the next time anything in the mailbox
is confirmed to have no other live access anywhere.

The sign-out is recorded in the member's event history (`member.signed_out`,
actor `system:subscription-ended`) and happens at most once per ending,
however many times Stripe redelivers or reorders the webhook.

### Access-ending reminder

Off by default. Turn it on with `EM_CASH_EMAILS=member.access_ending=on`. It
uses the same scheduled lifecycle task and KV claim as the trial-ending
reminder and the win-back invitation: a webhook that schedules a
cancellation (sets it to end at period end) queues the reminder
`EM_CASH_ACCESS_ENDING_DAYS` (default 3) before the last day access is
covered, and the scheduler sends it once that date arrives.

- **Sent at most once per cancellation.** The queued job's key is the
  subscription and the access-end date it was scheduled from; cancelling,
  resuming and cancelling again for the same date never sends it twice.
- **Not sent if the reader resumes.** When the reminder falls due, it is
  checked again against the subscription record a webhook has kept in
  sync: if the member has resumed (no longer set to cancel) or the access
  date has changed, nothing is sent and the job is recorded as skipped.
  That check reads only the stored record, so this reminder makes no
  Stripe call of its own, unlike the trial-ending reminder.
- **Editable and translated like the other scheduled emails:** the admin's
  locale picker applies here too, and it ships in English, French, German,
  Spanish and Italian.

## Keep gated bodies out of search

EmDash's public search returns snippets from its index, which EmDash Memberships cannot
filter. List every collection you gate in `em-cash-search.json` at the site's
root, and run the bin after `emdash seed` and before every deploy:

```json
{
	"collections": [
		{ "collection": "posts", "searchable": ["title", "excerpt"], "neverSearchable": ["content"] },
		{ "collection": "videos", "searchable": [], "neverSearchable": ["title", "introduction"] }
	],
	"wranglerConfig": "wrangler.jsonc",
	"d1Binding": "DB"
}
```

```bash
em-cash-protected-search local        # EM_CASH_DATABASE_URL, default file:./data.db
em-cash-protected-search staging      # the site's wrangler, d1 execute --remote --env staging
em-cash-protected-search production   # the site's wrangler, d1 execute --remote
# --config <file> and --root <dir> override the defaults.
```

Check the title field in EmDash too. Search results and suggestions can
display it even when it is outside the index. The command stops before making
changes if a collection uses a `neverSearchable` field as its public title.
Choose a public field or set `searchable` to an empty list, then run it again.

An empty `searchable` list removes the collection's index entirely. The
migration is idempotent and skips a database or collection that does not
exist yet.

The bin reads and rewrites EmDash's own search tables and triggers, which
are not a public EmDash API. It has been tested with EmDash 1.4, 1.5, 1.6, 1.7 and 1.8.
Before it rewrites, it checks that the database it is about to change was last
migrated by one of those releases (from EmDash's `_emdash_migrations` table),
and that the site's installed `emdash`, if it can find one, is one of them. If
either check fails it still passes a current index, but it exits with an error
and changes nothing rather than rewrite a stale one. Upgrade EmDash Memberships
first. Keep public search closed until the check passes. Reserve
`EM_CASH_SEARCH_ALLOW_UNTESTED_EMDASH=1` for disposable test databases.

## Fixed names

The plugin ID `em-cash`, its storage collections, KV keys, default cookies
(`em_cash_reader`, `em_cash_session`) and routes under
`/_emdash/api/plugins/em-cash/` stay stable across package upgrades.

## Verify a mailbox before a subscription purchase

Every subscription checkout, whether started by a rule ID or an entry
locator, requires a completed emailed sign-in link. A Stripe return cookie
alone does not prove the buyer's mailbox. The email address supplied in a
checkout request is ignored.

Ordinary sign-in continues to send links only to known addresses. New buyers
use the separate purchase-verification purpose:

```ts
const result = await requestSignInLink({
	request: Astro.request,
	email,
	purpose: "purchase",
	returnPath: "/membership",
});
```

The equivalent public API is `POST /_emdash/api/plugins/em-cash/signin` with
`{ "action": "request-purchase", "email": "buyer@example.com", "returnPath": "/membership" }`.
It accepts new and existing mailboxes, shares ordinary sign-in's client and
address limits, and always gives the same response for valid addresses.
Requesting a link grants no access or billing control. The one-use link
expires after the configured lifetime (15 minutes by default) and opens
`EM_CASH_SIGNIN_PATH`. The confirmation form must POST its token to `completeSignIn`. Verifying a
mailbox does not charge the buyer or start a subscription. They return to
the offer and choose it again.

`EmCashSubscribe` and subscription `EmCashPaywall` buttons show this form
when needed. Custom clients should handle these checkout response fields:

| Field | Next action |
| --- | --- |
| `verificationRequired: true`, `verificationUrl` | Offer purchase verification or link to the site's sign-in page. That page should recognise `purchase=1` and use the purchase purpose; `from` is the return pathname. |
| `managementUrl` | Show the error and link to account management or recovery. |
| `redirectUrl`, `sessionId` | Continue to Stripe, including when resuming the buyer's existing checkout. |

The server checks every stored subscription linked to the proved mailbox
or its customer identities, including failed-payment, paused and incomplete
subscriptions without current content access. These direct the buyer to
management instead of creating another subscription. An overlapping active
membership grant also blocks buying again. For example, an imported £20
member cannot start a second £25 subscription through the new offer.

There is one durable pending checkout per proved email and Stripe mode,
across all plans and browser requests. When a session proves several
mailboxes, all their pending reservations are checked and linked. Proving a
second address does not permit another checkout while the first is pending.
Mailbox reservations are acquired in a fixed order, and all must be held
before contacting Stripe. Interrupted reservations resume safely without a
global registry of every buyer. Atomic claims and a persisted Stripe
idempotency key make simultaneous requests and retries after timeouts reuse
the same purchase. Open checkouts are resumed; changing plans waits for the
previous checkout to expire. The claim is replaced only after Stripe confirms
expiration, or after a completed checkout's subscription is recorded as
terminal and existing membership access no longer overlaps.

The durable sale also retains the original price, currency, interval and
access scope. Before granting a first purchase, EmDash Memberships verifies the actual
Stripe Checkout session's subscription and customer against that saved sale.
Editing or deleting a plan after Checkout started does not discard a paid
purchase or silently substitute the plan's new terms. Metadata alone cannot
authenticate a sale. If the original SDK response was lost, a read-only
Stripe lookup finds the unique session for the paid subscription and checks
the same binding before recording it.

Uncertain requests older than 23 hours, or retried after the Stripe key has
changed, stop for operator reconciliation. Do not delete an unresolved claim
just to allow another purchase: inspect Stripe and reconcile the earlier
attempt first. Checkout storage contains the frozen purchase parameters and
a key fingerprint, never the Stripe secret key. New subscription checkouts
always create a new customer; they never attach a stored customer merely
because an address matches. Existing subscriptions are never automatically
cancelled or refunded by this guard.

An unrelated second verified mailbox cannot be linked to the same physical
person without additional evidence. Support and duplicate-billing monitoring
are still needed for that case.

## Account access and billing in 0.4.0

`getMembershipStatus()` keeps `memberships` and `isMember` restricted to
current content access. Its separate `billingMemberships` array includes
owned subscriptions whose content access has ended or whose payments need
attention. Use that array for billing panels, and `memberships` for access
checks; billing records must never unlock protected content. Each billing
summary has `hasAccess` and an opaque `membershipKey`. Pass that key to
`EmCashMembership` so two owned customers on the same plan open their own
portals. The server checks ownership; the key is not an access token.

Proved mailbox sessions can find all their canonical customer records,
including those beyond the stored session's 25-subject limit. A typed email
or an unverified Stripe customer address does not establish that ownership.
Imported members retain their WordPress address; new purchases retain their
verified address, even when Stripe holds a different receipt address.

The importer records ongoing retrying billing identities without inventing
paid time, preserves verified canceled-but-prepaid imports, and retries saved
failed/skipped adoption candidates during **Check against Stripe**. It does
not bring back deliberately excluded rows or deleted import candidates.
Reconciliation sends no membership notices: follow up on discovered failures
and cancellations separately. Support contacts in `EM_CASH_SUPPORT_EMAILS`
are included in sign-in and lifecycle emails; configure provider Reply-To
separately and prove delivery before opening passwordless membership.

## Team memberships

For a per-seat recurring plan, set its maximum seat quantity on the
Memberships plan form. The price is per seat. The plan checkout accepts
a quantity, and the verified paying reader can manage seats from their
account. Stripe prorates changes to paid capacity. The additional seats
only become available after Stripe confirms the update.

Mount the team manager on a private account page:

```astro
---
import EmCashTeams from "@simplethingsltd/emdash-memberships/components/EmCashTeams.astro";
Astro.cache.set(false);
Astro.response.headers.set("Cache-Control", "private, no-store");
---
<EmCashTeams />
```

The owner occupies the first seat. Invitations reserve a seat, and an
invited reader proves their own email before joining. An owner or active
team administrator can invite and remove members, rotate join links, set a
team name and verified join domain, and assign roles. A matching verified
domain joins automatically on sign-in when capacity allows. Removing a
seat ends its team access and retains independent purchases and grants.

In EmDash Admin, open Memberships → Teams to create a complimentary
partner roster. Choose a plan, owner email, seat cap and optional domain.
Staff can change the owner or cap, manage the roster and revoke the team.
Complimentary teams create a grant rather than a Stripe subscription.
The owner-only `team-operations` plugin endpoint exposes these controls.

## Named entitlements and complimentary time

In EmDash Admin, open Memberships → Named entitlements. Set the capabilities
available to every verified reader, then enter additional capability names
on each membership plan. The same site or collection can have multiple plans
with different capabilities. A reader holding both plans gets the union.

Use the server-side helper on an Astro page that varies by reader:

```astro
---
import { hasMembershipCapability } from "@simplethingsltd/emdash-memberships/site";
Astro.cache.set(false);
Astro.response.headers.set("Cache-Control", "private, no-store");
const canReadArchive = await hasMembershipCapability(Astro.request, "archive");
---
{canReadArchive && <a href="/archive">Open the archive</a>}
```

The helper requires a verified reader and resolves active paid, imported,
granted, gifted and team access against the actual plan ID. Named
entitlements can be changed without changing a plan's prices or content scope.

Use the same admin page to award a number of complimentary days with a
reason. Consecutive rewards for the same member and plan are scheduled
end to end. An independent grant for another plan keeps its own interval.
The owner-only plugin route `/_emdash/api/plugins/em-cash/entitlement-operations`
accepts JSON such as:

```json
{
  "action": "comp-time",
  "email": "reader@example.com",
  "planId": "archive-plan",
  "days": 30,
  "key": "referral:123",
  "reason": "Referral reward"
}
```

Reuse the same operation key when retrying the same reward.

### Comments for members only

**This is a UI convenience, not a security boundary.** It hides the comment
form and comment list from a reader without the right capability. It does
**not**, and cannot, restrict EmDash's own comment API
(`/_emdash/api/comments/:collection/:contentId`), which Memberships has no
hook into: `GET` lists approved comments and `POST` submits one, both
public and checked only against the collection's `comments_enabled` flag
and EmDash's own anti-spam checks, never against a membership or capability.
Anyone who knows or guesses the collection and content ID -- often just its
slug -- can read every approved comment and post a new one directly,
sign-in, subscription and capability notwithstanding, no matter what this
page decides. This is the same kind of gap decision 17 records for search
(see "Keep gated bodies out of search" above and
`docs/SECURITY_BOUNDARIES.md` > "Search and gated collections"): EmDash
Memberships can gate what a *page* renders, never a core EmDash API it does
not own.

Use this pattern only where showing the widget to the wrong reader, not the
underlying comments themselves, is the problem you are solving -- for
example, keeping a casual visitor from being invited to comment on content
they have not paid for, where an occasional reader who finds the direct API
URL is an accepted, minor leak. Do **not** use it as the only protection for
a discussion area that must actually stay private; there is currently no
way for this plugin to enforce that, and enabling `comments_enabled` on a
collection says so to anyone with its API path regardless of this check.

Where you do want the convenience: create a named entitlement (Memberships
→ Named entitlements), for example `comments`, add it to the plan(s) that
should allow commenting, then check it before rendering the form and the
list. `memberOnlyAccess()` is a small wrapper around
`hasMembershipCapability()` that also chooses what to say when the reader
may not comment, using `getMembershipStatus()` to tell "not signed in" from
"signed in, wrong plan" apart:

```astro
---
import { memberOnlyAccess } from "@simplethingsltd/emdash-memberships/site";
import { Comments, CommentForm } from "emdash/ui";

Astro.cache.set(false);
Astro.response.headers.set("Cache-Control", "private, no-store");
const access = await memberOnlyAccess(Astro.request, "comments");
---
{access.allowed ? (
  <>
    <CommentForm collection="posts" contentId={post.data.id} />
    <Comments collection="posts" contentId={post.data.id} threaded />
  </>
) : (
  <p>{access.message} <a href="/membership">See membership plans</a>.</p>
)}
```

`memberOnlyAccess()` takes any named capability, not only `comments`, so the
same pattern gates any other members-only block. A page using it still needs
its own `Cache-Control: private, no-store`, exactly as the "archive" example
above does, because the response depends on the reader.
`test/comment-gate-example.test.ts` renders this pattern (minus EmDash's own
comments database, which that test does not need) for a reader with the
capability, a signed-out reader and a signed-in reader on the wrong plan.

## Preparing D1 indexes for an RCP import

On Workers Free, prepare the indexes before enabling checkout or routing
Stripe webhooks to a new or upgraded installation. If index creation exceeds
the D1 query limit, EmDash 1.5 can return `503 STORAGE_INDEXES_NOT_READY` for
HTTP POST requests to plugin routes. These include Import actions, checkout
creation, Stripe webhook deliveries and direct POSTs to the `signin` and
`access` routes. The bundled theme calls its sign-in and access helpers
in-process. The Worker logs show the underlying D1 error. The import batch
size applies after setup.

Open **Import** successfully on a disposable local SQLite site running the
same EmDash and Memberships versions as the target. Export the index
definitions and their EmDash catalog entries from that site’s database.
The command opens the existing local database in query-only mode and lets
SQLite create its WAL sidecar files if the dev server has already stopped.

```sh
sqlite3 -bail 'file:./data.db?mode=rw' > memberships-indexes.sql <<'SQL'
PRAGMA query_only=ON;
SELECT replace(replace(s.sql, 'CREATE UNIQUE INDEX ', 'CREATE UNIQUE INDEX IF NOT EXISTS '),
                              'CREATE INDEX ', 'CREATE INDEX IF NOT EXISTS ') || ';' || char(10) ||
       'INSERT INTO _plugin_indexes (plugin_id, collection, index_name, fields) VALUES (' ||
       quote(i.plugin_id) || ', ' || quote(i.collection) || ', ' ||
       quote(i.index_name) || ', ' || quote(i.fields) ||
       ') ON CONFLICT (plugin_id, collection, index_name) DO NOTHING;'
FROM _plugin_indexes AS i
JOIN sqlite_schema AS s ON s.name = i.index_name
WHERE i.plugin_id = 'em-cash' AND s.type = 'index' AND s.tbl_name = '_plugin_storage'
ORDER BY i.collection, i.index_name;
SQL
```

Check that the file contains a `CREATE INDEX` and an `INSERT INTO _plugin_indexes`
for each Memberships index. It contains only schema metadata. Once the
local D1 database has the core EmDash migrations, test the file there.

```sh
test -s memberships-indexes.sql && pnpm exec wrangler d1 execute DB --local --file=memberships-indexes.sql
```

For the target database, use its binding name and Wrangler environment with
`--remote`. Reapplying the file preserves existing indexes and catalog
entries. Open **Import** again before uploading the export.

## Upgrading an RCP site to 0.4.2-rc.2

Keep new Checkout closed and run **Check against Stripe** through completion to backfill the receipt addresses on older imports. An ongoing or prepaid import pending this check can temporarily block new purchases. Other people with access to a receipt mailbox can request support but cannot use it to sign into the payer’s account. Rereads retain previous receipt addresses when Stripe changes them. Review shared or reassigned mailboxes privately before changing a hold.

For canceled adoptions the restricted key also needs read access to invoices, invoice payments, PaymentIntents and charges. The importer checks the last paid invoice and verifies its service line and unrefunded charge. An ambiguous payment leaves repurchase on hold and appears in the unreadable count on reread. The hold lapses at the evidenced service boundary. Under Import, use **Review canceled payments**, inspect the invoice, credit/refund and remaining paid access, then release the exact reviewed hold if appropriate. New evidence requires a new decision. Keep access evidenced by the original RCP expiry. Check pending and previously acknowledged paid Checkout manually when upgrading from 0.4.1. New transient verification failures now request Stripe redelivery.

### Free reader accounts and Mailchimp

Readers can verify a free account on the example site's account page and use
the same sign-in for checkout. Signup records verified identity only. The
account page offers a separate newsletter preference when both
`EM_CASH_MAILCHIMP_AUDIENCE_ID` and `EM_CASH_MAILCHIMP_API_KEY` are configured
for one publisher-owned audience. Store the API key as a deployment secret
and run the EmDash scheduler so pending preferences are retried and audience
unsubscribes are reflected. A fresh reader opt-in after a site withdrawal requests confirmation through
Mailchimp. Cleaned contacts can use the publisher's Mailchimp signup form
with a deliverable address.
WordPress and Stripe imports carry no mailing permission on their own.

The Business dashboard shows confirmed free signups and first paid subscriptions
by originating content ID for the selected date range. Choose **View signups
for this entry** in the editor to inspect any published entry, including one
with zero conversions. When calling `requestSignInLink` for free signup, pass
the published entry's `{ collection, entryId, slug }` as `origin`. The plugin
checks the locator, keeps it through email confirmation and counts the first
verified free account once. Existing free accounts without a known source
appear under Unattributed. Mailing consent remains a separate preference.
New paid conversions require a paid
Stripe invoice with a positive payment amount. Older subscriptions with
stored paid access and no origin are grouped under Unattributed using their
recorded creation date. RCP adoptions and previously paid readers identified
through an RCP adoption are excluded from new conversions.

## Member register and paid-member CSV

Open **Members** in the EmDash admin. Search by email, Stripe customer ID or active plan. Use the membership filter and the Previous and Next buttons to browse. Select an email to see that member’s billing, access intervals, team roles, private notes and 30 most recent email results. “Accepted” means the configured sender accepted the message. The history includes member notices and sign-in link attempts recorded since this feature was installed. Site-wide history from older versions has no recipient association.

The register shows one row per normalized mailbox. **Confirmed join (UTC)** shows the earliest evidenced membership start, or **Unknown** when the stored history has no confirmed date. **Paid** includes an owner within a recorded paid subscription period or with current, self-funded founding or gift access. Legacy customer-linked subscriptions use their stored billing terms. Trial, complimentary, gift-recipient, borrowed team and former paid access can be filtered separately. **Founder** includes earned founding badges after access expires. Independent plans appear together. The underlying reader identities, subscriptions and grants remain available in the portable export.

Pages and filters use the membership standing recorded when you open the register. A complete email finds one mailbox. A partial search also matches customer IDs and plans. Choose **Refresh register** to see subsequent changes. A canceled RCP member stays in **Paid** through the verified prepaid period and moves to **Former subscriber** at expiry.

In **Members → Download members and import CSV**, choose **Paid members (CSV)** for one row per current paying mailbox. The columns include the original join date, current plan IDs and named entitlements, founding badge, billing status, customer IDs, access types and profile answers. Each page uses the same paid filter as the register. Staff notes, grant reasons, delivery details and gift codes are excluded from this file.

A download takes its paid population from the start of the export. Register and export pages expire after 30 minutes. Erasing a member invalidates open views immediately.

## Reviewed bulk complimentary grants

Open **Members → Bulk complimentary grants**, paste up to 200 addresses, one per line, and select a plan, duration and staff reason. **Preview grants** saves the review and labels invalid and duplicate lines. **Apply reviewed grants** issues time only for the ready addresses. A finite grant stacks after existing complimentary time on the same plan. Each new grant records its effective interval and the approving administrator.

Leave the page or use **Pause after this recipient** to stop. Open the batch under **Saved batches** to see completed recipients and resume from another browser or administrator session. Each recipient has one operation key for that batch. Retrying after a lost response preserves the original grant and dates.

## Exporting members

In **Members → Download members and import CSV**, choose Members (CSV) or Members (JSON). Each reader, subscription
and entitlement has its own row, including expired and revoked access. Multiple
plans, overlapping grants and wallet-only purchases survive the export. A
subscription row carries its recorded price and currency, including a retained
legacy price. An older subscription without a currency uses USD. Email can be
empty for a wallet-only purchase. CSV cells are quoted and spreadsheet formula
prefixes are escaped. JSON preserves the original strings.

Team subscriptions include the billed seat count and per-seat price. Each
assigned seat has a separate row with its member, plan, current access and an
opaque reference to the team's subscription row. Managers' Stripe IDs stay on
the billing rows. The plans file includes the seat limit and allowed domain.

Choose **Plans and rules (JSON)** for the scope, prices, protection references,
preview, meter and trial settings needed to rebuild the rules. It also contains
free and per-plan capabilities, gift offer settings and profile questions.
Private promotion and redemption codes stay in the database. Downloads follow
all storage pages and contain allowlisted fields. Each page requires an EmDash
administrator and is logged with the actor and row count. Responses are private
and uncached. Keep the downloaded files with your private backups.

## Removing the plugin

1. Close checkout and remove the purchase buttons so new sales stop.
2. Cancel or move ongoing subscriptions in Stripe and reconcile prepaid access.
3. Download members and rules. Back up the entire database, including plugin
   storage and KV. The EmDash content JSON backup omits plugin storage.
4. Remove the site's Stripe webhook endpoint after outstanding events have
   settled. Remove the plugin and its theme components, then deploy the site.

## Import a member CSV

Open **Member tools → Import CSV**, select a UTF-8 file and choose **Preview
import**. The report lists each input row, including errors and skipped
payment history. Preview reads the local records and, when selected, Stripe.
**Apply reviewed rows** writes only the ready rows. Review again after a
connection failure or a change to the file, plan scope, profile questions or
billing terms. A review expires after 24 hours. Split files above 512 KB or
2,000 rows into smaller files with the same header.

| CSV field | How it is used |
| --- | --- |
| `email` | Required. Also accepts `Email Address`, `E-mail`, `Subscriber Email` and `Member Email`. Addresses are trimmed and normalized. Existing legacy reader IDs and join dates are retained. |
| `plan` | ID or unique name of a membership plan. Empty creates a free reader. A named plan creates complimentary access unless the row links a verified subscription. Aliases include `plan_id` and `Membership Level`. |
| `external_id` | Stable identity of a grant. Supply separate IDs for overlapping periods on the same plan. Duplicate source IDs in a file are reported. Exported CSVs already include stable record IDs. |
| `starts_at`, `ends_at` | UTC ISO timestamps or calendar dates. A date-only end includes the whole UTC day. An empty start uses the review time. An empty grant end gives indefinite access. A future start is enforced by the access check. |
| `status` | Active, expired or revoked grants retain their status. A replay keeps a locally revoked grant revoked. |
| `stripe_customer_id`, `stripe_subscription_id` | Select Stripe linking to verify the customer, mailbox and optional existing subscription with the configured account and mode. Subscription linking also requires a plan. Without the option, a customer ID is left unlinked and subscription rows need review. |
| `profile_<field key>` or `profile` | Answers for configured questions, or the exported JSON object. Import fills missing answers and preserves a reader's edits. Use semicolons between multiple choices in separate field columns. |
| `newsletter` | `withdrawn`, `unsubscribed`, `false`, `no` and `0` carry a withdrawal. Only an explicit reader preference can start a mailing subscription. |
| `membership_offers` | The same withdrawal values suppress membership offers independently of the newsletter. A reader opts back in from their account. |

For a round trip, recreate the plans and profile question keys from the rules
JSON first. Keep external IDs when splitting or rearranging the CSV. Each
subscription retains its verified Stripe terms, even when today's plan costs
more. Linking reads the existing customer and subscription, creates their
local records and grants only processor-verified paid time. The recorded
import value is zero for revenue reporting. A customer with untracked ongoing
billing must be reconciled before another subscription checkout can start.

The export includes historical article, pass and wallet payments. The CSV
importer reports those rows separately. Their payment proof, original access
and audit history can be restored from a full database backup. The same backup
restores team subscriptions, invitations, seat assignments and the redemption
state of gifts and founding memberships. Gift rows include the kind and state.
Their redemption codes and private messages stay out of downloads. RCP sites with
WordPress-paid access exceptions should use the existing **Import** and
**Reconciliation report** workflow.

## Profiles and member administration

In **Member tools → Questions and events**, add a stable field key, question,
answer type and any choices. Choose whether an answer is required and whether
to collect it at free signup. The reference account page validates signup
answers before mailing the link and writes them after the mailbox has been
verified. Readers can edit their own profile under **Your profile**. A checkout
customer cookie alone cannot edit a mailbox profile. Themes can use
`memberProfile`, `profileFormValues` and the packaged
`EmCashProfileFields.astro` component in their same-origin account form.

Use **Members** to give and revoke a membership. **Member tools → Member
history** accepts an email address, including addresses on pre-0.6 records.
It shows the reader's grants, billing, profile, recent events and private
staff notes. Select **Remove note** beside an individual note and confirm the action. The history retains the administrator and time of removal, without the note text. Retrying the original note operation cannot restore a removed note. Signing out all sessions invalidates active sessions and unused
sign-in links. Erasure requires the exact normalized email. Resolve ongoing
or unverified Stripe billing, unfinished checkouts and retained RCP source
uploads first. Erasure removes local reader records, access, billing links,
profile answers, notes, queued membership emails and credentials. It withdraws
membership offers and waits for an in-flight delivery to finish. Erasing a team
member removes their seat and invitation and preserves the manager's billing
and the other seats. The manager can issue a fresh invitation. Erasing a gift
buyer clears their details and personal message while preserving access for
another recipient. Reconcile any pending gift Checkout first. Erasure keeps an opaque audit history,
a hashed mailing withdrawal and hashed payment references so a replay cannot
restore access. A mailbox that already used its first-subscription offer
remains ineligible for another trial after erasure. Manage processor records and private backups
according to your site's retention policy.

### Operator CLI and HTTP API

Use an EmDash administrator's token with the `admin` scope. Set `EMDASH_URL` and
`EMDASH_API_TOKEN` in the operator's environment. The installed
`em-cash-members` command follows pagination and prints JSON lines.

```sh
em-cash-members members reader@example.org
em-cash-members plans
em-cash-members entitlements reader@example.org
em-cash-members events member.revoked
em-cash-members history < member.json
```

For history, `member.json` contains `{"email":"reader@example.org"}`.
The commands `note`, `remove-note`, `grant`, `revoke`, `signout` and `erase` accept a JSON
object on stdin. Notes take `body`. Remove-note takes the note `id` returned by the selected member's history. Grants take `plan` and optional `endsOn`
and `note`. Revoke takes the grant `id` returned by history. Erase takes
`confirmation` matching the email. Supply a UUID in `operation` for notes,
note removal, grants, signout and erasure and reuse it when retrying the same change.

All operator routes are under `/_emdash/api/plugins/em-cash/`. Send a Bearer
token or an administrator session with `X-EmDash-Request: 1`. POST JSON using
`Content-Type: application/json`. Success is wrapped in `data` and is
`private, no-store`.

| Route | Request |
| --- | --- |
| GET `members-export` | `section=readers\|subscriptions\|entitlements\|team_seats\|paid_members\|rules`. Returns a versioned page. The first rules page also includes profile questions. |
| POST `member-bulk-grants` | `preview` takes a stable batch UUID, `addresses`, `planId`, `days` and `reason`. Use `get` with that ID to inspect a saved review, or `list` to page through saved batches. Each `apply` with the ID confirms one ready recipient. |
| GET `member-lookup` | `resource=members\|plans\|entitlements\|subscriptions\|events`, optional `q`, `memberId`, event `type`, `limit` and `cursor`. Continue until `cursor` is null, including after an empty filtered page. A member can have distinct payment identities. For the mailbox register, request `resource=members` and `register=all\|paid\|free\|founder\|complimentary\|gift\|team\|former\|trial\|access\|no_access`. Request `view=new` to reuse the returned `view` for further filters. With `exactEmail=1`, `q` selects a complete mailbox. |
| POST `member-operations` | Use a CLI command name as `action` with its arguments above, or use `settings`, `questions`, `webhook`, `deliver` or `redeliver` as in the admin. Settings changes require the last revision. |
| POST `member-import` | Preview with `{action:"preview",csv,offset,linkStripe}`. Apply with `action:"apply"` and the matching `reviewKey` and `reviewedAt` from that page. Follow `nextOffset`. |

### Native MCP tools

On EmDash 1.8.0, enable the Memberships MCP tools on the plugin's admin page.
Create an administrator's API token with the `mcp:tools:em-cash` scope. Use
Streamable HTTP at `https://your-site.example/_emdash/api/mcp` and supply the
Bearer token in the MCP client. EmDash's `admin` token scope is separate from
its MCP permission. Consent applies to the current set of tool definitions.

```sh
curl --request POST "$EMDASH_URL/_emdash/api/mcp" \
  --header "Authorization: Bearer $EMDASH_MCP_TOKEN" \
  --header 'Content-Type: application/json' \
  --header 'Accept: application/json, text/event-stream' \
  --data '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

The host registers `em-cash__members_stats`, `em-cash__members_plans`,
`em-cash__members_find`, `em-cash__members_get`, `em-cash__members_rules`,
`em-cash__members_check_access`, `em-cash__members_events`,
`em-cash__members_grant_pro`, `em-cash__members_requests` and
`em-cash__members_expiring`. All tools require an administrator identity.
Member search and the event/rule lists return opaque pagination cursors.
Access checks use a published entry locator and simulate the verified
mailbox's entitlements, without consuming metered reads or settling payments.
The grant tool is marked destructive. Supply `email`, `planId`, `days`, `key`
and `reason`, reusing the same key and arguments if retrying. The grant and
its event retain the authenticated staff actor.

`members_requests` is read-only and lists pending plan applications (plans
on request), oldest first: applicant email, plan ID, scope and profile
answers, paged with a cursor like the member and event lists. There is no
MCP tool to approve or reject one; use the **Plan requests** admin page.

`members_expiring` lists memberships losing access inside a window of `days`
(default 14, maximum 90): a subscription set to cancel or past due, a trial
ending, and an owner grant, gift, founding offer or team seat with an end
date. It is read-only, makes no Stripe calls and is paged the same way as
`members_find`: keep calling with the returned `cursor` until it is null,
even through an empty page. The same list is in the admin under
**Memberships → Ending soon**.

EmDash 1.8.0 scopes MCP access per plugin, so the Memberships MCP scope
allows its consented read operations and keyed grant operation. Ordinary
content-read tokens and editors fail the host's scope or role checks.

### MCP call audit records

From 0.7.0, every call that reaches a native MCP tool's route — whichever of
EmDash's front doors it arrives through — records who called it (the EmDash
user ID this route's own check verified, or "unknown" if that fallback is
ever reached), which tool, a SHA-256 digest of the call's input (never the
input itself, so an address passed to `members_get` or `members_grant_pro`
is never stored in clear here), and whether it succeeded. EmDash 1.8 gives a
native plugin no API to write to the host's own audit log, so this keeps a
record of its own. A call that EmDash's own permission check refuses,
before this plugin's route runs at all, is not in this table: for a genuine
MCP-protocol call, EmDash's own audit log already has it; for the
equivalent authenticated admin JSON route, nothing does today. A storage
problem while recording never fails the tool call itself — it is logged and
the most recent failure is shown as a banner on **Memberships → Ending
soon**, next to a table of the last 25 calls. Rows are kept for 30 days;
pruning runs roughly hourly and keeps going within that hour while it keeps
finding a full page to remove, up to a bounded number of pages, so normal
volumes stay near the 30-day steady state. See
`docs/MEMBERSHIPS_0_7_MCP.md` for the full design.

### Membership events and integrations

Open **Member tools → Questions and events → Integration destinations** as an EmDash administrator. Create a named destination, enter its HTTPS URL, select event types and save. An empty event selection receives all supported types. The URL must be free of user credentials, query parameters and fragments. The host needs `EMDASH_ENCRYPTION_KEY` to encrypt signing keys. Copy the generated signing key to the receiver when it is displayed. **Rotate signing key** shows its replacement once. Queued retries use the current key. Each destination has its own filters, attempts, response codes and replay action.

For signup and profile-update events, select the profile questions this destination may receive. The default selection is empty. The plugin snapshots only the selected answers for that destination at the time of the event. An optional `profile` object contains those answers. Private notes, gift messages, redemption codes, invitations, email addresses used for identity, sign-in links and payment credentials stay out of the envelope. Account erasure removes queued answer snapshots. A membership event grants no marketing consent. Check the member’s recorded newsletter or membership-offer preference before sending marketing email.

Disabling a publisher destination or changing its event or answer selections retires its outstanding deliveries. Enabling it again starts with newly recorded events. Create a new destination to change the receiving URL. A request already in flight can finish. Other destinations continue independently. The activity log keeps historical events when there are no destinations. A new receiver starts with events captured after it is configured. An administrator can use the members export for an initial snapshot.

An existing installation can continue to set `EM_CASH_MEMBER_WEBHOOK_URL` and `EM_CASH_MEMBER_WEBHOOK_SECRET` (at least 32 characters). Its original filters, pause switch, destination hash, pending rows, signature headers and payload format continue to work. A host webhook carries the public audit envelope without profile answers. Each minute the EmDash scheduler checks due deliveries. **Deliver queued events** runs recovery manually. A non-2xx response, redirect or transport error is retried after 1, 2, 4 and 8 minutes. After the fifth attempt, inspect the destination’s history and select **Replay**. A lost response can produce duplicate deliveries. Each retry carries the same event ID and body.

#### Verify a webhook

`Memberships-Delivery` identifies the event. `Memberships-Signature` contains `t=<Unix seconds>,v1=<lowercase hex HMAC>`. HMAC-SHA256 covers the UTF-8 bytes of `timestamp + "." + deliveryId + "."` followed by the exact received body bytes. The package helper checks the signature, the body ID and a five-minute timestamp window. This uses the Memberships header names and signing format already used by the host-configured webhook.

```js
import { verifyMembershipDelivery } from "@simplethingsltd/emdash-memberships/events";

export async function receive(request, signingKey, applyOnce) {
  const body = new Uint8Array(await request.arrayBuffer());
  if (!await verifyMembershipDelivery(signingKey, body, request.headers)) {
    return new Response(null, { status: 401 });
  }
  const event = JSON.parse(new TextDecoder().decode(body));
  await applyOnce(event.id, event); // Persist the ID and the consumer's effect together.
  return new Response(null, { status: 204 });
}
```

Version 1 events contain `id`, `type`, `memberId`, `resourceId`, `actor` and `occurredAt`. Member and resource IDs are opaque hashes. `memberId` matches `member_id` in exports and can be null for a site-wide event or wallet payment. `member.plans_changed` also carries `planChange.before` and `planChange.after`, the sorted effective plan IDs. An empty array indicates free standing. Holding another entitlement to the same plan preserves that plan when one grant ends.

#### Subscribe and acknowledge

To run a local listener or a separate worker, create a destination with an empty URL. Select `member.plans_changed` for a plan-change subscriber, or select the events the listener needs. Copy its destination ID and one-time subscriber key. Keep the key on your server. Each subscriber can read and acknowledge its own selection independently.

```js
async function feed(input) {
  const url = new URL("/_emdash/api/plugins/em-cash/member-event-feed", publisherOrigin);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-EmDash-Request": "1",
      "Memberships-Subscriber-Key": subscriberKey,
    },
    body: JSON.stringify(input),
  });
  if (!response.ok) throw new Error("Member event feed returned HTTP " + response.status);
  return (await response.json()).data;
}

const read = await feed({ id: subscriberId, limit: 10 });
for (const event of read.events) await applyOnce(event.id, event);
if (read.receipt) await feed({ id: subscriberId, receipt: read.receipt });
```

Read up to 25 events per request. Reading leaves them pending. The opaque receipt acknowledges only the returned batch and can be retried after a lost response. After a restart, poll with the same destination ID and key to resume. A rotated subscriber key preserves its pending work. A late event stays available even if it shares a timestamp with an acknowledged event.

#### Tagged event mapping

| Tagged event | Memberships 0.6 producer |
| --- | --- |
| `member.created` | Confirmed free signup. The verified mailbox and reader creation time identify the registration. |
| `member.plans_changed` | Changes in the reader’s effective plan set after grants, Stripe synchronization, gift claims and team seats. The scheduler checks stored start and expiry dates, settles import changes and rechecks seated members after a team’s billing, grant or ownership changes. |
| `member.profile_updated` | Verified reader profile save, keyed by the saved answers revision. |
| `member.deleted` | `member.erased` after the guarded member-erasure operation finishes. |
| `checkout.completed` | Finalized Stripe article, pass, recurring, team or gift Checkout. Browser return and signed Checkout events share the Checkout Session occurrence. |
| `subscription.updated` | Reconciliation with the subscription fetched from Stripe, keyed by the saved subscription revision. |
| `subscription.cancel_scheduled` | A confirmed period-end or dated cancellation. Resuming and scheduling another cancellation starts a new occurrence. |
| `subscription.ended` | A previously established subscription reaches a terminal Stripe status. Remaining legacy prepaid access follows its own expiry. |
| `payment.failed` | Signed `invoice.payment_failed` for a known subscription. The invoice and attempt distinguish distinct failures from repeat delivery. |
| `gift.purchased` | Confirmed gift payment, attributed to the buyer. Recipient claims have their own event. |
| `gift.redeemed` | The verified recipient claims access, or a paid founder receives their own entitlement. |
| `team.created` | Confirmed per-seat subscription or staff-issued complimentary team. |
| `team.member_joined` | A verified reader claims a roster seat through an invitation, link or domain. |
| `team.member_removed` | A team manager or staff member removes an occupied seat. Withdrawing an unaccepted invitation leaves standing unchanged. |
| `download.fetched` | The private download endpoint authorizes the member, obtains the file, rechecks access and reserves a use. A permitted retry uses the same occurrence. |

Additional local events cover imports, grants, revocations, private-note creation and removal (metadata only), sign-out, consent, customer linking, purchases, refunds, exports and configuration changes. **Questions and events** returns the full type list. The [tagged upstream contract](https://github.com/ryanedick/emdash-membership/blob/v0.5.0/README.md#events-and-webhooks) describes the source vocabulary.

### Payment alerts in member history

Open **Member tools**, find the payer by email and review **Payment alerts**. The Stripe case ID opens the corresponding investigation in Stripe Workbench by searching for the ID. An early fraud warning calls for review. A dispute suspends the affected founding or gift purchase. Winning the dispute restores that purchase if it is still eligible. Other memberships continue under their own payment and access rules.

Existing Stripe webhook endpoints need the dispute and Radar events listed above. The Stripe key needs read access to charges, invoice payments and invoices to confirm the affected payment.
