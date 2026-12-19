import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
	ALLOW_UNTESTED_ENV,
	ftsColumns,
	installedEmdashVersion,
	isTestedEmdashVersion,
	newestMigration,
	untestedReason,
	parseSearchConfig,
	triggerColumns,
} from "../bin/lib/protected-search.mjs";

const bin = fileURLToPath(new URL("../bin/em-cash-protected-search.mjs", import.meta.url));
const Database = createRequire(import.meta.url)("better-sqlite3");

/**
 * The environment without a database URL, so the default path is used, and
 * without an override inherited from the shell running the tests.
 */
function withoutDatabaseUrl(extra = {}) {
	const env = { ...process.env, ...extra };
	if (!("EM_CASH_DATABASE_URL" in extra)) delete env.EM_CASH_DATABASE_URL;
	if (!(ALLOW_UNTESTED_ENV in extra)) delete env[ALLOW_UNTESTED_ENV];
	return env;
}

const posts = { collection: "posts", searchable: ["title"], neverSearchable: ["content"] };

describe("the search config", () => {
	it("takes the site's table and fills in Wrangler defaults", () => {
		expect(parseSearchConfig({ collections: [posts] })).toEqual({
			collections: [posts],
			wranglerConfig: "wrangler.jsonc",
			d1Binding: "DB",
		});
	});

	it("allows a collection with no searchable field", () => {
		const videos = { collection: "videos", neverSearchable: ["title"] };
		expect(parseSearchConfig({ collections: [videos] }).collections[0].searchable).toEqual([]);
	});

	it.each([
		["no collections", {}],
		["an empty table", { collections: [] }],
		["a name that is not an identifier", { collections: [{ ...posts, collection: "posts'; DROP" }] }],
		["a field that is not an identifier", { collections: [{ ...posts, searchable: ["ti tle"] }] }],
		["an upper-case name", { collections: [{ ...posts, collection: "Posts" }] }],
		["no body named", { collections: [{ ...posts, neverSearchable: [] }] }],
		["a field on both lists", { collections: [{ ...posts, searchable: ["content"] }] }],
		["a collection listed twice", { collections: [posts, posts] }],
		["an unknown key", { collections: [posts], extra: true }],
		["an unknown collection key", { collections: [{ ...posts, searchble: [] }] }],
		["a bad binding", { collections: [posts], d1Binding: "DB --remote" }],
	])("refuses %s", (_name, raw) => {
		expect(() => parseSearchConfig(raw)).toThrow();
	});
});

describe("the tested EmDash versions", () => {
	it.each([
		["1.4.0", true],
		["1.5.3", true],
		["1.6.0", true],
		["1.6.1-beta.2", false],
		["1.6.0garbage", false],
		["1.7.0", true],
		["1.8.0", true],
		["1.8.0-rc.1", false],
		["1.9.0", false],
		["1.7.0-beta.1", false],
		["2.0.0", false],
		["1.3.9", false],
		["", false],
		[null, false],
	])("%s is tested: %s", (version, tested) => {
		expect(isTestedEmdashVersion(version)).toBe(tested);
	});
});

describe("the target database's migrations", () => {
	it("finds the newest numbered migration", () => {
		expect(newestMigration([{ name: "001_initial" }, { name: "098_user_last_login" }, { name: "097_room_storage" }])).toBe(98);
		expect(newestMigration([])).toBeNull();
		expect(newestMigration([{ name: "not_a_migration" }])).toBeNull();
	});

	it.each([
		[{ emdashVersion: "1.6.0", migration: 98 }, null],
		[{ emdashVersion: "1.7.0", migration: 99 }, null],
		[{ emdashVersion: "1.7.1", migration: 100 }, null],
		[{ emdashVersion: "1.8.0", migration: 102 }, null],
		[{ emdashVersion: null, migration: 91 }, null],
		[{ emdashVersion: null, migration: 103 }, /newer than any tested/],
		[{ emdashVersion: null, migration: 90 }, /older than any tested/],
		[{ emdashVersion: "1.6.0", migration: null }, /no EmDash migration record/],
		[{ emdashVersion: "1.9.0", migration: 98 }, /installed emdash is 1\.9\.0/],
	])("%o gives %s", (evidence, expected) => {
		const reason = untestedReason(evidence);
		if (expected === null) expect(reason).toBeNull();
		else expect(reason).toMatch(expected);
	});
});

describe("reading an index", () => {
	it("lists an FTS table's content columns, not its keys or options", () => {
		expect([
			...ftsColumns(`CREATE VIRTUAL TABLE "_emdash_fts_posts" USING fts5(\n\t"id" UNINDEXED,\n\t"locale" UNINDEXED,\n\t"title",\n\texcerpt,\n\ttokenize='porter unicode61'\n)`),
		]).toEqual(["title", "excerpt"]);
		expect(ftsColumns("CREATE TABLE x (a, b)")).toBeNull();
		expect(ftsColumns("CREATE VIRTUAL TABLE x USING fts5(")).toBeNull();
	});

	it("lists the columns a trigger copies, ignoring string literals and system columns", () => {
		expect([
			...triggerColumns(
				`CREATE TRIGGER t AFTER INSERT ON "ec_posts" WHEN NEW."deleted_at" IS NULL BEGIN INSERT INTO f(rowid, id, title) VALUES (NEW."rowid", NEW.id, CASE WHEN j.key IN ('text', 'code', 'new.secret') THEN NEW."title" END, old . [Body]); END`,
			),
		]).toEqual(["title", "body"]);
	});
});

describe("the bin, run locally", () => {
	let dir;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	function site(config, { emdash = "1.8.0", migration = "102_comments_content_order_index" } = {}) {
		dir = mkdtempSync(path.join(os.tmpdir(), "em-cash-bin-test-"));
		writeFileSync(path.join(dir, "em-cash-search.json"), JSON.stringify(config));
		if (emdash) installEmdash(emdash);
		const db = new Database(path.join(dir, "data.db"));
		db.exec(`
			CREATE TABLE _emdash_collections (id TEXT PRIMARY KEY, slug TEXT, search_config TEXT, title_field TEXT);
			CREATE TABLE _emdash_fields (id TEXT PRIMARY KEY, collection_id TEXT, slug TEXT, searchable INTEGER);
			CREATE TABLE ec_posts (id TEXT, locale TEXT, title TEXT, content TEXT, deleted_at TEXT);
			INSERT INTO _emdash_collections VALUES ('c1', 'posts', '{"enabled":true,"weights":{"content":1}}', NULL);
			INSERT INTO _emdash_fields VALUES ('f1', 'c1', 'title', 1), ('f2', 'c1', 'content', 1);
			INSERT INTO ec_posts VALUES ('p1', 'en', 'Hello', 'members only body', NULL);
			CREATE VIRTUAL TABLE _emdash_fts_posts USING fts5("id" UNINDEXED, "locale" UNINDEXED, "title", "content");
		`);
		if (migration) {
			db.exec(`CREATE TABLE _emdash_migrations (name TEXT PRIMARY KEY, timestamp TEXT NOT NULL);`);
			db.prepare(`INSERT INTO _emdash_migrations VALUES ('001_initial', 'x'), (?, 'x')`).run(migration);
		}
		db.close();
	}

	function installEmdash(version) {
		mkdirSync(path.join(dir, "node_modules", "emdash"), { recursive: true });
		writeFileSync(path.join(dir, "node_modules", "emdash", "package.json"), JSON.stringify({ name: "emdash", version }));
	}

	const run = (...args) =>
		spawnSync(process.execPath, [bin, ...args], {
			cwd: dir,
			encoding: "utf8",
			env: withoutDatabaseUrl(),
		});

	const indexSql = () => {
		const db = new Database(path.join(dir, "data.db"), { readonly: true });
		try {
			return db.prepare(`SELECT sql FROM sqlite_master WHERE name = '_emdash_fts_posts'`).get()?.sql;
		} finally {
			db.close();
		}
	};

	function change(sql) {
		const db = new Database(path.join(dir, "data.db"));
		try { db.exec(sql); } finally { db.close(); }
	}

	it("checks the displayed field even when the index is already current", () => {
		site({ collections: [posts] });
		expect(run("local").status).toBe(0);
		change("UPDATE _emdash_collections SET title_field = 'content'");
		const before = indexSql();
		const result = run("local");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/posts\.content.*neverSearchable.*results and suggestions/);
		expect(result.stderr).toContain("public title");
		expect(result.stderr).not.toContain("members only body");
		expect(indexSql()).toBe(before);
		change("UPDATE _emdash_collections SET title_field = 'title'");
		expect(run("local").stdout).toContain("posts is already current");
	});

	it("checks the default title only when the collection has one", () => {
		site({ collections: [{ ...posts, searchable: ["summary"], neverSearchable: ["title", "content"] }] });
		change(`
			ALTER TABLE ec_posts ADD COLUMN summary TEXT;
			INSERT INTO _emdash_fields VALUES ('f3', 'c1', 'summary', 0);
		`);
		expect(run("local").stderr).toMatch(/posts\.title.*neverSearchable/);
		change("DELETE FROM _emdash_fields WHERE slug = 'title'");
		const result = run("local");
		expect(result.status, result.stderr).toBe(0);
		expect(indexSql()).toContain("summary");
		expect(indexSql()).not.toContain("title");
	});

	it("keeps a separate public display field out of full-text matching", () => {
		site({ collections: [posts] });
		change(`
			ALTER TABLE ec_posts ADD COLUMN label TEXT;
			INSERT INTO _emdash_fields VALUES ('f3', 'c1', 'label', 0);
			UPDATE ec_posts SET label = 'A public introduction';
			UPDATE _emdash_collections SET title_field = 'label';
		`);
		for (let i = 0; i < 2; i++) {
			const result = run("local");
			expect(result.status, result.stderr).toBe(0);
			expect(result.stdout).toMatch(/posts\.label.*results and suggestions.*outside/);
			expect(result.stdout).not.toContain("A public introduction");
			expect(indexSql()).not.toContain("label");
		}
	});

	it("still removes the index when a private collection opts out of search", () => {
		site({ collections: [{ ...posts, searchable: [], neverSearchable: ["title", "content"] }] });
		change("UPDATE _emdash_collections SET title_field = 'content'");
		expect(run("local").status).toBe(0);
		expect(indexSql()).toBeUndefined();
		expect(run("local").stdout).toContain("posts is already current");
	});

	it("never prints a malformed display name from metadata", () => {
		site({ collections: [posts] });
		change("UPDATE _emdash_collections SET title_field = 'private text'");
		const before = indexSql();
		const result = run("local");
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("title field");
		expect(result.stderr).not.toContain("private text");
		expect(indexSql()).toBe(before);
	});

	it("checks every collection before any rewrite, including with the version override", () => {
		site({ collections: [posts, { ...posts, collection: "classes" }] }, { emdash: "1.9.0" });
		change(`
			INSERT INTO _emdash_collections VALUES ('c2', 'classes', NULL, 'content');
			INSERT INTO _emdash_fields VALUES ('f3', 'c2', 'title', 1), ('f4', 'c2', 'content', 0);
		`);
		const before = indexSql();
		const result = spawnSync(process.execPath, [bin, "local"], {
			cwd: dir, encoding: "utf8", env: withoutDatabaseUrl({ [ALLOW_UNTESTED_ENV]: "1" }),
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/classes\.content.*neverSearchable/);
		expect(indexSql()).toBe(before);
	});

	it("refuses to rewrite on an EmDash version it has not been tested with, and changes nothing", () => {
		site({ collections: [posts] }, { emdash: "1.9.0" });
		const before = indexSql();
		const result = run("local");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/installed emdash is 1\.9\.0/);
		expect(result.stderr).toMatch(/tested with EmDash 1\.4, 1\.5, 1\.6, 1\.7, 1\.8/);
		expect(indexSql()).toBe(before);
		expect(indexSql()).toMatch(/content/);
	});

	it("decides from the database when the site's EmDash is not installed", () => {
		site({ collections: [posts] }, { emdash: null });
		const result = run("local");
		expect(result.status, result.stderr).toBe(0);
		expect(indexSql()).not.toMatch(/content/);
	});

	it("refuses to rewrite a database migrated by a newer EmDash, even with a tested install", () => {
		site({ collections: [posts] }, { migration: "103_from_the_future" });
		const result = run("local");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/migration 103, newer than any tested release/);
		expect(indexSql()).toMatch(/content/);
	});

	it("refuses to rewrite a database with no migration record", () => {
		site({ collections: [posts] }, { migration: null });
		const result = run("local");
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/no EmDash migration record/);
		expect(indexSql()).toMatch(/content/);
	});

	it("reads the install from the site's real path, not a symlinked root", () => {
		site({ collections: [posts] }, { emdash: null });
		const real = path.join(dir, "real", "site");
		mkdirSync(real, { recursive: true });
		mkdirSync(path.join(dir, "real", "node_modules", "emdash"), { recursive: true });
		writeFileSync(path.join(dir, "real", "node_modules", "emdash", "package.json"), JSON.stringify({ name: "emdash", version: "1.6.0" }));
		mkdirSync(path.join(dir, "links", "node_modules", "emdash"), { recursive: true });
		writeFileSync(path.join(dir, "links", "node_modules", "emdash", "package.json"), JSON.stringify({ name: "emdash", version: "1.9.0" }));
		symlinkSync(real, path.join(dir, "links", "site"));
		expect(installedEmdashVersion(path.join(dir, "links", "site"))).toBe("1.6.0");
	});

	it("refuses a remote rewrite from the target's migrations and sends no write", () => {
		site({ collections: [posts] }, { migration: "103_from_the_future" });
		const writes = path.join(dir, "writes.log");
		const bin = path.join(dir, "node_modules", ".bin");
		mkdirSync(bin, { recursive: true });
		// A Wrangler stand-in: --command runs a read against data.db and
		// prints Wrangler's JSON; --file records that a write was sent.
		writeFileSync(
			path.join(bin, "wrangler"),
			`#!${process.execPath}
const args = process.argv.slice(2);
const fs = require("node:fs");
const Database = require(${JSON.stringify(createRequire(import.meta.url).resolve("better-sqlite3"))});
if (args.includes("--file")) { fs.appendFileSync(${JSON.stringify(writes)}, "write\\n"); process.stdout.write("[]"); process.exit(0); }
const sql = args[args.indexOf("--command") + 1];
const db = new Database(${JSON.stringify(path.join(dir, "data.db"))}, { readonly: true });
try { process.stdout.write(JSON.stringify([{ results: db.prepare(sql).all() }])); }
catch (error) { process.stderr.write(String(error)); process.exit(1); }
`,
		);
		chmodSync(path.join(bin, "wrangler"), 0o755);
		const refused = run("production");
		expect(refused.status).toBe(1);
		expect(refused.stderr).toMatch(/in production needs rewriting, but the database has EmDash migration 103/);
		expect(existsSync(writes)).toBe(false);

		const db = new Database(path.join(dir, "data.db"));
		db.exec(`DELETE FROM _emdash_migrations WHERE name = '103_from_the_future'; INSERT INTO _emdash_migrations VALUES ('102_comments_content_order_index', 'x');`);
		db.close();
		change("UPDATE _emdash_collections SET title_field = 'content'");
		const conflict = run("staging");
		expect(conflict.status).toBe(1);
		expect(conflict.stderr).toContain("posts.content");
		expect(existsSync(writes)).toBe(false);
		change("UPDATE _emdash_collections SET title_field = NULL");
		const allowed = run("production");
		expect(existsSync(writes), allowed.stderr).toBe(true);
	});

	it("rewrites on an untested version when the override is set, and says so", () => {
		site({ collections: [posts] }, { emdash: "1.9.0" });
		const result = spawnSync(process.execPath, [bin, "local"], {
			cwd: dir,
			encoding: "utf8",
			env: withoutDatabaseUrl({ [ALLOW_UNTESTED_ENV]: "1" }),
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/Warning: rewriting .* installed emdash is 1\.9\.0/);
		expect(result.stdout).toMatch(/Migrated protected-search index for posts/);
		expect(indexSql()).not.toMatch(/content/);
	});

	it("still passes a current index on an untested version", () => {
		site({ collections: [posts] });
		expect(run("local").status).toBe(0);
		installEmdash("1.9.0");
		const result = run("local");
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/posts is already current/);
	});

	it("finds the site's EmDash in a parent node_modules", () => {
		site({ collections: [posts] }, { emdash: "1.5.2" });
		const nested = path.join(dir, "apps", "site");
		mkdirSync(nested, { recursive: true });
		expect(installedEmdashVersion(nested)).toBe("1.5.2");
	});

	it("removes the body from the index, then leaves a current database alone", () => {
		site({ collections: [posts] });
		const env = withoutDatabaseUrl({ EM_CASH_DATABASE_URL: `file:${path.join(dir, "data.db")}` });
		const first = spawnSync(process.execPath, [bin, "local"], { cwd: dir, encoding: "utf8", env });
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toMatch(/Migrated protected-search index for posts/);

		const db = new Database(path.join(dir, "data.db"), { readonly: true });
		const flags = db.prepare(`SELECT slug, searchable FROM _emdash_fields ORDER BY slug`).all();
		const fts = db.prepare(`SELECT sql FROM sqlite_master WHERE name = '_emdash_fts_posts'`).get();
		const config = db.prepare(`SELECT search_config FROM _emdash_collections`).get();
		db.close();
		expect(flags).toEqual([
			{ slug: "content", searchable: 0 },
			{ slug: "title", searchable: 1 },
		]);
		expect(fts.sql).not.toMatch(/content/);
		expect(JSON.parse(config.search_config).weights).toEqual({});

		const second = spawnSync(process.execPath, [bin, "local", "--root", dir], { encoding: "utf8", env });
		expect(second.status, second.stderr).toBe(0);
		expect(second.stdout).toMatch(/posts is already current/);
	});

	it("rebuilds an index that holds a field the allowlist does not name", () => {
		// The field flags already match, and the config never mentions
		// private_notes, but an older index and its triggers still copy it.
		site({ collections: [posts] });
		const dbPath = path.join(dir, "data.db");
		const setup = new Database(dbPath);
		setup.exec(`
			DROP TABLE _emdash_fts_posts;
			ALTER TABLE ec_posts ADD COLUMN private_notes TEXT;
			UPDATE ec_posts SET private_notes = 'kestrel secret';
			UPDATE _emdash_fields SET searchable = 0 WHERE slug = 'content';
			CREATE VIRTUAL TABLE _emdash_fts_posts USING fts5("id" UNINDEXED, "locale" UNINDEXED, "title", "private_notes", tokenize='porter unicode61');
			INSERT INTO _emdash_fts_posts(rowid, id, locale, title, private_notes) SELECT rowid, id, locale, title, private_notes FROM ec_posts;
			CREATE TRIGGER _emdash_fts_posts_insert AFTER INSERT ON ec_posts BEGIN
				INSERT INTO _emdash_fts_posts(rowid, id, locale, title, private_notes) VALUES (NEW.rowid, NEW.id, NEW.locale, NEW.title, NEW.private_notes);
			END;
			CREATE TRIGGER _emdash_fts_posts_update AFTER UPDATE ON ec_posts BEGIN
				DELETE FROM _emdash_fts_posts WHERE rowid = OLD.rowid;
				INSERT INTO _emdash_fts_posts(rowid, id, locale, title, private_notes) VALUES (NEW.rowid, NEW.id, NEW.locale, NEW.title, NEW.private_notes);
			END;
			CREATE TRIGGER _emdash_fts_posts_delete AFTER DELETE ON ec_posts BEGIN
				DELETE FROM _emdash_fts_posts WHERE rowid = OLD.rowid;
			END;
		`);
		setup.close();

		const result = run("local");
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/Migrated protected-search index for posts/);

		const db = new Database(dbPath);
		const found = db.prepare(`SELECT count(*) AS n FROM _emdash_fts_posts WHERE _emdash_fts_posts MATCH 'kestrel'`).get();
		const fts = db.prepare(`SELECT sql FROM sqlite_master WHERE name = '_emdash_fts_posts'`).get();
		db.prepare(`INSERT INTO ec_posts VALUES ('p2', 'en', 'Second', 'body', NULL, 'heron secret')`).run();
		const afterInsert = db.prepare(`SELECT count(*) AS n FROM _emdash_fts_posts WHERE _emdash_fts_posts MATCH 'heron'`).get();
		const title = db.prepare(`SELECT count(*) AS n FROM _emdash_fts_posts WHERE _emdash_fts_posts MATCH 'second'`).get();
		db.close();
		expect(found.n).toBe(0);
		expect(fts.sql).not.toMatch(/private_notes/);
		expect(afterInsert.n).toBe(0);
		expect(title.n).toBe(1);
		expect(run("local").stdout).toMatch(/posts is already current/);
	});

	it("accepts a protected field whose name is a word in the index's own SQL", () => {
		// The generated triggers contain the literals 'text', 'alt', 'caption'
		// and 'code'. A field called code must not make every run fail.
		site({ collections: [{ collection: "posts", searchable: ["title"], neverSearchable: ["code"] }] });
		const dbPath = path.join(dir, "data.db");
		const setup = new Database(dbPath);
		setup.exec(`
			DROP TABLE _emdash_fts_posts;
			ALTER TABLE ec_posts ADD COLUMN code TEXT;
			UPDATE _emdash_fields SET slug = 'code' WHERE slug = 'content';
			CREATE VIRTUAL TABLE _emdash_fts_posts USING fts5("id" UNINDEXED, "locale" UNINDEXED, "title", "code");
		`);
		setup.close();

		const first = run("local");
		expect(first.status, first.stderr).toBe(0);
		expect(first.stdout).toMatch(/Migrated protected-search index for posts/);
		const second = run("local");
		expect(second.status, second.stderr).toBe(0);
		expect(second.stdout).toMatch(/posts is already current/);
	});

	it("reads the database path relative to the site root by default", () => {
		site({ collections: [posts] });
		const result = spawnSync(process.execPath, [bin, "local", "--root", dir], {
			cwd: os.tmpdir(),
			encoding: "utf8",
			env: withoutDatabaseUrl(),
		});
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout).toContain(path.join(dir, "data.db"));
	});

	it("fails without a config, with an unknown target, and with a bad table", () => {
		site({ collections: [posts] });
		rmSync(path.join(dir, "em-cash-search.json"));
		expect(run("local").stderr).toMatch(/No search config/);
		expect(run("preview").status).toBe(1);
		writeFileSync(path.join(dir, "bad.json"), JSON.stringify({ collections: [{ collection: "x;" }] }));
		const bad = run("local", "--config", "bad.json");
		expect(bad.status).toBe(1);
		expect(bad.stderr).toMatch(/Unsafe identifier/);
	});

	it("prints its usage", () => {
		dir = mkdtempSync(path.join(os.tmpdir(), "em-cash-bin-test-"));
		const help = run("--help");
		expect(help.status).toBe(0);
		expect(help.stdout).toMatch(/Usage: em-cash-protected-search <local\|staging\|production>/);
	});
});
