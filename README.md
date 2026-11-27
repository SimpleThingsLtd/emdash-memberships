# EmDash Memberships

Memberships, paywalls and pay-per-article for [EmDash](https://emdashcms.com)
sites. Readers pay through Stripe Checkout and Stripe Billing. Programmatic
clients can pay with x402, which is optional. Three Astro components go in your
theme. The plugin reports whether a reader has access. Your theme decides what
a reader without access sees.

- npm: [`@simplethingsltd/emdash-memberships`](https://www.npmjs.com/package/@simplethingsltd/emdash-memberships)
- Website: https://emdashmemberships.com
- License: MIT

## Status of this repository

This is the plugin's public home, with issues open. The source code is not here
yet. It moves into this repository by 27 December 2026. Until then, the npm
package is the readable source. It contains unminified JavaScript, the Astro
components and the protected-search script, so you can inspect everything that
runs on a site.

## Install

```bash
pnpm add @simplethingsltd/emdash-memberships
# or
npm install @simplethingsltd/emdash-memberships
```

Works with `emdash` 1.4 to 1.6, `astro` 6 or 7 and React 18 or 19. Astro 7 needs
Node.js 22.23.4 or newer. The package README on npm has setup, configuration
and the protected-search instructions.

## Support

- Site owners, and paid launch or migration work: support@emdashmemberships.com
- Bugs and feature requests: [open an issue](https://github.com/SimpleThingsLtd/emdash-memberships/issues)
- Security vulnerabilities: email security@emdashmemberships.com. Please do not
  open a public issue.
