import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { KVAccess } from "emdash";

import { createCountedTestRepositories } from "../test-utils.js";
import type { EntitlementRecord, SubscriptionRecord } from "../types.js";
import { maybeSignOutEndedSubscriptionReader } from "./membership-signout.js";
import { subjectFor, subscriptionPaymentRef } from "./subscriptions.js";

type Repositories = ReturnType<typeof createCountedTestRepositories>["repositories"];

/*
 * Signing a reader out when their subscription ends outright in Stripe.
 * `record.endedOccurrence` is the exact moment subscriptions.ts also
 * records the `subscription.ended` member event (see its own tests for
 * that), so these tests build the record already carrying it, the way the
 * sync leaves it.
 */

const NOW = new Date("2026-12-01T12:00:00.000Z");
const EMAIL = "reader@example.com";

function endedRecord(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
	return {
		id: "sub_1",
		stripeCustomerId: "cus_1",
		email: EMAIL,
		ruleId: "rule-site",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 9,
		currency: "usd",
		status: "canceled",
		currentPeriodEnd: "2026-11-01T12:00:00.000Z",
		paidThrough: "2026-11-01T12:00:00.000Z",
		cancelAtPeriodEnd: false,
		endedAt: NOW.toISOString(),
		createdAt: "2026-10-01T00:00:00.000Z",
		updatedAt: NOW.toISOString(),
		endedOccurrence: { occurrence: "sub_1/3", at: NOW.toISOString() },
		...overrides,
	};
}

function setup() {
	const { repositories, storage, kv } = createCountedTestRepositories();
	return { kv, repositories, storage };
}

async function signOut(
	repositories: Repositories,
	kv: KVAccess | null | undefined,
	record: SubscriptionRecord,
	overrides: { enabled?: boolean; now?: Date } = {},
) {
	return maybeSignOutEndedSubscriptionReader({
		repositories,
		kv,
		enabled: overrides.enabled ?? true,
		record,
		subject: subjectFor(record),
		paymentRef: subscriptionPaymentRef(record.id),
		now: overrides.now ?? NOW,
	});
}

describe("signing a reader out when their subscription ends outright", () => {
	// Sessions are created with the real clock. `revokeMemberSessions` skips
	// anything created after the cutoff it is given, so the clock is frozen
	// at `NOW` (and the cutoffs below are at or after it) for every session
	// created in these tests to be in scope.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("revokes every session holding the subscription's own subject, and leaves an unrelated session", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		const own1 = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });
		const own2 = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });
		const other = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_other" }], expiresAt: null });

		const result = await signOut(repositories, kv, record);

		expect(result).toEqual({ signedOut: true });
		expect(await repositories.sessions.get(own1.token)).toBeNull();
		expect(await repositories.sessions.get(own2.token)).toBeNull();
		expect(await repositories.sessions.get(other.token)).not.toBeNull();
	});

	it("records the sign-out in the member's event history, naming the subscription and not just any sign-out", async () => {
		const { kv, repositories, storage } = setup();
		const record = endedRecord();
		await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });

		await signOut(repositories, kv, record);

		const events = (await storage.member_events.query({ where: { type: "member.signed_out" } })).items;
		expect(events).toHaveLength(1);
		expect(events[0]!.data).toMatchObject({ type: "member.signed_out", actor: "system:subscription-ended" });
	});

	it("does nothing when the setting is off", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });

		expect(await signOut(repositories, kv, record, { enabled: false })).toBeNull();
		expect(await repositories.sessions.get(session.token)).not.toBeNull();
	});

	it("does nothing without a way to reach the session store", async () => {
		const { repositories } = setup();
		const record = endedRecord();
		expect(await signOut(repositories, null, record)).toBeNull();
		expect(await signOut(repositories, undefined, record)).toBeNull();
	});

	it("does nothing for a subscription that has not just ended", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord({ status: "active", endedOccurrence: undefined });
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });

		expect(await signOut(repositories, kv, record)).toBeNull();
		expect(await repositories.sessions.get(session.token)).not.toBeNull();
	});

	it("is claimed once, so a repeated or out-of-order webhook for the same ending signs out only once", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });

		const first = await signOut(repositories, kv, record);
		const second = await signOut(repositories, kv, record);
		// A later, duplicate delivery with a slightly different clock reading
		// still hits the same claim key (it is keyed by the frozen occurrence).
		const third = await signOut(repositories, kv, record, { now: new Date(NOW.getTime() + 1000) });

		expect(first).toEqual({ signedOut: true });
		expect(second).toBeNull();
		expect(third).toBeNull();
	});

	it("never signs out a reader who still holds a live owner grant under the same email", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });
		await repositories.entitlements.put({
			id: "grant-1",
			subjectType: "member",
			subjectId: `member:${EMAIL}`,
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "subscription",
			ruleId: "rule-site",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: "grant:grant-1",
			createdAt: NOW.toISOString(),
			expiresAt: null,
		} as EntitlementRecord);

		expect(await signOut(repositories, kv, record)).toEqual({ signedOut: false });
		expect(await repositories.sessions.get(session.token)).not.toBeNull();
	});

	it("never signs out a reader whose other Stripe customer, linked by the same email, still holds a live purchase", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });
		await repositories.readers.recordIdentity({ email: EMAIL, stripeCustomerId: "cus_2", now: NOW });
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user",
			subjectId: "stripe:cus_2",
			contentId: "posts/other-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/other-article",
			ruleModel: "per-article",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 1,
			paymentRef: "stripe:pi_other",
			createdAt: NOW.toISOString(),
			expiresAt: null,
		});

		expect(await signOut(repositories, kv, record)).toEqual({ signedOut: false });
		expect(await repositories.sessions.get(session.token)).not.toBeNull();
	});

	it("never signs out a reader who still holds a live complimentary team seat under the same email", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });
		await repositories.entitlements.put({
			id: "comp-team-1",
			subjectType: "member",
			subjectId: "member:owner@example.com",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "subscription",
			ruleId: "rule-team",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: "grant:comp-team-1",
			createdAt: NOW.toISOString(),
			expiresAt: null,
			teamManaged: true,
			complimentaryTeam: {
				seats: 3,
				maxSeats: 3,
				members: ["seat1@example.com", EMAIL],
				invites: [],
				creationDigest: "digest",
			},
		} as EntitlementRecord);

		expect(await signOut(repositories, kv, record)).toEqual({ signedOut: false });
		expect(await repositories.sessions.get(session.token)).not.toBeNull();
	});

	it("ignores the ended subscription's own entitlement when deciding, even if it has not caught up yet", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user",
			subjectId: "stripe:cus_1",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "subscription",
			accessType: "subscription",
			source: "stripe",
			status: "active",
			amountUsd: 9,
			paymentRef: subscriptionPaymentRef(record.id),
			createdAt: NOW.toISOString(),
			expiresAt: "2099-01-01T00:00:00.000Z",
		});

		expect(await signOut(repositories, kv, record)).toEqual({ signedOut: true });
		expect(await repositories.sessions.get(session.token)).toBeNull();
	});

	it("revokes sessions even for a reader with no email on the subscription, keyed off the Stripe customer instead", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord({ email: null });
		const session = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_1" }], expiresAt: null });

		expect(await signOut(repositories, kv, record)).toEqual({ signedOut: true });
		expect(await repositories.sessions.get(session.token)).toBeNull();
	});

	/*
	 * Two subscriptions under the same mailbox, each on its own device,
	 * ending close together in the order that defeats a naive "claim it
	 * before deciding" design: the first ending's own check still sees the
	 * second looking live (an ordinary race between two independent webhook
	 * deliveries), so it correctly does nothing -- but the fix must not
	 * spend anything deciding that, and the second ending must sweep up the
	 * first ending's session once it is the one that finds nothing else
	 * live anywhere.
	 */
	it("recovers a session an earlier ending's race left behind, once a later ending for the same mailbox finds nothing else live", async () => {
		const { kv, repositories } = setup();
		const recordA = endedRecord({ id: "sub_A", stripeCustomerId: "cus_A", endedOccurrence: { occurrence: "sub_A/1", at: NOW.toISOString() } });
		const recordB = endedRecord({ id: "sub_B", stripeCustomerId: "cus_B", endedOccurrence: { occurrence: "sub_B/1", at: NOW.toISOString() } });
		await repositories.readers.recordIdentity({ email: EMAIL, stripeCustomerId: "cus_A", now: NOW });
		await repositories.readers.recordIdentity({ email: EMAIL, stripeCustomerId: "cus_B", now: NOW });
		const sessionA = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_A" }], expiresAt: null });
		const sessionB = await repositories.sessions.create({ subjects: [{ subjectType: "user", subjectId: "stripe:cus_B" }], expiresAt: null });
		// B's own entitlement has not caught up to its cancellation yet when
		// A's ending is processed: from A's point of view, B still looks live.
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user", subjectId: "stripe:cus_B", contentId: "*",
			ruleScopeType: "site", ruleScopeKey: "default", ruleModel: "subscription", accessType: "subscription",
			source: "stripe", status: "active", amountUsd: 9,
			paymentRef: subscriptionPaymentRef(recordB.id), createdAt: NOW.toISOString(), expiresAt: "2099-01-01T00:00:00.000Z",
		});

		const resultA = await signOut(repositories, kv, recordA);

		expect(resultA).toEqual({ signedOut: false });
		expect(await repositories.sessions.get(sessionA.token)).not.toBeNull();
		expect(await repositories.sessions.get(sessionB.token)).not.toBeNull();

		// B's cancellation now actually syncs: its own entitlement reflects
		// the ending, and nothing else in the mailbox is live.
		await repositories.entitlements.put({
			id: "cus_B-ended", subjectType: "user", subjectId: "stripe:cus_B", contentId: "*",
			ruleScopeType: "site", ruleScopeKey: "default", ruleModel: "subscription", accessType: "subscription",
			source: "stripe", status: "canceled", amountUsd: 9,
			paymentRef: subscriptionPaymentRef(recordB.id), createdAt: NOW.toISOString(), expiresAt: "2099-01-01T00:00:00.000Z",
		} as EntitlementRecord);

		const resultB = await signOut(repositories, kv, recordB);

		expect(resultB).toEqual({ signedOut: true });
		// Not just B's own session: A's, which the earlier race left behind
		// with nothing it could do about it, is swept up too.
		expect(await repositories.sessions.get(sessionA.token)).toBeNull();
		expect(await repositories.sessions.get(sessionB.token)).toBeNull();
	});

	/*
	 * A session can hold a second Stripe customer created under a different
	 * typed email at checkout (decisions 13/14). A check that only follows
	 * the ending subscription's own linked email never finds that sibling,
	 * so it must not let a whole-session revoke sweep it away regardless.
	 */
	it("never signs out a session that also holds a live purchase under a different typed email", async () => {
		const { kv, repositories } = setup();
		const record = endedRecord();
		// One browser session holding both: the ending subscription's own
		// customer, and a one-off purchase's customer from a different typed
		// email, never linked to this subscription's email by any reader
		// record.
		const session = await repositories.sessions.create({
			subjects: [
				{ subjectType: "user", subjectId: "stripe:cus_1" },
				{ subjectType: "user", subjectId: "stripe:cus_other_email" },
			],
			expiresAt: null,
		});
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user", subjectId: "stripe:cus_other_email", contentId: "posts/other-article",
			ruleScopeType: "content", ruleScopeKey: "posts/other-article", ruleModel: "per-article", accessType: "single",
			source: "stripe", status: "active", amountUsd: 1,
			paymentRef: "stripe:pi_other_email", createdAt: NOW.toISOString(), expiresAt: null,
		});

		expect(await signOut(repositories, kv, record)).toEqual({ signedOut: false });
		expect(await repositories.sessions.get(session.token)).not.toBeNull();
	});
});
