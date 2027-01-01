import { beforeEach, describe, expect, it, vi } from "vitest";

const stripe = vi.hoisted(() => ({ create: vi.fn(), retrieve: vi.fn() }));
vi.mock("stripe", () => ({ default: class { checkout = { sessions: stripe }; } }));

import { createCountedTestRepositories, createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import { eraseMember } from "../member-tools/erase.js";
import { DEFAULT_READER_SIGN_IN } from "../reader-signin-policy.js";
import { EM_CASH_SIGNIN_TOKEN_PARAM, type CheckoutRouteInput, type RuleRecord, type SessionSubject, type SubscriptionRecord } from "../types.js";
import { handleCheckout } from "./checkout.js";
import { currentSession } from "./reader-session.js";
import { completeSignIn, requestSignInLink } from "./sign-in.js";
import { startVerifiedSubscriptionCheckout } from "./subscription-checkout.js";

// The mailbox-verification tests below issue several sign-in link requests for
// one address within the same instant to exercise the 15-minute address
// bucket, so the separate one-per-minute bucket is turned off here.
const config = createTestConfig({ stripeSecretKey: "sk_test_example", publicSiteUrl: "https://example.com", currency: "gbp",
	readerSignIn: { ...DEFAULT_READER_SIGN_IN, maxLinksPerEmailPerMinute: 0 } });
const now = new Date("2026-11-17T22:00:00.000Z");
const plan: RuleRecord = {
	id: "rule-membership", scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 25,
	interval: "month", yearlyPriceUsd: 250, trialDays: null, previewMode: "truncate", previewWords: 10,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const baseRequest = new Request("https://example.com/_emdash/api/plugins/em-cash/checkout", { method: "POST" });
const payload = { action: "create", ruleId: plan.id, returnPath: "/membership" } as const;

async function setup(subjects: SessionSubject[] = [{ subjectType: "member", subjectId: "member:buyer@example.com" }], repositories = createTestRepositories()) {
	await repositories.rules.create(plan);
	const { token } = await repositories.sessions.create({ subjects, expiresAt: "2099-01-01T00:00:00.000Z" });
	const request = new Request(baseRequest, { headers: { cookie: `em_cash_session=${token}` } });
	return { repositories, request };
}

function subscription(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
	return {
		id: "sub_imported", stripeCustomerId: "cus_old", email: "buyer@example.com", ruleId: "rule-retired-20",
		ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 20, currency: "gbp",
		status: "active", currentPeriodEnd: "2099-01-01T00:00:00.000Z", paidThrough: "2099-01-01T00:00:00.000Z",
		cancelAtPeriodEnd: false, endedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
		...overrides,
	};
}

function checkout(input: Awaited<ReturnType<typeof setup>>, value: CheckoutRouteInput = payload) {
	return handleCheckout({ ...input, config, payload: value, resolveContent: async () => createTestContent(), readerId: "reader-1" });
}

beforeEach(() => {
	stripe.create.mockReset().mockResolvedValue({ id: "cs_test_new", url: "https://checkout.stripe.com/new" });
	stripe.retrieve.mockReset().mockResolvedValue({ id: "cs_test_new", mode: "subscription", livemode: false, status: "open", url: "https://checkout.stripe.com/new", subscription: null });
});

describe("verified subscription checkout", () => {
	it.each(["canceled", "incomplete_expired"] as const)("preserves the trial eligibility of an erased %s subscription", async (status) => {
		const { repositories, kv, storage } = createCountedTestRepositories();
		const email = "buyer@example.com";
		await repositories.subscriptions.upsert(subscription({ status, stripeCustomerId: null, paidThrough: null }));
		await eraseMember({ kv, storage, log: { info: vi.fn() } }, repositories, config, email, "admin", crypto.randomUUID());
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(JSON.stringify(await kv.list())).not.toContain(email);
		const input = await setup(undefined, repositories);
		await repositories.rules.update(plan.id, { trialDays: 14, updatedAt: now.toISOString() });
		expect(await checkout(input)).toMatchObject({ sessionId: "cs_test_new" });
		expect(stripe.create.mock.calls[0][0].subscription_data.trial_period_days).toBe(status === "canceled" ? undefined : 14);
	});

	it.each([
		{ prior: false, email: "buyer@example.com", trial: 14 },
		{ prior: true, email: "buyer@example.com", trial: undefined },
		{ prior: true, email: "other@example.com", trial: 14 },
	])("offers a trial only on the verified reader's first subscription: %o", async ({ prior, email, trial }) => {
		const input = await setup();
		await input.repositories.rules.update(plan.id, { trialDays: 14, updatedAt: now.toISOString() });
		if (prior) {
			await input.repositories.subscriptions.upsert(subscription({
				email, status: "canceled", endedAt: "2020-01-01T00:00:00Z", paidThrough: "2020-01-01T00:00:00Z",
			}));
		}
		expect(await checkout(input)).toMatchObject({ sessionId: "cs_test_new" });
		expect(stripe.create.mock.calls[0][0].subscription_data.trial_period_days).toBe(trial);
	});

	it("closes every new checkout before processor calls or durable claims during maintenance", async () => {
		const input = await setup();
		const claim = vi.spyOn(input.repositories.checkoutAttempts, "saveById");
		const result = await handleCheckout({ ...input, config: { ...config, checkoutEnabled: false }, payload, resolveContent: async () => createTestContent() });
		expect(result).toMatchObject({ enabled: false, error: expect.stringContaining("temporarily unavailable") });
		expect(stripe.create).not.toHaveBeenCalled();
		expect(claim).not.toHaveBeenCalled();
	});
	it("blocks an imported £20 member from buying the £25 offer, regardless of the retired rule", async () => {
		const input = await setup();
		await input.repositories.subscriptions.upsert(subscription());
		expect(await checkout(input)).toMatchObject({ managementUrl: "/account", error: expect.stringContaining("already have") });
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it.each(["past_due", "unpaid", "incomplete", "paused", "trialing", "active"] as const)("blocks %s billing even with no content entitlement", async (status) => {
		const input = await setup();
		await input.repositories.subscriptions.upsert(subscription({ status, paidThrough: null, currentPeriodEnd: "2020-01-01T00:00:00.000Z" }));
		expect((await checkout(input)).managementUrl).toBe("/account");
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("does not disclose an existing membership to a signed-out supplied email", async () => {
		const input = await setup([]);
		await input.repositories.subscriptions.upsert(subscription());
		const result = await checkout(input, { ...payload, ...{ email: "buyer@example.com" } });
		expect(result).toMatchObject({ verificationRequired: true });
		expect(result.managementUrl).toBeUndefined();
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it.each(["canceled", "incomplete_expired"] as const)("blocks %s imported prepaid access when entitlement and reader writes are missing", async (status) => {
		const input = await setup();
		await input.repositories.subscriptions.upsert(subscription({
			status, paidThrough: null, importSource: "restrict-content-pro", importPaidThrough: "2099-01-01T00:00:00.000Z",
		}));
		expect(await input.repositories.entitlements.listAll()).toEqual([]);
		expect(await input.repositories.readers.listAll()).toEqual([]);
		expect(await checkout(input)).toMatchObject({ managementUrl: "/account" });
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("blocks a canceled imported paid period even if there is no source expiry or entitlement", async () => {
		const input = await setup();
		await input.repositories.subscriptions.upsert(subscription({ status: "canceled", importSource: "restrict-content-pro" }));
		expect(await checkout(input)).toMatchObject({ managementUrl: "/account" });
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("allows a new purchase once a canceled imported period has actually ended", async () => {
		const input = await setup();
		await input.repositories.subscriptions.upsert(subscription({
			status: "canceled", importSource: "restrict-content-pro", importPaidThrough: "2020-01-01T00:00:00.000Z",
			paidThrough: "2020-01-01T00:00:00.000Z", endedAt: "2020-01-01T00:00:00.000Z",
		}));
		expect(await checkout(input)).toMatchObject({ sessionId: "cs_test_new" });
		expect(stripe.create).toHaveBeenCalledOnce();
	});

	it("does not treat an unverified Stripe purchase email or return-bound customer as mailbox proof", async () => {
		const input = await setup([{ subjectType: "user", subjectId: "stripe:cus_typed_victim_email" }]);
		await input.repositories.readers.recordPurchase({ email: "victim@example.com", stripeCustomerId: "cus_typed_victim_email", wallet: null, amountUsd: 1 });
		expect((await checkout(input)).verificationRequired).toBe(true);
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("guards the entry checkout as well as the plan checkout", async () => {
		const input = await setup([]);
		const content = createTestContent();
		expect((await checkout(input, { action: "create", collection: content.collection, entryId: content.entryId, slug: content.slug })).verificationRequired).toBe(true);
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("ignores a malicious supplied email and customer, using only the proved mailbox without reusing a customer", async () => {
		const input = await setup();
		await checkout(input, { ...payload, ...{ email: "victim@example.com", customer: "cus_victim" } });
		const params = stripe.create.mock.calls[0][0];
		expect(params.customer_email).toBe("buyer@example.com");
		expect(params.customer).toBeUndefined();
		expect(params.metadata.verifiedEmailKey).toBe("buyer@example.com");
		expect(params.subscription_data.metadata.verifiedEmailKey).toBe("buyer@example.com");
	});

	it("checks customer identities from every proved mailbox, including an older subject", async () => {
		const input = await setup([
			{ subjectType: "member", subjectId: "member:new@example.com" },
			{ subjectType: "member", subjectId: "member:old@example.com" },
		]);
		await input.repositories.readers.recordIdentity({ email: "old@example.com", stripeCustomerId: "cus_old" });
		await input.repositories.subscriptions.upsert(subscription({ email: "different-stripe-address@example.com" }));
		expect((await checkout(input)).managementUrl).toBe("/account");
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("blocks an overlapping manual membership and still blocks canceled paid-through access", async () => {
		const input = await setup();
		await input.repositories.subscriptions.upsert(subscription({ status: "canceled" }));
		await input.repositories.entitlements.create({ subjectType: "member", subjectId: "member:buyer@example.com", contentId: "*", ruleScopeType: "collection", ruleScopeKey: "videos", accessType: "subscription", source: "grant", status: "active", amountUsd: 0, paymentRef: "grant:1", createdAt: now.toISOString(), expiresAt: null });
		expect((await checkout(input)).managementUrl).toBe("/account");
		expect(stripe.create).not.toHaveBeenCalled();
	});

	it("reuses an open checkout on a repeated request in another verified browser", async () => {
		const input = await setup();
		const first = await checkout(input);
		const { token } = await input.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
		const second = await checkout({ ...input, request: new Request(baseRequest, { headers: { cookie: `em_cash_session=${token}` } }) });
		expect(second.redirectUrl).toBe(first.redirectUrl);
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	async function requestWithEmails(input: Awaited<ReturnType<typeof setup>>, emails: string[]) {
		const { token } = await input.repositories.sessions.create({
			subjects: emails.map((email) => ({ subjectType: "member" as const, subjectId: `member:${email}` })),
			expiresAt: null,
		});
		return { ...input, request: new Request(baseRequest, { headers: { cookie: `em_cash_session=${token}` } }) };
	}

	it("a newly proved mailbox resumes the older mailbox's checkout and remembers the alias", async () => {
		const input = await setup();
		await checkout(input);
		const joint = await requestWithEmails(input, ["second@example.com", "buyer@example.com"]);
		expect((await checkout(joint)).sessionId).toBe("cs_test_new");
		const secondOnly = await requestWithEmails(input, ["second@example.com"]);
		expect((await checkout(secondOnly)).sessionId).toBe("cs_test_new");
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("a newly proved mailbox cannot escape an older mailbox's uncertain SDK request", async () => {
		const input = await setup();
		stripe.create.mockRejectedValueOnce({ type: "StripeConnectionError" });
		await checkout(input);
		const joint = await requestWithEmails(input, ["second@example.com", "buyer@example.com"]);
		expect((await checkout(joint)).sessionId).toBe("cs_test_new");
		expect(stripe.create.mock.calls[1]).toEqual(stripe.create.mock.calls[0]);
	});

	it("a newly proved mailbox cannot escape a completed checkout waiting for its subscription record", async () => {
		const input = await setup();
		await checkout(input);
		stripe.retrieve.mockResolvedValue({ mode: "subscription", livemode: false, status: "complete", subscription: "sub_unrecorded", url: null });
		const joint = await requestWithEmails(input, ["second@example.com", "buyer@example.com"]);
		expect((await checkout(joint)).managementUrl).toBe("/account");
		expect((await checkout(await requestWithEmails(input, ["second@example.com"]))).managementUrl).toBe("/account");
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("atomically reserves differently ordered joint proofs and an overlapping subset before Stripe creation", async () => {
		const input = await setup();
		const requests = await Promise.all([
			requestWithEmails(input, ["a@example.com", "b@example.com"]),
			requestWithEmails(input, ["b@example.com", "a@example.com"]),
			requestWithEmails(input, ["b@example.com"]),
		]);
		await Promise.all(requests.map((request) => checkout(request)));
		expect(new Set(stripe.create.mock.calls.map((call) => call[1].idempotencyKey)).size).toBe(1);
		expect((await checkout(requests[0]!)).sessionId).toBe("cs_test_new");
	});

	it("merges concurrent overlapping proof sets without a global registry or a second purchase", async () => {
		const input = await setup();
		const requests = await Promise.all([
			requestWithEmails(input, ["a@example.com", "b@example.com"]),
			requestWithEmails(input, ["b@example.com", "c@example.com"]),
		]);
		await Promise.all(requests.map((request) => checkout(request)));
		expect(new Set(stripe.create.mock.calls.map((call) => call[1].idempotencyKey)).size).toBe(1);
		expect((await checkout(await requestWithEmails(input, ["c@example.com"]))).sessionId).toBe("cs_test_new");
	});

	it("recovers a crash during partial mailbox reservation without issuing an early Stripe request", async () => {
		const input = await setup();
		const joint = await requestWithEmails(input, ["a@example.com", "b@example.com"]);
		const original = input.repositories.checkoutAttempts.claim.bind(input.repositories.checkoutAttempts);
		let claimed = 0;
		const claim = vi.spyOn(input.repositories.checkoutAttempts, "claim").mockImplementation(async (...args) => {
			if (++claimed === 2) throw new Error("interrupted reservation");
			return original(...args);
		});
		await expect(checkout(joint)).rejects.toThrow("interrupted reservation");
		expect(stripe.create).not.toHaveBeenCalled();
		claim.mockRestore();
		expect((await checkout(joint)).sessionId).toBe("cs_test_new");
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("remembers when two already-created checkouts become associated through jointly proved mailboxes", async () => {
		const input = await setup();
		await checkout(await requestWithEmails(input, ["a@example.com"]));
		await checkout(await requestWithEmails(input, ["b@example.com"]));
		const joint = await requestWithEmails(input, ["a@example.com", "b@example.com"]);
		expect((await checkout(joint)).error).toContain("more than one pending checkout");
		expect((await checkout(await requestWithEmails(input, ["b@example.com"]))).error).toContain("more than one pending checkout");
		expect(stripe.create).toHaveBeenCalledTimes(2);
	});

	it("uses one durable idempotency key and identical params for simultaneous requests", async () => {
		const input = await setup();
		const results = await Promise.all(Array.from({ length: 8 }, () => checkout(input)));
		expect(results.every((result) => result.sessionId === "cs_test_new")).toBe(true);
		const calls = stripe.create.mock.calls;
		expect(new Set(calls.map((call) => call[1].idempotencyKey)).size).toBe(1);
		for (const call of calls) expect(call[0]).toEqual(calls[0][0]);
	});

	it("does not allow concurrent monthly and yearly offers to create separate subscriptions", async () => {
		const input = await setup();
		const results = await Promise.all([
			checkout(input, { ...payload, interval: "month" }),
			checkout(input, { ...payload, interval: "year" }),
		]);
		expect(results.filter((result) => result.redirectUrl)).toHaveLength(1);
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("recovers an SDK timeout with the same frozen request and idempotency key after the plan changes", async () => {
		const input = await setup();
		stripe.create.mockRejectedValueOnce({ type: "StripeConnectionError" });
		expect((await checkout(input)).redirectUrl).toBeUndefined();
		await input.repositories.rules.create({ ...plan, priceUsd: 30 });
		expect((await checkout(input)).sessionId).toBe("cs_test_new");
		expect(stripe.create.mock.calls[1]).toEqual(stripe.create.mock.calls[0]);
		expect(stripe.create.mock.calls[1][0].line_items[0].price_data.unit_amount).toBe(2500);
	});

	it("does not clear a claim when Stripe is unavailable or when checkout completed before its webhook", async () => {
		const input = await setup();
		await checkout(input);
		stripe.retrieve.mockRejectedValueOnce(new Error("temporary outage"));
		expect((await checkout(input)).redirectUrl).toBeUndefined();
		stripe.retrieve.mockResolvedValue({ mode: "subscription", livemode: false, status: "complete", url: null, subscription: "sub_new" });
		expect((await checkout(input)).managementUrl).toBe("/account");
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("starts a new attempt only after Stripe confirms expiration", async () => {
		const input = await setup();
		await checkout(input);
		stripe.retrieve.mockResolvedValue({ mode: "subscription", livemode: false, status: "expired", url: null, subscription: null });
		await checkout(input);
		expect(stripe.create).toHaveBeenCalledTimes(2);
		expect(stripe.create.mock.calls[1][1].idempotencyKey).not.toBe(stripe.create.mock.calls[0][1].idempotencyKey);
	});

	it("allows rejoining after a completed checkout's subscription is terminal and all membership access has ended", async () => {
		const input = await setup();
		await checkout(input);
		stripe.retrieve.mockResolvedValue({ mode: "subscription", livemode: false, status: "complete", url: null, subscription: "sub_ended" });
		await input.repositories.subscriptions.upsert(subscription({ id: "sub_ended", status: "canceled", paidThrough: "2020-01-01T00:00:00.000Z", currentPeriodEnd: "2020-01-01T00:00:00.000Z" }));
		expect((await checkout(input)).sessionId).toBe("cs_test_new");
		expect(stripe.create).toHaveBeenCalledTimes(2);
		expect(stripe.create.mock.calls[1][1].idempotencyKey).not.toBe(stripe.create.mock.calls[0][1].idempotencyKey);
	});

	it("fails closed once an uncertain attempt reaches Stripe's idempotency retention boundary", async () => {
		const input = await setup();
		stripe.create.mockRejectedValueOnce({ type: "StripeConnectionError" });
		await startVerifiedSubscriptionCheckout({ ...input, config, rule: plan, interval: "month", returnPath: "/membership", now });
		const later = new Date(now.getTime() + 24 * 60 * 60 * 1000);
		expect((await startVerifiedSubscriptionCheckout({ ...input, config, rule: plan, interval: "month", returnPath: "/membership", now: later })).error).toContain("contact the site owner");
		expect(stripe.create).toHaveBeenCalledTimes(1);
	});

	it("does not replay an uncertain attempt against a changed Stripe account key", async () => {
		const input = await setup();
		stripe.create.mockRejectedValueOnce({ type: "StripeConnectionError" });
		await checkout(input);
		const result = await handleCheckout({ ...input, config: { ...config, stripeSecretKey: "sk_test_changed_account" }, payload, resolveContent: async () => createTestContent() });
		expect(result.error).toContain("payment configuration change");
		expect(stripe.create).toHaveBeenCalledTimes(1);
		const attempt = await input.repositories.checkoutAttempts.get("test:buyer@example.com");
		expect(JSON.stringify(attempt)).not.toContain(config.stripeSecretKey);
	});
});

describe("new buyer mailbox verification", () => {
	it("mails a new buyer only through the purchase-purpose path and grants nothing before proof", async () => {
		const input = await setup([]);
		const send = vi.fn();
		const common = { ...input, config, email: " NEW@EXAMPLE.COM ", returnPath: "/membership", emailSender: { send }, now };
		await requestSignInLink(common);
		expect(send).not.toHaveBeenCalled();
		const response = await requestSignInLink({ ...common, purpose: "purchase" });
		expect(response).toMatchObject({ ok: true });
		expect(response.cookies).toBeUndefined();
		expect(await currentSession(input.repositories, input.request, now)).toBeNull();
		expect(await input.repositories.entitlements.listAll()).toEqual([]);
		const mail = send.mock.calls[0][0];
		expect(mail.to).toBe("new@example.com");
		expect(mail.subject).toContain("Verify your email");
		const link = mail.text.split("\n").find((line: string) => line.startsWith("https://"));
		const token = new URL(link).searchParams.get(EM_CASH_SIGNIN_TOKEN_PARAM);
		const completed = await completeSignIn({ ...input, token, now });
		expect(completed).toMatchObject({ ok: true, returnPath: "/membership" });
		const cookie = completed.cookies![0];
		const request = new Request(baseRequest, { headers: { cookie: `${cookie.name}=${cookie.value}` } });
		expect((await checkout({ ...input, request })).sessionId).toBe("cs_test_new");
		expect(stripe.create.mock.calls[0][0].customer_email).toBe("new@example.com");
		expect((await completeSignIn({ ...input, token, now })).ok).toBe(false);
	});

	it("uses generic responses and the same address allowance for new and known purchase requests", async () => {
		const input = await setup([]);
		await input.repositories.readers.recordIdentity({ email: "known@example.com", stripeCustomerId: "cus_known" });
		const send = vi.fn();
		const outputs = [];
		for (const email of ["known@example.com", "unknown@example.com"]) {
			for (let attempt = 0; attempt < 5; attempt += 1) outputs.push(await requestSignInLink({ ...input, config, email, purpose: "purchase", emailSender: { send }, now }));
		}
		for (const output of outputs) expect(output).toEqual(outputs[0]);
		expect(send).toHaveBeenCalledTimes(6);
	});
});
