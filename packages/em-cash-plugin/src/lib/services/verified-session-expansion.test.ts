import { beforeEach, describe, expect, it, vi } from "vitest";

import { MAX_SESSION_SUBJECTS } from "../repositories/session.js";
import { createEntitlementsRepository } from "../repositories/entitlements.js";
import { createTestConfig, createTestContent, createTestRepositories, InMemoryStorageCollection } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type EntitlementRecord, type RuleRecord, type SessionSubject, type SubscriptionRecord } from "../types.js";
import { resolveAccess } from "./access.js";
import { billingMembershipKey } from "./billing-memberships.js";
import { getMembershipStatus } from "./membership-status.js";
import { currentSession, expandVerifiedSessionSubjects, sessionSubjects } from "./reader-session.js";
import { completeSignIn, createSignInToken } from "./sign-in.js";
import { startVerifiedSubscriptionCheckout } from "./subscription-checkout.js";
import { openBillingPortal, subscriptionPaymentRef } from "./subscriptions.js";

const stripe = vi.hoisted(() => ({ portal: vi.fn() }));
vi.mock("../payments/stripe-subscriptions.js", async (original) => ({
	...await original<typeof import("../payments/stripe-subscriptions.js")>(),
	createStripeBillingPortalSession: stripe.portal,
}));

const now = new Date("2026-11-17T12:00:00.000Z");
const email = "owner@example.com";
const config = createTestConfig({ stripeSecretKey: "sk_test_identity", publicSiteUrl: "https://example.com" });
const rule: RuleRecord = {
	id: "rule-expansion", scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 25,
	interval: "month", yearlyPriceUsd: null, trialDays: null, previewMode: "truncate", previewWords: 10,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const record: SubscriptionRecord = {
	id: "sub_old", stripeCustomerId: "cus_old", email, ruleId: rule.id,
	ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 20, currency: "usd",
	status: "past_due", currentPeriodEnd: "2026-12-01T12:00:00.000Z", paidThrough: "2026-10-01T12:00:00.000Z",
	cancelAtPeriodEnd: false, endedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
type Repositories = ReturnType<typeof createTestRepositories>;
async function setup() {
	const repositories = createTestRepositories();
	await repositories.rules.create(rule);
	await repositories.subscriptions.upsert(record);
	await repositories.readers.recordIdentity({ email, stripeCustomerId: "cus_old", now: new Date(now.getTime() - 60_000) });
	for (let index = 0; index < MAX_SESSION_SUBJECTS + 2; index += 1) {
		await repositories.readers.recordIdentity({ email, stripeCustomerId: `cus_new_${index}`, now: new Date(now.getTime() + index) });
	}
	return repositories;
}
async function browser(repositories: Repositories, subjects: SessionSubject[]) {
	const { token } = await repositories.sessions.create({ subjects, expiresAt: null });
	return new Request("https://example.com/account?email=owner%40example.com", {
		headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
	});
}
async function verifiedBrowser(repositories: Repositories) {
	const { token, tokenHash } = await createSignInToken();
	await repositories.signInTokens.create(tokenHash, {
		emailKey: email, createdAt: now.toISOString(), expiresAt: "2026-11-17T12:15:00.000Z", returnPath: "/account", usedAt: null,
	});
	const result = await completeSignIn({ repositories, request: new Request("https://example.com/account"), token, now });
	const cookie = result.cookies![0]!;
	return new Request("https://example.com/account", { headers: { cookie: `${cookie.name}=${cookie.value}` } });
}
beforeEach(() => stripe.portal.mockReset().mockResolvedValue({ enabled: true, url: "https://billing.stripe.com/mock" }));

describe("verified mailbox customer expansion", () => {
	it("keeps an older billing customer reachable after fresh sign-in without enlarging stored sessions", async () => {
		const repositories = await setup();
		const request = await verifiedBrowser(repositories);
		const stored = (await currentSession(repositories, request, now))!;
		expect(stored.session.subjects).toHaveLength(MAX_SESSION_SUBJECTS);
		expect(stored.session.subjects).not.toContainEqual({ subjectType: "user", subjectId: "stripe:cus_old" });
		expect(await sessionSubjects(repositories, request, now)).toContainEqual({ subjectType: "user", subjectId: "stripe:cus_old" });

		const view = await getMembershipStatus({ repositories, request, now });
		expect(view).toMatchObject({ signedIn: true, isMember: false, memberships: [] });
		expect(view.billingMemberships).toHaveLength(1);
		expect(view.billingMemberships[0]).toMatchObject({ status: "past_due", hasAccess: false, price: 20 });
		const portal = await openBillingPortal({ repositories, config, request, now, membershipKey: view.billingMemberships[0]!.membershipKey });
		expect(portal.url).toBeTruthy();
		expect(stripe.portal).toHaveBeenCalledWith(expect.objectContaining({ customerId: "cus_old" }));
		expect((await startVerifiedSubscriptionCheckout({ repositories, config, request, rule, interval: "month", now })).managementUrl).toBe("/account");
		expect((await repositories.sessions.get(stored.token))!.subjects).toHaveLength(MAX_SESSION_SUBJECTS);
		for (const value of [email, "cus_old", "sub_old"]) expect(JSON.stringify(view)).not.toContain(value);
	});

	it("uses an older owned customer for both membership status and protected content access", async () => {
		const repositories = await setup();
		await repositories.subscriptions.upsert({ ...record, status: "active", paidThrough: "2099-12-01T12:00:00.000Z" });
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user", subjectId: "stripe:cus_old", contentId: "*", ruleScopeType: "site", ruleScopeKey: "default",
			ruleModel: "subscription", accessType: "subscription", source: "stripe", status: "active", amountUsd: 20,
			paymentRef: subscriptionPaymentRef(record.id), createdAt: now.toISOString(), expiresAt: "2099-12-01T12:00:00.000Z",
		});
		const request = await verifiedBrowser(repositories);
		expect(await getMembershipStatus({ repositories, request, now })).toMatchObject({ isMember: true, billingMemberships: [{ hasAccess: true }] });
		expect(await resolveAccess({ repositories, config, request, content: createTestContent(), requestKind: "browser" })).toMatchObject({
			allowed: true, reason: "entitlement_subscription",
		});
	});

	it("finds mappings repaired after this browser originally proved its mailbox", async () => {
		const repositories = createTestRepositories();
		const request = await browser(repositories, [{ subjectType: "member", subjectId: `member:${email}` }]);
		expect(await sessionSubjects(repositories, request, now)).toHaveLength(1);
		await repositories.readers.recordIdentity({ email, stripeCustomerId: "cus_repaired", now });
		expect(await sessionSubjects(repositories, request, now)).toContainEqual({ subjectType: "user", subjectId: "stripe:cus_repaired" });
	});

	it("reads an older entitlement beyond 100 customers without exceeding D1's query parameter limit", async () => {
		const repositories = await setup();
		const storage = new InMemoryStorageCollection<EntitlementRecord>();
		const query = storage.query.bind(storage);
		vi.spyOn(storage, "query").mockImplementation((input) => {
			const ids = (input?.where?.subjectId as { in?: string[] } | undefined)?.in;
			if (ids && ids.length > 90) throw new Error("too many SQL variables");
			return query(input);
		});
		repositories.entitlements = createEntitlementsRepository(storage);
		for (let index = 0; index < 120; index += 1) {
			await repositories.readers.recordIdentity({ email, stripeCustomerId: `cus_many_${index}`, now });
		}
		await repositories.entitlements.createOnceForPayment({
			subjectType: "user", subjectId: "stripe:cus_old", contentId: "*", ruleScopeType: "site", ruleScopeKey: "default",
			ruleModel: "subscription", accessType: "subscription", source: "stripe", status: "active", amountUsd: 20,
			paymentRef: subscriptionPaymentRef(record.id), createdAt: now.toISOString(), expiresAt: "2099-12-01T12:00:00.000Z",
		});
		const request = await verifiedBrowser(repositories);
		expect((await sessionSubjects(repositories, request, now)).length).toBeGreaterThan(100);
		expect(await resolveAccess({ repositories, config, request, content: createTestContent(), requestKind: "browser" })).toMatchObject({
			allowed: true, reason: "entitlement_subscription",
		});
	});

	it("does not expand a typed address or the email on an unverified customer's record", async () => {
		const repositories = await setup();
		await repositories.readers.recordIdentity({ email, stripeCustomerId: "cus_unverified", now });
		for (const subjects of [[], [{ subjectType: "user" as const, subjectId: "stripe:cus_unverified" }]]) {
			const request = await browser(repositories, subjects);
			expect(await sessionSubjects(repositories, request, now)).not.toContainEqual({ subjectType: "user", subjectId: "stripe:cus_old" });
			expect((await getMembershipStatus({ repositories, request, now })).billingMemberships).toEqual([]);
			expect((await openBillingPortal({ repositories, config, request, now, membershipKey: await billingMembershipKey("sub_old") })).url).toBeUndefined();
		}
		expect(stripe.portal).not.toHaveBeenCalled();
	});

	it("does not expand an unrelated proved mailbox or authorize a tampered billing selector", async () => {
		const repositories = await setup();
		await repositories.subscriptions.upsert({ ...record, id: "sub_other", stripeCustomerId: "cus_other", email: "other@example.com" });
		await repositories.readers.recordIdentity({ email: "other@example.com", stripeCustomerId: "cus_other", now });
		const unknown = await browser(repositories, [{ subjectType: "member", subjectId: "member:unknown@example.com" }]);
		expect((await getMembershipStatus({ repositories, request: unknown, now })).billingMemberships).toEqual([]);
		const request = await verifiedBrowser(repositories);
		expect((await openBillingPortal({ repositories, config, request, now, membershipKey: await billingMembershipKey("sub_other") })).url).toBeUndefined();
		expect(stripe.portal).not.toHaveBeenCalled();
	});

	it("requires a canonical member subject and deduplicates every derived customer", async () => {
		const repositories = await setup();
		const lookup = vi.spyOn(repositories.readers, "listByEmailKey");
		await expandVerifiedSessionSubjects(repositories, [
			{ subjectType: "user", subjectId: `member:${email}` },
			{ subjectType: "member", subjectId: "member:OWNER@example.com" },
		]);
		expect(lookup).not.toHaveBeenCalled();
		const subjects = await expandVerifiedSessionSubjects(repositories, [
			{ subjectType: "member", subjectId: `member:${email}` },
			{ subjectType: "user", subjectId: "stripe:cus_old" },
		]);
		expect(subjects.filter((subject) => subject.subjectId === "stripe:cus_old")).toHaveLength(1);
	});
});
