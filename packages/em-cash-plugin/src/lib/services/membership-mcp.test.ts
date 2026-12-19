import { describe, expect, it, vi } from "vitest";
import { PluginRouteError } from "emdash";
import {
	createTestConfig,
	createTestContent,
	createTestStorage,
	InMemoryKv,
} from "../test-utils.js";
import { createRepositories } from "../repositories/index.js";
import { registerPage } from "../member-tools/register.js";
import { sha256Hex } from "../rate-limit.js";
import type { RuleRecord } from "../types.js";
import { membershipMcpRoutes, membershipMcpTools, type MembershipMcpLookup } from "./membership-mcp.js";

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
	const ctx = {
		kv,
		request: new Request("https://example.com/_emdash/api/mcp"),
		user: { id: "owner-fixture", role: 50 },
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
	return { repositories, ctx, call, lookup, history, routes, deps };
}

describe("membership MCP tools", () => {
	it("declares every tool on a private bounded JSON POST route with a matching schema", async () => {
		const { routes } = await fixture();
		expect(Object.keys(membershipMcpTools)).toHaveLength(8);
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
});
