import { afterEach, describe, expect, it } from "vitest";

import { createPlugin, emCashPlugin } from "../index.js";
import {
	EM_CASH_DEFAULTS,
	configureEmCash,
	getEmCashConfig,
	parseEmCashOptions,
	resolveEmCashConfig,
} from "./config.js";
import { EM_CASH_PLUGIN_ID } from "./types.js";

afterEach(() => configureEmCash({}));

describe("package defaults", () => {
	it("are the values the demo's em-cash.config.ts used to sync, with no demo entry", () => {
		const config = resolveEmCashConfig({});
		expect(config).toMatchObject({
			x402FacilitatorUrl: "https://x402.org/facilitator",
			x402Network: "eip155:84532",
			asset: "USDC",
			defaultPreviewMode: "truncate",
			defaultPreviewWords: 150,
			defaultPriceUsd: 0.5,
			defaultModel: "per-article",
			defaultTtlHours: 24,
			defaultFreeCount: 3,
			defaultWindowDays: 30,
			demoProtectedContentIds: [],
		});
		expect(Object.isFrozen(EM_CASH_DEFAULTS)).toBe(true);
	});
});

describe("site options", () => {
	it("override the package defaults", () => {
		const config = resolveEmCashConfig(
			{},
			{
				defaultPriceUsd: 4,
				defaultPreviewWords: 40,
				defaultModel: "metered-free",
				demoProtectedContentIds: ["posts/hello"],
				x402Network: "eip155:8453",
				x402FacilitatorUrl: "https://facilitator.example/x402",
			},
		);
		expect(config).toMatchObject({
			defaultPriceUsd: 4,
			defaultPreviewWords: 40,
			defaultModel: "metered-free",
			demoProtectedContentIds: ["posts/hello"],
			x402Network: "eip155:8453",
			x402FacilitatorUrl: "https://facilitator.example/x402",
		});
	});

	it("lose to an environment variable where one exists, as the synced defaults did", () => {
		const config = resolveEmCashConfig(
			{ EM_CASH_X402_NETWORK: "eip155:1", X402_FACILITATOR_URL: "https://env.example/f" },
			{ x402Network: "eip155:8453", x402FacilitatorUrl: "https://option.example/f" },
		);
		expect(config.x402Network).toBe("eip155:1");
		expect(config.x402FacilitatorUrl).toBe("https://env.example/f");
	});

	it("cannot set the currency, keys or seed plans, which stay environment only", () => {
		for (const key of ["currency", "stripeSecretKey", "seedPlans", "publicSiteUrl", "EM_CASH_CURRENCY"]) {
			expect(() => parseEmCashOptions({ [key]: "gbp" })).toThrow(/Invalid EmDash Memberships options/);
		}
	});

	it.each([
		[{ defaultPriceUsd: 0 }],
		[{ defaultPriceUsd: -1 }],
		[{ defaultPreviewWords: 2.5 }],
		[{ defaultModel: "free-for-all" }],
		[{ defaultPreviewMode: "full" }],
		[{ x402FacilitatorUrl: "ftp://facilitator.example" }],
		[{ x402FacilitatorUrl: "not a url" }],
		[{ demoProtectedContentIds: [""] }],
		[{ defaultPriceUSD: 1 }],
	])("refuses %j", (options) => {
		expect(() => parseEmCashOptions(options)).toThrow(/Invalid EmDash Memberships options/);
		expect(() => emCashPlugin(options as never)).toThrow(/Invalid EmDash Memberships options/);
		expect(() => createPlugin(options as never)).toThrow(/Invalid EmDash Memberships options/);
	});

	it("leave the fail-closed currency handling alone", () => {
		const config = resolveEmCashConfig({ EM_CASH_CURRENCY: "XYZ" }, { defaultPriceUsd: 3 });
		// Kept as given, so card checkout refuses it instead of charging dollars.
		expect(config.currency).toBe("xyz");
	});

	it("leave seed-plan validation alone", () => {
		const config = resolveEmCashConfig({ EM_CASH_SEED_PLANS: "nope" }, { defaultPriceUsd: 3 });
		expect(config.seedPlans).toEqual([]);
		expect(config.seedPlansError).toBeTruthy();
	});
});

describe("descriptor and runtime", () => {
	it("serialise the options into the descriptor under the unchanged plugin ID", () => {
		const descriptor = emCashPlugin({ defaultPriceUsd: 2 });
		expect(descriptor).toMatchObject({
			id: EM_CASH_PLUGIN_ID,
			entrypoint: "@simplethingsltd/emdash-memberships",
			adminEntry: "@simplethingsltd/emdash-memberships/admin",
			format: "native",
			options: { defaultPriceUsd: 2 },
		});
		expect(EM_CASH_PLUGIN_ID).toBe("em-cash");
		// EmDash writes the options into the build with JSON.stringify.
		expect(JSON.parse(JSON.stringify(descriptor.options))).toEqual({ defaultPriceUsd: 2 });
		expect(emCashPlugin().options).toEqual({});
	});

	it("reach the configuration the routes read when EmDash calls createPlugin", () => {
		getEmCashConfig({});
		const plugin = createPlugin({ defaultPriceUsd: 7, demoProtectedContentIds: ["posts/x"] });
		expect(plugin.id).toBe("em-cash");
		const config = getEmCashConfig({});
		expect(config.defaultPriceUsd).toBe(7);
		expect(config.demoProtectedContentIds).toEqual(["posts/x"]);
	});
});
describe("reader sign-in settings", () => {
	it("restores omitted values and serialises the configured site policy", () => {
		const defaults = resolveEmCashConfig({}).readerSignIn;
		expect(defaults).toEqual({ cookieName: "em_cash_session", linkTtlMinutes: 15, sessionTtlDays: 365 });
		const descriptor = emCashPlugin({ readerSignIn: { cookieName: undefined, linkTtlMinutes: 4, maxLinksPerIpPerHour: 2 } });
		expect(resolveEmCashConfig({}, JSON.parse(JSON.stringify(descriptor.options))).readerSignIn).toEqual({
			...defaults, linkTtlMinutes: 4, maxLinksPerIpPerHour: 2,
		});
	});

	it.each([
		{ cookieName: "" }, { cookieName: "invalid; Name" }, { cookieName: "a=b" }, { cookieName: "em_cash_reader" },
		{ cookieName: "astro-session" }, { cookieName: "emdash_session" }, { cookieName: "emdash_setup_nonce" },
		{ linkTtlMinutes: 0 }, { sessionTtlDays: 0.5 }, { sessionTtlDays: 1e12 }, { maxLinksPerEmailPerHour: -1 },
		{ maxLinksPerIpPerHour: "3" }, { maxLinksPerIpPerHour: 1e22 }, { clientIpHeader: "X-IP" },
	])("rejects malformed or reserved sign-in settings %j before startup", readerSignIn => {
		expect(() => emCashPlugin({ readerSignIn } as never)).toThrow(/readerSignIn/);
	});
});
