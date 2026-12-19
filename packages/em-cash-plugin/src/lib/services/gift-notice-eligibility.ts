import { memberSubjectId } from "../email.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { SUBSCRIPTION_PAYMENT_REF_PREFIX, type EntitlementRecord } from "../types.js";
import { expandVerifiedSessionSubjects } from "./reader-session.js";
import { teamEntitlements } from "./teams.js";

/** A recurring membership that opens the same scope makes gift-expiry and
 * founder-conversion reminders unnecessary. An unrelated paid plan leaves
 * an independently gifted collection's expiry meaningful. */
export async function hasRecurringGiftCoverage(
	repositories: EmCashRepositories,
	recipient: string,
	gift: EntitlementRecord,
	now: Date,
): Promise<boolean> {
	const subjects = await expandVerifiedSessionSubjects(repositories, [
		{ subjectType: "member", subjectId: memberSubjectId(recipient) },
	]);
	const nowIso = now.toISOString();
	const held = [
		...(await repositories.entitlements.listForSubjects(subjects)),
		...(await teamEntitlements(repositories, subjects, nowIso)),
	];
	return held.some(
		(record) =>
			record.source === "stripe" &&
			record.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX) &&
			isActiveEntitlement(record, nowIso) &&
			(record.ruleScopeType === "site" ||
				(record.ruleScopeType === gift.ruleScopeType && record.ruleScopeKey === gift.ruleScopeKey)),
	);
}

export async function effectiveGiftExpiry(
	repositories: EmCashRepositories,
	gift: EntitlementRecord,
): Promise<string | null> {
	if (!gift.gift?.recipient || gift.gift.state !== "redeemed") return gift.expiresAt;
	const records = await repositories.entitlements.listForSubject(
		memberSubjectId(gift.gift.recipient),
	);
	return records.find((record) => record.id === gift.id)?.expiresAt ?? gift.expiresAt;
}
