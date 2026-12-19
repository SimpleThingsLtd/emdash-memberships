import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
	IMPORT_FILE_COUNTS_MISMATCH,
	IMPORT_FILE_DUPLICATE_IDS,
	IMPORT_FILE_EMPTY,
	IMPORT_FILE_MAX_BYTES,
	IMPORT_MAX_MEMBERSHIPS,
	IMPORT_FILE_NOT_JSON,
	IMPORT_FILE_WRONG_FORMAT,
	parseRcpExport,
} from "./import-format.js";

/** The exporter's invented example file: the contract the importer reads. */
const FIXTURE_TEXT = readFileSync(
	fileURLToPath(
		new URL("../../../../../tools/rcp-export/fixtures/example-export.json", import.meta.url),
	),
	"utf8",
);

function fixture(): Record<string, any> {
	return JSON.parse(FIXTURE_TEXT);
}

function parse(value: unknown) {
	return parseRcpExport(JSON.stringify(value));
}

function expectRefused(result: ReturnType<typeof parseRcpExport>): string {
	expect(result.ok).toBe(false);
	return result.ok ? "" : result.error;
}

describe("parseRcpExport", () => {
	it("accepts the exporter's example file", () => {
		const result = parseRcpExport(FIXTURE_TEXT);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.file.levels).toHaveLength(3);
		expect(result.file.memberships).toHaveLength(12);
		expect(result.file.source.currency).toBe("GBP");
		expect(result.file.memberships[11]!.email).toBeNull();
		expect(result.file.memberships[0]!.gatewaySubscriptionId).toBe("sub_TEST0001");
	});

	it("refuses a file that is not this export", () => {
		expect(expectRefused(parseRcpExport(""))).toBe(IMPORT_FILE_EMPTY);
		expect(expectRefused(parseRcpExport(42))).toBe(IMPORT_FILE_EMPTY);
		expect(expectRefused(parseRcpExport("{not json"))).toBe(IMPORT_FILE_NOT_JSON);
		expect(expectRefused(parseRcpExport("[1,2]"))).toBe(IMPORT_FILE_NOT_JSON);
		expect(expectRefused(parse({ ...fixture(), format: "something-else" }))).toBe(
			IMPORT_FILE_WRONG_FORMAT,
		);
		const { format: _format, ...withoutFormat } = fixture();
		expect(expectRefused(parse(withoutFormat))).toBe(IMPORT_FILE_WRONG_FORMAT);
	});

	it("refuses a version it does not know", () => {
		expect(expectRefused(parse({ ...fixture(), version: 2 }))).toMatch(
			/export format version 2, which this version of EmDash Memberships does not know/,
		);
		expect(expectRefused(parse({ ...fixture(), version: "1" }))).toMatch(/does not know/);
	});

	it("refuses counts that do not match what the file contains", () => {
		const short = fixture();
		short.memberships.pop();
		expect(expectRefused(parse(short))).toBe(IMPORT_FILE_COUNTS_MISMATCH);
		const levels = fixture();
		levels.counts.levels = 4;
		expect(expectRefused(parse(levels))).toBe(IMPORT_FILE_COUNTS_MISMATCH);
		const missing = fixture();
		delete missing.counts;
		expect(parse(missing).ok).toBe(false);
	});

	it("refuses a membership whose email is not a string, naming the position and not the value", () => {
		const file = fixture();
		file.memberships[2].email = 12345;
		const error = expectRefused(parse(file));
		expect(error).toBe("The file is not in the expected shape: memberships[2].email is not valid.");

		const objectEmail = fixture();
		objectEmail.memberships[0].email = { address: "active.standard@example.com" };
		expect(expectRefused(parse(objectEmail))).not.toContain("@");
	});

	it("refuses a Stripe ID with the wrong shape", () => {
		const subscription = fixture();
		subscription.memberships[0].gatewaySubscriptionId = "sub_TEST 0001";
		expect(expectRefused(parse(subscription))).toMatch(/memberships\[0\]\.gatewaySubscriptionId/);

		const customer = fixture();
		customer.memberships[1].gatewayCustomerId = "customer-2";
		expect(expectRefused(parse(customer))).toMatch(/memberships\[1\]\.gatewayCustomerId/);

		// A `sub_` ID claims to be Stripe's whatever the gateway says.
		const prefixed = fixture();
		prefixed.memberships[7].gatewaySubscriptionId = "sub_<script>";
		expect(parse(prefixed).ok).toBe(false);

		// Another gateway's IDs are not Stripe's and are not held to that shape.
		const paypal = fixture();
		paypal.memberships[7].gateway = "paypal";
		paypal.memberships[7].gatewaySubscriptionId = "I-ABCDEF123";
		expect(parse(paypal).ok).toBe(true);
	});

	it("refuses an oversized file before reading it, saying how big it may be", () => {
		const padded = `${FIXTURE_TEXT.slice(0, -2)}, "padding": "${"x".repeat(IMPORT_FILE_MAX_BYTES)}"}`;
		const error = expectRefused(parseRcpExport(padded));
		expect(error).toMatch(/The largest file the importer accepts is 4\.0 MB/);

		// Multi-byte characters count as their UTF-8 size.
		const wide = `${FIXTURE_TEXT.slice(0, -2)}, "padding": "${"é".repeat(IMPORT_FILE_MAX_BYTES / 2)}"}`;
		expect(wide.length).toBeLessThan(IMPORT_FILE_MAX_BYTES);
		expect(expectRefused(parseRcpExport(wide))).toMatch(/largest file/);
	});

	it("refuses too many memberships, duplicate IDs and values out of bounds", () => {
		const many = fixture();
		// Empty objects: the count is checked before anything else in them.
		many.memberships = Array.from({ length: IMPORT_MAX_MEMBERSHIPS + 1 }, () => ({}));
		expect(expectRefused(parse(many))).toMatch(/at most 20,000 in one file/);

		const duplicate = fixture();
		duplicate.memberships[1].id = 1;
		expect(expectRefused(parse(duplicate))).toBe(IMPORT_FILE_DUPLICATE_IDS);

		const longName = fixture();
		longName.levels[0].name = "x".repeat(201);
		expect(parse(longName).ok).toBe(false);

		const badDate = fixture();
		badDate.memberships[0].expirationDate = "2026-12-05 23:59:59";
		expect(parse(badDate).ok).toBe(false);

		const numericAmount = fixture();
		numericAmount.memberships[0].recurringAmount = 10;
		expect(parse(numericAmount).ok).toBe(false);

		const currency = fixture();
		currency.source.currency = "gbp";
		expect(parse(currency).ok).toBe(false);
	});

	it("ignores fields it does not know", () => {
		const file = fixture();
		file.extra = { anything: true };
		file.source.secretKey = "sk_live_should_not_survive";
		file.memberships[0].notes = "a free-text note";
		file.levels[0].color = "red";
		const result = parse(file);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(JSON.stringify(result.file)).not.toContain("sk_live_should_not_survive");
		expect(result.file.memberships[0]).not.toHaveProperty("notes");
		expect(result.file).not.toHaveProperty("extra");
	});

	it("tolerates null, or a missing field, in an optional field", () => {
		const file = fixture();
		file.memberships[0].renewedDate = null;
		file.memberships[0].disabled = null;
		file.memberships[0].recurringAmount = null;
		delete file.memberships[0].autoRenew;
		file.levels[0].price = null;
		file.source.currency = null;
		file.settings = null;
		file.restrictions = null;
		file.memberships[7].gatewaySubscriptionId = "";
		const result = parse(file);
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.file.memberships[0]!.autoRenew).toBeNull();
		expect(result.file.memberships[0]!.disabled).toBeNull();
		// Restrict Content Pro stores "" for no ID; it is read as unknown.
		expect(result.file.memberships[7]!.gatewaySubscriptionId).toBeNull();
	});
});
