import { describe, expect, it } from "vitest";

import { resolveX402SmokeNetworks } from "./x402-smoke.mjs";

describe("resolveX402SmokeNetworks", () => {
	it("prefers the networks advertised by the payment requirement", () => {
		expect(
			resolveX402SmokeNetworks({
				accepts: [
					{ network: "eip155:1" },
					{ network: "eip155:8453" },
				],
			}),
		).toEqual(["eip155:1", "eip155:8453", "eip155:84532"]);
	});

	it("deduplicates repeated advertised and fallback networks", () => {
		expect(
			resolveX402SmokeNetworks(
				{
					accepts: [
						{ network: "eip155:84532" },
						{ network: "eip155:84532" },
						{ network: "  eip155:8453  " },
					],
				},
				"eip155:8453",
			),
		).toEqual(["eip155:84532", "eip155:8453"]);
	});

	it("falls back to the configured network when the payment requirement omits one", () => {
		expect(resolveX402SmokeNetworks({ accepts: [{}] }, "eip155:10")).toEqual([
			"eip155:10",
			"eip155:84532",
		]);
	});
});
