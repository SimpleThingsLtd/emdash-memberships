import { sha256Hex } from "../rate-limit.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { validateBlocks } from "@emdash-cms/blocks";
import { createTestConfig, createTestRepositories, InMemoryKv } from "../test-utils.js";
import type { AdminInteraction, SessionSubject, SubscriptionRecord } from "../types.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { lifecycleAdminPage } from "./lifecycle-admin.js";
import { membershipOfferPreference, queueMembershipNotice, queueSubscriptionLifecycle, readerOfferPreference, runLifecycleDeliveries, saveMembershipOfferPreference } from "./lifecycle-delivery.js";
import { sendMembershipEmails } from "./membership-emails.js";

const origin = "https://membership.example.test";
const email = "reader@example.test";
const now = new Date("2026-12-01T10:00:00Z");
const later = (days: number) => new Date(+now + days * 86_400_000);
const ended: SubscriptionRecord = {
	id: "sub_1", email, verifiedCheckoutEmail: email, stripeCustomerId: "cus_1", ruleId: "plan", ruleScopeType: "site", ruleScopeKey: "default",
	status: "canceled", currentPeriodEnd: now.toISOString(), paidThrough: now.toISOString(), cancelAtPeriodEnd: false, endedAt: now.toISOString(),
	createdAt: later(-30).toISOString(), updatedAt: now.toISOString(), interval: "month", currency: "gbp", priceUsd: 5,
};

function fixture() {
	const kv = new InMemoryKv();
	const repositories = createTestRepositories({ kv });
	const config = createTestConfig({ publicSiteUrl: origin });
	const send = vi.fn(async (_input: { to: string; subject: string; text: string; html?: string }) => {});
	return { kv, repositories, config, runtime: { sender: { send }, siteName: "Example Press" }, now, send };
}

function notice(f: ReturnType<typeof fixture>, eventId = "event-one") {
	return queueMembershipNotice({ ...f, kind: "member.gift_received", eventId, recipient: email, planName: "Example", actionPath: "/account/gift?claim=example", personalMessage: "Enjoy <this>!", redeemBy: later(15).toISOString() });
}

async function scheduleWinBack(f: ReturnType<typeof fixture>, optIn = true) {
	await f.repositories.subscriptions.upsert(ended);
	if (optIn) await saveMembershipOfferPreference(f.kv, email, true);
	await queueSubscriptionLifecycle({
		...f, record: ended, snapshot: { customerId: ended.stripeCustomerId } as StripeSubscriptionSnapshot,
		trialEnding: false,
	});
}

async function preferenceRequest(f: ReturnType<typeof fixture>, subjects: SessionSubject[], enabled?: boolean, method = "POST", requestOrigin = origin) {
	const session = await f.repositories.sessions.create({ subjects, expiresAt: null });
	const request = new Request(origin + "/account", { method, headers: { origin: requestOrigin, cookie: "em_cash_session=" + session.token } });
	return readerOfferPreference(f.repositories, f.kv, request, enabled);
}

describe("membership email controls", () => {
	it("reads the current Stripe connection once per due batch and never on an empty poll", async () => {
		const f = fixture();
		const config = vi.fn(async () => f.config);
		await runLifecycleDeliveries({ ...f, config });
		expect(config).not.toHaveBeenCalled();
		// Simulate a request that ended before either deferred delivery ran.
		const interrupted = { ...f, runtime: { ...f.runtime, defer: vi.fn() } };
		await notice(interrupted);
		await notice(interrupted, "event-two");
		expect(interrupted.runtime.defer).toHaveBeenCalledTimes(2);
		expect(f.send).not.toHaveBeenCalled();
		await runLifecycleDeliveries({ ...f, config });
		expect(config).toHaveBeenCalledTimes(1);
		expect(f.send).toHaveBeenCalledTimes(2);
		await runLifecycleDeliveries({ ...f, config });
		expect(config).toHaveBeenCalledTimes(1);
	});

	it("requires an administrator and binds test sends to the caller, including a rendered plain-text preview", async () => {
		const f = fixture();
		const ctx = {
			user: { role: 50, email: "editor@example.test" }, email: f.runtime.sender, site: { name: "Example Press" },
		} as Parameters<typeof lifecycleAdminPage>[0];
		const page = (interaction: AdminInteraction) => lifecycleAdminPage(ctx, interaction, f.config, f.repositories.membershipEmails);
		const edit = (operation: string, extra: Record<string, unknown> = {}) => page({
			type: "form_submit", action_id: "lifecycle_edit:member.joined:en:-",
			values: { subject: "News from {{site}}", body: "<b>From {{plan}}</b>", operation, to: "other@example.test", ...extra },
		});
		await expect(lifecycleAdminPage({ ...ctx, user: { ...ctx.user!, role: 40 } }, { type: "page_load" }, f.config, f.repositories.membershipEmails)).rejects.toMatchObject({ status: 403 });
		const preview = await edit("preview");
		expect(validateBlocks(preview.blocks)).toEqual({ valid: true, errors: [] });
		expect(JSON.stringify(preview.blocks)).toContain("<b>From Example membership</b>");
		expect(f.send).not.toHaveBeenCalled();
		expect((await edit("test")).toast?.type).toBe("success");
		expect(f.send.mock.calls[0]![0]).toMatchObject({ to: "editor@example.test", subject: "[Test] News from Example Press" });
		expect(f.send.mock.calls[0]![0].html).toContain("&lt;b&gt;From Example membership&lt;/b&gt;");
		for (const values of [{ subject: "Hello\nCc: another" }, { body: "{{member_name}}" }, { body: "A".repeat(4001) }]) {
			expect((await edit("save", values)).toast?.type).toBe("error");
		}
		expect((await edit("save")).toast?.type).toBe("success");
		expect((await edit("reset")).toast?.type).toBe("error");
		const rev = (await f.repositories.membershipEmails.template("member.joined"))!.revision;
		await sendMembershipEmails({
			...f, occurrences: [{ event: "joined", subscriptionId: ended.id, occurrence: "join", date: now.toISOString(), trial: false,
				endReason: null, record: ended, memberEmail: email, memberName: "Untrusted checkout name" }],
		});
		expect(f.send.mock.calls[1]![0]).toMatchObject({ to: email, subject: "News from Example Press" });
		expect(f.send.mock.calls[1]![0].text).not.toContain("Untrusted");
		expect((await page({ type: "form_submit", action_id: "lifecycle_edit:member.joined:en:" + rev, values: { operation: "reset" } })).toast?.type).toBe("success");
		const history = await f.repositories.membershipEmails.history();
		expect(history).toHaveLength(2);
		expect(await f.repositories.membershipEmails.memberHistory(await sha256Hex(email))).toEqual([history[0]]);
		expect(await f.repositories.membershipEmails.memberHistory(await sha256Hex("editor@example.test"))).toEqual([]);
		expect(history[1]).toMatchObject({ test: true, status: "accepted" });
		expect(JSON.stringify(history)).not.toMatch(/@|Example Press|Untrusted/);
	});

	it("edits a locale's wording separately from English, and an unedited locale renders the shipped translation", async () => {
		const f = fixture();
		const ctx = {
			user: { role: 50, email: "editor@example.test" }, email: f.runtime.sender, site: { name: "Example Press" },
		} as Parameters<typeof lifecycleAdminPage>[0];
		const page = (interaction: AdminInteraction) => lifecycleAdminPage(ctx, interaction, f.config, f.repositories.membershipEmails);

		// Opening the picker for French shows the shipped French wording, not English.
		const opened = await page({ type: "form_submit", action_id: "lifecycle_choose", values: { kind: "member.joined", locale: "fr" } });
		expect(JSON.stringify(opened.blocks)).toContain("Bienvenue sur");
		expect(JSON.stringify(opened.blocks)).not.toContain("Welcome to");

		// Saving a French-only override does not touch the English template.
		const saveFrench = await page({
			type: "form_submit", action_id: "lifecycle_edit:member.joined:fr:-",
			values: { subject: "Bonjour de {{site}}", body: "Merci {{plan}}", operation: "save" },
		});
		expect(saveFrench.toast?.type).toBe("success");
		expect(await f.repositories.membershipEmails.template("member.joined")).toBeNull();
		expect((await f.repositories.membershipEmails.template("member.joined", "fr"))!.value).toEqual({
			subject: "Bonjour de {{site}}", body: "Merci {{plan}}",
		});

		// English is unaffected, and still renders the built-in wording.
		const english = await page({ type: "form_submit", action_id: "lifecycle_choose", values: { kind: "member.joined", locale: "en" } });
		expect(JSON.stringify(english.blocks)).toContain("Welcome to Example Press");
		expect(JSON.stringify(english.blocks)).not.toContain("Bonjour de");
	});

	it("requires one verified mailbox and a same-origin POST to change the independent offers preference", async () => {
		const f = fixture();
		const subject: SessionSubject = { subjectType: "member", subjectId: "member:" + email };
		expect(await membershipOfferPreference(f.kv, email)).toEqual({ enabled: false });
		expect(await preferenceRequest(f, [{ subjectType: "user", subjectId: "stripe:cus_1" }], true)).toEqual({ available: false, enabled: false });
		expect(await preferenceRequest(f, [subject, { subjectType: "member", subjectId: "member:another@example.test" }], true)).toEqual({ available: false, enabled: false });
		await expect(preferenceRequest(f, [subject], true, "GET")).rejects.toMatchObject({ status: 403 });
		await expect(preferenceRequest(f, [subject], true, "POST", "https://other.example.test")).rejects.toMatchObject({ status: 403 });
		expect(await preferenceRequest(f, [subject], true)).toEqual({ available: true, enabled: true });
		expect(await preferenceRequest(f, [subject], false)).toEqual({ available: true, enabled: false });
		expect(await f.kv.list("mailchimp:")).toEqual([]);
	});
});

describe("scheduled membership email", () => {
	beforeEach(() => { vi.useFakeTimers({ toFake: ["Date"] }); vi.setSystemTime(now); });
	afterEach(() => { vi.useRealTimers(); });

	it("sends one invitation after seven days and keeps its preference link with publisher wording", async () => {
		const f = fixture();
		await f.repositories.membershipEmails.saveTemplate("member.win_back", null, { subject: "Come back", body: "Publisher message." });
		await scheduleWinBack(f);
		await scheduleWinBack(f);
		await runLifecycleDeliveries({ ...f, now: later(6) });
		expect(f.send).not.toHaveBeenCalled();
		await Promise.all([runLifecycleDeliveries({ ...f, now: later(7) }), runLifecycleDeliveries({ ...f, now: later(7) })]);
		await runLifecycleDeliveries({ ...f, now: later(8) });
		expect(f.send).toHaveBeenCalledTimes(1);
		expect(f.send.mock.calls[0]![0]).toMatchObject({ to: email, subject: "Come back" });
		expect(f.send.mock.calls[0]![0].text).toContain("change your membership offer email preference");
		expect(await f.repositories.membershipEmails.history()).toMatchObject([{ kind: "member.win_back", status: "accepted" }]);
	});

	it("renders a scheduled reminder in the locale tied to this subscription's own reader record, not a newer, unrelated record for the same address", async () => {
		const f = fixture();
		await f.repositories.membershipEmails.saveTemplate("member.win_back", null, { subject: "Revenez", body: "Message." }, "fr");
		// The subscription this reminder is about belongs to cus_1; its reader
		// record is given a locale.
		await f.repositories.readers.recordPurchase({ email, stripeCustomerId: "cus_1", wallet: null, amountUsd: 5 });
		await f.repositories.readers.recordLocale(email, "fr");
		// A later, unrelated purchase under a different card (decision 18: the
		// same address can hold more than one reader record) creates a newer
		// record for the same address, with no locale of its own.
		await f.repositories.readers.recordPurchase({ email, stripeCustomerId: "cus_2", wallet: null, amountUsd: 5 });
		await scheduleWinBack(f);
		await runLifecycleDeliveries({ ...f, now: later(8) });
		expect(f.send).toHaveBeenCalledTimes(1);
		// Picking the newest record for the address (cus_2, no locale) would
		// have rendered in English instead.
		expect(f.send.mock.calls[0]![0]).toMatchObject({ to: email, subject: "Revenez" });
	});

	it("renders a plan-approval notice in the reader's own locale, with the shipped French default when no override is saved", async () => {
		const f = fixture();
		await f.repositories.readers.recordPurchase({ email, stripeCustomerId: "cus_approved", wallet: null, amountUsd: 0 });
		await f.repositories.readers.recordLocale(email, "fr");
		await queueMembershipNotice({
			...f, kind: "member.plan_approved", eventId: "plan-request-1", recipient: email,
			planName: "Example", actionPath: "/membership",
		});
		await runLifecycleDeliveries({ ...f, now: later(1) });
		expect(f.send).toHaveBeenCalledTimes(1);
		expect(f.send.mock.calls[0]![0]).toMatchObject({
			to: email,
			subject: "Votre candidature pour Example sur Example Press a été approuvée",
		});
		expect(f.send.mock.calls[0]![0].text).toContain("rejoindre depuis la page d’adhésion");
		expect(await f.repositories.membershipEmails.history()).toMatchObject([{ kind: "member.plan_approved", status: "accepted" }]);
	});

	it.each(["no consent", "withdrawn", "withdrawn and enabled again", "rejoined", "independent grant"])("suppresses the invitation for %s", async (scenario) => {
		const f = fixture();
		await scheduleWinBack(f, scenario !== "no consent");
		if (scenario.startsWith("withdrawn")) await saveMembershipOfferPreference(f.kv, email, false);
		if (scenario.endsWith("again")) await saveMembershipOfferPreference(f.kv, email, true);
		if (scenario === "rejoined") await f.repositories.subscriptions.upsert({ ...ended, id: "sub_2", status: "active", endedAt: null });
		if (scenario === "independent grant") {
			await f.repositories.entitlements.create({
				subjectType: "member", subjectId: "member:" + email, contentId: "*", ruleId: "gift", ruleScopeType: "site", ruleScopeKey: "default",
				ruleModel: "subscription", accessType: "subscription", source: "grant", status: "active", createdAt: now.toISOString(), expiresAt: null, amountUsd: 0, paymentRef: "provider-verified",
			});
		}
		await runLifecycleDeliveries({ ...f, now: later(8) });
		expect(f.send).not.toHaveBeenCalled();
	});

	describe("access-ending reminder", () => {
		const live: SubscriptionRecord = {
			id: "sub_live", email, verifiedCheckoutEmail: email, stripeCustomerId: "cus_live", ruleId: "plan",
			ruleScopeType: "site", ruleScopeKey: "default", status: "active", currentPeriodEnd: later(10).toISOString(),
			paidThrough: later(10).toISOString(), cancelAtPeriodEnd: true, endedAt: null,
			createdAt: later(-20).toISOString(), updatedAt: now.toISOString(), interval: "month", currency: "gbp", priceUsd: 5,
		};

		function enabledConfig(f: ReturnType<typeof fixture>) {
			f.config.membershipEmails.enabled["member.access_ending"] = true;
			// Left at its nonzero default (3) on purpose: the renewal-retry grace
			// (decision 9) must never leak into this reminder's date, because a
			// subscription set to cancel at period end will never renew.
			expect(f.config.subscriptionGraceDays).toBeGreaterThan(0);
			return f;
		}

		async function scheduleAccessEnding(f: ReturnType<typeof fixture>, record: SubscriptionRecord = live) {
			await f.repositories.subscriptions.upsert(record);
			await queueSubscriptionLifecycle({
				...f, record, snapshot: { customerId: record.stripeCustomerId } as StripeSubscriptionSnapshot,
				trialEnding: false,
			});
		}

		it("is off by default: nothing is scheduled even for a subscription set to cancel at period end", async () => {
			const f = fixture();
			await scheduleAccessEnding(f);
			await runLifecycleDeliveries({ ...f, now: later(7) });
			expect(f.send).not.toHaveBeenCalled();
			expect((await f.repositories.lifecycleJobs.query()).items).toEqual([]);
		});

		it("sends once, accessEndingDays before access ends, with no Stripe call", async () => {
			const f = enabledConfig(fixture());
			const fetchSpy = vi.spyOn(globalThis, "fetch");
			try {
				await scheduleAccessEnding(f);
				await scheduleAccessEnding(f); // Two webhooks scheduling the same cancellation queue it once.
				await runLifecycleDeliveries({ ...f, now: later(6) });
				expect(f.send).not.toHaveBeenCalled();
				await Promise.all([runLifecycleDeliveries({ ...f, now: later(7) }), runLifecycleDeliveries({ ...f, now: later(7) })]);
				await runLifecycleDeliveries({ ...f, now: later(8) });
				expect(f.send).toHaveBeenCalledTimes(1);
				expect(f.send.mock.calls[0]![0]).toMatchObject({ to: email, subject: "Your access to Example Press ends on 11 December 2026" });
				expect(await f.repositories.membershipEmails.history()).toMatchObject([{ kind: "member.access_ending", status: "accepted" }]);
			} finally {
				expect(fetchSpy).not.toHaveBeenCalled();
				fetchSpy.mockRestore();
			}
		});

		it("is not sent if the reader resumes before the reminder is due", async () => {
			const f = enabledConfig(fixture());
			await scheduleAccessEnding(f);
			await f.repositories.subscriptions.upsert({ ...live, cancelAtPeriodEnd: false, updatedAt: later(1).toISOString() });
			await runLifecycleDeliveries({ ...f, now: later(8) });
			expect(f.send).not.toHaveBeenCalled();
			expect(await f.repositories.membershipEmails.history()).toMatchObject([{ kind: "member.access_ending", status: "skipped" }]);
		});

		it("is not sent if the subscription is cancelled outright (no scheduled end to remind about)", async () => {
			const f = enabledConfig(fixture());
			await scheduleAccessEnding(f);
			await f.repositories.subscriptions.upsert({ ...live, status: "canceled", endedAt: later(1).toISOString(), updatedAt: later(1).toISOString() });
			await runLifecycleDeliveries({ ...f, now: later(8) });
			expect(f.send).not.toHaveBeenCalled();
		});

		it("is not sent if the cancellation date changes before the reminder is due", async () => {
			const f = enabledConfig(fixture());
			await scheduleAccessEnding(f);
			await f.repositories.subscriptions.upsert({
				...live, currentPeriodEnd: later(20).toISOString(), paidThrough: later(20).toISOString(), updatedAt: later(1).toISOString(),
			});
			await runLifecycleDeliveries({ ...f, now: later(8) });
			expect(f.send).not.toHaveBeenCalled();
		});
	});

	it("retries a known refusal once due and scrubs gift addresses and claim links from completed records", async () => {
		const f = fixture();
		f.send.mockRejectedValueOnce(Object.assign(new Error("provider details"), { status: 429 }));
		await Promise.all([notice(f), notice(f)]);
		expect(f.send).toHaveBeenCalledTimes(1);
		await runLifecycleDeliveries({ ...f, now: new Date(+now + 5 * 60_000 - 1) });
		expect(f.send).toHaveBeenCalledTimes(1);
		await Promise.all([runLifecycleDeliveries({ ...f, now: later(1) }), runLifecycleDeliveries({ ...f, now: later(1) })]);
		await notice(f);
		expect(f.send).toHaveBeenCalledTimes(2);
		expect(f.send.mock.calls[1]![0].html).toContain(origin + "/account/gift?claim=example");
		expect(f.send.mock.calls[1]![0].html).toContain("Enjoy &lt;this&gt;!");
		expect(f.send.mock.calls[1]![0].text).toContain("Redeem by 16 December 2026.");
		const history = await f.repositories.membershipEmails.history();
		expect(history.map((entry) => entry.status)).toEqual(["accepted", "retry"]);
		const stored = await f.repositories.lifecycleJobs.query();
		expect(JSON.stringify([history, stored])).not.toMatch(/reader@example|claim=example|provider details/);
	});

	it("preserves uncertainty after a provider timeout or interrupted send and bounds known-rejection retries", async () => {
		const f = fixture();
		f.send.mockRejectedValueOnce(new Error("possibly sent"));
		await notice(f);
		await runLifecycleDeliveries({ ...f, now: later(1) });
		expect(f.send).toHaveBeenCalledTimes(1);
		expect((await f.repositories.membershipEmails.history())[0]?.status).toBe("unconfirmed");
		f.send.mockRejectedValue(Object.assign(new Error("unavailable"), { statusCode: 429 }));
		await notice(f, "event-two");
		for (let day = 1; day < 9; day++) await runLifecycleDeliveries({ ...f, now: later(day) });
		expect(f.send).toHaveBeenCalledTimes(6);
		expect((await f.repositories.membershipEmails.history())[0]?.status).toBe("failed");
		await f.repositories.lifecycleJobs.put("interrupted", {
			kind: "member.team_changed", state: "sending", attempts: 1, dueAt: now.toISOString(), source: { type: "notice", recipient: email, planName: "Team" },
		});
		await runLifecycleDeliveries({ ...f, now: later(1) });
		expect(f.send).toHaveBeenCalledTimes(6);
		expect((await f.repositories.membershipEmails.history())[0]).toMatchObject({ kind: "member.team_changed", status: "unconfirmed" });
	});
});
