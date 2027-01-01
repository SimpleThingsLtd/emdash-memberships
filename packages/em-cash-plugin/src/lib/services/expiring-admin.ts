import type { KVAccess } from "emdash";

import type { EmCashRepositories } from "../repositories/index.js";
import type { AdminInteraction, BlockResponse, EmCashConfig } from "../types.js";
import { buildExpiringPage, EXPIRING_PAGE_TABLE_LIMIT, MCP_AUDIT_TABLE_LIMIT } from "../ui/expiring.js";
import { membersEndingSoon, STAGES, type ExpiringMembership } from "./membership-expiring.js";
import { MCP_AUDIT_FAILURE_KV_KEY } from "./membership-mcp.js";
import { MCP_AUDIT_PRUNE_BACKLOG_KV_KEY } from "./mcp-audit-retention.js";

const DEFAULT_WINDOW_DAYS = 14;
const WINDOW_OPTIONS = new Set([7, 14, 30, 60, 90]);
/**
 * Bounded storage reads *per stage*, not shared across all four. Two of the
 * four stages (`subscriptions_active`, `subscriptions_past_due`) have no
 * indexed "ending soon" field: they can only be paged by `status` and
 * filtered to the window in memory, so a site with many ordinary renewals
 * can need several pages just to get through one stage. A single pool of
 * passes shared across stages let a busy stage consume the whole budget and
 * starve the rest (grants, gifts) — they would never be queried at all on
 * such a site. Each stage now gets its own budget, so every stage is always
 * attempted; see `collectExpiring`.
 */
const MAX_PASSES_PER_STAGE = 5;
const STAGE_BATCH = 100;

function requestedDays(interaction: AdminInteraction): number {
	if (interaction.type === "form_submit" && interaction.action_id === "expiring_filters") {
		const parsed = Number(interaction.values?.days);
		if (WINDOW_OPTIONS.has(parsed)) return parsed;
	}
	return DEFAULT_WINDOW_DAYS;
}

/**
 * All of this stream's bounded stages, merged, each visited on its own
 * budget of up to `MAX_PASSES_PER_STAGE` queries (the admin page is a single
 * request, not the resumable lookup the MCP tool offers; see
 * membership-expiring.ts). Each stage is asked for directly, starting at
 * `` `${stage}:` `` (that stage's first page), instead of forwarding one
 * cursor across stage boundaries: that keeps one hard-to-filter stage
 * (see `MAX_PASSES_PER_STAGE`'s comment) from using up passes that belong
 * to the others.
 *
 * `incomplete` is true when any stage still had more to read after its own
 * budget ran out — distinct from `truncated` (too many *matching* rows to
 * show), because this can happen with zero matching rows if a stage is
 * simply large. It means the page may be missing something, not just that
 * it stopped showing more of what it found.
 */
async function collectExpiring(
	repositories: Pick<EmCashRepositories, "subscriptions" | "entitlements">,
	config: Pick<EmCashConfig, "subscriptionGraceDays">,
	kv: KVAccess,
	days: number,
	now: Date,
): Promise<{ items: ExpiringMembership[]; truncated: boolean; incomplete: boolean }> {
	const items: ExpiringMembership[] = [];
	let incomplete = false;
	for (const stage of STAGES) {
		let cursor: string | undefined = `${stage}:`;
		let stageExhausted = false;
		for (let pass = 0; pass < MAX_PASSES_PER_STAGE; pass += 1) {
			const page = await membersEndingSoon(repositories, config, kv, { cursor, limit: STAGE_BATCH, days }, now);
			items.push(...page.items);
			if (!page.cursor || !page.cursor.startsWith(`${stage}:`)) {
				stageExhausted = true;
				break;
			}
			cursor = page.cursor;
		}
		if (!stageExhausted) incomplete = true;
	}
	items.sort((a, b) => a.endsAt.localeCompare(b.endsAt));
	return { items, truncated: items.length > EXPIRING_PAGE_TABLE_LIMIT, incomplete };
}

export async function expiringAdminPage(
	input: { repositories: EmCashRepositories; config: EmCashConfig; kv: KVAccess; now?: Date },
	interaction: AdminInteraction,
): Promise<BlockResponse> {
	const now = input.now ?? new Date();
	const days = requestedDays(interaction);
	const [{ items, truncated, incomplete }, recentCalls, auditFailure, pruneBacklog] = await Promise.all([
		collectExpiring(input.repositories, input.config, input.kv, days, now),
		input.repositories.mcpAudit.listRecent(MCP_AUDIT_TABLE_LIMIT),
		input.kv.get<{ tool: string; at: string }>(MCP_AUDIT_FAILURE_KV_KEY),
		input.kv.get<string>(MCP_AUDIT_PRUNE_BACKLOG_KV_KEY),
	]);
	return buildExpiringPage({ days, items, truncated, incomplete, recentCalls, auditFailure, pruneBacklog: Boolean(pruneBacklog) });
}
