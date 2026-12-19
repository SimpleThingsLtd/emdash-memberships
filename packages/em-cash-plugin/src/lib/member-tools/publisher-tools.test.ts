import { describe, expect, it, vi } from "vitest";
import { createCountedTestRepositories, createTestConfig } from "../test-utils.js";
import { memberSubjectId } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { grantCompTime } from "../services/comp-time.js";
import type { RuleRecord, SubscriptionRecord } from "../types.js";
import { registerPage } from "./register.js";
import { bulkGrants } from "./bulk-grants.js";
import { eraseMember } from "./erase.js";
import { exportPage } from "./export.js";
import { pruneRegisterViews } from "./register-view.js";

const at = new Date("2026-03-01T00:00:00.000Z");
const before = new Date(at.getTime() - 1);
const plan: RuleRecord = { id: "archive", name: "Archive", model: "subscription", scopeType: "site", scopeKey: "default",
	interval: "month", priceUsd: 12, previewMode: "truncate", previewWords: 120, freeCount: null, windowDays: null, ttlHours: null,
	createdAt: before.toISOString(), updatedAt: before.toISOString() };
const address = "reader@example.org";
async function fixture() {
	const { storage, kv, repositories } = createCountedTestRepositories();
	const ctx = { storage, kv, log: { info: vi.fn() } };
	await repositories.rules.create(plan);
	await repositories.rules.create({ ...plan, id: "courses" });
	const review = { action: "preview" as const, id: crypto.randomUUID(), addresses: [address, "invalid", " Reader@Example.org ", "new@example.org"],
		days: 4, reason: "Subscriber event", planId: plan.id };
	const preview = () => bulkGrants(ctx, repositories, review, "reviewer");
	const apply = (actor = "approver") => bulkGrants(ctx, repositories, { action: "apply", id: review.id }, actor);
	return { storage, kv, repositories, ctx, review, preview, apply };
}

describe("reviewed batch grants", () => {
	it("resumes an interruption after the entitlement write, including a retry from another administrator", async () => {
		const f = await fixture();
		const { repositories, kv } = f;
		const existing = await grantCompTime({ repositories, kv, email: address, planId: plan.id, days: 9, key: "prior", actor: "first", reason: "Earlier grant" });
		const independent = await grantCompTime({ repositories, kv, email: address, planId: "courses", days: 365, key: "other", actor: "first", reason: "Courses" });
		const reviewed = await f.preview();
		expect(reviewed).toMatchObject({ rows: [{ status: "ready" }, { status: "invalid" }, { status: "duplicate" }, { status: "ready" }] });
		expect(await f.preview()).toEqual(reviewed);
		await expect(bulkGrants(f.ctx, f.repositories, { ...f.review, days: 7 }, "reviewer")).rejects.toMatchObject({ status: 409 });
		expect(await f.repositories.entitlements.listAll()).toHaveLength(2);
		const store = f.storage.member_grant_batches;
		const write = store.compareAndSet.bind(store);
		const failure = vi.spyOn(store, "compareAndSet").mockImplementation(async (id, revision, data) => {
			if (data.rows[0]?.status === "applied") throw new Error("Lost checkpoint");
			return write(id, revision, data);
		});
		await expect(f.apply()).rejects.toThrow("Lost checkpoint");
		failure.mockRestore();
		expect((await store.get(f.review.id))?.rows[0]?.status).toBe("ready");
		await Promise.all([f.apply("resumer"), f.apply("resumer")]);
		await f.apply("resumer");
		const final = await f.apply();
		expect(final).toMatchObject({ approvedBy: "approver", reviewedBy: "reviewer",
			rows: [{ status: "applied", startsAt: existing.expiresAt }, { status: "invalid" }, { status: "duplicate" }, { status: "applied" }] });
		const saved = (await store.get(f.review.id))!;
		const granted = (await f.repositories.entitlements.get(saved.rows[0]!.grantId!))!;
		expect(granted).toMatchObject({ compTime: true, subjectId: memberSubjectId(address), grantedBy: "approver", note: f.review.reason });
		expect(granted.id).toBe("comp-" + await sha256Hex(saved.rows[0]!.key!));
		expect(isActiveEntitlement(existing, existing.expiresAt!)).toBe(false);
		expect(isActiveEntitlement(granted, existing.expiresAt!)).toBe(true);
		expect(isActiveEntitlement(granted, granted.expiresAt!)).toBe(false);
		expect(await f.repositories.entitlements.get(existing.id)).toEqual(existing);
		expect(await f.repositories.entitlements.get(independent.id)).toEqual(independent);
		expect(await f.repositories.entitlements.listAll()).toHaveLength(4);
	});

	it("retires an erased mailbox in a saved review and discards its delivery history", async () => {
		const f = await fixture();
		await f.repositories.readers.recordVerifiedFree(address, before);
		await f.preview();
		const memberId = await sha256Hex(address);
		const entry = { at: before.toISOString(), kind: "member.joined" as const, status: "accepted" as const };
		await f.repositories.membershipEmails.recordDelivery(entry, memberId);
		await eraseMember(f.ctx, f.repositories, createTestConfig(), address, "operator", "erase-reviewed-reader");
		await f.repositories.membershipEmails.recordDelivery(entry, memberId);
		expect(await f.repositories.membershipEmails.memberHistory(memberId)).toEqual([]);
		const result = await f.apply();
		expect(result).toMatchObject({ rows: [{ status: "erased", address: null }, { status: "invalid" }, { status: "erased", address: null }, { status: "applied" }] });
		expect(await f.repositories.entitlements.listForSubject(memberSubjectId(address))).toEqual([]);
	});

	it("requires a fresh review after the selected plan changes scope", async () => {
		const f = await fixture();
		await f.preview();
		await f.repositories.rules.update(plan.id, { scopeType: "collection", scopeKey: "posts" });
		await expect(f.apply()).rejects.toMatchObject({ status: 409 });
		expect(await f.repositories.entitlements.listAll()).toEqual([]);
	});
});

it("separates the end of the paid period from grace, independent complimentary access and older billing evidence", async () => {
	const f = await fixture();
	const sub: SubscriptionRecord = { id: "sub_legacy", email: null, stripeCustomerId: "cus_legacy", ruleId: plan.id, ruleScopeType: "site",
		ruleScopeKey: "default", interval: "month", priceUsd: 5, status: "active", paidThrough: at.toISOString(), currentPeriodEnd: at.toISOString(),
		cancelAtPeriodEnd: false, endedAt: null, createdAt: "2019-01-01", membershipJoinedAt: "2008-02-15", updatedAt: before.toISOString() };
	await f.repositories.subscriptions.upsert(sub);
	await f.storage.readers.put("one", { id: "one", email: "Reader@Example.org", stripeCustomerId: sub.stripeCustomerId, wallets: [],
		totalSpentUsd: 5, grantsCount: 1, createdAt: "2017-01-01", updatedAt: "2020-01-01" });
	await f.repositories.entitlements.put({ id: "sub-proof", subjectType: "user", subjectId: "stripe:cus_legacy", contentId: "*",
		accessType: "subscription", paymentRef: "stripe_sub:sub_legacy", amountUsd: 5, source: "stripe", status: "active", createdAt: sub.createdAt, expiresAt: "2026-03-02T00:00:00.000Z" });
	await grantCompTime({ repositories: f.repositories, kv: f.kv, email: address, planId: "courses", days: 2, key: "independent", reason: "Courses", actor: "staff", now: before });
	const query = { q: address, limit: 1, register: "paid" as const };
	expect((await registerPage(f.ctx, query, before)).rows).toMatchObject([{ joined: "2008-02-15", access: ["complimentary", "paid"] }]);
	expect((await registerPage(f.ctx, query, at)).rows).toEqual([]);
	expect((await registerPage(f.ctx, { ...query, register: "former" }, at)).rows).toMatchObject([{ access: ["complimentary", "subscription"], plans: ["archive", "courses"] }]);
	expect((await registerPage(f.ctx, { ...query, register: "free" }, at)).rows).toEqual([]);
});

it("keeps a canceled RCP member paid until the last prepaid instant and honors revocation", async () => {
	const f = await fixture();
	const sub: SubscriptionRecord = { id: "sub_prepaid", email: address, stripeCustomerId: "cus_prepaid",
		ruleId: plan.id, ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 5,
		status: "canceled", firstPaidAt: null, paidThrough: null, currentPeriodEnd: null, endedAt: "2026-01-02T00:00:00.000Z",
		importSource: "restrict-content-pro", importPaidThrough: at.toISOString(), cancelAtPeriodEnd: false,
		createdAt: "2024-01-01T00:00:00.000Z", updatedAt: before.toISOString() };
	await f.repositories.subscriptions.upsert(sub);
	const query = { q: address, limit: 1, register: "paid" as const };
	expect((await registerPage(f.ctx, query, before)).rows).toMatchObject([{ access: ["paid"], former: false }]);
	expect((await registerPage(f.ctx, query, at)).rows).toEqual([]);
	expect((await registerPage(f.ctx, { ...query, register: "former" }, at)).rows).toMatchObject([{ email: address, former: true }]);
	await f.repositories.entitlements.put({ id: "prepaid-right", subjectType: "user", subjectId: "stripe:cus_prepaid", contentId: "*",
		accessType: "subscription", paymentRef: "stripe_sub:sub_prepaid", amountUsd: 5, source: "stripe", status: "revoked",
		createdAt: sub.createdAt, expiresAt: at.toISOString() });
	expect((await registerPage(f.ctx, query, before)).rows).toEqual([]);
});

it("reads the sources once for a browse or paid download across storage pages", async () => {
	const f = await fixture();
	const emails = Array.from({ length: 270 }, (_, i) => `reader${String(i).padStart(3, "0")}@example.org`);
	for (const email of emails) {
		await f.storage.readers.put(email, { id: email, email: email.toUpperCase(), wallets: [], stripeCustomerId: null,
			grantsCount: 0, totalSpentUsd: 0, createdAt: at.toISOString(), updatedAt: at.toISOString() });
		await f.storage.entitlements.put(email, { id: email, subjectType: "member", subjectId: memberSubjectId(email),
			source: "stripe", status: "active", contentId: "*", accessType: "subscription", ruleId: plan.id,
			amountUsd: 12, paymentRef: "purchase:" + email, createdAt: at.toISOString(), expiresAt: null });
	}
	const sources = [vi.spyOn(f.storage.readers, "query"), vi.spyOn(f.storage.subscriptions, "query"), vi.spyOn(f.storage.entitlements, "query")];
	const scans = () => sources.map(spy => spy.mock.calls.length);
	const get = vi.spyOn(f.storage.member_register_pages, "get");
	const query = { q: "", register: "all" as const, limit: 10 };
	const first = await registerPage(f.ctx, { ...query, view: "new" });
	expect(scans()).toEqual([3, 1, 3]);
	const view = first.view!;
	const second = await registerPage(f.ctx, { ...query, view, cursor: first.cursor! });
	expect(second.rows.map(row => row.email)).toEqual(emails.slice(10, 20));
	expect(get.mock.calls.length).toBeLessThanOrEqual(3);
	get.mockClear();
	expect((await registerPage(f.ctx, { ...query, view, register: "paid", q: emails[200]!.toUpperCase(), exactEmail: true })).rows)
		.toMatchObject([{ email: emails[200], access: ["paid"] }]);
	expect(get.mock.calls.length).toBeLessThanOrEqual(4);
	expect((await registerPage(f.ctx, { ...query, view, q: "der014" })).rows).toMatchObject([{ email: emails[14] }]);
	expect((await registerPage(f.ctx, { ...query, view })).rows).toEqual(first.rows);
	expect(scans()).toEqual([3, 1, 3]);

	const paid = { section: "paid_members" as const, limit: 10 };
	let page = await exportPage(f.ctx, paid);
	expect(scans()).toEqual([6, 2, 6]);
	const exported = [...page.rows];
	while (page.cursor) {
		get.mockClear();
		page = await exportPage(f.ctx, { ...paid, cursor: page.cursor });
		expect(get.mock.calls.length).toBeLessThanOrEqual(3);
		exported.push(...page.rows);
	}
	expect(exported.map(row => "email" in row && row.email)).toEqual(emails);
	expect(scans()).toEqual([6, 2, 6]);
});

it("keeps the original founding badge after a refund without restoring paid access", async () => {
	const f = await fixture();
	await f.storage.entitlements.put("founding", { id: "founding", contentId: "*", ruleId: plan.id, subjectType: "member",
		subjectId: memberSubjectId(address), source: "stripe", status: "refunded", amountUsd: 50, accessType: "subscription",
		paymentRef: "purchase:founding", createdAt: before.toISOString(), expiresAt: null, giftKind: "founding",
		gift: { kind: "founding", state: "revoked", offerId: "founding", name: "Founding", buyer: address, recipient: address,
			code: "retired-fixture", message: "", durationDays: 30, currency: "usd", baseUrl: "https://publisher.example",
			deliveryAt: before.toISOString(), redeemBy: at.toISOString(), redeemedAt: before.toISOString() } });
	const query = { q: address, limit: 1, register: "founder" as const };
	expect((await registerPage(f.ctx, query)).rows).toMatchObject([{ founder: true, access: [] }]);
	expect((await registerPage(f.ctx, { ...query, register: "paid" })).rows).toEqual([]);
});

it("expires abandoned views, makes pre-erasure views unreadable and starts a fresh register", async () => {
	const f = await fixture();
	for (const email of [address, "other@example.org"]) await f.repositories.readers.recordVerifiedFree(email, before);
	const query = { q: "", limit: 1, register: "all" as const };
	const page = await registerPage(f.ctx, { ...query, view: "new" });
	const store = f.storage.member_register_pages;
	expect(JSON.stringify((await store.query()).items)).not.toContain(address);
	await eraseMember(f.ctx, f.repositories, createTestConfig(), address, "operator", "erase-register-reader");
	await expect(registerPage(f.ctx, { ...query, cursor: page.cursor! })).rejects.toMatchObject({ code: "REGISTER_VIEW_EXPIRED" });
	const fresh = await registerPage(f.ctx, { ...query, view: "new" });
	expect(fresh.rows.map(row => row.email)).toEqual(["other@example.org"]);
	const header = (await store.get(fresh.view!))!;
	vi.spyOn(Date, "now").mockReturnValueOnce(header.expiresAt);
	await expect(registerPage(f.ctx, { ...query, view: fresh.view! })).rejects.toMatchObject({ code: "REGISTER_VIEW_EXPIRED" });
	await pruneRegisterViews(store, header.expiresAt);
	expect(await store.count()).toBe(0);
});

it("keeps a member's recent deliveries independently of site volume and owner test sends", async () => {
	const f = await fixture();
	const mail = f.repositories.membershipEmails;
	const member = await sha256Hex(address), other = await sha256Hex("other@example.org");
	const delivered = { at: at.toISOString(), kind: "member.joined" as const, status: "accepted" as const };
	await mail.recordDelivery(delivered, member);
	await mail.recordDelivery({ ...delivered, test: true }, member);
	await mail.recordDelivery({ ...delivered, kind: "owner.joined" }, member);
	for (let i = 0; i < 55; i++) await mail.recordDelivery({ ...delivered, at: new Date(+at + i + 1).toISOString() }, other);
	expect(await mail.memberHistory(member)).toEqual([delivered]);
	expect(await mail.memberHistory(other)).toHaveLength(30);
	expect(await mail.history()).toHaveLength(50);
	expect(JSON.stringify(await mail.history())).not.toContain(member);
});
