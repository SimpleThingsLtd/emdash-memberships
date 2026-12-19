import { beforeEach, describe, expect, it, vi } from "vitest";
import type Stripe from "stripe";
const checkout = vi.hoisted(() => vi.fn());
const retrieveCheckout = vi.hoisted(() => vi.fn());
vi.mock("../payments/stripe.js", async (original) => ({
	...(await original<typeof import("../payments/stripe.js")>()),
	getStripeClient: () => ({ checkout: { sessions: { create: checkout, retrieve: retrieveCheckout } } }),
}));
import {
	createTestConfig,
	createTestContent,
	createTestRepositories,
	InMemoryKv,
} from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type RuleRecord } from "../types.js";
import {
	dispatchGifts,
	founderPromotionCode,
	giftAdmin,
	giftPublic,
	giftInputSchema,
	giftStripeEvent,
	type GiftOffer,
} from "./gifts.js";
import { grantMembership } from "./grants.js";
import { grantCompTime } from "./comp-time.js";
import { getMembershipStatus } from "./membership-status.js";
import { resolveAccess } from "./access.js";
import { handleStripeWebhookEvent } from "./checkout.js";
import { runLifecycleDeliveries } from "./lifecycle-delivery.js";

const NOW = new Date("2026-12-08T12:00:00Z");
const later = (days: number) => new Date(NOW.getTime() + days * 86_400_000);
const rule: RuleRecord = {
	id: "gift-plan",
	scopeType: "site",
	scopeKey: "default",
	model: "subscription",
	priceUsd: 10,
	interval: "month",
	previewMode: "truncate",
	previewWords: 20,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-12-01T00:00:00Z",
	updatedAt: "2026-12-01T00:00:00Z",
};
const offer: GiftOffer = {
	id: "gift-offer",
	name: "30-day access",
	planId: rule.id,
	kind: "gift",
	price: 10,
	durationDays: 30,
	redeemDays: 10,
	opensAt: null,
	closesAt: null,
	enabled: true,
	launchAt: null,
	graceDays: 0,
};
async function setup() {
	const kv = new InMemoryKv();
	const repositories = createTestRepositories({ kv });
	await repositories.rules.create(rule);
	const config = createTestConfig({
		stripeSecretKey: "sk_test_fixture",
		stripeWebhookSecret: "whsec_test_fixture",
		publicSiteUrl: "https://example.com",
		currency: "gbp",
		demoProtectedContentIds: [],
	});
	const sender = {
		send: vi.fn(async (_message: { to: string; subject: string; text: string; html?: string }) => {}),
	};
	const runtime = {
		repositories,
		kv,
		config,
		request: new Request("https://example.com/membership/gifts"),
		sender,
		schedule: vi.fn(async () => {}),
		now: NOW,
	};
	await giftAdmin(runtime, { action: "save", offer });
	async function reader(email: string) {
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: `member:${email}` }],
			expiresAt: later(1000).toISOString(),
		});
		return {
			...runtime,
			request: new Request(runtime.request.url, {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}` },
			}),
		};
	}
	return { ...runtime, reader };
}
function payment(id: string, intent: string, amount = 1000): Stripe.Event {
	return {
		type: "checkout.session.completed",
		created: Math.floor(NOW.getTime() / 1000),
		data: {
			object: {
				id: "cs_test_fixture",
				metadata: { emdash_gift: id },
				currency: "gbp",
				amount_total: amount,
				mode: "payment",
				payment_status: "paid",
				payment_intent: intent,
			},
		},
	} as Stripe.Event;
}
async function buy(
	runtime: Awaited<ReturnType<typeof setup>>,
	recipient = "recipient@example.com",
	offerId = offer.id,
	deliveryAt?: string,
) {
	const buyer = await runtime.reader("buyer@example.com");
	const input = {
		action: "buy" as const,
		offerId,
		recipient,
		deliveryAt,
		attemptId: crypto.randomUUID(),
	};
	await giftPublic(buyer, input);
	const id = checkout.mock.calls.at(-1)![0].metadata.emdash_gift;
	const record = await runtime.repositories.entitlements.get(id);
	return { buyer, input, id, code: record!.gift!.code };
}
async function access(runtime: Awaited<ReturnType<typeof setup>>, request: Request, now = NOW) {
	return resolveAccess({
		repositories: runtime.repositories,
		config: runtime.config,
		content: createTestContent(),
		request,
		requestKind: "browser",
		now,
	});
}
async function addRecurringAccess(
	runtime: Awaited<ReturnType<typeof setup>>,
	email: string,
	suffix: string,
) {
	const customer = `cus_${suffix}`;
	await runtime.repositories.readers.recordIdentity({
		email,
		stripeCustomerId: customer,
		now: NOW,
	});
	await runtime.repositories.entitlements.create({
		subjectType: "user",
		subjectId: `stripe:${customer}`,
		contentId: "*",
		accessType: "subscription",
		ruleModel: "subscription",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		source: "stripe",
		status: "active",
		amountUsd: 10,
		paymentRef: `stripe_sub:sub_${suffix}`,
		createdAt: NOW.toISOString(),
		expiresAt: later(100).toISOString(),
	});
}
async function refund(runtime: Awaited<ReturnType<typeof setup>>, intent: string) {
	return handleStripeWebhookEvent({
		repositories: runtime.repositories,
		config: runtime.config,
		eventType: "charge.refunded",
		eventObject: { id: "ch_test_fixture", payment_intent: intent, refunded: true },
		resolveContent: async () => null,
	});
}
beforeEach(() => {
	checkout.mockReset().mockResolvedValue({ id: "cs_test_fixture", url: "https://checkout.stripe.com/test_fixture" });
	retrieveCheckout.mockReset().mockResolvedValue({ status: "open" });
});

describe("gift and founding memberships", () => {
	it("reuses a pending founding checkout until the provider confirms that it expired", async () => {
		const runtime = await setup();
		const founding = { ...offer, id: "retry-founder", kind: "founding" as const };
		await giftAdmin(runtime, { action: "save", offer: founding });
		const { buyer, input } = await buy(runtime, "", founding.id);
		await giftPublic(buyer, { ...input, attemptId: crypto.randomUUID() });
		expect(checkout).toHaveBeenCalledTimes(1);
		retrieveCheckout.mockResolvedValue({ status: "expired" });
		await giftPublic(buyer, { ...input, attemptId: crypto.randomUUID() });
		expect(checkout).toHaveBeenCalledTimes(2);
	});
	it("reserves retryable Checkout for the verified buyer; only the verified recipient can redeem", async () => {
		const runtime = await setup();
		const { buyer, input, id, code } = await buy(runtime);
		await giftPublic(buyer, input);
		expect(checkout).toHaveBeenCalledTimes(1);
		expect(await runtime.repositories.entitlements.listAll()).toHaveLength(1);
		await expect(
			giftPublic(runtime, {
				action: "buy",
				offerId: offer.id,
				recipient: "someone@example.com",
				attemptId: crypto.randomUUID(),
			}),
		).resolves.toMatchObject({ verificationRequired: true });
		await expect(giftStripeEvent(runtime.repositories, payment(id, "pi_gift", 1))).rejects.toThrow(
			/did not match/,
		);
		await giftStripeEvent(runtime.repositories, payment(id, "pi_gift"));
		await giftStripeEvent(runtime.repositories, payment(id, "pi_gift"));
		await expect(giftPublic(buyer, { action: "redeem", code })).rejects.toThrow(/email address/);
		expect(await giftPublic(runtime, { action: "redeem", code })).toMatchObject({
			verificationRequired: true,
		});
		const recipient = await runtime.reader("recipient@example.com");
		await expect(giftPublic(recipient, { action: "redeem", code: "a".repeat(43) })).rejects.toThrow(
			/unavailable/,
		);
		const results = await Promise.allSettled([
			giftPublic(recipient, { action: "redeem", code }),
			giftPublic(recipient, { action: "redeem", code }),
		]);
		expect(results.some((result) => result.status === "fulfilled")).toBe(true);
		expect(await giftPublic(recipient, { action: "redeem", code })).toEqual({
			redeemed: true,
			alreadyRedeemed: true,
		});
		expect((await access(runtime, recipient.request)).allowed).toBe(true);
		expect((await access(runtime, buyer.request)).allowed).toBe(false);
		const membership = await getMembershipStatus({
			repositories: runtime.repositories,
			request: recipient.request,
			now: NOW,
		});
		expect(membership.memberships).toMatchObject([
			{ oneTimeKind: "gift", paidThrough: later(30).toISOString() },
		]);
		await refund(runtime, "pi_gift");
		expect((await access(runtime, recipient.request)).allowed).toBe(false);
		await expect(giftPublic(recipient, { action: "redeem", code })).rejects.toThrow(/unavailable/);
	});

	it("gives an unassigned code to the buyer and binds only the first verified recipient", async () => {
		const runtime = await setup();
		const openGift = await buy(runtime, "");
		await giftStripeEvent(runtime.repositories, payment(openGift.id, "pi_open"));
		expect((await runtime.repositories.entitlements.get(openGift.id))?.gift).toMatchObject({
			recipient: null,
			unassigned: true,
			state: "ready",
		});
		await dispatchGifts(runtime.repositories, runtime.sender, NOW);
		expect(runtime.sender.send.mock.calls[0]?.[0]).toMatchObject({
			to: "buyer@example.com",
			text: expect.stringContaining(openGift.code),
		});
		await dispatchGifts(runtime.repositories, runtime.sender, NOW);
		expect(runtime.sender.send).toHaveBeenCalledTimes(1);
		const a = await runtime.reader("a@example.com"),
			b = await runtime.reader("b@example.com");
		const claims = await Promise.allSettled([
			giftPublic(a, { action: "redeem", code: openGift.code }),
			giftPublic(b, { action: "redeem", code: openGift.code }),
		]);
		expect(claims.filter((result) => result.status === "fulfilled")).toHaveLength(1);
		const winner = claims[0]!.status === "fulfilled" ? a : b;
		const loser = winner === a ? b : a;
		await expect(giftPublic(loser, { action: "redeem", code: openGift.code })).rejects.toThrow(
			/email address/,
		);
		expect(await giftPublic(winner, { action: "redeem", code: openGift.code })).toMatchObject({
			alreadyRedeemed: true,
		});
		expect((await access(runtime, winner.request)).allowed).toBe(true);
		expect((await access(runtime, loser.request)).allowed).toBe(false);
		await refund(runtime, "pi_open");
		expect((await access(runtime, winner.request)).allowed).toBe(false);
		const refunded = await buy(runtime, "");
		await refund(runtime, "pi_open_refund_first");
		await giftStripeEvent(runtime.repositories, payment(refunded.id, "pi_open_refund_first"));
		await expect(giftPublic(winner, { action: "redeem", code: refunded.code })).rejects.toThrow(
			/unavailable/,
		);
	});

	it("reconciles refunds before a Checkout is recorded, and disputes after purchase", async () => {
		const runtime = await setup();
		const first = await buy(runtime);
		await refund(runtime, "pi_first");
		await giftStripeEvent(runtime.repositories, payment(first.id, "pi_first"));
		expect((await runtime.repositories.entitlements.get(first.id))?.status).toBe("refunded");
		const second = await buy(runtime);
		await giftStripeEvent(runtime.repositories, payment(second.id, "pi_second"));
		await giftStripeEvent(runtime.repositories, {
			type: "charge.dispute.created",
			created: Math.floor(NOW.getTime() / 1000),
			data: { object: { id: "dp_test", payment_intent: "pi_second", charge: "ch_test" } },
		} as Stripe.Event);
		expect((await runtime.repositories.entitlements.get(second.id))?.status).toBe("revoked");
		await giftStripeEvent(runtime.repositories, {
			type: "charge.dispute.closed",
			created: Math.floor(later(1).getTime() / 1000),
			data: {
				object: { id: "dp_test", payment_intent: "pi_second", charge: "ch_test", status: "won" },
			},
		} as Stripe.Event);
		expect((await runtime.repositories.entitlements.get(second.id))?.status).toBe("active");
	});

	it("delivers at the requested time, retries interrupted delivery and expires unredeemed gifts", async () => {
		const runtime = await setup();
		const result = await buy(runtime, "recipient@example.com", offer.id, later(2).toISOString());
		await giftStripeEvent(runtime.repositories, payment(result.id, "pi_scheduled"));
		const recipient = await runtime.reader("recipient@example.com");
		await expect(giftPublic(recipient, { action: "redeem", code: result.code })).rejects.toThrow(
			/unavailable/,
		);
		await dispatchGifts(runtime.repositories, runtime.sender, NOW);
		expect(runtime.sender.send).toHaveBeenCalledTimes(1);
		expect(runtime.sender.send.mock.calls[0]![0].to).toBe("buyer@example.com");
		runtime.sender.send.mockRejectedValueOnce(new Error("interrupted"));
		await dispatchGifts(runtime.repositories, runtime.sender, later(2));
		await dispatchGifts(runtime.repositories, runtime.sender, later(2));
		expect(runtime.sender.send).toHaveBeenCalledTimes(2);
		await dispatchGifts(
			runtime.repositories,
			runtime.sender,
			new Date(later(2).getTime() + 6 * 60_000),
		);
		expect(runtime.sender.send).toHaveBeenCalledTimes(3);
		expect(runtime.sender.send.mock.calls.at(-1)![0]).toMatchObject({
			to: "recipient@example.com",
			text: expect.stringContaining(result.code),
		});
		await expect(
			giftPublic({ ...recipient, now: later(12) }, { action: "redeem", code: result.code }),
		).rejects.toThrow(/expired/);
	});

	it("stacks independent gifts after complimentary time; revoking one preserves the others", async () => {
		const runtime = await setup();
		const recipient = await runtime.reader("recipient@example.com");
		await grantMembership({
			repositories: runtime.repositories,
			email: "recipient@example.com",
			ruleId: rule.id,
			endsOn: later(5).toISOString(),
			now: NOW,
		});
		const a = await giftAdmin(runtime, {
			action: "issue",
			offerId: offer.id,
			recipient: "recipient@example.com",
		});
		const b = await giftAdmin(runtime, {
			action: "issue",
			offerId: offer.id,
			recipient: "recipient@example.com",
		});
		if (!("code" in a) || !("code" in b)) throw new Error("missing code");
		const codes = [a.code!, b.code!];
		const concurrent = await Promise.allSettled(
			codes.map((code) => giftPublic(recipient, { action: "redeem", code })),
		);
		for (const [index, result] of concurrent.entries())
			if (result.status === "rejected")
				await giftPublic(recipient, { action: "redeem", code: codes[index]! });
		expect((await access(runtime, recipient.request, later(64))).allowed).toBe(true);
		await giftAdmin(runtime, { action: "revoke", id: a.id! });
		expect((await access(runtime, recipient.request, later(34))).allowed).toBe(true);
		expect((await access(runtime, recipient.request, later(36))).allowed).toBe(false);
	});

	it("preserves additive gift and complimentary days when the grant arrives after redemption", async () => {
		const runtime = await setup();
		const recipient = await runtime.reader("recipient@example.com");
		const issued = await giftAdmin(runtime, {
			action: "issue",
			offerId: offer.id,
			recipient: "recipient@example.com",
		});
		await giftPublic(recipient, { action: "redeem", code: issued.code! });
		await grantCompTime({
			repositories: runtime.repositories,
			kv: runtime.kv,
			email: "recipient@example.com",
			planId: rule.id,
			days: 5,
			key: "comp-after-gift",
			reason: "Fixture",
			actor: "owner",
			now: later(2),
		});
		const held = await runtime.repositories.entitlements.listForSubject(
			"member:recipient@example.com",
		);
		expect(held.find((item) => item.gift)?.expiresAt).toBe(later(35).toISOString());
		expect((await access(runtime, recipient.request, later(34))).allowed).toBe(true);
		expect((await access(runtime, recipient.request, later(35))).allowed).toBe(false);
		await grantCompTime({
			repositories: runtime.repositories,
			kv: runtime.kv,
			email: "recipient@example.com",
			planId: rule.id,
			days: 5,
			key: "non-overlapping-future-comp",
			reason: "Fixture",
			actor: "owner",
			now: later(40),
		});
		expect((await access(runtime, recipient.request, later(36))).allowed).toBe(false);
		expect((await access(runtime, recipient.request, later(41))).allowed).toBe(true);
		expect((await access(runtime, recipient.request, later(45))).allowed).toBe(false);
	});

	it("reminds a redeemed gift recipient five days before their effective expiry, unless subscribed", async () => {
		const runtime = await setup();
		for (const email of ["unsubscribed@example.com", "subscribed@example.com"]) {
			const holder = await runtime.reader(email);
			const issued = await giftAdmin(runtime, {
				action: "issue",
				offerId: offer.id,
				recipient: email,
			});
			await giftPublic(holder, { action: "redeem", code: issued.code! });
		}
		await addRecurringAccess(runtime, "subscribed@example.com", "gift_subscriber");
		await dispatchGifts(runtime.repositories, runtime.sender, later(24));
		expect(runtime.sender.send).not.toHaveBeenCalled();
		await dispatchGifts(runtime.repositories, runtime.sender, later(25));
		await dispatchGifts(runtime.repositories, runtime.sender, later(26));
		expect(runtime.sender.send).toHaveBeenCalledTimes(1);
		expect(runtime.sender.send.mock.calls[0]?.[0]).toMatchObject({
			to: "unsubscribed@example.com",
			subject: "Your gifted membership ends soon",
			text: expect.stringContaining(later(30).toISOString()),
		});
	});

	it("addresses only the assigned recipient notice using the retained private display name", async () => {
		const f = await setup(), buyer = await f.reader("buyer@example.com");
		const displayName = "Alex <Reader>";
		const input = giftInputSchema.parse({ action: "buy", offerId: offer.id, attemptId: crypto.randomUUID(),
			recipient: "recipient@example.com", recipientName: "  " + displayName + "  " });
		const result = await giftPublic(buyer, input);
		expect(JSON.stringify(result)).not.toContain(displayName);
		const stripeRequest = checkout.mock.calls.at(-1)![0];
		expect(JSON.stringify(stripeRequest)).not.toContain(displayName);
		const id = stripeRequest.metadata.emdash_gift;
		const stored = (await f.repositories.entitlements.get(id))!;
		expect(stored.gift?.recipientName).toBe(displayName);
		await expect(giftPublic(buyer, { ...input, recipientName: "Different name" } as never)).rejects.toMatchObject({ status: 409 });
		expect(giftInputSchema.safeParse({ ...input, recipientName: "x".repeat(101) }).success).toBe(false);
		await giftStripeEvent(f.repositories, payment(id, "pi_named_recipient"));
		const lifecycle = { config: f.config, runtime: { sender: f.sender, siteName: "Fixture publisher", defer: () => {} } };
		const deliver = () => runLifecycleDeliveries({ ...lifecycle, repositories: f.repositories, now: NOW });
		await dispatchGifts(f.repositories, f.sender, NOW, lifecycle);
		await deliver();
		const receipt = f.sender.send.mock.calls[0]![0];
		expect(receipt.to).toBe("buyer@example.com");
		expect(receipt.text).not.toContain(displayName);
		await dispatchGifts(f.repositories, f.sender, NOW, lifecycle);
		expect(JSON.stringify(await f.repositories.lifecycleJobs.query({ limit: 10 }))).not.toContain(displayName);
		await deliver();
		const delivered = f.sender.send.mock.calls[1]![0];
		expect(delivered.to).toBe("recipient@example.com");
		expect(delivered.text).toContain("Hi Alex <Reader>,");
		expect(delivered.html).toContain("Hi Alex &lt;Reader&gt;,");
		expect(delivered.html).not.toContain("<Reader>");
		const recipient = await f.reader("recipient@example.com");
		expect(await giftPublic(recipient, { action: "redeem", code: stored.gift!.code })).toMatchObject({ redeemed: true });
		expect(JSON.stringify(await f.repositories.membershipEmails.history())).not.toContain(displayName);
		const open = await giftPublic(buyer, { action: "buy", offerId: offer.id, attemptId: crypto.randomUUID(), recipientName: displayName });
		expect(JSON.stringify(open)).not.toContain(displayName);
		const openId = checkout.mock.calls.at(-1)![0].metadata.emdash_gift;
		expect((await f.repositories.entitlements.get(openId))?.gift).toMatchObject({ recipient: null, unassigned: true });
		expect((await f.repositories.entitlements.get(openId))?.gift).not.toHaveProperty("recipientName");
	});

	it("queues a shareable buyer receipt and rechecks subscription eligibility when a queued gift reminder sends", async () => {
		const runtime = await setup();
		const result = await buy(runtime, "");
		await giftStripeEvent(runtime.repositories, payment(result.id, "pi_lifecycle"));
		const deferred: Array<() => Promise<void>> = [];
		const emailRuntime = {
			sender: runtime.sender,
			siteName: "Fixture publisher",
			defer: (task: () => Promise<void>) => {
				deferred.push(task);
			},
		};
		const lifecycle = { config: runtime.config, runtime: emailRuntime };
		const deliver = (now: Date) =>
			runLifecycleDeliveries({ ...lifecycle, repositories: runtime.repositories, now });
		await dispatchGifts(runtime.repositories, runtime.sender, NOW, lifecycle);
		expect(runtime.sender.send).not.toHaveBeenCalled();
		await deliver(NOW);
		expect(runtime.sender.send.mock.calls[0]?.[0]).toMatchObject({
			to: "buyer@example.com",
			text: expect.stringContaining(result.code),
		});
		const holder = await runtime.reader("holder@example.com");
		await giftPublic(holder, { action: "redeem", code: result.code });
		await dispatchGifts(runtime.repositories, runtime.sender, NOW, lifecycle);
		await deliver(NOW);
		runtime.sender.send.mockClear();
		await dispatchGifts(runtime.repositories, runtime.sender, later(25), lifecycle);
		await addRecurringAccess(runtime, "holder@example.com", "late_subscriber");
		await deliver(later(25));
		expect(runtime.sender.send).not.toHaveBeenCalled();
		expect(await runtime.repositories.membershipEmails.history()).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "member.gift_ending",
					status: "skipped",
					reason: "membership_current",
				}),
			]),
		);
		expect(JSON.stringify(await runtime.repositories.membershipEmails.history())).not.toContain(
			result.code,
		);
	});

	it("keeps recurring access independent and suppresses founder grace-end notices after subscription", async () => {
		const runtime = await setup();
		const founding: GiftOffer = {
			...offer,
			id: "founding-subscribe",
			kind: "founding",
			name: "Founding membership",
		};
		await giftAdmin(runtime, { action: "save", offer: founding });
		const buyer = await buy(runtime, "", founding.id);
		await giftStripeEvent(runtime.repositories, payment(buyer.id, "pi_founder_subscribe"));
		await giftAdmin(runtime, {
			action: "start-launch",
			launchAt: later(2).toISOString(),
			graceDays: 3,
		});
		await dispatchGifts(runtime.repositories, runtime.sender, NOW); // receipt
		await addRecurringAccess(runtime, "buyer@example.com", "founder_subscriber");
		await dispatchGifts(runtime.repositories, runtime.sender, later(2)); // launch announcement
		await dispatchGifts(runtime.repositories, runtime.sender, later(3)); // suppressed grace reminder
		await dispatchGifts(runtime.repositories, runtime.sender, later(6)); // suppressed free transition
		expect(runtime.sender.send).toHaveBeenCalledTimes(2);
		expect(runtime.sender.send.mock.calls.map(([message]) => message.subject)).toEqual([
			"Your membership purchase",
			"Paid memberships have launched",
		]);
		expect((await access(runtime, buyer.buyer.request, later(6))).allowed).toBe(true);
		await refund(runtime, "pi_founder_subscribe");
		expect((await access(runtime, buyer.buyer.request, later(6))).allowed).toBe(true);
	});

	it("launches paid memberships with grace for existing founders only, and reminds them", async () => {
		const runtime = await setup();
		const founding: GiftOffer = {
			...offer,
			id: "founder",
			kind: "founding",
			name: "Founding membership",
			earlyMemberCode: "EARLYFOUNDER",
		};
		await giftAdmin(runtime, { action: "save", offer: founding });
		const founder = await buy(runtime, "unused@example.com", founding.id);
		await giftStripeEvent(runtime.repositories, payment(founder.id, "pi_founder"));
		expect((await access(runtime, founder.buyer.request, later(365))).allowed).toBe(true);
		const indefinite = await getMembershipStatus({
			repositories: runtime.repositories,
			request: founder.buyer.request,
			now: later(365),
		});
		expect(indefinite.memberships).toMatchObject([{ oneTimeKind: "founding", paidThrough: null }]);
		await expect(
			giftPublic(founder.buyer, { ...founder.input, attemptId: crypto.randomUUID() }),
		).rejects.toThrow(/already hold/);
		const nonFounder = await runtime.reader("free@example.com");
		await runtime.repositories.readers.recordVerifiedFree("free@example.com", NOW);
		await giftAdmin(runtime, {
			action: "start-launch",
			launchAt: later(2).toISOString(),
			graceDays: 3,
		});
		await giftAdmin(runtime, {
			action: "start-launch",
			launchAt: later(4).toISOString(),
			graceDays: 100,
		}); // retry preserves first launch
		expect((await access(runtime, founder.buyer.request, later(4))).allowed).toBe(true);
		expect((await access(runtime, nonFounder.request, later(4))).allowed).toBe(false);
		expect((await access(runtime, founder.buyer.request, later(5))).allowed).toBe(false);
		const status = await getMembershipStatus({
			repositories: runtime.repositories,
			request: founder.buyer.request,
			now: later(6),
		});
		expect(status.isMember).toBe(false);
		expect(status.foundingBadges).toMatchObject([{ offerId: founding.id, name: founding.name }]);
		expect(
			(
				await getMembershipStatus({
					repositories: runtime.repositories,
					request: nonFounder.request,
					now: later(6),
				})
			).foundingBadges,
		).toBeUndefined();
		const firstCheckout = {
			repositories: runtime.repositories,
			email: "buyer@example.com",
			planId: rule.id,
		};
		expect(await founderPromotionCode(firstCheckout)).toBe("EARLYFOUNDER");
		expect(
			await founderPromotionCode({ ...firstCheckout, previousSubscription: true }),
		).toBeUndefined();
		await expect(
			founderPromotionCode({
				...firstCheckout,
				email: "free@example.com",
				requestedCode: "earlyfounder",
			}),
		).rejects.toThrow(/founder/);
		expect(
			await founderPromotionCode({
				...firstCheckout,
				email: "free@example.com",
				requestedCode: "OTHER",
			}),
		).toBe("OTHER");
		const exported = await giftAdmin(runtime, { action: "export-founders" });
		expect(exported.csv).toContain('"buyer@example.com"');
		expect(exported.csv).not.toContain("free@example.com");
		await dispatchGifts(runtime.repositories, runtime.sender, later(1)); // receipt
		await dispatchGifts(runtime.repositories, runtime.sender, later(1)); // prelaunch
		await dispatchGifts(runtime.repositories, runtime.sender, later(2)); // launch
		await dispatchGifts(runtime.repositories, runtime.sender, later(3)); // grace reminder
		await dispatchGifts(runtime.repositories, runtime.sender, later(6)); // transition
		await dispatchGifts(runtime.repositories, runtime.sender, later(6)); // duplicate tick
		expect(runtime.sender.send).toHaveBeenCalledTimes(5);
		expect(
			runtime.sender.send.mock.calls.some(([message]) =>
				message.text.includes("founding badge remains"),
			),
		).toBe(true);
		expect(
			runtime.sender.send.mock.calls.some(
				([message]) =>
					message.to === "buyer@example.com" && message.subject.includes("founding membership"),
			),
		).toBe(true);
		expect(
			runtime.sender.send.mock.calls.every(([message]) => message.to !== "free@example.com"),
		).toBe(true);
		const listing = await giftPublic({ ...runtime, now: later(2) }, { action: "list" });
		expect(listing.offers?.some((item) => item.id === founding.id)).toBe(false);
		const earlyListing = await giftPublic(runtime, { action: "list" });
		expect(JSON.stringify(earlyListing)).not.toContain("EARLYFOUNDER");
		await refund(runtime, "pi_founder");
		expect(
			(
				await getMembershipStatus({
					repositories: runtime.repositories,
					request: founder.buyer.request,
					now: later(6),
				})
			).foundingBadges,
		).toMatchObject([{ paymentStatus: "refunded" }]);
		expect(await founderPromotionCode(firstCheckout)).toBeUndefined();
	});
});
