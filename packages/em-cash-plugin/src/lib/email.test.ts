import { describe, expect, it } from "vitest";

import { InMemoryKv } from "./test-utils.js";
import { createSessionRepository, MAX_SESSION_SUBJECTS } from "./repositories/session.js";
import { isMemberSubjectId, memberSubjectId, normalizeEmail } from "./email.js";

describe("normalizeEmail", () => {
	it("trims and lower-cases an address", () => {
		expect(normalizeEmail("  Reader.Name+tag@Example.CO.uk ")).toBe("reader.name+tag@example.co.uk");
	});

	it.each([
		null,
		42,
		"",
		"   ",
		"reader",
		"reader@",
		"@example.com",
		"reader@example",
		"reader@example.c",
		"reader@@example.com",
		"rea der@example.com",
		"reader@exa mple.com",
		"reader@example.com\r\nBcc: x@y.com",
		"reader\t@example.com",
		"reader@-example.com",
		"reader@example..com",
		`${"a".repeat(243)}@example.com`,
	])("refuses %j", (value) => {
		expect(normalizeEmail(value)).toBeNull();
	});

	it("accepts an address of exactly 254 characters", () => {
		const address = `${"a".repeat(242)}@example.com`;
		expect(address).toHaveLength(254);
		expect(normalizeEmail(address)).toBe(address);
	});
});

describe("member subjects", () => {
	it("are member: followed by a normalised address", () => {
		expect(memberSubjectId("reader@example.com")).toBe("member:reader@example.com");
		expect(isMemberSubjectId("member:reader@example.com")).toBe(true);
		expect(isMemberSubjectId("member:Reader@example.com")).toBe(false);
		expect(isMemberSubjectId("member:not an address")).toBe(false);
		expect(isMemberSubjectId("reader@example.com")).toBe(false);
	});

	it("are kept in a session, while a malformed one and a typed email never are", async () => {
		const kv = new InMemoryKv();
		await kv.set("session:t1", {
			subjects: [
				{ subjectType: "member", subjectId: "member:reader@example.com" },
				{ subjectType: "member", subjectId: "member:NOT-NORMAL@example.com" },
				{ subjectType: "member", subjectId: "stripe:cus_1" },
				{ subjectType: "email", subjectId: "reader@example.com" },
				{ subjectType: "user", subjectId: "stripe:cus_1" },
			],
			createdAt: "2026-11-10T00:00:00.000Z",
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		const session = await createSessionRepository(kv).get("t1");
		expect(session?.subjects).toEqual([
			{ subjectType: "member", subjectId: "member:reader@example.com" },
			{ subjectType: "user", subjectId: "stripe:cus_1" },
		]);
	});

	it("count towards a cap of twenty-five subjects, newest kept", async () => {
		expect(MAX_SESSION_SUBJECTS).toBe(25);
		const sessions = createSessionRepository(new InMemoryKv());
		const { session } = await sessions.create({
			subjects: Array.from({ length: 30 }, (_, index) => ({
				subjectType: "user" as const,
				subjectId: `stripe:cus_${index}`,
			})),
			expiresAt: null,
		});
		expect(session.subjects).toHaveLength(25);
		expect(session.subjects[0]?.subjectId).toBe("stripe:cus_0");
	});
});
