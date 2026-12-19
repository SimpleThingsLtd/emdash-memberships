import { beforeEach, describe, expect, it, vi } from "vitest";
import { createTestConfig, createTestRepositories, InMemoryKv } from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import { startVerifiedSubscriptionCheckout } from "../services/subscription-checkout.js";
import { offersPage } from "./admin.js";
import { prepareCoupon, publishCoupon } from "./coupons.js";
import { createOfferRepository, availability } from "./repository.js";

const provider = vi.hoisted(() => ({
	product: vi.fn(), createProduct: vi.fn(), coupon: vi.fn(), createCoupon: vi.fn(), listCodes: vi.fn(), code: vi.fn(),
	archiveCode: vi.fn(), renameCoupon: vi.fn(), account: vi.fn(), createCheckout: vi.fn(), session: vi.fn(), sessions: vi.fn(),
}));
vi.mock("stripe", () => ({ default: class {
	accounts = { retrieve: provider.account };
	products = { retrieve: provider.product, create: provider.createProduct };
	coupons = { create: provider.createCoupon, retrieve: provider.coupon, update: provider.renameCoupon };
	promotionCodes = { list: provider.listCodes, update: provider.archiveCode };
	rawRequest = provider.code;
	checkout = { sessions: { create: provider.createCheckout, retrieve: provider.session, list: provider.sessions } };
} }));
const now = new Date();
const config = createTestConfig({ stripeSecretKey: "sk_test_offers", publicSiteUrl: "https://example.test", stripeAllowPromotionCodes: false, currency: "gbp" });
const rule: RuleRecord = { id: "reader-plan", name: "Reader", scopeType: "site", scopeKey: "default",
	model: "subscription", priceUsd: 9, interval: "month", yearlyPriceUsd: 99, previewMode: "truncate", previewWords: 20,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: now.toISOString(), updatedAt: now.toISOString() };
const definition = { code: "READER25", name: "Launch", kind: "percent", amount: 25, duration: "repeating", months: 3,
	firstPurchase: true, maxRedemptions: 2 } as const;

beforeEach(() => {
	vi.resetAllMocks();
	provider.account.mockResolvedValue({ id: "acct_this" });
	provider.product.mockRejectedValue({ code: "resource_missing" });
	provider.coupon.mockRejectedValue({ code: "resource_missing" });
	provider.listCodes.mockResolvedValue({ data: [] });
	provider.code.mockResolvedValue({ id: "promo_local" });
	provider.createCheckout.mockImplementation(async (_params, options) => ({
		id: "cs_test_" + options.idempotencyKey.split(":")[1], url: "https://checkout.stripe.com/test",
	}));
});

describe("publisher offers", () => {
	it("creates a scoped promotion in admin, retries without another code, and archives it", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(rule);
		const submit = () => offersPage(repositories, config, { type: "form_submit", action_id: "offer_coupon", values: {
			price: "reader-plan:month", ...definition, first: "yes", maximum: 2,
		} });
		expect((await submit()).toast?.type).toBe("success");
		expect((await submit()).toast?.type).toBe("success");
		const code = await repositories.offers.coupon("test", definition.code);
		expect(code).toMatchObject({ active: true, ruleId: rule.id, interval: "month", accountId: "acct_this", promotionId: "promo_local" });
		expect(provider.createCoupon.mock.calls[0][0]).toMatchObject({ percent_off: 25, duration: "repeating", duration_in_months: 3, applies_to: { products: [code!.productId] } });
		expect(provider.code).toHaveBeenCalledTimes(1);
		expect(provider.code.mock.calls[0][2]).toMatchObject({ promotion: { type: "coupon", coupon: code!.couponId }, max_redemptions: 2, restrictions: { first_time_transaction: true } });
		await offersPage(repositories, config, { type: "block_action", action_id: "offer_retire", value: definition.code });
		expect(provider.archiveCode).toHaveBeenCalledWith("promo_local", { active: false });
		expect((await repositories.offers.coupon("test", definition.code))?.active).toBe(false);
	});

	it("checks the verified buyer and the price before fixing the code onto Checkout", async () => {
		const repository = createOfferRepository(new InMemoryKv());
		const coupon = await publishCoupon({ repository, config, rule, interval: "month", definition });
		provider.listCodes.mockResolvedValue({ data: [{ id: coupon.promotionId, livemode: false, max_redemptions: 2, times_redeemed: 0,
			restrictions: { first_time_transaction: true } }] });
		const params = { mode: "subscription" as const, allow_promotion_codes: true, line_items: [{ price_data: { product_data: { name: "Reader" }, currency: "gbp", unit_amount: 900 }, quantity: 1 }] };
		const input = { repository, config, ruleId: rule.id, interval: "month" as const, params, code: "reader25", previousPurchase: false, now };
		await expect(prepareCoupon({ ...input, previousPurchase: true })).rejects.toThrow("cannot be used");
		await expect(prepareCoupon({ ...input, interval: "year" })).rejects.toThrow("cannot be used");
		await prepareCoupon(input);
		expect(params).not.toHaveProperty("allow_promotion_codes");
		expect(params).toMatchObject({ discounts: [{ promotion_code: "promo_local" }], line_items: [{ price_data: { product: coupon.productId, unit_amount: 900 } }] });
		expect(params.line_items[0].price_data).not.toHaveProperty("product_data");
		provider.account.mockResolvedValue({ id: "acct_elsewhere" });
		await expect(prepareCoupon(input)).rejects.toThrow("cannot be used");
	});

	it("reserves one place when two browsers for the same verified reader race", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(rule);
		await repositories.offers.configure("test", rule.id, "month", 2, null);
		const buy = async (email: string) => {
			const session = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
			return startVerifiedSubscriptionCheckout({ repositories, config, rule, interval: "month", returnPath: "/membership", now,
				request: new Request("https://example.test", { headers: { cookie: "em_cash_session=" + session.token } }) });
		};
		await Promise.all([buy("same@example.test"), buy("same@example.test")]);
		const offer = await repositories.offers.price("test", rule.id, "month");
		expect(Object.keys(offer!.held)).toHaveLength(1);
		expect(availability(offer!).remaining).toBe(1);
		expect((await buy("next@example.test")).sessionId).toBeTruthy();
	});

	it("lets exactly one verified reader take the final place, releases an expired checkout, and counts a sale once", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(rule);
		await repositories.offers.configure("test", rule.id, "month", 1, null);
		async function buy(email: string, time: Date) {
			const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
			return startVerifiedSubscriptionCheckout({ repositories, config, request: new Request("https://example.test", { headers: { cookie: "em_cash_session=" + token } }),
				rule, interval: "month", returnPath: "/membership", now: time });
		}
		const first = await Promise.all([buy("a@example.test", now), buy("b@example.test", now)]);
		expect(first.filter(result => result.sessionId)).toHaveLength(1);
		expect(first.filter(result => result.error?.includes("reserved"))).toHaveLength(1);
		expect(provider.createCheckout).toHaveBeenCalledTimes(1);
		provider.session.mockResolvedValue({ mode: "subscription", livemode: false, status: "expired" });
		const later = new Date(now.getTime() + 2 * 3600_000);
		expect((await buy("c@example.test", later)).sessionId).toBeTruthy();
		const last = provider.createCheckout.mock.calls.at(-1)![0].metadata.emCashCheckoutAttempt;
		await Promise.all([true, true].map(() => repositories.offers.settle("test", rule.id, "month", last, true)));
		const state = await repositories.offers.price("test", rule.id, "month");
		expect(state).toMatchObject({ sold: 1, held: {} });
		expect(availability(state!).remaining).toBe(0);
		expect((await buy("d@example.test", later)).error).toContain("reserved");
		expect(await repositories.offers.price("live", rule.id, "month")).toBeNull();
	});

	it("refuses a new checkout at the deadline and retains capacity on an uncertain provider response", async () => {
		const repo = createOfferRepository(new InMemoryKv());
		await repo.configure("test", "plan", "year", 1, now.toISOString());
		await expect(repo.reserve("test", "plan", "year", "late", 123, now)).rejects.toThrow("ended");
		await repo.configure("test", "plan", "year", 1, null);
		await repo.reserve("test", "plan", "year", "same", 123, now);
		await repo.reserve("test", "plan", "year", "same", 123, now);
		await expect(repo.reserve("test", "plan", "year", "other", 123, now)).rejects.toThrow("reserved");
	});
});

describe("one-time reservation recovery", () => {
	it("keeps an uncertain and an asynchronously unpaid place, then releases a confirmed abandoned session", async () => {
		const { recoverPlaces } = await import("./inventory.js");
		const repositories = createTestRepositories();
		const expiry = Math.floor(now.getTime() / 1000) - 1;
		const id = crypto.randomUUID();
		const params = { mode: "payment" as const, client_reference_id: "reader", metadata: { emCashOneTimeOffer: id }, expires_at: expiry };
		await repositories.checkoutAttempts.saveById(null, { id, createdAt: new Date(now.getTime() - 3_600_000).toISOString(),
			purchaseKey: "article", identityKeys: [], processorKeyFingerprint: "fixture", processorMode: "test", params, sessionId: null, state: "ready",
			oneTime: { interval: "one_time", offerId: "article", currency: "gbp", accountId: "acct_this", productId: "prod_fixture", unitAmount: 500, firstPurchase: false } });
		await repositories.offers.configure("test", "article", "one_time", 1, null);
		await repositories.offers.reserve("test", "article", "one_time", id, expiry, now);
		const offer = (await repositories.offers.price("test", "article", "one_time"))!;
		const held = async () => (await repositories.offers.price("test", "article", "one_time"))!.held;
		provider.sessions.mockImplementationOnce(() => { throw new Error("Temporary provider error"); });
		await expect(recoverPlaces(repositories, config, offer, now)).rejects.toThrow(/confirmed/);
		expect(await held()).toHaveProperty(id);
		let status = "complete";
		provider.sessions.mockImplementation(async function* () {
			yield { ...params, id: "cs_test_lost", livemode: false, status, payment_status: "unpaid" };
		});
		await recoverPlaces(repositories, config, offer, now);
		expect(await held()).toHaveProperty(id);
		status = "expired";
		await recoverPlaces(repositories, config, offer, now);
		expect(await repositories.offers.price("test", "article", "one_time")).toMatchObject({ sold: 0, held: {} });
		expect(provider.createCheckout).not.toHaveBeenCalled();
	});

	it("cannot re-reserve a settled place in a delayed prepare request", async () => {
		const offers = createOfferRepository(new InMemoryKv());
		await offers.configure("test", "article", "one_time", 2, null);
		let preparing = true;
		const reserve = () => offers.reserve("test", "article", "one_time", "attempt", 123, now, async () => preparing);
		await reserve();
		preparing = false;
		await offers.settle("test", "article", "one_time", "attempt", true);
		await reserve();
		await offers.settle("test", "article", "one_time", "attempt", true);
		expect(await offers.price("test", "article", "one_time")).toMatchObject({ sold: 1, held: {} });
	});
});
