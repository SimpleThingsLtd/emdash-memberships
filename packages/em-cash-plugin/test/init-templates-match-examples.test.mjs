import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { scaffoldFiles } from "../bin/lib/init.mjs";

/*
 * `emdash-memberships init` must not drift from the reference theme files
 * published at https://emdashmemberships.com/examples.md, whose single
 * source is sites/emdashmemberships/src/lib/theme-examples.ts. This test
 * reads those real files from this monorepo (never from the published
 * package -- a consumer's install does not have them) and checks the
 * scaffold against them, so a change to the reference that the scaffold
 * has not followed fails here rather than silently drifting apart.
 */
const repoRoot = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "../../..");
const examplesDir = path.join(repoRoot, "sites/emdashmemberships/src");

function readExample(relative) {
	return readFileSync(path.join(examplesDir, relative), "utf8");
}

function importedSiteSymbols(source) {
	const names = new Set();
	for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*["']@simplethingsltd\/emdash-memberships\/site["']/g)) {
		for (const name of match[1].split(",")) {
			const trimmed = name.trim();
			if (trimmed) names.add(trimmed);
		}
	}
	return names;
}

function importedComponents(source) {
	const names = new Set();
	for (const match of source.matchAll(/import\s+(\w+)\s+from\s*["']@simplethingsltd\/emdash-memberships\/components\/[^"']+["']/g)) {
		names.add(match[1]);
	}
	return names;
}

function importedNames(source) {
	return new Set([...importedSiteSymbols(source), ...importedComponents(source)]);
}

/**
 * Asserts the scaffold calls everything the published example calls,
 * except a short, reasoned list of optional extras the starter leaves out
 * (documented in docs/MEMBERSHIPS_0_7_SETUP.md and next to the scaffold's
 * own imports). Each excluded name is also required to still appear in the
 * example, so a rename or removal there is caught instead of silently
 * making the exclusion meaningless.
 */
function expectNoMissingCalls(exampleSource, scaffoldSource, excluded) {
	const fromExample = importedNames(exampleSource);
	const fromScaffold = importedNames(scaffoldSource);
	for (const name of excluded) {
		expect(fromExample, `expected the published example to still import "${name}"`).toContain(name);
	}
	const required = [...fromExample].filter((name) => !excluded.includes(name));
	for (const name of required) {
		expect(fromScaffold, `expected the scaffold to import "${name}", as the published example does`).toContain(name);
	}
}

describe("the init scaffold against the published theme examples", () => {
	it("keeps membership/checkout.ts byte identical to the published example (nothing site-specific to trim)", () => {
		const example = readExample("pages/membership/checkout.ts").trim();
		const scaffold = scaffoldFiles("posts").find((file) => file.path === path.join("membership", "checkout.ts")).source;
		// Strip the scaffold's own header comment; everything after it must match.
		const code = scaffold.replace(/^(?:\/\/[^\n]*\n)+\n?/, "").trim();
		expect(code).toBe(example);
	});

	it("calls everything membership.astro calls", () => {
		const example = readExample("pages/membership.astro");
		const scaffold = scaffoldFiles("posts").find((file) => file.path === "membership.astro").source;
		expectNoMissingCalls(example, scaffold, []);
	});

	it("calls everything account.astro calls, apart from the documented optional extras", () => {
		const example = readExample("pages/account.astro");
		const scaffold = scaffoldFiles("posts").find((file) => file.path === "account.astro").source;
		expectNoMissingCalls(example, scaffold, [
			"membershipOfferPreference", // the "email me about rejoining" opt-in/out, not needed to launch
			"EmCashBillingChanges", // self-service plan-change UI, an addable extra
			"EmCashTeams", // team seats UI, an addable extra
		]);
	});

	it("calls everything posts/[slug].astro calls, apart from the documented optional extras", () => {
		const example = readExample("pages/posts/[slug].astro");
		const scaffold = scaffoldFiles("posts").find((file) => file.path === path.join("posts", "[slug].astro")).source;
		expectNoMissingCalls(example, scaffold, [
			"articleAccessMarkup", // extends the page's JSON-LD with the access decision; SEO, not the gate
		]);
	});

	it("has no published example for a downloads route yet, so init writes none", () => {
		const themeExamples = readExample("lib/theme-examples.ts");
		expect(themeExamples).not.toMatch(/downloads/i);
		expect(scaffoldFiles("posts").map((file) => file.path)).not.toEqual(
			expect.arrayContaining([expect.stringContaining("download")]),
		);
	});
});
