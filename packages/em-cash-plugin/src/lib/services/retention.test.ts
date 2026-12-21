import { beforeEach, describe, expect, it, vi } from "vitest";
import { validateBlocks } from "@emdash-cms/blocks";
import type { RouteContext } from "emdash";
import { EM_CASH_SESSION_COOKIE, type RuleRecord, type SubscriptionRecord } from "../types.js";
import { createTestConfig, createTestRepositories, InMemoryKv } from "../test-utils.js";
import type { BillingProvider, ProcessorMembership, PublishedPromotion } from "../payments/stripe-retention.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { OfferError } from "../offers/repository.js";
import { billingChangeHold, recoverPlaces } from "../offers/inventory.js";
import { billingMembershipKey } from "./billing-memberships.js";
import { retentionAdminPage } from "./retention-admin.js";
import { editRetentionPolicy, type BillingChange, type RetentionInput } from "./retention-policy.js";
import { eraseConfirmedBillingChanges, processBillingChange, readerBillingChanges, staffBillingChanges, recoverBillingChanges, type RetentionRuntime } from "./retention.js";
import { entitlementStateFor } from "./subscription-access.js";
import { subscriptionPaymentRef, syncSubscription } from "./subscriptions.js";

const fetchSubscription = vi.hoisted(() => vi.fn());
vi.mock("../payments/stripe-subscriptions.js", async (original) => ({
	...await original<typeof import("../payments/stripe-subscriptions.js")>(), retrieveStripeSubscription: fetchSubscription,
}));

const now = new Date("2026-12-01T10:00:00Z");
const periodEnd = "2027-01-01T10:00:00.000Z";
const email = "reader@example.test";
const origin = "https://membership.example.test";
const subscription: SubscriptionRecord = {
	id: "sub_original", email, verifiedCheckoutEmail: email, stripeCustomerId: "cus_original", ruleId: "bronze", ruleScopeType: "collection", ruleScopeKey: "news",
	status: "active", currentPeriodEnd: periodEnd, paidThrough: periodEnd, cancelAtPeriodEnd: false, endedAt: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
	interval: "month", currency: "gbp", priceUsd: 10,
};
const rule: RuleRecord = {
	id: "bronze", name: "Bronze", scopeType: "collection", scopeKey: "news", model: "subscription", priceUsd: 10, interval: "month", yearlyPriceUsd: 100,
	previewMode: "truncate", previewWords: 120, freeCount: null, windowDays: null, ttlHours: null, createdAt: now.toISOString(), updatedAt: now.toISOString(),
};
const coupon: PublishedPromotion = {
	code: "STAY", name: "Stay offer", ruleId: "bronze", interval: "month", mode: "test", accountId: "acct_ours", productId: "prod_offer",
	couponId: "coupon_ours", promotionId: "promo_ours", firstPurchase: false, expiresAt: null, active: true, terms: "20% off the next invoice",
};

async function fixture() {
	const kv = new InMemoryKv();
	const repositories = createTestRepositories({ kv });
	const config = createTestConfig({ currency: "gbp", publicSiteUrl: origin, stripeSecretKey: "sk_test_retention" });
	const processor: ProcessorMembership = {
		id: subscription.id, customer: subscription.stripeCustomerId, live: false, status: "active", paused: false, pendingUpdate: false, cancelling: false, cancelAt: null, cancelAtPeriodEnd: false, periodEnd: Date.parse(periodEnd) / 1000,
		itemId: "si_original", priceId: "price_month", productId: "prod_month", quantity: 1, unitAmount: 1000, currency: "gbp", interval: "month", discounts: [],
	};
	function snap(): StripeSubscriptionSnapshot {
		return {
			id: processor.id, customerId: processor.customer, email, status: processor.status as StripeSubscriptionSnapshot["status"],
			currentPeriodEnd: periodEnd, cancelAtPeriodEnd: processor.cancelling, cancelAt: processor.cancelling ? periodEnd : null, endedAt: processor.status === "canceled" ? now.toISOString() : null,
			interval: processor.interval as "month" | "year", intervalCount: 1, unitAmount: processor.unitAmount, currency: "gbp", livemode: false, latestInvoicePaid: true,
			metadata: {}, unsupportedFeatures: processor.paused ? ["paused_collection"] : [],
			priceId: processor.priceId, itemId: processor.itemId, quantity: processor.quantity, invoicePaid: true,
		};
	}
	fetchSubscription.mockImplementation(async () => ({ enabled: true, subscription: snap() }));
	const change = vi.fn(async (command: BillingChange) => {
		switch (command.operation) {
			case "switch": processor.priceId = command.priceId!; processor.interval = command.target!.interval; processor.unitAmount = command.target!.amount; break;
			case "discount": processor.priceId = command.priceId!; processor.discounts.push({ id: "di_ours", promotion: command.promotionId! }); break;
			case "cancel_now": processor.status = "canceled"; break;
			case "cancel_at_end": processor.cancelling = true; processor.cancelAtPeriodEnd = true; break;
			case "pause": processor.paused = true; break;
			case "resume": processor.paused = false; processor.cancelling = false; processor.cancelAtPeriodEnd = false; processor.cancelAt = null; break;
		}
	});
	const provider: BillingProvider = { read: vi.fn(async () => structuredClone(processor)), price: vi.fn(async () => "price_changed"), validatePromotion: vi.fn(), change };
	const lookup = vi.spyOn(repositories.offers, "coupon").mockResolvedValue(coupon);
	const runtime: RetentionRuntime = { kv, repositories, config, provider, now };
	await repositories.rules.create(rule);
	await repositories.rules.create({ ...rule, id: "gold", name: "Gold", scopeType: "site", scopeKey: "default", priceUsd: 20, yearlyPriceUsd: 200 });
	await repositories.subscriptions.upsert({ ...subscription });
	await repositories.readers.recordIdentity({ email, stripeCustomerId: processor.customer!, now });
	await syncSubscription({ repositories, config, subscriptionId: subscription.id, source: "reconcile", now });
	const session = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
	const request = new Request(origin + "/account", { method: "POST", headers: { origin, cookie: EM_CASH_SESSION_COOKIE + "=" + session.token } });
	const key = await billingMembershipKey(subscription.id);
	const options = async () => (await readerBillingChanges(runtime, request, { action: "list" })).memberships![0]!;
	const run = async (choice: Extract<RetentionInput, { action: "change" }>["choice"], extra: Partial<Extract<RetentionInput, { action: "change" }>> = {}) => {
		let quote = extra.quote;
		if (!("quote" in extra) && choice === "switch") quote = (await options()).choices.find(plan => plan.ruleId === extra.ruleId && plan.interval === extra.interval)?.quote;
		if (!("quote" in extra) && choice === "accept_offer") quote = (await options()).reasons.find(reason => reason.id === extra.reasonId)?.quote;
		if (!("quote" in extra) && choice === "resume") quote = (await options()).resumeQuote;
		return readerBillingChanges(runtime, request, { action: "change", membershipKey: key, requestId: crypto.randomUUID(), quote, choice, ...extra });
	};
	const user = { id: "staff", role: 50, email: "staff@example.test" } as RouteContext["user"];
	const admin = (action: string, value: string) => retentionAdminPage(runtime, { request, user }, { type: "block_action", action_id: action, value });
	return { runtime, processor, provider, change, lookup, run, options, admin, user, request, repositories, key };
}

beforeEach(() => { vi.clearAllMocks(); });

describe("reader membership changes", () => {
	it("switches monthly to yearly and across plans using immutable verified terms and one provider mutation per request", async () => {
		const f = await fixture();
		const view = await f.options();
		expect(view).toMatchObject({ name: "Bronze", choices: expect.arrayContaining([expect.objectContaining({ ruleId: "bronze", interval: "year", label: expect.stringContaining("100"), quote: expect.stringMatching(/^[a-f0-9]{64}$/) })]) });
		const id = crypto.randomUUID();
		const command = { ruleId: "gold", interval: "year" as const, requestId: id, quote: view.choices.find(plan => plan.ruleId === "gold" && plan.interval === "year")!.quote };
		await Promise.all([f.run("switch", command), f.run("switch", command)]);
		expect(await f.run("switch", command)).toMatchObject({ change: { state: "applied" } });
		expect(f.change).toHaveBeenCalledTimes(1);
		expect(f.change.mock.calls[0]![0]).toMatchObject({ operation: "switch", proration: "always_invoice", originalItem: "si_original", originalQuantity: 1 });
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ ruleId: "gold", interval: "year", priceUsd: 200, managedPriceId: "price_changed" });
		expect(await f.repositories.entitlements.findByPaymentRef(subscriptionPaymentRef(subscription.id))).toMatchObject({ ruleScopeType: "site", ruleScopeKey: "default", status: "active" });
		f.processor.priceId = "price_foreign";
		expect((await syncSubscription({ ...f.runtime, subscriptionId: subscription.id, source: "webhook" })).status).toBe("rejected");
		await expect(f.run("cancel_now", { requestId: id })).rejects.toMatchObject({ status: 409 });
	});

	it("offers a pause for the selected reason, suppresses only that subscription's access, then resumes", async () => {
		const f = await fixture();
		const grant = await f.repositories.entitlements.create({ subjectType: "member", subjectId: "member:" + email, contentId: "*", ruleId: "reader-gift",
			ruleScopeType: "site", ruleScopeKey: "default", ruleModel: "subscription", accessType: "subscription", source: "grant", status: "active", createdAt: now.toISOString(), expiresAt: null, amountUsd: 0, paymentRef: "grant:independent" });
		expect(await f.run("accept_offer", { reasonId: "break" })).toMatchObject({ change: { state: "applied" } });
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ status: "paused", billingPaused: true });
		expect(await f.repositories.entitlements.findByPaymentRef(subscriptionPaymentRef(subscription.id))).toMatchObject({ status: "expired" });
		expect(await f.repositories.entitlements.get(grant.id)).toEqual(grant);
		const imported = { ...subscription, status: "paused" as const, billingPaused: true, importSource: "restrict-content-pro" as const, importPaidThrough: periodEnd };
		expect(entitlementStateFor({ record: imported, graceDays: 2, now })).toEqual({ status: "active", expiresAt: periodEnd });
		await syncSubscription({ ...f.runtime, subscriptionId: subscription.id, source: "webhook" });
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ status: "paused" });
		await expect(f.run("resume", { quote: undefined })).rejects.toMatchObject({ status: 409 });
		expect(await f.run("resume")).toMatchObject({ change: { state: "applied" } });
		expect(await f.repositories.entitlements.findByPaymentRef(subscriptionPaymentRef(subscription.id))).toMatchObject({ status: "active" });
		expect(await f.repositories.retentionChanges.count({ state: "applied", response: "accepted" })).toBe(1);
	});

	it("records declined retention offers, confirms period-end cancellation, reverses it, then ends billing immediately", async () => {
		const f = await fixture();
		expect(await f.run("cancel_at_end", { reasonId: "break" })).toMatchObject({ change: { state: "applied" } });
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ cancelAtPeriodEnd: true, status: "active" });
		expect(await f.run("resume")).toMatchObject({ change: { state: "applied" } });
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ cancelAtPeriodEnd: false });
		expect(await f.run("cancel_now", { reasonId: "other" })).toMatchObject({ change: { state: "applied" } });
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ status: "canceled" });
		expect(await f.repositories.retentionChanges.count({ state: "applied", response: "declined" })).toBe(1);
	});

	it("resolves an uncertain Stripe response from the current subscription without charging or modifying twice", async () => {
		const f = await fixture();
		f.change.mockImplementationOnce(async (command) => {
			f.processor.priceId = command.priceId!;
			f.processor.interval = command.target!.interval;
			f.processor.unitAmount = command.target!.amount;
			throw new Error("response disconnected after Stripe applied the change");
		});
		const result = await f.run("switch", { ruleId: "bronze", interval: "year" });
		expect(result).toMatchObject({ change: { state: "queued" } });
		const repaired = { ...f.runtime, now: new Date(+now + 6 * 60_000) };
		const config = vi.fn(async () => f.runtime.config);
		await recoverBillingChanges({ ...f.runtime, config });
		expect(config).not.toHaveBeenCalled();
		await Promise.all([recoverBillingChanges({ ...repaired, config }), recoverBillingChanges(repaired)]);
		expect(config).toHaveBeenCalledTimes(1);
		expect(f.change).toHaveBeenCalledTimes(1);
		expect(await f.repositories.subscriptions.get(subscription.id)).toMatchObject({ interval: "year", priceUsd: 100 });
		const submitted = (await f.repositories.retentionChanges.query()).items[0]!.data;
		expect((await processBillingChange(repaired, submitted.id)).state).toBe("applied");
	});

	it("uses only the verified member's frozen membership and same-origin action, including on an operator-approved switch", async () => {
		const f = await fixture();
		await editRetentionPolicy(f.runtime.kv, (policy) => ({ ...policy, switches: "approval", proration: "none" }));
		const input = { action: "change" as const, membershipKey: f.key, requestId: crypto.randomUUID(), choice: "pause" as const };
		await expect(readerBillingChanges(f.runtime, new Request(origin + "/account", { method: "POST", headers: { origin } }), input)).rejects.toMatchObject({ status: 404 });
		await expect(readerBillingChanges(f.runtime, new Request(origin + "/account", { headers: f.request.headers }), input)).rejects.toMatchObject({ status: 403 });
		const foreign = new Request(origin + "/account", { method: "POST", headers: { origin: "https://elsewhere.test", cookie: f.request.headers.get("cookie")! } });
		await expect(readerBillingChanges(f.runtime, foreign, input)).rejects.toMatchObject({ status: 403 });
		await expect(f.run("pause", { membershipKey: await billingMembershipKey("sub_other") })).rejects.toMatchObject({ status: 404 });
		const requested = await f.run("switch", { ruleId: "gold", interval: "year" });
		expect(requested).toMatchObject({ change: { state: "approval" } });
		const id = (await f.repositories.retentionChanges.query()).items[0]!.id;
		expect(f.change).not.toHaveBeenCalled();
		const waiting = await retentionAdminPage(f.runtime, { request: f.request, user: f.user }, { type: "page_load" });
		const page = JSON.stringify(waiting.blocks);
		for (const text of [subscription.id, "Bronze, £10.00 per month", "Gold, £200.00 per year", "No prorated credits"]) expect(page).toContain(text);
		await expect(retentionAdminPage(f.runtime, { request: f.request, user: { ...f.user!, role: 40 } }, { type: "block_action", action_id: "retention_approve", value: id })).rejects.toMatchObject({ status: 403 });
		const approved = await f.admin("retention_approve", id);
		expect(validateBlocks(approved.blocks)).toEqual({ valid: true, errors: [] });
		expect(f.change).toHaveBeenCalledTimes(1);
		expect(await f.repositories.retentionChanges.get(id)).toMatchObject({ state: "applied", approvedBy: "staff", proration: "none" });
	});

	it("withdraws or declines approval before Stripe is touched and rejects a different provider identity", async () => {
		const f = await fixture();
		await editRetentionPolicy(f.runtime.kv, (policy) => ({ ...policy, switches: "approval" }));
		await f.run("switch", { ruleId: "gold", interval: "year" });
		const [first] = (await f.repositories.retentionChanges.query()).items;
		await readerBillingChanges(f.runtime, f.request, { action: "withdraw", membershipKey: f.key, id: first!.id });
		expect(await f.repositories.retentionChanges.get(first!.id)).toMatchObject({ state: "declined" });
		await f.run("switch", { ruleId: "bronze", interval: "year" });
		const [second] = (await f.repositories.retentionChanges.query({ where: { state: "approval" } })).items;
		await f.admin("retention_decline", second!.id);
		expect(await f.repositories.retentionChanges.get(second!.id)).toMatchObject({ state: "declined" });
		f.processor.customer = "cus_foreign";
		expect(await f.run("pause")).toMatchObject({ change: { state: "failed" } });
		expect(f.change).not.toHaveBeenCalled();
	});

	it("accepts only a current publisher-owned discount matching the existing plan and interval", async () => {
		const f = await fixture();
		await editRetentionPolicy(f.runtime.kv, (policy) => ({ ...policy, reasons: [{ id: "cost", label: "Cost", offer: { type: "discount", code: "STAY" } }] }));
		const quote = (await f.options()).reasons[0]!.quote!;
		for (const mismatch of [{ active: false }, { firstPurchase: true }, { ruleId: "other-plan" }, { interval: "year" }, { mode: "live" }, { expiresAt: now.toISOString() }]) {
			f.lookup.mockResolvedValueOnce({ ...coupon, ...mismatch } as PublishedPromotion);
			await expect(f.run("accept_offer", { reasonId: "cost", quote })).rejects.toMatchObject({ status: 409 });
		}
		expect(f.change).not.toHaveBeenCalled();
		expect(await f.run("accept_offer", { reasonId: "cost" })).toMatchObject({ change: { state: "applied" } });
		expect(f.provider.validatePromotion).toHaveBeenCalledOnce();
		expect(f.provider.price).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ quantity: 1, unitAmount: 1000 }), coupon.productId, undefined);
		expect(f.processor.discounts).toEqual([{ id: "di_ours", promotion: "promo_ours" }]);
	});

	it("asks for new consent when the quoted price, invoice policy, approval requirement or matched offer changes", async () => {
		const f = await fixture();
		const target = { ruleId: "gold", interval: "month" as const };
		const latest = async () => (await f.options()).choices.find(plan => plan.ruleId === target.ruleId && plan.interval === target.interval)!.quote;
		const initial = await f.options();
		const originalPause = initial.reasons.find(reason => reason.id === "break")!.quote;
		const originalPrice = await latest();
		await f.repositories.rules.update("gold", { priceUsd: 99, updatedAt: now.toISOString() });
		await expect(f.run("switch", { ...target, quote: originalPrice })).rejects.toMatchObject({ status: 409 });
		const revisedPrice = await latest();
		await editRetentionPolicy(f.runtime.kv, policy => ({ ...policy, proration: "none" }));
		await expect(f.run("switch", { ...target, quote: revisedPrice })).rejects.toMatchObject({ status: 409 });
		const revisedProration = await latest();
		await editRetentionPolicy(f.runtime.kv, policy => ({ ...policy, switches: "approval", reasons: [{ id: "break", label: "I am taking a break", offer: { type: "switch", ...target } }] }));
		await expect(f.run("switch", { ...target, quote: revisedProration })).rejects.toMatchObject({ status: 409 });
		await expect(f.run("accept_offer", { reasonId: "break", quote: originalPause })).rejects.toMatchObject({ status: 409 });
		await expect(f.run("switch", { ...target, quote: undefined })).rejects.toMatchObject({ status: 409 });
		expect(await f.repositories.retentionChanges.count()).toBe(0);
		expect(f.change).not.toHaveBeenCalled();
	});

	it("requires the same publisher promotion and quoted terms and refuses a separate pending Stripe update", async () => {
		const f = await fixture();
		await editRetentionPolicy(f.runtime.kv, policy => ({ ...policy, reasons: [{ id: "cost", label: "Cost", offer: { type: "discount", code: "STAY" } }] }));
		const quote = (await f.options()).reasons[0]!.quote!;
		for (const patch of [{ terms: "5% off" }, { promotionId: "promo_replacement" }]) {
			f.lookup.mockResolvedValueOnce({ ...coupon, ...patch });
			await expect(f.run("accept_offer", { reasonId: "cost", quote })).rejects.toMatchObject({ status: 409 });
		}
		f.processor.pendingUpdate = true;
		expect(await f.run("accept_offer", { reasonId: "cost", quote })).toMatchObject({ change: { state: "failed" } });
		expect(f.change).not.toHaveBeenCalled();
	});

	it("lets publishers configure a reason-based alternative and refuses a changed price at approval", async () => {
		const f = await fixture();
		await retentionAdminPage(f.runtime, { request: f.request, user: f.user }, { type: "form_submit", action_id: "retention_reason", values: { id: "features", label: "I need different features", offer: "switch", ruleId: "gold", interval: "month" } });
		await editRetentionPolicy(f.runtime.kv, (policy) => ({ ...policy, switches: "approval" }));
		const view = await readerBillingChanges(f.runtime, f.request, { action: "list" });
		expect(JSON.stringify(view)).toContain("Switch to Gold");
		await f.run("accept_offer", { reasonId: "features" });
		const [row] = (await f.repositories.retentionChanges.query()).items;
		await f.repositories.rules.update("gold", { priceUsd: 40, updatedAt: now.toISOString() });
		await f.admin("retention_approve", row!.id);
		expect(await f.repositories.retentionChanges.get(row!.id)).toMatchObject({ state: "failed" });
		expect(f.change).not.toHaveBeenCalled();
	});

	it("retains confirmed stock until a transient local settlement failure is recovered", async () => {
		const f = await fixture();
		await f.repositories.offers.configure("test", "gold", "year", 1, null);
		const choice = (await f.options()).choices.find(plan => plan.ruleId === "gold" && plan.interval === "year")!;
		vi.spyOn(f.repositories.offers, "settle").mockRejectedValueOnce(new OfferError("This offer is busy."));
		const { change } = await f.run("switch", { ruleId: "gold", interval: "year", quote: choice.quote });
		expect(change).toMatchObject({ state: "queued" });
		const id = change!.id;
		expect(Object.keys((await f.repositories.offers.price("test", "gold", "year"))!.held)).toEqual([billingChangeHold(id)]);
		await recoverBillingChanges({ ...f.runtime, now: new Date(+now + 6 * 60_000) });
		expect(await f.repositories.retentionChanges.get(id)).toMatchObject({ state: "applied" });
		expect(await f.repositories.offers.price("test", "gold", "year")).toMatchObject({ sold: 1, held: {} });
		expect(f.change).toHaveBeenCalledTimes(1);
	});

	it("reserves the same final place as Checkout and settles only after the switch is verified", async () => {
		const f = await fixture();
		await f.repositories.offers.configure("test", "gold", "year", 1, null);
		const target = { ruleId: "gold", interval: "year" as const };
		const quote = (await f.options()).choices.find(plan => plan.ruleId === "gold" && plan.interval === "year")!.quote;
		await f.repositories.offers.reserve("test", "gold", "year", "existing-checkout", (+now / 1000) + 60, now);
		expect(await f.run("switch", { ...target, quote })).toMatchObject({ change: { state: "failed" } });
		expect(f.change).not.toHaveBeenCalled();
		await f.repositories.offers.settle("test", "gold", "year", "existing-checkout", false);
		f.change.mockImplementationOnce(async command => {
			f.processor.priceId = command.priceId!; f.processor.interval = command.target!.interval; f.processor.unitAmount = command.target!.amount;
			throw new Error("lost response");
		});
		const started = await f.run("switch", { ...target, quote });
		const id = started.change!.id;
		const held = (await f.repositories.offers.price("test", "gold", "year"))!;
		expect(held.held).toHaveProperty(billingChangeHold(id));
		await recoverPlaces(f.repositories, f.runtime.config, held, new Date(+now + 24 * 3_600_000));
		await expect(f.repositories.offers.reserve("test", "gold", "year", "competing-checkout", (+now / 1000) + 60, now)).rejects.toThrow("reserved");
		await recoverBillingChanges({ ...f.runtime, now: new Date(+now + 6 * 60_000) });
		expect(await f.repositories.offers.price("test", "gold", "year")).toMatchObject({ sold: 1, held: {} });
		expect(f.change).toHaveBeenCalledTimes(1);
	});

	it("verifies the selected staff member, role, terms and initiating operator for member-detail billing", async () => {
		const f = await fixture();
		const staff = { id: "operator-1", role: 50 };
		const list = (mailbox: string, user = staff) => staffBillingChanges(f.runtime, user, mailbox, { action: "list" });
		await expect(list(email, { id: "editor", role: 40 })).rejects.toMatchObject({ status: 403 });
		expect((await list("another@example.test")).memberships).toEqual([]);
		await editRetentionPolicy(f.runtime.kv, policy => ({ ...policy, switches: "approval" }));
		const [detail] = (await list(email)).memberships!;
		const plan = detail!.choices.find(item => item.ruleId === "gold" && item.interval === "year")!;
		const cmd = { action: "change" as const, membershipKey: f.key, requestId: crypto.randomUUID(), choice: "switch" as const, ruleId: plan.ruleId, interval: plan.interval, quote: plan.quote };
		await expect(staffBillingChanges(f.runtime, staff, "another@example.test", cmd)).rejects.toMatchObject({ status: 404 });
		await expect(staffBillingChanges(f.runtime, { id: "operator-2", role: 50 }, email, cmd)).rejects.toMatchObject({ status: 409 });
		const applied = await staffBillingChanges(f.runtime, staff, email, cmd);
		await staffBillingChanges(f.runtime, staff, email, cmd);
		expect(await f.repositories.retentionChanges.get(applied.change!.id)).toMatchObject({ state: "applied", requestedBy: staff.id });
		expect(f.change).toHaveBeenCalledTimes(1);
		for (const choice of ["cancel_at_end", "resume", "cancel_now"] as const) {
			const member = (await list(email)).memberships![0]!;
			const quote = member.staffActions!.find(action => action.choice === choice)!.quote;
			expect((await staffBillingChanges(f.runtime, staff, email, { action: "change", membershipKey: f.key, requestId: crypto.randomUUID(), choice, quote })).change?.state).toBe("applied");
		}
		expect((await list(email)).memberships).toEqual([]);
		expect(f.change).toHaveBeenCalledTimes(4);
		await eraseConfirmedBillingChanges(f.repositories, f.runtime.kv, subscription.id);
		expect(await f.repositories.retentionChanges.count()).toBe(0);
	});

	it("keeps an uncertain place while under review and reads Stripe before settling or releasing it", async () => {
		for (const applied of [true, false]) {
			const f = await fixture();
			await f.repositories.offers.configure("test", "gold", "year", 1, null);
			f.change.mockRejectedValueOnce(new Error("network response lost"));
			const submitted = await f.run("switch", { ruleId: "gold", interval: "year" });
			const id = submitted.change!.id;
			const later = { ...f.runtime, now: new Date(+now + 24 * 3_600_000) };
			await recoverBillingChanges(later);
			expect((await f.repositories.retentionChanges.get(id))?.state).toBe("review");
			await expect(eraseConfirmedBillingChanges(f.repositories, f.runtime.kv, subscription.id)).rejects.toMatchObject({ status: 409 });
			if (applied) {
				f.processor.priceId = "price_changed"; f.processor.interval = "year"; f.processor.unitAmount = 20_000;
			}
			await retentionAdminPage(later, { request: f.request, user: f.user }, { type: "block_action", action_id: applied ? "retention_check_review" : "retention_close_review", value: id });
			expect(await f.repositories.retentionChanges.get(id)).toMatchObject({ state: applied ? "applied" : "declined", reviewedBy: "staff" });
			expect(await f.repositories.offers.price("test", "gold", "year")).toMatchObject({ sold: applied ? 1 : 0, held: {} });
			expect(f.change).toHaveBeenCalledTimes(1);
		}
	});
});
