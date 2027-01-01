import { describe, expect, it, vi } from "vitest";

import { InMemoryKv } from "../test-utils.js";
import { auditCleanupPending, pruneMcpAuditLog } from "./mcp-audit-retention.js";

describe("pruneMcpAuditLog", () => {
	it("spreads a Worker backlog over mail ticks and clears the warning after a short page", async () => {
		const kv = new InMemoryKv();
		const pruneExpired = vi.fn().mockResolvedValueOnce(100).mockResolvedValue(1);
		const audit = { record: vi.fn(), listRecent: vi.fn(), pruneExpired };
		vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		try {
			const first = new Date("2027-01-01T10:05:00Z");
			await pruneMcpAuditLog(audit, kv, first);
			expect(pruneExpired).toHaveBeenCalledTimes(1);
			expect(await auditCleanupPending(kv)).toBe(true);
			await pruneMcpAuditLog(audit, kv, new Date(+first + 5 * 60_000));
			expect(pruneExpired).toHaveBeenCalledTimes(2);
			expect(await auditCleanupPending(kv)).toBe(false);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it("prunes the first time it runs, then skips for an hour", async () => {
		const kv = new InMemoryKv();
		const mcpAudit = { record: vi.fn(), listRecent: vi.fn(), pruneExpired: vi.fn().mockResolvedValue(0) };
		const first = new Date("2026-12-01T00:00:00.000Z");
		await pruneMcpAuditLog(mcpAudit, kv, first);
		expect(mcpAudit.pruneExpired).toHaveBeenCalledTimes(1);

		await pruneMcpAuditLog(mcpAudit, kv, new Date(first.getTime() + 30 * 60_000));
		expect(mcpAudit.pruneExpired).toHaveBeenCalledTimes(1);

		await pruneMcpAuditLog(mcpAudit, kv, new Date(first.getTime() + 61 * 60_000));
		expect(mcpAudit.pruneExpired).toHaveBeenCalledTimes(2);
	});

	// Regression: pruning was capped at one page (100 rows) per throttled run,
	// however many rows had actually expired. A sustained insert rate above
	// 100/hour (an aggressively polling MCP client, which nothing here rate
	// limits) would then let the table grow forever instead of settling near
	// a 30-day steady state.
	it("keeps paging within one throttled run while pages come back full, instead of stopping after one", async () => {
		const kv = new InMemoryKv();
		const pruneExpired = vi.fn().mockResolvedValueOnce(100).mockResolvedValueOnce(100).mockResolvedValueOnce(40);
		const mcpAudit = { record: vi.fn(), listRecent: vi.fn(), pruneExpired };
		const fullyCleared = await pruneMcpAuditLog(mcpAudit, kv, new Date("2026-12-01T00:00:00.000Z"));
		expect(pruneExpired).toHaveBeenCalledTimes(3);
		expect(fullyCleared).toBe(false);
		expect(await auditCleanupPending(kv)).toBe(false);
	});

	it("stops at a bounded number of pages and flags the backlog when every page stays full", async () => {
		const kv = new InMemoryKv();
		const pruneExpired = vi.fn().mockResolvedValue(100);
		const mcpAudit = { record: vi.fn(), listRecent: vi.fn(), pruneExpired };
		const now = new Date("2026-12-01T00:00:00.000Z");
		const stillBacklogged = await pruneMcpAuditLog(mcpAudit, kv, now);
		expect(stillBacklogged).toBe(true);
		// Bounded, not unbounded: a fixed number of pages, not "until empty".
		expect(pruneExpired.mock.calls.length).toBeGreaterThan(1);
		expect(pruneExpired.mock.calls.length).toBeLessThan(20);
		expect(await auditCleanupPending(kv)).toBe(true);
	});

	it("still throttles to once an hour even when the previous run found a backlog", async () => {
		const kv = new InMemoryKv();
		const pruneExpired = vi.fn().mockResolvedValue(100);
		const mcpAudit = { record: vi.fn(), listRecent: vi.fn(), pruneExpired };
		const first = new Date("2026-12-01T00:00:00.000Z");
		await pruneMcpAuditLog(mcpAudit, kv, first);
		const calls = pruneExpired.mock.calls.length;
		await pruneMcpAuditLog(mcpAudit, kv, new Date(first.getTime() + 30 * 60_000));
		expect(pruneExpired.mock.calls.length).toBe(calls);
	});
});
