import type { KVAccess } from "emdash";

import { MCP_AUDIT_PRUNE_PAGE_SIZE, type McpAuditRepository } from "../repositories/mcp-audit.js";

import { runtimePlatform } from "./connections.js";

const STATE_KEY = "em-cash:mcp-audit-cleanup";
const HOUR_MS = 60 * 60 * 1000;
type CleanupState = { nextCheck: number; backlog: boolean };

export async function auditCleanupPending(kv: Pick<KVAccess, "get">): Promise<boolean> {
	return (await kv.get<CleanupState>(STATE_KEY))?.backlog ?? false;
}

// A single write records both the next check and the admin warning. On
// Workers, share the five-minute mail tick with at most one page of deletes.
// If it fills, continue on the next tick instead of spending the D1 budget
// on a second page. Node can process up to ten pages together each hour.
export async function pruneMcpAuditLog(mcpAudit: McpAuditRepository, kv: KVAccess, now = new Date()): Promise<boolean> {
	const state = await kv.get<CleanupState>(STATE_KEY);
	if (state && now.getTime() < state.nextCheck) return false;

	const worker = runtimePlatform() === "worker";
	const pages = worker ? 1 : 10;
	let backlog = false;
	for (let page = 0; page < pages; page++) {
		backlog = await mcpAudit.pruneExpired(now.toISOString()) === MCP_AUDIT_PRUNE_PAGE_SIZE;
		if (!backlog) break;
	}
	const interval = worker && backlog ? 5 * 60_000 : HOUR_MS;
	await kv.set(STATE_KEY, { nextCheck: now.getTime() + interval, backlog });
	return backlog;
}
