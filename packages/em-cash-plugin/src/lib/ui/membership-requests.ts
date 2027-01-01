import { blocks, elements } from "@emdash-cms/blocks";
import type { Block } from "@emdash-cms/blocks";

import type { BlockResponse, MembershipRequestRecord, RuleRecord } from "../types.js";

function describePlan(rule: RuleRecord | undefined, ruleId: string): string {
	if (!rule) return `Unknown plan (${ruleId})`;
	const scope = rule.scopeType === "site" ? "Site-wide" : `Collection: ${rule.scopeKey}`;
	return `${rule.name ?? scope} (${rule.model === "free" ? "free" : "paid"})`;
}

function describeAnswers(answers: Record<string, string | boolean | string[]>): string {
	const entries = Object.entries(answers);
	if (!entries.length) return "No profile answers given.";
	return entries
		.map(([key, value]) => `${key}: ${Array.isArray(value) ? value.join(", ") : String(value)}`)
		.join(" · ");
}

/**
 * The owner's "Plan requests" page: applications awaiting approval for a
 * plan marked as needing it. Approving a free plan gives access right
 * away; approving a paid plan only lets the reader start Stripe Checkout
 * for it, never bypassing Stripe. Rejecting sends nothing by default.
 */
export function buildMembershipRequestsPage(input: {
	pending: MembershipRequestRecord[];
	rules: Map<string, RuleRecord>;
	toast?: BlockResponse["toast"];
}): BlockResponse {
	const output: Block[] = [
		blocks.header("Plan requests"),
		blocks.context(
			"Applications for a plan you marked as needing approval. Approving a free plan gives access immediately. Approving a paid plan only lets the reader start checkout for it; they are never charged until they do. Rejecting sends nothing by default.",
		),
		blocks.stats([{ label: "Applications awaiting a decision", value: input.pending.length }]),
	];
	if (!input.pending.length) {
		output.push(blocks.context("No applications are waiting."));
	}
	for (const request of input.pending) {
		const rule = input.rules.get(request.ruleId);
		output.push(
			blocks.divider(),
			blocks.section(
				`${request.emailKey} · ${describePlan(rule, request.ruleId)} · Applied ${request.createdAt.slice(0, 10)}`,
			),
			blocks.context(describeAnswers(request.answers)),
			blocks.form({
				blockId: `membership-request-${request.id}`,
				fields: [
					elements.select(
						"decision",
						"Decision",
						[
							{ label: "Approve", value: "approve" },
							{ label: "Reject", value: "reject" },
						],
						{ initialValue: "approve" },
					),
					elements.textInput("note", "Note (optional, for your records; never shown to the applicant)", {
						multiline: true,
					}),
				],
				submit: { actionId: `membership_request_decide:${request.id}`, label: "Submit decision" },
			}),
		);
	}
	return { blocks: output, toast: input.toast };
}
