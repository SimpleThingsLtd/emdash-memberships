import type { StorageCollection } from "emdash";
import { ulid } from "emdash";

/**
 * One row per native MCP tool call. `inputDigest` is a SHA-256 hex digest
 * of the call's raw input, never the input itself, so nothing here holds
 * personal data in clear even when a tool's input carries an email address.
 * See docs/MEMBERSHIPS_0_7_MCP.md.
 */
export interface McpAuditRecord {
	id: string;
	/** The `members_*` tool name (the `membershipMcpTools` key), not the route path. */
	tool: string;
	/**
	 * The EmDash user ID of the caller, or "unknown" when this route's own
	 * authorization check failed before one was bound. In production that
	 * check only runs for a call the host's own front door (the admin route's
	 * permission check, or the MCP server's scope and permission check, both
	 * requiring the same role this check does) already let through, so
	 * "unknown" here is a defensive fallback, not a record of every call
	 * those denied; see docs/MEMBERSHIPS_0_7_MCP.md.
	 */
	actorId: string;
	/** "ok", or a `PluginRouteError` code ("FORBIDDEN", "INVALID_INPUT", …), or "error" for anything else. */
	outcome: string;
	inputDigest: string;
	at: string;
	/** Bounds retention: a row past this time is pruned. */
	expiresAt: string;
}

/** `pruneExpired`'s default, and the page size `mcp-audit-retention.ts` treats as "possibly more to do". */
export const MCP_AUDIT_PRUNE_PAGE_SIZE = 100;

export interface McpAuditRepository {
	record(input: Omit<McpAuditRecord, "id">): Promise<void>;
	/** Newest first, for the admin panel. */
	listRecent(limit: number): Promise<McpAuditRecord[]>;
	/** Deletes up to `limit` rows past their `expiresAt`. Returns how many. */
	pruneExpired(nowIso: string, limit?: number): Promise<number>;
}

export function createMcpAuditRepository(collection: StorageCollection<McpAuditRecord>): McpAuditRepository {
	return {
		async record(input) {
			const id = ulid();
			await collection.put(id, { id, ...input });
		},

		async listRecent(limit) {
			const result = await collection.query({ orderBy: { at: "desc" }, limit });
			return result.items.map((item) => item.data);
		},

		async pruneExpired(nowIso, limit = MCP_AUDIT_PRUNE_PAGE_SIZE) {
			const stale = await collection.query({ where: { expiresAt: { lte: nowIso } }, limit });
			if (stale.items.length) await collection.deleteMany(stale.items.map((item) => item.id));
			return stale.items.length;
		},
	};
}
