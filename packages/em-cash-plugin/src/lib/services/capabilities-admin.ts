import { blocks, elements, type Block } from "@emdash-cms/blocks";
import { PluginRouteError, type KVAccess } from "emdash";
import { z } from "zod";
import { emailKeyFromMemberSubjectId } from "../email.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { AdminInteraction, BlockResponse } from "../types.js";
import { withMemberWrite } from "../member-tools/member-write.js";
import { grantCompTime } from "./comp-time.js";
import { revokeGrant } from "./grants.js";
import { isCapabilityPlan } from "./named-capabilities.js";
import { freeCapabilities, saveFreeCapabilities, savePlanCapabilities } from "./named-capabilities.js";
import { formatMoney } from "../money.js";

export const compTimeSchema = z.object({
	email: z.string().max(254),
	planId: z.string().min(1).max(128),
	days: z.number().int().min(1).max(3650),
	key: z.string().trim().min(1).max(128),
	reason: z.string().trim().min(1).max(500),
});
const namesSchema = z.union([z.string().max(7000), z.array(z.string().max(64)).max(100)]);
export const entitlementOperationsSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	z.object({ action: z.literal("set-free"), names: namesSchema }),
	z.object({ action: z.literal("set-plan"), planId: z.string().min(1).max(128), names: namesSchema }),
	compTimeSchema.extend({ action: z.literal("comp-time") }),
	z.object({ action: z.literal("revoke-comp"), grantId: z.string().regex(/^comp-[a-f0-9]{64}$/) }),
]);

export async function entitlementOperation(input: {
	repositories: EmCashRepositories;
	kv: KVAccess;
	actor: string;
	payload: z.infer<typeof entitlementOperationsSchema>;
}) {
	const { repositories, kv, actor, payload } = input;
	switch (payload.action) {
		case "list": {
			const plans = (await repositories.rules.listByModel("subscription")).filter(isCapabilityPlan);
			return { free: await freeCapabilities(kv), plans: plans.map(plan => ({ id: plan.id, name: plan.name, scopeType: plan.scopeType, scopeKey: plan.scopeKey, names: plan.namedCapabilities ?? [] })) };
		}
		case "set-free": return { names: await saveFreeCapabilities(kv, payload.names) };
		case "set-plan": return { names: await savePlanCapabilities(repositories, payload.planId, payload.names) };
		case "comp-time": return { grant: await grantCompTime({ repositories, kv, actor, ...payload }) };
		case "revoke-comp": {
			const record = await repositories.entitlements.get(payload.grantId);
			const email = record && emailKeyFromMemberSubjectId(record.subjectId);
			if (!record?.compTime || !email) throw new PluginRouteError("NOT_FOUND", "Complimentary time grant not found.", 404);
			return withMemberWrite(kv, email, async () => {
				const current = await repositories.entitlements.get(record.id);
				if (!current?.compTime) throw new PluginRouteError("NOT_FOUND", "Complimentary time grant not found.", 404);
				if (current.status === "revoked") return { grant: current };
				const result = await revokeGrant({ repositories, id: current.id, actor });
				if (!result.ok) throw new PluginRouteError("CONFLICT", result.error, 409);
				return { grant: result.record };
			});
		}
	}
}

export async function capabilitiesAdminPage(input: {
	repositories: EmCashRepositories;
	kv: KVAccess;
	actor: string;
	interaction: AdminInteraction;
	currency: string;
}): Promise<BlockResponse> {
	const { repositories, kv, actor, interaction } = input;
	const values = interaction.values ?? {};
	let toast: BlockResponse["toast"];
	try {
		if (interaction.type === "form_submit" && interaction.action_id === "set_free_capabilities") {
			await entitlementOperation({ repositories, kv, actor, payload: { action: "set-free", names: String(values.names ?? "") } });
			toast = { type: "success", message: "Free-reader capabilities saved." };
		} else if (interaction.type === "form_submit" && interaction.action_id?.startsWith("set_plan_capabilities:")) {
			await entitlementOperation({ repositories, kv, actor, payload: { action: "set-plan", planId: interaction.action_id.slice("set_plan_capabilities:".length), names: String(values.names ?? "") } });
			toast = { type: "success", message: "Plan capabilities saved." };
		} else if (interaction.type === "form_submit" && interaction.action_id?.startsWith("comp_time:")) {
			const payload = compTimeSchema.parse({
				email: values.email, planId: values.planId, days: Number(values.days),
				reason: values.reason, key: interaction.action_id.slice("comp_time:".length),
			});
			const result = await grantCompTime({ repositories, kv, actor, ...payload });
			toast = { type: "success", message: `Complimentary access reserved from ${result.startsAt?.slice(0, 10)} through ${result.expiresAt?.slice(0, 10)}.` };
		} else if (interaction.type === "block_action" && interaction.action_id === "revoke_comp_time") {
			const payload = entitlementOperationsSchema.parse({ action: "revoke-comp", grantId: interaction.value });
			await entitlementOperation({ repositories, kv, actor, payload });
			toast = { type: "success", message: "Complimentary access revoked." };
		}
	} catch (error) {
		toast = { type: "error", message: error instanceof PluginRouteError ? error.message : "Enter valid capabilities, a plan, an email, a duration and a reason." };
	}
	const plans = (await repositories.rules.listByModel("subscription")).filter(isCapabilityPlan);
	const retryComp = toast?.type === "error" && interaction.action_id?.startsWith("comp_time:");
	const planName = (id: string) => {
		const plan = plans.find(item => item.id === id);
		return plan ? `${plan.name ?? plan.scopeKey} · ${formatMoney(plan.priceUsd, input.currency)}/${plan.interval ?? "month"}` : id;
	};
	const output: Block[] = [
		blocks.header("Named entitlements"),
		blocks.context("Any verified reader gets the free-reader capabilities. Each held membership plan adds its own named capabilities, regardless of which other plans cover the same content."),
		blocks.form({
			blockId: "free_capabilities",
			fields: [elements.textInput("names", "Free-reader capabilities", { multiline: true, initialValue: (await freeCapabilities(kv)).join(", "), placeholder: "archive, courses" })],
			submit: { actionId: "set_free_capabilities", label: "Save free-reader capabilities" },
		}),
	];
	for (const plan of plans) {
		output.push(blocks.form({
			blockId: `plan_capabilities_${plan.id}`,
			fields: [elements.textInput("names", planName(plan.id), { multiline: true, initialValue: (plan.namedCapabilities ?? []).join(", "), placeholder: "archive, courses" })],
			submit: { actionId: "set_plan_capabilities:" + plan.id, label: "Save plan capabilities" },
		}));
	}
	output.push(blocks.header("Complimentary time"));
	if (plans.length) output.push(blocks.form({
		blockId: "comp_time",
		fields: [
			elements.textInput("email", "Member email", { placeholder: "reader@example.com", initialValue: retryComp ? String(values.email ?? "") : "" }),
			elements.select("planId", "Plan", plans.map(plan => ({ label: planName(plan.id), value: plan.id })), { initialValue: retryComp ? String(values.planId ?? "") : plans[0]?.id }),
			elements.numberInput("days", "Days", { min: 1, max: 3650, initialValue: retryComp && Number.isFinite(Number(values.days)) ? Number(values.days) : 30 }),
			elements.textInput("reason", "Reason", { multiline: true, placeholder: "Referral reward", initialValue: retryComp ? String(values.reason ?? "") : "" }),
		],
		submit: { actionId: retryComp ? interaction.action_id! : "comp_time:" + crypto.randomUUID(), label: "Give time" },
	}));
	else output.push(blocks.context("Create a membership plan before granting time."));
	const grants = (await repositories.entitlements.listGrants()).filter(item => item.compTime);
	const nowIso = new Date().toISOString();
	output.push(blocks.table({
		blockId: "comp_time_history", pageActionId: "noop_page", emptyText: "No complimentary time granted.",
		columns: [
			{ key: "email", label: "Member" }, { key: "plan", label: "Plan" }, { key: "starts", label: "Starts" }, { key: "ends", label: "Ends" },
			{ key: "status", label: "Status" }, { key: "reason", label: "Reason" }, { key: "actor", label: "Given by" },
		],
		rows: grants.slice(0, 100).map(grant => ({
			email: emailKeyFromMemberSubjectId(grant.subjectId) ?? "", plan: planName(grant.ruleId ?? ""),
			starts: grant.startsAt ?? grant.createdAt, ends: grant.expiresAt ?? "", reason: grant.note ?? "", actor: grant.grantedBy ?? "",
			status: grant.status === "revoked" ? "Revoked" : grant.expiresAt && grant.expiresAt <= nowIso ? "Ended" : grant.startsAt && grant.startsAt > nowIso ? "Scheduled" : "Active",
		})),
	}));
	for (const grant of grants.filter(grant => grant.status === "active" && grant.expiresAt && grant.expiresAt > nowIso).slice(0, 30)) {
		output.push(blocks.section(`${emailKeyFromMemberSubjectId(grant.subjectId)} · ${planName(grant.ruleId ?? "")} · ${grant.startsAt?.slice(0, 10)} – ${grant.expiresAt?.slice(0, 10)}`, {
			accessory: elements.button("revoke_comp_time", "Revoke", { value: grant.id, style: "danger" }),
		}));
	}
	return { blocks: output, toast };
}
