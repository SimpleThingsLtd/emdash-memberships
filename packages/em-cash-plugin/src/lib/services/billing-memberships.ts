import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { SessionSubject, SubscriptionRecord } from "../types.js";
import { expandVerifiedSessionSubjects } from "./reader-session.js";

/** An opaque selector, not an authorization token. Ownership is always checked separately. */
export function billingMembershipKey(subscriptionId: string): Promise<string> {
	return sha256Hex(`em-cash:billing-membership:v1:${subscriptionId}`);
}

/** Billing remains manageable after access ends, including customers beyond the stored session cap. */
export async function sessionBillingRecords(
	repositories: EmCashRepositories,
	subjects: readonly SessionSubject[],
): Promise<SubscriptionRecord[]> {
	const ownedSubjects = await expandVerifiedSessionSubjects(repositories, subjects);
	const customerIds = new Set(
		ownedSubjects
			.filter((subject) => subject.subjectType === "user" && subject.subjectId.startsWith("stripe:cus_"))
			.map((subject) => subject.subjectId.slice("stripe:".length)),
	);
	const records = new Map<string, SubscriptionRecord>();
	for (const record of await repositories.subscriptions.listByCustomers([...customerIds])) {
		if (record.stripeCustomerId && customerIds.has(record.stripeCustomerId)) records.set(record.id, record);
	}
	return [...records.values()].sort(
		(left, right) => right.createdAt.localeCompare(left.createdAt) || left.id.localeCompare(right.id),
	);
}
