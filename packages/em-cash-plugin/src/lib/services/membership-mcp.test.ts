import { describe, expect, it, vi } from "vitest";
import { PluginRouteError } from "emdash";
import {
	createCountedTestRepositories,
	createTestConfig,
	createTestContent,
	createTestStorage,
	InMemoryKv,
} from "../test-utils.js";
import { createRepositories } from "../repositories/index.js";
import { registerPage } from "../member-tools/register.js";
import { sha256Hex } from "../rate-limit.js";
import type { SubscriptionRecord, RuleRecord } from "../types.js";
import {
	MCP_AUDIT_FAILURE_KV_KEY,
	membershipMcpRoutes,
	membershipMcpTools,
	type MembershipMcpLookup,
} from "./membership-mcp.js";

const content = createTestContent();
const rule: RuleRecord = {
	id: "fixture-plan",
	scopeType: "site",
	scopeKey: "default",
	model: "subscription",
	interval: "month",
	priceUsd: 5,
	name: "Fixture membership",
	namedCapabilities: ["archive"],
	previewMode: "truncate",
	previewWords: 2,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};
const email = "reader@example.com";
async function fixture() {
	const kv = new InMemoryKv();
	const storage = createTestStorage();
	const repositories = createRepositories({ storage, kv });
	await repositories.rules.create(rule);
	const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
	const ctx = {
		kv,
		request: new Request("https://example.com/_emdash/api/mcp"),
		user: { id: "owner-fixture", role: 50 },
		log,
	};
	const lookup = vi.fn(async (_ctx: typeof ctx, input: MembershipMcpLookup) => {
		if (input.resource !== "members") return { rows: [{ id: "fixture" }], cursor: "sealed-cursor" };
		return registerPage({ storage, kv }, { ...input, register: input.register!, cursor: undefined });
	});
	const history = vi.fn(async () => ({
		found: true,
		email,
		notes: [{ body: "Fixture", actor: ctx.user.id }],
	}));
	const deps = {
		repositories: () => repositories,
		config: () => createTestConfig({ currency: "gbp", demoProtectedContentIds: [] }),
		authorize: (context: typeof ctx) => {
			if (context.user?.role !== 50 || !context.user.id)
				throw new PluginRouteError("FORBIDDEN", "An EmDash administrator is required.", 403);
			return context.user.id;
		},
		lookup,
		history,
		resolveContent: vi.fn(async (_ctx: typeof ctx, _locator: unknown) => content),
	};
	const routes = membershipMcpRoutes(deps);
	const call = (name: keyof typeof routes, input: unknown, user?: typeof ctx.user) =>
		routes[name].handler({ ...ctx, input, user: user ?? ctx.user } as never);
	return { repositories, ctx, call, lookup, history, routes, deps, log };
}

function subscriptionFixture(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
	const DAY = 24 * 60 * 60 * 1000;
	return {
		id: "sub_fixture",
		stripeCustomerId: "cus_fixture",
		email: "member@example.com",
		ruleId: rule.id,
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 5,
		currency: "usd",
		status: "active",
		currentPeriodEnd: new Date(Date.now() + 10 * DAY).toISOString(),
		paidThrough: new Date(Date.now() + 10 * DAY).toISOString(),
		cancelAtPeriodEnd: false,
		endedAt: null,
		createdAt: new Date(Date.now() - 30 * DAY).toISOString(),
		updatedAt: new Date().toISOString(),
		...overrides,
	};
}

/** Follows the cursor like `members_find` documents: keep going, even through an empty page. */
async function collectAllPages(
	call: (name: "mcp/expiring", input: unknown) => Promise<unknown>,
	input: Record<string, unknown> = {},
) {
	const items: unknown[] = [];
	let cursor: string | null | undefined;
	let guard = 0;
	do {
		const page = (await call("mcp/expiring", { ...input, ...(cursor ? { cursor } : {}) })) as {
			items: unknown[];
			cursor: string | null;
		};
		items.push(...page.items);
		cursor = page.cursor;
		guard += 1;
	} while (cursor && guard < 20);
	return items;
}

describe("membership MCP tools", () => {
	it("declares every tool on a private bounded JSON POST route with a matching schema", async () => {
		const { routes } = await fixture();
		expect(Object.keys(membershipMcpTools)).toHaveLength(10);
		for (const [name, definition] of Object.entries(membershipMcpTools)) {
			const route = routes[definition.route as keyof typeof routes];
			expect(route).toMatchObject({
				methods: ["POST"],
				permission: "plugins:manage",
				request: { body: "json", maxBytes: 16_384 },
			});
			expect(route.public).not.toBe(true);
			expect(route.input).toBe(definition.input);
			if (name === "members_grant_pro") expect(definition).toHaveProperty("destructive", true);
			else expect(definition).not.toHaveProperty("destructive", true);
		}
	});

	it("rejects anonymous and lower-role actors before invoking the operator APIs", async () => {
		const { routes, ctx, lookup, repositories } = await fixture();
		const payload = {
			email,
			planId: rule.id,
			days: 10,
			key: "fixture-unauthorized",
			reason: "Referral",
		};
		for (const user of [undefined, { id: "editor", role: 40 }, { id: "", role: 50 }]) {
			await expect(
				routes["mcp/find"].handler({ ...ctx, user, input: {} } as never),
			).rejects.toThrow(/administrator/);
			await expect(
				routes["mcp/grant"].handler({ ...ctx, user, input: payload } as never),
			).rejects.toThrow(/administrator/);
		}
		expect(lookup).not.toHaveBeenCalled();
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("uses the operator directory, sealed cursor and canonical member history; lists plan prices", async () => {
		const { call, lookup, history, repositories, ctx } = await fixture();
		await call("mcp/grant", {
			email,
			planId: rule.id,
			days: 10,
			key: "find-fixture",
			reason: "Fixture",
		});
		const found = await call("mcp/find", {
			query: "reader",
			cursor: "incoming-cursor",
			plan: "pro",
		});
		expect(lookup).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({ resource: "members", q: "reader", cursor: "incoming-cursor" }),
		);
		expect(found).toEqual({
			items: [{ id: await sha256Hex(email), email, paid: true, earlyMember: false, status: "complimentary",
				joined: (await repositories.entitlements.listAll())[0]!.createdAt, plan: rule.id }],
			cursor: null,
		});
		expect(await call("mcp/member", { email })).toMatchObject({
			history: { found: true, email },
			foundingBadges: [],
		});
		expect(history).toHaveBeenCalledWith(expect.anything(), expect.anything(), email);
		await repositories.rules.create({
			...rule,
			id: "content-plan",
			scopeType: "content",
			scopeKey: content.contentId,
		});
		await ctx.kv.set("membership:free-capabilities", ["free-access"]);
		expect(await call("mcp/plans", {})).toMatchObject({
			plans: expect.arrayContaining([
				{
					ruleId: rule.id,
					names: ["archive"],
					offers: [{ interval: "month", price: 5 }],
					scopeType: "site",
					scopeKey: "default",
					name: "Fixture membership",
					description: null,
					trialDays: null,
					currency: "gbp",
					oneTimeOffers: [],
					kind: "paid",
					requiresApproval: false,
				},
			]),
			free: { names: ["free-access"] },
			currency: "gbp",
		});
		const catalog = (await call("mcp/plans", {})) as { plans: { ruleId: string }[] };
		expect(catalog.plans.some((plan) => plan.ruleId === "content-plan")).toBe(true);
		const record = (await repositories.entitlements.listAll())[0]!;
		await repositories.entitlements.put({ ...record, expiresAt: "2020-01-01T00:00:00Z" });
		expect(await call("mcp/find", { plan: "pro" })).toMatchObject({ items: [] });
		expect(await call("mcp/find", { plan: "free" })).toMatchObject({
			items: [expect.objectContaining({ email, paid: false })],
		});
		await call("mcp/rules", {});
		await call("mcp/events", { type: "member.signed_out" });
		expect(lookup.mock.calls.map((call) => call[1].resource)).toEqual([
			"members",
			"members",
			"members",
			"plans",
			"events",
		]);
	});

	it("evaluates the canonical access rule without sessions or Stripe and grants keyed comp time once with staff actor", async () => {
		const { call, repositories, ctx } = await fixture();
		const locator = {
			collection: content.collection,
			entryId: content.entryId,
			slug: content.slug,
		};
		expect(await call("mcp/check-access", locator)).toMatchObject({ allowed: false });
		const payload = { email, planId: rule.id, days: 10, key: "fixture-grant", reason: "Referral" };
		const grant = await call("mcp/grant", payload);
		expect(await call("mcp/grant", payload)).toEqual(grant);
		await expect(call("mcp/grant", { ...payload, days: 20 })).rejects.toThrow(/operation key/);
		const records = await repositories.entitlements.listAll();
		expect(records).toHaveLength(1);
		expect(records[0]).toMatchObject({ grantedBy: ctx.user.id, compTime: true });
		expect(await call("mcp/check-access", { ...locator, email })).toMatchObject({
			allowed: true,
			reason: "entitlement_subscription",
		});
		expect(await call("mcp/check-access", locator)).toMatchObject({ allowed: false });
		await repositories.readers.recordVerifiedFree("free@example.com", new Date());
		expect(await call("mcp/stats", {})).toMatchObject({
			accounts: 2,
			membersWithAccess: 1,
			freeOnlyAccounts: 1,
			paidAccessAccounts: 0,
			complimentaryMembers: 1,
			foundingMembers: 0,
		});
	});

	it("members_requests lists pending plan applications, oldest first, and never a decided one", async () => {
		const { repositories, call } = await fixture();
		await repositories.rules.create({ ...rule, id: "needs-approval", requiresApproval: true });
		await repositories.membershipRequests.apply({
			rule: { id: "needs-approval", scopeType: "site", scopeKey: "default" },
			emailKey: "applicant@example.com",
			answers: { reason: "Referred by a friend" },
			now: "2026-12-01T00:00:00.000Z",
		});
		const second = await repositories.membershipRequests.apply({
			rule: { id: "needs-approval", scopeType: "site", scopeKey: "default" },
			emailKey: "second@example.com",
			answers: {},
			now: "2026-12-02T00:00:00.000Z",
		});
		const stored = await repositories.membershipRequests.getVersioned(second.record.id);
		await repositories.membershipRequests.saveIfUnchanged(
			{ ...stored!.record, status: "approved", decidedAt: "2026-12-03T00:00:00.000Z", decidedBy: "owner-fixture" },
			stored!.revision,
		);

		const result = (await call("mcp/requests", { limit: 10 })) as {
			items: Array<{ ruleId: string; email: string; answers: unknown }>;
			cursor: string | null;
		};
		expect(result.items).toEqual([
			{
				id: expect.any(String),
				ruleId: "needs-approval",
				scopeType: "site",
				scopeKey: "default",
				email: "applicant@example.com",
				answers: { reason: "Referred by a friend" },
				createdAt: "2026-12-01T00:00:00.000Z",
			},
		]);
	});

	it("declares members_requests read-only, without a matching write tool", () => {
		expect(membershipMcpTools.members_requests).toMatchObject({ route: "mcp/requests" });
		expect(membershipMcpTools.members_requests).not.toHaveProperty("destructive", true);
		expect(Object.values(membershipMcpTools).some((tool) => tool.route === "mcp/approve-request")).toBe(false);
	});
});

describe("members_expiring", () => {
	const DAY = 24 * 60 * 60 * 1000;

	it("lists a subscription scheduled to cancel at period end, inside the default 14-day window", async () => {
		const { call, repositories } = await fixture();
		await repositories.subscriptions.saveIfUnchanged(
			subscriptionFixture({ id: "sub_cancel", cancelAtPeriodEnd: true }),
			null,
		);
		const items = await collectAllPages(call as never);
		expect(items).toEqual([
			expect.objectContaining({ reason: "cancellation_scheduled", resource: "sub_cancel", email: "member@example.com" }),
		]);
	});

	it("lists a subscription cancelling by an explicit date before its current period ends", async () => {
		const { call, repositories } = await fixture();
		const cancelAt = new Date(Date.now() + 5 * DAY).toISOString();
		await repositories.subscriptions.saveIfUnchanged(
			subscriptionFixture({ id: "sub_cancel_at", cancelAt, cancelAtPeriodEnd: false }),
			null,
		);
		const items = await collectAllPages(call as never);
		expect(items).toEqual([
			expect.objectContaining({ reason: "cancellation_scheduled", resource: "sub_cancel_at", endsAt: cancelAt }),
		]);
	});

	it("does not list an ordinarily renewing subscription", async () => {
		const { call, repositories } = await fixture();
		await repositories.subscriptions.saveIfUnchanged(subscriptionFixture({ id: "sub_renewing" }), null);
		expect(await collectAllPages(call as never)).toEqual([]);
	});

	it("lists a past-due subscription with the date its configured grace period runs out", async () => {
		const { call, repositories } = await fixture();
		const paidThrough = new Date(Date.now() + 2 * DAY).toISOString();
		await repositories.subscriptions.saveIfUnchanged(
			subscriptionFixture({ id: "sub_past_due", status: "past_due", paidThrough, currentPeriodEnd: paidThrough }),
			null,
		);
		const items = await collectAllPages(call as never);
		// createTestConfig's subscriptionGraceDays defaults to 3.
		expect(items).toEqual([
			expect.objectContaining({
				reason: "payment_past_due",
				resource: "sub_past_due",
				endsAt: new Date(Date.parse(paidThrough) + 3 * DAY).toISOString(),
			}),
		]);
	});

	it("lists a trial ending, using paidThrough as the trial's own end date", async () => {
		const { call, repositories } = await fixture();
		const trialEnd = new Date(Date.now() + 5 * DAY).toISOString();
		await repositories.subscriptions.saveIfUnchanged(
			subscriptionFixture({ id: "sub_trial", status: "trialing", paidThrough: trialEnd, currentPeriodEnd: trialEnd }),
			null,
		);
		const items = await collectAllPages(call as never);
		expect(items).toEqual([
			expect.objectContaining({ reason: "trial_ending", resource: "sub_trial", endsAt: trialEnd }),
		]);
	});

	it("lists an owner grant, a gift and a team seat with an end date, but not one without an end date", async () => {
		const { call, repositories, ctx } = await fixture();
		const endsAt = new Date(Date.now() + 5 * DAY).toISOString();
		await repositories.entitlements.put({
			id: "grant-ending", subjectType: "member", subjectId: "member:reader@example.com", contentId: "*",
			ruleScopeType: "site", ruleScopeKey: "default", ruleId: rule.id, accessType: "subscription",
			source: "grant", status: "active", amountUsd: 0, paymentRef: "grant:grant-ending",
			createdAt: new Date().toISOString(), expiresAt: endsAt, grantedBy: ctx.user.id,
		});
		await repositories.entitlements.put({
			id: "grant-forever", subjectType: "member", subjectId: "member:forever@example.com", contentId: "*",
			ruleScopeType: "site", ruleScopeKey: "default", ruleId: rule.id, accessType: "subscription",
			source: "grant", status: "active", amountUsd: 0, paymentRef: "grant:grant-forever",
			createdAt: new Date().toISOString(), expiresAt: null,
		});
		await repositories.entitlements.put({
			id: "gift-ending", subjectType: "member", subjectId: "member:gifted@example.com", contentId: "*",
			accessType: "subscription", source: "stripe", status: "active", amountUsd: 10,
			paymentRef: "gift:gift-ending", createdAt: new Date().toISOString(), expiresAt: endsAt,
			giftKind: "gift",
			gift: { code: "GIFT1", offerId: "offer-1", kind: "gift", state: "redeemed", name: "Gift",
				buyer: "buyer@example.com", recipient: "gifted@example.com", message: "" },
		});
		// This combination (a stored entitlement with `teamManaged: true` and a
		// non-null `expiresAt`) is written directly here because no current
		// code path produces one: `createComplimentaryTeam` always writes
		// `expiresAt: null`, `findLiveGrant` excludes `complimentaryTeam`
		// entitlements from the update path that could later set an end date,
		// a Stripe-backed team subscription stores `teamManaged` on the
		// subscription record (surfacing as `cancellation_scheduled` or
		// `payment_past_due` instead), and a borrowed team seat is synthesized
		// in memory per session and never stored. `team_seat_ending` is
		// therefore exercised here only for forward compatibility; see
		// docs/MEMBERSHIPS_0_7_MCP.md.
		await repositories.entitlements.put({
			id: "team-seat-ending", subjectType: "member", subjectId: "member:seat@example.com", contentId: "*",
			accessType: "subscription", source: "grant", status: "active", amountUsd: 0,
			paymentRef: "grant:team-seat-ending", createdAt: new Date().toISOString(), expiresAt: endsAt,
			teamManaged: true,
		});
		const items = await collectAllPages(call as never);
		expect(items).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ reason: "grant_ending", resource: "grant-ending", email: "reader@example.com" }),
				expect.objectContaining({ reason: "gift_ending", resource: "gift-ending", email: "gifted@example.com" }),
				expect.objectContaining({ reason: "team_seat_ending", resource: "team-seat-ending", email: "seat@example.com" }),
			]),
		);
		expect(items.some((item) => (item as { resource: string }).resource === "grant-forever")).toBe(false);
	});

	it("does not list a suspended grant as ending soon, even with a future expiresAt and status still \"active\"", async () => {
		const { call, repositories, ctx } = await fixture();
		const endsAt = new Date(Date.now() + 5 * DAY).toISOString();
		await repositories.entitlements.put({
			id: "grant-suspended", subjectType: "member", subjectId: "member:suspended@example.com", contentId: "*",
			ruleScopeType: "site", ruleScopeKey: "default", ruleId: rule.id, accessType: "subscription",
			source: "grant", status: "active", amountUsd: 0, paymentRef: "grant:grant-suspended",
			createdAt: new Date().toISOString(), expiresAt: endsAt, grantedBy: ctx.user.id,
			suspendedAt: new Date().toISOString(), suspendedBy: ctx.user.id,
		});
		expect(await collectAllPages(call as never)).toEqual([]);
	});

	it("keeps the window to 14 days by default and extends it only when `days` asks for more, up to 90", async () => {
		const { call, repositories } = await fixture();
		const in20Days = new Date(Date.now() + 20 * DAY).toISOString();
		await repositories.subscriptions.saveIfUnchanged(
			subscriptionFixture({ id: "sub_in_20", cancelAtPeriodEnd: true, currentPeriodEnd: in20Days, paidThrough: in20Days }),
			null,
		);
		expect(await collectAllPages(call as never)).toEqual([]);
		expect(await collectAllPages(call as never, { days: 30 })).toEqual([
			expect.objectContaining({ resource: "sub_in_20" }),
		]);
		await expect(call("mcp/expiring", { days: 91 })).rejects.toThrow();
	});

	it("rejects anonymous and lower-role actors, the same as the other tools", async () => {
		const { routes, ctx } = await fixture();
		for (const user of [undefined, { id: "editor", role: 40 }]) {
			await expect(routes["mcp/expiring"].handler({ ...ctx, user, input: {} } as never)).rejects.toThrow(/administrator/);
		}
	});

	it("makes one bounded storage query per call, plus the one audit write, with no Stripe or network calls", async () => {
		const { repositories, storage, kv, counter } = createCountedTestRepositories();
		await repositories.rules.create(rule);
		await repositories.subscriptions.saveIfUnchanged(
			subscriptionFixture({ id: "sub_counted", cancelAtPeriodEnd: true }),
			null,
		);
		const ctx = { kv, request: new Request("https://example.com/_emdash/api/mcp"), user: { id: "owner", role: 50 } };
		const routes = membershipMcpRoutes({
			repositories: () => repositories,
			config: () => createTestConfig(),
			authorize: (context: typeof ctx) => {
				if (context.user?.role !== 50 || !context.user.id) throw new PluginRouteError("FORBIDDEN", "", 403);
				return context.user.id;
			},
			lookup: vi.fn(),
			history: vi.fn(),
			resolveContent: vi.fn(),
		});
		counter.reset();
		await routes["mcp/expiring"].handler({ ...ctx, input: {} } as never);
		expect(counter.writes).toBe(1);
		expect(counter.byCall["mcp_audit_log.put"]).toBe(1);
		expect(counter.queries).toBeLessThanOrEqual(2);
		void storage;
	});
});

describe("MCP call auditing", () => {
	it("records who called it, which tool, a digest (never the input) and the outcome, on success and on failure", async () => {
		const { call, repositories } = await fixture();
		await call("mcp/find", { query: "reader" });
		const afterSuccess = await repositories.mcpAudit.listRecent(10);
		expect(afterSuccess).toHaveLength(1);
		expect(afterSuccess[0]).toMatchObject({ tool: "members_find", actorId: "owner-fixture", outcome: "ok" });
		expect(afterSuccess[0]!.inputDigest).toMatch(/^[a-f0-9]{64}$/);
		expect(JSON.stringify(afterSuccess[0])).not.toContain("reader@example.com");

		await expect(call("mcp/member", { email: "ghost@example.com", memberId: "a".repeat(64) })).rejects.toThrow(/does not match/);
		const afterFailure = await repositories.mcpAudit.listRecent(10);
		expect(afterFailure).toHaveLength(2);
		// Calls can share a timestamp, so identify the failed call by tool.
		const failedCall = afterFailure.find(record => record.tool === "members_get");
		expect(failedCall).toMatchObject({ tool: "members_get", actorId: "owner-fixture", outcome: "NOT_FOUND" });
		expect(JSON.stringify(afterFailure)).not.toContain("ghost@example.com");
	});

	// Unit-level only. This calls `routes[name].handler` directly, which skips
	// both front doors EmDash puts in front of it in production: the admin
	// JSON route is gated by `authorizePrivatePluginRouteRequest`, and a real
	// MCP-protocol call is gated by the host's own token-scope and permission
	// check in its MCP server, both of which deny the call, log their own
	// record of the denial, and return before this route's `handler` (and so
	// `recordMcpAudit`'s catch branch) ever runs. So this proves the fallback
	// branch behaves correctly if it is ever reached — a defence in depth
	// worth keeping — not that a denied call in production is recorded here.
	// See "What is recorded" in docs/MEMBERSHIPS_0_7_MCP.md.
	it("falls back to \"unknown\" for an actor with no bound identity, when this route's own handler runs directly", async () => {
		const { routes, ctx, repositories } = await fixture();
		await expect(routes["mcp/find"].handler({ ...ctx, user: undefined, input: {} } as never)).rejects.toThrow(/administrator/);
		const rows = await repositories.mcpAudit.listRecent(10);
		expect(rows).toHaveLength(1);
		expect(rows[0]).toMatchObject({ tool: "members_find", actorId: "unknown", outcome: "FORBIDDEN" });
	});

	it("never fails the tool call when the audit write itself fails, and surfaces the failure instead", async () => {
		const { call, repositories, ctx, log } = await fixture();
		const failure = new Error("storage unavailable");
		const original = repositories.mcpAudit.record;
		repositories.mcpAudit.record = vi.fn().mockRejectedValueOnce(failure);
		const result = await call("mcp/find", { query: "reader" });
		expect(result).toMatchObject({ cursor: null });
		expect(log.error).toHaveBeenCalledWith(expect.stringContaining("audit"), expect.objectContaining({ tool: "members_find" }));
		const flag = await ctx.kv.get<{ tool: string; at: string }>(MCP_AUDIT_FAILURE_KV_KEY);
		expect(flag).toMatchObject({ tool: "members_find" });
		repositories.mcpAudit.record = original;
	});
});
