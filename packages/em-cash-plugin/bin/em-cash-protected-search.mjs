#!/usr/bin/env node
import path from "node:path";
import { parseArgs } from "node:util";

import {
	ALLOW_UNTESTED_ENV,
	DEFAULT_CONFIG_FILE,
	TESTED_EMDASH_MINORS,
	TARGETS,
	loadSearchConfig,
	runProtectedSearchMigration,
} from "./lib/protected-search.mjs";

const usage = `Usage: em-cash-protected-search <${TARGETS.join("|")}> [--config <file>] [--root <dir>]

Keeps the body of every gated collection out of EmDash's search index.
Run it after "emdash seed" and before every deploy. It is idempotent.

  local       the SQLite file in EM_CASH_DATABASE_URL (default file:./data.db)
  staging     the remote D1 database, through the site's Wrangler, --env staging
  production  the remote D1 database, through the site's Wrangler

Options:
  --config <file>  the site's table of gated collections
                   (default: ${DEFAULT_CONFIG_FILE} in the root)
  --root <dir>     the site's root (default: the current directory)
  -h, --help       show this help

${DEFAULT_CONFIG_FILE}:
  {
    "collections": [
      { "collection": "posts", "searchable": ["title", "excerpt"], "neverSearchable": ["content"] },
      { "collection": "videos", "searchable": [], "neverSearchable": ["title", "introduction"] }
    ],
    "wranglerConfig": "wrangler.jsonc",
    "d1Binding": "DB"
  }

An empty "searchable" list means the collection has no search index at all.

It rewrites EmDash's search tables only when the database was last migrated by,
and the site's installed emdash is, EmDash ${TESTED_EMDASH_MINORS.join(", ")}.
Otherwise it checks the index and exits with an error if it is stale.
Set ${ALLOW_UNTESTED_ENV}=1 to rewrite anyway.
`;

let parsed;
try {
	parsed = parseArgs({
		allowPositionals: true,
		options: {
			config: { type: "string" },
			root: { type: "string" },
			help: { type: "boolean", short: "h" },
		},
	});
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	console.error(usage);
	process.exit(1);
}

const { values, positionals } = parsed;
if (values.help) {
	console.log(usage);
	process.exit(0);
}

const target = positionals[0] ?? "local";
if (positionals.length > 1 || !TARGETS.includes(target)) {
	console.error(usage);
	process.exit(1);
}

const root = path.resolve(values.root ?? process.cwd());
const configPath = path.resolve(root, values.config ?? DEFAULT_CONFIG_FILE);

try {
	const config = await loadSearchConfig(configPath);
	await runProtectedSearchMigration({ target, root, config });
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exit(1);
}
