import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { COLLECTION_SLUG_PATTERN, parseInitArgs, runInit, scaffoldFiles } from "../bin/lib/init.mjs";

describe("scaffoldFiles", () => {
	it("substitutes --collection into the protected article example only", () => {
		const files = scaffoldFiles("videos").map((file) => file.path);
		expect(files).toEqual([
			"membership.astro",
			path.join("membership", "checkout.ts"),
			"account.astro",
			path.join("videos", "[slug].astro"),
		]);
	});

	it("leaves no unresolved placeholder in any scaffold file", () => {
		for (const file of scaffoldFiles("posts")) expect(file.source).not.toContain("__COLLECTION__");
	});

	it("writes a checkout route with no site-specific content to trim", () => {
		const checkout = scaffoldFiles("posts").find((file) => file.path.endsWith("checkout.ts"));
		expect(checkout.source).toContain("membershipCheckoutForm");
	});
});

describe("parseInitArgs", () => {
	it("defaults to posts, src/pages, the current directory and no force or dry run", () => {
		expect(parseInitArgs([])).toMatchObject({
			collection: "posts", pagesDir: path.join("src", "pages"), force: false, dryRun: false, help: false,
		});
	});

	it("refuses a collection slug that is not a valid EmDash collection name", () => {
		expect(() => parseInitArgs(["--collection", "Not Valid"])).toThrow(/lower-case collection slug/);
		expect(() => parseInitArgs(["--collection", ""])).toThrow();
	});

	it.each(["posts", "videos", "my_collection-2"])("accepts %s as a collection slug", (slug) => {
		expect(COLLECTION_SLUG_PATTERN.test(slug)).toBe(true);
		expect(parseInitArgs(["--collection", slug]).collection).toBe(slug);
	});
});

describe("runInit against a temporary site", () => {
	let dir;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	function tempSite() {
		dir = mkdtempSync(path.join(os.tmpdir(), "em-cash-init-test-"));
		return dir;
	}

	it("writes the membership page, account page, checkout route and protected example", async () => {
		tempSite();
		await runInit(["--root", dir]);
		expect(readFileSync(path.join(dir, "src/pages/membership.astro"), "utf8")).toContain("EmCashSubscribe");
		expect(readFileSync(path.join(dir, "src/pages/account.astro"), "utf8")).toContain("EmCashSignInCheck");
		expect(readFileSync(path.join(dir, "src/pages/membership/checkout.ts"), "utf8")).toContain("membershipCheckoutForm");
		expect(readFileSync(path.join(dir, "src/pages/posts/[slug].astro"), "utf8")).toContain("resolveProtectedPostRequest");
	});

	it("writes the protected example under the chosen --collection and --pages-dir", async () => {
		tempSite();
		await runInit(["--root", dir, "--collection", "videos", "--pages-dir", "pages"]);
		expect(existsSync(path.join(dir, "pages/videos/[slug].astro"))).toBe(true);
		expect(existsSync(path.join(dir, "pages/posts/[slug].astro"))).toBe(false);
		const article = readFileSync(path.join(dir, "pages/videos/[slug].astro"), "utf8");
		expect(article).toContain('"videos"');
	});

	it("refuses to overwrite a file that already exists, without touching it", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership.astro"), "-- a site's own page --");
		await runInit(["--root", dir]);
		expect(readFileSync(path.join(dir, "src/pages/membership.astro"), "utf8")).toBe("-- a site's own page --");
		// The files that did not already exist are still written.
		expect(existsSync(path.join(dir, "src/pages/account.astro"))).toBe(true);
	});

	it("overwrites an existing file only with --force", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership.astro"), "-- a site's own page --");
		await runInit(["--root", dir, "--force"]);
		expect(readFileSync(path.join(dir, "src/pages/membership.astro"), "utf8")).toContain("EmCashSubscribe");
	});

	it("writes nothing at all with --dry-run", async () => {
		tempSite();
		await runInit(["--root", dir, "--dry-run"]);
		expect(existsSync(path.join(dir, "src/pages/membership.astro"))).toBe(false);
		expect(existsSync(path.join(dir, "src"))).toBe(false);
	});

	it("prints exactly what it wrote, what it skipped, and the next steps", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership.astro"), "existing");
		const logs = [];
		const spy = (...args) => logs.push(args.join(" "));
		const original = console.log;
		console.log = spy;
		try {
			await runInit(["--root", dir]);
		} finally {
			console.log = original;
		}
		const output = logs.join("\n");
		expect(output).toContain("Wrote:");
		expect(output).toContain("src/pages/account.astro");
		expect(output).toContain("Skipped (already exists");
		expect(output).toContain("src/pages/membership.astro");
		expect(output).toContain("Next steps:");
		expect(output).toContain("STRIPE_SECRET_KEY");
		expect(output).toContain("Connections");
		expect(output).toContain("emdash-memberships doctor");
	});
});
