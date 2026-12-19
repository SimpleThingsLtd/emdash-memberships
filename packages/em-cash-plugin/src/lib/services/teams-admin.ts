import type { KVAccess } from "emdash";
import { blocks, elements, type Block } from "@emdash-cms/blocks";
import { z } from "zod";
import type { AdminInteraction, BlockResponse, EmCashConfig } from "../types.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { isSubscriptionRule } from "../subscription-plans.js";
import { createComplimentaryTeam, revokeComplimentaryTeam, staffTeamAction, updateComplimentaryTeam, type TeamActionInput, type TeamNotice } from "./teams.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";

const teamId = z.string().min(1).max(128);
const email = z.string().trim().min(1).max(254);
const configuration = z.object({
	name: z.string().trim().min(1).max(80),
	domain: z.string().trim().max(253).nullable().optional(),
});
const complimentary = configuration.extend({ ownerEmail: email, seats: z.number().int().min(1).max(1000) });
export const teamActionSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	z.object({ action: z.enum(["invite", "remove"]), teamId, email }),
	z.object({ action: z.literal("rotate"), teamId }),
	z.object({ action: z.literal("join"), teamId, token: z.string().max(128).optional() }),
	z.object({ action: z.literal("resize"), teamId, quantity: z.number().int().min(1).max(500) }),
	configuration.extend({ action: z.literal("configure"), teamId }),
	z.object({ action: z.literal("role"), teamId, email, role: z.enum(["admin", "member"]) }),
]);

export const teamStaffSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	complimentary.extend({ action: z.literal("create-comp"), planId: teamId, key: z.string().trim().min(1).max(128) }),
	complimentary.extend({ action: z.literal("update-comp"), teamId }),
	z.object({ action: z.literal("revoke-comp"), teamId }),
	z.object({ action: z.enum(["invite", "remove"]), teamId, email }),
	z.object({ action: z.literal("rotate"), teamId }),
	configuration.extend({ action: z.literal("configure"), teamId }),
	z.object({ action: z.literal("role"), teamId, email, role: z.enum(["admin", "member"]) }),
]);

interface StaffRuntime {
	repositories: EmCashRepositories;
	kv: KVAccess;
	config: EmCashConfig;
	actor: string;
	notice?: (notice: TeamNotice) => Promise<void>;
	emails?: MembershipEmailRuntime;
	withMemberWrite?: TeamActionInput["withMemberWrite"];
}

export async function staffTeamOperation(input: StaffRuntime & { payload: z.infer<typeof teamStaffSchema> }) {
	const { payload } = input;
	switch (payload.action) {
		case "create-comp": return createComplimentaryTeam({ ...input, ...payload });
		case "update-comp": return updateComplimentaryTeam({ ...input, ...payload });
		case "revoke-comp": return revokeComplimentaryTeam(input.repositories, payload.teamId);
		default: return staffTeamAction({ ...input, payload });
	}
}

export async function teamsAdminPage(input: StaffRuntime & { interaction: AdminInteraction }): Promise<BlockResponse> {
	const { repositories, interaction } = input;
	const values = interaction.values ?? {};
	let toast: BlockResponse["toast"];
	let selected: string | null = null;
	let linkToken: string | undefined;
	try {
		if (interaction.type === "block_action" && interaction.action_id === "open_team" && typeof interaction.value === "string") selected = interaction.value;
		if (interaction.type === "form_submit" && interaction.action_id?.startsWith("team_create:")) {
			const payload = teamStaffSchema.parse({
				action: "create-comp", ownerEmail: values.ownerEmail, planId: values.planId, name: values.name,
				seats: Number(values.seats), domain: values.domain ?? "", key: interaction.action_id.slice("team_create:".length),
			});
			const result = await staffTeamOperation({ ...input, payload });
			if ("error" in result && result.error) toast = { type: "error", message: result.error };
			else if ("team" in result && result.team) {
				selected = result.team.id;
				toast = { type: "success", message: "Complimentary team created." };
			}
		} else if (interaction.type === "form_submit" && interaction.action_id?.startsWith("team_update:")) {
			const payload = teamStaffSchema.parse({
				action: "update-comp", teamId: selected = interaction.action_id.slice("team_update:".length), ownerEmail: values.ownerEmail, name: values.name, domain: values.domain ?? "", seats: Number(values.seats),
			});
			const result = await staffTeamOperation({ ...input, payload });
			toast = "error" in result && result.error ? { type: "error", message: result.error } : { type: "success", message: "Team updated." };
		} else if (interaction.type === "form_submit" && interaction.action_id?.startsWith("team_configure:")) {
			const payload = teamStaffSchema.parse({ action: "configure", teamId: selected = interaction.action_id.slice("team_configure:".length), name: values.name, domain: values.domain ?? "" });
			const result = await staffTeamOperation({ ...input, payload });
			toast = "error" in result && result.error ? { type: "error", message: result.error } : { type: "success", message: "Team updated." };
		} else if (interaction.type === "form_submit" && interaction.action_id?.startsWith("team_roster:")) {
			const payload = teamStaffSchema.parse({ action: values.operation, teamId: selected = interaction.action_id.slice("team_roster:".length), email: values.email, role: values.role });
			const result = await staffTeamOperation({ ...input, payload });
			toast = "error" in result && result.error ? { type: "error", message: result.error } : { type: "success", message: "Roster updated." };
		} else if (interaction.type === "block_action" && ["team_rotate", "team_revoke"].includes(interaction.action_id ?? "")) {
			selected = String(interaction.value ?? "");
			const payload = teamStaffSchema.parse({ action: interaction.action_id === "team_rotate" ? "rotate" : "revoke-comp", teamId: selected });
			const result = await staffTeamOperation({ ...input, payload });
			if ("token" in result && typeof result.token === "string") linkToken = result.token;
			toast = "error" in result && result.error ? { type: "error", message: result.error } : { type: "success", message: "Team updated." };
		}
	} catch (error) {
		toast = { type: "error", message: error instanceof Error && error.name !== "ZodError" ? error.message : "Enter valid team details." };
	}
	const listing = await staffTeamAction({ ...input, payload: { action: "list" } });
	const teams = "teams" in listing ? listing.teams ?? [] : [];
	const plans = (await repositories.rules.listByModel("subscription")).filter(plan => !plan.requiredPlanId && isSubscriptionRule(plan));
	const planName = (id: string) => plans.find(plan => plan.id === id)?.name ?? id;
	const output: Block[] = [blocks.header("Teams")];
	output.push(blocks.table({
		blockId: "teams_list", pageActionId: "noop_page", emptyText: "No teams yet.",
		columns: [
			{ key: "name", label: "Team" }, { key: "owner", label: "Owner" }, { key: "plan", label: "Plan" },
			{ key: "seats", label: "Seats used" }, { key: "billing", label: "Billing" }, { key: "status", label: "Status" },
		],
		rows: teams.slice(0, 100).map(team => ({
			name: team.name, owner: team.ownerEmail ?? "", plan: planName(team.ruleId),
			seats: `${team.usedSeats}/${team.seats}`, billing: team.complimentary ? "Complimentary" : "Recurring",
			status: team.status,
		})),
	}));
	for (const team of teams.slice(0, 100)) output.push(blocks.section(`${team.name} · ${team.ownerEmail}`, {
		accessory: elements.button("open_team", "Manage", { value: team.id }),
	}));
	const current = teams.find(team => team.id === selected);
	if (current) {
		output.push(blocks.header(current.name));
		output.push(blocks.context(`${planName(current.ruleId)} · ${current.usedSeats} of ${current.seats} seats · ${current.complimentary ? "No Stripe billing" : "Billed by the team owner"}`));
		output.push(blocks.form({
			blockId: "team_configuration",
			fields: [
				...(current.complimentary ? [
					elements.textInput("ownerEmail", "Owner email", { initialValue: current.ownerEmail ?? "" }),
					elements.numberInput("seats", "Seat cap", { min: 1, max: 1000, initialValue: current.seats }),
				] : []),
				elements.textInput("name", "Team name", { initialValue: current.name }),
				elements.textInput("domain", "Verified join domain", { initialValue: current.domain ?? "" }),
			],
			submit: { actionId: (current.complimentary ? "team_update:" : "team_configure:") + current.id, label: "Save team" },
		}));
		output.push(blocks.table({
			blockId: "team_roster_table", pageActionId: "noop_page", emptyText: "No additional seats.",
			columns: [{ key: "email", label: "Email" }, { key: "role", label: "Role" }, { key: "status", label: "Status" }],
			rows: [{ email: current.ownerEmail ?? "", role: "Owner", status: "Active" },
				...(current.members ?? []).map(email => ({ email, role: current.admins?.includes(email) ? "Administrator" : "Member", status: "Active" })),
				...(current.invites ?? []).map(email => ({ email, role: current.admins?.includes(email) ? "Administrator" : "Member", status: "Invited" }))],
		}));
		output.push(blocks.form({
			blockId: "team_roster_form",
			fields: [
				elements.textInput("email", "Seat email"),
				elements.select("operation", "Action", [
					{ label: "Invite", value: "invite" }, { label: "Remove", value: "remove" }, { label: "Set role", value: "role" },
				], { initialValue: "invite" }),
				elements.select("role", "Role", [{ label: "Member", value: "member" }, { label: "Administrator", value: "admin" }], { initialValue: "member" }),
			],
			submit: { actionId: "team_roster:" + current.id, label: "Apply roster change" },
		}));
		output.push(blocks.section("Join links", { accessory: elements.button("team_rotate", "Rotate join link", { value: current.id }) }));
		if (linkToken) output.push(blocks.context(`${input.config.signInPath}?team=${encodeURIComponent(current.id)}&join=${encodeURIComponent(linkToken)}`));
		if (current.complimentary) output.push(blocks.section("End complimentary roster", { accessory: elements.button("team_revoke", "Revoke team", {
			value: current.id, style: "danger", confirm: { title: "Revoke complimentary team?", text: "Every seat loses this team's access. Independent memberships are kept.", confirm: "Revoke", deny: "Cancel", style: "danger" },
		}) }));
	}
	output.push(blocks.header("Create complimentary team"));
	if (plans.length) {
		const retry = toast?.type === "error" && interaction.action_id?.startsWith("team_create:");
		output.push(blocks.form({
			blockId: "create_comp_team",
			fields: [
				elements.textInput("name", "Team name", { initialValue: retry ? String(values.name ?? "") : "" }),
				elements.textInput("ownerEmail", "Owner email", { initialValue: retry ? String(values.ownerEmail ?? "") : "" }),
				elements.select("planId", "Membership plan", plans.map(plan => ({ label: plan.name ?? plan.scopeKey, value: plan.id })), { initialValue: retry ? String(values.planId ?? "") : plans[0]?.id }),
				elements.numberInput("seats", "Seat cap (including owner)", { initialValue: retry ? Number(values.seats) : 5, min: 1, max: 1000 }),
				elements.textInput("domain", "Verified join domain (optional)", { initialValue: retry ? String(values.domain ?? "") : "" }),
			],
			submit: { actionId: retry ? interaction.action_id! : "team_create:" + crypto.randomUUID(), label: "Create team" },
		}));
	} else output.push(blocks.context("Create a membership plan to give complimentary team access."));
	return { blocks: output, toast };
}
