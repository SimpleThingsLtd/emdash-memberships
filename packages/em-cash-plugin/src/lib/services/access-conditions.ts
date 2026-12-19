import { blocks, elements } from "@emdash-cms/blocks";
import { z } from "zod";
import { PluginRouteError, type SchemaAccess, type TaxonomyAccess } from "emdash";
import { requirementLabel, ruleConflict, validPathPattern } from "../access-rules.js";
import { protectionRuleId } from "../repositories/rules.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { AdminInteraction, BlockResponse, EmCashConfig, RuleRecord } from "../types.js";
import { isProtectionPlan, protectionPlanLabel } from "./protection-plan.js";
import { ensureConfiguredRules } from "./plan-seeding.js";
import { selectableAccessFields } from "./published-access-fields.js";
import { isCapabilityPlan } from "./named-capabilities.js";
import { parseReaderPolicy, parseReaderTarget, readerRuleFields, readerRuleTargets } from "./reader-rule-form.js";
import { accessRuleModels } from "../types.js";

const invalid = (message: string): never => { throw new PluginRouteError("INVALID_ACCESS_CONDITIONS", message, 400); };

function instant(value: unknown): string | undefined {
	if (value === "" || value == null) return undefined;
	if (typeof value !== "string" || !z.iso.datetime({ offset: true }).safeParse(value).success || !Number.isFinite(Date.parse(value))) {
		return invalid("Enter an ISO date and time with a timezone, for example 2027-01-01T09:00:00Z.");
	}
	return new Date(value).toISOString();
}

export function parseConditions(values: Record<string, unknown>) {
	const freeFrom = instant(values.freeFrom);
	const freeUntil = instant(values.freeUntil);
	if (Boolean(freeFrom) !== Boolean(freeUntil) || (freeFrom && freeUntil && freeFrom >= freeUntil)) {
		return invalid("Enter both window dates with the end after the start, or clear both.");
	}
	const dripDays = values.dripDays == null || values.dripDays === "" ? undefined : Number(values.dripDays);
	if (dripDays !== undefined && (!Number.isInteger(dripDays) || dripDays < 0 || dripDays > 36500)) {
		return invalid("Drip days must be a whole number between 0 and 36500.");
	}
	const freeFlagField = fieldSlug(values.freeFlagField);
	const dateField = fieldSlug(values.freeDateField);
	const hours = values.freeHours == null || values.freeHours === "" ? undefined
		: typeof values.freeHours === "number" || typeof values.freeHours === "string" ? Number(values.freeHours) : NaN;
	if (hours !== undefined && (!Number.isFinite(hours) || hours <= 0 || hours * 3_600_000 > Number.MAX_SAFE_INTEGER)) {
		return invalid("Enter a positive number of hours for the entry’s free interval.");
	}
	if (Boolean(dateField) !== (hours !== undefined)) {
		return invalid("Choose a date field and enter the number of free hours, or clear both.");
	}
	return {
		free: values.free === "true" || values.free === true, freeFrom, freeUntil, dripDays, freeFlagField,
		freeWindow: dateField && hours !== undefined ? { dateField, hours } : undefined,
	};
}

function fieldSlug(value: unknown): string | undefined {
	if (value == null || value === "") return undefined;
	return typeof value === "string" ? value : invalid("Choose a field from the list.");
}

export async function accessConditionsPage(
	repositories: EmCashRepositories, config: EmCashConfig, interaction: AdminInteraction,
	schema?: SchemaAccess, taxonomies?: TaxonomyAccess,
): Promise<BlockResponse> {
	const now = new Date().toISOString();
	await ensureConfiguredRules({ repositories, config, nowIso: now });
	const rules = repositories.rules;
	const [targets, defaults, subscriptions] = await Promise.all([
		readerRuleTargets(schema, taxonomies), repositories.rules.freeCapabilities(), rules.listByModel("subscription"),
	]);
	const names = [...new Set([...defaults, ...subscriptions.filter(isCapabilityPlan).flatMap(plan => plan.namedCapabilities ?? [])])].sort();
	const action = interaction.action_id ?? "";
	const values = interaction.values ?? {};
	let selectedId = String(values.ruleId ?? "");
	let toast: BlockResponse["toast"];
	if (interaction.type === "form_submit" && action === "create_reader_rule") {
		const target = parseReaderTarget(values, targets);
		const policy = parseReaderPolicy(values, target, names);
		const name = typeof values.name === "string" ? values.name.trim() : "";
		if (!name || name.length > 120) return invalid("Give the rule a name of up to 120 characters.");
		const saved = await rules.withMutation(() => rules.create({
			...target, ...policy, name, model: "reader-access", priceUsd: 0, previewMode: "truncate", previewWords: 0,
			ttlHours: null, freeCount: null, windowDays: null, createdAt: now, updatedAt: now,
		}));
		selectedId = saved.id;
		toast = { type: "success", message: "Reader access rule created." };
	}
	if (interaction.type === "block_action" && action === "remove_reader_rule") {
		await rules.withMutation(async () => {
			const rule = await rules.get(String(interaction.value));
			if (rule?.model !== "reader-access") return invalid("Choose a reader access rule.");
			await rules.delete(rule.id);
		});
		toast = { type: "success", message: "Reader access rule removed." };
	}
	if (interaction.type === "form_submit" && action === "save_conditions") {
		const conditions = parseConditions(values);
		await rules.withMutation(async () => {
			const rule = await rules.get(selectedId);
			if (!rule) return invalid("Choose a saved rule.");
			const policy = parseReaderPolicy(values, rule, names, rule);
			if (rule.scopeType === "path" && !rule.requiredPlanId && !policy.requirement && !conditions.free) {
				return invalid("A public-only path must remain public. Remove it to restore inherited access.");
			}
			if (conditions.dripDays && (policy.requirement ? policy.requirement.kind !== "capability" : rule.model !== "subscription")) {
				return invalid("Days after joining needs a membership or named capability. Set it to zero for sign-in alone.");
			}
			if (conditions.freeFlagField || conditions.freeWindow) {
				const fields = await selectableAccessFields(schema, rule);
				if (conditions.freeFlagField && !fields.some((field) => field.type === "boolean" && field.slug === conditions.freeFlagField)) {
					return invalid("Choose a boolean field available on this rule’s scope.");
				}
				if (conditions.freeWindow && !fields.some((field) => field.type === "datetime" && field.slug === conditions.freeWindow?.dateField)) {
					return invalid("Choose a date field available on this rule’s scope.");
				}
			}
			await rules.update(rule.id, {
				...conditions, ...policy,
				// Forms from before field conditions existed can still save the absolute window.
				freeFlagField: "freeFlagField" in values ? conditions.freeFlagField : rule.freeFlagField,
				freeWindow: "freeDateField" in values || "freeHours" in values ? conditions.freeWindow : rule.freeWindow,
				updatedAt: now,
			});
		});
		toast = { type: "success", message: "Access conditions saved." };
	}
	if (interaction.type === "form_submit" && action === "create_path") {
		const scopeKey = String(values.pattern ?? "").trim();
		if (!validPathPattern(scopeKey)) return invalid("Use a literal path such as /news or a prefix such as /news/**.");
		const planId = String(values.plan ?? "");
		await rules.withMutation(async () => {
			if ((await rules.listByScope("path", scopeKey)).length) return invalid("This path already has a rule. Edit or remove it first.");
			const plan = planId ? await rules.get(planId) : null;
			if (planId && (!plan || !isProtectionPlan(plan))) return invalid("Choose an existing membership plan.");
			const id = await protectionRuleId("path", scopeKey);
			const rule: RuleRecord = {
				id, scopeType: "path", scopeKey,
				model: plan?.model ?? "per-article", priceUsd: plan?.priceUsd ?? config.defaultPriceUsd,
				previewMode: "truncate", previewWords: config.defaultPreviewWords, ttlHours: null, freeCount: null, windowDays: null,
				requiredPlanId: plan?.id, free: !plan, createdAt: now, updatedAt: now,
			};
			if (!await rules.createIfAbsent(rule)) return invalid("This path already has a rule.");
			selectedId = id;
		});
		toast = { type: "success", message: "Path rule created." };
	}
	if (interaction.type === "form_submit" && action === "create_public_entry") {
		const scopeKey = String(values.content ?? "").trim();
		if (!/^[a-z][a-z0-9_-]*\/[a-z0-9][a-z0-9-]*$/.test(scopeKey)) return invalid("Use collection/slug, for example posts/welcome.");
		await rules.withMutation(async () => {
			if ((await rules.listByScope("content", scopeKey)).length) return invalid("This entry already has a rule. Edit its conditions above.");
			const rule = await rules.create({
				scopeType: "content", scopeKey, model: "per-article", free: true,
				priceUsd: config.defaultPriceUsd, previewWords: config.defaultPreviewWords, previewMode: "truncate",
				ttlHours: null, freeCount: null, windowDays: null, createdAt: now, updatedAt: now,
			});
			selectedId = rule.id;
		});
		toast = { type: "success", message: "Public entry override created." };
	}
	if (interaction.type === "block_action" && action === "remove_path") {
		await rules.withMutation(async () => {
			const rule = await rules.get(String(interaction.value));
			if (!rule || rule.scopeType !== "path") return invalid("Choose a path rule.");
			await rules.delete(rule.id);
		});
		toast = { type: "success", message: "Path rule removed." };
	}
	const all = (await Promise.all(accessRuleModels.map(model => rules.listByModel(model)))).flat();
	const plans = all.filter(isProtectionPlan);
	const selected = all.find((rule) => rule.id === selectedId);
	const response: BlockResponse = { toast, blocks: [
		blocks.header("Access conditions"),
		blocks.context("Entry rules win, then the most specific canonical path, assigned terms, collection and site. Higher priority wins within that scope. A public flag or active UTC window on the governing rule opens the entry without using a meter."),
		blocks.section("Existing rules"),
	] };
	if (all.length) {
		response.blocks.push(blocks.form({
			blockId: "choose-access-rule",
			fields: [elements.select("ruleId", "Rule", all.map((rule) => ({ value: rule.id, label: `${rule.scopeType}: ${rule.scopeKey} · ${rule.name ?? rule.model}` })), { initialValue: selected?.id ?? all[0].id })],
			submit: { actionId: "choose_rule", label: "Review conditions" },
		}));
	}
	if (selected) {
		const conflict = ruleConflict(await rules.listByScope(selected.scopeType, selected.scopeKey));
		if (conflict) response.blocks.push(blocks.context(conflict));
		const fields = await selectableAccessFields(schema, selected);
		const choices = (type: "boolean" | "datetime", saved?: string) => {
			const options = fields.filter((field) => field.type === type).map((field) => ({ value: field.slug, label: `${field.label} (${field.slug})` }));
			if (saved && !options.some((option) => option.value === saved)) options.push({ value: saved, label: `${saved} (unavailable)` });
			return [{ value: "", label: "None" }, ...options];
		};
		response.blocks.push(blocks.form({
			// Block Kit initializes form values on mount. Reload the persisted values after each save.
			blockId: `access-conditions-${selected.id}-${selected.updatedAt}`,
			fields: [
				elements.select("ruleId", "Selected rule", [{ value: selected.id, label: `${selected.name ?? requirementLabel(selected)} · ${selected.scopeKey}` }], { initialValue: selected.id }),
				...readerRuleFields(names, selected),
				elements.select("free", "Always free", [{ value: "false", label: "Use normal protection" }, { value: "true", label: "Public" }], { initialValue: String(selected.free === true) }),
				elements.textInput("freeFrom", "Free window starts (ISO time with zone)", { initialValue: selected.freeFrom ?? "", placeholder: "2027-01-01T09:00:00Z" }),
				elements.textInput("freeUntil", "Free window ends (ISO time with zone)", { initialValue: selected.freeUntil ?? "", placeholder: "2027-01-02T09:00:00Z" }),
				elements.select("freeFlagField", "Free when this entry’s field is checked", choices("boolean", selected.freeFlagField), { initialValue: selected.freeFlagField ?? "" }),
				elements.select("freeDateField", "Start each entry’s free interval from", choices("datetime", selected.freeWindow?.dateField), { initialValue: selected.freeWindow?.dateField ?? "" }),
				elements.numberInput("freeHours", "Free interval (hours)", { initialValue: selected.freeWindow?.hours, min: 0 }),
				elements.numberInput("dripDays", "Days after joining (membership or capability)", { initialValue: selected.dripDays, min: 0 }),
			],
			submit: { actionId: "save_conditions", label: "Save conditions" },
		}));
		if (selected.model === "reader-access") response.blocks.push(blocks.actions([
			elements.button("remove_reader_rule", "Remove reader access rule", { value: selected.id, style: "danger", confirm: { title: "Remove reader access rule?", text: "Matching entries will use their next applicable rule.", confirm: "Remove", deny: "Cancel" } }),
		]));
		else if (selected.scopeType === "path") response.blocks.push(blocks.actions([
			elements.button("remove_path", "Remove path rule", { value: selected.id, style: "danger", confirm: { title: "Remove path rule?", text: "Matching entries will use their next applicable rule.", confirm: "Remove", deny: "Cancel" } }),
		]));
	}
	response.blocks.push(blocks.section("Create a reader access rule"), blocks.form({
		blockId: "create-reader-rule",
		fields: [
			elements.textInput("name", "Rule name", { placeholder: "Archive readers" }),
			elements.select("target", "Applies to", targets, { initialValue: "content" }),
			elements.textInput("targetKey", "For one entry or path, enter its collection/slug or URL pattern", { placeholder: "posts/welcome or /news/**" }),
			...readerRuleFields(names),
		],
		submit: { actionId: "create_reader_rule", label: "Create reader access rule" },
	}));
	response.blocks.push(blocks.section("Create a path rule"), blocks.form({
		blockId: "create-path-rule",
		fields: [
			elements.textInput("pattern", "Canonical URL path or prefix", { placeholder: "/news/**" }),
			elements.select("plan", "Access", [{ value: "", label: "Public" }, ...plans.map((plan) => ({ value: plan.id, label: protectionPlanLabel(plan, config.currency) }))], { initialValue: "" }),
		],
		submit: { actionId: "create_path", label: "Create path rule" },
	}), blocks.section("Create a public entry override"), blocks.form({
		blockId: "public-entry",
		fields: [elements.textInput("content", "Entry collection/slug", { placeholder: "posts/welcome" })],
		submit: { actionId: "create_public_entry", label: "Make entry public" },
	}));
	return response;
}
