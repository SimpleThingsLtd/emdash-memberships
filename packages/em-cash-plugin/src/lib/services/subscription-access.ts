import type { EntitlementStatus, SubscriptionRecord } from "../types.js";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

export function countsAsPriorSubscription(subscription: SubscriptionRecord) {
	return subscription.status !== "incomplete_expired" || Boolean(subscription.paidThrough || subscription.firstPaidAt || subscription.trialStartedAt);
}

/** An explicit stop and a period-end flag can both be present. Honor the first stop. */
export function scheduledImportStop(
	billing: { cancelAt?: string | null; cancelAtPeriodEnd?: boolean },
	periodEnd: string | null | undefined,
	paidThrough: string | null | undefined,
): string | null {
	const periodStop = billing.cancelAtPeriodEnd ? periodEnd ?? paidThrough : null;
	if (periodStop && (!billing.cancelAt || periodStop < billing.cancelAt)) return periodStop;
	return billing.cancelAt ?? null;
}

/** The reader can rely on verified time up to a scheduled stop. Renewal grace applies to renewing access. */
export function importAccessExpiry(
	proposed: string | null,
	paidThrough: string | null | undefined,
	billing: { status: string; cancelAt?: string | null; cancelAtPeriodEnd?: boolean } | null,
	periodEnd: string | null | undefined,
): string | null {
	if (!proposed || !billing || !(billing.cancelAt || billing.cancelAtPeriodEnd)) return proposed;
	if (billing.status !== "active" && billing.status !== "trialing" && billing.status !== "past_due") return proposed;
	if (!paidThrough) return null;
	// A later cancellation still allows this renewal. Limit its usual grace
	// only where the actual stop cuts it short. If Stripe supplies just the
	// period-end flag, use the paid end as the fallback for a missing period.
	const stop = scheduledImportStop(billing, periodEnd, paidThrough);
	return stop && stop < proposed ? stop : proposed;
}

/**
 * Turns subscription state into the entitlement's status and expiry.
 *
 * - Active, trialing and past-due subscriptions keep access until the paid
 *   period ends plus the grace period. A failed renewal therefore gets the
 *   grace period and no more, however long Stripe keeps retrying.
 *   Rehearsed imports cap that access at Stripe’s scheduled stop.
 * - A cancelled subscription keeps access until Stripe ends it. Cancelling
 *   at period end runs to the end of the period; cancelling immediately
 *   ends access at once.
 * - Anything else (unpaid, paused, incomplete) has no new access, but an
 *   imported member retains the finite access period verified in WordPress.
 */
export function entitlementStateFor(input: {
	record: Pick<SubscriptionRecord, "status" | "paidThrough" | "endedAt" | "importSource" | "importPaidThrough" | "importBatchId" | "cancelAt">
		& Partial<Pick<SubscriptionRecord, "currentPeriodEnd" | "cancelAtPeriodEnd" | "billingPaused">>;
	graceDays: number;
	now: Date;
}): { status: EntitlementStatus; expiresAt: string } {
	const { record, graceDays, now } = input;
	// A verified RCP cancellation ends billing immediately but not the period
	// already bought. Preserve that finite period, never adding retry grace.
	if (record.status === "canceled" && record.importSource === "restrict-content-pro") {
		const paidDates = [record.paidThrough, record.importPaidThrough]
			.map((value) => value ? Date.parse(value) : Number.NaN)
			.filter(Number.isFinite);
		const prepaidUntil = paidDates.length > 0 ? Math.max(...paidDates) : now.getTime();
		return {
			status: prepaidUntil > now.getTime() ? "active" : "expired",
			expiresAt: new Date(prepaidUntil).toISOString(),
		};
	}
	// The source may have granted time independently of Stripe's latest
	// invoice (including RCP's separate first payment). Never shorten that
	// finite legacy entitlement just because billing is now unpaid/paused or
	// Stripe's current period ends sooner. This floor gets no retry grace.
	const importExpiry = record.importSource === "restrict-content-pro" && record.importPaidThrough
		? Date.parse(record.importPaidThrough) : Number.NaN;
	const preserveImportedAccess = (state: { status: EntitlementStatus; expiresAt: string }) => {
		if (Number.isFinite(importExpiry) && importExpiry > now.getTime() &&
			(state.status !== "active" || importExpiry > Date.parse(state.expiresAt))) {
			return { status: "active" as const, expiresAt: new Date(importExpiry).toISOString() };
		}
		return state;
	};
	if (record.billingPaused) return preserveImportedAccess({ status: "expired", expiresAt: now.toISOString() });
	// Tracking an unpaid subscription must not manufacture a grace period.
	if (!record.paidThrough) return preserveImportedAccess({ status: "expired", expiresAt: now.toISOString() });
	const paidUntilMs = Date.parse(record.paidThrough) + graceDays * DAY_IN_MS;

	if (record.status === "active" || record.status === "trialing" || record.status === "past_due") {
		const withGrace = new Date(paidUntilMs).toISOString();
		const expiresAt = record.importBatchId
			? importAccessExpiry(withGrace, record.paidThrough, record, record.currentPeriodEnd)!
			: withGrace;
		return preserveImportedAccess({ status: "active", expiresAt });
	}

	const endedMs = record.endedAt ? new Date(record.endedAt).getTime() : now.getTime();
	const stopMs = record.status === "canceled" ? endedMs : now.getTime();
	return preserveImportedAccess({
		status: "expired",
		expiresAt: new Date(Math.min(stopMs, paidUntilMs)).toISOString(),
	});
}
