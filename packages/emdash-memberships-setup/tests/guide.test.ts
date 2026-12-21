import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { renderSetupGuide, SETUP_STEPS } from "../src/guide.js";

describe("setup guide", () => {
	it("asks for no permissions", () => {
		const manifest = readFileSync(new URL("../emdash-plugin.jsonc", import.meta.url), "utf8");
		expect(manifest).toMatch(/"capabilities": \[\]/);
		expect(manifest).not.toMatch(/content:read|network:request|email:send/);
	});

	it("tells the publisher to install the npm package", () => {
		const page = renderSetupGuide();
		const text = JSON.stringify(page);
		const install = "pnpm add --save-exact @simplethingsltd/emdash-memberships@0.6.2";
		const installation = readFileSync(new URL("../docs/installation.md", import.meta.url), "utf8");
		expect(installation).toContain(install);
		expect(text).toContain(install);
		expect(text).toContain("EmDash 1.8.0");
		expect(text).toContain("POST /membership/checkout");
		expect(text).toContain("no permissions");
		expect(SETUP_STEPS).toHaveLength(8);
		for (const source of [text, installation]) {
			expect(source).toContain("https://emdashmemberships.com/changelog#first-sign-in");
			expect(source).toContain("https://emdashmemberships.com/changelog/0.6.2");
			expect(source).toContain("results and suggestions");
			expect(source).toContain("timer every minute");
			expect(source).toContain("An EmDash backup can exceed 50 D1 calls");
		}
		expect(installation.length).toBeLessThanOrEqual(2000);
		expect(text).toContain("em-cash-protected-search");
		expect(text).toContain("production");
		expect(page.blocks.filter((block) => block.type === "section").length).toBe(1 + SETUP_STEPS.length);
	});
});
