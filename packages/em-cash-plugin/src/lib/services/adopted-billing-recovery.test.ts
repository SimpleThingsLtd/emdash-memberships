import { beforeEach, expect, it, vi } from "vitest";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import { buildImportResponse } from "./import-page.js";
import { adoptMembership } from "./import-runner.js";
import { startVerifiedSubscriptionCheckout } from "./subscription-checkout.js";
import { openBillingPortal, syncSubscription } from "./subscriptions.js";

const api = vi.hoisted(() => ({
	subscription: vi.fn(), invoices: vi.fn(), payments: vi.fn(), checkout: vi.fn(), portal: vi.fn(),
}));
vi.mock("stripe", () => ({ default: class {
	subscriptions = { retrieve: api.subscription };
	invoices = { list: api.invoices };
	invoicePayments = { list: api.payments };
	checkout = { sessions: { create: api.checkout } };
	billingPortal = { sessions: { create: api.portal } };
} }));

const config = createTestConfig({ stripeSecretKey: "sk_test_example", currency: "gbp", publicSiteUrl: "https://site.example" });
const rule: RuleRecord = {
	id: "videos", scopeType: "collection", scopeKey: "videos", model: "subscription", priceUsd: 25,
	interval: "month", yearlyPriceUsd: null, trialDays: null, previewMode: "truncate", previewWords: 10,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: "2026-10-01", updatedAt: "2026-10-01",
};
const oldEnd = "2026-11-16T00:00:00.000Z";
const nextEnd = "2026-12-16T00:00:00.000Z";
const now = new Date("2026-11-18");
const epoch = (iso: string) => Date.parse(iso) / 1000;
const payer = "receipt@example.test";
const login = "member@example.test";

function subscription(status: "canceled" | "active", email = payer) {
	return {
		id: "sub_test", status, customer: { id: "cus_test", email }, livemode: false,
		items: { data: [{ id: "si_test", quantity: 1, current_period_end: epoch(oldEnd),
			price: { id: "price_legacy", currency: "gbp", unit_amount: 2000, recurring: { interval: "month" } } }] },
		latest_invoice: { status: "paid" }, metadata: {},
	};
}
function invoice() {
	return {
		id: "in_test", customer: "cus_test", status: "paid", livemode: false, currency: "gbp",
		parent: { subscription_details: { subscription: "sub_test" } },
		amount_paid: 2000, total: 2000, amount_remaining: 0, pre_payment_credit_notes_amount: 0, post_payment_credit_notes_amount: 0,
		lines: { has_more: false, data: [{ amount: 2000, quantity: 1, currency: "gbp",
			pricing: { price_details: { price: "price_legacy" } }, period: { start: epoch(oldEnd), end: epoch(nextEnd) },
			parent: { subscription_item_details: { proration: false, subscription: "sub_test", subscription_item: "si_test" } } }] },
	};
}
const charge = { customer: "cus_test", status: "succeeded", currency: "gbp", amount_captured: 2000, amount_refunded: 0, disputed: false };
function setPayment(amountRefunded = 0) {
	api.payments.mockResolvedValue({ has_more: false, data: [{ invoice: "in_test", amount_paid: 2000, currency: "gbp",
		payment: { type: "payment_intent", payment_intent: { latest_charge: { ...charge, amount_refunded: amountRefunded } } } }] });
}
async function adopt() {
	const repositories = createTestRepositories();
	const result = await adoptMembership({ repositories, config, rule, now: new Date("2026-11-15"),
		membership: { id: 1, email: login, subscriptionId: "sub_test", customerId: "cus_test", expirationDate: oldEnd } });
	expect(result.kind).toBe("adopted");
	return repositories;
}
type Repositories = ReturnType<typeof createTestRepositories>;
async function session(repositories: Repositories, email: string) {
	const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
	return new Request("https://site.example/membership/", { headers: { cookie: "em_cash_session=" + token } });
}
async function checkout(repositories: Repositories, email: string, at = now) {
	return startVerifiedSubscriptionCheckout({ repositories, config, rule, interval: "month", returnPath: "/membership/", now: at, request: await session(repositories, email) });
}
beforeEach(() => {
	vi.resetAllMocks();
	api.subscription.mockResolvedValue(subscription("active", payer.toUpperCase()));
	api.invoices.mockResolvedValue({ data: [invoice()] });
	setPayment();
	api.checkout.mockResolvedValue({ id: "cs_test_new", url: "https://checkout.stripe.com/test" });
});
it("holds both known purchase mailboxes and refreshes old imports without transferring billing ownership", async () => {
	const repositories = await adopt();
	expect((await checkout(repositories, payer)).sessionId).toBeUndefined();
	const { purchaseHoldEmails, ...old } = (await repositories.subscriptions.get("sub_test"))!;
	expect(purchaseHoldEmails).toEqual([payer]);
	await repositories.subscriptions.upsert(old);
	expect((await checkout(repositories, payer)).sessionId).toBeUndefined();
	await syncSubscription({ repositories, config, subscriptionId: old.id, source: "reconcile", now });
	api.subscription.mockResolvedValue(subscription("active", "updated@example.test"));
	await syncSubscription({ repositories, config, subscriptionId: old.id, source: "webhook", now });
	for (const email of [login, payer, "updated@example.test"]) expect((await checkout(repositories, email)).sessionId).toBeUndefined();
	expect(api.checkout).not.toHaveBeenCalled();
	expect(await repositories.readers.listByEmailKey(payer)).toHaveLength(0);
	await openBillingPortal({ repositories, config, request: await session(repositories, payer), now });
	expect(api.portal).not.toHaveBeenCalled();
});
it("recovers a paid invoice period after immediate cancellation, on webhook replay and reread", async () => {
	const repositories = await adopt();
	api.subscription.mockResolvedValue(subscription("canceled"));
	for (const source of ["webhook", "reconcile", "webhook"] as const) {
		const result = await syncSubscription({ repositories, config, subscriptionId: "sub_test", source, now });
		expect(result).toMatchObject({ status: "synced", hasAccess: true, subscription: { paidThrough: nextEnd }, entitlement: { expiresAt: nextEnd } });
	}
	for (const email of [login, payer]) expect((await checkout(repositories, email)).sessionId).toBeUndefined();
	expect(api.checkout).not.toHaveBeenCalled();
	expect((await checkout(repositories, login, new Date(nextEnd))).sessionId).toBe("cs_test_new");
});
it.each(["wrong item", "credit", "refunded payment"])("requires review for %s and holds repurchase", async (kind) => {
	const repositories = await adopt();
	api.subscription.mockResolvedValue(subscription("canceled"));
	const ambiguous = invoice();
	if (kind === "wrong item") ambiguous.lines.data[0]!.parent.subscription_item_details.subscription_item = "si_other";
	if (kind === "credit") ambiguous.post_payment_credit_notes_amount = 2000;
	if (kind === "refunded payment") setPayment(1000);
	api.invoices.mockResolvedValue({ data: [ambiguous] });
	expect(await syncSubscription({ repositories, config, subscriptionId: "sub_test", source: "webhook", now }))
		.toMatchObject({ status: "synced", subscription: { paidThrough: oldEnd, canceledPaymentNeedsReview: true } });
	for (const email of [login, payer]) expect((await checkout(repositories, email)).sessionId).toBeUndefined();
	expect(api.checkout).not.toHaveBeenCalled();
});

it("ends a disputed period hold at its service boundary without requiring another webhook", async () => {
	const repositories = await adopt();
	api.subscription.mockResolvedValue(subscription("canceled"));
	setPayment(2000);
	await syncSubscription({ repositories, config, subscriptionId: "sub_test", source: "reconcile", now });
	expect((await checkout(repositories, payer)).sessionId).toBeUndefined();
	expect((await checkout(repositories, payer, new Date(nextEnd))).sessionId).toBe("cs_test_new");
});
it("skips an old canceled import whose ambiguous invoice and source expiry are both past", async () => {
	api.subscription.mockResolvedValue(subscription("canceled"));
	setPayment(1000);
	const repositories = createTestRepositories();
	const result = await adoptMembership({ repositories, config, rule, now: new Date("2027-01-01"),
		membership: { id: 2, email: login, subscriptionId: "sub_test", customerId: "cus_test", expirationDate: oldEnd } });
	expect(result).toEqual({ kind: "skipped", reason: "not_live" });
	expect(await repositories.subscriptions.listAll()).toEqual([]);
});
it("lets the operator resolve the exact reviewed evidence, including after a replay", async () => {
	const repositories = await adopt();
	api.subscription.mockResolvedValue(subscription("canceled"));
	setPayment(1000);
	const sync = () => syncSubscription({ repositories, config, subscriptionId: "sub_test", source: "reconcile", now });
	await sync();
	const record = (await repositories.subscriptions.get("sub_test"))!;
	const release = (key: string) => buildImportResponse({ repositories, config, now, actorId: "operator", interaction: {
		type: "block_action", action_id: "import_release_payment_hold", value: "sub_test:" + key } });
	expect((await release("a".repeat(64))).toast?.type).toBe("error");
	expect((await release(record.canceledPaymentReviewKey!)).toast?.type).toBe("success");
	expect(await sync()).toMatchObject({ subscription: { canceledPaymentNeedsReview: false, canceledPaymentReviewed: { by: "operator" } } });
	setPayment(2000);
	expect(await sync()).toMatchObject({ subscription: { canceledPaymentNeedsReview: true } });
});
