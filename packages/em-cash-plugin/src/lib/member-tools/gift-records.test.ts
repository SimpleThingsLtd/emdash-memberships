import { expect, it, vi } from "vitest";
import { createCountedTestRepositories, createTestConfig } from "../test-utils.js";
import { giftAdmin, giftPublic, giftStripeEvent, type GiftOffer } from "../services/gifts.js";
import { sha256Hex } from "../rate-limit.js";
import { eraseMember } from "./erase.js";
import { exportPage } from "./export.js";
import { memberColumns, memberCsvRow } from "./transfer-format.js";
import { parseMemberCsv } from "./import-csv.js";

it("preserves a recipient's paid gift after buyer erasure and retires its credential on recipient erasure", async () => {
	const { repositories, kv, storage } = createCountedTestRepositories(), config = createTestConfig();
	const ctx = { kv, storage, log: { info: vi.fn() } };
	const buyer = "buyer@example.org", recipient = "recipient@example.org", message = "private birthday message", recipientName = "Private recipient name";
	const runtime = { kv, repositories, config, request: new Request("http://localhost:4321/"), schedule: async () => {} };
	const offer: GiftOffer = { id: "gift-offer", planId: "plan", kind: "gift", name: "Gift", durationDays: 30, redeemDays: 14,
		price: 5, opensAt: null, closesAt: null, enabled: true, launchAt: null, graceDays: 0 };
	await repositories.rules.create({ id: "plan", name: "Member", model: "subscription", scopeType: "site", scopeKey: "default",
		priceUsd: 10, interval: "month", previewMode: "truncate", previewWords: 120, freeCount: null, windowDays: null, ttlHours: null,
		createdAt: "2020-01-01", updatedAt: "2020-01-01" });
	await repositories.giftOffers.save(offer);
	const issued = await giftAdmin(runtime, { action: "issue", offerId: offer.id, recipient, message });
	if (!("code" in issued) || !issued.code || !issued.id) throw new Error("Missing gift");
	const { id, code } = issued;
	const record = (await repositories.entitlements.get(id))!;
	const row = (await exportPage(ctx, { section: "entitlements", limit: 1 })).rows[0]!;
	expect(row).toMatchObject({ email: recipient, gift_kind: "gift", gift_state: "ready" });
	expect(parseMemberCsv(memberColumns.join(",") + "\r\n" + memberCsvRow(row), [])[0]?.ignored).toContain("gift");
	expect(JSON.stringify(row)).not.toContain(code);
	expect(JSON.stringify(row)).not.toContain(message);
	await storage.entitlements.put(id, { ...record, source: "stripe", paymentRef: "stripe:pi_gift", gift: { ...record.gift!, buyer, recipientName, checkoutUrl: "private-payment-url" } });
	const namedRow = (await exportPage(ctx, { section: "entitlements", limit: 1 })).rows[0]!;
	expect(JSON.stringify(namedRow)).not.toContain(recipientName);
	await kv.set("gift-attempt:fixture", { token: code, tokenHash: await sha256Hex(code) });
	await repositories.lifecycleJobs.put("notice", { state: "pending", attempts: 0, dueAt: new Date().toISOString(), kind: "member.gift_received",
		source: { type: "notice", recipient, giftId: id, personalMessage: message, actionPath: "/gift?code=" + code, planName: "Member" } });
	await eraseMember(ctx, repositories, config, buyer, "admin", crypto.randomUUID());
	const gift = (await repositories.entitlements.get(id))!.gift!;
	expect(gift).toMatchObject({ buyer: null, recipient, message: "", code });
	expect(gift.recipientName).toBeUndefined();
	await giftStripeEvent(repositories, { type: "checkout.session.completed", created: 1, data: { object: {
		id: "cs_test_gift", mode: "payment", metadata: { emdash_gift: id }, payment_status: "paid", payment_intent: "pi_gift",
		currency: gift.currency, amount_total: Math.round(record.amountUsd * 100) } } } as never);
	expect(await storage.member_events.count({ type: { in: ["checkout.completed", "gift.purchased", "gift.redeemed"] } })).toBe(0);
	expect(gift.checkoutUrl).toBeUndefined();
	expect(await kv.get("gift-attempt:fixture")).toEqual({ erased: true });
	expect(await repositories.lifecycleJobs.get("notice")).toMatchObject({ state: "pending", source: { recipient } });
	expect(JSON.stringify(await repositories.lifecycleJobs.get("notice"))).not.toContain(message);
	const session = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + recipient }], expiresAt: null });
	const reader = { ...runtime, request: new Request(runtime.request, { headers: { cookie: "em_cash_session=" + session.token } }) };
	expect(await giftPublic(reader, { action: "redeem", code })).toHaveProperty("redeemed", true);
	await eraseMember(ctx, repositories, config, recipient, "admin", crypto.randomUUID());
	expect(await repositories.entitlements.get(id)).toBeNull();
	expect(await repositories.lifecycleJobs.get("notice")).not.toHaveProperty("source");
	await expect(giftPublic(reader, { action: "redeem", code })).rejects.toMatchObject({ status: 404 });
	expect(await giftStripeEvent(repositories, { type: "checkout.session.completed", created: 1, data: { object: {
		id: "cs_test_gift", mode: "payment", metadata: { emdash_gift: id }, payment_status: "paid", payment_intent: "pi_gift" } } } as never)).toBe(true);
	expect(await repositories.readers.listAll()).toEqual([]);
});


it("exports unassigned gift receipts without credentials and retires unclaimed codes on buyer erasure", async () => {
	const { repositories, kv, storage } = createCountedTestRepositories(), config = createTestConfig();
	const ctx = { kv, storage, log: { info: vi.fn() } };
	const buyer = "unassigned-buyer@example.org";
	const runtime = { kv, repositories, config, request: new Request("http://localhost:4321/"), schedule: async () => {} };
	const offer: GiftOffer = { id: "open-gift", planId: "open-plan", kind: "gift", name: "Open gift", durationDays: 30, redeemDays: 14,
		price: 5, opensAt: null, closesAt: null, enabled: true, launchAt: null, graceDays: 0 };
	await repositories.rules.create({ id: offer.planId, name: "Member", model: "subscription", scopeType: "site", scopeKey: "default",
		priceUsd: 10, interval: "month", previewMode: "truncate", previewWords: 120, freeCount: null, windowDays: null, ttlHours: null,
		createdAt: "2020-01-01", updatedAt: "2020-01-01" });
	await repositories.giftOffers.save(offer);
	const issued = await giftAdmin(runtime, { action: "issue", offerId: offer.id });
	if (!("code" in issued) || !issued.code || !issued.id) throw new Error("Missing gift");
	const { id, code } = issued;
	const record = (await repositories.entitlements.get(id))!;
	await storage.entitlements.put(id, { ...record, source: "stripe", paymentRef: "stripe:pi_open_gift", gift: { ...record.gift!, buyer, checkoutUrl: "private-payment-url" } });
	await kv.set("gift-attempt:open-fixture", { token: code, tokenHash: await sha256Hex(code) });
	const row = (await exportPage(ctx, { section: "entitlements", limit: 1 })).rows[0]!;
	expect(row).toMatchObject({ email: null, gift_kind: "gift", gift_state: "ready", gift_buyer_email: buyer, gift_recipient_mode: "open" });
	expect(JSON.stringify(row)).not.toContain(code);
	expect(JSON.stringify(row)).not.toContain("private-payment-url");
	expect(parseMemberCsv(memberColumns.join(",") + "\r\n" + memberCsvRow(row), [])[0]?.ignored).toContain("gift");
	await eraseMember(ctx, repositories, config, buyer, "admin", crypto.randomUUID());
	expect(await repositories.entitlements.get(id)).toBeNull();
	expect(await kv.get("gift-attempt:open-fixture")).toEqual({ erased: true });
	const holder = "later-holder@example.org";
	const session = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + holder }], expiresAt: null });
	const reader = { ...runtime, request: new Request(runtime.request, { headers: { cookie: "em_cash_session=" + session.token } }) };
	await expect(giftPublic(reader, { action: "redeem", code })).rejects.toMatchObject({ status: 404 });
	expect(await giftStripeEvent(repositories, { type: "checkout.session.completed", created: 1, data: { object: {
		id: "cs_test_open", mode: "payment", metadata: { emdash_gift: id }, payment_status: "paid", payment_intent: "pi_open_gift" } } } as never)).toBe(true);
	expect(await repositories.entitlements.get(id)).toBeNull();
});
