import { COLLECTION_SLUG_PATTERN } from "../content-locator.js";
import { cleanPlanText, PLAN_DESCRIPTION_MAX_LENGTH, PLAN_NAME_MAX_LENGTH } from "../plan-config.js";
import { sha256Hex } from "../rate-limit.js";
import { findScopeConflict } from "../subscription-plans.js";
import { buildFreePlansPage } from "../ui/free-plans.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { AdminInteraction, BlockResponse, RuleRecord } from "../types.js";
import { findLiveGrant, grantMembership, revokeGrant } from "./grants.js";
import { sessionMemberEmail } from "./membership-requests.js";

/*
 * Joinable free plans (0.7). A free plan is a first-class `RuleRecord` of
 * model `"free"`: its own kind rather than a `subscription` rule with
 * `priceUsd: 0`, because the admin rule form refuses a zero price and
 * enforces Stripe minimums, and a free plan is never billed through Stripe
 * at all. It is created and edited on its own admin page, joined and left
 * through the ordinary owner-grant entitlement shape (`grantMembership`,
 * `revokeGrant`) so the member register, MCP tools and erasure see it
 * exactly as they see any grant, and may itself be marked as needing
 * approval (see `services/membership-requests.ts`).
 */

export const FREE_PLAN_NAME_REQUIRED = "Give the free plan a name.";
export const FREE_PLAN_SCOPE_INVALID = "Choose a site, or a valid collection, for the free plan.";
export const FREE_PLAN_NOT_FOUND = "Free plan not found.";
export const JOIN_SIGN_IN_REQUIRED =
	"Sign in with a verified email link first, then join from the membership page.";
export const JOIN_NOT_FREE = "This is not a free plan.";
export const JOIN_NEEDS_APPROVAL = "This plan needs approval before you can join. Apply from the membership page.";
export const LEAVE_NOT_FOUND = "You do not currently have this free plan to leave.";

export interface FreePlanFormValues {
	scopeType: "site" | "collection";
	scopeKey?: unknown;
	name: unknown;
	description?: unknown;
	requiresApproval?: unknown;
}

function normalizedScopeKey(scopeType: "site" | "collection", scopeKey: unknown): string | null {
	if (scopeType === "site") return "default";
	return typeof scopeKey === "string" && COLLECTION_SLUG_PATTERN.test(scopeKey) ? scopeKey : null;
}

function describeConflict(conflict: RuleRecord): string {
	if (conflict.model === "free") return "a free plan";
	if (conflict.model === "subscription") return "a membership plan";
	return "a rule that is not a membership";
}

export type FreePlanResult = { ok: true; rule: RuleRecord } | { ok: false; error: string };

/** Admin only: creates a free plan. */
export async function createFreePlan(input: {
	repositories: EmCashRepositories;
	values: FreePlanFormValues;
	now?: Date;
}): Promise<FreePlanResult> {
	const nowIso = (input.now ?? new Date()).toISOString();
	const scopeKey = normalizedScopeKey(input.values.scopeType, input.values.scopeKey);
	if (!scopeKey) return { ok: false, error: FREE_PLAN_SCOPE_INVALID };
	const name = cleanPlanText(input.values.name, PLAN_NAME_MAX_LENGTH);
	if (!name) return { ok: false, error: FREE_PLAN_NAME_REQUIRED };
	const description = cleanPlanText(input.values.description, PLAN_DESCRIPTION_MAX_LENGTH);
	const onScope = await input.repositories.rules.listByScope(input.values.scopeType, scopeKey);
	const conflict = findScopeConflict({ model: "free", scopeType: input.values.scopeType }, onScope);
	if (conflict) {
		return {
			ok: false,
			error: `Cannot save. This scope already has ${describeConflict(conflict)}. Choose a different scope, or edit the existing plan.`,
		};
	}
	const rule = await input.repositories.rules.create({
		scopeType: input.values.scopeType,
		scopeKey,
		model: "free",
		name,
		...(description ? { description } : {}),
		requiresApproval: input.values.requiresApproval === true,
		priceUsd: 0,
		previewMode: "truncate",
		previewWords: 0,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: nowIso,
		updatedAt: nowIso,
	});
	return { ok: true, rule };
}

/** Admin only: renames, describes or changes the approval requirement of an existing free plan. Its scope cannot be changed here. */
export async function updateFreePlan(input: {
	repositories: EmCashRepositories;
	id: unknown;
	values: Pick<FreePlanFormValues, "name" | "description" | "requiresApproval">;
	now?: Date;
}): Promise<FreePlanResult> {
	const existing = typeof input.id === "string" && input.id ? await input.repositories.rules.get(input.id) : null;
	if (!existing || existing.model !== "free") return { ok: false, error: FREE_PLAN_NOT_FOUND };
	const name = cleanPlanText(input.values.name, PLAN_NAME_MAX_LENGTH);
	if (!name) return { ok: false, error: FREE_PLAN_NAME_REQUIRED };
	const description = cleanPlanText(input.values.description, PLAN_DESCRIPTION_MAX_LENGTH);
	const rule = await input.repositories.rules.update(existing.id, {
		name,
		description,
		requiresApproval: input.values.requiresApproval === true ? true : undefined,
		updatedAt: (input.now ?? new Date()).toISOString(),
	});
	if (!rule) return { ok: false, error: FREE_PLAN_NOT_FOUND };
	return { ok: true, rule };
}

/** Admin only: deletes a free plan. Readers who already joined keep their grant; the plan just stops being offered. */
export async function deleteFreePlan(input: {
	repositories: EmCashRepositories;
	id: unknown;
}): Promise<{ ok: true } | { ok: false; error: string }> {
	const existing = typeof input.id === "string" && input.id ? await input.repositories.rules.get(input.id) : null;
	if (!existing || existing.model !== "free") return { ok: false, error: FREE_PLAN_NOT_FOUND };
	await input.repositories.rules.delete(existing.id);
	return { ok: true };
}

export type JoinResult = { ok: true; message: string } | { ok: false; error: string };

/**
 * The deterministic grant ID for a reader joining a free plan themselves,
 * keyed by reader and rule: two clicks (or two tabs) racing to join at once
 * resolve to the same grant instead of creating two, and leaving and
 * rejoining reuses the same row rather than being stuck behind it forever
 * (see `writeGrant`'s revival of a revoked record at this ID). Approving a
 * pending application for the same free plan (`services/membership-requests.ts`)
 * grants under this same ID, so an approval is indistinguishable from a
 * direct join once granted, and can be left the same way.
 */
export async function freeJoinGrantId(email: string, ruleId: string): Promise<string> {
	return "free-join:" + (await sha256Hex(`${email}\u0000${ruleId}`));
}

/**
 * A verified reader joins a free plan in one click, written through the
 * ordinary grant path (`grantMembership`) so the member register, MCP
 * tools and erasure see it exactly as any owner grant.
 */
export async function joinFreePlan(input: {
	repositories: EmCashRepositories;
	request: Request;
	ruleId: unknown;
	now?: Date;
}): Promise<JoinResult> {
	const now = input.now ?? new Date();
	const email = await sessionMemberEmail(input.repositories, input.request, now);
	if (!email) return { ok: false, error: JOIN_SIGN_IN_REQUIRED };
	const rule = typeof input.ruleId === "string" && input.ruleId ? await input.repositories.rules.get(input.ruleId) : null;
	if (!rule || rule.model !== "free") return { ok: false, error: JOIN_NOT_FREE };
	if (rule.requiresApproval) return { ok: false, error: JOIN_NEEDS_APPROVAL };
	const id = await freeJoinGrantId(email, rule.id);
	const result = await grantMembership({ repositories: input.repositories, email, ruleId: rule.id, grantedBy: null, id, now });
	if (!result.ok) return { ok: false, error: result.error };
	return {
		ok: true,
		message: result.updated && !result.revived ? "You already have this plan." : "You have joined this plan.",
	};
}

/** A verified reader leaves a free plan they joined themselves. */
export async function leaveFreePlan(input: {
	repositories: EmCashRepositories;
	request: Request;
	ruleId: unknown;
	now?: Date;
}): Promise<{ ok: true } | { ok: false; error: string }> {
	const now = input.now ?? new Date();
	const email = await sessionMemberEmail(input.repositories, input.request, now);
	if (!email) return { ok: false, error: JOIN_SIGN_IN_REQUIRED };
	const rule = typeof input.ruleId === "string" && input.ruleId ? await input.repositories.rules.get(input.ruleId) : null;
	if (!rule || rule.model !== "free") return { ok: false, error: JOIN_NOT_FREE };
	const grant = await findLiveGrant({ repositories: input.repositories, email, ruleId: rule.id, now });
	// Only a plan the reader joined themselves may be left this way. An
	// administrator's hand-given grant (`grantedBy` set) is revoked, not left.
	if (!grant || (grant.grantedBy ?? null) !== null) return { ok: false, error: LEAVE_NOT_FOUND };
	const result = await revokeGrant({ repositories: input.repositories, id: grant.id, actor: null, now });
	if (!result.ok) return { ok: false, error: result.error };
	return { ok: true };
}

/**
 * The `/free-plans` admin page. Only an administrator reaches it (checked
 * by the caller, as the other dedicated admin pages are).
 */
export async function freePlansAdminPage(
	repositories: EmCashRepositories,
	ui: AdminInteraction,
): Promise<BlockResponse> {
	let toast: BlockResponse["toast"];
	let editingId: string | null =
		ui.type === "block_action" && ui.action_id === "free_plan_edit" && typeof ui.value === "string"
			? ui.value
			: null;
	if (ui.type === "form_submit" && ui.action_id === "free_plan_create") {
		const result = await createFreePlan({
			repositories,
			values: {
				scopeType: ui.values?.scopeType === "collection" ? "collection" : "site",
				scopeKey: ui.values?.scopeKey,
				name: ui.values?.name,
				description: ui.values?.description,
				requiresApproval: ui.values?.requiresApproval,
			},
		});
		toast = result.ok
			? { type: "success", message: "Free plan created." }
			: { type: "error", message: result.error };
	}
	if (ui.type === "form_submit" && ui.action_id?.startsWith("free_plan_update:")) {
		const id = ui.action_id.slice("free_plan_update:".length);
		const result = await updateFreePlan({
			repositories,
			id,
			values: { name: ui.values?.name, description: ui.values?.description, requiresApproval: ui.values?.requiresApproval },
		});
		toast = result.ok
			? { type: "success", message: "Free plan saved." }
			: { type: "error", message: result.error };
		if (result.ok) editingId = null;
	}
	if (ui.type === "block_action" && ui.action_id === "free_plan_delete" && typeof ui.value === "string") {
		const result = await deleteFreePlan({ repositories, id: ui.value });
		toast = result.ok
			? { type: "success", message: "Free plan deleted." }
			: { type: "error", message: result.error };
	}
	const freePlans = await repositories.rules.listByModel("free");
	const editing = editingId ? (freePlans.find((plan) => plan.id === editingId) ?? null) : null;
	return buildFreePlansPage({ plans: freePlans, editing, toast });
}
