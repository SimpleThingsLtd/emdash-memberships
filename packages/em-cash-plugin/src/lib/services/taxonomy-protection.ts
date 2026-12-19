import { blocks, elements } from "@emdash-cms/blocks";
import { PluginRouteError, type TaxonomyAccess } from "emdash";
import { isTermScope, protectionTerms } from "../protection-terms.js";
import { requirementLabel } from "../access-rules.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { AdminInteraction, BlockResponse, EmCashConfig } from "../types.js";
import { saveProtection } from "./editor-protection.js";
import { ensureConfiguredRules } from "./plan-seeding.js";
import { isProtectionPlan, protectionPlanLabel } from "./protection-plan.js";

export async function taxonomyProtectionPage(
	repositories: EmCashRepositories,
	config: EmCashConfig,
	taxonomies: TaxonomyAccess,
	interaction: AdminInteraction,
): Promise<BlockResponse> {
	const now = new Date().toISOString();
	await ensureConfiguredRules({ repositories, config, nowIso: now });
	const [tags, categories, subscriptions] = await Promise.all([
		taxonomies.getTerms("tag"), taxonomies.getTerms("category"), repositories.rules.listByModel("subscription"),
	]);
	const terms = protectionTerms([...tags, ...categories]);
	const plans = subscriptions.filter(isProtectionPlan);
	const action = interaction.action_id ?? "";
	let selectedKey = String(interaction.values?.term ?? "");
	let toast: BlockResponse["toast"];
	if ((action.startsWith("save_term/") && interaction.type === "form_submit") ||
		(action === "remove_term" && interaction.type === "block_action")) {
		const remove = action === "remove_term";
		const [scope, id, expected] = (remove ? String(interaction.value) : action.slice("save_term/".length)).split("/");
		if (!isTermScope(scope) || !id) throw new PluginRouteError("INVALID_TERM", "Choose a tag or category.", 400);
		const term = terms.find((item) => item.taxonomy === scope && item.id === id);
		if (!remove && !term) throw new PluginRouteError("TERM_CHANGED", "This term no longer exists. Reload the list.", 409);
		await saveProtection(repositories, id, {
			scope, planId: remove ? null : String(interaction.values?.plan ?? ""), expectedPlanId: expected || null,
		}, config, now);
		selectedKey = `${scope}/${id}`;
		toast = { type: "success", message: remove ? "Protection removed." : "Protection saved." };
	}

	const rules = (await repositories.rules.listTermProtections()).filter(rule => isTermScope(rule.scopeType));
	const result: BlockResponse = { toast, blocks: [
		blocks.header("Tags and categories"),
		blocks.context("Choose a plan for entries assigned a tag or category. The rule applies across collections and to future entries. Assign a category directly to include it. Child categories have their own rules."),
		blocks.context("Entry and path rules take precedence. Among matching terms, higher priority wins. Equally ranked plan protections accept any of their selected plans."),
	] };
	const options = terms.map((term) => ({
		value: `${term.taxonomy}/${term.id}`,
		label: `${term.taxonomy === "tag" ? "Tag" : "Category"} · ${term.label}`,
	}));
	const selected = options.find((option) => option.value === selectedKey);
	const saved = rules.find((rule) => rule.requiredPlanId && `${rule.scopeType}/${rule.scopeKey}` === selectedKey);
	if (options.length) {
		result.blocks.push(blocks.form({
			blockId: "choose-term",
			fields: [elements.select("term", "Tag or category", options, { initialValue: selected?.value ?? options[0].value })],
			submit: { actionId: "choose_term", label: "Review term" },
		}));
	} else result.blocks.push(blocks.context("Create a tag or category in EmDash to set up protection."));
	if (selected && plans.length) {
		result.blocks.push(blocks.form({
			blockId: "term-plan",
			fields: [elements.select("plan", `Membership plan for ${selected.label}`, plans.map((plan) => ({
				value: plan.id,
				label: protectionPlanLabel(plan, config.currency),
			})), { initialValue: saved?.requiredPlanId ?? plans[0].id })],
			submit: { actionId: `save_term/${selectedKey}/${saved?.requiredPlanId ?? ""}`, label: "Save protection" },
		}));
	}
	if (!plans.length) result.blocks.push(blocks.context("Create a site or collection membership plan to protect a term."));
	result.blocks.push(blocks.section("Protected tags and categories"));
	if (!rules.length) result.blocks.push(blocks.context("No tag or category protection is configured."));
	for (const rule of rules) {
		const key = `${rule.scopeType}/${rule.scopeKey}`;
		const term = options.find((option) => option.value === key);
		if (rule.requirement) {
			result.blocks.push(blocks.section(`${term?.label ?? key} · ${requirementLabel(rule)} · priority ${rule.priority ?? 0}`, {
				accessory: elements.link("Manage access conditions", { kind: "plugin-page", path: "/access-conditions" }),
			}));
			continue;
		}
		const plan = plans.find((item) => item.id === rule.requiredPlanId);
		result.blocks.push(blocks.section(`${term?.label ?? `Deleted ${rule.scopeType} (${rule.scopeKey})`} — ${plan?.name ?? plan?.id ?? "Plan unavailable"}`, {
			accessory: elements.button("remove_term", "Remove protection", {
				value: `${key}/${rule.requiredPlanId}`, style: "danger",
				confirm: { title: "Remove protection?", text: "Entries fall back to the next applicable rule. Entries with no other rule become public.", confirm: "Remove", deny: "Cancel" },
			}),
		}));
	}
	return result;
}
