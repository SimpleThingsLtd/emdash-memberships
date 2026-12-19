import { expect, it, vi } from "vitest";
import { finalizeStripeCheckoutSession, getStripeClient } from "../payments/stripe.js";
import { settleX402Payment } from "../payments/x402.js";
import { resolveAccess } from "../services/access.js";
import { finalizeStripeEntitlement, handleStripeWebhookEvent } from "../services/checkout.js";
import { createCountedTestRepositories, createTestConfig, createTestContent } from "../test-utils.js";
import { eraseMember } from "./erase.js";
import { journalKey } from "./member-write.js";
import { sha256Hex } from "../rate-limit.js";

vi.mock("../payments/stripe.js", async (orig) => ({
	...await orig<typeof import("../payments/stripe.js")>(), finalizeStripeCheckoutSession: vi.fn(), getStripeClient: vi.fn(),
}));
vi.mock("../payments/x402.js", async (orig) => ({
	...await orig<typeof import("../payments/x402.js")>(), settleX402Payment: vi.fn(),
}));

it("resumes a deleted subscription's verified checkout and rejects a different unrecorded one", async () => {
	const { repositories, storage, kv } = createCountedTestRepositories();
	const config = createTestConfig({ stripeSecretKey: "sk_test_fixture" });
	const email = "resume@example.org", subscription = "sub_ended";
	const session = { mode: "subscription", livemode: false, status: "complete", subscription };
	vi.mocked(getStripeClient).mockReturnValue({
		subscriptions: { list: () => (async function* () {})() },
		checkout: { sessions: { retrieve: async () => session } },
	} as never);
	await repositories.readers.recordVerifiedFree(email, new Date());
	await storage.subscriptions.put(subscription, { id: subscription, email, stripeCustomerId: "cus_ended", status: "canceled" } as never);
	await kv.set("checkout:sale:original", { id: "original", sessionId: "cs_test_checkout", state: "ready", identityKeys: [await sha256Hex("test:" + email)] });
	const ctx = { storage, kv, log: { info: vi.fn() } }, first = crypto.randomUUID(), retry = crypto.randomUUID();
	const erase = (operation: string) => eraseMember(ctx, repositories, config, email, "admin", operation);
	vi.spyOn(storage.entitlements, "getMany").mockRejectedValueOnce(new Error("storage interrupted"));
	await expect(erase(first)).rejects.toThrow("storage interrupted");
	expect(await storage.subscriptions.get(subscription)).toBeNull();
	expect(await kv.get("checkout:sale:original")).toBeTruthy();
	session.subscription = "sub_unrecorded";
	await expect(erase(retry)).rejects.toMatchObject({ status: 409 });
	session.subscription = subscription;
	await erase(retry);
	expect(await kv.get(journalKey(await sha256Hex(email)))).toBeNull();
	expect(await kv.get("checkout:sale:original")).toBeNull();
	const newcomer = await repositories.readers.recordVerifiedFree(email, new Date());
	await erase(first);
	await erase(retry);
	expect(await storage.readers.get(newcomer.id)).toBeTruthy();
});

it("waits for one-off fulfilment, then refuses replayed Stripe returns, webhooks and wallet payments after erasure", async () => {
	const { repositories, storage, kv } = createCountedTestRepositories();
	const config = createTestConfig({ stripeSecretKey: "sk_test_fixture", stripeWebhookSecret: "whsec_fixture" });
	const email = "erased@example.org", content = createTestContent(), at = new Date().toISOString();
	const rule = await repositories.rules.create({
		id: "article", scopeType: "content", scopeKey: content.contentId, model: "per-article", priceUsd: 2,
		createdAt: at, updatedAt: at, previewMode: "truncate", previewWords: 30, ttlHours: null, freeCount: null, windowDays: null,
	});
	vi.mocked(getStripeClient).mockReturnValue({ subscriptions: { list: () => (async function* () {})() } } as never);
	const paymentRef = "stripe:pi_erasure", walletRef = "wallet-fixture-settlement";
	vi.mocked(finalizeStripeCheckoutSession).mockResolvedValue({
		enabled: true, paid: true, email, stripeCustomerId: "cus_fixture", paymentRef, amountUsd: rule.priceUsd,
		contentId: content.contentId, collection: content.collection, entryId: content.entryId, slug: content.slug,
		ruleId: rule.id, model: rule.model, ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey, createdAt: at, clientReferenceId: null,
	});
	const checkout = { repositories, config, sessionId: "cs_test_fixture", resolveContent: async () => content };
	const webhook = () => handleStripeWebhookEvent({ ...checkout, eventType: "checkout.session.completed" });
	expect((await webhook()).status).toBe("processed");

	const payerWallet = "0x" + "2".repeat(40);
	vi.mocked(settleX402Payment).mockResolvedValue({ ok: true, amountUsd: rule.priceUsd, payerWallet, paymentRef: walletRef });
	const access = () => resolveAccess({ repositories, config, content, requestKind: "programmatic",
		request: new Request(content.url, { headers: { "PAYMENT-SIGNATURE": "fixture-payment" } }) });
	expect(await access()).toMatchObject({ allowed: true, reason: "x402_payment" });
	const walletReader = (await repositories.readers.findByWallet(payerWallet))!;
	await storage.readers.put(walletReader.id, { ...walletReader, email, emailKey: email });
	const operation = crypto.randomUUID();
	const erase = () => eraseMember({ storage, kv, log: { info: vi.fn() } }, repositories, config, email, "admin", operation);
	await finalizeStripeEntitlement({ ...checkout, finalizationSource: "webhook", resolveContent: async () => {
		await expect(erase()).rejects.toMatchObject({ status: 409, message: expect.stringContaining("being reconciled") });
		return content;
	} });
	await erase();
	expect((await webhook()).status).toBe("ignored");
	expect(await finalizeStripeEntitlement(checkout)).toMatchObject({ finalized: false });
	expect(await access()).toMatchObject({ allowed: false });
	expect(settleX402Payment).toHaveBeenCalledTimes(2);
	expect(await repositories.entitlements.listAll()).toEqual([]);
	expect(await repositories.readers.listAll()).toEqual([]);
	expect(await kv.list("session:")).toEqual([]);
	const retained = JSON.stringify(await kv.list());
	for (const identifier of [email, paymentRef, walletRef, payerWallet]) expect(retained).not.toContain(identifier);
});
