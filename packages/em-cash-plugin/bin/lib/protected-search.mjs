import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";

/**
 * Keeps the body of every gateable collection out of EmDash's search index.
 *
 * EmDash builds one full-text index per collection from the fields marked
 * searchable, and its public search API returns snippets from that index.
 * EmDash Memberships cannot filter those results, so a collection whose entries can be
 * gated must index only fields that are safe to show everyone.
 *
 * For each collection in the site's table, the migration leaves exactly
 * `searchable` marked searchable (every other field is unmarked), and
 * rebuilds the collection's FTS table and its sync triggers from those
 * fields. It then checks that no field in `neverSearchable` appears in the
 * field flags, the FTS table or the triggers. Before rewriting, check which
 * field EmDash selects as the title from the content row, outside FTS.
 * It is idempotent: a database
 * that already passes the check is left alone. A database or collection that
 * does not exist yet is skipped, because EmDash builds it from the seed, and
 * the seed must already mark only these fields searchable.
 *
 * A collection with an empty `searchable` list must have no index at all:
 * every field is unmarked, and any FTS table or trigger is dropped and not
 * rebuilt. EmDash cannot index a collection with no searchable field (it
 * refuses to turn search on), and its search only looks at collections that
 * have an FTS table, so such a collection never appears in public search.
 *
 * The table comes from the site, not from EmDash Memberships: a site that gates a
 * collection must list it (decision 30 in the repo's docs/DECISIONS.md).
 */

export const TARGETS = ["local", "staging", "production"];
export const DEFAULT_CONFIG_FILE = "em-cash-search.json";
export const DEFAULT_WRANGLER_CONFIG = "wrangler.jsonc";
export const DEFAULT_D1_BINDING = "DB";

/**
 * EmDash releases whose search tables and triggers this script has been
 * tested against. The script reads and rewrites EmDash internals
 * (`_emdash_fields`, `_emdash_collections.search_config`,
 * `_emdash_fts_<collection>` and its triggers), which are not a public
 * contract, so it rewrites only when both of these hold:
 *
 * - the database being rewritten was last migrated by a tested release: its
 *   newest `_emdash_migrations` entry is within TESTED_EMDASH_MIGRATIONS;
 * - the site's installed `emdash`, when there is one, is a tested minor.
 *
 * Otherwise it still checks the index and passes a current one, but refuses
 * to rewrite a stale one. Add a release here only after the search checks
 * pass on it, with the number of the newest migration it ships.
 */
export const TESTED_EMDASH_MINORS = ["1.4", "1.5", "1.6", "1.7", "1.8"];
/** Newest migration numbers: 1.4.0 ships 091, 1.5.0 ships 097, 1.6.0 ships 098, 1.7.0 ships 099, 1.7.1 ships 100, 1.8.0 ships 102. */
export const TESTED_EMDASH_MIGRATIONS = { oldest: 91, newest: 102 };
/** Set to "1" to rewrite outside the tested releases. */
export const ALLOW_UNTESTED_ENV = "EM_CASH_SEARCH_ALLOW_UNTESTED_EMDASH";

export const MIGRATION_QUERY = `SELECT name FROM _emdash_migrations`;

const IDENTIFIER = /^[a-z][a-z0-9_]*$/;
const BINDING = /^[A-Za-z_][A-Za-z0-9_]*$/;
const CONFIG_KEYS = new Set(["$schema", "collections", "wranglerConfig", "d1Binding"]);
const COLLECTION_KEYS = new Set(["collection", "searchable", "neverSearchable"]);

function fieldList(value, where) {
	if (!Array.isArray(value)) throw new Error(`${where} must be an array of field slugs.`);
	for (const name of value) {
		if (typeof name !== "string" || !IDENTIFIER.test(name)) {
			throw new Error(`Unsafe identifier in search migration: ${JSON.stringify(name)} (${where}).`);
		}
	}
	if (new Set(value).size !== value.length) throw new Error(`${where} lists a field twice.`);
	return [...value];
}

/**
 * Checks the site's table of gated collections. Every name ends up in SQL,
 * so each must be a plain lowercase identifier; anything else is refused.
 */
export function parseSearchConfig(raw, source = "the search config") {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		throw new Error(`${source} must be a JSON object with a "collections" array.`);
	}
	for (const key of Object.keys(raw)) {
		if (!CONFIG_KEYS.has(key)) throw new Error(`${source} has an unknown key "${key}".`);
	}
	if (!Array.isArray(raw.collections) || raw.collections.length === 0) {
		throw new Error(`${source} must list at least one collection in "collections".`);
	}
	const seen = new Set();
	const collections = raw.collections.map((spec, index) => {
		const where = `${source}, collections[${index}]`;
		if (!spec || typeof spec !== "object" || Array.isArray(spec)) {
			throw new Error(`${where} must be an object.`);
		}
		for (const key of Object.keys(spec)) {
			if (!COLLECTION_KEYS.has(key)) throw new Error(`${where} has an unknown key "${key}".`);
		}
		if (typeof spec.collection !== "string" || !IDENTIFIER.test(spec.collection)) {
			throw new Error(
				`Unsafe identifier in search migration: ${JSON.stringify(spec.collection)} (${where}.collection).`,
			);
		}
		if (seen.has(spec.collection)) throw new Error(`${source} lists "${spec.collection}" twice.`);
		seen.add(spec.collection);
		const searchable = fieldList(spec.searchable ?? [], `${where}.searchable`);
		const neverSearchable = fieldList(spec.neverSearchable, `${where}.neverSearchable`);
		if (neverSearchable.length === 0) {
			throw new Error(`${where}.neverSearchable must name at least the body field.`);
		}
		const overlap = searchable.filter((field) => neverSearchable.includes(field));
		if (overlap.length > 0) {
			throw new Error(`${where} marks ${overlap.join(", ")} both searchable and never searchable.`);
		}
		return { collection: spec.collection, searchable, neverSearchable };
	});
	const wranglerConfig = raw.wranglerConfig ?? DEFAULT_WRANGLER_CONFIG;
	if (typeof wranglerConfig !== "string" || wranglerConfig.trim() === "") {
		throw new Error(`${source}: "wranglerConfig" must be a path.`);
	}
	const d1Binding = raw.d1Binding ?? DEFAULT_D1_BINDING;
	if (typeof d1Binding !== "string" || !BINDING.test(d1Binding)) {
		throw new Error(`${source}: "d1Binding" must be a D1 binding name such as "DB".`);
	}
	return { collections, wranglerConfig, d1Binding };
}

export async function loadSearchConfig(configPath) {
	let text;
	try {
		text = await readFile(configPath, "utf8");
	} catch (error) {
		if (error?.code === "ENOENT") {
			throw new Error(
				`No search config at ${configPath}. Create it with the site's gated collections, or pass --config <path>.`,
			);
		}
		throw error;
	}
	let raw;
	try {
		raw = JSON.parse(text);
	} catch (error) {
		throw new Error(`${configPath} is not valid JSON: ${error.message}`);
	}
	return parseSearchConfig(raw, configPath);
}

const ftsTable = (collection) => `_emdash_fts_${collection}`;
const triggerNames = (collection) => ({
	insert: `${ftsTable(collection)}_insert`,
	update: `${ftsTable(collection)}_update`,
	delete: `${ftsTable(collection)}_delete`,
});

const quote = (name) => `"${name}"`;

export function schemaQuery(collections) {
	return `
	SELECT name, type, sql
	FROM sqlite_master
	WHERE name IN (${[
		"_emdash_fields",
		...collections.flatMap(({ collection }) => [
			ftsTable(collection),
			...Object.values(triggerNames(collection)),
		]),
	]
		.map((name) => `'${name}'`)
		.join(", ")})
`;
}

export function fieldQuery(collections) {
	return `
	SELECT c.slug AS collection, c.title_field, f.slug, f.searchable
	FROM _emdash_fields AS f
	JOIN _emdash_collections AS c ON c.id = f.collection_id
	WHERE c.slug IN (${collections.map(({ collection }) => `'${collection}'`).join(", ")})
`;
}

/**
 * The text EmDash indexes for a field: plain strings as they are, and the
 * text inside Portable Text or other JSON. The same expression EmDash uses.
 */
function indexedText(ref) {
	return `CASE WHEN ${ref} IS NULL THEN NULL WHEN json_valid(${ref}) AND json_type(${ref}) IN ('array', 'object') THEN (SELECT group_concat(j.value, ' ') FROM json_tree(${ref}) AS j WHERE j.key IN ('text', 'alt', 'caption', 'code') AND j.type = 'text') ELSE ${ref} END`;
}

// A public match can display a different, unindexed source column. The
// migration never changes the site's title or makes that column searchable.
function checkSearchTitle(spec, fields, configured, log) {
	if (!spec.searchable.length) return;
	const name = configured || (fields.has("title") ? "title" : null);
	if (!name) return;
	if (typeof name !== "string" || !IDENTIFIER.test(name) || !fields.has(name)) {
		throw new Error(`Check the title field for ${spec.collection} in EmDash before running protected search.`);
	}
	const field = `${spec.collection}.${name}`;
	if (spec.neverSearchable.includes(name)) {
		throw new Error(
			`${field} is marked neverSearchable. EmDash can display it as the title in public search results and suggestions. ` +
			`Choose a public title field in EmDash or set "searchable" to [] for ${spec.collection}, then rerun the check.`,
		);
	}
	const review = spec.searchable.includes(name) ? "" : " This field is outside the index. Check that it is public.";
	log?.(`${field} can appear as the title in public search results and suggestions.${review}`);
}

/** Whether a collection's index is current, missing, or needs migrating. */
export function collectionState(spec, schemaRows, fieldRows, log) {
	const rows = fieldRows.filter((row) => row.collection === spec.collection);
	if (rows.length === 0) return "absent";
	const fields = new Map(rows.map((row) => [String(row.slug), Number(row.searchable)]));
	checkSearchTitle(spec, fields, rows[0].title_field, log);
	for (const field of spec.searchable) {
		if (!fields.has(field)) {
			throw new Error(
				`The ${spec.collection} collection must contain "${field}" before the protected-search migration can run.`,
			);
		}
	}

	for (const [field, flag] of fields) {
		if (flag !== (spec.searchable.includes(field) ? 1 : 0)) return "stale";
	}

	const names = triggerNames(spec.collection);
	const table = schemaRows.find((row) => row.name === ftsTable(spec.collection));
	const triggers = schemaRows.filter((row) => Object.values(names).includes(String(row.name)));
	if (spec.searchable.length === 0) {
		// Nothing may be indexed, so any index or trigger at all is stale.
		return table || triggers.length > 0 ? "stale" : "current";
	}
	if (!table) {
		// No index at all leaks nothing. Stray triggers would fail on insert.
		return triggers.length === 0 ? "current" : "stale";
	}
	// `searchable` is the complete allowlist: the index must hold exactly
	// those fields. A column that is not on it is stale even when the site's
	// `neverSearchable` list does not name it (a field added later, or one
	// since removed from the collection).
	const indexed = ftsColumns(typeof table.sql === "string" ? table.sql : "");
	if (!indexed || !sameSet(indexed, spec.searchable)) return "stale";
	if (triggers.length !== 3) return "stale";
	for (const trigger of triggers) {
		const sql = typeof trigger.sql === "string" ? trigger.sql : "";
		if (!sql) return "stale";
		// A trigger that reads the source table itself could copy a column
		// without naming it through NEW or OLD. Ours never do.
		if (countMentions(withoutStrings(sql), `ec_${spec.collection}`) !== 1) return "stale";
		const copied = triggerColumns(sql);
		if (!sameSet(copied, trigger.name === names.delete ? [] : spec.searchable)) return "stale";
	}
	return "current";
}

/** Columns every row has, which the triggers may read and the index keys on. */
const SYSTEM_COLUMNS = new Set(["rowid", "id", "locale", "deleted_at"]);

const sameSet = (found, expected) =>
	found.size === expected.length && expected.every((name) => found.has(name));

/** SQL with its string literals emptied, so a literal 'code' is not read as a column. */
function withoutStrings(sql) {
	return sql.replace(/'(?:[^']|'')*'/g, "''");
}

function countMentions(sql, word) {
	return (sql.toLowerCase().match(new RegExp(`\\b${word}\\b`, "g")) ?? []).length;
}

function unquoteIdentifier(token) {
	const first = token[0];
	if (first === '"' || first === "`" || first === "'") return token.slice(1, token.indexOf(first, 1));
	if (first === "[") return token.slice(1, token.indexOf("]"));
	return token;
}

/**
 * The content columns of an FTS5 table, from its CREATE statement: every
 * argument that is not an option (`tokenize=...`), without the `id` and
 * `locale` keys. Null when the statement cannot be read, which the caller
 * treats as stale.
 */
export function ftsColumns(sql) {
	const open = sql.indexOf("(");
	const close = sql.lastIndexOf(")");
	if (!/\bfts5\b/i.test(sql.slice(0, open === -1 ? 0 : open)) || close <= open) return null;
	const args = [];
	let current = "";
	let quoted = null;
	for (const char of sql.slice(open + 1, close)) {
		if (quoted) {
			if (char === quoted) quoted = null;
		} else if (char === '"' || char === "'" || char === "`") {
			quoted = char;
		} else if (char === ",") {
			args.push(current);
			current = "";
			continue;
		}
		current += char;
	}
	args.push(current);
	const columns = new Set();
	for (const arg of args) {
		const text = arg.trim();
		if (!text) return null;
		if (withoutStrings(text).replace(/"[^"]*"|`[^`]*`/g, "x").includes("=")) continue;
		const token = text.match(/^("[^"]*"|`[^`]*`|'[^']*'|\[[^\]]*\]|[^\s]+)/)?.[1];
		if (!token) return null;
		const name = unquoteIdentifier(token).toLowerCase();
		if (name !== "id" && name !== "locale") columns.add(name);
	}
	return columns;
}

/** The row columns a trigger reads through NEW or OLD, without the system ones. */
export function triggerColumns(sql) {
	const columns = new Set();
	const reference = /\b(?:new|old)\s*\.\s*("[^"]*"|`[^`]*`|\[[^\]]*\]|[A-Za-z_][A-Za-z0-9_]*)/gi;
	for (const match of withoutStrings(sql).matchAll(reference)) {
		const name = unquoteIdentifier(match[1]).toLowerCase();
		if (!SYSTEM_COLUMNS.has(name)) columns.add(name);
	}
	return columns;
}

/** SQL that brings one collection's flags, FTS table and triggers in line. */
export function migrationSql(spec, schemaRows) {
	const { collection, searchable, neverSearchable } = spec;
	const names = triggerNames(collection);
	const fts = quote(ftsTable(collection));
	const source = quote(`ec_${collection}`);
	const hasIndex = schemaRows.some((row) => row.name === ftsTable(collection));
	const columns = ["id", "locale", ...searchable].map(quote).join(", ");
	const values = (prefix) =>
		[
			`${prefix}"id"`,
			`${prefix}"locale"`,
			...searchable.map((field) => indexedText(`${prefix}${quote(field)}`)),
		].join(", ");

	const statements = [
		`DROP TRIGGER IF EXISTS ${quote(names.insert)};`,
		`DROP TRIGGER IF EXISTS ${quote(names.update)};`,
		`DROP TRIGGER IF EXISTS ${quote(names.delete)};`,
		`DROP TABLE IF EXISTS ${fts};`,
		searchable.length > 0
			? `UPDATE "_emdash_fields"
SET "searchable" = CASE WHEN "slug" IN (${searchable.map((field) => `'${field}'`).join(", ")}) THEN 1 ELSE 0 END
WHERE "collection_id" = (SELECT "id" FROM "_emdash_collections" WHERE "slug" = '${collection}');`
			: `UPDATE "_emdash_fields"
SET "searchable" = 0
WHERE "collection_id" = (SELECT "id" FROM "_emdash_collections" WHERE "slug" = '${collection}');`,
		`UPDATE "_emdash_collections"
SET "search_config" = json_remove("search_config", ${neverSearchable.map((field) => `'$.weights.${field}'`).join(", ")})
WHERE "slug" = '${collection}' AND "search_config" IS NOT NULL AND json_valid("search_config");`,
	];
	if (searchable.length === 0) {
		// No field may be indexed, so search is switched off for the
		// collection, as EmDash's own "disable search" does, and no index is
		// rebuilt. EmDash will not switch it back on while no field is
		// searchable.
		statements.push(`UPDATE "_emdash_collections"
SET "search_config" = json_set("search_config", '$.enabled', json('false'))
WHERE "slug" = '${collection}' AND "search_config" IS NOT NULL AND json_valid("search_config");`);
	}
	// A collection that had no index keeps none. EmDash builds it from the
	// field flags above if search is turned on later.
	if (hasIndex && searchable.length > 0) {
		statements.push(
			`CREATE VIRTUAL TABLE ${fts} USING fts5(
	"id" UNINDEXED,
	"locale" UNINDEXED,
	${searchable.map(quote).join(",\n\t")},
	tokenize='porter unicode61'
);`,
			`CREATE TRIGGER ${quote(names.insert)}
AFTER INSERT ON ${source}
WHEN NEW."deleted_at" IS NULL
BEGIN
	INSERT OR REPLACE INTO ${fts}("rowid", ${columns})
	VALUES (NEW."rowid", ${values("NEW.")});
END;`,
			`CREATE TRIGGER ${quote(names.update)}
AFTER UPDATE ON ${source}
WHEN OLD."deleted_at" IS NOT NEW."deleted_at"
	OR OLD."locale" IS NOT NEW."locale"
	${searchable.map((field) => `OR OLD.${quote(field)} IS NOT NEW.${quote(field)}`).join("\n\t")}
BEGIN
	DELETE FROM ${fts} WHERE "rowid" = OLD."rowid";
	INSERT INTO ${fts}("rowid", ${columns})
	SELECT NEW."rowid", ${values("NEW.")}
	WHERE NEW."deleted_at" IS NULL;
END;`,
			`CREATE TRIGGER ${quote(names.delete)}
AFTER DELETE ON ${source}
BEGIN
	DELETE FROM ${fts} WHERE "rowid" = OLD."rowid";
END;`,
			`INSERT OR REPLACE INTO ${fts}("rowid", ${columns})
SELECT "rowid", ${values("")}
FROM ${source}
WHERE "deleted_at" IS NULL;`,
		);
	}
	return statements.join("\n\n");
}

/** Plans the migration: which collections to skip, leave, or rewrite. */
export function plan(collections, schemaRows, fieldRows, log) {
	const absent = [];
	const current = [];
	const stale = [];
	for (const spec of collections) {
		const state = collectionState(spec, schemaRows, fieldRows, log);
		({ absent, current, stale })[state].push(spec);
	}
	return { absent, current, stale };
}

function report(log, where, { absent, current, stale }) {
	for (const spec of absent) {
		log(`Skipped protected-search migration for ${spec.collection} in ${where}; the collection does not exist yet.`);
	}
	for (const spec of current) {
		log(`Protected-search index for ${spec.collection} is already current in ${where}.`);
	}
	for (const spec of stale) {
		log(`Migrated protected-search index for ${spec.collection} in ${where}.`);
	}
}

/**
 * The version of `emdash` installed in the site, or null when there is none.
 * Read by path from the nearest node_modules, because emdash does not export
 * its package.json. The walk starts from the root's real path, the way Node
 * resolves the site's own imports.
 */
export function installedEmdashVersion(root) {
	let dir;
	try {
		dir = realpathSync(path.resolve(root));
	} catch {
		dir = path.resolve(root);
	}
	for (;;) {
		const manifest = path.join(dir, "node_modules", "emdash", "package.json");
		if (existsSync(manifest)) {
			try {
				const { version } = JSON.parse(readFileSync(manifest, "utf8"));
				return typeof version === "string" ? version : null;
			} catch {
				return null;
			}
		}
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}

/** Whether a version is a release (not a prerelease) of a minor in TESTED_EMDASH_MINORS. */
export function isTestedEmdashVersion(version) {
	const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(typeof version === "string" ? version : "");
	return Boolean(match) && TESTED_EMDASH_MINORS.includes(`${Number(match[1])}.${Number(match[2])}`);
}

/** The highest migration number among `_emdash_migrations` rows, or null when none can be read. */
export function newestMigration(rows) {
	let newest = null;
	for (const row of rows ?? []) {
		const match = /^(\d{3,})_/.exec(typeof row?.name === "string" ? row.name : "");
		if (match) newest = Math.max(newest ?? 0, Number(match[1]));
	}
	return newest;
}

/** Why a rewrite is not allowed, or null when it is. */
export function untestedReason({ emdashVersion, migration }) {
	const reasons = [];
	if (migration === null) {
		reasons.push("the database has no EmDash migration record this script can read");
	} else if (migration < TESTED_EMDASH_MIGRATIONS.oldest || migration > TESTED_EMDASH_MIGRATIONS.newest) {
		const label = String(migration).padStart(3, "0");
		reasons.push(
			migration > TESTED_EMDASH_MIGRATIONS.newest
				? `the database has EmDash migration ${label}, newer than any tested release`
				: `the database has EmDash migration ${label}, older than any tested release`,
		);
	}
	if (emdashVersion !== null && !isTestedEmdashVersion(emdashVersion)) {
		reasons.push(`the site's installed emdash is ${emdashVersion}`);
	}
	return reasons.length > 0 ? reasons.join("; ") : null;
}

/**
 * Throws before a rewrite unless the target database and the site's install
 * are within the tested releases, or the override is set. A check that finds
 * nothing to change never calls this.
 */
function assertRewriteAllowed({ evidence, env, where, stale, log }) {
	const reason = untestedReason(evidence);
	if (!reason) return;
	const names = stale.map((spec) => spec.collection).join(", ");
	if (env[ALLOW_UNTESTED_ENV] === "1") {
		log(`Warning: rewriting the protected-search index for ${names} in ${where} outside the tested EmDash releases (${reason}; ${ALLOW_UNTESTED_ENV}=1).`);
		return;
	}
	throw new Error(
		[
			`The protected-search index for ${names} in ${where} needs rewriting, but ${reason}.`,
			`This script has been tested with EmDash ${TESTED_EMDASH_MINORS.join(", ")} and does not rewrite EmDash's search tables outside them. Nothing was changed.`,
			`Upgrade @simplethingsltd/emdash-memberships, or set ${ALLOW_UNTESTED_ENV}=1 to rewrite anyway and check search afterwards.`,
		].join("\n"),
	);
}

/** Migration rows, or an empty list when the table cannot be read. */
function readMigrations(query) {
	try {
		return query(MIGRATION_QUERY);
	} catch {
		return [];
	}
}

export function resolveLocalDatabasePath(root, env) {
	const configured = env.EM_CASH_DATABASE_URL ?? "file:./data.db";
	if (!configured.startsWith("file:")) {
		throw new Error("EM_CASH_DATABASE_URL must use a file: URL for a local migration.");
	}
	const filePath = decodeURIComponent(configured.slice("file:".length));
	return path.isAbsolute(filePath) ? filePath : path.resolve(root, filePath);
}

/**
 * better-sqlite3 from the site first (EmDash's local SQLite needs it there),
 * then from wherever this package can see it.
 */
function loadSqlite(root) {
	for (const base of [path.join(root, "package.json"), import.meta.url]) {
		try {
			return createRequire(base)("better-sqlite3");
		} catch (error) {
			if (error?.code !== "MODULE_NOT_FOUND") throw error;
		}
	}
	throw new Error(
		"A local migration needs better-sqlite3, which EmDash's local SQLite database uses. Install it in the site.",
	);
}

async function migrateLocal({ root, env, collections, log }) {
	const Database = loadSqlite(root);
	const databasePath = resolveLocalDatabasePath(root, env);
	const db = new Database(databasePath);
	try {
		const schemaRows = db.prepare(schemaQuery(collections)).all();
		if (!schemaRows.some((row) => row.name === "_emdash_fields")) {
			log(`Skipped protected-search migration; ${databasePath} is not initialized.`);
			return;
		}
		const planned = plan(collections, schemaRows, db.prepare(fieldQuery(collections)).all(), log);
		if (planned.stale.length > 0) {
			const evidence = {
				emdashVersion: installedEmdashVersion(root),
				migration: newestMigration(readMigrations((query) => db.prepare(query).all())),
			};
			assertRewriteAllowed({ evidence, env, where: databasePath, stale: planned.stale, log });
			const sql = planned.stale.map((spec) => migrationSql(spec, schemaRows)).join("\n\n");
			db.transaction(() => db.exec(sql))();
			const after = plan(
				collections,
				db.prepare(schemaQuery(collections)).all(),
				db.prepare(fieldQuery(collections)).all(),
			);
			if (after.stale.length > 0) {
				throw new Error(
					`Protected-search migration verification failed for ${after.stale.map((spec) => spec.collection).join(", ")}.`,
				);
			}
		}
		report(log, databasePath, planned);
	} finally {
		db.close();
	}
}

function wranglerBinary(root) {
	const binary = path.join(root, "node_modules", ".bin", process.platform === "win32" ? "wrangler.cmd" : "wrangler");
	if (!existsSync(binary)) {
		throw new Error(
			`A remote migration runs the site's Wrangler, and there is none at ${binary}. Install wrangler in the site.`,
		);
	}
	return binary;
}

function parseWranglerRows(output) {
	const parsed = JSON.parse(output);
	const batches = Array.isArray(parsed) ? parsed : [parsed];
	return batches.flatMap((batch) => (Array.isArray(batch?.results) ? batch.results : []));
}

async function migrateRemote({ target, root, env, config, log }) {
	const { collections } = config;
	const binary = wranglerBinary(root);
	const args = [
		"d1",
		"execute",
		config.d1Binding,
		"--remote",
		"--config",
		config.wranglerConfig,
		...(target === "staging" ? ["--env", "staging"] : []),
		"--yes",
		"--json",
	];
	const runWrangler = (extra) => {
		const result = spawnSync(binary, [...args, ...extra], {
			cwd: root,
			env,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (result.status !== 0) {
			throw new Error(
				[result.stderr?.trim(), result.stdout?.trim()].filter(Boolean).join("\n") ||
					`Wrangler exited with status ${result.status}.`,
			);
		}
		return result.stdout;
	};
	const remoteQuery = (query) => parseWranglerRows(runWrangler(["--command", query]));

	const schemaRows = remoteQuery(schemaQuery(collections));
	if (!schemaRows.some((row) => row.name === "_emdash_fields")) {
		log(
			`Skipped protected-search migration for ${target}; the fresh D1 database will receive the restricted index from the seed.`,
		);
		return;
	}
	const planned = plan(collections, schemaRows, remoteQuery(fieldQuery(collections)), log);
	if (planned.stale.length > 0) {
		// The remote database's own migrations, not only this checkout's
		// install: a checkout can differ from what last migrated the database.
		const evidence = {
			emdashVersion: installedEmdashVersion(root),
			migration: newestMigration(readMigrations(remoteQuery)),
		};
		assertRewriteAllowed({ evidence, env, where: target, stale: planned.stale, log });
		const sql = planned.stale.map((spec) => migrationSql(spec, schemaRows)).join("\n\n");
		const directory = await mkdtemp(path.join(os.tmpdir(), "em-cash-search-migration-"));
		try {
			const sqlPath = path.join(directory, "restrict-search.sql");
			await writeFile(sqlPath, `${sql}\n`, "utf8");
			runWrangler(["--file", sqlPath]);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
		const after = plan(
			collections,
			remoteQuery(schemaQuery(collections)),
			remoteQuery(fieldQuery(collections)),
		);
		if (after.stale.length > 0) {
			throw new Error(
				`Protected-search migration verification failed in ${target} for ${after.stale.map((spec) => spec.collection).join(", ")}.`,
			);
		}
	}
	report(log, target, planned);
}

/**
 * Runs the migration for one target. `local` edits the SQLite file named by
 * EM_CASH_DATABASE_URL (default `file:./data.db`, relative to `root`).
 * `staging` and `production` run the site's Wrangler against the remote D1
 * database bound as `d1Binding` in `wranglerConfig`, staging with
 * `--env staging`.
 */
export async function runProtectedSearchMigration({
	target,
	root = process.cwd(),
	config,
	env = process.env,
	log = console.log,
}) {
	if (!TARGETS.includes(target)) {
		throw new Error(`Unknown target "${target}". Use one of: ${TARGETS.join(", ")}.`);
	}
	if (target === "local") {
		await migrateLocal({ root, env, collections: config.collections, log });
	} else {
		await migrateRemote({ target, root, env, config, log });
	}
}
