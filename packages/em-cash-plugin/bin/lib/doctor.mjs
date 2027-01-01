import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";

import { DEFAULT_CONFIG_FILE } from "./protected-search.mjs";

export const DOCTOR_USAGE = `Usage: emdash-memberships doctor [options]

Statically checks a site's theme files against the contract EmDash
Memberships relies on. It reads files only -- no database, no network, no
Stripe call -- so it is safe to run against a site that is not configured
yet, and it never changes anything.

Checks:
  - the membership page, account page and one protected example page exist
  - a page that calls a Memberships function sends Cache-Control: private, no-store
  - a page or route with a POST handler calls isSameSitePost()
  - the sign-in page includes <EmCashSignInCheck>
  - every gated collection is listed in ${DEFAULT_CONFIG_FILE}

Options:
  --collection <name>   the collection the example page should protect (default: posts)
  --pages-dir <dir>     where pages live, relative to --root (default: src/pages)
  --root <dir>          the site's root (default: the current directory)
  --config <file>       the site's gated-collection table (default: ${DEFAULT_CONFIG_FILE} in --root)
  -h, --help            show this help

Exits 0 when every check passes, 1 when a check fails.
`;

const SITE_IMPORT_RE = /from\s+["']@simplethingsltd\/emdash-memberships\/site["']/;
const PRIVATE_NO_STORE_RE = /Cache-Control[^\n]{0,120}?private[^\n]{0,40}?no-store|private[^\n]{0,40}?no-store[^\n]{0,120}?Cache-Control/i;
const POST_HANDLER_RE = /export\s+const\s+POST\s*[:=]|Astro\.request\.method\s*===\s*["']POST["']|request\.method\s*===\s*["']POST["']/;
const SIGN_IN_PAGE_RE = /requestSignInLink|completeSignIn/;

// Exported `/site` helpers whose own Response already sets Cache-Control and
// checks isSameSitePost(), documented next to their definition in src/site.ts.
// A route whose exported POST handler is nothing but a delegate to one of
// these inherits both guarantees, so it does not need its own check.
const SELF_PROTECTING_CALLS = ["membershipCheckoutForm"];

/**
 * Strips `//` and `/* *\/` comments (string and template-literal contents
 * are left alone) so a mention of a self-protecting call's name in a
 * comment -- a TODO, a dead note -- can never be mistaken for the real
 * delegation this heuristic exists to recognise.
 */
function stripComments(source) {
	let out = "";
	for (let i = 0; i < source.length; i++) {
		const ch = source[i];
		const next = source[i + 1];
		if (ch === "/" && next === "/") {
			while (i < source.length && source[i] !== "\n") i++;
			out += "\n";
			continue;
		}
		if (ch === "/" && next === "*") {
			i += 2;
			while (i < source.length && !(source[i] === "*" && source[i + 1] === "/")) i++;
			i++;
			continue;
		}
		if (ch === '"' || ch === "'" || ch === "`") {
			const quote = ch;
			out += ch;
			i++;
			while (i < source.length && source[i] !== quote) {
				if (source[i] === "\\") {
					out += source[i] + (source[i + 1] ?? "");
					i += 2;
					continue;
				}
				out += source[i];
				i++;
			}
			out += source[i] ?? "";
			continue;
		}
		out += ch;
	}
	return out;
}

/**
 * Extracts the source text of the exported `POST` route handler's
 * declaration statement -- from `export const POST` to the end of that
 * statement -- by balancing brackets, so the self-protecting check below
 * never looks past it into unrelated code elsewhere in the file.
 */
function extractPostExportStatement(source) {
	const start = /export\s+const\s+POST\b[^=]*=/.exec(source);
	if (!start) return null;
	let depth = 0;
	let end = source.length;
	for (let i = start.index; i < source.length; i++) {
		const ch = source[i];
		if (ch === "(" || ch === "{" || ch === "[") depth++;
		else if (ch === ")" || ch === "}" || ch === "]") depth--;
		else if (depth <= 0 && ch === ";") {
			end = i + 1;
			break;
		}
	}
	return source.slice(start.index, end);
}

/**
 * True only when the exported `POST` handler's entire body is a delegate
 * to one of `SELF_PROTECTING_CALLS` -- an arrow function whose expression
 * body is the call, or whose block body is a single `return` of the call
 * -- matching the shipped `membership/checkout.ts` template exactly. A
 * handler that calls the helper as one step among others, or merely
 * mentions its name (import, comment, string), is not exempted: it must
 * pass the check itself. This is still a static, regex-based heuristic, not
 * real control-flow analysis.
 */
function delegatesToSelfProtectingCall(source) {
	const statement = extractPostExportStatement(stripComments(source));
	if (!statement) return false;
	return SELF_PROTECTING_CALLS.some((name) => {
		const expressionBody = new RegExp(`=>\\s*(await\\s+)?${name}\\s*\\([^;]*\\)\\s*;?\\s*$`);
		const blockBody = new RegExp(`=>\\s*\\{\\s*return\\s+(await\\s+)?${name}\\s*\\([^;]*\\)\\s*;?\\s*\\}\\s*;?\\s*$`);
		return expressionBody.test(statement) || blockBody.test(statement);
	});
}

export function parseDoctorArgs(argv) {
	const { values } = parseArgs({
		args: argv,
		options: {
			collection: { type: "string", default: "posts" },
			"pages-dir": { type: "string", default: path.join("src", "pages") },
			root: { type: "string", default: "." },
			config: { type: "string" },
			help: { type: "boolean", short: "h", default: false },
		},
	});
	return {
		collection: values.collection,
		pagesDir: values["pages-dir"],
		root: path.resolve(values.root),
		configPath: path.resolve(values.root, values.config ?? DEFAULT_CONFIG_FILE),
		help: values.help,
	};
}

function walkFiles(dir) {
	if (!existsSync(dir)) return [];
	const out = [];
	for (const name of readdirSync(dir)) {
		const full = path.join(dir, name);
		const stat = statSync(full);
		if (stat.isDirectory()) out.push(...walkFiles(full));
		else if (/\.(astro|ts|js|mjs)$/.test(name)) out.push(full);
	}
	return out;
}

function readSafely(file) {
	try {
		return readFileSync(file, "utf8");
	} catch {
		return null;
	}
}

/**
 * Finds every string literal passed as the collection in a content
 * locator (`getEmDashEntry("posts", ...)` or `{ collection: "posts" }`),
 * statically, by regex over the source. A page may name more than one.
 */
function literalCollections(source) {
	const found = new Set();
	for (const match of source.matchAll(/getEmDashEntry\(\s*["']([a-z][a-z0-9_-]*)["']/g)) found.add(match[1]);
	for (const match of source.matchAll(/collection\s*[:=]\s*["']([a-z][a-z0-9_-]*)["']/g)) found.add(match[1]);
	return found;
}

/**
 * Runs every check and returns `{ ok, lines }`. Kept separate from
 * `runDoctor` so tests can assert on structured results instead of parsing
 * printed text.
 */
export function checkSite(options) {
	const pagesRoot = path.resolve(options.root, options.pagesDir);
	const lines = [];
	let ok = true;
	const fail = (message) => {
		ok = false;
		lines.push({ status: "fail", message });
	};
	const warn = (message) => lines.push({ status: "warn", message });
	const pass = (message) => lines.push({ status: "pass", message });

	const expected = {
		membership: path.join(pagesRoot, "membership.astro"),
		account: path.join(pagesRoot, "account.astro"),
		article: path.join(pagesRoot, options.collection, "[slug].astro"),
	};
	for (const [label, file] of Object.entries(expected)) {
		const relative = path.relative(options.root, file).split(path.sep).join("/");
		if (existsSync(file)) pass(`${label} page exists (${relative}).`);
		else fail(`${label} page is missing. Expected ${relative}. Run "emdash-memberships init" to write it.`);
	}

	const files = walkFiles(pagesRoot);
	const memberFiles = files.filter((file) => {
		const source = readSafely(file);
		return source !== null && SITE_IMPORT_RE.test(source);
	});
	if (memberFiles.length === 0) {
		warn(`No page under ${path.relative(options.root, pagesRoot) || "."} imports "@simplethingsltd/emdash-memberships/site" yet.`);
	}
	for (const file of memberFiles) {
		const source = readSafely(file) ?? "";
		const relative = path.relative(options.root, file).split(path.sep).join("/");
		if (PRIVATE_NO_STORE_RE.test(source)) pass(`${relative} sends Cache-Control: private, no-store.`);
		else if (delegatesToSelfProtectingCall(source)) pass(`${relative} hands the request to a /site helper that already sends Cache-Control: private, no-store.`);
		else fail(`${relative} calls a Memberships function but does not set Cache-Control: private, no-store. Protected and signed-in responses must never be cached between readers (docs/SECURITY_BOUNDARIES.md).`);
	}

	const postFiles = files.filter((file) => {
		const source = readSafely(file);
		return source !== null && POST_HANDLER_RE.test(source);
	});
	for (const file of postFiles) {
		const source = readSafely(file) ?? "";
		const relative = path.relative(options.root, file).split(path.sep).join("/");
		if (source.includes("isSameSitePost")) pass(`${relative} checks isSameSitePost() before acting on its POST.`);
		else if (delegatesToSelfProtectingCall(source)) pass(`${relative} hands its POST to a /site helper that already checks isSameSitePost().`);
		else fail(`${relative} handles a POST but never calls isSameSitePost(). Astro's own origin check is off on an EmDash site, so a cross-site form could act as a signed-in reader (docs/SECURITY_BOUNDARIES.md).`);
	}

	const signInFiles = files.filter((file) => {
		const source = readSafely(file);
		return source !== null && SIGN_IN_PAGE_RE.test(source);
	});
	if (signInFiles.length === 0) {
		warn("No page calls requestSignInLink() or completeSignIn(), so the sign-in check could not be looked for.");
	}
	for (const file of signInFiles) {
		const source = readSafely(file) ?? "";
		const relative = path.relative(options.root, file).split(path.sep).join("/");
		if (source.includes("EmCashSignInCheck")) pass(`${relative} includes <EmCashSignInCheck>.`);
		else warn(`${relative} is the sign-in page but does not include <EmCashSignInCheck>. It degrades to a honeypot field with no Turnstile keys set, so it is safe to add even before Stripe or email are configured.`);
	}

	const gated = new Set();
	for (const file of files) {
		const source = readSafely(file);
		if (source === null) continue;
		if (!/resolveProtectedPostRequest|resolveEntryAccess/.test(source)) continue;
		for (const collection of literalCollections(source)) gated.add(collection);
	}
	gated.add(options.collection);
	if (existsSync(options.configPath)) {
		let listed;
		try {
			const parsed = JSON.parse(readFileSync(options.configPath, "utf8"));
			listed = new Set((parsed.collections ?? []).map((entry) => entry.collection));
		} catch (error) {
			fail(`${path.relative(options.root, options.configPath)} could not be read as JSON: ${error instanceof Error ? error.message : String(error)}`);
			listed = null;
		}
		if (listed) {
			for (const collection of [...gated].sort()) {
				if (listed.has(collection)) pass(`"${collection}" is listed in ${path.basename(options.configPath)}.`);
				else fail(`"${collection}" can be gated but is not listed in ${path.basename(options.configPath)}. A members-only body can otherwise be read, in pieces, through public search (docs/SECURITY_BOUNDARIES.md > "Search and gated collections").`);
			}
		}
	} else {
		fail(`${path.relative(options.root, options.configPath)} does not exist. List every gated collection in it and run em-cash-protected-search. See README.md > "Keep gated bodies out of search".`);
	}

	return { ok, lines };
}

export async function runDoctor(argv) {
	const options = parseDoctorArgs(argv);
	if (options.help) {
		console.log(DOCTOR_USAGE);
		return;
	}
	const { ok, lines } = checkSite(options);
	for (const line of lines) {
		const marker = line.status === "fail" ? "FAIL" : line.status === "warn" ? "WARN" : "PASS";
		console.log(`[${marker}] ${line.message}`);
	}
	console.log("");
	console.log(ok ? "Every required check passed." : "Some checks failed. Fix the FAIL lines above before relying on this site's protection.");
	if (!ok) process.exitCode = 1;
}
