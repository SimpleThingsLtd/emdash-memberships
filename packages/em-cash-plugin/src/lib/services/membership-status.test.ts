import { describe, expect, it } from "vitest";

import {
	createCountedTestRepositories,
	createTestConfig,
	createTestRepositories,
	InMemoryKv,
} from "../test-utils.js";
import {
	EM_CASH_SESSION_COOKIE,
	type RuleRecord,
	type SessionSubjectType,
	type SubjectType,
	type SubscriptionRecord,
} from "../types.js";
import { coversScope, getMembershipStatus, listMembershipPlans } from "./membership-status.js";
import { subscriptionPaymentRef } from "./subscriptions.js";

const NOW = new Date("2026-11-10T12:00:00.000Z");
const FUTURE = "2026-12-10T12:00:00.000Z";
const PAST = "2026-11-01T12:00:00.000Z";

type Repositories = ReturnType<typeof createTestRepositories>;

function subscription(overrides: Partial<SubscriptionRecord> & Pick<SubscriptionRecord, "id">) {
	return {
		stripeCustomerId: "cus_reader",
		email: "reader@example.com",
		ruleId: "rule-site",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 9,
		currency: "gbp",
		status: "active",
		currentPeriodEnd: FUTURE,
		paidThrough: FUTURE,
		cancelAtPeriodEnd: false,
		endedAt: null,
		createdAt: PAST,
		updatedAt: PAST,
		...overrides,
	} satisfies SubscriptionRecord;
}

/** Stores a subscription and the entitlement EmDash Memberships keeps beside it. */
async function addMembership(
	repositories: Repositories,
	record: SubscriptionRecord,
	entitlement: {
		status?: "active" | "expired";
		expiresAt?: string;
		subjectId?: string;
		subjectType?: SubjectType;
	} = {},
) {
	await repositories.subscriptions.upsert(record);
	await repositories.entitlements.createOnceForPayment({
		subjectType: entitlement.subjectType ?? "user",
		subjectId: entitlement.subjectId ?? `stripe:${record.stripeCustomerId}`,
		contentId: "*",
		ruleScopeType: record.ruleScopeType,
		ruleScopeKey: record.ruleScopeKey,
		ruleModel: "subscription",
		accessType: "subscription",
		source: "stripe",
		status: entitlement.status ?? "active",
		amountUsd: record.priceUsd,
		paymentRef: subscriptionPaymentRef(record.id),
		createdAt: PAST,
		expiresAt: entitlement.expiresAt ?? FUTURE,
	});
}

async function signedIn(
	repositories: Repositories,
	subjectId = "stripe:cus_reader",
	subjectType: SessionSubjectType = "user",
	expiresAt: string | null = null,
) {
	const { token } = await repositories.sessions.create({
		subjects: [{ subjectType, subjectId }],
		expiresAt,
	});
	return new Request("https://example.com/_emdash/api/plugins/em-cash/membership", {
		headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
	});
}

describe("membership status", () => {
	it("reports no membership without a session cookie", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_1" }));

		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/"),
			now: NOW,
		});

		expect(status).toEqual({ isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [] });
	});

	it("reports no membership for an unknown or expired session", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_1" }));

		const unknown = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=not-a-session` },
			}),
			now: NOW,
		});
		const expired = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories, "stripe:cus_reader", "user", PAST),
			now: NOW,
		});

		expect(unknown).toEqual({ isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [] });
		expect(expired).toEqual({ isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [] });
	});

	it("returns a member's own membership with no personal or Stripe identifiers", async () => {
		const repositories = createTestRepositories();
		await addMembership(
			repositories,
			subscription({ id: "sub_secret_123", cancelAtPeriodEnd: true }),
		);

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(Object.keys(status).sort()).toEqual(["billingMemberships", "isMember", "memberships", "pendingRequests", "signedIn"]);
		expect(status.isMember).toBe(true);
		expect(status.memberships).toHaveLength(1);
		expect(Object.keys(status.memberships[0]!).sort()).toEqual([
			"cancelAtPeriodEnd",
			"currency",
			"granted",
			"interval",
			"name",
			"paidThrough",
			"price",
			"ruleId",
			"scopeKey",
			"scopeType",
			"status",
		]);
		expect(status.memberships[0]).toEqual({
			ruleId: "rule-site",
			name: null,
			scopeType: "site",
			scopeKey: "default",
			status: "active",
			interval: "month",
			price: 9,
			currency: "gbp",
			paidThrough: FUTURE,
			cancelAtPeriodEnd: true,
			granted: false,
		});
		const serialized = JSON.stringify(status);
		for (const secret of ["reader@example.com", "cus_reader", "sub_secret_123", "stripe_sub:"]) {
			expect(serialized).not.toContain(secret);
		}
	});

	it("reports signed in for a live session even when it holds no membership", async () => {
		const repositories = createTestRepositories();

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories, "stripe:cus_buyer_of_one_article"),
			now: NOW,
		});

		expect(status).toEqual({ isMember: false, signedIn: true, memberships: [], billingMemberships: [], pendingRequests: [] });
	});

	it("reports signed out for a session with no subjects, an expired one, and a deleted one", async () => {
		const repositories = createTestRepositories();
		const empty = await repositories.sessions.create({ subjects: [], expiresAt: null });
		const deleted = await signedIn(repositories);
		const deletedToken = deleted.headers.get("cookie")!.split("=")[1]!;
		await repositories.sessions.delete(deletedToken);

		for (const request of [
			new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${empty.token}` },
			}),
			await signedIn(repositories, "stripe:cus_reader", "user", PAST),
			deleted,
		]) {
			expect((await getMembershipStatus({ repositories, request, now: NOW })).signedIn).toBe(false);
		}
	});

	it("reports signed in for a reader signed in by email who holds nothing", async () => {
		const repositories = createTestRepositories();

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories, "member:someone@example.com", "member"),
			now: NOW,
		});

		expect(status.signedIn).toBe(true);
		expect(JSON.stringify(status)).not.toContain("someone@example.com");
	});

	it("finds a membership held under a Stripe customer subject", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_1", email: null }), {
			subjectId: "stripe:cus_reader",
		});

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories, "stripe:cus_reader", "user"),
			now: NOW,
		});

		expect(status.memberships.map((item) => item.ruleId)).toEqual(["rule-site"]);
	});

	it("leaves out expired and ended memberships", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_lapsed" }), { expiresAt: PAST });
		await addMembership(
			repositories,
			subscription({ id: "sub_ended", status: "canceled", endedAt: PAST }),
			{ status: "expired", expiresAt: PAST },
		);
		await addMembership(
			repositories,
			subscription({ id: "sub_unpaid", status: "unpaid" }),
			{ status: "expired" },
		);

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(status).toMatchObject({ isMember: false, signedIn: true, memberships: [] });
		expect(status.billingMemberships).toHaveLength(3);
		expect(status.billingMemberships.every((membership) => !membership.hasAccess)).toBe(true);
	});

	it("keeps a membership whose renewal failed while the grace period lasts", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_late", status: "past_due" }), {
			expiresAt: "2026-11-11T00:00:00.000Z",
		});

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(status.memberships).toEqual([expect.objectContaining({ status: "past_due" })]);
	});

	it("never returns another reader's membership", async () => {
		const repositories = createTestRepositories();
		await addMembership(
			repositories,
			subscription({ id: "sub_other", email: "other@example.com", stripeCustomerId: "cus_other" }),
		);
		await addMembership(
			repositories,
			subscription({ id: "sub_mine", ruleId: "rule-videos", ruleScopeType: "collection", ruleScopeKey: "videos" }),
		);

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(status.memberships.map((item) => item.ruleId)).toEqual(["rule-videos"]);
		expect(JSON.stringify(status)).not.toContain("other@example.com");
	});

	it("ignores one-off purchases and day passes held by the same reader", async () => {
		const repositories = createTestRepositories();
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user",
			subjectId: "stripe:cus_reader",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "day-pass",
			accessType: "pass_24h",
			source: "stripe",
			status: "active",
			amountUsd: 2,
			paymentRef: "stripe:pi_pass",
			createdAt: PAST,
			expiresAt: FUTURE,
		});

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(status).toEqual({ isMember: false, signedIn: true, memberships: [], billingMemberships: [], pendingRequests: [] });
	});

	it("reports nothing for a stored session keyed by an email", async () => {
		const kv = new InMemoryKv();
		const repositories = createTestRepositories({ kv });
		await addMembership(repositories, subscription({ id: "sub_1" }), {
			subjectType: "email",
			subjectId: "reader@example.com",
		});
		await kv.set("session:email-session", {
			subjectType: "email",
			subjectId: "reader@example.com",
			createdAt: PAST,
			expiresAt: null,
		});

		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=email-session` },
			}),
			now: NOW,
		});

		expect(status).toEqual({ isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [] });
	});

	it("ignores a membership entitlement held by an email address", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_1" }), {
			subjectType: "email",
			subjectId: "stripe:cus_reader",
		});

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(status.isMember).toBe(false);
	});

	it("reports the memberships of every Stripe customer the session holds", async () => {
		const repositories = createTestRepositories();
		await addMembership(repositories, subscription({ id: "sub_a", stripeCustomerId: "cus_a" }));
		await addMembership(
			repositories,
			subscription({
				id: "sub_b",
				stripeCustomerId: "cus_b",
				ruleId: "rule-videos",
				ruleScopeType: "collection",
				ruleScopeKey: "videos",
			}),
		);
		const { token } = await repositories.sessions.create({
			subjects: [
				{ subjectType: "user", subjectId: "stripe:cus_b" },
				{ subjectType: "user", subjectId: "stripe:cus_a" },
			],
			expiresAt: null,
		});

		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			}),
			now: NOW,
		});

		expect(status.memberships.map((item) => item.ruleId).sort()).toEqual([
			"rule-site",
			"rule-videos",
		]);
	});

	it("reads a full session's 25 subjects in a fixed number of queries", async () => {
		const { repositories, counter } = createCountedTestRepositories();
		const subjects = Array.from({ length: 25 }, (_, index) => ({
			subjectType: "user" as const,
			subjectId: `stripe:cus_${String(index).padStart(2, "0")}`,
		}));
		// Memberships on the oldest subject and one in the middle.
		await addMembership(repositories, subscription({ id: "sub_last", stripeCustomerId: "cus_24" }));
		await addMembership(
			repositories,
			subscription({ id: "sub_middle", stripeCustomerId: "cus_12", ruleId: "rule-other" }),
		);
		const { token } = await repositories.sessions.create({ subjects, expiresAt: null });

		counter.reset();
		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			}),
			now: NOW,
		});
		// Newer subjects first, as before.
		expect(status.memberships.map((membership) => membership.ruleId)).toEqual(["rule-other", "rule-site"]);
		// The session, one entitlement query, one read of both subscription
		// records, one read of both plans' rules (for their names).
		expect(counter.byCall).toEqual({
			"kv.get": 1,
			"entitlements.query": 1,
			"subscriptions.getMany": 1,
			"subscriptions.query": 1,
			"rules.getMany": 1,
		});
	});

	it("reports a record from before currencies existed in US dollars", async () => {
		const repositories = createTestRepositories();
		const legacy = subscription({ id: "sub_legacy" });
		delete (legacy as Partial<SubscriptionRecord>).currency;
		await addMembership(repositories, legacy);

		const status = await getMembershipStatus({
			repositories,
			request: await signedIn(repositories),
			now: NOW,
		});

		expect(status.memberships[0]?.currency).toBe("usd");
	});
});

describe("coversScope", () => {
	const site = { scopeType: "site" as const, scopeKey: "default" };
	const videos = { scopeType: "collection" as const, scopeKey: "videos" };
	const oneVideo = { scopeType: "content" as const, scopeKey: "videos/morning-flow" };

	it("lets a site membership cover everything", () => {
		expect(coversScope([site], site)).toBe(true);
		expect(coversScope([site], videos)).toBe(true);
		expect(coversScope([site], oneVideo)).toBe(true);
	});

	it("lets a collection membership cover the collection and every entry in it", () => {
		expect(coversScope([videos], videos)).toBe(true);
		expect(coversScope([videos], oneVideo)).toBe(true);
		expect(coversScope([videos], { scopeType: "content", scopeKey: "posts/morning-flow" })).toBe(
			false,
		);
		expect(coversScope([videos], { scopeType: "collection", scopeKey: "posts" })).toBe(false);
		expect(coversScope([videos], site)).toBe(false);
	});

	it("lets a content membership cover exactly that entry", () => {
		expect(coversScope([oneVideo], oneVideo)).toBe(true);
		expect(coversScope([oneVideo], { scopeType: "content", scopeKey: "videos/evening-flow" })).toBe(
			false,
		);
		expect(coversScope([oneVideo], videos)).toBe(false);
		expect(coversScope([oneVideo], site)).toBe(false);
	});

	it("covers nothing without memberships or for a collection-like prefix", () => {
		expect(coversScope([], site)).toBe(false);
		expect(coversScope([videos], { scopeType: "content", scopeKey: "videos-extra/a" })).toBe(false);
		expect(coversScope([videos], { scopeType: "content", scopeKey: "videos" })).toBe(false);
	});
});

describe("membership plans", () => {
	function rule(overrides: Partial<RuleRecord> & Pick<RuleRecord, "id">): RuleRecord {
		return {
			scopeType: "site",
			scopeKey: "default",
			model: "subscription",
			priceUsd: 9,
			interval: "month",
			yearlyPriceUsd: null,
			trialDays: null,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: PAST,
			updatedAt: PAST,
			...overrides,
		};
	}

	it("lists only site and collection memberships, with offers and currency", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(
			rule({ id: "rule-videos", scopeType: "collection", scopeKey: "videos", priceUsd: 12, trialDays: 7 }),
		);
		await repositories.rules.create(rule({ id: "rule-site", yearlyPriceUsd: 90 }));
		await repositories.rules.create(
			rule({ id: "rule-one-video", scopeType: "content", scopeKey: "videos/morning-flow" }),
		);
		await repositories.rules.create(rule({ id: "rule-pass", model: "day-pass", priceUsd: 2 }));
		await repositories.rules.create(
			rule({ id: "rule-article", scopeType: "collection", scopeKey: "posts", model: "per-article" }),
		);

		const plans = await listMembershipPlans({
			repositories,
			config: createTestConfig({ currency: "gbp" }),
		});

		expect(plans).toEqual([
			{
				ruleId: "rule-site",
				name: null,
				description: null,
				scopeType: "site",
				scopeKey: "default",
				offers: [
					{ interval: "month", price: 9 },
					{ interval: "year", price: 90 },
				],
				trialDays: null,
				currency: "gbp",
				kind: "paid",
				requiresApproval: false,
			},
			{
				ruleId: "rule-videos",
				name: null,
				description: null,
				scopeType: "collection",
				scopeKey: "videos",
				offers: [{ interval: "month", price: 12 }],
				trialDays: 7,
				currency: "gbp",
				kind: "paid",
				requiresApproval: false,
			},
		]);
	});

	it("lists nothing when no membership plans exist", async () => {
		const plans = await listMembershipPlans({
			repositories: createTestRepositories(),
			config: createTestConfig(),
		});

		expect(plans).toEqual([]);
	});
});
