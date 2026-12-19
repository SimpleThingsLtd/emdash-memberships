import type { EntitlementRecord, ReadPublishedAccessFields, RuleRecord } from "./types.js";
import { sanitizeReturnPath, returnPathname } from "./return-path.js";

const DAY_MS = 86_400_000;
export const MAX_TEASER_BLOCKS = 50;

/** Recheck the stored destination before emitting a Location header. */
export function validLockedDestination(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 1024 || sanitizeReturnPath(value) !== value) return false;
	const url = new URL(value, "https://membership.invalid");
	// Dot segments can normalize a relative path into one with two leading slashes.
	return !url.pathname.startsWith("//");
}

export function lockedRedirect(rule: RuleRecord, entryUrl: string): string | undefined {
	if (rule.lockedView?.kind !== "redirect" || !validLockedDestination(rule.lockedView.to)) return;
	const from = returnPathname(new URL(entryUrl, "https://membership.invalid").pathname);
	const target = new URL(rule.lockedView.to, "https://membership.invalid");
	if (target.pathname.replace(/\/+$/, "") === from.replace(/\/+$/, "")) return;
	target.searchParams.set("from", from);
	return target.pathname + target.search + target.hash;
}

export function requirementLabel(rule: RuleRecord): string {
	if (rule.requirement?.kind === "signed_in") return "Verified sign-in";
	if (rule.requirement?.kind === "capability") return `Capability “${rule.requirement.name}”`;
	return rule.name ?? rule.model;
}

export function ruleConflict(matches: RuleRecord[]): string | undefined {
	if (matches.length < 2 || !matches.some(rule => rule.requirement || rule.priority !== undefined || rule.lockedView)) return;
	const [first] = matches;
	const label = (rule: RuleRecord) => `${rule.name ?? requirementLabel(rule)} (priority ${rule.priority ?? 0})`;
	const tied = matches.some(rule => rule.id !== first.id && (rule.priority ?? 0) === (first.priority ?? 0));
	return `Equally specific rules match. ${label(first)} governs this entry ahead of ${matches.slice(1).map(label).join(", ")}.` +
		(tied ? " At equal priority, an editor-selected plan comes first, then the oldest rule and its ID. Set different priorities to choose the winner." : "");
}

// A canonical path or a segment prefix ending in /**. No regex or arbitrary globs.
export function validPathPattern(pattern: string): boolean {
	return pattern === "/" || pattern === "/**" ||
		(pattern.length <= 1024 && /^\/[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*(?:\/\*\*)?$/.test(pattern));
}

export function matchesPathPattern(pattern: string, url: string): boolean {
	if (!validPathPattern(pattern)) return false;
	const pathname = new URL(url, "https://membership.invalid").pathname.replace(/\/+$/, "") || "/";
	if (!pattern.endsWith("/**")) return pathname === pattern;
	const prefix = pattern.slice(0, -3);
	return pathname === prefix || pathname.startsWith(prefix + "/");
}

export function comparePathRules(a: RuleRecord, b: RuleRecord): number {
	return Number(a.scopeKey.endsWith("/**")) - Number(b.scopeKey.endsWith("/**")) ||
		b.scopeKey.length - a.scopeKey.length || (b.priority ?? 0) - (a.priority ?? 0) ||
		a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

type PublicAccess =
	| { rule: RuleRecord; reason: "public_override"; field?: string }
	| { rule: RuleRecord; reason: "free_window"; until: string; field?: string };

export async function publicAccess(
	rules: readonly RuleRecord[], now: Date, readFields?: ReadPublishedAccessFields,
): Promise<PublicAccess | undefined> {
	const always = rules.find((rule) => rule.free === true);
	if (always) return { rule: always, reason: "public_override" };
	const time = now.getTime();
	const absolute = rules.find((rule) =>
		rule.freeFrom !== undefined && rule.freeUntil !== undefined &&
		Date.parse(rule.freeFrom) <= time && time < Date.parse(rule.freeUntil));
	if (absolute?.freeUntil) return { rule: absolute, reason: "free_window", until: absolute.freeUntil };
	if (!readFields || !rules.some((rule) => rule.freeFlagField || rule.freeWindow)) return;

	const fields = await readFields();
	for (const rule of rules) {
		if (rule.freeFlagField && fields.get(rule.freeFlagField) === true) {
			return { rule, reason: "public_override", field: rule.freeFlagField };
		}
		const window = rule.freeWindow;
		if (!window || !Number.isFinite(window.hours) || window.hours <= 0) continue;
		const start = fields.get(window.dateField);
		if (typeof start !== "number") continue;
		const end = new Date(start + window.hours * 3_600_000);
		if (start <= time && time < end.getTime()) {
			return { rule, reason: "free_window", field: window.dateField, until: end.toISOString() };
		}
	}
}

export function dripEligible(entitlement: EntitlementRecord, days: number, now: Date, joinedAt = entitlement.createdAt): boolean {
	return entitlement.accessType === "subscription" && Date.parse(joinedAt) + days * DAY_MS <= now.getTime();
}
