import type { KVAccess } from "emdash";

import { MCP_AUDIT_PRUNE_PAGE_SIZE, type McpAuditRepository } from "../repositories/mcp-audit.js";

const THROTTLE_KEY = "em-cash:mcp-audit-pruned-at";
/** Set while pruning is still finding full pages; read by the "Ending soon" admin page. */
export const MCP_AUDIT_PRUNE_BACKLOG_KV_KEY = "em-cash:mcp-audit-prune-backlog";
const HOUR_MS = 60 * 60 * 1000;
/**
 * Caps how many `pruneExpired` pages one throttled run makes, so a large
 * backlog cannot turn one hourly tick into an unbounded number of D1
 * queries. A full page (`pruneExpired`'s own default `limit`, 100) means
 * there may still be more expired rows than this run removed; stopping
 * after a bounded number of pages, rather than looping until a page comes
 * back short, keeps a single call's cost predictable even if the backlog
 * is large.
 */
const MAX_PRUNE_PAGES_PER_RUN = 10;

/**
 * Bounds `mcp_audit_log`'s size without adding a query to every 5-minute
 * cron tick (the task this runs alongside already does, for a different
 * collection). A KV read decides whether to run at all; the bounded
 * `pruneExpired` queries and any deletes run at most once an hour, however
 * often this is called.
 *
 * One page of `pruneExpired` only ever removes up to its own `limit` (100)
 * rows. Insert volume above 100 rows/hour sustained (plausible for an
 * aggressively polling MCP client, which nothing here rate-limits) would
 * let the table grow faster than a single page prunes it, so this keeps
 * paging — within the same hourly tick, not on every call — until a page
 * removes fewer than a full page's worth, or `MAX_PRUNE_PAGES_PER_RUN` is
 * reached. Returns true when a page was still full at the cap, a sign the
 * backlog is not being fully cleared and insert volume should be checked.
 */
export async function pruneMcpAuditLog(mcpAudit: McpAuditRepository, kv: KVAccess, now = new Date()): Promise<boolean> {
	const lastPrunedAt = await kv.get<string>(THROTTLE_KEY);
	if (lastPrunedAt && now.getTime() - Date.parse(lastPrunedAt) < HOUR_MS) return false;
	const nowIso = now.toISOString();
	let fullBacklog = false;
	for (let page = 0; page < MAX_PRUNE_PAGES_PER_RUN; page += 1) {
		const removed = await mcpAudit.pruneExpired(nowIso);
		if (removed < MCP_AUDIT_PRUNE_PAGE_SIZE) {
			fullBacklog = false;
			break;
		}
		fullBacklog = true;
	}
	// Marked done, success or not, same as before this loop existed: a prune
	// that throws still leaves the throttle unset, so the next call retries
	// rather than waiting out the hour on a run that never happened.
	await kv.set(THROTTLE_KEY, now.toISOString());
	if (fullBacklog) await kv.set(MCP_AUDIT_PRUNE_BACKLOG_KV_KEY, now.toISOString());
	else await kv.delete(MCP_AUDIT_PRUNE_BACKLOG_KV_KEY);
	return fullBacklog;
}
