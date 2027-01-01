import { blocks, elements } from "@emdash-cms/blocks";
import type { Block } from "@emdash-cms/blocks";

import type { BlockResponse, RuleRecord } from "../types.js";

function describeScope(rule: Pick<RuleRecord, "scopeType" | "scopeKey">): string {
	return rule.scopeType === "site" ? "Whole site" : `Collection: ${rule.scopeKey}`;
}

/**
 * The owner's "Free plans" page: create, edit and delete first-class free
 * plans. A free plan is joined by a reader in one click (or applied for, if
 * it needs approval) from the membership page; it is never billed through
 * Stripe. Deleting one stops it being offered; readers who already joined
 * keep their access.
 */
export function buildFreePlansPage(input: {
	plans: RuleRecord[];
	editing?: RuleRecord | null;
	toast?: BlockResponse["toast"];
}): BlockResponse {
	const editing = input.editing ?? null;
	const output: Block[] = [
		blocks.header("Free plans"),
		blocks.context(
			"A free plan appears on the membership page beside paid plans. A verified reader joins it in one click, or applies if you mark it as needing approval below. It is never billed through Stripe, so it has no price or billing interval.",
		),
		blocks.table({
			blockId: "free-plans-table",
			pageActionId: "noop_page",
			emptyText: "No free plans yet.",
			columns: [
				{ key: "name", label: "Name" },
				{ key: "scope", label: "Scope" },
				{ key: "approval", label: "Approval" },
				{ key: "edit", label: "Edit", format: "element" },
				{ key: "delete", label: "Delete", format: "element" },
			],
			rows: input.plans.map((plan) => ({
				name: plan.name ?? plan.id,
				scope: describeScope(plan),
				approval: plan.requiresApproval ? "Required" : "Not required",
				edit: elements.button("free_plan_edit", "Edit", { value: plan.id }),
				delete: elements.button("free_plan_delete", "Delete", {
					value: plan.id,
					style: "danger",
					confirm: {
						title: "Delete this free plan?",
						text: "Readers who already joined keep their access. The plan just stops being offered or joinable.",
						confirm: "Delete",
						deny: "Cancel",
					},
				}),
			})),
		}),
		blocks.header(editing ? `Edit ${editing.name ?? "free plan"}` : "Create a free plan"),
		blocks.form({
			blockId: editing ? `free-plan-form-${editing.id}` : "free-plan-form",
			fields: [
				...(editing
					? []
					: [
							elements.select(
								"scopeType",
								"Scope",
								[
									{ label: "Whole site", value: "site" },
									{ label: "One collection", value: "collection" },
								],
								{ initialValue: "site" },
							),
							elements.textInput("scopeKey", "Collection (only for a collection scope)", {
								placeholder: "e.g. posts",
							}),
						]),
				elements.textInput("name", "Name", {
					initialValue: editing?.name ?? "",
					placeholder: "e.g. Free reader",
				}),
				elements.textInput("description", "Description (optional)", {
					initialValue: editing?.description ?? "",
					multiline: true,
				}),
				elements.toggle("requiresApproval", "Require approval before a reader can join", {
					initialValue: editing?.requiresApproval === true,
					description: "An application is stored pending until you approve or reject it.",
				}),
			],
			submit: {
				actionId: editing ? `free_plan_update:${editing.id}` : "free_plan_create",
				label: editing ? "Save changes" : "Create free plan",
			},
		}),
		...(editing
			? [blocks.actions([elements.button("free_plan_cancel_edit", "Cancel editing", {})])]
			: []),
	];
	return { blocks: output, toast: input.toast };
}
