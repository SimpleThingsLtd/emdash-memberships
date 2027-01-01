import { mkdirSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const templatesDir = fileURLToPath(new URL("../templates/", import.meta.url));

// Kept in sync with COLLECTION_SLUG_PATTERN in src/lib/content-locator.ts.
// Duplicated here because the bin runs as plain JS against an installed
// package and must not import the package's own TypeScript source.
export const COLLECTION_SLUG_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

export const INIT_USAGE = `Usage: emdash-memberships init [options]

Writes the starter theme files a new site needs: a membership page, an
account and sign-in page, and a protected example page for one collection.
These are trimmed copies of the reference theme published at
https://emdashmemberships.com/examples.md, kept in sync with it by
test/init-templates-match-examples.test.mjs in this package's own repo.

There is no downloads route here yet: the published examples do not
include one, so init writes nothing for it. See README.md > "Private
downloads" to add one by hand.

Options:
  --collection <name>   the collection the example page protects (default: posts)
  --pages-dir <dir>     where to write pages, relative to --root (default: src/pages)
  --root <dir>          the site's root (default: the current directory)
  --force               overwrite files that already exist
  --dry-run             print what would be written without writing it
  -h, --help            show this help

It makes no network request and reads nothing but the files it is about to
write, so it is always safe to run before Stripe, an email provider or a
database are configured.
`;

function readTemplate(name) {
	return readFileSync(path.join(templatesDir, name), "utf8");
}

/**
 * The scaffold files `init` writes, relative to --pages-dir. Each entry's
 * `source` is read fresh from bin/templates/ so there is exactly one copy
 * of this content on disk.
 */
export function scaffoldFiles(collection) {
	const article = readTemplate("article-slug.astro").replaceAll("__COLLECTION__", collection);
	return [
		{ path: "membership.astro", source: readTemplate("membership.astro") },
		{ path: path.join("membership", "checkout.ts"), source: readTemplate("membership-checkout.ts") },
		{ path: "account.astro", source: readTemplate("account.astro") },
		{ path: path.join(collection, "[slug].astro"), source: article },
	];
}

export function parseInitArgs(argv) {
	const { values } = parseArgs({
		args: argv,
		options: {
			collection: { type: "string", default: "posts" },
			"pages-dir": { type: "string", default: path.join("src", "pages") },
			root: { type: "string", default: "." },
			force: { type: "boolean", default: false },
			"dry-run": { type: "boolean", default: false },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	if (!COLLECTION_SLUG_PATTERN.test(values.collection)) {
		throw new Error(`--collection must be a lower-case collection slug, for example "posts". Got "${values.collection}".`);
	}
	if (!values["pages-dir"].trim()) throw new Error("--pages-dir must not be empty.");
	return {
		collection: values.collection,
		pagesDir: values["pages-dir"],
		root: path.resolve(values.root),
		force: values.force,
		dryRun: values["dry-run"],
		help: values.help,
	};
}

const DEFAULT_PAGES_DIR = path.join("src", "pages");

export function nextSteps(options) {
	const { pagesDir, collection } = options;
	// Astro's own routing, not this tool, decides which URL a page answers.
	// This assumes the default --pages-dir is the site's real pages root.
	const routingNote = pagesDir === DEFAULT_PAGES_DIR
		? ""
		: `\n     (these are the URLs Astro would route from ${DEFAULT_PAGES_DIR}; with --pages-dir ${pagesDir}, use whatever URL your astro.config routes to that directory.)`;
	return `Next steps:
  1. Register the plugin in astro.config.mjs, if it is not there yet:
       import { emCashPlugin } from "@simplethingsltd/emdash-memberships";
       // inside emdash({ ... plugins: [emCashPlugin()] })
  2. Connect Stripe. Either:
       a. In the admin, once EMDASH_ENCRYPTION_KEY is set on the host: open
          Memberships -> Connections -> "Set up or recover Stripe" and enter
          a restricted key. This also creates the webhook for you.
       b. Or set three environment variables and forward the webhook yourself:
            STRIPE_SECRET_KEY=sk_test_...
            STRIPE_WEBHOOK_SECRET=whsec_...
            PUBLIC_SITE_URL=http://localhost:4321
          stripe listen --forward-to <site>/_emdash/api/plugins/em-cash/stripe-webhook
  3. Start the site, create a membership plan or protect an entry in the
     admin (/_emdash/admin), then open /membership or /${collection}/<slug>.${routingNote}
  4. Run \`emdash-memberships doctor\` to check the result against the theme contract.
`;
}

export async function runInit(argv) {
	const options = parseInitArgs(argv);
	if (options.help) {
		console.log(INIT_USAGE);
		return;
	}
	const pagesRoot = path.resolve(options.root, options.pagesDir);
	const files = scaffoldFiles(options.collection);
	const written = [];
	const skipped = [];
	for (const file of files) {
		const target = path.join(pagesRoot, file.path);
		const relative = path.relative(options.root, target).split(path.sep).join("/");
		if (existsSync(target) && !options.force) {
			skipped.push(relative);
			continue;
		}
		if (!options.dryRun) {
			mkdirSync(path.dirname(target), { recursive: true });
			writeFileSync(target, file.source);
		}
		written.push(relative);
	}

	console.log(options.dryRun ? "Would write:" : "Wrote:");
	for (const relative of written) console.log(`  ${relative}`);
	if (written.length === 0) console.log("  (nothing -- every file already exists; pass --force to overwrite)");
	if (skipped.length > 0) {
		console.log("");
		console.log("Skipped (already exists; pass --force to overwrite):");
		for (const relative of skipped) console.log(`  ${relative}`);
	}
	console.log("");
	console.log(nextSteps(options));
}
