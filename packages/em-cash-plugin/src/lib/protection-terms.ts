import type { TaxonomyTermInfo } from "emdash";
import type { ProtectionTerm, PricingScope, RuleRecord, TermScope } from "./types.js";

export function isTermScope(scope: string): scope is TermScope {
	return scope === "tag" || scope === "category";
}

export type PricingScopeRule = RuleRecord & { scopeType: PricingScope };

export function hasPricingScope<T extends Pick<RuleRecord, "scopeType">>(rule: T): rule is T & { scopeType: PricingScope } {
	return rule.scopeType === "site" || rule.scopeType === "collection" || rule.scopeType === "content";
}

type CmsTerm = Pick<TaxonomyTermInfo, "taxonomy" | "id" | "translationGroup" | "label">;

/** Content assignments use the translation group. Different terms can have the same slug. */
export function assignedTaxonomyTerms(terms: readonly CmsTerm[]): ProtectionTerm<string>[] {
	const found = new Map<string, ProtectionTerm<string>>();
	for (const term of terms) {
		const id = term.translationGroup ?? term.id;
		const key = term.taxonomy + "/" + id;
		if (!found.has(key) || term.id === id) {
			found.set(key, { taxonomy: term.taxonomy, id, label: term.label });
		}
	}
	return [...found.values()].sort((a, b) => a.label.localeCompare(b.label) || a.id.localeCompare(b.id));
}

export function isPlanTerm(term: ProtectionTerm<string>): term is ProtectionTerm {
	return isTermScope(term.taxonomy);
}

export function protectionTerms(terms: readonly CmsTerm[]): ProtectionTerm[] {
	return assignedTaxonomyTerms(terms).filter(isPlanTerm);
}

/** Existing tag/category protections keep their storage keys. Custom terms include their taxonomy. */
export function readerTermScope(term: ProtectionTerm<string>) {
	return isPlanTerm(term) ? { scopeType: term.taxonomy, scopeKey: term.id }
		: { scopeType: "term" as const, scopeKey: term.taxonomy + "/" + term.id };
}
