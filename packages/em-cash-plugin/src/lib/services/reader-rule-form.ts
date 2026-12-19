import { elements } from "@emdash-cms/blocks";
import { PluginRouteError, type SchemaAccess, type TaxonomyAccess } from "emdash";
import { MAX_TEASER_BLOCKS, validLockedDestination, validPathPattern } from "../access-rules.js";
import { COLLECTION_SLUG_PATTERN, ENTRY_SLUG_PATTERN } from "../content-locator.js";
import { assignedTaxonomyTerms, readerTermScope } from "../protection-terms.js";
import type { LockedView, ReaderRequirement, RuleRecord } from "../types.js";

type Values = Record<string, unknown>;
type Target = Pick<RuleRecord, "scopeType" | "scopeKey">;
type Choice = { label: string; value: string };

function invalid(message: string): never {
	throw new PluginRouteError("INVALID_READER_RULE", message, 400);
}

function integer(value: unknown, min: number, max: number, label: string): number {
	const n = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
	if (!Number.isSafeInteger(n) || n < min || n > max) invalid(`${label} must be a whole number between ${min} and ${max}.`);
	return n;
}

export async function readerRuleTargets(schema?: SchemaAccess, taxonomies?: TaxonomyAccess): Promise<Choice[]> {
	const [collections, definitions] = await Promise.all([
		schema?.listCollections(), taxonomies?.getAll?.(),
	]);
	const taxonomiesOnSite = definitions ?? [
		{ name: "tag", labelSingular: "Tag", label: "Tags" }, { name: "category", labelSingular: "Category", label: "Categories" },
	];
	const termChoices = await Promise.all(taxonomiesOnSite.map(async taxonomy => {
		const terms = assignedTaxonomyTerms(await taxonomies?.getTerms(taxonomy.name) ?? []);
		return terms.map(term => {
			const { scopeType, scopeKey } = readerTermScope(term);
			return { value: scopeType + "/" + scopeKey, label: (taxonomy.labelSingular ?? taxonomy.label) + " · " + term.label };
		});
	}));
	return [
		{ value: "content", label: "One entry" }, { value: "path", label: "URL path or prefix" },
		...(collections ?? []).map(collection => ({ value: "collection/" + collection.slug, label: "Collection · " + collection.label })),
		...termChoices.flat(),
	];
}

export function parseReaderTarget(values: Values, choices: Choice[]): Target {
	const target = choices.find(choice => choice.value === values.target);
	if (!target) return invalid("Choose an existing entry, collection, term or path target.");
	const key = String(values.targetKey ?? "").trim();
	if (target.value === "path") {
		if (!validPathPattern(key)) return invalid("Enter a canonical path such as /news or a prefix such as /news/**.");
		return { scopeType: "path", scopeKey: key };
	}
	if (target.value === "content") {
		const [collection, slug, extra] = key.split("/");
		if (!collection || !COLLECTION_SLUG_PATTERN.test(collection) || !slug || !ENTRY_SLUG_PATTERN.test(slug) || extra !== undefined) {
			return invalid("Enter the entry’s collection and slug, for example posts/welcome.");
		}
		return { scopeType: "content", scopeKey: key };
	}
	const slash = target.value.indexOf("/");
	const scopeType = target.value.slice(0, slash);
	const scopeKey = target.value.slice(slash + 1);
	if (scopeType !== "collection" && scopeType !== "tag" && scopeType !== "category" && scopeType !== "term") return invalid("Choose a collection or term.");
	return { scopeType, scopeKey };
}

export function readerRuleFields(names: readonly string[], rule?: RuleRecord) {
	const standalone = !rule || rule.model === "reader-access";
	const required = rule?.requirement;
	const selected = required?.kind === "capability" ? "capability:" + required.name : required?.kind ?? (standalone ? "signed_in" : "billing");
	const options = names.map(name => ({ value: "capability:" + name, label: "Capability · " + name }));
	if (required?.kind === "capability" && !names.includes(required.name)) options.push({ value: selected, label: required.name + " (no current grants)" });
	return [
		elements.select("requirement", "Reader must have", [
			...(standalone ? [] : [{ value: "billing", label: "Existing plan, purchase or meter" }]),
			{ value: "signed_in", label: "A verified sign-in (free account included)" }, ...options,
		], { initialValue: selected }),
		elements.numberInput("priority", "Priority among equally specific rules (higher wins)", { initialValue: rule ? rule.priority ?? 0 : 1 }),
		elements.select("lockedView", "When access is refused", [
			{ value: "teaser", label: "Portable Text blocks and paywall" }, { value: "redirect", label: "Redirect to a page on this site" },
			...(standalone ? [] : [{ value: "words", label: "Existing word preview and paywall" }]),
		], { initialValue: rule?.lockedView?.kind ?? (standalone ? "teaser" : "words") }),
		// Block Kit keeps the submitted value of an unmounted field even when the
		// input next displays its default. Keep both inputs mounted while editing.
		elements.numberInput("teaserBlocks", "Teaser blocks (0 hides the body)", {
			initialValue: rule?.lockedView?.kind === "teaser" ? rule.lockedView.blocks : 2, min: 0, max: MAX_TEASER_BLOCKS,
		}),
		elements.textInput("redirectTo", "Same-site redirect destination", {
			initialValue: rule?.lockedView?.kind === "redirect" ? rule.lockedView.to : "", placeholder: "/account",
		}),
	];
}

export function parseReaderPolicy(values: Values, target: Target, names: readonly string[], saved?: RuleRecord) {
	const standalone = !saved || saved.model === "reader-access";
	let requirement: ReaderRequirement | undefined = saved?.requirement;
	if ("requirement" in values || !saved) {
		const value = values.requirement;
		if (value === "signed_in") requirement = { kind: "signed_in" };
		else if (value === "billing" && !standalone) requirement = undefined;
		else if (typeof value === "string" && value.startsWith("capability:")) {
			const name = value.slice("capability:".length);
			if (!names.includes(name) && !(requirement?.kind === "capability" && requirement.name === name)) {
				return invalid("Choose a capability configured under Named entitlements.");
			}
			requirement = { kind: "capability", name };
		} else return invalid("Choose a verified sign-in or a named capability.");
	}
	const priority = "priority" in values ? integer(values.priority, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, "Priority") : saved?.priority ?? (standalone ? 1 : undefined);
	let lockedView: LockedView | undefined = saved?.lockedView;
	if ("lockedView" in values || !saved) {
		switch (values.lockedView ?? "teaser") {
			case "words":
				if (standalone) return invalid("Choose a teaser or redirect.");
				lockedView = undefined;
				break;
			case "teaser":
				lockedView = { kind: "teaser", blocks: integer(values.teaserBlocks ?? 2, 0, MAX_TEASER_BLOCKS, "Teaser blocks") };
				break;
			case "redirect": {
				const to = values.redirectTo;
				if (!validLockedDestination(to)) return invalid("Use a same-site path starting with one slash, for example /account.");
				const path = new URL(to, "https://membership.invalid").pathname.replace(/\/+$/, "") || "/";
				if ((target.scopeType === "content" && path === "/" + target.scopeKey) || (target.scopeType === "path" && path === target.scopeKey)) {
					return invalid("Choose a different destination. This redirect would return to the same entry.");
				}
				lockedView = { kind: "redirect", to };
				break;
			}
			default: return invalid("Choose a teaser or a same-site redirect.");
		}
	}
	return { requirement, priority, lockedView };
}
