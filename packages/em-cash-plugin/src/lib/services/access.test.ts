import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { EM_CASH_READER_COOKIE, EM_CASH_SESSION_COOKIE } from "../types.js";
import {
	createCountedTestRepositories,
	createTestConfig,
	createTestContent,
	createTestRepositories,
	InMemoryKv,
} from "../test-utils.js";

const x402Mock = vi.hoisted(() => ({
	getX402Availability: vi.fn(() => ({ enabled: true })),
	hasX402PaymentHeader: vi.fn(() => false),
	settleX402Payment: vi.fn(async () => ({
		ok: false,
		amountUsd: 0.01,
	})),
}));

vi.mock("../payments/x402.js", () => ({
	getX402Availability: x402Mock.getX402Availability,
	hasX402PaymentHeader: x402Mock.hasX402PaymentHeader,
	settleX402Payment: x402Mock.settleX402Payment,
}));

/**
 * Translation-group fallback reads `ec_<collection>` directly; see
 * content-translations.test.ts. `rawDbQueries` counts every `execute()` on
 * this fake, because this round trip happens entirely outside
 * `createCountedTestRepositories`'s `rules.query` count: the two counters
 * together, not `rules.query` alone, are the fallback's real query cost.
 */
const translationRows = vi.hoisted(() => ({ value: [] as Array<{ slug: string | null }> }));
const rawDbQueries = vi.hoisted(() => ({ count: 0 }));
vi.mock("emdash/runtime", () => ({
	getDb: async () => ({
		withTables: () => ({
			dynamic: { table: (name: string) => ({ as: () => ({ __table: name }) }) },
			selectFrom: () => {
				const builder = {
					select: () => builder,
					where: () => builder,
					limit: () => builder,
					execute: async () => {
						rawDbQueries.count += 1;
						return translationRows.value;
					},
				};
				return builder;
			},
		}),
	}),
}));

import { resolveAccess } from "./access.js";

const ACTIVE_FUTURE_EXPIRY = "2099-04-07T00:00:00.000Z";

/**
 * Storage queries for an access check by a signed-in reader who holds what
 * the entry needs, whatever the number of subjects in the session (up to 25).
 */
const ACCESS_CHECK_QUERIES = 5;

/**
 * resolveAccess reads the clock. Tests whose passes or memberships end on a
 * fixed date (ACTIVE_FUTURE_EXPIRY) run as of this moment, so they do not
 * depend on today's date.
 */
const NOW = new Date("2026-11-10T12:00:00.000Z");
function freezeClock() {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(NOW);
}

afterEach(() => {
	vi.useRealTimers();
});

describe("resolveAccess", () => {
	beforeEach(() => {
		x402Mock.getX402Availability.mockReset();
		x402Mock.getX402Availability.mockReturnValue({ enabled: true });
		x402Mock.hasX402PaymentHeader.mockReset();
		x402Mock.hasX402PaymentHeader.mockReturnValue(false);
		x402Mock.settleX402Payment.mockReset();
		x402Mock.settleX402Payment.mockResolvedValue({
			ok: false,
			amountUsd: 0.01,
		});
	});

	it("grants access for an active exact entitlement", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig();
		const content = createTestContent();
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "wallet", subjectId: "0xpayer" }],
			expiresAt: null,
		});

		await repositories.entitlements.create({
			subjectType: "wallet",
			subjectId: "0xpayer",
			contentId: content.contentId,
			ruleScopeType: "content",
			ruleScopeKey: content.contentId,
			ruleModel: "per-article",
			accessType: "single",
			source: "x402",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "tx-1",
			createdAt: "2026-04-06T00:00:00.000Z",
			expiresAt: null,
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}`,
				},
			}),
			requestKind: "browser",
		});

		expect(decision.allowed).toBe(true);
		if (decision.allowed) {
			expect(decision.reason).toBe("entitlement_exact");
		}
	});

	it("grants access for an active wildcard day pass", async () => {
		freezeClock();
		const repositories = createTestRepositories();
		const config = createTestConfig();
		const content = createTestContent();
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "wallet", subjectId: "0xpayer" }],
			expiresAt: null,
		});

		await repositories.entitlements.create({
			subjectType: "wallet",
			subjectId: "0xpayer",
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "day-pass",
			accessType: "pass_24h",
			source: "x402",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "tx-2",
			createdAt: "2026-04-06T00:00:00.000Z",
			expiresAt: ACTIVE_FUTURE_EXPIRY,
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}`,
				},
			}),
			requestKind: "browser",
		});

		expect(decision.allowed).toBe(true);
		if (decision.allowed) {
			expect(decision.reason).toBe("entitlement_day_pass");
		}
	});

	it("limits collection-scoped wildcard day passes to the matching collection", async () => {
		freezeClock();
		const repositories = createTestRepositories();
		const config = createTestConfig({ demoProtectedContentIds: [] });
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "stories",
			model: "day-pass",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "wallet", subjectId: "0xpayer" }],
			expiresAt: null,
		});

		await repositories.entitlements.create({
			subjectType: "wallet",
			subjectId: "0xpayer",
			contentId: "*",
			ruleScopeType: "collection",
			ruleScopeKey: "posts",
			ruleModel: "day-pass",
			accessType: "pass_24h",
			source: "x402",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "tx-collection-pass",
			createdAt: "2026-04-06T00:00:00.000Z",
			expiresAt: ACTIVE_FUTURE_EXPIRY,
		});

		const allowed = await resolveAccess({
			repositories,
			config,
			content: createTestContent(),
			request: new Request("http://localhost:4321/posts/demo-post", {
				headers: {
					cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}`,
				},
			}),
			requestKind: "browser",
		});
		expect(allowed.allowed).toBe(true);

		const denied = await resolveAccess({
			repositories,
			config,
			content: createTestContent({
				collection: "stories",
				slug: "launch-notes",
				contentId: "stories/launch-notes",
				url: "http://localhost:4321/stories/launch-notes",
			}),
			request: new Request("http://localhost:4321/stories/launch-notes", {
				headers: {
					cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}`,
				},
			}),
			requestKind: "browser",
		});
		expect(denied.allowed).toBe(false);
	});

	it("ignores expired entitlements and falls back to preview", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig();
		const content = createTestContent();
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "wallet", subjectId: "0xpayer" }],
			expiresAt: ACTIVE_FUTURE_EXPIRY,
		});

		await repositories.entitlements.create({
			subjectType: "wallet",
			subjectId: "0xpayer",
			contentId: content.contentId,
			ruleScopeType: "content",
			ruleScopeKey: content.contentId,
			ruleModel: "per-article",
			accessType: "single",
			source: "x402",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "tx-3",
			createdAt: "2026-04-06T00:00:00.000Z",
			expiresAt: "2000-01-01T00:00:00.000Z",
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}`,
				},
			}),
			requestKind: "browser",
		});

		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			expect(decision.reason).toBe("preview");
		}
	});

	it("tracks metered-free allowance by reader cookie and unique content", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig({
			demoProtectedContentIds: [],
		});
		const readerCookie = `${EM_CASH_READER_COOKIE}=reader-1`;

		await repositories.rules.create({
			id: "metered-posts",
			scopeType: "collection",
			scopeKey: "posts",
			model: "metered-free",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: 2,
			windowDays: 7,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const first = await resolveAccess({
			repositories,
			config,
			content: createTestContent({ contentId: "posts/one", slug: "one", url: "http://localhost:4321/posts/one" }),
			request: new Request("http://localhost:4321/posts/one", {
				headers: { cookie: readerCookie },
			}),
			requestKind: "browser",
		});
		const second = await resolveAccess({
			repositories,
			config,
			content: createTestContent({ contentId: "posts/two", slug: "two", url: "http://localhost:4321/posts/two" }),
			request: new Request("http://localhost:4321/posts/two", {
				headers: { cookie: readerCookie },
			}),
			requestKind: "browser",
		});
		const third = await resolveAccess({
			repositories,
			config,
			content: createTestContent({
				contentId: "posts/three",
				slug: "three",
				url: "http://localhost:4321/posts/three",
			}),
			request: new Request("http://localhost:4321/posts/three", {
				headers: { cookie: readerCookie },
			}),
			requestKind: "browser",
		});

		expect(first.allowed).toBe(true);
		expect(second.allowed).toBe(true);
		expect(third.allowed).toBe(false);
		if (!third.allowed) {
			expect(third.reason).toBe("preview");
		}
	});

	describe("metered-free, opted into counting a verified reader by email", () => {
		async function repositoriesForMeterTest(meterByVerifiedReader: boolean) {
			const repositories = createTestRepositories();
			await repositories.rules.create({
				id: "metered-posts",
				scopeType: "collection",
				scopeKey: "posts",
				model: "metered-free",
				priceUsd: 0.01,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: 2,
				windowDays: 7,
				meterByVerifiedReader,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			});
			return repositories;
		}

		async function read(repositories: ReturnType<typeof createTestRepositories>, config: ReturnType<typeof createTestConfig>, path: string, cookies: string, now?: Date) {
			return resolveAccess({
				repositories,
				config,
				content: createTestContent({ contentId: `posts/${path}`, slug: path, url: `http://localhost:4321/posts/${path}` }),
				request: new Request(`http://localhost:4321/posts/${path}`, { headers: { cookie: cookies } }),
				requestKind: "browser",
				...(now ? { now } : {}),
			});
		}

		it("off by default: a signed-in reader is still metered by cookie alone", async () => {
			const repositories = await repositoriesForMeterTest(false);
			const config = createTestConfig({ demoProtectedContentIds: [] });
			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "member", subjectId: "member:reader@example.test" }], expiresAt: null,
			});
			const signedIn = `${EM_CASH_SESSION_COOKIE}=${token}`;

			await read(repositories, config, "one", `${EM_CASH_READER_COOKIE}=cookie-a; ${signedIn}`);
			await read(repositories, config, "two", `${EM_CASH_READER_COOKIE}=cookie-a; ${signedIn}`);
			const usedUp = await read(repositories, config, "three", `${EM_CASH_READER_COOKIE}=cookie-a; ${signedIn}`);
			expect(usedUp.allowed).toBe(false);

			// A fresh cookie resets the allowance, exactly as before this feature,
			// because the rule never opted into verified metering.
			const freshCookie = await read(repositories, config, "four", `${EM_CASH_READER_COOKIE}=cookie-b; ${signedIn}`);
			expect(freshCookie.allowed).toBe(true);
		});

		it("carries over reads counted before sign-in, and clearing cookies does not refresh the allowance", async () => {
			const repositories = await repositoriesForMeterTest(true);
			const config = createTestConfig({ demoProtectedContentIds: [] });
			const anonymousCookie = `${EM_CASH_READER_COOKIE}=cookie-a`;

			// Used up the free allowance before signing in.
			await read(repositories, config, "one", anonymousCookie);
			await read(repositories, config, "two", anonymousCookie);
			const beforeSignIn = await read(repositories, config, "three", anonymousCookie);
			expect(beforeSignIn.allowed).toBe(false);

			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "member", subjectId: "member:reader@example.test" }], expiresAt: null,
			});
			const signedIn = `${anonymousCookie}; ${EM_CASH_SESSION_COOKIE}=${token}`;

			// Signing in does not grant a fresh allowance: the pre-sign-in reads
			// carry over, so a new piece of content is still refused.
			const justSignedIn = await read(repositories, config, "four", signedIn);
			expect(justSignedIn.allowed).toBe(false);

			// Clearing cookies (a new reader cookie) while still signed in does
			// not reset it either: the email key already holds the full history.
			const clearedCookies = `${EM_CASH_READER_COOKIE}=cookie-b; ${EM_CASH_SESSION_COOKIE}=${token}`;
			const afterClearingCookies = await read(repositories, config, "five", clearedCookies);
			expect(afterClearingCookies.allowed).toBe(false);

			// Signing out (dropping the session cookie) falls back to the cookie
			// counter, which this feature kept in sync throughout, so it still
			// shows the full history rather than a loophole-fresh allowance.
			const signedOut = await read(repositories, config, "six", anonymousCookie);
			expect(signedOut.allowed).toBe(false);
		});

		it("still grants an anonymous reader's normal allowance when nobody is signed in", async () => {
			const repositories = await repositoriesForMeterTest(true);
			const config = createTestConfig({ demoProtectedContentIds: [] });
			const anonymousCookie = `${EM_CASH_READER_COOKIE}=cookie-a`;

			const first = await read(repositories, config, "one", anonymousCookie);
			const second = await read(repositories, config, "two", anonymousCookie);
			const third = await read(repositories, config, "three", anonymousCookie);
			expect(first.allowed).toBe(true);
			expect(second.allowed).toBe(true);
			expect(third.allowed).toBe(false);
		});

		it("does not carry a shared browser's old anonymous reads into a different reader's first sign-in", async () => {
			const repositories = await repositoriesForMeterTest(true);
			const config = createTestConfig({ demoProtectedContentIds: [] });
			const sharedCookie = `${EM_CASH_READER_COOKIE}=shared-cookie`;
			const readerAReadsAt = new Date("2026-05-01T09:00:00.000Z");

			// Reader A exhausts the free allowance on a shared/public browser.
			await read(repositories, config, "a-one", sharedCookie, readerAReadsAt);
			const aExhausted = await read(repositories, config, "a-two", sharedCookie, readerAReadsAt);
			expect(aExhausted.allowed).toBe(true);
			const aRefused = await read(repositories, config, "a-three", sharedCookie, readerAReadsAt);
			expect(aRefused.allowed).toBe(false);

			// A different reader, B, signs in on that same browser over an hour
			// later — long after this feature's carry-over window — for their
			// own first-ever read.
			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "member", subjectId: "member:reader-b@example.test" }], expiresAt: null,
			});
			const bSignedIn = `${sharedCookie}; ${EM_CASH_SESSION_COOKIE}=${token}`;
			const bReadsAt = new Date("2026-05-01T10:00:00.000Z");

			const bFirstRead = await read(repositories, config, "b-one", bSignedIn, bReadsAt);
			expect(bFirstRead.allowed).toBe(true);

			// B's allowance (now under their own email key) also isn't exhausted
			// by A's stale reads on a brand-new, cookie-clean device.
			const cleanDeviceCookie = `${EM_CASH_READER_COOKIE}=cookie-clean; ${EM_CASH_SESSION_COOKIE}=${token}`;
			const bSecondRead = await read(repositories, config, "b-two", cleanDeviceCookie, bReadsAt);
			expect(bSecondRead.allowed).toBe(true);
		});

		it("still carries over reads counted moments before sign-in, within the carry-over window", async () => {
			const repositories = await repositoriesForMeterTest(true);
			const config = createTestConfig({ demoProtectedContentIds: [] });
			const anonymousCookie = `${EM_CASH_READER_COOKIE}=cookie-a`;
			const readAt = new Date("2026-05-01T09:00:00.000Z");

			await read(repositories, config, "one", anonymousCookie, readAt);
			await read(repositories, config, "two", anonymousCookie, readAt);
			const exhausted = await read(repositories, config, "three", anonymousCookie, readAt);
			expect(exhausted.allowed).toBe(false);

			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "member", subjectId: "member:reader@example.test" }], expiresAt: null,
			});
			const signedIn = `${anonymousCookie}; ${EM_CASH_SESSION_COOKIE}=${token}`;
			// Signs in five minutes later, well inside the carry-over window, so
			// the reads above still count against the newly-proved email.
			const signedInAt = new Date(readAt.getTime() + 5 * 60 * 1000);

			const justSignedIn = await read(repositories, config, "four", signedIn, signedInAt);
			expect(justSignedIn.allowed).toBe(false);
		});
	});

	describe("direct protection following a translation group", () => {
		const translationGroup = "group-1";
		const english = () => createTestContent({
			entryId: "entry-en", slug: "hello-world", contentId: "posts/hello-world",
			url: "http://localhost:4321/posts/hello-world", translationGroup,
		});
		const french = () => createTestContent({
			entryId: "entry-fr", slug: "bonjour", contentId: "posts/bonjour",
			url: "http://localhost:4321/posts/bonjour", translationGroup,
		});

		it("gates a translation with no rule of its own by its sibling's direct rule", async () => {
			translationRows.value = [{ slug: "hello-world" }];
			const repositories = createTestRepositories();
			const config = createTestConfig({ demoProtectedContentIds: [] });
			await repositories.rules.create({
				id: "en-rule", scopeType: "content", scopeKey: "posts/hello-world", model: "per-article",
				priceUsd: 0.05, previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z", updatedAt: "2026-04-06T00:00:00.000Z",
			});

			const decision = await resolveAccess({
				repositories, config, content: french(),
				request: new Request("http://localhost:4321/posts/bonjour"),
				requestKind: "browser",
			});

			expect(decision.allowed).toBe(false);
			expect(decision.rule?.scopeKey).toBe("posts/hello-world");
		});

		it("lets a purchase on the translation that owns the rule open a sibling with no rule of its own", async () => {
			translationRows.value = [{ slug: "hello-world" }];
			const repositories = createTestRepositories();
			const config = createTestConfig({ demoProtectedContentIds: [] });
			await repositories.rules.create({
				id: "en-rule", scopeType: "content", scopeKey: "posts/hello-world", model: "per-article",
				priceUsd: 0.05, previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z", updatedAt: "2026-04-06T00:00:00.000Z",
			});
			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "wallet", subjectId: "0xpayer" }], expiresAt: null,
			});
			await repositories.entitlements.create({
				subjectType: "wallet", subjectId: "0xpayer",
				// Bought while reading the English article, which owns the rule.
				contentId: "posts/hello-world",
				ruleScopeType: "content", ruleScopeKey: "posts/hello-world", ruleModel: "per-article",
				accessType: "single", source: "x402", status: "active", amountUsd: 0.05,
				paymentRef: "settlement-1", createdAt: "2026-04-06T00:00:00.000Z", expiresAt: null,
			});
			const request = new Request("http://localhost:4321/posts/bonjour", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			});

			const decision = await resolveAccess({ repositories, config, content: french(), request, requestKind: "browser" });

			expect(decision.allowed).toBe(true);
			if (decision.allowed) expect(decision.reason).toBe("entitlement_exact");
		});

		it("an explicit rule on a translation still wins over its sibling's", async () => {
			const repositories = createTestRepositories();
			const config = createTestConfig({ demoProtectedContentIds: [] });
			await repositories.rules.create({
				id: "en-rule", scopeType: "content", scopeKey: "posts/hello-world", model: "per-article",
				priceUsd: 0.05, previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z", updatedAt: "2026-04-06T00:00:00.000Z",
			});
			await repositories.rules.create({
				id: "fr-rule", scopeType: "content", scopeKey: "posts/bonjour", model: "per-article",
				priceUsd: 0.09, previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z", updatedAt: "2026-04-06T00:00:00.000Z",
			});
			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "wallet", subjectId: "0xpayer" }], expiresAt: null,
			});
			// Bought on English only; French has its own explicit rule, so it is
			// never asked to fall back and this purchase does not cover it.
			await repositories.entitlements.create({
				subjectType: "wallet", subjectId: "0xpayer", contentId: "posts/hello-world",
				ruleScopeType: "content", ruleScopeKey: "posts/hello-world", ruleModel: "per-article",
				accessType: "single", source: "x402", status: "active", amountUsd: 0.05,
				paymentRef: "settlement-1", createdAt: "2026-04-06T00:00:00.000Z", expiresAt: null,
			});
			const request = new Request("http://localhost:4321/posts/bonjour", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			});

			const decision = await resolveAccess({ repositories, config, content: french(), request, requestKind: "browser" });

			expect(decision.allowed).toBe(false);
			expect(decision.rule?.scopeKey).toBe("posts/bonjour");
			expect(decision.rule?.priceUsd).toBe(0.09);
		});

		it("costs no extra round trip on a site with no i18n, and two bounded extra round trips when it falls back", async () => {
			const { repositories, counter } = createCountedTestRepositories();
			await repositories.rules.create({
				id: "collection-rule", scopeType: "collection", scopeKey: "posts", model: "per-article",
				priceUsd: 0.05, previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z", updatedAt: "2026-04-06T00:00:00.000Z",
			});

			counter.reset();
			rawDbQueries.count = 0;
			await resolveAccess({
				repositories, config: createTestConfig({ demoProtectedContentIds: [] }),
				content: createTestContent({
					entryId: "entry-fr", slug: "bonjour", contentId: "posts/bonjour",
					url: "http://localhost:4321/posts/bonjour", translationGroup: "entry-fr",
				}),
				request: new Request("http://localhost:4321/posts/bonjour"), requestKind: "browser",
			});
			const withoutI18n = counter.byCall["rules.query"] ?? 0;
			expect(rawDbQueries.count).toBe(0);

			// A real sibling translation exists, so the batched lookup for its
			// direct rule actually runs (and finds nothing, here).
			translationRows.value = [{ slug: "hello-world" }];
			counter.reset();
			rawDbQueries.count = 0;
			await resolveAccess({
				repositories, config: createTestConfig({ demoProtectedContentIds: [] }),
				content: createTestContent({
					entryId: "entry-fr", slug: "bonjour", contentId: "posts/bonjour",
					url: "http://localhost:4321/posts/bonjour", translationGroup: "group-1",
				}),
				request: new Request("http://localhost:4321/posts/bonjour"), requestKind: "browser",
			});
			// Two extra round trips when the fallback actually runs: the raw
			// `ec_<collection>` sibling lookup (outside the counted storage
			// layer, so only `rawDbQueries` sees it, not `counter`) and the
			// batched `rules.query` lookup for a sibling's direct rule (empty
			// here). Counting `rules.query` alone, as this test used to,
			// understates the true cost by one round trip; see
			// docs/MEMBERSHIPS_0_7_CONTENT.md.
			expect(rawDbQueries.count).toBe(1);
			expect(counter.byCall["rules.query"]).toBe(withoutI18n + 1);
		});

		it("a site with no i18n (translationGroup equals the entry's own id) behaves exactly as before", async () => {
			const repositories = createTestRepositories();
			const config = createTestConfig({ demoProtectedContentIds: [] });
			await repositories.rules.create({
				id: "en-rule", scopeType: "content", scopeKey: "posts/hello-world", model: "per-article",
				priceUsd: 0.05, previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z", updatedAt: "2026-04-06T00:00:00.000Z",
			});

			const decision = await resolveAccess({
				repositories, config,
				content: createTestContent({
					entryId: "entry-fr", slug: "bonjour", contentId: "posts/bonjour",
					url: "http://localhost:4321/posts/bonjour", translationGroup: "entry-fr",
				}),
				request: new Request("http://localhost:4321/posts/bonjour"),
				requestKind: "browser",
			});

			expect(decision.allowed).toBe(true);
			expect(decision.reason).toBe("unprotected");
		});
	});

	it("returns payment required for unpaid programmatic requests", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig();
		const content = createTestContent();

		x402Mock.settleX402Payment.mockResolvedValue({
			ok: false,
			amountUsd: 0.01,
			paymentRequired: {
				x402Version: 2,
				resource: { url: "/posts/demo-post" },
				accepts: [],
			},
			paymentRequiredHeader: "payment-required-header",
			errorMessage: "Payment required",
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					accept: "application/json",
				},
			}),
			requestKind: "programmatic",
		});

		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			expect(decision.reason).toBe("payment_required");
			expect(decision.paymentRequiredHeader).toBe("payment-required-header");
		}

		await expect(repositories.analytics.listRecent(5)).resolves.toEqual([
			expect.objectContaining({
				type: "x402_payment_required",
				contentId: content.contentId,
				method: "x402",
			}),
		]);
	});

	it("marks reader cookies secure on https requests", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig({
			publicSiteUrl: "https://example.com",
			demoProtectedContentIds: [],
		});
		const content = createTestContent({
			url: "https://example.com/posts/demo-post",
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url),
			requestKind: "browser",
		});

		expect(decision.cookies).toEqual([
			expect.objectContaining({
				name: EM_CASH_READER_COOKIE,
				secure: true,
			}),
		]);
	});

	it("keeps localhost reader cookies non-secure even when PUBLIC_SITE_URL is https", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig({
			publicSiteUrl: "https://example.com",
			demoProtectedContentIds: [],
		});
		const content = createTestContent({
			url: "http://localhost:4321/posts/demo-post",
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url),
			requestKind: "browser",
		});

		expect(decision.cookies).toEqual([
			expect.objectContaining({
				name: EM_CASH_READER_COOKIE,
				secure: false,
			}),
		]);
	});

	it("marks reader cookies secure when https is forwarded by a proxy header", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig({
			publicSiteUrl: "https://example.com",
			demoProtectedContentIds: [],
		});
		const content = createTestContent({
			url: "http://internal-origin/posts/demo-post",
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					"x-forwarded-proto": "https",
				},
			}),
			requestKind: "browser",
		});

		expect(decision.cookies).toEqual([
			expect.objectContaining({
				name: EM_CASH_READER_COOKIE,
				secure: true,
			}),
		]);
	});

	it("creates an entitlement and session cookie after a successful x402 settlement", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig();
		const content = createTestContent();

		x402Mock.hasX402PaymentHeader.mockReturnValue(true);
		x402Mock.settleX402Payment.mockResolvedValue({
			ok: true,
			payerWallet: "0xpayer",
			network: "eip155:84532",
			amountUsd: 0.01,
			paymentRef: "tx-4",
			paymentResponseHeader: "payment-response-header",
		});

		const decision = await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					accept: "application/json",
					"PAYMENT-SIGNATURE": "signed-payment",
				},
			}),
			requestKind: "programmatic",
		});

		expect(decision.allowed).toBe(true);
		if (decision.allowed) {
			expect(decision.reason).toBe("x402_payment");
			expect(decision.headers["PAYMENT-RESPONSE"]).toBe("payment-response-header");
			expect(decision.cookies).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ name: EM_CASH_SESSION_COOKIE }),
				]),
			);
		}

		await expect(
			repositories.entitlements.findByPaymentRef("tx-4"),
		).resolves.toMatchObject({
			subjectId: "0xpayer",
			contentId: content.contentId,
			source: "x402",
		});
	});

	it("does not double-count replayed x402 settlements", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig();
		const content = createTestContent();

		x402Mock.hasX402PaymentHeader.mockReturnValue(true);
		x402Mock.settleX402Payment.mockResolvedValue({
			ok: true,
			payerWallet: "0xpayer",
			network: "eip155:84532",
			amountUsd: 0.01,
			paymentRef: "tx-replay",
			paymentResponseHeader: "payment-response-header",
		});

		await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					accept: "application/json",
					"PAYMENT-SIGNATURE": "signed-payment",
				},
			}),
			requestKind: "programmatic",
		});
		await resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, {
				headers: {
					accept: "application/json",
					"PAYMENT-SIGNATURE": "signed-payment",
				},
			}),
			requestKind: "programmatic",
		});

		await expect(repositories.entitlements.listRecent(10)).resolves.toHaveLength(1);
		await expect(repositories.analytics.listRecent(10)).resolves.toEqual([
			expect.objectContaining({
				type: "x402_settled",
				contentId: content.contentId,
				amountUsd: 0.01,
			}),
		]);
		await expect(repositories.readers.listAll()).resolves.toEqual([
			expect.objectContaining({
				wallets: ["0xpayer"],
				grantsCount: 1,
				totalSpentUsd: 0.01,
			}),
		]);
	});

	it("records a paywall view for browser preview responses", async () => {
		const repositories = createTestRepositories();
		const decision = await resolveAccess({
			repositories,
			config: createTestConfig(),
			content: createTestContent(),
			request: new Request("http://localhost:4321/posts/demo-post"),
			requestKind: "browser",
		});

		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			expect(decision.reason).toBe("preview");
		}

		await expect(repositories.analytics.listRecent(5)).resolves.toEqual([
			expect.objectContaining({
				type: "paywall_viewed",
				contentId: "posts/demo-post",
				method: null,
			}),
		]);
	});

	it("disables x402 on production-facing requests when the facilitator URL is not production-safe", async () => {
		const repositories = createTestRepositories();
		const content = createTestContent({
			url: "https://pay.example.com/posts/demo-post",
		});

		x402Mock.getX402Availability.mockReturnValue({
			enabled: false,
			reason:
				"X402_FACILITATOR_URL still points at localhost, so EmDash Memberships cannot accept production-facing x402 payments.",
		});
		x402Mock.hasX402PaymentHeader.mockReturnValue(true);

		const decision = await resolveAccess({
			repositories,
			config: createTestConfig({
				creatorWallet: "0x1111111111111111111111111111111111111111",
				x402FacilitatorUrl: "http://localhost:8545/facilitator",
				publicSiteUrl: "https://pay.example.com",
			}),
			content,
			request: new Request(content.url, {
				headers: {
					accept: "application/json",
					"PAYMENT-SIGNATURE": "signed-payment",
				},
			}),
			requestKind: "programmatic",
		});

		expect(decision.allowed).toBe(false);
		if (!decision.allowed) {
			expect(decision.reason).toBe("preview");
			expect(decision.x402Enabled).toBe(false);
			expect(decision.x402DisabledReason).toBe(
				"X402_FACILITATOR_URL still points at localhost, so EmDash Memberships cannot accept production-facing x402 payments.",
			);
		}
		expect(x402Mock.settleX402Payment).not.toHaveBeenCalled();
	});
});
describe("membership access", () => {
	beforeEach(() => {
		x402Mock.getX402Availability.mockReset();
		x402Mock.getX402Availability.mockReturnValue({ enabled: true });
		x402Mock.hasX402PaymentHeader.mockReset();
		x402Mock.hasX402PaymentHeader.mockReturnValue(false);
		x402Mock.settleX402Payment.mockReset();
	});

	const membershipRule = {
		id: "rule-membership",
		scopeType: "site" as const,
		scopeKey: "default",
		model: "subscription" as const,
		priceUsd: 9,
		interval: "month" as const,
		yearlyPriceUsd: null,
		trialDays: null,
		previewMode: "truncate" as const,
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
	};

	async function subscriber(input: {
		scopeType: "site" | "collection" | "content";
		scopeKey: string;
		expiresAt?: string;
		status?: "active" | "expired" | "refunded";
	}) {
		const repositories = createTestRepositories();
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_reader" }],
			expiresAt: null,
		});
		await repositories.entitlements.create({
			subjectType: "user",
			subjectId: "stripe:cus_reader",
			contentId: "*",
			ruleScopeType: input.scopeType,
			ruleScopeKey: input.scopeKey,
			ruleModel: "subscription",
			accessType: "subscription",
			source: "stripe",
			status: input.status ?? "active",
			amountUsd: 9,
			paymentRef: "stripe_sub:sub_123",
			createdAt: "2026-11-01T00:00:00.000Z",
			expiresAt: input.expiresAt ?? ACTIVE_FUTURE_EXPIRY,
		});
		return { repositories, cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}` };
	}

	function read(
		repositories: ReturnType<typeof createTestRepositories>,
		content: ReturnType<typeof createTestContent>,
		headers: Record<string, string>,
		requestKind: "browser" | "programmatic" = "browser",
	) {
		return resolveAccess({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			content,
			request: new Request(content.url, { headers }),
			requestKind,
		});
	}

	it("opens every entry to a site member", async () => {
		freezeClock();
		const { repositories, cookie } = await subscriber({ scopeType: "site", scopeKey: "default" });
		await repositories.rules.create(membershipRule);

		for (const slug of ["first-post", "second-post"]) {
			const decision = await read(
				repositories,
				createTestContent({ slug, contentId: `posts/${slug}` }),
				{ cookie },
			);
			expect(decision).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
		}
	});

	it("limits a collection membership to its collection", async () => {
		freezeClock();
		const { repositories, cookie } = await subscriber({
			scopeType: "collection",
			scopeKey: "posts",
		});
		await repositories.rules.create({ ...membershipRule, scopeType: "site" });

		const inside = await read(repositories, createTestContent(), { cookie });
		const outside = await read(
			repositories,
			createTestContent({ collection: "guides", contentId: "guides/setup", slug: "setup" }),
			{ cookie },
		);

		expect(inside).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
		expect(outside).toMatchObject({ allowed: false, reason: "preview" });
	});

	it("lets a site member read an entry that is also sold on its own", async () => {
		freezeClock();
		const { repositories, cookie } = await subscriber({ scopeType: "site", scopeKey: "default" });
		const content = createTestContent();
		await repositories.rules.create(membershipRule);
		await repositories.rules.create({
			...membershipRule,
			id: "rule-entry",
			scopeType: "content",
			scopeKey: content.contentId,
			model: "per-article",
			priceUsd: 0.5,
			interval: null,
		});

		const decision = await read(repositories, content, { cookie });

		expect(decision).toMatchObject({
			allowed: true,
			reason: "entitlement_subscription",
			rule: { id: "rule-entry" },
		});
	});

	it.each([
		["lapsed", { expiresAt: "2026-01-01T00:00:00.000Z" }],
		["ended", { status: "expired" as const }],
	])("shows the preview to a member whose membership has %s", async (_label, overrides) => {
		const { repositories, cookie } = await subscriber({
			scopeType: "site",
			scopeKey: "default",
			...overrides,
		});
		await repositories.rules.create(membershipRule);

		const decision = await read(repositories, createTestContent(), { cookie });

		expect(decision).toMatchObject({ allowed: false, reason: "preview", stripeEnabled: false });
	});

	it("shows the preview to a visitor with no membership", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(membershipRule);

		const decision = await read(repositories, createTestContent(), {});

		expect(decision).toMatchObject({ allowed: false, reason: "preview" });
	});

	it("never asks a wallet to pay a membership price over x402", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(membershipRule);
		x402Mock.hasX402PaymentHeader.mockReturnValue(true);

		const decision = await read(
			repositories,
			createTestContent(),
			{ "payment-signature": "signed" },
			"programmatic",
		);

		expect(decision).toMatchObject({ allowed: false, reason: "preview", x402Enabled: false });
		expect(x402Mock.settleX402Payment).not.toHaveBeenCalled();
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});

	it("does not offer card checkout when the site currency is unsupported", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(membershipRule);

		const decide = (currency: string) =>
			resolveAccess({
				repositories,
				config: createTestConfig({
					demoProtectedContentIds: [],
					stripeSecretKey: "sk_test_123",
					currency,
				}),
				content: createTestContent(),
				request: new Request("https://example.com/posts/demo-post"),
				requestKind: "browser",
			});

		expect(await decide("gbp")).toMatchObject({ reason: "preview", stripeEnabled: true });
		expect(await decide("jpy")).toMatchObject({ reason: "preview", stripeEnabled: false });
	});
});

describe("sessions and subjects", () => {
	const perArticleRule = {
		id: "rule-article",
		scopeType: "collection" as const,
		scopeKey: "posts",
		model: "per-article" as const,
		priceUsd: 0.5,
		previewMode: "truncate" as const,
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
	};

	beforeEach(() => {
		x402Mock.getX402Availability.mockReset();
		x402Mock.getX402Availability.mockReturnValue({ enabled: true });
		x402Mock.hasX402PaymentHeader.mockReset();
		x402Mock.hasX402PaymentHeader.mockReturnValue(false);
		x402Mock.settleX402Payment.mockReset();
		x402Mock.settleX402Payment.mockResolvedValue({ ok: false, amountUsd: 0.5 });
	});

	function purchase(subjectType: "wallet" | "user" | "email", subjectId: string, slug: string) {
		return {
			subjectType,
			subjectId,
			contentId: `posts/${slug}`,
			ruleScopeType: "collection" as const,
			ruleScopeKey: "posts",
			ruleModel: "per-article" as const,
			accessType: "single" as const,
			source: "stripe" as const,
			status: "active" as const,
			amountUsd: 0.5,
			paymentRef: `stripe:pi_${slug}`,
			createdAt: "2026-11-01T00:00:00.000Z",
			expiresAt: null,
		};
	}

	function readAs(
		repositories: ReturnType<typeof createTestRepositories>,
		slug: string,
		cookie: string,
	) {
		return resolveAccess({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			content: createTestContent({
				slug,
				contentId: `posts/${slug}`,
				url: `http://localhost:4321/posts/${slug}`,
			}),
			request: new Request(`http://localhost:4321/posts/${slug}`, { headers: { cookie } }),
			requestKind: "browser",
		});
	}

	it("grants nothing to a stored session whose subject is an email", async () => {
		const kv = new InMemoryKv();
		const repositories = createTestRepositories({ kv });
		await repositories.rules.create(perArticleRule);
		await repositories.entitlements.create(purchase("email", "reader@example.com", "one"));
		// A session saved in the single-subject shape, keyed by an email.
		const legacyToken = "legacy-email-session";
		await kv.set(`session:${legacyToken}`, {
			subjectType: "email",
			subjectId: "reader@example.com",
			createdAt: "",
			expiresAt: null,
		});

		expect(await repositories.sessions.get(legacyToken)).toBeNull();
		const decision = await readAs(repositories, "one", `${EM_CASH_SESSION_COOKIE}=${legacyToken}`);
		expect(decision).toMatchObject({ allowed: false, reason: "preview" });
	});

	it("still reads a single-subject session saved before sessions held a list", async () => {
		const kv = new InMemoryKv();
		const repositories = createTestRepositories({ kv });
		await repositories.rules.create(perArticleRule);
		await repositories.entitlements.create(purchase("user", "stripe:cus_a", "one"));
		await kv.set("session:legacy-user-session", {
			subjectType: "user",
			subjectId: "stripe:cus_a",
			createdAt: "",
			expiresAt: null,
		});

		const decision = await readAs(repositories, "one", `${EM_CASH_SESSION_COOKIE}=legacy-user-session`);
		expect(decision).toMatchObject({ allowed: true, reason: "entitlement_exact" });
	});

	it("never matches an entitlement held by an email, even for a session naming it", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(perArticleRule);
		await repositories.entitlements.create(purchase("email", "reader@example.com", "one"));
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "reader@example.com" }],
			expiresAt: null,
		});

		const decision = await readAs(repositories, "one", `${EM_CASH_SESSION_COOKIE}=${token}`);
		expect(decision).toMatchObject({ allowed: false, reason: "preview" });
	});

	it("keeps a card purchase readable after the same browser pays with a wallet", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(perArticleRule);
		await repositories.entitlements.create(purchase("user", "stripe:cus_card", "one"));
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_card" }],
			expiresAt: null,
		});
		x402Mock.hasX402PaymentHeader.mockReturnValue(true);
		x402Mock.settleX402Payment.mockResolvedValue({
			ok: true,
			payerWallet: "0xwallet",
			network: "eip155:84532",
			amountUsd: 0.5,
			paymentRef: "tx-two",
		});

		const paid = await readAs(repositories, "two", `${EM_CASH_SESSION_COOKIE}=${token}`);
		expect(paid).toMatchObject({ allowed: true, reason: "x402_payment" });
		const cookie = paid.cookies.find((item) => item.name === EM_CASH_SESSION_COOKIE);
		expect(cookie?.maxAge).toBe(365 * 24 * 60 * 60);
		expect(await repositories.sessions.get(cookie!.value)).toMatchObject({
			subjects: [
				{ subjectType: "wallet", subjectId: "0xwallet" },
				{ subjectType: "user", subjectId: "stripe:cus_card" },
			],
		});
		// The old token keeps what it held and gains nothing, so a request
		// still carrying it is not signed out.
		expect(await repositories.sessions.get(token)).toMatchObject({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_card" }],
		});

		x402Mock.hasX402PaymentHeader.mockReturnValue(false);
		const session = `${EM_CASH_SESSION_COOKIE}=${cookie!.value}`;
		expect(await readAs(repositories, "one", session)).toMatchObject({ allowed: true });
		expect(await readAs(repositories, "two", session)).toMatchObject({ allowed: true });
	});

	/** 25 Stripe customers, newest first, as a full session holds them. */
	const fullSession = Array.from({ length: 25 }, (_, index) => ({
		subjectType: "user" as const,
		subjectId: `stripe:cus_${String(index).padStart(2, "0")}`,
	}));

	function siteMembership(subjectId: string, paymentRef: string) {
		return {
			...purchase("user", subjectId, "unused"),
			contentId: "*",
			ruleScopeType: "site" as const,
			ruleScopeKey: "default",
			ruleModel: "subscription" as const,
			accessType: "subscription" as const,
			paymentRef,
			expiresAt: "2099-04-07T00:00:00.000Z",
		};
	}

	it("checks a full session's 25 subjects with one entitlement query", async () => {
		const { repositories, counter } = createCountedTestRepositories();
		await repositories.rules.create(perArticleRule);
		// Purchases by other readers, and by the session's other subjects, of other entries.
		for (const [index, subject] of fullSession.slice(0, 24).entries()) {
			await repositories.entitlements.create(purchase("user", subject.subjectId, `other-${index}`));
			await repositories.entitlements.create(purchase("user", `stripe:cus_stranger${index}`, "one"));
		}
		// The membership is held by the oldest subject.
		await repositories.entitlements.create(siteMembership(fullSession[24]!.subjectId, "stripe_sub:sub_last"));
		const { token } = await repositories.sessions.create({ subjects: fullSession, expiresAt: null });
		await repositories.rules.ensureDemoRules(createTestConfig({ demoProtectedContentIds: [] }), new Date().toISOString());

		counter.reset();
		const decision = await readAs(repositories, "one", `${EM_CASH_SESSION_COOKIE}=${token}`);
		expect(decision).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
		expect(counter.byCall["entitlements.query"]).toBe(1);
		// Read the session; entry, path and fallback rule lookups; one entitlement query.
		expect(counter.queries).toBe(ACCESS_CHECK_QUERIES);
	});

	it("still prefers a purchase of the entry to a membership held by a newer subject", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(perArticleRule);
		await repositories.entitlements.create(siteMembership(fullSession[0]!.subjectId, "stripe_sub:sub_new"));
		await repositories.entitlements.create(purchase("user", fullSession[20]!.subjectId, "one"));
		const { token } = await repositories.sessions.create({ subjects: fullSession, expiresAt: null });

		const decision = await readAs(repositories, "one", `${EM_CASH_SESSION_COOKIE}=${token}`);
		expect(decision).toMatchObject({ allowed: true, reason: "entitlement_exact" });
	});

	it("matches the subject's type as well as its ID", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(perArticleRule);
		// Held by a wallet whose address the session names as another kind of subject.
		await repositories.entitlements.create(purchase("wallet", "0xshared", "one"));
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "0xshared" }],
			expiresAt: null,
		});
		expect(await readAs(repositories, "one", `${EM_CASH_SESSION_COOKIE}=${token}`)).toMatchObject({
			allowed: false,
			reason: "preview",
		});
	});

	it("refuses content whose content ID does not match its collection and slug", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(perArticleRule);

		await expect(
			resolveAccess({
				repositories,
				config: createTestConfig({ demoProtectedContentIds: [] }),
				content: createTestContent({ slug: "cheap", contentId: "posts/expensive" }),
				request: new Request("http://localhost:4321/posts/cheap"),
				requestKind: "browser",
			}),
		).rejects.toThrow(/does not match/);
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
	});
});
