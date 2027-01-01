import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { checkSite, parseDoctorArgs } from "../bin/lib/doctor.mjs";
import { runInit } from "../bin/lib/init.mjs";

describe("doctor against a temporary site", () => {
	let dir;
	afterEach(() => {
		if (dir) rmSync(dir, { recursive: true, force: true });
		dir = undefined;
	});

	function tempSite() {
		dir = mkdtempSync(path.join(os.tmpdir(), "em-cash-doctor-test-"));
		return dir;
	}

	function searchConfig(collections) {
		writeFileSync(path.join(dir, "em-cash-search.json"), JSON.stringify({
			collections: collections.map((collection) => ({ collection, searchable: ["title"], neverSearchable: ["content"] })),
		}));
	}

	it("passes every check right after init, once the collection is listed in em-cash-search.json", async () => {
		tempSite();
		await runInit(["--root", dir]);
		searchConfig(["posts"]);
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(lines.filter((line) => line.status === "fail")).toEqual([]);
		expect(ok).toBe(true);
	});

	it("fails when a scaffolded page is missing", async () => {
		tempSite();
		await runInit(["--root", dir]);
		rmSync(path.join(dir, "src/pages/account.astro"));
		searchConfig(["posts"]);
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({ status: "fail", message: expect.stringContaining("account page is missing") }));
	});

	it("fails when a page calls a Memberships function but never sends Cache-Control: private, no-store", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership.astro"), [
			'---',
			'import { getMembershipStatus } from "@simplethingsltd/emdash-memberships/site";',
			"const status = await getMembershipStatus(Astro.request);",
			"---",
			"<p>{status.isMember}</p>",
		].join("\n"));
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({
			status: "fail", message: expect.stringContaining("does not set Cache-Control: private, no-store"),
		}));
	});

	it("fails when a route handles POST but never checks isSameSitePost", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages", "membership"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership/checkout.ts"), [
			'import type { APIRoute } from "astro";',
			'export const POST: APIRoute = async ({ request }) => {',
			'  const body = await request.text();',
			'  return new Response(body);',
			"};",
		].join("\n"));
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({
			status: "fail", message: expect.stringContaining("never calls isSameSitePost()"),
		}));
	});

	it("passes a POST route that only delegates to membershipCheckoutForm, without its own isSameSitePost call", async () => {
		tempSite();
		await runInit(["--root", dir]);
		const { lines } = checkSite(parseDoctorArgs(["--root", dir]));
		const checkoutLines = lines.filter((line) => line.message.includes("checkout.ts"));
		expect(checkoutLines.every((line) => line.status === "pass")).toBe(true);
	});

	it("fails a POST route that merely mentions membershipCheckoutForm in a comment but does its own unprotected work", async () => {
		// Regression for the exact false-clear this heuristic was found to allow:
		// a route whose real handler forwards membership status verbatim (no
		// Cache-Control: private, no-store, no isSameSitePost()), with nothing
		// but a dead comment naming the self-protecting helper.
		tempSite();
		mkdirSync(path.join(dir, "src/pages", "membership"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership/checkout.ts"), [
			"// TODO: maybe use membershipCheckoutForm later",
			'import type { APIRoute } from "astro";',
			'import { getMembershipStatus } from "@simplethingsltd/emdash-memberships/site";',
			"export const POST: APIRoute = async ({ request }) => {",
			"  const status = await getMembershipStatus(request);",
			"  return new Response(JSON.stringify(status));",
			"};",
		].join("\n"));
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({
			status: "fail", message: expect.stringContaining("does not set Cache-Control: private, no-store"),
		}));
		expect(lines).toContainEqual(expect.objectContaining({
			status: "fail", message: expect.stringContaining("never calls isSameSitePost()"),
		}));
	});

	it("passes a POST route whose block body only returns membershipCheckoutForm", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages", "membership"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership/checkout.ts"), [
			'import type { APIRoute } from "astro";',
			'import { membershipCheckoutForm } from "@simplethingsltd/emdash-memberships/site";',
			"export const POST: APIRoute = async ({ request }) => {",
			"  return membershipCheckoutForm(request);",
			"};",
		].join("\n"));
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		const checkoutLines = lines.filter((line) => line.message.includes("checkout.ts"));
		expect(checkoutLines.every((line) => line.status === "pass")).toBe(true);
		expect(ok).toBe(false); // other required pages from init were never written in this fixture
	});

	it("fails a POST route that calls membershipCheckoutForm but also does other unprotected work of its own", async () => {
		// A real call to the helper (not just a comment), but the handler is
		// not a pure delegate: it does its own work first. Still not exempt.
		tempSite();
		mkdirSync(path.join(dir, "src/pages", "membership"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/membership/checkout.ts"), [
			'import type { APIRoute } from "astro";',
			'import { membershipCheckoutForm } from "@simplethingsltd/emdash-memberships/site";',
			"export const POST: APIRoute = async ({ request }) => {",
			"  console.log(await request.text());",
			"  return membershipCheckoutForm(request);",
			"};",
		].join("\n"));
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({
			status: "fail", message: expect.stringContaining("never calls isSameSitePost()"),
		}));
	});

	it("warns, but does not fail, when the sign-in page omits EmCashSignInCheck", async () => {
		tempSite();
		mkdirSync(path.join(dir, "src/pages"), { recursive: true });
		writeFileSync(path.join(dir, "src/pages/account.astro"), [
			'---',
			'import { requestSignInLink, isSameSitePost } from "@simplethingsltd/emdash-memberships/site";',
			'Astro.response.headers.set("Cache-Control", "private, no-store");',
			'if (Astro.request.method === "POST" && !isSameSitePost(Astro.request)) { throw new Error(); }',
			"---",
			"<p>Sign in</p>",
		].join("\n"));
		const { lines } = checkSite(parseDoctorArgs(["--root", dir]));
		const signInLine = lines.find((line) => line.message.includes("EmCashSignInCheck"));
		expect(signInLine.status).toBe("warn");
	});

	it("fails when a gated collection is missing from em-cash-search.json", async () => {
		tempSite();
		await runInit(["--root", dir, "--collection", "videos"]);
		searchConfig(["posts"]);
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir, "--collection", "videos"]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({
			status: "fail", message: expect.stringContaining('"videos" can be gated but is not listed'),
		}));
	});

	it("fails when em-cash-search.json does not exist at all", async () => {
		tempSite();
		await runInit(["--root", dir]);
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({ status: "fail", message: expect.stringContaining("em-cash-search.json does not exist") }));
	});

	it("fails when em-cash-search.json exists but is not valid JSON", async () => {
		tempSite();
		await runInit(["--root", dir]);
		writeFileSync(path.join(dir, "em-cash-search.json"), "{ not json");
		const { ok, lines } = checkSite(parseDoctorArgs(["--root", dir]));
		expect(ok).toBe(false);
		expect(lines).toContainEqual(expect.objectContaining({ status: "fail", message: expect.stringContaining("could not be read as JSON") }));
	});

	it("respects a --config path other than the default", async () => {
		tempSite();
		await runInit(["--root", dir]);
		writeFileSync(path.join(dir, "custom-search.json"), JSON.stringify({ collections: [{ collection: "posts", searchable: ["title"], neverSearchable: ["content"] }] }));
		const { ok } = checkSite(parseDoctorArgs(["--root", dir, "--config", "custom-search.json"]));
		expect(ok).toBe(true);
	});
});
