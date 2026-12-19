import { describe, expect, it } from "vitest";

import { detectServerStartFailureHint } from "./local-dev-server.mjs";

describe("detectServerStartFailureHint", () => {
	it("explains localhost bind permission failures", () => {
		expect(
			detectServerStartFailureHint("listen EPERM: operation not permitted 127.0.0.1:4321"),
		).toContain("blocked the local dev server from binding a localhost port");
	});

	it("explains port conflicts", () => {
		expect(
			detectServerStartFailureHint("Error: listen EADDRINUSE: address already in use :::4321"),
		).toContain("port is already in use");
	});

	it("returns null when no known startup hint matches", () => {
		expect(detectServerStartFailureHint("Unhandled startup failure")).toBeNull();
		expect(detectServerStartFailureHint("")).toBeNull();
	});
});
