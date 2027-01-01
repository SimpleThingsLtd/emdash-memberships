import { describe, expect, it } from "vitest";

import { InMemoryStorageCollection } from "../test-utils.js";
import { createMcpAuditRepository, type McpAuditRecord } from "./mcp-audit.js";

function record(overrides: Partial<Omit<McpAuditRecord, "id">>): Omit<McpAuditRecord, "id"> {
	return {
		tool: "members_find",
		actorId: "owner-1",
		outcome: "ok",
		inputDigest: "a".repeat(64),
		at: "2026-12-01T00:00:00.000Z",
		expiresAt: "2026-12-31T00:00:00.000Z",
		...overrides,
	};
}

describe("McpAuditRepository", () => {
	it("records rows and lists them newest first", async () => {
		const repo = createMcpAuditRepository(new InMemoryStorageCollection<McpAuditRecord>());
		await repo.record(record({ at: "2026-12-01T00:00:00.000Z" }));
		await repo.record(record({ at: "2026-12-02T00:00:00.000Z", tool: "members_grant_pro" }));
		const recent = await repo.listRecent(10);
		expect(recent.map((row) => row.tool)).toEqual(["members_grant_pro", "members_find"]);
	});

	it("prunes only rows past their own expiresAt, bounded to one page", async () => {
		const repo = createMcpAuditRepository(new InMemoryStorageCollection<McpAuditRecord>());
		await repo.record(record({ expiresAt: "2026-12-01T00:00:00.000Z" }));
		await repo.record(record({ expiresAt: "2027-01-01T00:00:00.000Z" }));
		const removed = await repo.pruneExpired("2026-12-15T00:00:00.000Z");
		expect(removed).toBe(1);
		const remaining = await repo.listRecent(10);
		expect(remaining).toHaveLength(1);
		expect(remaining[0]!.expiresAt).toBe("2027-01-01T00:00:00.000Z");
	});
});
