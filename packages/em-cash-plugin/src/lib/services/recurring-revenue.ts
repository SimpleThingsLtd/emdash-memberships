import { normalizeEmail } from "../email.js";
import { toMinorUnits } from "../money.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import type { ReaderRecord, RecurringRevenuePoint, SubscriptionRecord } from "../types.js";

export function storedAnnualRevenue(record: SubscriptionRecord): number | null {
	const point = record.revenueHistory?.at(-1);
	if (point) return point.annualMinor;
	if (!isPaying(record)) return 0;
	return toMinorUnits(record.priceUsd) * (record.interval === "year" ? 1 : 12);
}

function isPaying(record: SubscriptionRecord): boolean {
	return (record.status === "active" || record.status === "past_due") &&
		Boolean(record.paidThrough) && record.firstPaidAt !== null;
}

/** Store only changes alongside the verified subscription in its compare-and-set write. */
export function observeRecurringRevenue(
	record: SubscriptionRecord,
	previous: SubscriptionRecord | null,
	snapshot: StripeSubscriptionSnapshot,
) {
	const history = previous?.revenueHistory ?? [];
	let points = history;
	if (!history.length && previous) {
		points = [{ at: previous.updatedAt, annualMinor: storedAnnualRevenue(previous), opening: true }];
	}
	let annualMinor: number | null = 0;
	if (isPaying(record)) {
		const amount = snapshot.recurringAmountMinor === undefined ? snapshot.unitAmount : snapshot.recurringAmountMinor;
		annualMinor = amount !== null && snapshot.interval && snapshot.intervalCount === 1 &&
			snapshot.currency === (record.currency ?? "usd") ? amount * (snapshot.interval === "year" ? 1 : 12) : null;
	}
	const last = points.at(-1);
	if (!last || last.annualMinor !== annualMinor) {
		// Two contending requests can start in one order and acquire their revision in the other.
		const at = last && last.at > record.updatedAt ? last.at : record.updatedAt;
		const opening = (!last && record.importSource) || last?.annualMinor === null;
		points = [...points, { at, annualMinor, ...(opening ? { opening: true as const } : {}) }];
	}
	record.revenueHistory = points;
	if (!record.importSource && !record.trialStartedAt) {
		const trialStart = snapshot.trialStartedAt ?? (record.status === "trialing" ? record.updatedAt : null);
		if (trialStart) record.trialStartedAt = trialStart;
	}
}

function historyOf(record: SubscriptionRecord): RecurringRevenuePoint[] {
	return record.revenueHistory ?? [{ at: record.updatedAt, annualMinor: storedAnnualRevenue(record), opening: true }];
}

const newMovements = () => ({ opening: 0, new: 0, expansion: 0, contraction: 0, churn: 0, reactivation: 0 });

export function recurringRevenueReport(records: SubscriptionRecord[], since: string, through: string) {
	const byCurrency = new Map<string, SubscriptionRecord[]>();
	for (const record of records) {
		const currency = record.currency ?? "usd";
		const group = byCurrency.get(currency) ?? [];
		group.push(record);
		byCurrency.set(currency, group);
	}
	const asOf = new Date(through);
	const monthEnds = Array.from({ length: 12 }, (_, i) => {
		const end = new Date(Date.UTC(asOf.getUTCFullYear(), asOf.getUTCMonth() - 10 + i, 1) - 1).toISOString();
		return end < through ? end : through;
	});
	return [...byCurrency].sort(([a], [b]) => a.localeCompare(b)).map(([currency, group]) => {
		const movements = newMovements();
		const series = monthEnds.map(at => ({ month: at.slice(0, 7), annualMinor: 0, observed: false, unknown: false }));
		let annualMinor = 0, paying = 0, unknown = 0, startedWith = 0, churnedFromStart = 0;
		for (const record of group) {
			const history = historyOf(record);
			let previous: number | null = 0;
			let everPaid = false, churned = false, atStart = 0;
			let month = 0;
			let last: RecurringRevenuePoint | undefined;
			const recordMonth = () => {
				const row = series[month++]!;
				if (!last) return;
				row.observed = true;
				if (last.annualMinor === null) row.unknown = true;
				else row.annualMinor += last.annualMinor;
			};
			for (const point of history) {
				if (point.at > through) break;
				while (month < monthEnds.length && monthEnds[month]! < point.at) recordMonth();
				const amount = point.annualMinor;
				if (point.at < since) atStart = amount ?? 0;
				else if (amount !== null) {
					const delta = amount - (previous ?? 0);
					if (point.opening || previous === null) movements.opening += delta;
					else if (amount === 0 && delta < 0) { movements.churn += delta; churned = true; }
					else if (previous === 0 && amount > 0) movements[everPaid ? "reactivation" : "new"] += delta;
					else if (delta > 0) movements.expansion += delta;
					else if (delta < 0) movements.contraction += delta;
				}
				everPaid ||= amount !== null && amount > 0;
				previous = amount;
				last = point;
			}
			while (month < monthEnds.length) recordMonth();
			if (last?.annualMinor === null) unknown++;
			if (previous !== null && previous > 0) { paying++; annualMinor += previous; }
			if (atStart > 0) { startedWith++; if (churned) churnedFromStart++; }
		}
		return { currency, annualMinor, paying, unknown, movements, startedWith, churnedFromStart, series };
	});
}

export function conversionCohorts(readers: ReaderRecord[], subscriptions: SubscriptionRecord[], since: string, through: string) {
	const paid = new Map<string, string>();
	const existing = new Set<string>();
	const trials = { started: 0, converted: 0 };
	const free = { started: 0, converted: 0 };
	for (const row of subscriptions) {
		const identity = normalizeEmail(row.verifiedCheckoutEmail ?? row.email);
		if (!identity) continue;
		if ((row.importSource && (row.paidThrough || row.importPaidThrough)) ||
			(row.firstPaidAt === undefined && row.paidThrough && row.status !== "trialing")) existing.add(identity);
		const at = row.firstPaidAt;
		if (at && at <= through && !row.importSource && (!paid.has(identity) || at < paid.get(identity)!)) paid.set(identity, at);
		if (!row.importSource && row.trialStartedAt && row.trialStartedAt >= since && row.trialStartedAt <= through) {
			trials.started++;
			if (at && at >= row.trialStartedAt && at <= through) trials.converted++;
		}
	}
	for (const reader of readers) {
		const email = normalizeEmail(reader.email);
		if (!reader.id.startsWith("free:") || !email || existing.has(email) || reader.createdAt < since || reader.createdAt > through) continue;
		const payment = paid.get(email);
		if (payment && payment < reader.createdAt) continue;
		free.started++;
		if (payment) free.converted++;
	}
	return { trials, free };
}
