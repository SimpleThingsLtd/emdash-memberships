import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { revokeMemberSessions } from "../member-tools/session-revocation.js";
import { createCountedTestRepositories } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE } from "../types.js";
import { NOT_SIGNED_IN, SIGNED_OUT_OTHERS, currentSession } from "./reader-session.js";
import { signOutOtherSessions } from "./signout-others.js";

/*
 * "Sign out of my other devices" (the account page control).
 */

const NOW = new Date("2026-12-10T09:00:00.000Z");

function requestWithCookie(token?: string) {
	return new Request("https://example.com/account", {
		method: "POST",
		headers: token ? { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` } : {},
	});
}

describe("signing out of other devices", () => {
	// Sessions are created with the real clock; the revoke below skips
	// anything created after the cutoff it is given, so it is frozen at NOW.
	beforeEach(() => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("revokes an old cookie from another device while the current one keeps working", async () => {
		const { repositories, kv } = createCountedTestRepositories();
		const subjects = [{ subjectType: "user" as const, subjectId: "stripe:cus_1" }];
		const thisDevice = await repositories.sessions.create({ subjects, expiresAt: null });
		const otherDevice = await repositories.sessions.create({ subjects, expiresAt: null });

		const result = await signOutOtherSessions({
			repositories,
			kv,
			request: requestWithCookie(thisDevice.token),
			secureCookies: true,
			now: NOW,
		});

		expect(result).toMatchObject({ ok: true, message: SIGNED_OUT_OTHERS });
		expect(result.cookies).toHaveLength(1);
		const newCookie = result.cookies![0]!;
		expect(newCookie.name).toBe(EM_CASH_SESSION_COOKIE);
		expect(newCookie.value).not.toBe(thisDevice.token);

		// The original cookie for this browser, and the other device's, are
		// both gone now: the server rotated the token, it did not keep it.
		expect(await repositories.sessions.get(thisDevice.token)).toBeNull();
		expect(await repositories.sessions.get(otherDevice.token)).toBeNull();

		// The reissued cookie signs the same subjects back in.
		const reissued = await currentSession(repositories, requestWithCookie(newCookie.value), NOW);
		expect(reissued?.session.subjects).toEqual(subjects);
	});

	it("leaves an unrelated reader's session alone", async () => {
		const { repositories, kv } = createCountedTestRepositories();
		const mine = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_mine" }],
			expiresAt: null,
		});
		const someoneElse = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_other" }],
			expiresAt: null,
		});

		await signOutOtherSessions({ repositories, kv, request: requestWithCookie(mine.token), secureCookies: true, now: NOW });

		expect(await repositories.sessions.get(someoneElse.token)).not.toBeNull();
	});

	it("answers plainly when the browser is not signed in, and sets no cookie", async () => {
		const { repositories, kv } = createCountedTestRepositories();

		const result = await signOutOtherSessions({ repositories, kv, request: requestWithCookie(), secureCookies: true, now: NOW });

		expect(result).toEqual({ ok: false, message: NOT_SIGNED_IN });
	});

	it("also revokes an outstanding sign-in link for the same mailbox, but not another member's", async () => {
		const { repositories, kv } = createCountedTestRepositories();
		const mailbox = "reader@example.com";
		const subjects = [{ subjectType: "member" as const, subjectId: `member:${mailbox}` }];
		const thisDevice = await repositories.sessions.create({ subjects, expiresAt: null });
		await repositories.signInTokens.create("hash-mine", {
			emailKey: mailbox, createdAt: new Date(NOW.getTime() - 1000).toISOString(),
			expiresAt: new Date(NOW.getTime() + 60_000).toISOString(), returnPath: "/account", usedAt: null,
		});
		await repositories.signInTokens.create("hash-other", {
			emailKey: "someone-else@example.com", createdAt: new Date(NOW.getTime() - 1000).toISOString(),
			expiresAt: new Date(NOW.getTime() + 60_000).toISOString(), returnPath: "/account", usedAt: null,
		});

		await signOutOtherSessions({ repositories, kv, request: requestWithCookie(thisDevice.token), secureCookies: true, now: NOW });

		expect(await kv.list("signin:token:")).toMatchObject([
			expect.objectContaining({ key: expect.stringContaining("hash-other") }),
		]);
	});

	it("works again immediately on the reissued cookie, revoking nothing new the second time", async () => {
		const { repositories, kv } = createCountedTestRepositories();
		const subjects = [{ subjectType: "user" as const, subjectId: "stripe:cus_1" }];
		const thisDevice = await repositories.sessions.create({ subjects, expiresAt: null });

		const first = await signOutOtherSessions({ repositories, kv, request: requestWithCookie(thisDevice.token), secureCookies: true, now: NOW });
		const reissuedToken = first.cookies![0]!.value;
		const second = await signOutOtherSessions({
			repositories, kv, request: requestWithCookie(reissuedToken), secureCookies: true,
			now: new Date(NOW.getTime() + 1000),
		});

		expect(second.ok).toBe(true);
		expect(await currentSession(repositories, requestWithCookie(second.cookies![0]!.value), NOW)).not.toBeNull();
	});

	it("the reissued session survives a near-simultaneous second submission that revokes with the exact same cutoff", async () => {
		const { repositories, kv } = createCountedTestRepositories();
		const subjects = [{ subjectType: "user" as const, subjectId: "stripe:cus_1" }];
		const original = await repositories.sessions.create({ subjects, expiresAt: null });

		const result = await signOutOtherSessions({ repositories, kv, request: requestWithCookie(original.token), secureCookies: true, now: NOW });
		const reissuedToken = result.cookies![0]!.value;
		expect(await repositories.sessions.get(reissuedToken)).not.toBeNull();

		// A double-click, or a client retry on a dropped response, reading the
		// same original cookie and revoking with the identical instant --
		// never a later one, exactly what the first call just used -- must
		// not be able to sweep up the session the first call just reissued.
		await revokeMemberSessions(kv, "irrelevant", subjects.map((s) => s.subjectId), NOW.toISOString());

		expect(await repositories.sessions.get(reissuedToken)).not.toBeNull();
	});

	it("caps how often one account can trigger the full session scan, independent of the per-IP bucket", async () => {
		const { repositories, kv } = createCountedTestRepositories();
		const subjects = [{ subjectType: "user" as const, subjectId: "stripe:cus_1" }];
		let token = (await repositories.sessions.create({ subjects, expiresAt: null })).token;

		// Each call reissues a fresh cookie, so the next call must use it --
		// this is the same account calling repeatedly, as the finding
		// describes, not a fresh session each time.
		for (let i = 0; i < 5; i++) {
			const result = await signOutOtherSessions({
				repositories, kv, request: requestWithCookie(token), secureCookies: true,
				now: new Date(NOW.getTime() + i),
			});
			expect(result.ok).toBe(true);
			token = result.cookies![0]!.value;
		}

		await expect(
			signOutOtherSessions({ repositories, kv, request: requestWithCookie(token), secureCookies: true, now: new Date(NOW.getTime() + 5) }),
		).rejects.toMatchObject({ status: 429 });
	});
});
