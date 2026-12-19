import type { EntitlementRecord } from "./types.js";

const DAY_MS = 86_400_000;
interface Interval {
	start: number;
	end: number;
}
const membershipKey = (record: EntitlementRecord) =>
	JSON.stringify([record.subjectType, record.subjectId, record.ruleId]);

/** Complimentary intervals retain their own dates. A gift's duration is spent
 * only in the gaps between them, so either a gift or a comp grant may arrive first. */
function finishGift(start: number, duration: number, intervals: readonly Interval[]): number {
	let cursor = start;
	let remaining = duration;
	for (const interval of intervals) {
		if (interval.end <= cursor) continue;
		const gap = Math.max(0, interval.start - cursor);
		if (remaining <= gap) return cursor + remaining;
		remaining -= gap;
		cursor = interval.end;
	}
	return cursor + remaining;
}

/** Recompute fixed gift durations from independent live gifts and finite comp grants.
 * Refunding one gift removes only its duration. Existing complimentary intervals
 * can be scheduled before or after redemption, and never count twice. */
export function stackGiftEntitlements(records: readonly EntitlementRecord[]): EntitlementRecord[] {
	const gifts = records
		.filter(
			(item) =>
				item.gift?.kind === "gift" &&
				item.gift.state === "redeemed" &&
				item.status === "active" &&
				item.gift.redeemedAt,
		)
		.sort(
			(a, b) => a.gift!.redeemedAt!.localeCompare(b.gift!.redeemedAt!) || a.id.localeCompare(b.id),
		);
	if (!gifts.length) return [...records];
	const comp = new Map<string, Interval[]>();
	for (const record of records) {
		if (
			record.gift ||
			record.source !== "grant" ||
			record.status !== "active" ||
			!record.ruleId ||
			!record.expiresAt
		)
			continue;
		const start = Date.parse(record.startsAt ?? record.createdAt);
		const end = Date.parse(record.expiresAt);
		if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) continue;
		const key = membershipKey(record);
		const intervals = comp.get(key) ?? [];
		intervals.push({ start, end });
		comp.set(key, intervals);
	}
	for (const intervals of comp.values())
		intervals.sort((a, b) => a.start - b.start || a.end - b.end);
	const ends = new Map<string, number>();
	const adjusted = new Map<string, EntitlementRecord>();
	for (const record of gifts) {
		const gift = record.gift!;
		const start = Date.parse(gift.redeemedAt!);
		const duration = gift.durationDays * DAY_MS;
		if (!Number.isFinite(start) || !Number.isFinite(duration) || duration <= 0) continue;
		const key = membershipKey(record);
		const expires = finishGift(
			Math.max(start, ends.get(key) ?? start),
			duration,
			comp.get(key) ?? [],
		);
		ends.set(key, expires);
		adjusted.set(record.id, {
			...record,
			startsAt: gift.redeemedAt,
			expiresAt: new Date(expires).toISOString(),
		});
	}
	return records.map((record) => adjusted.get(record.id) ?? record);
}

/** A founding badge records the completed founding purchase permanently, including a later refund. */
export function hasFounderBadge(record: EntitlementRecord): boolean {
	return (
		record.source === "stripe" &&
		record.subjectType === "member" &&
		record.gift?.kind === "founding" &&
		!!record.gift.redeemedAt
	);
}

export function founderBadgePaymentStatus(record: EntitlementRecord) {
	if (record.status === "refunded") return "refunded" as const;
	if (record.gift?.disputeState === "open" || record.gift?.disputeState === "lost")
		return "disputed" as const;
	return record.status === "revoked" ? ("revoked" as const) : ("paid" as const);
}

/** Only a paid, unrevoked founding purchase grants launch access and benefits. */
export function isPaidFounder(record: EntitlementRecord): boolean {
	return hasFounderBadge(record) && record.status === "active" && record.gift?.state === "redeemed";
}
