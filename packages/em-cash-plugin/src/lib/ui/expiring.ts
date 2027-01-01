import { blocks, elements, type Block } from "@emdash-cms/blocks";

import type { McpAuditRecord } from "../repositories/mcp-audit.js";
import type { BlockResponse } from "../types.js";
import type { ExpiringMembership, ExpiringReason } from "../services/membership-expiring.js";

export const EXPIRING_PAGE_TABLE_LIMIT = 50;
export const MCP_AUDIT_TABLE_LIMIT = 25;
const WINDOW_OPTIONS = [7, 14, 30, 60, 90];

function reasonLabel(reason: ExpiringReason): string {
	switch (reason) {
		case "cancellation_scheduled":
			return "Cancels soon";
		case "payment_past_due":
			return "Payment past due";
		case "trial_ending":
			return "Trial ending";
		case "grant_ending":
			return "Granted access ending";
		case "gift_ending":
			return "Gift or founding offer ending";
		case "team_seat_ending":
			return "Team seat ending";
	}
}

function outcomeLabel(outcome: string): string {
	return outcome === "ok" ? "OK" : outcome;
}

export function buildExpiringPage(input: {
	days: number;
	items: ExpiringMembership[];
	truncated: boolean;
	/**
	 * True when at least one stage (subscriptions, grants or gifts) had more
	 * left to read than this page's bounded budget allowed, so some ending-soon
	 * memberships may be missing from the list below — distinct from
	 * `truncated`, which only means the list found more matches than the table
	 * shows.
	 */
	incomplete: boolean;
	recentCalls: McpAuditRecord[];
	auditFailure: { tool: string; at: string } | null;
	/** True while hourly pruning keeps finding a full page of expired rows: the audit table may be growing faster than it is pruned. */
	pruneBacklog?: boolean;
	toast?: BlockResponse["toast"];
}): BlockResponse {
	const output: Block[] = [
		blocks.header("Ending soon"),
		blocks.section(
			"Memberships that will lose access inside the chosen window: a subscription set to cancel or past due, a trial ending, or a grant, gift, founding offer or team seat with an end date. Nothing here calls Stripe.",
		),
		blocks.form({
			blockId: "expiring-filters",
			fields: [
				elements.select(
					"days",
					"Look ahead",
					WINDOW_OPTIONS.map((days) => ({ label: `${days} days`, value: String(days) })),
					{ initialValue: String(input.days) },
				),
			],
			submit: { label: "Apply", actionId: "expiring_filters" },
		}),
	];

	if (input.incomplete) {
		output.push(
			blocks.banner({
				title: "This list may be incomplete",
				description:
					"There were more memberships to check in at least one category than this page reads at once. Nothing shown here is wrong, but something ending soon may be missing. Narrow the window, or use the members_expiring MCP tool, which can keep paging where this page stops.",
				variant: "alert",
			}),
		);
	}
	output.push(
		blocks.table({
			blockId: "expiring-table",
			pageActionId: "noop_page",
			columns: [
				{ key: "email", label: "Member" },
				{ key: "reason", label: "Why" },
				{ key: "ends", label: "Ends" },
				{ key: "plan", label: "Plan" },
			],
			rows: input.items.slice(0, EXPIRING_PAGE_TABLE_LIMIT).map((item) => ({
				email: item.email ?? "(no email on file)",
				reason: reasonLabel(item.reason),
				ends: item.endsAt.slice(0, 10),
				plan: item.scopeType === "site" ? "Site-wide" : item.scopeKey ?? "",
			})),
			emptyText: `Nothing is ending in the next ${input.days} days`,
		}),
	);
	if (input.truncated) {
		output.push(
			blocks.context(
				`Showing the first ${EXPIRING_PAGE_TABLE_LIMIT}. Narrow the window to see fewer at once.`,
			),
		);
	}

	output.push(blocks.divider(), blocks.header("Recent MCP calls"));
	if (input.pruneBacklog) {
		output.push(
			blocks.banner({
				title: "The audit log is growing faster than it is pruned",
				description:
					"The hourly cleanup has kept finding a full page of expired rows to remove. Call volume may be unusually high; check what is calling these tools so often.",
				variant: "alert",
			}),
		);
	}
	if (input.auditFailure) {
		output.push(
			blocks.banner({
				title: "An audit record could not be saved",
				description: `The most recent failure was for ${input.auditFailure.tool} at ${input.auditFailure.at.slice(0, 19).replace("T", " ")} UTC. The tool call itself still completed; only its audit row was lost.`,
				variant: "alert",
			}),
		);
	}
	output.push(
		blocks.context(
			"Every call to a native MCP tool records who called it, which tool, a fingerprint of the input (never the input itself) and whether it succeeded. Rows are kept for 30 days.",
		),
		blocks.table({
			blockId: "mcp-audit-table",
			pageActionId: "noop_page",
			columns: [
				{ key: "at", label: "Time (UTC)" },
				{ key: "tool", label: "Tool" },
				{ key: "actor", label: "Actor" },
				{ key: "outcome", label: "Outcome" },
				{ key: "fingerprint", label: "Input fingerprint" },
			],
			rows: input.recentCalls.slice(0, MCP_AUDIT_TABLE_LIMIT).map((call) => ({
				at: call.at.slice(0, 19).replace("T", " "),
				tool: call.tool,
				actor: call.actorId,
				outcome: outcomeLabel(call.outcome),
				fingerprint: call.inputDigest.slice(0, 12),
			})),
			emptyText: "No MCP tool has been called yet",
		}),
	);

	return { blocks: output, toast: input.toast };
}
