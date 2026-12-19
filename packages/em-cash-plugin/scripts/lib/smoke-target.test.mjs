import { describe, expect, it } from "vitest";

import { resolveSmokeTargetUrl } from "./smoke-target.mjs";

describe("resolveSmokeTargetUrl", () => {
	it("prefers an explicit smoke target override", () => {
		expect(
			resolveSmokeTargetUrl({
				explicitTargetUrl: "https://preview.example.com/posts/override",
				publicSiteUrl: "https://pay.example.com",
			}),
		).toBe("https://preview.example.com/posts/override");
	});

	it("derives the default smoke target from a non-local PUBLIC_SITE_URL", () => {
		expect(
			resolveSmokeTargetUrl({
				publicSiteUrl: "https://pay.example.com/app?preview=1#return",
			}),
		).toBe("https://pay.example.com/posts/building-for-the-long-term");
	});

	it("falls back to localhost when PUBLIC_SITE_URL is local or invalid", () => {
		expect(
			resolveSmokeTargetUrl({
				publicSiteUrl: "http://localhost:4321",
			}),
		).toBe("http://127.0.0.1:4321/posts/building-for-the-long-term");

		expect(
			resolveSmokeTargetUrl({
				publicSiteUrl: "not-a-url",
			}),
		).toBe("http://127.0.0.1:4321/posts/building-for-the-long-term");
	});
});
