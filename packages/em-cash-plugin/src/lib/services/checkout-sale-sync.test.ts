import { beforeEach, describe, expect, it, vi } from "vitest";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { createCountedTestRepositories, createTestConfig, createTestRepositories } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type SessionSubject } from "../types.js";
import { finalizeSubscriptionCheckout, syncSubscription } from "./subscriptions.js";

const mocks = vi.hoisted(() => ({ proof: vi.fn(), retrieve: vi.fn(), inspect: vi.fn() }));
vi.mock("./verified-checkout-purchase.js", () => ({ verifyCheckoutPurchase: mocks.proof }));
vi.mock("../payments/stripe-subscriptions.js", async (original) => ({
	...await original<typeof import("../payments/stripe-subscriptions.js")>(),
	retrieveStripeSubscription: mocks.retrieve,
	inspectStripeSubscriptionCheckout: mocks.inspect,
}));

const now = new Date("2026-11-17T12:00:00Z");
const config = createTestConfig({ stripeSecretKey: "sk_test_fixture", publicSiteUrl: "https://example.com", currency: "gbp" });
const sale = {
	ruleId: "rule-removed", ruleScopeType: "collection", ruleScopeKey: "videos",
	interval: "month", priceUsd: 25, currency: "gbp", verifiedEmailKey: "member@example.com", termsRequired: true,
};
const snapshot: StripeSubscriptionSnapshot = {
	id: "sub_paid", status: "active", customerId: "cus_paid", email: "different-stripe@example.com",
	currentPeriodEnd: "2026-12-17T12:00:00Z", cancelAtPeriodEnd: false, endedAt: null,
	interval: "month", intervalCount: 1, unitAmount: 2500, currency: "gbp", livemode: false, latestInvoicePaid: true,
	metadata: { ruleId: sale.ruleId, ruleModel: "subscription", verifiedEmailKey: sale.verifiedEmailKey },
};
beforeEach(() => {
	vi.clearAllMocks();
	mocks.proof.mockResolvedValue({ status: "verified", purchase: sale });
	mocks.retrieve.mockResolvedValue({ enabled: true, subscription: snapshot });
	mocks.inspect.mockResolvedValue({
		enabled: true, subscriptionId: snapshot.id, email: snapshot.email,
		createdAt: "2026-11-17T11:55:00Z", clientReferenceId: "original-browser",
	});
});
const sync = (repositories: ReturnType<typeof createTestRepositories>) => syncSubscription({
	repositories, config, subscriptionId: snapshot.id, source: "webhook", now,
});

describe("authenticated Checkout sale synchronization", () => {
	it("honors the authenticated sale after its plan has been deleted, including the verified account email", async () => {
		const repositories = createTestRepositories();
		expect(await sync(repositories)).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.subscriptions.get(snapshot.id)).toMatchObject({
			ruleId: sale.ruleId, ruleScopeType: "collection", ruleScopeKey: "videos", priceUsd: 25,
			currency: "gbp", email: sale.verifiedEmailKey, verifiedCheckoutEmail: sale.verifiedEmailKey,
			termsAcceptedAt: now.toISOString(),
		});
		expect(await repositories.readers.listByEmailKey(sale.verifiedEmailKey)).toHaveLength(1);
		expect(await repositories.readers.listByEmailKey(snapshot.email!)).toHaveLength(0);
	});

	it.each(["rejected", "pending"])("never falls back to mutable metadata when sale proof is %s", async (status) => {
		const repositories = createTestRepositories();
		mocks.proof.mockResolvedValue({ status, message: "Sale verification failed" });
		expect(await sync(repositories)).toMatchObject({ status });
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("tracks a completed sale first delivered after a failed renewal without inventing a paid period", async () => {
		const repositories = createTestRepositories();
		mocks.retrieve.mockResolvedValue({ enabled: true, subscription: { ...snapshot, status: "past_due", latestInvoicePaid: false } });
		expect(await sync(repositories)).toMatchObject({
			status: "synced", hasAccess: false, subscription: { status: "past_due", paidThrough: null },
		});
		expect(await repositories.readers.listByEmailKey(sale.verifiedEmailKey)).toHaveLength(1);
	});
});

describe("returning from a resumed Checkout in another browser", () => {
	async function finish(subjects: SessionSubject[], savedEmail?: string, legacy = false) {
		const { repositories, storage } = createCountedTestRepositories();
		await sync(repositories);
		const saved = (await repositories.subscriptions.get(snapshot.id))!;
		await repositories.subscriptions.upsert({ ...saved, email: savedEmail ?? saved.email,
			verifiedCheckoutEmail: legacy ? undefined : saved.verifiedCheckoutEmail });
		if (savedEmail && savedEmail !== saved.email) {
			// A legitimate operator mapping correction changes the canonical reader too.
			const reader = (await repositories.readers.listByEmailKey(saved.email!))[0]!;
			await storage.readers.put(reader.id, { ...reader, email: savedEmail, emailKey: savedEmail });
		}
		const { token } = await repositories.sessions.create({ subjects, expiresAt: null });
		const request = new Request("https://example.com/account", { headers: {
			cookie: `${EM_CASH_SESSION_COOKIE}=${token}; em_cash_reader=second-browser`,
		} });
		return finalizeSubscriptionCheckout({ repositories, config, request, sessionId: "cs_test_resumed", now });
	}
	it("accepts a second browser that has proved the saved purchase mailbox", async () => {
		expect(await finish([{ subjectType: "member", subjectId: `member:${sale.verifiedEmailKey}` }])).toMatchObject({ finalized: true });
	});
	it.each([
		["unproved browser", []],
		["different mailbox", [{ subjectType: "member", subjectId: "member:someone@example.com" }]],
		["purchase-only browser", [{ subjectType: "user", subjectId: "stripe:cus_paid" }]],
	] as const)("refuses a %s", async (_label, subjects) => {
		expect(await finish([...subjects])).toMatchObject({ finalized: false });
	});
	it("does not use stale sale proof to override a changed canonical identity", async () => {
		expect(await finish([{ subjectType: "member", subjectId: `member:${sale.verifiedEmailKey}` }], "canonical@example.com")).toMatchObject({ finalized: false });
	});
	it("does not infer proof for legacy or imported subscriptions from editable Stripe metadata", async () => {
		expect(await finish([{ subjectType: "member", subjectId: `member:${sale.verifiedEmailKey}` }], undefined, true)).toMatchObject({ finalized: false });
	});
});
