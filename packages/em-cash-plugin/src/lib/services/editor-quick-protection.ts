import { PluginRouteError } from "emdash";
import { MAX_TEASER_BLOCKS } from "../access-rules.js";
import { protectionRuleId } from "../repositories/rules.js";
import { isProtectionPlan } from "./protection-plan.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type {
	EmCashConfig,
	QuickAccessChoice,
	QuickProtectionChange,
	QuickProtectionState,
	RuleRecord,
} from "../types.js";

const CHANGED = "This protection has changed. Reload the editor and try again.";

function quickAccessOf(rule: RuleRecord | null): QuickAccessChoice {
	if (!rule) return "none";
	if (rule.requiredPlanId) return "plan";
	if (rule.requirement?.kind === "signed_in") return "signed_in";
	if (rule.free) return "free";
	return "none";
}

function previewBlocksOf(rule: RuleRecord | null): number | null {
	return rule?.lockedView?.kind === "teaser" ? rule.lockedView.blocks : null;
}

function clampBlocks(blocks: number): number {
	return Math.min(Math.max(Math.trunc(blocks), 0), MAX_TEASER_BLOCKS);
}

/**
 * The entry's quick-settings snapshot for the Membership protection field:
 * this entry's own direct rule when it has one, else what it inherits from
 * a sibling translation (task 1's fallback), else "none". `ownDirectRule`
 * is what a save compares against and replaces; a translation's rule is
 * only ever reported here, never written to by another translation's save.
 */
export function quickProtectionState(
	ownDirectRule: RuleRecord | null,
	effectiveRule: RuleRecord | null,
	contentId: string,
): QuickProtectionState {
	const inherited =
		!ownDirectRule && effectiveRule?.scopeType === "content" && effectiveRule.scopeKey !== contentId
			? effectiveRule
			: null;
	const shown = ownDirectRule ?? inherited;
	return {
		access: quickAccessOf(shown),
		planId: shown?.requiredPlanId ?? null,
		previewBlocks: previewBlocksOf(shown),
		maxPreviewBlocks: MAX_TEASER_BLOCKS,
		inheritedFromContentId: inherited?.scopeKey ?? null,
	};
}

async function writeContentRule(
	repositories: EmCashRepositories,
	contentId: string,
	existing: RuleRecord | null,
	values: Omit<RuleRecord, "id">,
): Promise<void> {
	if (existing) {
		await repositories.rules.update(existing.id, values);
		return;
	}
	const id = await protectionRuleId("content", contentId);
	if (!(await repositories.rules.createIfAbsent({ ...values, id } as RuleRecord))) {
		throw new PluginRouteError("PROTECTION_CHANGED", CHANGED, 409);
	}
}

/**
 * Applies the entry editor's quick choice (always free, any signed-in
 * reader, or a plan, plus a teaser length in paragraphs) to this entry's
 * own direct rule, without the editor visiting Access conditions.
 *
 * Always acts on the `content`-scoped rule at exactly `contentId`: it never
 * reads or writes a sibling translation's rule, so an explicit rule on a
 * translation still wins (task 1) and saving here always creates this
 * entry's own explicit rule, which then wins over any inherited one.
 */
export async function applyQuickProtection(
	repositories: EmCashRepositories,
	contentId: string,
	change: QuickProtectionChange,
	config: EmCashConfig,
	nowIso: string,
): Promise<void> {
	return repositories.rules.withMutation(async () => {
		const existing = (await repositories.rules.listByScope("content", contentId))[0] ?? null;
		const current = quickAccessOf(existing);
		const currentPlanId = existing?.requiredPlanId ?? null;
		const currentBlocks = previewBlocksOf(existing);

		if (change.expectedAccess !== undefined && change.expectedAccess !== current) {
			throw new PluginRouteError("PROTECTION_CHANGED", CHANGED, 409);
		}
		if (change.expectedPlanId !== undefined && (change.expectedPlanId ?? null) !== currentPlanId) {
			throw new PluginRouteError("PROTECTION_CHANGED", CHANGED, 409);
		}
		if (change.expectedPreviewBlocks !== undefined && (change.expectedPreviewBlocks ?? null) !== currentBlocks) {
			throw new PluginRouteError("PROTECTION_CHANGED", CHANGED, 409);
		}

		if (change.access === "none") {
			if (existing) await repositories.rules.delete(existing.id);
			return;
		}

		const nextBlocks =
			change.previewBlocks === undefined ? currentBlocks
				: change.previewBlocks === null ? null
					: clampBlocks(change.previewBlocks);
		const lockedView: RuleRecord["lockedView"] =
			nextBlocks === null ? undefined : { kind: "teaser", blocks: nextBlocks };

		if (change.access === "plan") {
			if (!change.planId) throw new PluginRouteError("INVALID_PLAN", "Choose a membership plan.", 400);
			if (current === "plan" && currentPlanId === change.planId && nextBlocks === currentBlocks) return;
			const plan = await repositories.rules.get(change.planId);
			if (!plan || !isProtectionPlan(plan)) {
				throw new PluginRouteError("INVALID_PLAN", "Choose an existing membership plan.", 400);
			}
			// Mirrors `saveProtection`: the scope's rule copies the selected
			// plan's own billing fields, keeping this scope's priority and preview.
			await writeContentRule(repositories, contentId, existing, {
				...plan,
				scopeType: "content",
				scopeKey: contentId,
				requiredPlanId: change.planId,
				requirement: undefined,
				free: undefined,
				priority: existing?.priority,
				lockedView,
				previewWords: existing?.previewWords ?? config.defaultPreviewWords,
				createdAt: existing?.createdAt ?? nowIso,
				updatedAt: nowIso,
			});
			return;
		}

		if (current === change.access && nextBlocks === currentBlocks) return;

		// "Always free" and "any signed-in reader" are not billing models, so
		// switching to either starts from a clean minimal rule rather than
		// carrying over a previous plan's billing-only fields (a Stripe price,
		// a trial, seats). The preview length and priority still carry over.
		const base: Omit<RuleRecord, "id"> = {
			scopeType: "content",
			scopeKey: contentId,
			model: change.access === "signed_in" ? "reader-access" : "per-article",
			priceUsd: change.access === "signed_in" ? 0 : (existing?.priceUsd ?? config.defaultPriceUsd),
			previewMode: "truncate",
			previewWords: change.access === "signed_in" ? 0 : (existing?.previewWords ?? config.defaultPreviewWords),
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			priority: existing?.priority,
			lockedView,
			requiredPlanId: undefined,
			requirement: change.access === "signed_in" ? { kind: "signed_in" } : undefined,
			free: change.access === "free" ? true : undefined,
			createdAt: existing?.createdAt ?? nowIso,
			updatedAt: nowIso,
		};
		await writeContentRule(repositories, contentId, existing, base);
	});
}
