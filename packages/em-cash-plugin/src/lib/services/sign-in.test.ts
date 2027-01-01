import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Sign-in by emailed link. Typing an email grants nothing; proving one does.
 * Email is mocked: a fake sender records what would have been mailed.
 */

const stripeMock = vi.hoisted(() => ({ finalizeStripeCheckoutSession: vi.fn() }));

vi.mock("../payments/stripe.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe.js")>()),
	finalizeStripeCheckoutSession: stripeMock.finalizeStripeCheckoutSession,
}));

import { InMemoryKv, createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import { configureEmCash, resolveEmCashConfig } from "../config.js";
import { DEFAULT_READER_SIGN_IN } from "../reader-signin-policy.js";
import {
	EM_CASH_SESSION_COOKIE,
	EM_CASH_SIGNIN_TOKEN_PARAM,
	type RuleRecord,
	type SignInRouteOutput,
} from "../types.js";
import { resolveAccess } from "./access.js";
import { handleCheckout } from "./checkout.js";
import {
	currentSession,
	SIGNED_OUT,
	SIGNIN_COMPLETED,
	SIGNIN_EMAIL_INVALID,
	SIGNIN_LINK_INVALID,
	SIGNIN_LINK_REQUESTED,
	SIGNIN_UNAVAILABLE,
} from "./reader-session.js";
import {
	buildSignInEmail,
	completeSignIn,
	requestSignInLink,
	SIGNIN_LINK_TTL_MS,
	signOut,
	type SignInEmailSender,
} from "./sign-in.js";
import { subscriptionPaymentRef } from "./subscriptions.js";
import { verifiedMailboxSignIn, withMemberWrite } from "../member-tools/member-write.js";

// The one-per-minute address bucket (added alongside the 15-minute and
// hourly ones) is exercised in its own describe block below. Every other
// test here issues several links for one address within the same minute to
// exercise those other buckets, so it is turned off for the rest of the file.
const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
	demoProtectedContentIds: [],
	signInPath: "/account",
	readerSignIn: { ...DEFAULT_READER_SIGN_IN, maxLinksPerEmailPerMinute: 0 },
});

const membersArticle = createTestContent({
	entryId: "01J00000000000000000000002",
	slug: "members-only",
	contentId: "posts/members-only",
	url: "https://example.com/posts/members-only",
});
const cheapArticle = createTestContent({
	entryId: "01J00000000000000000000001",
	slug: "cheap",
	contentId: "posts/cheap",
	title: "Cheap",
	url: "https://example.com/posts/cheap",
});

const NOW = new Date("2026-11-10T12:00:00.000Z");

afterEach(() => {
	vi.useRealTimers();
});

type Mail = Parameters<SignInEmailSender["send"]>[0];

function fakeSender() {
	const sent: Mail[] = [];
	const sender: SignInEmailSender = {
		send: vi.fn(async (message: Mail) => {
			sent.push(message);
		}),
	};
	return { sent, sender };
}

function rule(overrides: Partial<RuleRecord> & Pick<RuleRecord, "id">): RuleRecord {
	return {
		scopeType: "content",
		scopeKey: "posts/cheap",
		model: "per-article",
		priceUsd: 0.01,
		previewMode: "truncate",
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
		...overrides,
	};
}

/** A site where victim@example.com holds a site membership under cus_victim. */
async function siteWithMember(kv = new InMemoryKv()) {
	const repositories = createTestRepositories({ kv });
	await repositories.rules.create(rule({ id: "rule-cheap" }));
	await repositories.rules.create(
		rule({
			id: "rule-site",
			scopeType: "site",
			scopeKey: "default",
			model: "subscription",
			priceUsd: 9,
			interval: "month",
		}),
	);
	await repositories.entitlements.createOnceForPayment({
		subjectType: "user",
		subjectId: "stripe:cus_victim",
		contentId: "*",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		ruleModel: "subscription",
		accessType: "subscription",
		source: "stripe",
		status: "active",
		amountUsd: 9,
		paymentRef: subscriptionPaymentRef("sub_victim"),
		createdAt: "2026-11-01T00:00:00.000Z",
		expiresAt: "2099-01-04T00:00:00.000Z",
	});
	await repositories.readers.recordPurchase({
		email: "Victim@Example.com",
		stripeCustomerId: "cus_victim",
		wallet: null,
		amountUsd: 9,
	});
	return { repositories, kv };
}

function postRequest(url = "https://example.com/_emdash/api/plugins/em-cash/signin", cookie?: string) {
	return new Request(url, { method: "POST", headers: cookie ? { cookie } : {} });
}

function tokenFrom(mail: Mail | undefined): string {
	expect(mail).toBeDefined();
	const link = mail!.text.split("\n").find((line) => line.startsWith("https://"));
	expect(link).toBeDefined();
	const token = new URL(link!).searchParams.get(EM_CASH_SIGNIN_TOKEN_PARAM);
	expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/);
	return token!;
}

function sessionCookieFrom(result: SignInRouteOutput): string {
	const cookie = result.cookies?.find((item) => item.name === EM_CASH_SESSION_COOKIE);
	expect(cookie?.value).toBeTruthy();
	return `${EM_CASH_SESSION_COOKIE}=${cookie!.value}`;
}

async function requestLink(
	repositories: ReturnType<typeof createTestRepositories>,
	sender: SignInEmailSender | null,
	email: string,
	options: { request?: Request; returnPath?: string; now?: Date } = {},
) {
	return requestSignInLink({
		repositories,
		config,
		request: options.request ?? postRequest(),
		email,
		returnPath: options.returnPath,
		emailSender: sender,
		siteName: "Harbour Studio",
		now: options.now ?? NOW,
	});
}

describe("requesting a sign-in link", () => {
	it("keeps the first confirmed free signup source through replay and later signups", async () => {
		const repositories = createTestRepositories();
		const { sent, sender } = fakeSender();
		const input = { repositories, config, request: postRequest(), email: "reader@example.invalid",
			purpose: "signup" as const, emailSender: sender, now: NOW };
		await requestSignInLink({ ...input, signupOrigin: "posts/first" });
		await requestSignInLink({ ...input, signupOrigin: "posts/second" });
		expect(await repositories.readers.listAll()).toHaveLength(0);
		const confirm = (token: string) => completeSignIn({ repositories, request: postRequest(), token, now: NOW });
		expect((await confirm(tokenFrom(sent[0]))).ok).toBe(true);
		expect((await confirm(tokenFrom(sent[0]))).ok).toBe(false);
		expect((await confirm(tokenFrom(sent[1]))).ok).toBe(true);
		expect(await repositories.readers.listAll()).toMatchObject([{ freeSignupOrigin: "posts/first" }]);
	});

	it("mails exactly one link on the configured site to a known address", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();

		const result = await requestLink(repositories, sender, "  VICTIM@example.com ");

		expect(result).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });
		expect(sent).toHaveLength(1);
		expect(sent[0]!.to).toBe("victim@example.com");
		expect(sent[0]!.subject).toBe("Your sign-in link for Harbour Studio");
		const link = sent[0]!.text.split("\n").find((line) => line.startsWith("https://"))!;
		expect(new URL(link).origin).toBe("https://example.com");
		expect(new URL(link).pathname).toBe("/account");
		expect([...new URL(link).searchParams.keys()]).toEqual([EM_CASH_SIGNIN_TOKEN_PARAM]);
		expect(sent[0]!.text).toMatch(/expires in 15 minutes/);
		expect(sent[0]!.text).toMatch(/ignore this email/);
		expect(sent[0]!.html).toContain(`href="${link}"`);
	});

	it("sends nothing to an unknown address and answers exactly as for a known one", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		const listByEmailKey = vi.spyOn(repositories.readers, "listByEmailKey");
		const listForSubject = vi.spyOn(repositories.entitlements, "listForSubject");

		const unknown = await requestLink(repositories, sender, "stranger@example.com");
		const known = await requestLink(repositories, sender, "victim@example.com");

		expect(unknown).toEqual(known);
		expect(sent.map((mail) => mail.to)).toEqual(["victim@example.com"]);
		// The lookup runs for the unknown address too.
		expect(listByEmailKey).toHaveBeenCalledWith("stranger@example.com");
		expect(listForSubject).toHaveBeenCalledWith("member:stranger@example.com");
	});

	it("knows an address that holds only an owner grant", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await repositories.entitlements.put({
			id: "grant-1",
			subjectType: "member",
			subjectId: "member:guest@example.com",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "subscription",
			ruleId: "rule-site",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: "grant:grant-1",
			createdAt: NOW.toISOString(),
			expiresAt: null,
		});

		await requestLink(repositories, sender, "guest@example.com");

		expect(sent.map((mail) => mail.to)).toEqual(["guest@example.com"]);
	});

	it("stops a fourth link to one address in fifteen minutes and still answers the same", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();

		const answers = [];
		for (let attempt = 0; attempt < 4; attempt += 1) {
			answers.push(
				await requestLink(repositories, sender, "victim@example.com", {
					now: new Date(NOW.getTime() + attempt * 1000),
				}),
			);
		}

		expect(sent).toHaveLength(3);
		expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
		expect(answers[3]).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });

		// After the window a link can be sent again.
		await requestLink(repositories, sender, "victim@example.com", {
			now: new Date(NOW.getTime() + 15 * 60 * 1000 + 5_000),
		});
		expect(sent).toHaveLength(4);
	});

	it("counts the per-address limit for unknown addresses too, so it reveals nothing", async () => {
		const { repositories } = await siteWithMember();
		const { sender } = fakeSender();
		const answers = [];
		for (let attempt = 0; attempt < 5; attempt += 1) {
			answers.push(await requestLink(repositories, sender, "stranger@example.com"));
		}
		expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
	});

	it("builds the link from PUBLIC_SITE_URL whatever Host the request names", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		const hostile = new Request("https://evil.example/_emdash/api/plugins/em-cash/signin", {
			method: "POST",
			headers: {
				host: "evil.example",
				"x-forwarded-host": "evil.example",
				forwarded: "host=evil.example;proto=https",
			},
		});

		await requestLink(repositories, sender, "victim@example.com", { request: hostile });

		expect(sent).toHaveLength(1);
		expect(sent[0]!.text).not.toContain("evil.example");
		expect(sent[0]!.html).not.toContain("evil.example");
		const link = sent[0]!.text.split("\n").find((line) => line.startsWith("https://"))!;
		expect(new URL(link).host).toBe("example.com");
	});

	it("refuses to build a link for a non-local request when no site URL is configured", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		const result = await requestSignInLink({
			repositories,
			config: { ...config, publicSiteUrl: null },
			request: new Request("https://evil.example/x", { method: "POST" }),
			email: "victim@example.com",
			emailSender: sender,
			now: NOW,
		});

		expect(result).toEqual({ ok: false, message: SIGNIN_UNAVAILABLE });
		expect(sent).toHaveLength(0);
	});

	it.each([
		"not-an-address",
		"a b@example.com",
		"reader@example",
		"reader@@example.com",
		"reader@example.com\nbcc:other@example.com",
		"reader\u0000@example.com",
		`${"a".repeat(250)}@example.com`,
		"",
	])("refuses %j without looking anything up", async (email) => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		const listByEmailKey = vi.spyOn(repositories.readers, "listByEmailKey");
		const listForSubject = vi.spyOn(repositories.entitlements, "listForSubject");

		const result = await requestLink(repositories, sender, email);

		expect(result).toEqual({ ok: false, message: SIGNIN_EMAIL_INVALID });
		expect(listByEmailKey).not.toHaveBeenCalled();
		expect(listForSubject).not.toHaveBeenCalled();
		expect(sent).toHaveLength(0);
	});

	it("answers that email sign-in is not set up when there is no email provider, and sends nothing", async () => {
		const { repositories } = await siteWithMember();
		const listByEmailKey = vi.spyOn(repositories.readers, "listByEmailKey");

		for (const email of ["victim@example.com", "stranger@example.com"]) {
			expect(await requestLink(repositories, null, email)).toEqual({
				ok: false,
				message: SIGNIN_UNAVAILABLE,
			});
		}
		expect(listByEmailKey).not.toHaveBeenCalled();
	});

	it("sends after the response when given a way to defer, so the answer does not wait on the mail", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		const deferred: Array<() => Promise<void>> = [];

		const result = await requestSignInLink({
			repositories,
			config,
			request: postRequest(),
			email: "victim@example.com",
			emailSender: sender,
			defer: (task) => deferred.push(task),
			now: NOW,
		});

		expect(result).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });
		expect(sent).toHaveLength(0);
		expect(deferred).toHaveLength(1);
		await deferred[0]!();
		expect(sent).toHaveLength(1);
		expect(await repositories.membershipEmails.lastSignInAttempt()).toEqual({ at: NOW.toISOString(), errorName: null });
	});

	it("keeps answering the same when the mail provider fails", async () => {
		const { repositories } = await siteWithMember();
		const warn = vi.fn();
		const result = await requestSignInLink({
			repositories,
			config,
			request: postRequest(),
			email: "victim@example.com",
			emailSender: { send: async () => Promise.reject(new Error("smtp down for victim@example.com")) },
			log: { warn },
			now: NOW,
		});

		expect(result).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });
		expect(warn).toHaveBeenCalledOnce();
		expect(String(warn.mock.calls[0]![0])).not.toContain("victim@example.com");
		expect(await repositories.membershipEmails.lastSignInAttempt()).toEqual({ at: NOW.toISOString(), errorName: "Error" });
	});

	it("falls back to the site URL's host when EmDash has no site name", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestSignInLink({
			repositories,
			config,
			request: postRequest(),
			email: "victim@example.com",
			emailSender: sender,
			siteName: "",
			now: NOW,
		});
		expect(sent[0]!.subject).toBe("Your sign-in link for example.com");
	});
});

describe("a publisher's sign-in policy", () => {
	const options = { readerSignIn: { cookieName: "publication_member", linkTtlMinutes: 1, sessionTtlDays: 2, maxLinksPerEmailPerHour: 2, maxLinksPerEmailPerMinute: 0 } };
	const policyConfig = { ...config, readerSignIn: resolveEmCashConfig({}, options).readerSignIn };
	const email = "victim@example.com";
	afterEach(() => configureEmCash({}));

	it.each(["signin", "signup", "purchase"] as const)("issues a one-minute %s link and a two-day session under the chosen cookie", async purpose => {
		configureEmCash(options);
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		const request = postRequest();
		const issue = () => requestSignInLink({ repositories, config: policyConfig, request, email, purpose, now: NOW, emailSender: sender });
		await issue();
		await issue();
		expect(sent).toHaveLength(2);
		expect(sent[0]!.text).toContain("expires in 1 minute.");
		expect(sent[0]!.html).toContain("expires in 1 minute.");
		const complete = (token: string, at: number) => completeSignIn({ repositories, request, token, now: new Date(at) });
		const expiry = NOW.getTime() + 60_000;
		expect((await complete(tokenFrom(sent[0]), expiry)).ok).toBe(false);
		const at = expiry - 1;
		const token = tokenFrom(sent[1]);
		const result = await complete(token, at);
		expect(result.cookies).toEqual([expect.objectContaining({ name: "publication_member", maxAge: 172800, httpOnly: true, secure: true })]);
		expect((await complete(token, at)).ok).toBe(false);
		const session = result.cookies![0]!;
		const signedIn = postRequest(undefined, session.name + "=" + session.value);
		const deadline = at + 172800_000;
		expect((await currentSession(repositories, signedIn, new Date(deadline - 1)))?.session.expiresAt).toBe(new Date(deadline).toISOString());
		expect(await currentSession(repositories, signedIn, new Date(deadline))).toBeNull();
		expect(await currentSession(repositories, postRequest(undefined, "em_cash_session=" + session.value), NOW)).toBeNull();
		expect((await signOut({ repositories, request: signedIn })).cookies).toEqual([expect.objectContaining({ name: session.name, value: "", maxAge: 0 })]);
		expect(await repositories.sessions.get(session.value)).toBeNull();
	});

	it("keeps the original deadlines of previously issued links and sessions", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		await requestLink(repositories, sender, email);
		await requestLink(repositories, sender, email);
		const oldSession = await completeSignIn({ repositories, request: postRequest(), token: tokenFrom(sent[0]), now: NOW });
		configureEmCash({ readerSignIn: { linkTtlMinutes: 1, sessionTtlDays: 2 } });
		const afterThreeDays = new Date(NOW.getTime() + 3 * 86400_000);
		expect(await currentSession(repositories, postRequest(undefined, sessionCookieFrom(oldSession)), afterThreeDays)).not.toBeNull();
		expect((await completeSignIn({ repositories, request: postRequest(), token: tokenFrom(sent[1]), now: new Date(NOW.getTime() + 14 * 60_000) })).ok).toBe(true);
	});

	it("counts email limits across purposes with independent mailboxes and an exact hourly reset", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		const issue = (address: string, purpose: "signin" | "purchase" | "signup", elapsed: number) =>
			requestSignInLink({ repositories, config: policyConfig, request: postRequest(), email: address, purpose,
				now: new Date(NOW.getTime() + elapsed), emailSender: sender });
		const first = await issue(email, "signin", 0);
		await issue(email.toUpperCase(), "purchase", 1);
		expect(await issue(email, "signin", 3_599_999)).toEqual(first);
		expect(sent).toHaveLength(2);
		await issue("another@example.com", "signup", 3_599_999);
		await issue(email, "signin", 3_600_000);
		expect(sent.map(mail => mail.to)).toEqual([email, email, "another@example.com", email]);
	});
});

describe("the per-address per-minute limit", () => {
	const email = "victim@example.com";
	// The file's shared `config` turns this bucket off (see its definition
	// above); these tests are about the bucket itself, so they use the
	// default policy instead.
	const config = { ...createTestConfig({ stripeSecretKey: "sk_test_123", publicSiteUrl: "https://example.com", signInPath: "/account" }) };

	async function issueFor(config: ReturnType<typeof createTestConfig>, address: string, elapsedMs: number, sender: SignInEmailSender, repositories: ReturnType<typeof createTestRepositories>) {
		return requestSignInLink({ repositories, config, request: postRequest(), email: address,
			now: new Date(NOW.getTime() + elapsedMs), emailSender: sender });
	}

	it("defaults to one link a minute, on top of the 15-minute and hourly buckets", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		await issueFor(config, email, 0, sender, repositories);
		const second = await issueFor(config, email, 1, sender, repositories);
		expect(sent).toHaveLength(1);
		expect(second).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });
		await issueFor(config, email, 60_000, sender, repositories);
		expect(sent).toHaveLength(2);
	});

	it("counts every request toward the minute bucket too, known address or not, revealing nothing", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		const first = await issueFor(config, "stranger@example.com", 0, sender, repositories);
		const second = await issueFor(config, "stranger@example.com", 1, sender, repositories);
		expect(first).toEqual(second);
		expect(sent).toHaveLength(0);
	});

	it("is configurable via readerSignIn.maxLinksPerEmailPerMinute", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		const twoPerMinute = { ...config, readerSignIn: { ...config.readerSignIn, maxLinksPerEmailPerMinute: 2 } };
		await issueFor(twoPerMinute, email, 0, sender, repositories);
		await issueFor(twoPerMinute, email, 1, sender, repositories);
		expect(sent).toHaveLength(2);
		await issueFor(twoPerMinute, email, 2, sender, repositories);
		expect(sent).toHaveLength(2);
	});

	it("0 turns the minute bucket off, leaving the 15-minute one in charge", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		const disabled = { ...config, readerSignIn: { ...config.readerSignIn, maxLinksPerEmailPerMinute: 0 } };
		for (let attempt = 0; attempt < 3; attempt += 1) await issueFor(disabled, email, attempt, sender, repositories);
		expect(sent).toHaveLength(3);
		await issueFor(disabled, email, 3, sender, repositories);
		expect(sent).toHaveLength(3);
	});

	it("is a separate bucket per address", async () => {
		const { repositories } = await siteWithMember();
		const { sender, sent } = fakeSender();
		await issueFor(config, "victim@example.com", 0, sender, repositories);
		await issueFor(config, "stranger@example.com", 0, sender, repositories);
		expect(sent.map(mail => mail.to)).toEqual(["victim@example.com"]);
	});
});

describe("the sign-in email", () => {
	it.each(["signin", "purchase"] as const)("includes both configured support contacts in the %s email", (purpose) => {
		const mail = buildSignInEmail({
			to: "reader@example.com", siteName: "Harbour Studio", link: "https://example.com/account?token=example", purpose,
			supportEmails: ["Studio@Example.org", "team@example.com"],
		});
		expect(mail.text).toContain("For help with Harbour Studio, contact studio@example.org or team@example.com.");
		expect(mail.html).toContain('href="mailto:studio%40example.org"');
		expect(mail.html).toContain('href="mailto:team%40example.com"');
	});

	it("includes no invented or invalid support destination", () => {
		for (const supportEmails of [undefined, [], ["bad\r\nBcc: stolen@example.com"]]) {
			const mail = buildSignInEmail({ to: "reader@example.com", siteName: "Harbour Studio", link: "https://example.com/account", supportEmails });
			expect(mail.text).not.toContain("For help");
			expect(mail.html).not.toContain("mailto:");
		}
	});

	it("escapes everything it puts into the HTML", () => {
		const mail = buildSignInEmail({
			to: "reader@example.com",
			siteName: `<script>alert("x")</script> & 'co'`,
			link: `https://example.com/account?em_cash_token=abc&x="><img>`,
		});
		expect(mail.html).not.toContain("<script>");
		expect(mail.html).not.toContain('"><img>');
		expect(mail.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;co&#39;");
		expect(mail.html).toContain("em_cash_token=abc&amp;x=&quot;&gt;&lt;img&gt;");
	});
});

describe("the sign-in token", () => {
	async function issuedToken(options: { returnPath?: string } = {}) {
		const site = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestLink(site.repositories, sender, "victim@example.com", options);
		return { ...site, token: tokenFrom(sent[0]) };
	}

	it("works once", async () => {
		const { repositories, token } = await issuedToken();

		const first = await completeSignIn({ repositories, request: postRequest(), token, now: NOW });
		const second = await completeSignIn({ repositories, request: postRequest(), token, now: NOW });

		expect(first.ok).toBe(true);
		expect(first.message).toBe(SIGNIN_COMPLETED);
		expect(second).toEqual({ ok: false, message: SIGNIN_LINK_INVALID });
	});

	it("keeps a valid link usable when another operation holds the mailbox lock", async () => {
		const { repositories, kv, token } = await issuedToken();
		const complete = () => completeSignIn({ repositories, request: postRequest(), token, now: NOW,
			withVerifiedMailbox: (email, at, finish) => verifiedMailboxSignIn(kv, email, at, finish) });
		await withMemberWrite(kv, "victim@example.com", () => expect(complete()).rejects.toMatchObject({ status: 409 }));
		expect((await complete()).ok).toBe(true);
		expect(await complete()).toEqual({ ok: false, message: SIGNIN_LINK_INVALID });
	});

	it("stops working fifteen minutes after it was sent", async () => {
		const { repositories, token } = await issuedToken();

		const justInTime = new Date(NOW.getTime() + SIGNIN_LINK_TTL_MS - 1);
		const tooLate = new Date(NOW.getTime() + SIGNIN_LINK_TTL_MS);
		const site = await issuedToken();

		expect(
			(await completeSignIn({ repositories, request: postRequest(), token, now: tooLate })).ok,
		).toBe(false);
		expect(
			(
				await completeSignIn({
					repositories: site.repositories,
					request: postRequest(),
					token: site.token,
					now: justInTime,
				})
			).ok,
		).toBe(true);
	});

	it("lets only one of two simultaneous completions through", async () => {
		const { repositories, token } = await issuedToken();

		const results = await Promise.all(
			Array.from({ length: 5 }, () =>
				completeSignIn({ repositories, request: postRequest(), token, now: NOW }),
			),
		);

		expect(results.filter((result) => result.ok)).toHaveLength(1);
		expect(results.filter((result) => !result.ok)).toHaveLength(4);
		for (const result of results.filter((item) => !item.ok)) {
			expect(result).toEqual({ ok: false, message: SIGNIN_LINK_INVALID });
		}
	});

	it("never stores the token itself", async () => {
		const { kv, token } = await issuedToken();

		const stored = await kv.list("");
		const dump = JSON.stringify(stored);
		expect(dump).not.toContain(token);
		const tokenRecords = stored.filter((entry) => entry.key.startsWith("signin:token:"));
		expect(tokenRecords).toHaveLength(1);
		expect(tokenRecords[0]!.key).toMatch(/^signin:token:[0-9a-f]{64}$/);
		expect(tokenRecords[0]!.value).toEqual({
			emailKey: "victim@example.com",
			createdAt: NOW.toISOString(),
			expiresAt: new Date(NOW.getTime() + SIGNIN_LINK_TTL_MS).toISOString(),
			returnPath: "/",
			usedAt: null,
		});
	});

	it("removes the record once used", async () => {
		const { repositories, kv, token } = await issuedToken();
		await completeSignIn({ repositories, request: postRequest(), token, now: NOW });
		expect(await kv.list("signin:token:")).toEqual([]);
	});

	it("gives an unknown, a malformed, a used and an expired token the same answer and no cookie", async () => {
		const { repositories, token } = await issuedToken();
		await completeSignIn({ repositories, request: postRequest(), token, now: NOW });
		const expiring = await issuedToken();

		const answers = [
			await completeSignIn({ repositories, request: postRequest(), token, now: NOW }),
			await completeSignIn({
				repositories,
				request: postRequest(),
				token: "A".repeat(43),
				now: NOW,
			}),
			await completeSignIn({ repositories, request: postRequest(), token: "not a token", now: NOW }),
			await completeSignIn({
				repositories: expiring.repositories,
				request: postRequest(),
				token: expiring.token,
				now: new Date(NOW.getTime() + SIGNIN_LINK_TTL_MS + 1),
			}),
		];

		for (const answer of answers) {
			expect(answer).toEqual({ ok: false, message: SIGNIN_LINK_INVALID });
		}
	});

	it("keeps the requested return path, reduced to a path on this site", async () => {
		const { repositories, token } = await issuedToken({ returnPath: "/membership?from=x#y" });
		const result = await completeSignIn({ repositories, request: postRequest(), token, now: NOW });
		expect(result.returnPath).toBe("/membership");
	});

	it("never puts the return path into the link", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestLink(repositories, sender, "victim@example.com", { returnPath: "/secret-path" });
		expect(sent[0]!.text).not.toContain("secret-path");
	});
});

describe("completing sign-in", () => {
	it("adds the proved address and every Stripe customer under it to the browser's existing session", async () => {
		const { repositories } = await siteWithMember();
		// A second card purchase, a minute later, made a second customer
		// under the same address.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 60_000);
		try {
			await repositories.readers.recordPurchase({
				email: "victim@example.com",
				stripeCustomerId: "cus_second",
				wallet: null,
				amountUsd: 0.01,
			});
		} finally {
			vi.useRealTimers();
		}
		const existing = await repositories.sessions.create({
			subjects: [{ subjectType: "wallet", subjectId: "0xabc" }],
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		const { sent, sender } = fakeSender();
		await requestLink(repositories, sender, "victim@example.com");

		const result = await completeSignIn({
			repositories,
			request: postRequest(undefined, `${EM_CASH_SESSION_COOKIE}=${existing.token}`),
			token: tokenFrom(sent[0]),
			now: NOW,
		});

		const cookie = result.cookies?.[0];
		expect(cookie).toMatchObject({ name: EM_CASH_SESSION_COOKIE, httpOnly: true, path: "/" });
		const session = await repositories.sessions.get(cookie!.value);
		expect(session?.subjects).toEqual([
			{ subjectType: "member", subjectId: "member:victim@example.com" },
			{ subjectType: "user", subjectId: "stripe:cus_second" },
			{ subjectType: "user", subjectId: "stripe:cus_victim" },
			{ subjectType: "wallet", subjectId: "0xabc" },
		]);
		// What the browser already held still works with its old token.
		expect((await repositories.sessions.get(existing.token))?.subjects).toEqual([
			{ subjectType: "wallet", subjectId: "0xabc" },
		]);
	});

	it("lets the signed-in reader read what their membership covers", async () => {
		// resolveAccess reads the clock; the session made at NOW lasts a year.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestLink(repositories, sender, "victim@example.com");
		const before = await resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: new Request(membersArticle.url, { headers: { accept: "text/html" } }),
			requestKind: "browser",
		});
		expect(before).toMatchObject({ allowed: false });

		const result = await completeSignIn({
			repositories,
			request: postRequest(),
			token: tokenFrom(sent[0]),
			now: NOW,
		});
		const after = await resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: new Request(membersArticle.url, {
				headers: { accept: "text/html", cookie: sessionCookieFrom(result) },
			}),
			requestKind: "browser",
		});

		expect(after).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
	});
});

describe("someone who types another reader's email", () => {
	beforeEach(() => {
		stripeMock.finalizeStripeCheckoutSession.mockReset();
		stripeMock.finalizeStripeCheckoutSession.mockResolvedValue({
			enabled: true,
			paid: true,
			email: "victim@example.com",
			stripeCustomerId: "cus_attacker",
			paymentRef: "stripe:pi_attacker",
			amountUsd: 0.01,
			contentId: "posts/cheap",
			collection: "posts",
			entryId: cheapArticle.entryId,
			slug: "cheap",
			ruleId: "rule-cheap",
			model: "per-article",
			ruleScopeType: "content",
			ruleScopeKey: "posts/cheap",
			createdAt: new Date().toISOString(),
			clientReferenceId: "attacker-reader",
		});
	});

	it("at Stripe Checkout or at sign-in, still gets nothing of theirs", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		// The attacker buys the cheapest article under the victim's address.
		const bought = await handleCheckout({
			repositories,
			config,
			request: new Request("https://example.com/posts/cheap?session_id=cs_test_attack", {
				headers: { cookie: "em_cash_reader=attacker-reader" },
			}),
			payload: { action: "finalize", sessionId: "cs_test_attack" },
			resolveContent: async () => cheapArticle,
		});
		const attackerCookie = `${EM_CASH_SESSION_COOKIE}=${bought.cookies![0]!.value}; em_cash_reader=attacker-reader`;

		// Then asks for a sign-in link for the victim's address.
		const answer = await requestLink(
			repositories,
			sender,
			"victim@example.com",
			{ request: postRequest(undefined, attackerCookie) },
		);

		// The answer carries nothing usable: no token, no cookie.
		expect(answer).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });
		// The link went to the victim's mailbox only.
		expect(sent.map((mail) => mail.to)).toEqual(["victim@example.com"]);
		// The attacker's session is unchanged and still cannot read member content.
		const attackerToken = bought.cookies![0]!.value;
		expect((await repositories.sessions.get(attackerToken))?.subjects).toEqual([
			{ subjectType: "user", subjectId: "stripe:cus_attacker" },
		]);
		const members = await resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: new Request(membersArticle.url, {
				headers: { accept: "text/html", cookie: attackerCookie },
			}),
			requestKind: "browser",
		});
		expect(members).toMatchObject({ allowed: false, reason: "preview" });

		// Guessing at the link fails like any bad link.
		const guess = await completeSignIn({
			repositories,
			request: postRequest(undefined, attackerCookie),
			token: "B".repeat(43),
			now: NOW,
		});
		expect(guess).toEqual({ ok: false, message: SIGNIN_LINK_INVALID });

		// Only the mailbox owner can complete it. They gain the attacker's
		// purchase too, which costs them nothing; the attacker gains nothing.
		const victim = await completeSignIn({
			repositories,
			request: postRequest(),
			token: tokenFrom(sent[0]),
			now: NOW,
		});
		expect(victim.ok).toBe(true);
		expect((await repositories.sessions.get(attackerToken))?.subjects).toHaveLength(1);
	});
});

describe("signing out", () => {
	it("deletes the session record and clears the cookie", async () => {
		const repositories = createTestRepositories();
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: "member:reader@example.com" }],
			expiresAt: "2099-01-01T00:00:00.000Z",
		});

		const result = await signOut({
			repositories,
			request: postRequest(undefined, `${EM_CASH_SESSION_COOKIE}=${token}`),
		});

		expect(result.ok).toBe(true);
		expect(result.message).toBe(SIGNED_OUT);
		expect(await repositories.sessions.get(token)).toBeNull();
		expect(result.cookies).toEqual([
			expect.objectContaining({
				name: EM_CASH_SESSION_COOKIE,
				value: "",
				maxAge: 0,
				path: "/",
				httpOnly: true,
			}),
		]);
	});

	it("clears the cookie even without a session", async () => {
		const result = await signOut({ repositories: createTestRepositories(), request: postRequest() });
		expect(result.cookies?.[0]).toMatchObject({ name: EM_CASH_SESSION_COOKIE, value: "", maxAge: 0 });
	});
});

describe("recording the reader's locale at sign-in", () => {
	it("stores the caller-supplied locale on every reader record for the proved address", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestLink(repositories, sender, "victim@example.com");
		const result = await completeSignIn({
			repositories, request: postRequest(), token: tokenFrom(sent[0]), now: NOW, locale: "fr",
		});
		expect(result.ok).toBe(true);
		const [reader] = await repositories.readers.listByEmailKey("victim@example.com");
		expect(reader?.locale).toBe("fr");
	});

	it("falls back to English for an unrecognised locale rather than storing it verbatim", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestLink(repositories, sender, "victim@example.com");
		await completeSignIn({ repositories, request: postRequest(), token: tokenFrom(sent[0]), now: NOW, locale: "not a locale" });
		const [reader] = await repositories.readers.listByEmailKey("victim@example.com");
		expect(reader?.locale).toBe("en");
	});

	it("records nothing when the caller gives no locale, and never fails sign-in if recording cannot", async () => {
		const { repositories } = await siteWithMember();
		const { sent, sender } = fakeSender();
		await requestLink(repositories, sender, "victim@example.com");
		const result = await completeSignIn({ repositories, request: postRequest(), token: tokenFrom(sent[0]), now: NOW });
		expect(result.ok).toBe(true);
		const [reader] = await repositories.readers.listByEmailKey("victim@example.com");
		expect(reader?.locale).toBeUndefined();
	});
});

it("checks a configured Turnstile token before mailing any link and quietly drops the honeypot", async () => {
	const { sender, sent } = fakeSender();
	const repositories = createTestRepositories();
	const args = {
		config: { ...config, turnstileSiteKey: "test-site", turnstileSecretKey: "test-secret" },
		repositories, request: new Request("https://example.com/account"), email: "new@example.invalid",
		purpose: "signup" as const, emailSender: sender, now: NOW,
	};
	const verify = vi.spyOn(globalThis, "fetch");
	try {
		const honey = await requestSignInLink({ ...args, website: "filled" });
		expect(honey.ok).toBe(true);
		expect((await requestSignInLink(args)).ok).toBe(false);
		expect(verify).not.toHaveBeenCalled();
		verify.mockResolvedValueOnce(new Response(null, { status: 302, headers: { Location: "https://other.example/verify" } }));
		expect((await requestSignInLink({ ...args, humanToken: "redirect" })).ok).toBe(false);
		expect(verify).toHaveBeenCalledWith("https://challenges.cloudflare.com/turnstile/v0/siteverify", expect.objectContaining({ redirect: "manual" }));
		expect(sent).toHaveLength(0);
		verify.mockResolvedValueOnce(Response.json({ success: true, hostname: "other.example", action: "membership-signin" }));
		expect((await requestSignInLink({ ...args, humanToken: "test" })).ok).toBe(false);
		expect(sent).toHaveLength(0);
		verify.mockResolvedValueOnce(Response.json({ success: true, hostname: "example.com", action: "membership-signin" }));
		expect(await requestSignInLink({ ...args, humanToken: "valid" })).toEqual(honey);
		expect(sent).toHaveLength(1);
	} finally {
		verify.mockRestore();
	}
});
