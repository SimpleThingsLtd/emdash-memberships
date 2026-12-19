import { memberSubjectId, normalizeEmail } from "../email.js";
import { isActiveEntitlement } from "../repositories/entitlements.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { SUBSCRIPTION_PAYMENT_REF_PREFIX, type RuleRecord, type SessionSubject, type SubscriptionRecord } from "../types.js";
import { entitlementStateFor } from "./subscription-access.js";

type Coverage = {
	reason: "existing_paid_access" | "existing_billing" | "billing_ambiguous";
	expiresAt: string | null;
	subscription?: SubscriptionRecord;
};

/** Use canonical identities and exact plan IDs. A scope without a plan is evidence to review. */
export async function findImportCoverage(input: {
	repositories: EmCashRepositories;
	email: string;
	rule: RuleRecord;
	now: Date;
	graceDays: number;
	/** Verified incoming Stripe customer and subscription, when assessing adoption. */
	incoming?: { customerId: string; subscriptionId: string };
}): Promise<Coverage | null> {
	const { repositories, email, rule, now, incoming } = input;
	const [readers, direct] = await Promise.all([
		repositories.readers.listByEmailKey(email),
		repositories.subscriptions.listByEmail(email),
	]);
	const customerIds = new Set(readers.flatMap((reader) => reader.stripeCustomerId ? [reader.stripeCustomerId] : []));
	for (const record of direct) if (record.stripeCustomerId) customerIds.add(record.stripeCustomerId);
	if (incoming) customerIds.add(incoming.customerId);

	const records = new Map(direct.map((record) => [record.id, record]));
	for (const record of await repositories.subscriptions.listByCustomers([...customerIds])) records.set(record.id, record);
	const subjects: SessionSubject[] = [{ subjectType: "member", subjectId: memberSubjectId(email) }];
	for (const id of customerIds) subjects.push({ subjectType: "user", subjectId: `stripe:${id}` });

	const nowIso = now.toISOString();
	const coverage = new Map<string, Coverage>();
	for (const record of records.values()) {
		if (record.id === incoming?.subscriptionId || record.ruleId !== rule.id) continue;
		const state = entitlementStateFor({ record, graceDays: input.graceDays, now });
		const expiresAt = state.status === "active" && state.expiresAt > nowIso ? state.expiresAt : null;
		const review = record.canceledPaymentNeedsReview && (!record.canceledPaymentReviewUntil || record.canceledPaymentReviewUntil > nowIso);
		const ongoing = record.status !== "canceled" && record.status !== "incomplete_expired";
		if (!expiresAt && !ongoing && !review) continue;
		const member = normalizeEmail(record.email);
		const reason = review || (member !== null && member !== email) ? "billing_ambiguous"
			: expiresAt ? "existing_paid_access" : "existing_billing";
		coverage.set(record.id, { reason, expiresAt, subscription: record });
	}
	// A subscription can exist before its access record, and older access
	// records can outlive their subscription mapping. Examine both.
	if (!incoming || coverage.size === 0) {
		for (const entitlement of await repositories.entitlements.listForSubjects(subjects)) {
			if (entitlement.source !== "stripe" || entitlement.accessType !== "subscription" ||
				!isActiveEntitlement(entitlement, nowIso)) continue;
			const linkedId = entitlement.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX)
				? entitlement.paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length) : null;
			if (linkedId && linkedId === incoming?.subscriptionId) continue;
			const linked = linkedId ? records.get(linkedId) : undefined;
			const planId = linked?.ruleId ?? entitlement.ruleId;
			if (planId ? planId !== rule.id : entitlement.ruleScopeType !== rule.scopeType ||
				entitlement.ruleScopeKey !== rule.scopeKey) continue;
			const key = linkedId ?? entitlement.id;
			const current = coverage.get(key);
			if (current?.reason === "billing_ambiguous") continue;
			coverage.set(key, { reason: planId ? "existing_paid_access" : "billing_ambiguous",
				expiresAt: entitlement.expiresAt, subscription: linked });
		}
	}
	if (coverage.size > 1) return { reason: "billing_ambiguous", expiresAt: null };
	return coverage.values().next().value ?? null;
}
