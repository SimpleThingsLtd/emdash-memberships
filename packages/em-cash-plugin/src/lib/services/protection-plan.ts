import { formatMoney } from "../money.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { RuleRecord } from "../types.js";
import { isPlanRule } from "./membership-status.js";

export const isProtectionPlan = (plan: RuleRecord): boolean =>
	isPlanRule(plan) && (plan.scopeType !== "site" || plan.scopeKey === "default");

export function protectionPlanLabel(plan: RuleRecord, currency: string): string {
	const scope = plan.scopeType === "site" ? "Site-wide" : plan.scopeKey;
	return `${plan.name ?? plan.id} · ${formatMoney(plan.priceUsd, currency)}/${plan.interval ?? "month"} · ${scope}`;
}

/** Each directly assigned term may select a different real plan. Keep the rule order. */
export async function protectionPlans(
	repositories: EmCashRepositories,
	rules: readonly RuleRecord[],
): Promise<RuleRecord[]> {
	const ids = [...new Set(rules.flatMap((rule) => rule.requiredPlanId ? [rule.requiredPlanId] : []))];
	const plans = await repositories.rules.getMany(ids);
	return ids.flatMap((id) => {
		const plan = plans.get(id);
		return plan && isProtectionPlan(plan) ? [plan] : [];
	});
}
