import { describe, expect, it } from "vitest";

import { InMemoryKv } from "./test-utils.js";
import { consumeCheckoutRateLimit } from "./rate-limit.js";

describe("checkout rate limiting", () => {
	it("allows ten checkout starts per identity and window", async () => {
		const kv = new InMemoryKv();
		const results = [];
		for (let request = 0; request < 11; request += 1) {
			results.push(
				await consumeCheckoutRateLimit({
					kv,
					identity: "ip:203.0.113.10",
					now: 1_000,
				}),
			);
		}

		expect(results.filter((result) => result.allowed)).toHaveLength(10);
		expect(results.at(-1)).toEqual({ allowed: false, retryAfterSeconds: 60 });
	});

	it("starts a fresh counter after the fixed window", async () => {
		const kv = new InMemoryKv();
		for (let request = 0; request < 10; request += 1) {
			await consumeCheckoutRateLimit({
				kv,
				identity: "ip:203.0.113.10",
				now: 1_000,
			});
		}

		await expect(
			consumeCheckoutRateLimit({
				kv,
				identity: "ip:203.0.113.10",
				now: 61_000,
			}),
		).resolves.toMatchObject({ allowed: true });
	});
});
