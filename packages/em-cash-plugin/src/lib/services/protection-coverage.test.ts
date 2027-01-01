import { describe, expect, it, vi } from "vitest";

/*
 * The plugin can only know whether a collection's body is still searchable
 * by asking the database directly (decision 17, docs/DECISIONS.md). It has
 * no access to the site's em-cash-search.json, so these tests drive the
 * runtime's `getDb()` through a fake Kysely-shaped query builder instead of
 * a real database, and check the module never claims more than that query
 * can show.
 */
type FakeField = { slug: string; type: string };
type FakeTable = { name: string; columns: Array<{ name: string }> };

const state = vi.hoisted(() => ({
	fields: [] as FakeField[],
	tables: [] as FakeTable[],
	throwOnGetDb: false,
	fieldQueryCalls: 0,
	tableQueryCalls: 0,
}));

function resetFakeDb() {
	state.fields = [];
	state.tables = [];
	state.throwOnGetDb = false;
	state.fieldQueryCalls = 0;
	state.tableQueryCalls = 0;
}

vi.mock("emdash/runtime", () => ({
	getDb: async () => {
		if (state.throwOnGetDb) throw new Error("no database in this runtime");
		const query = {
			innerJoin: () => query,
			select: () => query,
			where: () => query,
			execute: async () => {
				state.fieldQueryCalls += 1;
				return state.fields;
			},
		};
		return {
			selectFrom: () => query,
			introspection: {
				getTables: async () => {
					state.tableQueryCalls += 1;
					return state.tables;
				},
			},
		};
	},
}));

import { protectionCoverage, searchSafetyDetails, searchSafetyWarning } from "./protection-coverage.js";

describe("searchSafetyWarning", () => {
	it("reports nothing when the collection has no searchable field at all", async () => {
		resetFakeDb();
		expect(await searchSafetyWarning("posts")).toBeNull();
	});

	it("reports nothing when only safe, non-Portable-Text fields are searchable", async () => {
		resetFakeDb();
		state.fields = [{ slug: "title", type: "text" }, { slug: "excerpt", type: "text" }];
		expect(await searchSafetyWarning("posts")).toBeNull();
	});

	it("names the collection, the field and the exact command when a Portable Text field is still searchable", async () => {
		resetFakeDb();
		state.fields = [{ slug: "title", type: "text" }, { slug: "content", type: "portableText" }];
		const warning = await searchSafetyWarning("posts");
		expect(warning).toMatchObject({ collection: "posts", fields: ["content"], command: "npx em-cash-protected-search local" });
		expect(warning?.message).toContain("posts");
		expect(warning?.message).toContain("content");
		expect(warning?.message).toContain("npx em-cash-protected-search local");
		expect(warning?.message).toContain("em-cash-search.json");
	});

	it("lists every Portable Text field that is still searchable, sorted", async () => {
		resetFakeDb();
		state.fields = [
			{ slug: "body", type: "portableText" },
			{ slug: "intro", type: "portableText" },
			{ slug: "title", type: "text" },
		];
		const warning = await searchSafetyWarning("videos");
		expect(warning?.fields).toEqual(["body", "intro"]);
	});

	it("reports 'unknown', never 'safe' (null), when the database cannot be inspected", async () => {
		resetFakeDb();
		state.throwOnGetDb = true;
		expect(await searchSafetyWarning("posts")).toBe("unknown");
	});
});

describe("protectionCoverage", () => {
	it("puts the exact same warning text into the public coverage panel", async () => {
		resetFakeDb();
		state.fields = [{ slug: "content", type: "portableText" }];
		state.tables = [{ name: "_emdash_fts_posts", columns: [{ name: "title" }, { name: "content" }] }];
		const warning = await searchSafetyWarning("posts");
		const coverage = await protectionCoverage("field-notes", "posts");
		const searchEntry = coverage.find((item) => item.surface.startsWith("EmDash search index"));
		expect(searchEntry?.evidence).toBe("Measured");
		expect(searchEntry?.detail).toContain(warning?.message);
	});

	it("does not mention the warning when nothing in the database is unsafe", async () => {
		resetFakeDb();
		state.fields = [{ slug: "title", type: "text" }];
		state.tables = [{ name: "_emdash_fts_posts", columns: [{ name: "title" }] }];
		const coverage = await protectionCoverage("field-notes", "posts");
		const searchEntry = coverage.find((item) => item.surface.startsWith("EmDash search index"));
		expect(searchEntry?.evidence).toBe("Measured");
		expect(searchEntry?.detail).not.toContain("still marked searchable");
	});

	it("reports the search surface as Unknown, not safe, when the database cannot be inspected", async () => {
		resetFakeDb();
		state.throwOnGetDb = true;
		const coverage = await protectionCoverage("field-notes", "posts");
		const searchEntry = coverage.find((item) => item.surface.startsWith("EmDash search index"));
		expect(searchEntry?.evidence).toBe("Unknown");
	});

	it("queries the searchable-field flags only once when deriving both the warning and the coverage", async () => {
		resetFakeDb();
		state.fields = [{ slug: "content", type: "portableText" }];
		state.tables = [{ name: "_emdash_fts_posts", columns: [{ name: "title" }, { name: "content" }] }];
		await protectionCoverage("field-notes", "posts");
		expect(state.fieldQueryCalls).toBe(1);
	});

	it("does not query the field flags a second time when protectionCoverage is given searchSafetyDetails()'s own result", async () => {
		resetFakeDb();
		state.fields = [{ slug: "content", type: "portableText" }];
		state.tables = [{ name: "_emdash_fts_posts", columns: [{ name: "title" }, { name: "content" }] }];
		const details = await searchSafetyDetails("posts");
		expect(state.fieldQueryCalls).toBe(1);
		const coverage = await protectionCoverage("field-notes", "posts", details.warning, details.fields);
		expect(state.fieldQueryCalls).toBe(1);
		expect(details.warning).not.toBe("unknown");
		expect(details.warning).not.toBeNull();
		const searchEntry = coverage.find((item) => item.surface.startsWith("EmDash search index"));
		if (details.warning && details.warning !== "unknown") expect(searchEntry?.detail).toContain(details.warning.message);
	});
});
