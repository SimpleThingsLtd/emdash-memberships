import Stripe from "stripe";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildConnectionsPage, recordRejectedSignature, recordSchedulerCheck, recordSignedDelivery } from "./connections.js";
import { createMembershipEmailRepository } from "../repositories/membership-emails.js";
import { createTestConfig, InMemoryKv } from "../test-utils.js";

const stripeReads = vi.hoisted(() => ({
	prices: { list: vi.fn() },
	events: { retrieve: vi.fn() },
}));

vi.mock("../payments/stripe.js", async (importOriginal) => {
	const original = await importOriginal<typeof import("../payments/stripe.js")>();
	return {
		...original,
		getStripeClient: (config: Parameters<typeof original.getStripeClient>[0]) =>
			original.getStripeSecretKeyConfigurationError(config.stripeSecretKey) ? null : stripeReads,
	};
});

const siteUrl = "https://publisher.example";
const config = createTestConfig({
	publicSiteUrl: siteUrl,
	stripeSecretKey: "rk_test_setupFixture",
	stripeWebhookSecret: "whsec_setupFixture",
});
const event = {
	id: "evt_ConnectionsFixture",
	object: "event",
	type: "product.updated",
	created: 1_787_000_000,
	livemode: false,
	data: { object: { id: "prod_connectionsFixture" } },
} as Stripe.Event;
const adminUrl = `${siteUrl}/_emdash/api/plugins/em-cash/admin`;
const webhookPath = "/_emdash/api/plugins/em-cash/stripe-webhook";

function fixture() {
	const kv = new InMemoryKv();
	const site = { name: "Fixture", url: siteUrl, locale: "en" };
	const cron = { schedule: vi.fn(), list: vi.fn().mockResolvedValue([]), cancel: vi.fn() };
	const email = { send: vi.fn() };
	return {
		kv, site, cron, email,
		input: { type: "page_load" as const, page: "/connections" },
		request: new Request(adminUrl, { method: "POST" }),
	};
}

async function statuses(ctx = fixture(), settings = config) {
	const page = await buildConnectionsPage(ctx, settings);
	const fields = page.blocks.find((block) => block.type === "fields")?.fields ?? [];
	return Object.fromEntries(fields.map(({ label, value }) => [label, value]));
}

beforeEach(() => {
	vi.resetAllMocks();
	stripeReads.prices.list.mockResolvedValue({ object: "list", data: [] });
});

afterEach(() => {
	vi.useRealTimers();
	vi.unstubAllGlobals();
});

describe("Connections evidence", () => {
	it("shows setup steps without calling Stripe when credentials are missing", async () => {
		const fresh = await statuses(fixture(), { ...config, stripeSecretKey: null, stripeWebhookSecret: null });
		expect(fresh["Stripe key mode"]).toBe("No key configured");
		expect(fresh["Stripe Prices API"]).toContain("Set STRIPE_SECRET_KEY");
		expect(fresh["Webhook signing secret"]).toContain("Set STRIPE_WEBHOOK_SECRET");
		expect(fresh["Stripe webhook delivery"]).toMatch(/^Unverified/);
		expect(stripeReads.prices.list).not.toHaveBeenCalled();
		expect(stripeReads.events.retrieve).not.toHaveBeenCalled();
	});

	it("reports the key prefix, a successful empty Prices list, and sender availability", async () => {
		const ctx = fixture();
		const fresh = await statuses(ctx);
		expect(fresh["Stripe key mode"]).toMatch(/^Test/);
		expect(fresh["Stripe Prices API"]).toMatch(/^Prices API read succeeded/);
		expect(stripeReads.prices.list).toHaveBeenCalledWith({ limit: 1 }, expect.anything());
		expect(fresh["Webhook signing secret"]).toMatch(/^Configured/);
		expect(fresh["Stripe webhook delivery"]).toMatch(/^No signed delivery/);
		expect(stripeReads.events.retrieve).not.toHaveBeenCalled();
		expect(fresh["EmDash email sender"]).toContain("Sending and inbox delivery are untested");
		expect(ctx.email.send).not.toHaveBeenCalled();
		expect(ctx.cron.schedule).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/-heartbeat$/), { schedule: "*/15 * * * *" });
	});

	it("gives a key-permission next step without returning Stripe error details", async () => {
		stripeReads.prices.list.mockRejectedValue({ statusCode: 403, message: config.stripeSecretKey });
		const result = await statuses();
		expect(result["Stripe Prices API"]).toContain("Grant Prices read access");
		expect(JSON.stringify(result)).not.toContain(config.stripeSecretKey);
	});

	it("requires Stripe to corroborate the signed event and scopes the receipt to key, secret, mode, and URL", async () => {
		const ctx = fixture();
		const webhook = { ...ctx, request: new Request(`${siteUrl}${webhookPath}`) };
		await recordSignedDelivery(webhook, config, { ...event, livemode: true });
		await recordSignedDelivery({ ...webhook, request: new Request(`https://alias.example${webhookPath}`) }, config, event);
		expect((await statuses(ctx))["Stripe webhook delivery"]).toMatch(/^No signed delivery/);
		// This payload stands in for a locally signed fixture. A matching response
		// must come back from Stripe before the read can corroborate the receipt.
		await recordSignedDelivery(webhook, config, event);
		stripeReads.events.retrieve.mockRejectedValueOnce({ statusCode: 404 });
		expect((await statuses(ctx))["Stripe webhook delivery"]).toContain("Stripe could not find the event");
		stripeReads.events.retrieve.mockResolvedValueOnce({ ...event, created: event.created + 1 });
		expect((await statuses(ctx))["Stripe webhook delivery"]).toContain("did not match Stripe’s record");
		stripeReads.events.retrieve.mockResolvedValue(event);
		expect((await statuses(ctx))["Stripe webhook delivery"]).toContain("The Stripe Events API confirmed the event");
		for (const change of [
			{ stripeSecretKey: "rk_test_rotatedFixture" },
			{ stripeWebhookSecret: "whsec_rotatedFixture" },
			{ stripeSecretKey: "rk_live_setupFixture" },
			{ publicSiteUrl: "https://new-publisher.example" },
		]) {
			expect((await statuses(ctx, { ...config, ...change }))["Stripe webhook delivery"]).toMatch(/^No signed delivery/);
		}
	});

	it("keeps a queued scheduler check pending until its cron hook actually runs", async () => {
		const ctx = fixture();
		const action = {
			...ctx,
			input: { type: "block_action", page: "/connections", action_id: "queue_scheduler_check" },
		} as const;
		const queue = await buildConnectionsPage(action, config);
		expect(JSON.stringify(queue)).toContain("A check is queued");
		expect(JSON.stringify(queue)).not.toContain("Last check executed");
		const [, [name]] = ctx.cron.schedule.mock.calls;
		await recordSchedulerCheck({ name }, ctx);
		expect((await statuses(ctx))["EmDash scheduler"]).toMatch(/^Last check executed at /);
	});

	it("expires previous webhook evidence after 72 hours even if Stripe still retains the event", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-01T00:00:00Z"));
		const ctx = fixture();
		await recordSignedDelivery({ ...ctx, request: new Request(siteUrl + webhookPath) }, config, event);
		stripeReads.events.retrieve.mockResolvedValue(event);
		vi.setSystemTime(new Date("2026-08-03T23:59:59Z"));
		expect((await statuses(ctx))["Stripe webhook delivery"]).toContain("confirmed the event");
		vi.setSystemTime(new Date("2026-08-04T00:00:00Z"));
		const stale = (await statuses(ctx))["Stripe webhook delivery"];
		expect(stale).toMatch(/stale.*3 days ago.*resend/);
		expect(stripeReads.events.retrieve).toHaveBeenCalledTimes(1);
	});

	it("reports newer rejected signatures separately from signed receipts and recovers on the next receipt", async () => {
		vi.useFakeTimers();
		const ctx = fixture();
		const webhook = { ...ctx, request: new Request(siteUrl + webhookPath) };
		stripeReads.events.retrieve.mockResolvedValue(event);
		await recordSignedDelivery(webhook, config, event);
		vi.advanceTimersByTime(1000);
		await recordRejectedSignature(webhook, config);
		const result = (await statuses(ctx))["Stripe webhook delivery"];
		expect(result).toContain("confirmed the event");
		expect(result).toContain("An unauthenticated request failed");
		expect(await ctx.kv.list("state:connections:webhook:")).toHaveLength(2);
		expect((await statuses(ctx, { ...config, stripeWebhookSecret: "whsec_rotated" }))["Stripe webhook delivery"]).not.toContain("unauthenticated");
		vi.advanceTimersByTime(1000);
		await recordSignedDelivery(webhook, config, event);
		expect((await statuses(ctx))["Stripe webhook delivery"]).not.toContain("unauthenticated");
		vi.advanceTimersByTime(1000);
		await recordRejectedSignature(webhook, config);
		expect((await statuses(ctx))["Stripe webhook delivery"]).toContain("unauthenticated");
	});

	it.each(["node", "worker"])("records completed recurring runs and detects a stopped %s scheduler", async (platform) => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-08-01T00:00:00Z"));
		if (platform === "worker") vi.stubGlobal("navigator", { userAgent: "Cloudflare-Workers" });
		const ctx = fixture();
		expect((await statuses(ctx))["EmDash scheduler"]).toMatch(/^No scheduler execution/);
		const [[name]] = ctx.cron.schedule.mock.calls;
		expect(name).toContain(`connections-check-${platform}-`);
		ctx.cron.list.mockResolvedValue([{ name, nextRunAt: "2026-08-01T00:15:00Z", lastRunAt: "2026-08-01T00:00:00Z" }]);
		expect((await statuses(ctx))["EmDash scheduler"]).toMatch(/^No scheduler execution/);
		expect(ctx.cron.schedule).toHaveBeenCalledTimes(1);
		await recordSchedulerCheck({ name }, ctx);
		expect((await statuses(ctx))["EmDash scheduler"]).toMatch(/^Last check executed/);
		vi.advanceTimersByTime(30 * 60_000);
		expect((await statuses(ctx))["EmDash scheduler"]).toMatch(/stale.*30 minutes ago.*overdue/);
		await recordSchedulerCheck({ name }, ctx);
		ctx.cron.list.mockResolvedValue([{ name, nextRunAt: "2026-08-01T00:45:00Z" }]);
		expect((await statuses(ctx))["EmDash scheduler"]).toMatch(/^Last check executed/);
	});

	it("shows mail attempts and recent membership email problems without sending a message", async () => {
		const ctx = fixture();
		const mail = createMembershipEmailRepository(ctx.kv);
		const at = "2026-08-01T00:00:00.000Z";
		await mail.recordSignInAttempt({ at, errorName: "TypeError" });
		await mail.recordProblem({ at, kind: "member.joined", reason: "site_url_invalid" });
		expect((await statuses(ctx))["EmDash email sender"]).toMatch(/last sign-in email failed.*TypeError.*member.joined, site_url_invalid/);
		await mail.recordSignInAttempt({ at: "2026-08-01T01:00:00.000Z", errorName: null });
		expect((await statuses(ctx))["EmDash email sender"]).toContain("EmDash accepted the last sign-in email");
		expect(ctx.email.send).not.toHaveBeenCalled();
	});

	it("records a signed receipt on standalone Node when Astro reconstructs the URL with localhost", async () => {
		const ctx = fixture();
		const request = new Request(`http://localhost:4321${webhookPath}`, {
			headers: { host: "publisher.example" },
		});
		await recordSignedDelivery({ ...ctx, request }, config, event);
		stripeReads.events.retrieve.mockResolvedValue(event);
		expect((await statuses(ctx))["Stripe webhook delivery"]).toContain("The Stripe Events API confirmed the event");
	});
});
