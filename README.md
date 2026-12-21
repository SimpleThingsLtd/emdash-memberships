# EmDash Memberships

Someone who misses Wednesday’s class can watch it on Saturday. A student who buys a workshop can come back to it after their monthly plan ends. You choose which lessons each plan opens and which purchases people keep.

The [native plugin](packages/em-cash-plugin/README.md) runs on your EmDash site. Your Astro theme asks what the reader may open before it sends the page. Stripe handles card payments. The [directory guide](packages/emdash-memberships-setup/docs/installation.md) explains setup and requests no permissions. Install the native package to run Memberships.

[Try the same lesson as two students](https://sandbox.emdashmemberships.com/lessons/cut?as=kit) · [Setup and access rules](https://emdashmemberships.com/technical-guide) · [Theme examples](https://emdashmemberships.com/examples.md) · [Release history](https://emdashmemberships.com/changelog)

## Install on your site

We tested [Memberships 0.6.2](https://www.npmjs.com/package/@simplethingsltd/emdash-memberships/v/0.6.2) on EmDash 1.8.0. Use server rendering, a verified sender for sign-in links and a Stripe sandbox for your first test.

```sh
pnpm add --save-exact @simplethingsltd/emdash-memberships@0.6.2
```

Follow the [setup instructions](https://emdashmemberships.com/start.md) to register the plugin, protect a lesson and test it signed out. Check that the preview and search results leave the paid text out. Then grant a test reader access and open the lesson again.

The [setup guide in the EmDash directory](https://plugins.emdashcms.com/plugins/@emdashmemberships.bsky.social/emdash-memberships) has its own version, 0.1.6. Installing the guide gives you instructions. The npm package above runs the membership checks.

The tested hosts include EmDash 1.4 through 1.8 on Astro 6 and 7. Use Node.js 22.16 or later for Astro 6 and 22.23.4 or later for Astro 7. On a new Cloudflare D1 site, [check the indexes and scheduled jobs](https://emdashmemberships.com/changelog#first-sign-in) on a copy before opening sign-in. Existing members or purchases? Leave the first-install SQL alone.

On Workers Free, each scheduled run can make 50 D1 calls. Our EmDash 1.8.0 test with audit logging used 43 calls after a restart on the hour. Creating a scheduled content archive took 88. Keep a separate database backup for purchases and queued email. Try a full restore on a copy before relying on your backups.

## Test a change

Use Node.js 24 and pnpm 10.32.1. Start in this directory. The package README also describes the broader release tests. The commands below run the checks included in this repository.

```sh
pnpm install --frozen-lockfile
pnpm check:release
```

The tests cover the plugin and guide. The install check packs the plugin, installs it in a temporary project and checks its public entry points. With `--upgrade`, it starts a local EmDash site on 0.5.2, saves a rule and a grant, then reads them through the packed version using the same SQLite database. It needs npm registry access and an available loopback port.

The release check runs the tests, type checks, upgrade check and Cloudflare build, then starts a disposable local Worker. The HTTP checks open the same page as a visitor and a signed-in reader, expire the reader's session and try again. They also check that the admin route refuses an anonymous request. The sample post and import records are fictional. No Cloudflare account, live email or deployment is needed.

## Get help

[Report a bug](https://github.com/SimpleThingsLtd/emdash-memberships/issues) with a fictional example. For setup questions or help moving a site, email support@emdashmemberships.com. [Report security issues privately](SECURITY.md).

[MIT licence](LICENSE) · Simple Things Ltd
