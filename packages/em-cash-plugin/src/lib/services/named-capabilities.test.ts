import { describe, expect, it } from "vitest";
import { createTestRepositories, createTestConfig, createTestContent, InMemoryKv } from "../test-utils.js";
import type { EntitlementRecord, RuleRecord, SubscriptionRecord } from "../types.js";
import { saveFreeCapabilities, savePlanCapabilities, resolveReaderCapabilities } from "./named-capabilities.js";
import { grantCompTime } from "./comp-time.js";
import { revokeGrant, grantMembership } from "./grants.js";
import { capabilitiesAdminPage, entitlementOperation } from "./capabilities-admin.js";
import { sha256Hex } from "../rate-limit.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { resolveAccess } from "./access.js";

const NOW = new Date("2026-12-08T12:00:00.000Z");
const expiry = "2099-01-01T00:00:00.000Z";
const email = "reader@example.com";
const rule: Omit<RuleRecord, "id"> = {
	scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 10, interval: "month",
	previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
	createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
};
async function fixture() {
	const kv = new InMemoryKv();
	const repositories = createTestRepositories({ kv });
	await repositories.rules.create({ ...rule, id: "archive-plan", name: "Archive" });
	await repositories.rules.create({ ...rule, id: "courses-plan", priceUsd: 25, name: "Courses" });
	await saveFreeCapabilities(kv, ["reader"]);
	await savePlanCapabilities(repositories, "archive-plan", ["archive"]);
	await savePlanCapabilities(repositories, "courses-plan", ["courses"]);
	async function request(address: string | null = email, verified = true) {
		if (!address) return new Request("https://example.com/account");
		const { token } = await repositories.sessions.create({
			subjects: [verified ? { subjectType: "member", subjectId: "member:" + address } : { subjectType: "user", subjectId: "stripe:cus_legacy" }],
			expiresAt: null,
		});
		return new Request("https://example.com/account", { headers: { cookie: "em_cash_session=" + token } });
	}
	const caps = async (address: string | null = email, now = NOW, verified = true) =>
		resolveReaderCapabilities({ repositories, kv, request: await request(address, verified), now });
	const comp = (key: string, days = 10, now = NOW) => grantCompTime({ repositories, kv, key, days, now, actor: "staff-a", reason: "Referral", email, planId: "archive-plan" });
	return { kv, repositories, caps, comp, request };
}

describe("plan-specific named entitlements", () => {
	it("gives free readers defaults and maps upgraded paid accounts by plan identity", async () => {
		const { repositories, caps } = await fixture();
		expect(await caps(null)).toEqual({ verified: false, capabilities: [] });
		expect(await caps()).toEqual({ verified: true, capabilities: ["reader"] });
		expect(await caps(email, NOW, false)).toEqual({ verified: false, capabilities: [] });
		// An existing 0.5.2 subscription has no verifiedCheckoutEmail and no named
		// capabilities field of its own. Its original plan is still canonical.
		const old: SubscriptionRecord = {
			id: "sub_legacy", stripeCustomerId: "cus_legacy", email,
			ruleId: "courses-plan", ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 25,
			status: "active", currentPeriodEnd: expiry, paidThrough: expiry, cancelAtPeriodEnd: false, endedAt: null,
			createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), importSource: "restrict-content-pro",
		};
		await repositories.subscriptions.upsert(old);
		await repositories.readers.recordIdentity({ email, stripeCustomerId: "cus_legacy", now: NOW });
		const entitlement = await repositories.entitlements.createOnceForPayment({
			subjectType: "user", subjectId: "stripe:cus_legacy", contentId: "*", source: "stripe", status: "active",
			ruleScopeType: "site", ruleScopeKey: "default", ruleModel: "subscription", accessType: "subscription",
			amountUsd: 0, paymentRef: "stripe_sub:sub_legacy", createdAt: NOW.toISOString(), expiresAt: expiry,
		});
		expect((await caps()).capabilities).toEqual(["courses", "reader"]);
		const grant = await grantMembership({ repositories, email, ruleId: "archive-plan", grantedBy: "staff-a", now: NOW });
		expect(grant.ok).toBe(true);
		expect((await caps()).capabilities).toEqual(["archive", "courses", "reader"]);
		if (grant.ok) await revokeGrant({ repositories, id: grant.record.id, now: NOW });
		expect((await caps()).capabilities).toEqual(["courses", "reader"]);
		await repositories.entitlements.put({ ...entitlement.record, expiresAt: NOW.toISOString() });
		expect((await caps()).capabilities).toEqual(["reader"]);
	});

	it("includes redeemed gifts and currently assigned team seats only", async () => {
		const { repositories, caps } = await fixture();
		const gift = {
			id: "gift", subjectType: "member", subjectId: "member:" + email, contentId: "*", ruleId: "archive-plan",
			ruleScopeType: "site", ruleScopeKey: "default", ruleModel: "subscription", accessType: "subscription",
			source: "stripe", status: "active", amountUsd: 10, paymentRef: "gift:fixture", createdAt: NOW.toISOString(), expiresAt: expiry,
			gift: { state: "redeemed", kind: "gift" },
		} as EntitlementRecord;
		await repositories.entitlements.put(gift);
		const team: SubscriptionRecord = {
			id: "sub_team_cap", stripeCustomerId: "cus_team_cap", email: "owner@example.com", verifiedCheckoutEmail: "owner@example.com",
			ruleId: "courses-plan", ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 25, currency: "usd",
			status: "active", currentPeriodEnd: expiry, paidThrough: expiry, cancelAtPeriodEnd: false, endedAt: null, createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
			teamManaged: true, team: { seats: 2, maxSeats: 10, priceId: "price", itemId: "si", livemode: false, members: [email], invites: [] },
		};
		await repositories.subscriptions.upsert(team);
		await repositories.entitlements.put({ ...gift, id: "team-access", gift: undefined, subjectType: "user", subjectId: "stripe:cus_team_cap", ruleId: undefined, paymentRef: "stripe_sub:sub_team_cap" });
		expect((await caps()).capabilities).toEqual(["archive", "courses", "reader"]);
		await repositories.entitlements.put({ ...gift, gift: { ...gift.gift!, state: "revoked" } });
		await repositories.subscriptions.upsert({ ...team, team: { ...team.team!, members: [] } });
		expect((await caps()).capabilities).toEqual(["reader"]);
	});

	it("uses owner admin forms and the operator actions for defaults and each plan", async () => {
		const { repositories, kv, caps } = await fixture();
		const page = await capabilitiesAdminPage({ repositories, kv, actor: "staff-a", currency: "usd", interaction: { type: "form_submit", action_id: "set_free_capabilities", values: { names: "news, free-library" } } });
		expect(page.toast?.type).toBe("success");
		await entitlementOperation({ repositories, kv, actor: "staff-a", payload: { action: "set-plan", planId: "archive-plan", names: ["library"] } });
		const result = await entitlementOperation({ repositories, kv, actor: "staff-a", payload: { action: "comp-time", email, planId: "archive-plan", key: "operator-access", days: 30, reason: "Test" } });
		expect(result).toHaveProperty("grant");
		expect((await caps(email, new Date())).capabilities).toEqual(["free-library", "library", "news"]);
	});
});

describe("idempotent complimentary time", () => {
	it("serializes duplicate and independent staff operations without overlapping intervals", async () => {
		const { repositories, comp, caps } = await fixture();
		const [a, retry, b] = await Promise.all([comp("a"), comp("a"), comp("b")]);
		expect(a).toEqual(retry);
		expect(a.id).not.toBe(b.id);
		const ordered = [a, b].sort((left, right) => left.startsAt!.localeCompare(right.startsAt!));
		expect(ordered[0]!.startsAt).toBe(NOW.toISOString());
		expect(ordered[1]!.startsAt).toBe(ordered[0]!.expiresAt);
		expect((await repositories.entitlements.listGrants())).toHaveLength(2);
		expect(await caps()).toEqual({ verified: true, capabilities: ["archive", "reader"] });
		await expect(comp("a", 11)).rejects.toThrow("operation key");
		await revokeGrant({ repositories, id: ordered[0]!.id, now: NOW });
		expect((await caps()).capabilities).toEqual(["reader"]);
		expect((await caps(email, new Date(ordered[1]!.startsAt!))).capabilities).toEqual(["archive", "reader"]);
		expect((await caps(email, new Date(ordered[1]!.expiresAt!))).capabilities).toEqual(["reader"]);
		expect((await comp("a")).id).toBe(a.id);
		expect((await repositories.entitlements.listGrants())).toHaveLength(2);
	});

	it("resumes a reserved interval after an interrupted entitlement write", async () => {
		const { repositories, kv, comp } = await fixture();
		const create = repositories.entitlements.createIfAbsent;
		let failed = false;
		repositories.entitlements.createIfAbsent = async record => {
			if (!failed) { failed = true; throw new Error("interrupted"); }
			return create(record);
		};
		await expect(comp("retry")).rejects.toThrow("interrupted");
		await kv.set("member-tools:invalid-before:" + await sha256Hex(email), new Date(NOW.getTime() + 1000).toISOString());
		const second = await comp("next");
		const retried = await comp("retry", 10, new Date(NOW.getTime() + 86_400_000));
		expect(retried.startsAt).toBe(NOW.toISOString());
		expect(retried.expiresAt).toBe(second.startsAt);
	});

	it("does not grant future comp time early or replace it with a manual grant", async () => {
		const { repositories, comp, request } = await fixture();
		const a = await comp("a");
		const b = await comp("b");
		await revokeGrant({ repositories, id: a.id, now: NOW });
		expect(isActiveEntitlement(b, NOW.toISOString())).toBe(false);
		const content = createTestContent();
		const accessAt = async (now: Date) => resolveAccess({
			repositories, config: createTestConfig({ demoProtectedContentIds: [] }),
			content, request: await request(), requestKind: "browser", now,
		});
		expect((await accessAt(NOW)).allowed).toBe(false);
		expect((await accessAt(new Date(Date.parse(b.startsAt!) - 1))).allowed).toBe(false);
		expect((await accessAt(new Date(b.startsAt!))).allowed).toBe(true);
		expect((await accessAt(new Date(b.expiresAt!))).allowed).toBe(false);
		const manual = await grantMembership({ repositories, email, ruleId: "archive-plan", now: NOW, grantedBy: "staff-b" });
		expect(manual.ok).toBe(true);
		expect((await repositories.entitlements.get(b.id))?.expiresAt).toBe(b.expiresAt);
		expect((await repositories.entitlements.listGrants())).toHaveLength(3);
	});
});
