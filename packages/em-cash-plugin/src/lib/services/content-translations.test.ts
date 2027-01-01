import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * `translationSiblingContentIds` is the only thing that turns an entry's
 * translation group into the content IDs of its siblings. Everything else
 * (rule fallback, entitlement matching) is pure and tested elsewhere; this
 * covers the one DB-touching layer with a minimal fake Kysely chain that
 * mirrors the shape `taxonomy-entries.ts` already uses.
 */
const rows = vi.hoisted(() => ({ value: [] as Array<{ slug: string | null }> }));
const captured = vi.hoisted(() => ({ table: "", wheres: [] as Array<[string, string, unknown]>, limit: 0 }));
// `translationSiblingContentIdsForSlugs` issues up to two queries in one
// call (its own-group lookup, then the sibling lookup); tests for it queue
// one result per expected query here instead of reusing `rows.value`.
const queuedRows = vi.hoisted(() => ({
	queue: [] as Array<Array<{ id: string; slug: string | null; translation_group: string | null }>>,
	calls: 0,
}));
const i18n = vi.hoisted(() => ({ enabled: false }));

vi.mock("emdash", () => ({ isI18nEnabled: () => i18n.enabled }));

vi.mock("emdash/runtime", () => ({
	getDb: async () => ({
		withTables: () => ({
			dynamic: {
				table: (name: string) => ({ as: (alias: string) => ({ __table: name, __alias: alias }) }),
			},
			selectFrom: (table: { __table: string }) => {
				captured.table = table.__table;
				captured.wheres = [];
				const builder = {
					select: () => builder,
					where: (...args: [string, string, unknown]) => {
						captured.wheres.push(args);
						return builder;
					},
					limit: (n: number) => {
						captured.limit = n;
						return builder;
					},
					execute: async () => {
						queuedRows.calls += 1;
						return queuedRows.queue.length ? queuedRows.queue.shift()! : rows.value;
					},
				};
				return builder;
			},
		}),
	}),
}));

const { translationSiblingContentIds, translationSiblingContentIdsForSlugs } = await import("./content-translations.js");

describe("translationSiblingContentIds", () => {
	it("does no query on a site with no i18n, where translationGroup is the entry's own id", async () => {
		rows.value = [{ slug: "should-not-be-read" }];
		expect(await translationSiblingContentIds("posts", "entry-en", "entry-en")).toEqual([]);
	});

	it("does no query when the entry has no translation group at all", async () => {
		expect(await translationSiblingContentIds("posts", "entry-en", null)).toEqual([]);
		expect(await translationSiblingContentIds("posts", "entry-en", undefined)).toEqual([]);
	});

	it("queries the collection's own table for published siblings, excluding this entry", async () => {
		rows.value = [{ slug: "bonjour" }];
		const ids = await translationSiblingContentIds("posts", "entry-en", "group-1");
		expect(ids).toEqual(["posts/bonjour"]);
		expect(captured.table).toBe("ec_posts");
		expect(captured.wheres).toEqual([
			["entry.translation_group", "=", "group-1"],
			["entry.id", "!=", "entry-en"],
			["entry.status", "=", "published"],
			["entry.deleted_at", "is", null],
		]);
		expect(captured.limit).toBe(50);
	});

	it("drops a sibling with no slug", async () => {
		rows.value = [{ slug: "bonjour" }, { slug: null }, { slug: "" }];
		expect(await translationSiblingContentIds("posts", "entry-en", "group-1")).toEqual(["posts/bonjour"]);
	});

	it("dedupes and sorts the resulting content ids", async () => {
		rows.value = [{ slug: "zeta" }, { slug: "alpha" }, { slug: "alpha" }];
		expect(await translationSiblingContentIds("posts", "entry-en", "group-1")).toEqual(["posts/alpha", "posts/zeta"]);
	});

	it("works for another collection's table", async () => {
		rows.value = [{ slug: "bonjour" }];
		await translationSiblingContentIds("pages", "entry-en", "group-1");
		expect(captured.table).toBe("ec_pages");
	});
});

describe("translationSiblingContentIdsForSlugs", () => {
	beforeEach(() => {
		i18n.enabled = false;
		queuedRows.queue = [];
		queuedRows.calls = 0;
	});

	it("runs no query at all on a site with no i18n configured", async () => {
		i18n.enabled = false;
		const result = await translationSiblingContentIdsForSlugs("posts", ["hello-world", "bonjour"]);
		expect(result.size).toBe(0);
		expect(queuedRows.calls).toBe(0);
	});

	it("runs no query for an empty slug list even with i18n enabled", async () => {
		i18n.enabled = true;
		const result = await translationSiblingContentIdsForSlugs("posts", []);
		expect(result.size).toBe(0);
		expect(queuedRows.calls).toBe(0);
	});

	it("maps each slug with a real translation group to its siblings, in one more query", async () => {
		i18n.enabled = true;
		queuedRows.queue = [
			// Own-group lookup: "bonjour" has a real group, "hello-world" (not
			// asked about here) is absent from this result on purpose.
			[{ id: "fr-1", slug: "bonjour", translation_group: "group-1" }],
			// Sibling lookup across that group, including "bonjour" itself.
			[
				{ id: "fr-1", slug: "bonjour", translation_group: "group-1" },
				{ id: "en-1", slug: "hello-world", translation_group: "group-1" },
			],
		];
		const result = await translationSiblingContentIdsForSlugs("posts", ["bonjour"]);
		expect(result.get("posts/bonjour")).toEqual(["posts/hello-world"]);
		expect(queuedRows.calls).toBe(2);
	});

	it("leaves out a slug whose translation group is just its own id", async () => {
		i18n.enabled = true;
		queuedRows.queue = [
			[{ id: "entry-en", slug: "hello-world", translation_group: "entry-en" }],
		];
		const result = await translationSiblingContentIdsForSlugs("posts", ["hello-world"]);
		expect(result.size).toBe(0);
		// No real translation group found, so the second (sibling) query never runs.
		expect(queuedRows.calls).toBe(1);
	});

	it("leaves out a slug with a real group but no published sibling", async () => {
		i18n.enabled = true;
		queuedRows.queue = [
			[{ id: "fr-1", slug: "bonjour", translation_group: "group-1" }],
			[{ id: "fr-1", slug: "bonjour", translation_group: "group-1" }],
		];
		const result = await translationSiblingContentIdsForSlugs("posts", ["bonjour"]);
		expect(result.size).toBe(0);
	});

	it("handles several slugs across different groups in the same call", async () => {
		i18n.enabled = true;
		queuedRows.queue = [
			[
				{ id: "fr-1", slug: "bonjour", translation_group: "group-1" },
				{ id: "de-1", slug: "hallo", translation_group: "group-2" },
			],
			[
				{ id: "fr-1", slug: "bonjour", translation_group: "group-1" },
				{ id: "en-1", slug: "hello-world", translation_group: "group-1" },
				{ id: "de-1", slug: "hallo", translation_group: "group-2" },
				{ id: "en-2", slug: "hi-there", translation_group: "group-2" },
			],
		];
		const result = await translationSiblingContentIdsForSlugs("posts", ["bonjour", "hallo"]);
		expect(result.get("posts/bonjour")).toEqual(["posts/hello-world"]);
		expect(result.get("posts/hallo")).toEqual(["posts/hi-there"]);
	});
});
