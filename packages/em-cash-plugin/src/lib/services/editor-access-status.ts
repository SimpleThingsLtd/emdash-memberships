import { publicAccess, requirementLabel } from "../access-rules.js";
import { formatMoney } from "../money.js";
import { ensureConfiguredRules } from "./plan-seeding.js";
import { protectionPlans } from "./protection-plan.js";
import { isTermScope } from "../protection-terms.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type {
	EditorAccessStatusAction,
	EditorAccessStatusRouteOutput,
	EmCashConfig,
	RuleRecord,
	ProtectionTerm,
	ReadPublishedAccessFields,
} from "../types.js";

function formatModelLabel(rule: RuleRecord): string {
	switch (rule.model) {
		case "reader-access": return requirementLabel(rule);
		case "per-article":
			return "Per-article unlock";
		case "per-article-expiring":
			return `Expiring unlock${rule.ttlHours ? ` (${rule.ttlHours}h)` : ""}`;
		case "day-pass":
			return "24-hour pass";
		case "metered-free":
			return `Metered free (${rule.freeCount ?? 0} free in ${rule.windowDays ?? 0} days)`;
		case "subscription":
			return rule.interval === "year" ? "Yearly membership" : "Monthly membership";
		case "free":
			return "Free membership";
	}
}

function buildRulesHref(input?: {
	scopeType?: "site" | "collection" | "content" | null;
	editRuleId?: string;
	draftValues?: Partial<{
		scopeType: "site" | "collection" | "content";
		scopeKey: string;
		model: RuleRecord["model"];
		priceUsd: number;
		previewWords: number;
		ttlHours: number | null;
		freeCount: number | null;
		windowDays: number | null;
	}>;
}): string {
	const url = new URL("/_emdash/admin/plugins/em-cash/status", "https://em.cash");
	if (input?.scopeType) {
		url.searchParams.set("rule_scope", input.scopeType);
	}
	if (input?.editRuleId) {
		url.searchParams.set("edit_rule", input.editRuleId);
	}
	if (input?.draftValues) {
		const entries = Object.entries(input.draftValues) as Array<[string, unknown]>;
		for (const [key, value] of entries) {
			if (value === null || value === undefined || value === "") continue;
			url.searchParams.set(`draft_${key}`, String(value));
		}
	}
	return `${url.pathname}${url.search}`;
}

function buildPrefilledOverrideHref(input: {
	contentId: string;
	rule: RuleRecord | null;
	config: EmCashConfig;
}): string {
	return buildRulesHref({
		scopeType: "content",
		draftValues: {
			scopeType: "content",
			scopeKey: input.contentId,
			model: input.rule?.model ?? input.config.defaultModel,
			priceUsd: input.rule?.priceUsd ?? input.config.defaultPriceUsd,
			previewWords: input.rule?.previewWords ?? input.config.defaultPreviewWords,
			ttlHours: input.rule?.ttlHours ?? input.config.defaultTtlHours,
			freeCount: input.rule?.freeCount ?? input.config.defaultFreeCount,
			windowDays: input.rule?.windowDays ?? input.config.defaultWindowDays,
		},
	});
}

function primaryAction(
	label: string,
	description: string,
	rulesHref: string,
): EditorAccessStatusAction {
	return {
		label,
		description,
		rulesHref,
		tone: "primary",
	};
}

function secondaryAction(
	label: string,
	description: string,
	rulesHref: string,
): EditorAccessStatusAction {
	return {
		label,
		description,
		rulesHref,
		tone: "secondary",
	};
}

export async function resolveEditorAccessStatus(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	collection: string;
	slug: string;
	title: string;
	terms?: ProtectionTerm<string>[];
	url?: string;
	readFields?: ReadPublishedAccessFields;
	/** The entry's database ID and translation group, when known, so a rule
	 * with no match on this exact entry can fall back to a sibling
	 * translation's direct rule (task 1). Older callers that send only a
	 * slug omit these and see exactly the previous behaviour. */
	entryId?: string;
	translationGroup?: string | null;
}): Promise<EditorAccessStatusRouteOutput> {
	const nowIso = new Date().toISOString();
	await ensureConfiguredRules({ repositories: input.repositories, config: input.config, nowIso });

	const contentId = `${input.collection}/${input.slug}`;
	const translation = input.entryId ? { entryId: input.entryId, translationGroup: input.translationGroup } : undefined;
	const [directRule, termRules, collectionRule, siteRule] = await Promise.all([
		input.repositories.rules.findByScope("content", contentId),
		input.repositories.rules.forTerms(input.terms ?? []),
		input.repositories.rules.findByScope("collection", input.collection),
		input.repositories.rules.findByScope("site", "default"),
	]);
	const resolvedRules = await input.repositories.rules.resolveScopeForContent(input.collection, contentId, input.terms, input.url, translation);
	const open = await publicAccess(resolvedRules, new Date(nowIso), input.readFields);
	const effectiveRule = open?.rule ?? resolvedRules[0] ?? null;
	const translationRule = !directRule && effectiveRule?.scopeType === "content" && effectiveRule.scopeKey !== contentId
		? effectiveRule
		: null;
	if (open) {
		const openRule = open.rule;
		return {
			contentId, collection: input.collection, slug: input.slug, title: input.title,
			state: "free", effectiveScopeType: openRule.scopeType, effectiveRule: openRule, directRule, collectionRule, siteRule,
			statusLabel: "Free to read", sourceLabel: `${openRule.scopeType}: ${openRule.scopeKey}`, priceLabel: "No charge",
			modelLabel: open.reason === "free_window" ? "Free window" : "Public override",
			summary: "Readers can open this entry without paying.",
			detail: open.reason === "free_window"
				? `This free window ends at ${open.until}.${open.field ? ` The window starts at this entry’s ${open.field}.` : ""}`
				: open.field ? `This entry’s published ${open.field} flag is on.` : "The selected rule explicitly allows public access.",
			actions: [primaryAction("Manage access conditions", "Review the dates and public flag.", "/_emdash/admin/plugins/em-cash/access-conditions")],
		};
	}

	if (!effectiveRule) {
		return {
			contentId,
			collection: input.collection,
			slug: input.slug,
			title: input.title,
			state: "free",
			effectiveScopeType: null,
			effectiveRule: null,
			directRule,
			collectionRule,
			siteRule,
			statusLabel: "Free to read",
			sourceLabel: "No EmDash Memberships rule applies",
			priceLabel: "No charge",
			modelLabel: "Open access",
			summary: "Readers can open this post without paying.",
			detail:
				"No entry, tag, category, collection or site-wide rule covers this post.",
			actions: [
				primaryAction(
					"Charge for this post",
					"Open a prefilled article rule draft so you can set a price for just this post without changing the rest of the site.",
					buildPrefilledOverrideHref({
						contentId,
						rule: null,
						config: input.config,
					}),
				),
				secondaryAction(
					"Open all EmDash Memberships rules",
					"Review collection and site-level pricing if you want a broader paywall instead of a one-post override.",
					buildRulesHref(),
				),
			],
		};
	}

	const states = { content: "direct", tag: "inherited_term", category: "inherited_term", term: "inherited_term", collection: "inherited_collection", site: "inherited_site", path: "inherited_path" } as const;
	const effectiveState = translationRule ? "inherited_translation" : states[effectiveRule.scopeType];
	if (effectiveRule.requirement) {
		const label = requirementLabel(effectiveRule);
		const view = effectiveRule.lockedView;
		return {
			contentId, collection: input.collection, slug: input.slug, title: input.title,
			state: effectiveState, effectiveScopeType: effectiveRule.scopeType,
			effectiveRule, directRule, collectionRule, siteRule,
			statusLabel: label, sourceLabel: `${effectiveRule.scopeType} · ${effectiveRule.scopeKey}`, priceLabel: "Account access",
			modelLabel: label, summary: `${label} is required to read this entry.`,
			detail: view?.kind === "redirect" ? `Refused readers are sent to ${view.to}.` : view?.kind === "teaser"
				? `Refused readers see up to ${view.blocks} teaser blocks.` : `Refused readers see up to ${effectiveRule.previewWords} preview words.`,
			actions: [primaryAction("Manage access conditions", "Review the reader requirement, priority and locked view.", "/_emdash/admin/plugins/em-cash/access-conditions")],
		};
	}

	if (effectiveRule.requiredPlanId) {
		const fromTerm = isTermScope(effectiveRule.scopeType);
		const plans = await protectionPlans(input.repositories, resolvedRules);
		const planNames = plans.map((plan) => plan.name ?? plan.id).join(" or ");
		const priceLabel = plans.map((plan) =>
			`${formatMoney(plan.priceUsd, input.config.currency)} a ${plan.interval ?? "month"}`
		).join(" or ") || "Unavailable";
		const sources = termRules.map((rule) => {
			const term = input.terms?.find((term) => term.taxonomy === rule.scopeType && term.id === rule.scopeKey);
			return `${rule.scopeType} “${term?.label ?? rule.scopeKey}”`;
		});
		const sourceLabel = fromTerm ? `Inherited from ${sources.join(", ")}`
			: translationRule ? `Inherited from its translation at ${translationRule.scopeKey}`
			: effectiveRule.scopeType === "path" ? `Path rule ${effectiveRule.scopeKey}` : effectiveRule.scopeType === "content" ? "Article editor protection" : "Collection editor protection";
		return {
			contentId, collection: input.collection, slug: input.slug, title: input.title,
			state: effectiveState,
			effectiveScopeType: effectiveRule.scopeType,
			effectiveRule, directRule, collectionRule, siteRule,
			statusLabel: plans.length ? "Membership protection" : "Plan unavailable",
			sourceLabel,
			priceLabel,
			modelLabel: "Membership plan",
			summary: plans.length ? `${planNames} opens this entry alongside existing covering entitlements.`
				: "Existing covering entitlements still open this entry.",
			detail: effectiveRule.dripDays ? `Verified members gain access after ${effectiveRule.dripDays} days. Existing exact purchases continue to work.` : "Use Membership protection or Access conditions to change or remove this rule.",
			actions: [],
		};
	}

	const priceLabel =
		effectiveRule.model === "metered-free"
			? "Starts free"
			: effectiveRule.model === "subscription"
				? `${formatMoney(effectiveRule.priceUsd, input.config.currency)} a ${effectiveRule.interval ?? "month"}`
				: formatMoney(effectiveRule.priceUsd, input.config.currency);
	const modelLabel = effectiveRule.dripDays ? `${formatModelLabel(effectiveRule)} · verified members after ${effectiveRule.dripDays} days` : formatModelLabel(effectiveRule);

	if (translationRule) {
		return {
			contentId,
			collection: input.collection,
			slug: input.slug,
			title: input.title,
			state: "inherited_translation",
			effectiveScopeType: "content",
			effectiveRule, directRule, collectionRule, siteRule,
			statusLabel: "Inherited from a translation",
			sourceLabel: `Direct rule on ${translationRule.scopeKey}`,
			priceLabel,
			modelLabel,
			summary: `Readers pay ${priceLabel.toLowerCase()} because this post's translation at ${translationRule.scopeKey} has its own price.`,
			detail: "A reader who bought or unlocked that translation can also open this one. Setting a price here overrides it for this post only.",
			actions: [
				primaryAction(
					"Set a different price for this post",
					"Start from the translation's pricing, then adjust it just for this post if needed.",
					buildPrefilledOverrideHref({
						contentId,
						rule: effectiveRule,
						config: input.config,
					}),
				),
				secondaryAction(
					"Edit the translation's price",
					"Open the translation's own rule if you want both posts to change together.",
					buildRulesHref({
						scopeType: "content",
						editRuleId: translationRule.id,
					}),
				),
			],
		};
	}

	if (directRule) {
		const hasBroaderFallback = Boolean(termRules.length || collectionRule || siteRule);
		return {
			contentId,
			collection: input.collection,
			slug: input.slug,
			title: input.title,
			state: "direct",
			effectiveScopeType: "content",
			effectiveRule,
			directRule,
			collectionRule,
			siteRule,
			statusLabel: "Paid for this post",
			sourceLabel: "Direct article rule",
			priceLabel,
			modelLabel,
			summary: `Readers pay ${priceLabel.toLowerCase()} for this post.`,
			detail: hasBroaderFallback
				? "This price is set on this post only, so it overrides the broader access rule."
				: "This price is set on this post only. No broader rule is changing it.",
			actions: [
				primaryAction(
					"Edit this post price",
					"Open the exact post rule so you can change the price, access model, or preview without hunting through the full list.",
					buildRulesHref({
						scopeType: "content",
						editRuleId: directRule.id,
					}),
				),
				secondaryAction(
					hasBroaderFallback ? "Use the inherited price again" : "Make this post free again",
					hasBroaderFallback
						? "Open the post rule, then delete it there to fall back to the broader access rule."
						: "Open the post rule, then delete it there to remove pricing from this post.",
					buildRulesHref({
						scopeType: "content",
						editRuleId: directRule.id,
					}),
				),
			],
		};
	}

	if (collectionRule) {
		return {
			contentId,
			collection: input.collection,
			slug: input.slug,
			title: input.title,
			state: "inherited_collection",
			effectiveScopeType: "collection",
			effectiveRule,
			directRule,
			collectionRule,
			siteRule,
			statusLabel: "Inherited from collection",
			sourceLabel: `${input.collection} collection rule`,
			priceLabel,
			modelLabel,
			summary: `Readers pay ${priceLabel.toLowerCase()} because this post inherits the ${input.collection} collection rule.`,
			detail:
				"This post does not have its own price yet. A post-specific override would change this article only.",
			actions: [
				primaryAction(
					"Set a different price for this post",
					"Start from the current collection pricing, then adjust it just for this article if needed.",
					buildPrefilledOverrideHref({
						contentId,
						rule: effectiveRule,
						config: input.config,
					}),
				),
				secondaryAction(
					"Edit the collection price",
					"Open the saved collection rule if you want every post in this collection to change together.",
					buildRulesHref({
						scopeType: "collection",
						editRuleId: collectionRule.id,
					}),
				),
			],
		};
	}

	return {
		contentId,
		collection: input.collection,
		slug: input.slug,
		title: input.title,
		state: "inherited_site",
		effectiveScopeType: "site",
		effectiveRule,
		directRule,
		collectionRule,
		siteRule,
		statusLabel: "Inherited from site default",
		sourceLabel: "Site-wide default rule",
		priceLabel,
		modelLabel,
		summary: `Readers pay ${priceLabel.toLowerCase()} because this post inherits the site-wide default rule.`,
		detail:
			"This post does not have its own price yet. A collection rule or a post-specific override would replace the site default for this article.",
		actions: [
			primaryAction(
				"Set a different price for this post",
				"Start from the site default, then adjust pricing just for this article if it needs a different rule.",
				buildPrefilledOverrideHref({
					contentId,
					rule: effectiveRule,
					config: input.config,
				}),
			),
			secondaryAction(
				"Edit the site default price",
				"Open the site-wide fallback rule if you want broader pricing changes instead of a one-post override.",
				buildRulesHref({
					scopeType: "site",
					editRuleId: siteRule!.id,
				}),
			),
		],
	};
}
