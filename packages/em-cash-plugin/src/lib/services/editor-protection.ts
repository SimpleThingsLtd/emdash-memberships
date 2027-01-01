import type { PortableTextBlock } from "emdash";
import { PluginRouteError } from "emdash";
import { isPlanTerm, isTermScope } from "../protection-terms.js";
import { governingRules, protectionRuleId } from "../repositories/rules.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { AccessContent, EditorProtection, EditorProtectionChange, EmCashConfig, EntitlementRecord, QuickProtectionChange, ReadPublishedAccessFields, RuleRecord } from "../types.js";
import { blocksForAccess } from "../ui/preview.js";
import { ruleConflict } from "../access-rules.js";
import { isCapabilityPlan } from "./named-capabilities.js";
import { resolveAccess } from "./access.js";
import { applyQuickProtection, quickProtectionState } from "./editor-quick-protection.js";
import { ensureConfiguredRules } from "./plan-seeding.js";
import { protectionCoverage, protectionPreviewNote, searchSafetyDetails } from "./protection-coverage.js";
import { isProtectionPlan, protectionPlanLabel, protectionPlans } from "./protection-plan.js";

export async function editorProtection(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	request: Request;
	entry: AccessContent;
	readFields?: ReadPublishedAccessFields;
	body: PortableTextBlock[];
	protect?: EditorProtectionChange;
	/** The Membership protection field's quick choice for this entry's own rule. */
	quickProtect?: QuickProtectionChange;
}): Promise<EditorProtection> {
	const { repositories, config, entry, body } = input;
	const nowIso = new Date().toISOString();
	await ensureConfiguredRules({ repositories, config, nowIso });
	const terms = entry.terms ?? [];
	if (input.protect) {
		const change = input.protect;
		const term = terms.find((term) => term.taxonomy === change.scope && term.id === change.termId);
		if (isTermScope(change.scope) && !term) {
			throw new PluginRouteError("TERM_CHANGED", "This term is no longer assigned to this entry. Reload the editor.", 409);
		}
		const scopeKey = term?.id ?? (change.scope === "collection" ? entry.collection : entry.contentId);
		await saveProtection(repositories, scopeKey, change, config, nowIso);
	}
	if (input.quickProtect) {
		await applyQuickProtection(repositories, entry.contentId, input.quickProtect, config, nowIso);
	}

	const subscriptions = await repositories.rules.listByModel("subscription");
	const plans = subscriptions.filter(isProtectionPlan);
	const [direct, collection, matching] = await Promise.all([
		repositories.rules.listByScope("content", entry.contentId),
		repositories.rules.listByScope("collection", entry.collection),
		repositories.rules.forTerms(terms),
	]);
	const protections: EditorProtection["protections"] = [];
	for (const saved of [...direct, ...matching, ...collection]) {
		if (!saved.requiredPlanId || saved.scopeType === "site" || saved.scopeType === "path" || saved.scopeType === "term") continue;
		const target = plans.find((item) => item.id === saved.requiredPlanId);
		protections.push({
			scope: saved.scopeType,
			...(isTermScope(saved.scopeType) ? { termId: saved.scopeKey } : {}),
			planId: saved.requiredPlanId,
			planName: target?.name ?? null,
			missingPlan: !target,
		});
	}
	const translation = { entryId: entry.entryId, translationGroup: entry.translationGroup };
	const matches = await repositories.rules.matchingScopeRules(entry.collection, entry.contentId, terms, entry.url, translation);
	const rules = governingRules(matches);
	const rule = rules[0] ?? null;
	const quick = quickProtectionState(direct[0] ?? null, rule, entry.contentId);
	const selected = rule?.requiredPlanId && !rule.requirement ? await protectionPlans(repositories, rules) : [];
	const primaryPlan = selected.find((plan) => plan.id === rule?.requiredPlanId);
	const capability = rule?.requirement?.kind === "capability" ? rule.requirement.name : null;
	const previewPlan = capability ? subscriptions.find(plan => isCapabilityPlan(plan) && plan.namedCapabilities?.includes(capability)) ?? null : selected[0] ?? null;
	const entitled = capability && !previewPlan ? null : sampleEntitlement(rule, previewPlan, entry, nowIso);
	const eligibleReader = (capability && previewPlan) || selected.length > 1 ? `Reader with ${previewPlan?.name ?? previewPlan?.id}`
		: rule?.requiredPlanId ? "Reader with the selected plan" : "Entitled reader";
	const readers: Array<[string, EntitlementRecord[], { freeJoinedAt?: string }?]> = [
		["Anonymous reader", []],
		["Signed-in reader without a covering entitlement", [], { freeJoinedAt: nowIso }],
	];
	if (!rule?.requirement || (capability && entitled)) {
		readers.push([rule?.dripDays ? "New verified member" : eligibleReader, entitled ? [entitled] : [], { freeJoinedAt: nowIso }]);
	}
	if (rule?.dripDays && (entitled || capability)) {
		const joined = new Date(Date.parse(nowIso) - rule.dripDays * 86_400_000).toISOString();
		readers.push([`Verified member after ${rule.dripDays} days`, entitled ? [{ ...entitled, createdAt: joined }] : [], { freeJoinedAt: joined }]);
	}
	const [previews, searchDetails] = await Promise.all([
		Promise.all(readers.map(async ([reader, simulatedEntitlements, simulatedMember]) => {
			const decision = await resolveAccess({
				repositories, config, content: entry, request: input.request,
				requestKind: "browser", simulatedEntitlements, simulatedMember, now: new Date(nowIso), readFields: input.readFields,
			});
			if (!decision.allowed && decision.reason !== "payment_required" && decision.redirectTo) {
				return { reader, body: "redirect" as const, redirectTo: decision.redirectTo, teaser: "" };
			}
			const teaserBlocks = decision.allowed ? [] : blocksForAccess(body, false, decision.rule.previewWords, decision.rule.lockedView);
			const teaser = teaserBlocks.map((block) => (block.children as Array<{ text: string }>)
				.map((child) => child.text).join("")).join("\n");
			return { reader, body: decision.allowed ? "full" as const : teaser ? "teaser" as const : "hidden" as const, teaser };
		})),
		// Fetched once here and handed to `protectionCoverage()` below so an
		// editor-protection-panel load does not repeat the same searchable-
		// fields query that `searchSafetyWarning()` and `searchIndexCoverage()`
		// used to each run on their own (decision 14, docs/DECISIONS.md).
		searchSafetyDetails(entry.collection),
	]);

	return {
		conflict: ruleConflict(matches),
		quick,
		rule: rule ? {
			requirement: rule.requirement,
			scope: rule.scopeType,
			planId: rule.requiredPlanId ?? null,
			planName: primaryPlan?.name ?? null,
			planNames: selected.map((item) => item.name ?? item.id),
		} : null,
		terms: terms.filter(isPlanTerm), protections,
		plans: plans.map((plan) => ({ id: plan.id, label: protectionPlanLabel(plan, config.currency) })),
		previews,
		previewNote: protectionPreviewNote(config.editorCoverage, entry.collection),
		coverage: await protectionCoverage(config.editorCoverage, entry.collection, searchDetails.warning, searchDetails.fields),
		searchWarning: searchDetails.warning,
	};
}

export async function saveProtection(
	repositories: EmCashRepositories,
	scopeKey: string,
	{ scope, planId, expectedPlanId = null }: EditorProtectionChange,
	config: EmCashConfig,
	nowIso: string,
) {
	return repositories.rules.withMutation(async () => {
		const onScope = await repositories.rules.listByScope(scope, scopeKey);
		const existing = onScope.find((rule) => rule.requiredPlanId);
		const currentPlanId = existing?.requiredPlanId ?? null;
		if (currentPlanId === planId) return;
		if (currentPlanId !== expectedPlanId) {
			throw new PluginRouteError("PROTECTION_CHANGED", "This protection has changed. Reload the editor and try again.", 409);
		}
		if (planId === null) {
			if (existing) await repositories.rules.delete(existing.id);
			return;
		}
		const plan = await repositories.rules.get(planId);
		if (!plan || !isProtectionPlan(plan)) {
			throw new PluginRouteError("INVALID_PLAN", "Choose an existing membership plan.", 400);
		}
		const values = {
			...plan, scopeType: scope, scopeKey, requiredPlanId: planId,
			requirement: existing?.requirement, priority: existing?.priority, lockedView: existing?.lockedView,
			free: existing?.free, freeFrom: existing?.freeFrom, freeUntil: existing?.freeUntil, dripDays: existing?.dripDays,
			freeFlagField: existing?.freeFlagField, freeWindow: existing?.freeWindow,
			previewWords: onScope[0]?.previewWords ?? config.defaultPreviewWords,
			createdAt: existing?.createdAt ?? nowIso, updatedAt: nowIso,
		};
		if (existing) {
			await repositories.rules.update(existing.id, values);
			return;
		}
		const id = await protectionRuleId(scope, scopeKey);
		if (!await repositories.rules.createIfAbsent({ ...values, id })) {
			throw new PluginRouteError("PROTECTION_CHANGED", "This protection has changed. Reload the editor and try again.", 409);
		}
	});
}

function sampleEntitlement(
	rule: RuleRecord | null,
	plan: RuleRecord | null,
	entry: AccessContent,
	nowIso: string,
): EntitlementRecord | null {
	if (!rule || (rule.requiredPlanId && !plan)) return null;
	const scope = plan ?? rule;
	const membership = scope.model === "subscription";
	return {
		id: "preview", paymentRef: "grant:preview", subjectType: "member", subjectId: "preview",
		contentId: membership ? "*" : entry.contentId,
		ruleScopeType: scope.scopeType, ruleScopeKey: scope.scopeKey, ruleId: scope.id,
		accessType: membership ? "subscription" : "single", source: "grant", status: "active",
		amountUsd: 0, createdAt: nowIso, expiresAt: null,
	};
}
