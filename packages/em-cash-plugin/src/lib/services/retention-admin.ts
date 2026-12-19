import { blocks, elements } from "@emdash-cms/blocks";
import { PluginRouteError, type RouteContext } from "emdash";
import { BillingChangeError } from "../payments/stripe-retention.js";
import type { AdminInteraction, BlockResponse } from "../types.js";
import { editRetentionPolicy, retentionPolicy, retentionReasonSchema, type RetentionReason } from "./retention-policy.js";
import { billingTerms, ensureBillingSchedule, processBillingChange, reviewBillingChange, type RetentionRuntime } from "./retention.js";

export async function retentionAdminPage(input: RetentionRuntime, ctx: Pick<RouteContext, "user" | "request">, ui: AdminInteraction): Promise<BlockResponse> {
	if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage membership changes.", 403);
	const values = ui.values ?? {};
	let editingId = ui.action_id === "retention_edit_reason" && typeof ui.value === "string" ? ui.value : null;
	let toast: BlockResponse["toast"];
	if (ui.type !== "page_load" && ui.action_id !== "retention_edit_reason" && ui.action_id !== "noop_page") {
		if (ctx.request.method !== "POST") throw new PluginRouteError("METHOD_NOT_ALLOWED", "Use a form to change membership settings.", 405);
		try {
			if (ui.type === "form_submit" && ui.action_id === "retention_policy") {
				const switches = values.switches, proration = values.proration;
				if ((switches !== "approval" && switches !== "self_service") || (proration !== "always_invoice" && proration !== "none")) throw new BillingChangeError("Choose valid switching and proration settings.");
				await editRetentionPolicy(input.kv, (policy) => ({ ...policy, switches, proration }));
				toast = { type: "success", message: "Membership change settings saved." };
			}
			if (ui.type === "form_submit" && ui.action_id === "retention_reason") {
				const parsed = retentionReasonSchema.safeParse({
					id: values.id, label: values.label, offer: { type: values.offer, code: values.code, ruleId: values.ruleId, interval: values.interval },
				});
				if (!parsed.success) throw new BillingChangeError("Enter a reason ID and label, and complete the selected offer.");
				const reason = parsed.data;
				if (reason.offer.type === "switch") {
					const rule = await input.repositories.rules.get(reason.offer.ruleId);
					if (!rule || rule.model !== "subscription" || rule.requiredPlanId) throw new BillingChangeError("Select an existing membership plan.");
				}
				await editRetentionPolicy(input.kv, (policy) => ({ ...policy, reasons: [...policy.reasons.filter(item => item.id !== reason.id), reason] }));
				editingId = reason.id;
				toast = { type: "success", message: "Cancellation reason saved." };
			}
			if (ui.type === "block_action" && ui.action_id === "retention_remove_reason" && typeof ui.value === "string") {
				await editRetentionPolicy(input.kv, (policy) => ({ ...policy, reasons: policy.reasons.filter(reason => reason.id !== ui.value) }));
				toast = { type: "success", message: "Cancellation reason removed." };
			}
			if (ui.type === "block_action" && ["retention_check_review", "retention_close_review"].includes(ui.action_id ?? "") && typeof ui.value === "string") {
				const result = await reviewBillingChange(input, ui.value, ctx.user.id, ui.action_id === "retention_close_review");
				toast = { type: result.state === "review" ? "info" : "success", message: result.message ?? "Review recorded." };
			}
			if (ui.type === "block_action" && ["retention_approve", "retention_decline"].includes(ui.action_id ?? "") && typeof ui.value === "string") {
				const stored = await input.repositories.retentionChanges.getVersioned(ui.value);
				if (!stored || stored.value.state !== "approval") throw new BillingChangeError("This request is no longer waiting for that decision.");
				const approve = ui.action_id === "retention_approve";
				const time = (input.now ?? new Date()).toISOString();
				const write = await input.repositories.retentionChanges.compareAndSet(stored.value.id, stored.revision, { ...stored.value,
					state: approve ? "queued" : "declined", approvedBy: ctx.user.id, updatedAt: time, dueAt: time,
					message: approve ? "Approved. Checking Stripe." : "The publisher declined this request.",
				});
				if (!write.applied) throw new BillingChangeError("Another administrator already acted on this request.");
				if (approve) {
					await ensureBillingSchedule(input.cron);
					const change = await processBillingChange(input, stored.value.id);
					toast = { type: change.state === "failed" ? "error" : "info", message: change.message ?? "Approved. Verification is pending." };
				} else toast = { type: "success", message: "Decision recorded." };
			}
		} catch (error) {
			if (!(error instanceof BillingChangeError)) throw error;
			toast = { type: "error", message: error.message };
		}
	}
	const [policy, plans, pending, reviewed, history, retained, declined] = await Promise.all([
		retentionPolicy(input.kv), input.repositories.rules.listByModel("subscription"),
		input.repositories.retentionChanges.query({ where: { state: "approval" }, orderBy: { updatedAt: "asc" }, limit: 30 }),
		input.repositories.retentionChanges.query({ where: { state: "review" }, orderBy: { updatedAt: "asc" }, limit: 20 }),
		input.repositories.retentionChanges.query({ orderBy: { updatedAt: "desc" }, limit: 25 }),
		input.repositories.retentionChanges.count({ state: "applied", response: "accepted" }),
		input.repositories.retentionChanges.count({ state: "applied", response: "declined" }),
	]);
	const selected = policy.reasons.find(reason => reason.id === editingId);
	const offer = selected?.offer;
	const description = (reason: RetentionReason) => {
		const value = reason.offer;
		if (value.type === "discount") return "Discount " + value.code;
		if (value.type === "switch") return `${plans.find(plan => plan.id === value.ruleId)?.name ?? value.ruleId} (${value.interval})`;
		return value.type === "pause" ? "Pause billing and access" : "No offer";
	};
	return { ...(toast && { toast }), blocks: [
		blocks.header("Membership changes"),
		blocks.form({ blockId: "retention_settings", fields: [
			elements.select("switches", "Plan switching", [{ value: "self_service", label: "Reader can confirm" }, { value: "approval", label: "Administrator approval required" }], { initialValue: policy.switches }),
			elements.select("proration", "Stripe billing when plans change", [{ value: "always_invoice", label: "Invoice prorated charges or credits immediately" }, { value: "none", label: "Change without prorated credits or charges" }], { initialValue: policy.proration }),
		], submit: { actionId: "retention_policy", label: "Save settings" } }),
		blocks.header("Cancellation reasons and offers"),
		blocks.table({ blockId: "retention_reasons", pageActionId: "noop_page",
			columns: [{ key: "label", label: "Reason" }, { key: "offer", label: "Offer to stay" }, { key: "edit", label: "Edit", format: "element" }],
			rows: policy.reasons.map(reason => ({ label: reason.label, offer: description(reason), edit: elements.button("retention_edit_reason", "Edit", { value: reason.id }) })),
		}),
		blocks.form({ blockId: "retention_reason_form", fields: [
			elements.textInput("id", "Reason ID", { initialValue: selected?.id ?? "", placeholder: "e.g. cost" }),
			elements.textInput("label", "Reason shown to the reader", { initialValue: selected?.label ?? "" }),
			elements.select("offer", "Offer to stay", [{ value: "none", label: "No offer" }, { value: "pause", label: "Pause membership" }, { value: "switch", label: "Alternative plan" }, { value: "discount", label: "Publisher discount code" }], { initialValue: offer?.type ?? "none" }),
			elements.textInput("code", "Discount code for the discount offer", { initialValue: offer?.type === "discount" ? offer.code : "" }),
			...(plans.length ? [elements.select("ruleId", "Target plan for the alternative plan offer", plans.map(plan => ({ value: plan.id, label: plan.name ?? plan.id })), { initialValue: offer?.type === "switch" ? offer.ruleId : plans[0]!.id })] : []),
			elements.select("interval", "Target billing interval", [{ value: "month", label: "Monthly" }, { value: "year", label: "Yearly" }], { initialValue: offer?.type === "switch" ? offer.interval : "month" }),
		], submit: { actionId: "retention_reason", label: "Save reason" } }),
		...(selected ? [blocks.actions([elements.button("retention_remove_reason", "Remove reason", { value: selected.id, style: "danger" })])] : []),
		blocks.header("Requests awaiting approval"),
		blocks.table({ blockId: "retention_approvals", pageActionId: "noop_page", emptyText: "No requests awaiting approval.",
			columns: [{ key: "subscription", label: "Stripe subscription" }, { key: "terms", label: "Requested billing change" }, { key: "when", label: "Requested" }, { key: "approve", label: "Approve", format: "element" }, { key: "decline", label: "Decline", format: "element" }],
			rows: pending.items.map(({ data }) => {
				const source = plans.find(plan => plan.id === data.startRule)?.name ?? data.startRule;
				const before = billingTerms(data.startAmount, data.currency, data.startInterval, data.startQuantity);
				const target = data.target;
				const after = target ? `${target.name}, ${billingTerms(target.amount, target.currency, target.interval, data.startQuantity)}` : data.title;
				const proration = data.proration === "always_invoice" ? "Invoice prorations immediately." : "No prorated credits or charges.";
				return { subscription: data.subscriptionId, terms: `${source}, ${before} → ${after}. ${proration}`, when: data.requestedAt,
					approve: elements.button("retention_approve", "Approve", { value: data.id }), decline: elements.button("retention_decline", "Decline", { value: data.id }) };
			}),
		}),
		...(reviewed.items.length ? [blocks.header("Check these changes in Stripe"), blocks.table({ blockId: "retention_review", pageActionId: "noop_page",
			columns: [{ key: "title", label: "Request" }, { key: "subscription", label: "Stripe subscription" }, { key: "check", label: "Check current state", format: "element" }, { key: "close", label: "After checking Stripe history", format: "element" }],
			rows: reviewed.items.map(({ data }) => ({ title: data.title, subscription: data.subscriptionId,
				check: elements.button("retention_check_review", "Verify with Stripe", { value: data.id }),
				close: elements.button("retention_close_review", "Confirm change was unapplied", { value: data.id, confirm: { title: "Close this billing request?", text: "Confirm you checked the subscription and its invoices in Stripe. Any reserved place will be released if the change was unapplied.", confirm: "Close after review", deny: "Keep under review" } }) })),
		})] : []),
		blocks.header("Retention outcomes"),
		blocks.fields([{ label: "Offers accepted and applied", value: String(retained) }, { label: "Offers declined and cancelled", value: String(declined) }]),
		blocks.table({ blockId: "retention_history", pageActionId: "noop_page", emptyText: "No billing changes recorded.",
			columns: [{ key: "at", label: "Updated" }, { key: "actor", label: "Requested by" }, { key: "action", label: "Change" }, { key: "reason", label: "Reason" }, { key: "response", label: "Offer response" }, { key: "state", label: "Status" }],
			rows: history.items.map(({ data }) => ({ at: data.updatedAt, actor: data.requestedBy ?? "Member", action: data.title, reason: data.reason ?? "", response: data.response ?? "", state: data.state })),
		}),
	] };
}
