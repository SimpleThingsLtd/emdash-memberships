import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { configureEmCash, getEmCashConfig } from "../config.js";
import { sha256Hex } from "../rate-limit.js";
import { createRepositories } from "../repositories/index.js";
import { createTestStorage, InMemoryKv } from "../test-utils.js";
import type { EntitlementRecord, RuleRecord, SubscriptionRecord } from "../types.js";
import { MEMBERSHIP_WEBHOOK_EVENTS } from "../payments/stripe-events.js";
import { createEmCashNativePlugin } from "./plugin.js";
import { effectiveStripeConfig } from "./stripe-connection.js";
import { LIFECYCLE_EMAIL_TASK } from "./lifecycle-delivery.js";

const sdk = vi.hoisted(() => ({
	accounts: { retrieve: vi.fn() }, balance: { retrieve: vi.fn() },
	webhookEndpoints: { create: vi.fn(), list: vi.fn(), retrieve: vi.fn() },
	charges: { retrieve: vi.fn() }, invoicePayments: { list: vi.fn() },
	prices: { list: vi.fn(), retrieve: vi.fn() }, events: { retrieve: vi.fn() },
	checkout: { sessions: { create: vi.fn(), retrieve: vi.fn(), listLineItems: vi.fn() } },
	subscriptions: { retrieve: vi.fn() }, invoices: { retrieve: vi.fn() },
}));
vi.mock("stripe", async original => {
	const actual = await original<typeof import("stripe")>();
	return {
		...actual,
		default: class extends actual.default {
			constructor(...args: ConstructorParameters<typeof actual.default>) {
				super(...args);
				Object.assign(this, sdk);
			}
		},
	};
});

const site = "https://publisher.example";
const key = "rk_test_ownerFixture";
const signingSecret = "whsec_endpointFixture";
const owner = { accountId: "acct_fixture", mode: "test" };
const eventUrl = site + "/_emdash/api/plugins/em-cash/stripe-webhook";
const hostKey = () => "emdash_enc_v1_" + Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
const locator = { collection: "posts", entryId: "01J00000000000000000000000", slug: "story" };
const rule: RuleRecord = {
	id: "plan-weekly-news", scopeType: "site", scopeKey: "default", model: "subscription", interval: "month",
	priceUsd: 1, ttlHours: null, freeCount: null, windowDays: null, previewMode: "truncate", previewWords: 20,
	createdAt: "2026-01-01T00:00:00Z", updatedAt: "2026-01-01T00:00:00Z",
};

function stripePrice(id: string) {
	const once = id === "price_once";
	return {
		id, active: true, livemode: false, product: { id: "prod_fixture", active: true, livemode: false },
		currency: "gbp", unit_amount: once ? 250 : id === "price_year" ? 6000 : 600,
		billing_scheme: "per_unit", type: once ? "one_time" : "recurring",
		recurring: once ? null : { interval: id === "price_year" ? "year" : "month", interval_count: 1, usage_type: "licensed" },
	};
}

function fixture() {
	const kv = new InMemoryKv();
	const storage = createTestStorage();
	const repositories = createRepositories({ kv, storage });
	const routes = createEmCashNativePlugin().routes!;
	async function call(name: string, input: unknown, options: { role?: number; cookie?: string; signature?: string; method?: string } = {}) {
		return routes[name]!.handler({
			kv, storage, input, user: options.role ? { id: "operator", role: options.role } : null,
			request: new Request(site + "/_emdash/api/plugins/em-cash/" + name, {
				method: options.method ?? "POST",
				headers: { ...(options.cookie ? { cookie: options.cookie } : {}), ...(options.signature ? { "stripe-signature": options.signature } : {}) },
			}),
			requestMeta: { ip: "127.0.0.1" }, site: { name: "Publisher", url: site }, log: { warn: vi.fn() },
			content: { get: async () => ({ status: "published", slug: locator.slug, data: { title: "Story" } }) },
		} as never) as Promise<any>;
	}
	const settings = (input: unknown) => call("stripe-connection", input, { role: 50 });
	const admin = (input: Record<string, unknown>, role = 50) => call("admin", { page: "/status", ...input }, { role });
	async function connect(overrides: Record<string, unknown> = {}) {
		const { revision } = await settings({ action: "status" });
		return settings({ action: "connect", revision, ...owner, key, ...overrides });
	}
	const attach = (ruleId: string, priceId: string, role = 50) => admin({
		type: "form_submit", action_id: "import_stripe_price:" + ruleId, values: { priceId },
	}, role);
	async function deliver(type: string, object: unknown, secret = signingSecret, extra: Record<string, unknown> = {}) {
		const event = { id: "evt_fixture", object: "event", created: Math.floor(Date.now() / 1000), livemode: false, type, data: { object }, ...extra };
		const payload = JSON.stringify(event);
		const signature = Stripe.webhooks.generateTestHeaderString({ payload, secret });
		return call("stripe-webhook", new TextEncoder().encode(payload), { signature });
	}
	return { kv, storage, repositories, call, settings, admin, connect, attach, deliver };
}

function simulateEndpoints() {
	const endpoints: any[] = [];
	const creates = new Map<string, any>();
	sdk.webhookEndpoints.list.mockImplementation(async () => ({
		data: endpoints.map(({ secret, ...endpoint }) => endpoint), has_more: false,
	}));
	sdk.webhookEndpoints.create.mockImplementation(async (params, { idempotencyKey }) => {
		let endpoint = creates.get(idempotencyKey);
		if (!endpoint) {
			endpoint = { id: "we_fixture" + (endpoints.length + 1), livemode: false, status: "enabled",
				secret: signingSecret, ...params };
			endpoints.push(endpoint);
			creates.set(idempotencyKey, endpoint);
		}
		return endpoint;
	});
	sdk.webhookEndpoints.retrieve.mockImplementation(async id => endpoints.find(entry => entry.id === id));
	return endpoints;
}

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubEnv("STRIPE_SECRET_KEY", "");
	vi.stubEnv("STRIPE_WEBHOOK_SECRET", "");
	vi.stubEnv("PUBLIC_SITE_URL", site);
	vi.stubEnv("EM_CASH_CURRENCY", "gbp");
	vi.stubEnv("EM_CASH_CHECKOUT_ENABLED", undefined);
	vi.stubEnv("EMDASH_ENCRYPTION_KEY", hostKey());
	configureEmCash({});
	sdk.accounts.retrieve.mockResolvedValue({ id: owner.accountId });
	sdk.balance.retrieve.mockResolvedValue({ livemode: false });
	sdk.prices.list.mockResolvedValue({ object: "list", data: [] });
	sdk.prices.retrieve.mockImplementation(async (id: string) => stripePrice(id));
	sdk.checkout.sessions.create.mockResolvedValue({ id: "cs_test_fixture", url: "https://checkout.stripe.com/fixture" });
});
afterEach(() => { vi.unstubAllEnvs(); configureEmCash({}); });

describe("administrator Stripe connection", () => {
	it("retains environment-only operation without host encryption and rejects a different provider mode", async () => {
		vi.stubEnv("STRIPE_SECRET_KEY", key);
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
		vi.stubEnv("EMDASH_ENCRYPTION_KEY", "");
		const f = fixture();
		expect(await f.settings({ action: "status" })).toMatchObject({ source: "environment", canEncrypt: false });
		expect(await f.settings({ action: "verify-environment" })).toMatchObject(owner);
		await expect(f.connect()).rejects.toThrow(/ENCRYPTION_KEY/);
		expect((await f.deliver("product.updated", { id: "prod_fixture" })).status).toBe(202);
		expect(await effectiveStripeConfig(f.kv, getEmCashConfig())).toBe(getEmCashConfig());
		sdk.balance.retrieve.mockResolvedValue({ livemode: true });
		await expect(f.settings({ action: "verify-environment" })).rejects.toThrow(/different account or mode/);
		expect(sdk.webhookEndpoints.create).not.toHaveBeenCalled();
	});

	it("uses an encrypted pair, reuses the endpoint and rejects stale writers and non-administrators", async () => {
		const endpoints = simulateEndpoints();
		const f = fixture();
		for (const role of [undefined, 10, 30, 40]) {
			await expect(f.call("stripe-connection", { action: "connect", revision: null, ...owner, key }, { role })).rejects.toThrow(/administrators/);
		}
		await expect(f.call("stripe-connection", { action: "status" }, { role: 50, method: "GET" })).rejects.toThrow(/POST/);
		const first = await f.connect();
		const second = await f.connect({ key: "" });
		expect(first).toMatchObject({ ...owner, source: "site", endpointId: "we_fixture1" });
		expect(second.endpointId).toBe(first.endpointId);
		expect(endpoints).toHaveLength(1);
		expect(sdk.webhookEndpoints.create.mock.calls[0][0]).toMatchObject({ url: eventUrl, enabled_events: MEMBERSHIP_WEBHOOK_EVENTS, connect: false });
		const diagnostics = await f.admin({ type: "page_load", page: "/connections" });
		const output = JSON.stringify([first, second, diagnostics, await f.kv.list()]);
		expect(output).not.toContain(key);
		expect(output).not.toContain(signingSecret);
		expect(output).toContain('"ciphertext"');
		expect(output).toContain("No signed delivery recorded");
		expect((await effectiveStripeConfig(f.kv, getEmCashConfig())).stripeSecretKey).toBe(key);
		await expect(f.settings({ action: "environment", revision: first.revision })).rejects.toThrow(/changed/);
		await expect(f.connect({ accountId: "acct_other" })).rejects.toThrow(/already registered/);
		await expect(f.connect({ mode: "live" })).rejects.toThrow(/already registered/);
	});

	it("recovers a lost Stripe create response with the same idempotency key and one endpoint", async () => {
		const endpoints = simulateEndpoints();
		const create = sdk.webhookEndpoints.create.getMockImplementation()!;
		sdk.webhookEndpoints.create.mockImplementationOnce(async (...args) => { await create(...args); throw Error("lost"); });
		const f = fixture();
		await expect(f.connect()).rejects.toThrow(/refresh and retry/);
		expect(await f.settings({ action: "status" })).toMatchObject({ source: "environment" });
		await f.connect();
		expect(endpoints).toHaveLength(1);
		expect(sdk.webhookEndpoints.create.mock.calls[1]).toEqual(sdk.webhookEndpoints.create.mock.calls[0]);
	});

	it("recovers after the database loses the final write and serializes simultaneous setup", async () => {
		const endpoints = simulateEndpoints();
		const f = fixture();
		const cas = f.kv.compareAndSet.bind(f.kv);
		let fail = true;
		vi.spyOn(f.kv, "compareAndSet").mockImplementation(async (name, revision, value: any) => {
			if (value.active && fail) { fail = false; throw Error("fixture write failed"); }
			return cas(name, revision, value);
		});
		await Promise.allSettled([f.connect(), f.connect()]);
		expect(endpoints).toHaveLength(1);
		await f.connect();
		expect(endpoints).toHaveLength(1);
		expect((await f.settings({ action: "status" })).source).toBe("site");
	});

	it("adopts an endpoint found on a later page only with its secret and checked delivery evidence", async () => {
		const f = fixture();
		const endpoint = { url: eventUrl, id: "we_existing", livemode: false, status: "enabled", enabled_events: ["*"] };
		sdk.webhookEndpoints.list.mockImplementation(async ({ starting_after }) => starting_after ?
			{ data: [endpoint], has_more: false } : { data: [{ ...endpoint, id: "we_other", url: site + "/other" }], has_more: true });
		await expect(f.connect()).rejects.toThrow(/already exists/);
		const active = await f.connect({ signingSecret });
		expect(active.endpointId).toBe("we_existing");
		expect(sdk.webhookEndpoints.create).not.toHaveBeenCalled();
		expect((await f.deliver("product.updated", { id: "prod_fixture" }, signingSecret, { livemode: true })).status).toBe(400);
		expect((await f.deliver("product.updated", { id: "prod_fixture" }, signingSecret, { account: "acct_other" })).status).toBe(400);
		sdk.events.retrieve.mockRejectedValueOnce({ statusCode: 404 });
		expect((await f.deliver("product.updated", { id: "prod_fixture" })).status).toBe(400);
		const created = Math.floor(Date.now() / 1000);
		sdk.events.retrieve.mockResolvedValue({ id: "evt_fixture", object: "event", livemode: false, created, type: "product.updated", data: { object: { id: "prod_fixture" } } });
		expect((await f.deliver("product.updated", { id: "prod_fixture" }, signingSecret, { created })).status).toBe(202);
		expect(JSON.stringify(await f.admin({ type: "page_load", page: "/connections" }))).toContain("Stripe Events API confirmed");
	});

	it("rejects foreign identities and incomplete, redirected, disabled or duplicate endpoints", async () => {
		const f = fixture();
		sdk.accounts.retrieve.mockResolvedValueOnce({ id: "acct_other" });
		await expect(f.connect()).rejects.toThrow(/different account/);
		sdk.balance.retrieve.mockResolvedValueOnce({ livemode: true });
		await expect(f.connect()).rejects.toThrow(/different account or mode/);
		const endpoint = { url: eventUrl, id: "we_existing", livemode: false, status: "enabled", enabled_events: ["*"] };
		for (const patch of [{ livemode: true }, { enabled_events: [] }, { status: "disabled" }, { application: "ca_other" }, { url: eventUrl + "/" }]) {
			sdk.webhookEndpoints.list.mockResolvedValueOnce({ data: [{ ...endpoint, ...patch }], has_more: false });
			await expect(f.connect({ signingSecret })).rejects.toThrow(/existing endpoint/);
		}
		sdk.webhookEndpoints.list.mockResolvedValueOnce({ data: [endpoint, endpoint], has_more: false });
		await expect(f.connect()).rejects.toThrow(/Multiple/);
		expect(sdk.webhookEndpoints.create).not.toHaveBeenCalled();
	});

	it("recovers a revoked key, host-key loss and signing-secret rotation without leaking provider text", async () => {
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		sdk.accounts.retrieve.mockRejectedValueOnce({ statusCode: 401, message: key });
		await expect(f.connect()).rejects.toThrow(/Replace it/);
		sdk.webhookEndpoints.list.mockRejectedValueOnce({ statusCode: 403, message: signingSecret });
		await expect(f.connect()).rejects.toThrow(/permissions/);
		vi.stubEnv("EMDASH_ENCRYPTION_KEY", hostKey());
		const lost = await f.settings({ action: "status" });
		expect(lost.needsHostKey).toBe(true);
		expect(await effectiveStripeConfig(f.kv, getEmCashConfig())).toMatchObject({ stripeSecretKey: null, checkoutEnabled: false });
		const rotatedKey = "rk_test_rotatedFixture";
		const rotatedSecret = "whsec_rotatedFixture";
		await f.connect({ key: rotatedKey, signingSecret: rotatedSecret });
		expect(await effectiveStripeConfig(f.kv, getEmCashConfig())).toMatchObject({ stripeSecretKey: rotatedKey, stripeWebhookSecret: rotatedSecret });
		expect((await f.deliver("product.updated", { id: "prod_fixture" })).status).toBe(400);
		vi.stubEnv("STRIPE_SECRET_KEY", rotatedKey);
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", rotatedSecret);
		configureEmCash({});
		const { revision } = await f.settings({ action: "status" });
		expect(await f.settings({ action: "environment", revision })).toMatchObject({ source: "environment" });
		expect(await f.kv.list("state:stripe-connection")).toEqual([]);
	});

	it("keeps live setup closed until the host explicitly enables new purchases", async () => {
		const f = fixture();
		sdk.balance.retrieve.mockResolvedValue({ livemode: true });
		sdk.webhookEndpoints.list.mockResolvedValue({ data: [], has_more: false });
		sdk.webhookEndpoints.create.mockImplementation(async params => ({ ...params, livemode: true, status: "enabled", id: "we_liveFixture", secret: signingSecret }));
		sdk.webhookEndpoints.retrieve.mockResolvedValue({ id: "we_liveFixture", url: eventUrl, livemode: true, status: "enabled", enabled_events: MEMBERSHIP_WEBHOOK_EVENTS });
		await f.connect({ mode: "live", key: "rk_live_demoFixture" });
		const checkout = () => f.call("checkout", { action: "create", ruleId: rule.id, returnPath: "/membership" });
		expect(await checkout()).toMatchObject({ enabled: false });
		expect(await f.call("membership", {})).toMatchObject({ stripeCheckoutAvailable: false });
		vi.stubEnv("EM_CASH_CHECKOUT_ENABLED", "true");
		configureEmCash({});
		expect((await effectiveStripeConfig(f.kv, getEmCashConfig())).checkoutEnabled).toBe(true);
		expect(await f.call("membership", {})).toMatchObject({ stripeCheckoutAvailable: true });
		expect(sdk.checkout.sessions.create).not.toHaveBeenCalled();
	});

	it("rechecks a scheduled trial reminder with only the site-managed Stripe key", async () => {
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		const now = new Date().toISOString();
		const trialEnd = Math.floor(Date.now() / 1000) + 2 * 86_400;
		const date = new Date(trialEnd * 1000).toISOString();
		const email = "buyer@example.com";
		const id = "sub_trialFixture";
		await f.repositories.subscriptions.upsert({ id, email, verifiedCheckoutEmail: email, stripeCustomerId: "cus_fixture",
			ruleId: rule.id, ruleScopeType: "site", ruleScopeKey: "default", status: "trialing", currentPeriodEnd: date,
			paidThrough: null, cancelAtPeriodEnd: false, createdAt: now, updatedAt: now, endedAt: null, interval: "month", currency: "gbp", priceUsd: 6 });
		await f.repositories.lifecycleJobs.put("due-trial", { state: "pending", attempts: 0, dueAt: now, kind: "member.trial_ending",
			source: { type: "subscription", id, date, emailHash: await sha256Hex(email) } });
		sdk.subscriptions.retrieve.mockResolvedValue({ id, status: "trialing", customer: "cus_fixture", livemode: false, trial_end: trialEnd,
			items: { data: [{ id: "si_fixture", quantity: 1, price: stripePrice("price_month") }] } });
		const send = vi.fn();
		const cron = createEmCashNativePlugin().hooks.cron!.handler;
		await cron({ name: LIFECYCLE_EMAIL_TASK } as never, { kv: f.kv, storage: f.storage, site: { name: "Publisher" }, email: { send } } as never);
		expect(sdk.subscriptions.retrieve).toHaveBeenCalled();
		expect(send).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ to: email }));
	});
});

describe("existing Stripe prices through the plan editor and reader routes", () => {
	it.each([
		{ promoted: false, quantity: 1 }, { promoted: true, quantity: 1 }, { promoted: true, quantity: 3 },
	])("fulfills an imported yearly price for $quantity seats with promotion $promoted", async ({ promoted, quantity }) => {
		vi.stubEnv("EM_CASH_STRIPE_PROMOTION_CODES", String(promoted));
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		await f.repositories.rules.create({ ...rule, yearlyPriceUsd: 99, ...(quantity > 1 ? { teamSeatsMax: 5 } : {}) });
		await expect(f.attach(rule.id, "price_month", 40)).rejects.toThrow(/administrators/);
		const editor = await f.admin({ type: "block_action", action_id: "edit_rule", value: rule.id });
		expect(JSON.stringify(editor)).toContain("import_stripe_price:" + rule.id);
		const imported = await f.attach(rule.id, "price_month");
		expect(imported.toast.type).toBe("success");
		expect(JSON.stringify(imported.blocks)).toContain("prod_fixture");
		expect((await f.call("plans", {})).plans[0].offers).toEqual([{ interval: "month", price: 6 }, { interval: "year", price: 99 }]);
		expect((await f.attach(rule.id, "price_year")).toast.type).toBe("success");
		expect((await f.attach(rule.id, "price_year")).toast.type).toBe("success");
		const saved = await f.repositories.rules.get(rule.id);
		expect(saved?.stripePrices).toMatchObject({
			month: { ...owner, productId: "prod_fixture", id: "price_month", unitAmount: 600, currency: "gbp" },
			year: { ...owner, productId: "prod_fixture", id: "price_year", unitAmount: 6000, currency: "gbp" },
		});
		const publicPlans = await f.call("plans", {});
		expect(publicPlans.plans[0].offers[1]).toEqual({ interval: "year", price: 60 });
		expect(JSON.stringify(publicPlans)).not.toContain(owner.accountId);
		const { token } = await f.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
		const checkout = (interval: string, cookie?: string) => f.call("checkout", { action: "create", ruleId: rule.id, quantity, interval, returnPath: "/membership", priceId: "price_untrusted" }, { cookie });
		expect(await checkout("year")).toMatchObject({ verificationRequired: true });
		const cookie = "em_cash_session=" + token;
		expect(await checkout("year", cookie)).toMatchObject({ sessionId: "cs_test_fixture" });
		const [params] = sdk.checkout.sessions.create.mock.calls[0];
		expect(params).toMatchObject({ mode: "subscription", line_items: [{ price: "price_year", quantity }], currency: "gbp", customer_email: "buyer@example.com" });
		expect(params.line_items[0].price_data).toBeUndefined();
		const session = { id: "cs_test_fixture", mode: "subscription", status: "complete", payment_status: "paid", livemode: false,
			subscription: "sub_fixture", customer: "cus_fixture", metadata: params.metadata, expires_at: params.expires_at, client_reference_id: null,
			...(promoted ? { allow_promotion_codes: true, discounts: [{ promotion_code: "promo_fixture" }], currency: "gbp",
				amount_subtotal: 6000 * quantity, amount_total: 4500 * quantity, total_details: { amount_discount: 1500 * quantity, amount_tax: 0 }, invoice: "in_fixture" } : {}) };
		sdk.invoices.retrieve.mockResolvedValue({
			id: "in_fixture", livemode: false, customer: "cus_fixture", subscription: "sub_fixture", billing_reason: "subscription_create",
			status: "paid", currency: "gbp", subtotal: 6000 * quantity, total: 4500 * quantity, amount_paid: 4500 * quantity, amount_due: 4500 * quantity, amount_remaining: 0,
			total_discount_amounts: [{ amount: 1500 * quantity, discount: { promotion_code: "promo_fixture" } }], status_transitions: { paid_at: 1890000000 },
		});
		sdk.checkout.sessions.retrieve.mockResolvedValueOnce({ ...session, status: "open", url: "https://checkout.stripe.com/fixture" }).mockResolvedValue(session);
		expect(await checkout("year", cookie)).toMatchObject({ sessionId: "cs_test_fixture" });
		expect(sdk.checkout.sessions.create).toHaveBeenCalledTimes(1);
		// Once sold, the subscription must match its original price even if the owner removes the entire plan.
		await f.repositories.rules.delete(rule.id);
		const subscription = { id: "sub_fixture", status: "active", customer: "cus_fixture", livemode: false,
			metadata: params.subscription_data.metadata, latest_invoice: { status: "paid", currency: "gbp", amount_paid: quantity * (promoted ? 4500 : 6000) },
			items: { data: [{ id: "si_fixture", quantity, current_period_end: 2000000000, price: { ...stripePrice("price_year"), product: "prod_fixture" } }] } };
		for (const change of [{ id: "price_lookalike" }, { product: "prod_other" }]) {
			sdk.subscriptions.retrieve.mockResolvedValueOnce({ ...subscription, items: { data: [{
				...subscription.items.data[0], price: { ...subscription.items.data[0].price, ...change },
			}] } });
			await f.deliver("checkout.session.completed", session);
			expect(await f.repositories.entitlements.listAll()).toHaveLength(0);
		}
		sdk.subscriptions.retrieve.mockResolvedValue(subscription);
		expect((await f.deliver("checkout.session.completed", session)).status).toBe(200);
		expect((await f.deliver("checkout.session.completed", session)).status).toBe(200);
		expect(await f.repositories.subscriptions.listAll()).toMatchObject([{ ruleId: rule.id, interval: "year", priceUsd: 60, verifiedCheckoutEmail: "buyer@example.com" }]);
		expect(await f.repositories.entitlements.listAll()).toMatchObject([{ amountUsd: quantity * (promoted ? 45 : 60) }]);
		if (quantity > 1) expect((await f.repositories.subscriptions.listAll())[0]?.team).toMatchObject({ seats: quantity, priceId: "price_year", itemId: "si_fixture" });
	});

	it("runs an imported one-time price through article Checkout and its signed webhook across a later price edit", async () => {
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		const once = { ...rule, id: "article-rule", scopeType: "content" as const, scopeKey: "posts/story", model: "per-article" as const };
		await f.repositories.rules.create(once);
		expect((await f.attach(once.id, "price_once")).toast.type).toBe("success");
		expect((await f.attach(once.id, "price_month")).toast.type).toBe("error");
		const readerId = "reader-price-fixture";
		const checkout = await f.call("checkout", { action: "create", ...locator }, { cookie: "em_cash_reader=" + readerId });
		expect(checkout.sessionId).toBe("cs_test_fixture");
		const [params] = sdk.checkout.sessions.create.mock.calls[0];
		expect(params).toMatchObject({ mode: "payment", line_items: [{ price: "price_once", quantity: 1 }], metadata: { priceUsd: "2.5" } });
		const session = {
			id: checkout.sessionId, mode: "payment", status: "complete", payment_status: "paid", customer: "cus_article",
			payment_intent: "pi_once", currency: "gbp", livemode: false, amount_total: 250, created: Math.floor(Date.now() / 1000),
			metadata: params.metadata, client_reference_id: params.client_reference_id,
		};
		const lines = { has_more: false, data: [{ quantity: 1, price: { ...stripePrice("price_once"), product: "prod_fixture" } }] };
		sdk.checkout.sessions.retrieve.mockResolvedValue(session);
		sdk.checkout.sessions.listLineItems.mockResolvedValue(lines);
		expect((await f.admin({ type: "block_action", action_id: "inline_stripe_price:" + once.id, value: "one_time/price_once" })).toast.type).toBe("success");
		await f.repositories.rules.update(once.id, { priceUsd: 4, updatedAt: new Date().toISOString() });
		vi.stubEnv("EM_CASH_CURRENCY", "usd");
		configureEmCash({});
		sdk.checkout.sessions.listLineItems.mockResolvedValueOnce({ ...lines, data: [{ quantity: 1, price: { ...lines.data[0].price, id: "price_different" } }] });
		await f.deliver("checkout.session.completed", session);
		expect(await f.repositories.entitlements.listAll()).toHaveLength(0);
		expect((await f.deliver("checkout.session.completed", session)).status).toBe(200);
		expect((await f.deliver("checkout.session.completed", session)).status).toBe(200);
		expect(await f.repositories.entitlements.listAll()).toMatchObject([{ contentId: "posts/story", paymentRef: "stripe:pi_once" }]);
		// Another session with copied, same-value metadata has no sale in this site's database.
		const other = { ...session, id: "cs_test_someoneelse", payment_intent: "pi_other" };
		sdk.checkout.sessions.retrieve.mockResolvedValue(other);
		await f.deliver("checkout.session.completed", other);
		expect(await f.repositories.entitlements.listAll()).toHaveLength(1);
	});

	it("rejects foreign, inactive and unsupported prices without altering the existing offer", async () => {
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		await f.repositories.rules.create(rule);
		const valid = stripePrice("price_month");
		for (const change of [
			{ id: "price_other" }, { livemode: true }, { active: false }, { product: { ...valid.product, active: false } },
			{ currency: "eur" }, { currency_options: { gbp: {}, eur: {} } }, { billing_scheme: "tiered" },
			{ custom_unit_amount: {} }, { transform_quantity: { divide_by: 3 } }, { unit_amount_decimal: "600.2" },
			{ recurring: { ...valid.recurring, interval: "week" } }, { recurring: { ...valid.recurring, interval_count: 2 } },
			{ recurring: { ...valid.recurring, usage_type: "metered" } }, { recurring: { ...valid.recurring, trial_period_days: 5 } },
		]) {
			sdk.prices.retrieve.mockResolvedValueOnce({ ...valid, ...change });
			expect((await f.attach(rule.id, valid.id)).toast.type).toBe("error");
		}
		sdk.accounts.retrieve.mockResolvedValueOnce({ id: "acct_foreign" });
		expect((await f.attach(rule.id, valid.id)).toast.type).toBe("error");
		sdk.prices.retrieve.mockRejectedValueOnce({ statusCode: 404 });
		expect((await f.attach(rule.id, valid.id)).toast.message).toMatch(/active replacement/);
		expect(await f.repositories.rules.get(rule.id)).toEqual(rule);
		const path = { ...rule, id: "free-path", scopeType: "path" as const, scopeKey: "/news/**", model: "per-article" as const, free: true };
		await f.repositories.rules.create(path);
		expect((await f.attach(path.id, "price_once")).toast.type).toBe("error");
		expect(await f.repositories.rules.get(path.id)).toEqual(path);
	});

	it("rechecks the selected price before reserving a subscription and allows recovery with a new price or inline pricing", async () => {
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		await f.repositories.rules.create(rule);
		await f.attach(rule.id, "price_month");
		const { token } = await f.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
		const checkout = () => f.call("checkout", { action: "create", ruleId: rule.id, interval: "month", returnPath: "/membership" }, { cookie: "em_cash_session=" + token });
		sdk.prices.retrieve.mockRejectedValueOnce({ statusCode: 404, message: key });
		expect(await checkout()).toMatchObject({ error: expect.stringMatching(/replacement/) });
		sdk.accounts.retrieve.mockResolvedValueOnce({ id: "acct_other" });
		expect(await checkout()).toMatchObject({ error: expect.stringMatching(/different Stripe account/) });
		expect(sdk.checkout.sessions.create).not.toHaveBeenCalled();
		expect(await f.kv.list("checkout:sale:")).toEqual([]);
		const edit = await f.admin({ type: "form_submit", action_id: "save_rule:" + rule.id,
			values: { scopeType: "site", scopeKey: "default", model: "subscription", interval: "month", priceUsd: "20", previewMode: "truncate", previewWords: "20" } });
		expect(edit.toast).toMatchObject({ type: "error", message: expect.stringMatching(/inline pricing/) });
		expect((await f.attach(rule.id, "price_replacement")).toast.type).toBe("success");
		const stale = await f.admin({ type: "block_action", action_id: "inline_stripe_price:" + rule.id, value: "month/price_month" });
		expect(stale.toast.type).toBe("error");
		expect((await f.admin({ type: "block_action", action_id: "inline_stripe_price:" + rule.id, value: "month/price_replacement" })).toast.type).toBe("success");
		expect((await checkout()).sessionId).toBe("cs_test_fixture");
		expect(sdk.checkout.sessions.create.mock.calls[0][0].line_items[0]).toMatchObject({ price_data: { unit_amount: 600, currency: "gbp" }, quantity: 1 });
	});

	it("releases a specifically rejected price but keeps an uncertain Stripe request on its original sale", async () => {
		simulateEndpoints();
		const f = fixture();
		await f.connect();
		await f.repositories.rules.create(rule);
		await f.attach(rule.id, "price_month");
		const { token } = await f.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }], expiresAt: null });
		const checkout = () => f.call("checkout", { action: "create", ruleId: rule.id, returnPath: "/membership" }, { cookie: "em_cash_session=" + token });
		sdk.checkout.sessions.create.mockRejectedValueOnce({ type: "StripeInvalidRequestError", statusCode: 400, param: "line_items[0][price]" });
		expect((await checkout()).error).toMatch(/replacement/);
		await f.attach(rule.id, "price_replacement");
		sdk.checkout.sessions.create.mockRejectedValueOnce({ type: "StripeConnectionError" });
		expect((await checkout()).sessionId).toBeUndefined();
		await f.attach(rule.id, "price_next");
		expect((await checkout()).sessionId).toBe("cs_test_fixture");
		const [rejected, uncertain, retried] = sdk.checkout.sessions.create.mock.calls;
		expect(uncertain[0].line_items[0].price).toBe("price_replacement");
		expect(uncertain[1].idempotencyKey).not.toBe(rejected[1].idempotencyKey);
		expect(retried).toEqual(uncertain);
	});

	it("uses environment credentials for monthly checkout with the same imported ownership checks", async () => {
		vi.stubEnv("STRIPE_SECRET_KEY", key);
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
		vi.stubEnv("EMDASH_ENCRYPTION_KEY", "");
		const f = fixture();
		await f.repositories.rules.create(rule);
		await f.attach(rule.id, "price_month");
		const { token } = await f.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:reader@example.com" }], expiresAt: null });
		const checkout = () => f.call("checkout", { action: "create", ruleId: rule.id, returnPath: "/membership" }, { cookie: "em_cash_session=" + token });
		sdk.accounts.retrieve.mockResolvedValueOnce({ id: "acct_reconfigured" });
		expect((await f.attach(rule.id, "price_year")).toast.message).toMatch(/different Stripe account/);
		sdk.accounts.retrieve.mockResolvedValueOnce({ id: "acct_reconfigured" });
		expect((await checkout()).error).toMatch(/different Stripe account/);
		expect((await checkout()).sessionId).toBe("cs_test_fixture");
		expect(sdk.checkout.sessions.create.mock.calls[0][0].line_items).toEqual([{ price: "price_month", quantity: 1 }]);
	});
});

describe("signed payment alerts in member history", () => {
	const payer = "founder@example.com";
	const recipient = "recipient@example.com";
	const intent = "pi_founder";
	const signal = { id: "dp_founder", payment_intent: intent, charge: "ch_founder", livemode: false };
	const purchase: EntitlementRecord = {
		id: "gift-founder", subjectType: "member", subjectId: "member:" + payer, contentId: "*", ruleId: rule.id,
		accessType: "subscription", source: "stripe", status: "active", amountUsd: 9, paymentRef: "stripe:" + intent,
		createdAt: rule.createdAt, expiresAt: null, giftKind: "founding", gift: {
			offerId: "founders", name: "Founders", kind: "founding", buyer: payer, recipient: payer,
			state: "redeemed", code: "", message: "", deliveryAt: rule.createdAt, redeemBy: rule.createdAt,
			durationDays: 180, currency: "gbp", baseUrl: site,
		},
	};
	beforeEach(() => {
		vi.stubEnv("STRIPE_SECRET_KEY", key);
		vi.stubEnv("STRIPE_WEBHOOK_SECRET", signingSecret);
		sdk.charges.retrieve.mockResolvedValue({ id: "ch_founder", payment_intent: intent, livemode: false, customer: null });
	});
	const history = (f: ReturnType<typeof fixture>, email: string) => f.call("member-operations", { action: "history", email }, { role: 50 });

	it("keeps a warning arriving before Checkout, suspends only the disputed gift, and restores a won case once", async () => {
		const f = fixture();
		const alert = (type: string, id: string, status = "needs_response", created = 10) =>
			f.deliver(type, { ...signal, status }, signingSecret, { id, created });
		await alert("radar.early_fraud_warning.created", "evt_warn");
		expect((await history(f, payer)).paymentAlerts).toEqual([]);
		await f.storage.entitlements.put(purchase.id, purchase);
		const grant = { ...purchase, id: "independent-grant", source: "grant" as const, gift: undefined, giftKind: undefined, paymentRef: "grant:independent" };
		await f.storage.entitlements.put(grant.id, grant);
		expect((await history(f, payer)).paymentAlerts.map((r: { kind: string }) => r.kind)).toEqual(["Early fraud warning"]);
		expect((await f.storage.entitlements.get(purchase.id))?.status).toBe("active");
		await Promise.all([alert("charge.dispute.created", "evt_open"), alert("charge.dispute.created", "evt_open")]);
		expect((await f.storage.entitlements.get(purchase.id))?.status).toBe("revoked");
		expect((await f.storage.entitlements.get(grant.id))?.status).toBe("active");
		await alert("charge.dispute.closed", "evt_won", "won", 20);
		await alert("charge.dispute.created", "evt_open");
		expect((await f.storage.entitlements.get(purchase.id))?.status).toBe("active");
		expect((await history(f, payer)).paymentAlerts).toHaveLength(3);
		await expect(f.call("member-operations", { action: "history", email: payer }, { role: 30 })).rejects.toThrow(/administrator/i);
		// After a gift is redeemed, the recipient owns its access. Only the purchaser owns its payment history.
		await f.storage.entitlements.put(purchase.id, { ...purchase, giftKind: "gift", subjectId: "member:" + recipient,
			gift: { ...purchase.gift!, kind: "gift", recipient } });
		expect((await history(f, recipient)).paymentAlerts).toEqual([]);
		expect((await history(f, payer)).paymentAlerts).toHaveLength(3);
	});

	it("links a recurring warning through the exact invoice payment and customer, and keeps billing active", async () => {
		const f = fixture();
		const sub: SubscriptionRecord = { id: "sub_owned", stripeCustomerId: "cus_paid", email: payer,
			status: "active", ruleId: rule.id, ruleScopeType: "site", ruleScopeKey: "default", interval: "month", currency: "gbp",
			priceUsd: 9, currentPeriodEnd: null, paidThrough: null, endedAt: null, cancelAtPeriodEnd: false, createdAt: rule.createdAt, updatedAt: rule.createdAt };
		await f.storage.subscriptions.put(sub.id, sub);
		const other = { ...sub, id: "sub_other", email: recipient, stripeCustomerId: "cus_other" };
		await f.storage.subscriptions.put(other.id, other);
		sdk.charges.retrieve.mockResolvedValue({ id: signal.charge, payment_intent: intent, customer: sub.stripeCustomerId, livemode: false });
		const invoicePayment = (subId: string, customer: string, paymentIntent: string) => ({
			status: "paid", livemode: false, payment: { type: "payment_intent", payment_intent: paymentIntent },
			invoice: { customer, livemode: false, parent: { subscription_details: { subscription: subId } } },
		});
		sdk.invoicePayments.list.mockReturnValue([invoicePayment(sub.id, "cus_paid", intent),
			invoicePayment(other.id, "cus_other", intent), invoicePayment(other.id, "cus_paid", "pi_unrelated")]);
		await f.deliver("radar.early_fraud_warning.created", { ...signal, id: "issfr_recurring", payment_intent: undefined });
		expect(sdk.invoicePayments.list.mock.calls[0][0].payment.payment_intent).toBe(intent);
		expect((await history(f, payer)).paymentAlerts[0].caseId).toBe("issfr_recurring");
		expect((await history(f, recipient)).paymentAlerts).toEqual([]);
		expect((await f.storage.subscriptions.get(sub.id))?.status).toBe("active");
	});

	it("leaves history and access untouched for the wrong mode, account or payment, and retries an unavailable charge", async () => {
		const f = fixture();
		await f.storage.entitlements.put(purchase.id, purchase);
		expect((await f.deliver("charge.dispute.created", signal, signingSecret, { livemode: true })).status).toBe(202);
		expect((await f.deliver("charge.dispute.created", signal, signingSecret, { account: "acct_foreign" })).status).toBe(202);
		expect(sdk.charges.retrieve).not.toHaveBeenCalled();
		expect((await f.deliver("charge.dispute.created", { ...signal, payment_intent: "pi_foreign" })).status).toBe(202);
		sdk.charges.retrieve.mockRejectedValueOnce({ statusCode: 404 }).mockRejectedValueOnce({ statusCode: 503 });
		expect((await f.deliver("charge.dispute.created", signal)).status).toBe(202);
		expect((await f.deliver("charge.dispute.created", signal)).status).toBe(503);
		expect((await history(f, payer)).paymentAlerts).toEqual([]);
		expect((await f.storage.entitlements.get(purchase.id))?.status).toBe("active");
	});
});
