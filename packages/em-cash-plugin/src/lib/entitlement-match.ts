import type { EntitlementRecord } from "./types.js";

export function isActiveEntitlement(entitlement: EntitlementRecord, nowIso: string): boolean {
	if (entitlement.subjectType === "email") return false;
	if (entitlement.suspendedAt) return false;
	if (entitlement.startsAt && entitlement.startsAt > nowIso) return false;
	if (entitlement.status !== "active") return false;
	return entitlement.expiresAt === null || entitlement.expiresAt > nowIso;
}

export function matchesWildcardScope(input: {
	entitlement: EntitlementRecord;
	contentId: string;
	collection: string;
}): boolean {
	if (input.entitlement.contentId !== "*") return false;
	if (input.entitlement.ruleScopeType === "content") {
		return input.entitlement.ruleScopeKey === input.contentId;
	}
	if (input.entitlement.ruleScopeType === "collection") {
		return input.entitlement.ruleScopeKey === input.collection;
	}
	return input.entitlement.ruleScopeType !== "path";
}

/** The same ordered match is used for real sessions and editor preview fixtures. */
export function matchActiveEntitlements(
	held: readonly EntitlementRecord[],
	input: {
		contentId: string;
		collection: string;
		nowIso: string;
		/**
		 * A second content ID an exact purchase may be held under. Set only
		 * when the governing rule is a direct entry rule inherited from a
		 * sibling translation (see `ContentTranslationContext`): the rule's
		 * own `scopeKey` is where a purchase made on the translation that
		 * owns the rule is recorded, so that translation's purchase opens
		 * every entry the rule now governs too.
		 */
		alsoContentId?: string;
	},
	matchesSelectedPlan?: (entitlement: EntitlementRecord) => boolean,
) {
	const active = held.filter((item) => isActiveEntitlement(item, input.nowIso));
	return {
		exact: active.find((item) =>
			item.contentId === input.contentId ||
			(input.alsoContentId !== undefined && item.contentId === input.alsoContentId)) ?? null,
		wildcard: active.find((entitlement) =>
			matchesWildcardScope({ ...input, entitlement }) ||
			(entitlement.contentId === "*" && entitlement.accessType === "subscription" &&
				(entitlement.ruleScopeType === "site" || entitlement.ruleScopeType === "collection") &&
				matchesSelectedPlan?.(entitlement)),
		) ?? null,
	};
}
