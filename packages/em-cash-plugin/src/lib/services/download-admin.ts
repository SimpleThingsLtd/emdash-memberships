import { blocks, elements } from "@emdash-cms/blocks";
import { PluginRouteError, type KVAccess } from "emdash";
import { RULE_ID_PATTERN } from "../content-locator.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { AdminInteraction, BlockResponse, EmCashConfig } from "../types.js";
import { downloadDefinitionSchema, listDownloads, saveDownload, removeDownload } from "./downloads.js";
import { isProtectionPlan, protectionPlanLabel } from "./protection-plan.js";
import { ensureConfiguredRules } from "./plan-seeding.js";

export async function downloadsPage(repositories: EmCashRepositories, kv: KVAccess, config: EmCashConfig, interaction: AdminInteraction): Promise<BlockResponse> {
	await ensureConfiguredRules({ repositories, config, nowIso: new Date().toISOString() });
	const values = interaction.values ?? {};
	const action = interaction.action_id;
	let selectedId = String(values.id ?? "");
	let toast: BlockResponse["toast"];
	if (interaction.type === "form_submit" && action === "save_download") {
		const definition = downloadDefinitionSchema.safeParse({
			id: selectedId,
			objectKey: values.objectKey,
			filename: values.filename,
			access: { kind: values.kind, ruleId: values.planId, name: values.capability, contentId: values.contentId },
			limit: values.limit === "" || values.limit == null ? undefined : Number(values.limit),
		});
		if (!definition.success) throw new PluginRouteError("INVALID_DOWNLOAD", definition.error.issues[0].message, 400);
		try {
			await saveDownload(kv, repositories, definition.data);
		} catch (error) {
			throw new PluginRouteError("INVALID_DOWNLOAD", error instanceof Error ? error.message : "Could not save download.", 400);
		}
		await repositories.analytics.record({ type: "download_configured", contentId: `download:${selectedId}`, method: "download", amountUsd: null });
		toast = { type: "success", message: "Download saved." };
	}
	if (interaction.type === "block_action" && action === "remove_download") {
		const id = String(interaction.value);
		if (!RULE_ID_PATTERN.test(id)) throw new PluginRouteError("INVALID_DOWNLOAD", "Choose a saved download.", 400);
		await removeDownload(kv, id);
		await repositories.analytics.record({ type: "download_removed", contentId: `download:${id}`, method: "download", amountUsd: null });
		toast = { type: "success", message: "Download removed." };
	}
	const downloads = await listDownloads(kv);
	const selected = downloads.find((item) => item.id === selectedId);
	const plans = (await repositories.rules.listByModel("subscription")).filter(isProtectionPlan);
	const result: BlockResponse = { toast, blocks: [
		blocks.header("Private downloads"),
		blocks.context("Upload the object to a private R2 bucket or server directory and configure the theme download endpoint. Readers must verify their email and meet the selected access requirement. A retry with the same ID within five minutes counts as one use."),
		blocks.section("Saved downloads"),
	] };
	if (downloads.length) result.blocks.push(blocks.form({
		blockId: "choose-download",
		fields: [elements.select("id", "Download", downloads.map((item) => ({ value: item.id, label: `${item.filename} (${item.id})` })), { initialValue: selected?.id ?? downloads[0].id })],
		submit: { actionId: "choose_download", label: "Review download" },
	}));
	result.blocks.push(blocks.section(selected ? "Edit download" : "Create download"), blocks.form({
		blockId: "download-definition",
		fields: [
			elements.textInput("id", "Download ID", { initialValue: selected?.id ?? "", placeholder: "workshop-notes" }),
			elements.textInput("objectKey", "Private storage key", { initialValue: selected?.objectKey ?? "", placeholder: "workshops/notes.pdf" }),
			elements.textInput("filename", "Attachment filename", { initialValue: selected?.filename ?? "", placeholder: "notes.pdf" }),
			elements.select("kind", "Required access", [
				{ value: "plan", label: "Membership plan" }, { value: "entitlement", label: "Exact entry entitlement" },
				{ value: "capability", label: "Named entitlement" }, { value: "verified", label: "Any verified reader" },
			], { initialValue: selected?.access.kind ?? "plan" }),
			{ ...elements.select("planId", "Plan", [{ value: "", label: "Choose a plan" }, ...plans.map((plan) => ({ value: plan.id, label: protectionPlanLabel(plan, config.currency) }))], { initialValue: selected?.access.kind === "plan" ? selected.access.ruleId : plans[0]?.id }), condition: { field: "kind", eq: "plan" } },
			{ ...elements.textInput("capability", "Entitlement name", { initialValue: selected?.access.kind === "capability" ? selected.access.name : "", placeholder: "archive" }), condition: { field: "kind", eq: "capability" } },
			{ ...elements.textInput("contentId", "Entry content ID", { initialValue: selected?.access.kind === "entitlement" ? selected.access.contentId : "", placeholder: "posts/workshop" }), condition: { field: "kind", eq: "entitlement" } },
			elements.numberInput("limit", "Lifetime downloads per verified member (optional)", { initialValue: selected?.limit, min: 1 }),
		],
		submit: { actionId: "save_download", label: "Save download" },
	}));
	if (selected) result.blocks.push(blocks.actions([
		elements.button("remove_download", "Remove download", { value: selected.id, style: "danger", confirm: { title: "Remove download?", text: "New downloads will be refused. Existing usage history is retained.", confirm: "Remove", deny: "Cancel" } }),
	]));
	return result;
}
