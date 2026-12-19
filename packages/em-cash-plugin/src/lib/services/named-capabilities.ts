import type { KVAccess } from "emdash";
import { PluginRouteError } from "emdash";
import { isActiveEntitlement } from "../entitlement-match.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { FREE_CAPABILITIES_KEY, freeCapabilities } from "../repositories/rules.js";
import { SUBSCRIPTION_PAYMENT_REF_PREFIX, type RuleRecord, type EntitlementRecord } from "../types.js";
import { isSubscriptionRule } from "../subscription-plans.js";
import { currentSession, expandVerifiedSessionSubjects } from "./reader-session.js";
import { teamEntitlements } from "./teams.js";

export { freeCapabilities };
export const CAPABILITY_NAME = /^[A-Za-z0-9_.:-]{1,64}$/;

/** Named capabilities and complimentary time work with any independent recurring plan. */
export function isCapabilityPlan(rule: RuleRecord): boolean {
	return !rule.requiredPlanId && isSubscriptionRule(rule);
}

export async function canonicalPlanIds(repositories: EmCashRepositories, activeEntitlements: readonly EntitlementRecord[], joinedBy?: number): Promise<Set<string>> {
	const held = activeEntitlements.filter(entitlement => entitlement.accessType === "subscription" &&
		(!entitlement.gift || entitlement.gift.state === "redeemed"));
	const joinedInTime = (date: string) => joinedBy === undefined || Date.parse(date) <= joinedBy;
	const plans = new Set(held.filter(entitlement => entitlement.source === "grant" || entitlement.gift)
		.filter(entitlement => joinedInTime(entitlement.startsAt ?? entitlement.gift?.redeemedAt ?? entitlement.createdAt))
		.flatMap(entitlement => entitlement.ruleId ? [entitlement.ruleId] : []));
	const recurring = held.filter(entitlement => entitlement.source === "stripe" && entitlement.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX));
	const subscriptionId = (entitlement: EntitlementRecord) => entitlement.paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length);
	const subscriptions = await repositories.subscriptions.getMany(recurring.map(subscriptionId));
	for (const entitlement of recurring) {
		const subscription = subscriptions.get(subscriptionId(entitlement));
		if (subscription && joinedInTime(subscription.membershipJoinedAt ?? subscription.createdAt)) plans.add(subscription.ruleId);
	}
	return plans;
}

/** Call with entitlements belonging to verified mailboxes only (including their team seats). */
export async function capabilitiesFromEntitlements(
	repositories: EmCashRepositories, held: readonly EntitlementRecord[], now: Date, defaults: readonly string[], joinedBy?: number,
): Promise<string[]> {
	const ids = await canonicalPlanIds(repositories, held.filter(item => isActiveEntitlement(item, now.toISOString())), joinedBy);
	const plans = await repositories.rules.getMany([...ids]);
	return [...capabilitiesForPlans(plans.values(), defaults)].sort();
}

export function capabilitiesForPlans(plans: Iterable<RuleRecord>, defaults: readonly string[]): Set<string> {
	const names = new Set(defaults);
	for (const plan of plans) {
		if (isCapabilityPlan(plan)) for (const name of plan.namedCapabilities ?? []) names.add(name);
	}
	return names;
}

export interface ReaderCapabilities {
	verified: boolean;
	capabilities: string[];
}

export function parseCapabilityNames(value: unknown): string[] {
	const names: unknown[] = typeof value === "string" ? value.split(/[\s,]+/).filter(Boolean) : Array.isArray(value) ? value : [];
	if ((typeof value !== "string" && !Array.isArray(value)) || names.length > 100 ||
		names.some(name => typeof name !== "string" || !CAPABILITY_NAME.test(name))) {
		throw new PluginRouteError("INVALID_CAPABILITIES", "Enter up to 100 capability names using letters, digits, periods, colons, hyphens or underscores.", 400);
	}
	return [...new Set(names as string[])].sort();
}

export async function saveFreeCapabilities(kv: KVAccess, value: unknown): Promise<string[]> {
	const names = parseCapabilityNames(value);
	await kv.set(FREE_CAPABILITIES_KEY, names);
	return names;
}

export async function savePlanCapabilities(repositories: EmCashRepositories, planId: string, value: unknown): Promise<string[]> {
	const names = parseCapabilityNames(value);
	return repositories.rules.withMutation(async () => {
		const plan = await repositories.rules.get(planId);
		if (!plan || !isCapabilityPlan(plan)) throw new PluginRouteError("INVALID_PLAN", "Choose a saved membership plan.", 400);
		await repositories.rules.update(planId, { namedCapabilities: names, updatedAt: new Date().toISOString() });
		return names;
	});
}

/** Capabilities are resolved by plan identity. Two plans covering the same collection can grant different capabilities. */
export async function resolveReaderCapabilities(input: {
	repositories: EmCashRepositories;
	kv: KVAccess;
	request: Request;
	now?: Date;
}): Promise<ReaderCapabilities> {
	const now = input.now ?? new Date();
	const session = await currentSession(input.repositories, input.request, now);
	const verified = session?.session.subjects.filter(subject => subject.subjectType === "member") ?? [];
	if (!verified.length) return { verified: false, capabilities: [] };
	const subjects = await expandVerifiedSessionSubjects(input.repositories, verified);
	const nowIso = now.toISOString();
	const held = [
		...await input.repositories.entitlements.listForSubjects(subjects),
		...await teamEntitlements(input.repositories, subjects, nowIso),
	];
	return { verified: true, capabilities: await capabilitiesFromEntitlements(input.repositories, held, now, await freeCapabilities(input.kv)) };
}
