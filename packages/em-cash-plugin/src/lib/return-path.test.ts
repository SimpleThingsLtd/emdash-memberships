import { describe, expect, it } from "vitest";

import { collapseLeadingSlashes, returnPathname, sanitizeReturnPath } from "./return-path.js";

describe("returnPathname", () => {
	it.each([
		["/membership", "/membership"],
		["/videos/morning-flow", "/videos/morning-flow"],
		["//evil.example", "/"],
		["//evil.example/path", "/"],
		["https://evil.example", "/"],
		["https://evil.example/membership", "/"],
		["/\\evil.example", "/"],
		["\\\\evil.example", "/"],
		["/membership?session_id=x", "/membership"],
		["/membership?em_cash_checkout=success&session_id=cs_live_x", "/membership"],
		["/membership#session_id=x", "/membership"],
		["/\t/evil.example", "/"],
		["/\n/evil.example", "/"],
		["/ /evil.example", "/"],
		["/.//evil.example", "/evil.example"],
		["/a/..//evil.example", "/evil.example"],
		["javascript:alert(1)", "/"],
		["membership", "/"],
		["", "/"],
	])("reduces %j to %j", (input, expected) => {
		expect(returnPathname(input)).toBe(expected);
	});

	it.each([[undefined], [null], [42], [{ pathname: "/x" }], [["/x"]]])(
		"reduces the non-string %j to the home page",
		(input) => {
			expect(returnPathname(input)).toBe("/");
		},
	);

	it("never returns anything a browser could read as another host", () => {
		const hostile = [
			"//evil.example",
			"/.//evil.example",
			"/%2F%2Fevil.example",
			"/\t/evil.example",
			"https:evil.example",
		];
		for (const value of hostile) {
			const pathname = returnPathname(value);
			expect(pathname.startsWith("/")).toBe(true);
			expect(pathname.startsWith("//")).toBe(false);
			expect(new URL(pathname, "https://example.com").origin).toBe("https://example.com");
		}
	});
});

describe("sanitizeReturnPath", () => {
	it("refuses control characters that URL parsers drop", () => {
		expect(sanitizeReturnPath("/\t/evil.example")).toBe("/");
		expect(sanitizeReturnPath("/\r\n/evil.example")).toBe("/");
	});
});

describe("collapseLeadingSlashes", () => {
	it("keeps one leading slash", () => {
		expect(collapseLeadingSlashes("///evil.example")).toBe("/evil.example");
		expect(collapseLeadingSlashes("/a//b")).toBe("/a//b");
	});
});
