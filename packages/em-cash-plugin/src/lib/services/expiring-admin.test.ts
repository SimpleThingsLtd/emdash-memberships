import { describe, expect, it } from "vitest";

import { createCountedTestRepositories, createTestConfig, createTestRepositories, InMemoryKv } from "../test-utils.js";
import type { SubscriptionRecord } from "../types.js";
import { expiringAdminPage } from "./expiring-admin.js";
import { MCP_AUDIT_FAILURE_KV_KEY } from "./membership-mcp.js";

const DAY = 24 * 60 * 60 * 1000;

function subscription(overrides: Partial<SubscriptionRecord>): SubscriptionRecord {
	return {
		id: "sub_panel",
		stripeCustomerId: "cus_panel",
		email: "panel@example.com",
		ruleId: "rule-1",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 5,
		status: "active",
		currentPeriodEnd: new Date(Date.now() + 5 * DAY).toISOString(),
		paidThrough: new Date(Date.now() + 5 * DAY).toISOString(),
		cancelAtPeriodEnd: true,
		endedAt: null,
		createdAt: new Date(Date.now() - 30 * DAY).toISOString(),
		updatedAt: new Date().toISOString(),
		...overrides,
	};
}

function table(response: Awaited<ReturnType<typeof expiringAdminPage>>, blockId: string) {
	const block = response.blocks.find((b) => b.type === "table" && b.block_id === blockId);
	if (block?.type !== "table") throw new Error(`No ${blockId} table`);
	return block;
}

describe("expiringAdminPage", () => {
	it("lists a membership ending soon, by member and reason, and shows no MCP calls yet", async () => {
		const repositories = createTestRepositories();
		await repositories.subscriptions.saveIfUnchanged(subscription({}), null);
		const response = await expiringAdminPage(
			{ repositories, config: createTestConfig(), kv: new InMemoryKv() },
			{ type: "page_load" },
		);
		const expiringRows = table(response, "expiring-table").rows;
		expect(expiringRows).toEqual([
			expect.objectContaining({ email: "panel@example.com", reason: "Cancels soon" }),
		]);
		expect(table(response, "mcp-audit-table").rows).toEqual([]);
		expect(response.blocks.some((b) => b.type === "banner")).toBe(false);
	});

	it("widens the window when the filter form asks for more days", async () => {
		const repositories = createTestRepositories();
		await repositories.subscriptions.saveIfUnchanged(
			subscription({ id: "sub_far", cancelAtPeriodEnd: true, currentPeriodEnd: new Date(Date.now() + 25 * DAY).toISOString(), paidThrough: new Date(Date.now() + 25 * DAY).toISOString() }),
			null,
		);
		const defaultWindow = await expiringAdminPage(
			{ repositories, config: createTestConfig(), kv: new InMemoryKv() },
			{ type: "page_load" },
		);
		expect(table(defaultWindow, "expiring-table").rows).toEqual([]);
		const widened = await expiringAdminPage(
			{ repositories, config: createTestConfig(), kv: new InMemoryKv() },
			{ type: "form_submit", action_id: "expiring_filters", values: { days: "30" } },
		);
		expect(table(widened, "expiring-table").rows).toEqual([
			expect.objectContaining({ email: "panel@example.com" }),
		]);
	});

	it("still reaches grants, gifts and the past-due stage when subscriptions_active alone needs several pages", async () => {
		// Regression for the blocker where one shared pass budget let a large,
		// unindexed stage (subscriptions_active has no "ending soon" field, so
		// it is paged by status and filtered to the window in memory) consume
		// every pass, starving subscriptions_past_due, grants and gifts, which
		// were then never queried at all. 450 ordinary, non-cancelling
		// subscriptions take 5 pages of 100 to page through; the fix gives
		// subscriptions_active its own budget instead of sharing one with the
		// other three stages.
		const repositories = createTestRepositories();
		for (let i = 0; i < 450; i += 1) {
			await repositories.subscriptions.saveIfUnchanged(subscription({ id: `sub_noise_${i}`, cancelAtPeriodEnd: false }), null);
		}
		await repositories.entitlements.put({
			id: "grant-ending",
			subjectType: "member",
			subjectId: "member:reader@example.com",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleId: "rule-1",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: "grant:grant-ending",
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 5 * DAY).toISOString(),
			grantedBy: "owner-1",
		});
		const response = await expiringAdminPage(
			{ repositories, config: createTestConfig(), kv: new InMemoryKv() },
			{ type: "page_load" },
		);
		expect(table(response, "expiring-table").rows).toEqual([
			expect.objectContaining({ email: "reader@example.com", reason: "Granted access ending" }),
		]);
		// Nothing was left half-checked: 450 rows fit inside the per-stage budget.
		expect(response.blocks.some((b) => b.type === "banner" && JSON.stringify(b).includes("incomplete"))).toBe(false);
	});

	it("flags the page as incomplete, rather than silently empty, when a stage has more than its budget can read", async () => {
		// With more rows in subscriptions_active than MAX_PASSES_PER_STAGE *
		// 100 can page through, the stage itself is left unfinished. The page
		// must say so plainly instead of implying the list is complete (the
		// bug: `truncated` only reacts to too many *matching* rows, not to a
		// stage that was never fully read).
		const repositories = createTestRepositories();
		for (let i = 0; i < 600; i += 1) {
			await repositories.subscriptions.saveIfUnchanged(subscription({ id: `sub_noise_${i}`, cancelAtPeriodEnd: false }), null);
		}
		await repositories.entitlements.put({
			id: "grant-ending",
			subjectType: "member",
			subjectId: "member:reader@example.com",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleId: "rule-1",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: "grant:grant-ending",
			createdAt: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 5 * DAY).toISOString(),
			grantedBy: "owner-1",
		});
		const response = await expiringAdminPage(
			{ repositories, config: createTestConfig(), kv: new InMemoryKv() },
			{ type: "page_load" },
		);
		const banner = response.blocks.find((b) => b.type === "banner" && JSON.stringify(b).includes("incomplete"));
		expect(banner).toBeTruthy();
		// Even so, grants is its own stage with its own budget, so the grant
		// still shows: only subscriptions_active was left unfinished.
		expect(table(response, "expiring-table").rows).toEqual([
			expect.objectContaining({ reason: "Granted access ending" }),
		]);
	});

	it("stays inside Cloudflare D1's Workers Free per-request query budget even at every stage's worst case", async () => {
		// Giving each stage its own pass budget raises the page's worst case
		// from 4 total storage reads to up to 4 * MAX_PASSES_PER_STAGE. This
		// pins that it still stays well inside D1's 50-query Free-plan limit
		// per request (decision 25's budget), with every stage pegged at its
		// own budget at once (the most any one page load can cost).
		const { repositories, kv, counter } = createCountedTestRepositories();
		for (let i = 0; i < 600; i += 1) {
			await repositories.subscriptions.saveIfUnchanged(subscription({ id: `sub_active_${i}`, status: "active", cancelAtPeriodEnd: false }), null);
			await repositories.subscriptions.saveIfUnchanged(subscription({ id: `sub_past_due_${i}`, status: "past_due", cancelAtPeriodEnd: false }), null);
			await repositories.entitlements.put({
				id: `grant_${i}`, subjectType: "member", subjectId: `member:grant${i}@example.com`, contentId: "*",
				ruleScopeType: "site", ruleScopeKey: "default", ruleId: "rule-1", accessType: "subscription",
				source: "grant", status: "active", amountUsd: 0, paymentRef: `grant:grant_${i}`,
				createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + 5 * DAY).toISOString(),
			});
		}
		counter.reset();
		await expiringAdminPage({ repositories, config: createTestConfig(), kv }, { type: "page_load" });
		expect(counter.queries).toBeLessThanOrEqual(50);
	});

	it("shows recent MCP calls and a banner when the last audit write failed", async () => {
		const repositories = createTestRepositories();
		const kv = new InMemoryKv();
		await repositories.mcpAudit.record({
			tool: "members_find", actorId: "owner-1", outcome: "ok",
			inputDigest: "a".repeat(64), at: new Date().toISOString(),
			expiresAt: new Date(Date.now() + 30 * DAY).toISOString(),
		});
		await kv.set(MCP_AUDIT_FAILURE_KV_KEY, { tool: "members_grant_pro", at: "2026-12-01T10:00:00.000Z" });
		const response = await expiringAdminPage({ repositories, config: createTestConfig(), kv }, { type: "page_load" });
		expect(table(response, "mcp-audit-table").rows).toEqual([
			expect.objectContaining({ tool: "members_find", actor: "owner-1", outcome: "OK" }),
		]);
		const banner = response.blocks.find((b) => b.type === "banner");
		expect(banner).toBeTruthy();
		expect(JSON.stringify(banner)).toContain("members_grant_pro");
	});
});
