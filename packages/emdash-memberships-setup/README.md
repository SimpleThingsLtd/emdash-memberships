# EmDash Memberships setup guide

A sandboxed directory plugin that only explains how to install `@simplethingsltd/emdash-memberships`. It declares no capabilities, stores nothing, and does not gate content.

## Publish guide 0.1.6

The guide targets native Memberships 0.6.2 and EmDash 1.8.0. Publish it after checking the exact native package on npm and the setup instructions on the deployed product site.

From this package directory, use the workspace's installed CLI.

```sh
pnpm test && pnpm typecheck && pnpm build && pnpm validate
pnpm exec emdash-plugin whoami
```

Confirm the publisher is `emdashmemberships.bsky.social` (`did:plc:nbwbibzq4yzfm5bgui2hlics`), the manifest names `security@emdashmemberships.com` and the package version is 0.1.6. Publish with `pnpm exec emdash-plugin publish --json` and record the release URI, CID and checksum. Run `pnpm exec emdash-plugin info emdashmemberships.bsky.social emdash-memberships --version 0.1.6 --json`. On the public listing, check version **0.1.6**, the **Installation** command for **0.6.2**, and the linked theme files. [Public listing](https://plugins.emdashcms.com/plugins/@emdashmemberships.bsky.social/emdash-memberships)
