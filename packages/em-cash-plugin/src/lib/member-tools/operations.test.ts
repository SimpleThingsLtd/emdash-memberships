import { afterEach, describe, expect, it, vi } from "vitest";
import { createCountedTestRepositories } from "../test-utils.js";
import { sha256Hex } from "../rate-limit.js";
import { createEmCashNativePlugin } from "../services/plugin.js";
import { importWithdrawal, memberWithdrawal } from "../services/mailchimp.js";
import { EM_CASH_SESSION_COOKIE } from "../types.js";
import { readOfferConsent, saveMembershipOfferPreference } from "../repositories/lifecycle-delivery.js";
import { deliverMemberEvents, MAX_ATTEMPTS } from "./delivery.js";
import { eventEnvelope, recordMemberEvent } from "./events.js";

function fixture() {
	const { storage, kv, repositories } = createCountedTestRepositories();
	const routes = createEmCashNativePlugin().routes!;
	const user = { id: "local-admin", role: 50 };
	const ctx = { storage, kv, user, log: { info: vi.fn() }, request: new Request("https://example.org/account") };
	const call = async (name: string, input: object, other: object = {}) => routes[name]!.handler({ ...ctx, input, ...other } as never) as Promise<any>;
	const op = (input: object) => call("member-operations", input);
	return { storage, kv, repositories, call, op };
}

afterEach(() => vi.unstubAllEnvs());

describe("operator and reader permissions", () => {
	it("stacks distinct keyed complimentary requests, exposes their audit history and refuses an erased replay", async () => {
		const f = fixture(), email = "comp@example.org";
		await f.repositories.rules.create({ id: "comp-plan", model: "subscription", scopeType: "site", scopeKey: "default",
			priceUsd: 10, interval: "month", previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01" });
		const command = { action: "comp-time", email, plan: "comp-plan", days: 7, reason: "Partner referral", operation: "referral:1" };
		const [first, repeat, second] = await Promise.all([f.op(command), f.op(command), f.op({ ...command, operation: "referral:2" })]);
		expect(first.grant.id).toBe(repeat.grant.id);
		expect(first.grant.id).not.toBe(second.grant.id);
		const sorted = [first.grant, second.grant].sort((a, b) => a.startsAt.localeCompare(b.startsAt));
		expect(sorted[0].expiresAt).toBe(sorted[1].startsAt);
		const history = await f.op({ action: "history", email });
		expect(history.access).toEqual(expect.arrayContaining([
			expect.objectContaining({ compTime: true, status: "active", reason: "Partner referral", grantedBy: "local-admin" }),
			expect.objectContaining({ compTime: true, status: "scheduled", reason: "Partner referral", grantedBy: "local-admin" }),
		]));
		expect((await f.storage.member_events.query({ where: { type: "member.granted" }, limit: 10 })).items).toHaveLength(2);
		await f.op({ action: "erase", email, confirmation: email, operation: crypto.randomUUID() });
		await expect(f.op(command)).rejects.toMatchObject({ status: 409 });
		expect(await f.repositories.entitlements.listGrants()).toEqual([]);
	});
	it("redacts queued membership notices and withdraws offers, after any in-flight delivery finishes", async () => {
		const f = fixture(), email = "gift@example.org";
		await f.repositories.readers.recordVerifiedFree(email, new Date());
		await saveMembershipOfferPreference(f.kv, email, true);
		const job = { kind: "member.gift_received" as const, attempts: 1, state: "sending" as const, dueAt: "2099-01-01",
			source: { type: "notice" as const, recipient: email, personalMessage: "private gift text", planName: "Supporter" } };
		await f.repositories.lifecycleJobs.put("notice", job);
		const erase = { action: "erase", email, confirmation: email, operation: crypto.randomUUID() };
		await expect(f.op(erase)).rejects.toMatchObject({ status: 409 });
		await f.repositories.lifecycleJobs.put("notice", { ...job, state: "pending" });
		for (let i = 0; i < 105; i++) await f.repositories.lifecycleJobs.put("extra-" + i, { ...job, state: "pending" });
		await f.repositories.lifecycleJobs.put("other", { ...job, state: "pending", source: { ...job.source, recipient: "other@example.org" } });
		await f.op(erase);
		expect(await f.repositories.lifecycleJobs.get("notice")).toMatchObject({ state: "finished" });
		expect(await f.repositories.lifecycleJobs.get("notice")).not.toHaveProperty("source");
		expect(await f.repositories.lifecycleJobs.get("other")).toMatchObject({ state: "pending" });
		expect(await f.repositories.lifecycleJobs.count({ state: "pending" })).toBe(1);
		expect((await readOfferConsent(f.kv, email))?.enabled).toBe(false);
	});

	it("prevents anonymous, editor or reader tokens from running operator actions or learning profile answers", async () => {
		const f = fixture();
		for (const name of ["member-import", "members-export", "member-lookup", "member-operations"]) {
			for (const user of [undefined, { role: 40, id: "editor" }, { role: 10, id: "reader" }]) {
				await expect(f.call(name, {}, { user })).rejects.toMatchObject({ status: 403 });
			}
		}
		const qs = [
			{ key: "language", label: "Language", type: "select", required: true, atSignup: true, options: ["English", "French"] },
			{ key: "topics", label: "Topics", type: "multiselect", required: false, atSignup: false, options: ["Food", "Film"] },
		];
		await f.op({ action: "questions", questions: qs, revision: null });
		await expect(f.op({ action: "questions", questions: [], revision: null })).rejects.toMatchObject({ status: 409 });
		const signup = await f.call("member-profile", { action: "read" });
		expect(signup.questions).toHaveLength(1);
		const verified = async (subjects: Array<{ subjectId: string; subjectType: "member" | "user" }>) => {
			const { token } = await f.repositories.sessions.create({ subjects, expiresAt: null });
			return { request: new Request("https://example.org", { headers: { cookie: EM_CASH_SESSION_COOKIE + "=" + token } }) };
		};
		const alice = await verified([{ subjectId: "member:alice@example.org", subjectType: "member" }]);
		const bob = await verified([{ subjectId: "member:bob@example.org", subjectType: "member" }]);
		const payer = await verified([{ subjectId: "stripe:cus_bob", subjectType: "user" }]);
		const set = { action: "save", values: { language: "French", topics: ["Film"] }, revision: signup.revision };
		await expect(f.call("member-profile", set, payer)).rejects.toMatchObject({ status: 403 });
		await expect(f.call("member-profile", { ...set, values: { language: "Other" } }, alice)).rejects.toMatchObject({ status: 400 });
		expect((await f.call("member-profile", { ...set, email: "bob@example.org" }, alice)).answers).toEqual(set.values);
		expect((await f.call("member-profile", { action: "read" }, bob)).answers).toEqual({});
	});

	it("removes one private note idempotently, retaining the original removal actor and time", async () => {
		const f = fixture(), email = "notes@example.org", other = "other@example.org";
		await f.repositories.readers.recordVerifiedFree(email, new Date("2020-01-01"));
		await f.repositories.readers.recordVerifiedFree(other, new Date("2020-01-01"));
		const add = { action: "note", email, operation: crypto.randomUUID(), body: "Private text to remove" };
		const save = { action: "note", email, operation: crypto.randomUUID(), body: "Keep this note" };
		// A lost command receipt leaves a persisted note and its audit event.
		const originalSet = f.kv.set.bind(f.kv);
		const interrupted = vi.spyOn(f.kv, "set").mockImplementation(async (key, value, options) => {
			if (key.startsWith("member-tools:command:") && typeof value === "object" && value && "result" in value) throw new Error("Receipt interrupted");
			return originalSet(key, value, options);
		});
		await expect(f.op(add)).rejects.toThrow("Receipt interrupted");
		interrupted.mockRestore();
		await f.op(save);
		const legacyId = await sha256Hex("legacy-note");
		await f.storage.member_notes.put(legacyId, { id: legacyId, memberId: await sha256Hex(other), actor: "previous-admin", createdAt: "2025-01-01", body: "Legacy note" });
		const noteId = (await f.op({ action: "history", email })).notes.find((n: { body: string }) => n.body === add.body).id;
		const remove = { action: "remove-note", email, id: noteId, operation: crypto.randomUUID() };
		await expect(f.op({ ...remove, email: other })).rejects.toMatchObject({ status: 404 });
		await expect(f.call("member-operations", remove, { user: { role: 40, id: "editor" } })).rejects.toMatchObject({ status: 403 });
		await expect(f.call("member-operations", remove, { user: { role: 10, id: "reader" } })).rejects.toMatchObject({ status: 403 });
		const originalDelete = f.storage.member_notes.compareAndDelete.bind(f.storage.member_notes);
		const failed = vi.spyOn(f.storage.member_notes, "compareAndDelete").mockImplementationOnce(async () => { throw new Error("Delete interrupted"); });
		await expect(f.op(remove)).rejects.toThrow("Delete interrupted");
		failed.mockRestore();
		// Simulate a lost response after a deletion. The durable removal receipt
		// must supply the audit metadata after retry.
		vi.spyOn(f.storage.member_notes, "compareAndDelete").mockImplementationOnce(async (id, revision) => {
			await originalDelete(id, revision);
			throw new Error("Delete response lost");
		});
		await expect(f.op(remove)).rejects.toThrow("Delete response lost");
		await f.op(remove);
		await f.op(remove);
		await f.op({ ...remove, operation: crypto.randomUUID() });
		await f.op(add);
		const history = await f.op({ action: "history", email });
		expect(history.notes.map((n: { body: string }) => n.body)).toEqual([save.body]);
		const removals = history.events.rows.filter((e: { type: string }) => e.type === "member.note_removed");
		expect(removals).toHaveLength(1);
		expect(removals[0]).toMatchObject({ actor: "local-admin", occurredAt: expect.any(String) });
		expect(JSON.stringify(removals)).not.toContain(add.body);
		expect((await f.storage.member_notes.get(legacyId))?.body).toBe("Legacy note");
		await f.op({ action: "remove-note", email: other, id: legacyId, operation: crypto.randomUUID() });
		expect(await f.storage.member_notes.get(legacyId)).toBeNull();
	});

	it("revokes all old and new sessions and links, preserves unrelated readers, and erases private fields only after billing checks", async () => {
		const f = fixture(), email = "reader@example.org";
		await f.repositories.readers.recordVerifiedFree(email, new Date("2020-01-01"));
		await f.repositories.readers.recordVerifiedFree("else@example.org", new Date("2020-01-01"));
		await f.kv.set("session:old", { subjectType: "member", subjectId: "member:" + email });
		await f.kv.set("session:else", { subjectType: "member", subjectId: "member:else@example.org" });
		await f.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
		await f.kv.set("signin:token:synthetic", { emailKey: email });
		const signout = { action: "signout", email, operation: crypto.randomUUID() };
		await f.op(signout);
		expect((await f.kv.list("session:")).map((e) => e.key)).toEqual(["session:else"]);
		expect(await f.kv.list("signin:token:")).toEqual([]);
		const note = { action: "note", email, body: "private details", operation: crypto.randomUUID() };
		await f.op(note); await f.op(note);
		await importWithdrawal(f.kv, email);
		await f.storage.subscriptions.put("sub_billing", { id: "sub_billing", email, status: "unpaid" } as never);
		const erase = { action: "erase", email, confirmation: email, operation: crypto.randomUUID() };
		await expect(f.op(erase)).rejects.toMatchObject({ status: 409 });
		expect(await f.storage.member_notes.count()).toBe(1);
		await f.storage.subscriptions.delete("sub_billing");
		await f.op(erase); await f.op(erase);
		expect(await f.storage.member_notes.count()).toBe(0);
		expect(await f.repositories.readers.listByEmailKey(email)).toEqual([]);
		expect(await memberWithdrawal(f.kv, email)).toBe(true);
		expect(JSON.stringify(await f.kv.list())).not.toContain(email);
		expect(JSON.stringify(await f.storage.member_events.query())).not.toContain("private details");
		expect((await f.kv.list("session:")).map((e) => e.key)).toEqual(["session:else"]);
		// An entirely new registration must survive a retry of the former account's commands.
		const newcomer = await f.repositories.readers.recordVerifiedFree(email, new Date());
		const session = await f.repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
		await f.op(signout); await f.op(note); await f.op(erase);
		expect(await f.repositories.sessions.get(session.token)).toBeTruthy();
		expect(await f.storage.readers.get(newcomer.id)).toBeTruthy();
		expect(await f.storage.member_notes.count()).toBe(0);
	});
});

describe("signed member events", () => {
	it("delivers an immutable signed body and ID across racing drains, retries, bounded failure and explicit replay", async () => {
		vi.stubEnv("EM_CASH_MEMBER_WEBHOOK_URL", "https://events.example.org/members");
		const secret = "synthetic-webhook-key-for-local-test-only";
		vi.stubEnv("EM_CASH_MEMBER_WEBHOOK_SECRET", secret);
		const f = fixture(), store = f.storage.member_events, t = new Date("2026-12-01T10:00:00Z");
		const input = { type: "member.created" as const, email: "reader@example.org", occurrence: "join", at: t.toISOString() };
		const [id, duplicate] = await Promise.all([recordMemberEvent(store, input), recordMemberEvent(store, input)]);
		expect(id).toBe(duplicate); expect(await store.count()).toBe(1);
		const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => new Response(null, { status: 503 }));
		await Promise.all([deliverMemberEvents(store, f.kv, t, send), deliverMemberEvents(store, f.kv, t, send)]);
		expect(send).toHaveBeenCalledTimes(1);
		const originalBody = send.mock.calls[0]![1]!.body;
		const receiverKey = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
		for (let i = 1; i <= MAX_ATTEMPTS; i++) await deliverMemberEvents(store, f.kv, new Date(+t + i * 3600_000), send);
		expect(send).toHaveBeenCalledTimes(MAX_ATTEMPTS);
		for (const [, request] of send.mock.calls) {
			expect(request?.body).toBe(originalBody); expect(request?.redirect).toBe("manual");
			const headers = new Headers(request?.headers);
			expect(headers.get("Memberships-Delivery")).toBe(id);
			const [time, mac] = headers.get("Memberships-Signature")!.split(",");
			expect(await crypto.subtle.verify("HMAC", receiverKey, Uint8Array.from(Buffer.from(mac!.slice(3), "hex")),
				new TextEncoder().encode([time!.slice(2), id, request?.body].join(".")))).toBe(true);
		}
		expect(await store.get(id)).toMatchObject({ delivery: "failed", attempts: MAX_ATTEMPTS, memberId: await sha256Hex(input.email) });
		await f.op({ action: "redeliver", id });
		send.mockImplementation(async () => new Response(null, { status: 204 }));
		await deliverMemberEvents(store, f.kv, new Date(Date.now() + 1000), send);
		expect(await store.get(id)).toMatchObject({ delivery: "delivered", attempts: 1 });
		expect(send.mock.calls.at(-1)?.[1]?.body).toBe(originalBody);
		expect(JSON.stringify(eventEnvelope((await store.get(id))!))).not.toContain(input.email);
	});

	it("keeps a queued event at its original destination and honours the administrator's type filter", async () => {
		vi.stubEnv("EM_CASH_MEMBER_WEBHOOK_URL", "https://one.example.org/hook");
		vi.stubEnv("EM_CASH_MEMBER_WEBHOOK_SECRET", "synthetic-webhook-key-for-local-test-only");
		const f = fixture(), store = f.storage.member_events;
		const id = await recordMemberEvent(store, { type: "purchase.completed", occurrence: "first" });
		vi.stubEnv("EM_CASH_MEMBER_WEBHOOK_URL", "https://two.example.org/hook");
		await f.op({ action: "webhook", enabled: true, types: ["member.created"], revision: null });
		const second = await recordMemberEvent(store, { type: "purchase.completed", occurrence: "second" });
		const send = vi.fn();
		await deliverMemberEvents(store, f.kv, new Date(Date.now() + 1000), send);
		expect(send).not.toHaveBeenCalled();
		expect((await store.get(id))?.delivery).toBe("off"); expect((await store.get(second))?.delivery).toBe("off");
	});
});

describe("suspending and resuming a grant from Member tools", () => {
	async function fixtureWithGrant() {
		const f = fixture(), email = "member@example.org";
		await f.repositories.rules.create({
			id: "comp-plan", model: "subscription", scopeType: "site", scopeKey: "default", priceUsd: 10, interval: "month",
			previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		const { grantMembership } = await import("../services/grants.js");
		const grant = await grantMembership({ repositories: f.repositories, email, ruleId: "comp-plan", grantedBy: "local-admin" });
		if (!grant.ok) throw new Error("setup failed");
		return { ...f, email, grantId: grant.record.id };
	}

	it("suspends and resumes, requires an administrator, and only a matching member's grant", async () => {
		const f = await fixtureWithGrant();

		await expect(
			f.call("member-operations", { action: "suspend", email: f.email, id: f.grantId }, { user: { id: "editor", role: 40 } }),
		).rejects.toThrow(/administrator/);
		await expect(
			f.op({ action: "suspend", email: "someone-else@example.org", id: f.grantId }),
		).rejects.toMatchObject({ status: 404 });

		const suspended = await f.op({ action: "suspend", email: f.email, id: f.grantId });
		expect(suspended).toEqual({ suspended: true });
		expect(await f.repositories.entitlements.get(f.grantId)).toMatchObject({ suspendedAt: expect.any(String), suspendedBy: "local-admin" });

		// Idempotent under a double click.
		await expect(f.op({ action: "suspend", email: f.email, id: f.grantId })).resolves.toEqual({ suspended: true });

		const resumed = await f.op({ action: "resume", email: f.email, id: f.grantId });
		expect(resumed).toEqual({ resumed: true });
		expect(await f.repositories.entitlements.get(f.grantId)).toMatchObject({ suspendedAt: null, suspendedBy: null });
	});

	it("reports the suspension in the member's access history", async () => {
		const f = await fixtureWithGrant();
		await f.op({ action: "suspend", email: f.email, id: f.grantId });
		const history = await f.op({ action: "history", email: f.email });
		expect(history.access).toEqual(expect.arrayContaining([expect.objectContaining({ id: f.grantId, status: "suspended" })]));
	});
});
