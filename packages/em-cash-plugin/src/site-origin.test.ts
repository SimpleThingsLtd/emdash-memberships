import { describe, expect, it, vi } from "vitest";

/*
 * `isSameSitePost` is the only thing between another site's form and a
 * theme page that acts on a POST: EmDash turns Astro's own origin check off.
 */
const config = vi.hoisted(() => ({ publicSiteUrl: null as string | null }));

vi.mock("emdash", async (importOriginal) => ({
	...(await importOriginal<typeof import("emdash")>()),
	createPluginManager: () => ({
		register: () => undefined,
		activate: async () => undefined,
		invokeRoute: async () => ({ success: false }),
	}),
}));
vi.mock("emdash/runtime", () => ({ getDb: async () => ({}) }));
vi.mock("./lib/config.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./lib/config.js")>()),
	getEmCashConfig: () => config,
}));

import { isSameSitePost } from "./site.js";

function post(url: string, origin?: string) {
	return new Request(url, { method: "POST", headers: origin === undefined ? {} : { origin } });
}

describe("isSameSitePost", () => {
	it("accepts a post from the origin the request arrived on", () => {
		config.publicSiteUrl = null;
		expect(isSameSitePost(post("https://example.com/account", "https://example.com"))).toBe(true);
	});

	it.each([
		["another site", "https://evil.example"],
		["the same host on another scheme", "http://example.com"],
		["the same host on another port", "https://example.com:8443"],
		["a subdomain", "https://shop.example.com"],
		["a lookalike host", "https://example.com.evil.example"],
		["an opaque origin", "null"],
		["an empty origin", ""],
	])("refuses a post from %s", (_label, origin) => {
		config.publicSiteUrl = "https://example.com";
		expect(isSameSitePost(post("https://example.com/account", origin))).toBe(false);
	});

	it("refuses a post with no Origin header", () => {
		config.publicSiteUrl = "https://example.com";
		expect(isSameSitePost(post("https://example.com/account"))).toBe(false);
	});

	it("accepts the configured site origin behind a proxy that hides the public host", () => {
		config.publicSiteUrl = "https://example.com";
		// The app sees an internal address; the browser sent the public origin.
		expect(isSameSitePost(post("http://10.0.0.5:4321/account", "https://example.com"))).toBe(true);
		expect(isSameSitePost(post("http://10.0.0.5:4321/account", "https://evil.example"))).toBe(false);
	});

	it("ignores a configured site URL that is not usable", () => {
		config.publicSiteUrl = "not a url";
		expect(isSameSitePost(post("https://example.com/account", "https://example.com"))).toBe(true);
		expect(isSameSitePost(post("https://example.com/account", "https://evil.example"))).toBe(false);
	});
});
