import { describe, expect, it, vi } from "vitest";
import type { BillingChange } from "./retention-policy.js";
import type { LifecycleJob } from "../repositories/lifecycle-delivery.js";

vi.mock("../config.js", async () => {
	const { createTestConfig } = await import("../test-utils.js");
	return { getEmCashConfig: vi.fn(() => createTestConfig({ currency: "gbp" })) };
});

import { getEmCashConfig } from "../config.js";
import { createRepositories } from "../repositories/index.js";
import { protectionRuleId } from "../repositories/rules.js";
import { createTestStorage, InMemoryKv, InMemoryStorageCollection } from "../test-utils.js";
import {
	EM_CASH_SESSION_COOKIE,
	type AnalyticsEventRecord,
	type EntitlementRecord,
	type ReaderRecord,
	type RuleRecord,
	type SubscriptionRecord,
} from "../types.js";
import {
	accessInputSchema,
	checkoutInputSchema,
	createEmCashNativePlugin,
	portalInputSchema,
	resolvePublishedCheckoutContent,
	signInInputSchema,
} from "./plugin.js";
import { SIGNIN_LINK_REQUESTED, SIGNIN_UNAVAILABLE } from "./reader-session.js";

describe("native plugin contract", () => {
	it("declares server content access and a bounded raw Stripe webhook", () => {
		const plugin = createEmCashNativePlugin();
		const webhook = plugin.routes?.["stripe-webhook"];

		expect(plugin.capabilities).toEqual(
			expect.arrayContaining(["content:read", "taxonomies:read", "network:request"]),
		);
		expect(webhook).toMatchObject({
			public: true,
			methods: ["POST"],
			request: {
				body: "bytes",
				maxBytes: 1024 * 1024,
				headers: ["stripe-signature"],
			},
			response: "raw",
		});
	});

	it("resolves checkout content by database id and verifies the public slug", async () => {
		const get = vi.fn().mockResolvedValue({
			id: "01J00000000000000000000000",
			slug: "demo-post",
			status: "published",
			data: { title: "Demo Post" },
		});
		const result = await resolvePublishedCheckoutContent(
			{ content: { get }, taxonomies: { getEntryTerms: async () => [] } } as never,
			{
				collection: "posts",
				entryId: "01J00000000000000000000000",
				slug: "demo-post",
			},
			new Request("https://example.com/_emdash/api/plugins/em-cash/checkout"),
		);

		expect(get).toHaveBeenCalledOnce();
		expect(get).toHaveBeenCalledWith(
			"posts",
			"01J00000000000000000000000",
		);
		expect(result).toMatchObject({
			entryId: "01J00000000000000000000000",
			slug: "demo-post",
			contentId: "posts/demo-post",
			title: "Demo Post",
		});
	});

	it("rejects a database id whose current slug does not match", async () => {
		const result = await resolvePublishedCheckoutContent(
			{
				content: {
					get: vi.fn().mockResolvedValue({
						id: "01J00000000000000000000000",
						slug: "renamed-post",
						status: "published",
						data: { title: "Renamed Post" },
					}),
				},
			} as never,
			{
				collection: "posts",
				entryId: "01J00000000000000000000000",
				slug: "demo-post",
			},
			new Request("https://example.com/_emdash/api/plugins/em-cash/checkout"),
		);

		expect(result).toBeNull();
	});
});

describe("checkout input", () => {
	const entryId = "01J00000000000000000000000";

	it("accepts an entry in another collection", () => {
		const result = checkoutInputSchema.safeParse({
			action: "create",
			collection: "videos",
			entryId,
			slug: "morning-flow",
		});

		expect(result.success).toBe(true);
	});

	it.each(["Videos", "1videos", "_videos", "vid eos", "videos/x", "", "a".repeat(64), "../posts"])(
		"rejects the collection name %j",
		(collection) => {
			const result = checkoutInputSchema.safeParse({
				action: "create",
				collection,
				entryId,
				slug: "morning-flow",
			});

			expect(result.success).toBe(false);
		},
	);

	it("accepts the longest valid collection name", () => {
		expect(
			checkoutInputSchema.safeParse({
				action: "create",
				collection: `a${"b".repeat(62)}`,
				entryId,
				slug: "morning-flow",
			}).success,
		).toBe(true);
	});

	it("accepts a plan checkout with a rule ID and a return path", () => {
		const result = checkoutInputSchema.safeParse({
			action: "create",
			ruleId: "01HTESTMEMBERSH1PRVLE00000",
			interval: "year",
			returnPath: "/membership",
		});

		expect(result.success).toBe(true);
	});

	it("requires both a rule ID and a return path for a plan checkout", () => {
		expect(
			checkoutInputSchema.safeParse({ action: "create", ruleId: "rule-site" }).success,
		).toBe(false);
		expect(
			checkoutInputSchema.safeParse({ action: "create", returnPath: "/membership" }).success,
		).toBe(false);
		expect(
			checkoutInputSchema.safeParse({ action: "create", ruleId: "rule-site", returnPath: "" })
				.success,
		).toBe(false);
	});

	it("rejects a create request that mixes both forms or supplies neither", () => {
		const entry = { action: "create", collection: "videos", entryId, slug: "morning-flow" };
		const plan = { action: "create", ruleId: "rule-site", returnPath: "/membership" };

		expect(checkoutInputSchema.safeParse({ ...entry, ruleId: "rule-site" }).success).toBe(false);
		expect(checkoutInputSchema.safeParse({ ...plan, collection: "videos" }).success).toBe(false);
		expect(checkoutInputSchema.safeParse({ ...plan, entryId }).success).toBe(false);
		expect(checkoutInputSchema.safeParse({ ...plan, slug: "morning-flow" }).success).toBe(false);
		expect(checkoutInputSchema.safeParse({ ...entry, ...plan }).success).toBe(false);
		expect(checkoutInputSchema.safeParse({ action: "create" }).success).toBe(false);
	});

	it("rejects malformed return paths and rule IDs", () => {
		expect(
			checkoutInputSchema.safeParse({ action: "create", ruleId: "rule-site", returnPath: 42 })
				.success,
		).toBe(false);
		expect(
			checkoutInputSchema.safeParse({
				action: "create",
				ruleId: "rule-site",
				returnPath: `/${"a".repeat(2048)}`,
			}).success,
		).toBe(false);
		expect(
			checkoutInputSchema.safeParse({
				action: "create",
				ruleId: "rule site",
				returnPath: "/membership",
			}).success,
		).toBe(false);
		expect(
			checkoutInputSchema.safeParse({
				action: "create",
				collection: "posts",
				entryId,
				slug: "demo-post",
				returnPath: 42,
			}).success,
		).toBe(false);
	});

	it("drops a browser-supplied price, currency and scope from a plan checkout", () => {
		const result = checkoutInputSchema.parse({
			action: "create",
			ruleId: "rule-site",
			returnPath: "/membership",
			priceUsd: 0.01,
			currency: "jpy",
			scopeType: "collection",
			title: "Free",
		});

		expect(result).toEqual({
			action: "create",
			ruleId: "rule-site",
			returnPath: "/membership",
		});
	});

	it("still rejects an interval the server does not know", () => {
		expect(
			checkoutInputSchema.safeParse({
				action: "create",
				ruleId: "rule-site",
				interval: "week",
				returnPath: "/membership",
			}).success,
		).toBe(false);
	});
});

describe("checkout content in any collection", () => {
	const request = new Request("https://example.com/_emdash/api/plugins/em-cash/checkout");
	const locator = {
		collection: "videos",
		entryId: "01J00000000000000000000001",
		slug: "morning-flow",
	};

	it("falls back to the slug for a missing title and to /<collection>/<slug> for the URL", async () => {
		const get = vi.fn().mockResolvedValue({
			id: locator.entryId,
			slug: "morning-flow",
			status: "published",
			data: { title: "   " },
		});

		const result = await resolvePublishedCheckoutContent({ content: { get }, taxonomies: { getEntryTerms: async () => [] } } as never, locator, request);

		expect(get).toHaveBeenCalledWith("videos", locator.entryId);
		expect(result).toEqual({
			...locator,
			readFields: expect.any(Function),
			terms: [],
			contentId: "videos/morning-flow",
			title: "morning-flow",
			url: "https://example.com/videos/morning-flow",
		});
	});

	it("uses the entry's public URL when EmDash knows it, keeping only its path", async () => {
		const getPublicUrl = vi.fn().mockResolvedValue("https://cms.example.org/classes/morning-flow");
		const result = await resolvePublishedCheckoutContent(
			{
				content: {
					get: vi.fn().mockResolvedValue({
						id: locator.entryId,
						slug: "morning-flow",
						status: "published",
						data: { title: "Morning flow" },
					}),
					getPublicUrl,
				},
				taxonomies: { getEntryTerms: async () => [] },
			} as never,
			locator,
			request,
		);

		expect(getPublicUrl).toHaveBeenCalledWith("videos", locator.entryId);
		expect(result).toMatchObject({
			title: "Morning flow",
			url: "https://example.com/classes/morning-flow",
		});
	});

	it("falls back when the public URL is unknown or cannot be built", async () => {
		const item = {
			id: locator.entryId,
			slug: "morning-flow",
			status: "published",
			data: { title: "Morning flow" },
		};
		for (const getPublicUrl of [
			vi.fn().mockResolvedValue(null),
			vi.fn().mockRejectedValue(new Error("not routable")),
		]) {
			const result = await resolvePublishedCheckoutContent(
				{ content: { get: vi.fn().mockResolvedValue(item), getPublicUrl }, taxonomies: { getEntryTerms: async () => [] } } as never,
				locator,
				request,
			);
			expect(result?.url).toBe("https://example.com/videos/morning-flow");
		}
	});

	it("rejects drafts, invalid collection names and collections that do not exist", async () => {
		const draft = await resolvePublishedCheckoutContent(
			{
				content: {
					get: vi.fn().mockResolvedValue({
						id: locator.entryId,
						slug: "morning-flow",
						status: "draft",
						data: { title: "Morning flow" },
					}),
				},
			} as never,
			locator,
			request,
		);
		const get = vi.fn();
		const invalid = await resolvePublishedCheckoutContent(
			{ content: { get }, taxonomies: { getEntryTerms: async () => [] } } as never,
			{ ...locator, collection: "Videos;drop" },
			request,
		);
		const missing = await resolvePublishedCheckoutContent(
			{ content: { get: vi.fn().mockRejectedValue(new Error("no such table")) } } as never,
			locator,
			request,
		);

		expect(draft).toBeNull();
		expect(invalid).toBeNull();
		expect(get).not.toHaveBeenCalled();
		expect(missing).toBeNull();
	});
});

describe("membership and plans routes", () => {
	function routeContext(cookie?: string) {
		const storage = {
			lifecycle_jobs: new InMemoryStorageCollection<LifecycleJob>(),
			retention_changes: new InMemoryStorageCollection<BillingChange>(),
			entitlements: new InMemoryStorageCollection<EntitlementRecord>(),
			rules: new InMemoryStorageCollection<RuleRecord>(),
			readers: new InMemoryStorageCollection<ReaderRecord>(),
			analytics_events: new InMemoryStorageCollection<AnalyticsEventRecord>(),
			subscriptions: new InMemoryStorageCollection<SubscriptionRecord>(),
		};
		return {
			storage,
			kv: new InMemoryKv(),
			input: undefined,
			request: new Request("https://example.com/_emdash/api/plugins/em-cash/membership", {
				headers: cookie ? { cookie } : {},
			}),
			requestMeta: { ip: null },
		};
	}

	it("declares both routes public and leaves the membership route uncacheable", () => {
		const plugin = createEmCashNativePlugin();
		const membership = plugin.routes?.membership;
		const plans = plugin.routes?.plans;

		expect(membership).toMatchObject({ public: true });
		// EmDash sends `private, no-store` for any route without `cacheControl`.
		expect(membership).not.toHaveProperty("cacheControl");
		expect(plans).toMatchObject({ public: true });
		expect(plans).not.toHaveProperty("cacheControl");
	});

	it("answers the membership route for a reader without a session", async () => {
		const plugin = createEmCashNativePlugin();
		const result = await plugin.routes!.membership!.handler(routeContext() as never);

		expect(result).toEqual({ isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [], stripeCheckoutAvailable: false });
	});

	it("lists plans through the plans route in the site currency", async () => {
		const plugin = createEmCashNativePlugin();
		const ctx = routeContext();
		const base = {
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			interval: "month",
			yearlyPriceUsd: null,
			trialDays: null,
			createdAt: "2026-11-01T00:00:00.000Z",
			updatedAt: "2026-11-01T00:00:00.000Z",
		} as const;
		await ctx.storage.rules.put("rule-site", {
			...base,
			id: "rule-site",
			scopeType: "site",
			scopeKey: "default",
			model: "subscription",
			priceUsd: 9,
		});
		await ctx.storage.rules.put("rule-one", {
			...base,
			id: "rule-one",
			scopeType: "content",
			scopeKey: "videos/morning-flow",
			model: "subscription",
			priceUsd: 9,
		});

		const result = await plugin.routes!.plans!.handler(ctx as never);

		expect(result).toEqual({
			plans: [
				{
					ruleId: "rule-site",
					name: null,
					description: null,
					scopeType: "site",
					scopeKey: "default",
					offers: [{ interval: "month", price: 9 }],
					trialDays: null,
					currency: "gbp",
					kind: "paid",
					requiresApproval: false,
				},
			],
		});
	});

	it("reads the membership route's session from the cookie only", async () => {
		const plugin = createEmCashNativePlugin();
		const ctx = routeContext(`${EM_CASH_SESSION_COOKIE}=forged-token`);

		const result = await plugin.routes!.membership!.handler(ctx as never);

		expect(result).toEqual({ isMember: false, signedIn: false, memberships: [], billingMemberships: [], pendingRequests: [], stripeCheckoutAvailable: false });
	});
});

function storageCollections() {
	return {
		lifecycle_jobs: new InMemoryStorageCollection<LifecycleJob>(),
		retention_changes: new InMemoryStorageCollection<BillingChange>(),
		entitlements: new InMemoryStorageCollection<EntitlementRecord>(),
		rules: new InMemoryStorageCollection<RuleRecord>(),
		readers: new InMemoryStorageCollection<ReaderRecord>(),
		analytics_events: new InMemoryStorageCollection<AnalyticsEventRecord>(),
		subscriptions: new InMemoryStorageCollection<SubscriptionRecord>(),
	};
}

describe("access route", () => {
	const demoEntryId = "01J00000000000000000000000";
	const draftEntryId = "01J00000000000000000000002";
	const entries: Record<string, { slug: string; status: string; title: string }> = {
		[`posts/${demoEntryId}`]: { slug: "demo-post", status: "published", title: "Server title" },
		[`posts/${draftEntryId}`]: { slug: "draft-post", status: "draft", title: "Draft" },
	};

	function accessContext(input: unknown) {
		const storage = storageCollections();
		const get = vi.fn(async (collection: string, id: string) => {
			const entry = entries[`${collection}/${id}`];
			return entry ? { id, slug: entry.slug, status: entry.status, data: { title: entry.title } } : null;
		});
		return {
			storage,
			kv: new InMemoryKv(),
			content: { get },
			input,
			request: new Request("https://example.com/posts/demo-post", {
				headers: { accept: "text/html" },
			}),
			requestMeta: { ip: null },
		};
	}

	function callAccess(ctx: ReturnType<typeof accessContext>) {
		return createEmCashNativePlugin().routes!.access!.handler(ctx as never);
	}

	it("accepts only a locator and a request kind", () => {
		const locator = { collection: "posts", entryId: demoEntryId, slug: "demo-post" };

		const parsed = accessInputSchema.parse({
			locator,
			requestKind: "browser",
			title: "Attacker title",
			url: "https://evil.example/",
			contentId: "posts/expensive",
		});
		expect(parsed).toEqual({ locator, requestKind: "browser" });

		// The old shape, where the caller described the content, is refused.
		expect(
			accessInputSchema.safeParse({
				content: { ...locator, contentId: "posts/demo-post", title: "t", url: "https://example.com/" },
				requestKind: "browser",
			}).success,
		).toBe(false);
		expect(
			accessInputSchema.safeParse({
				locator: { ...locator, collection: "../posts" },
				requestKind: "browser",
			}).success,
		).toBe(false);
	});

	it("derives term protection from CMS assignments and withholds a decision when they cannot be read", async () => {
		const ctx = accessContext({
			locator: { collection: "posts", entryId: demoEntryId, slug: "demo-post" },
			requestKind: "browser",
		});
		const id = await protectionRuleId("tag", "press-id");
		await ctx.storage.rules.put(id, {
			id, scopeType: "tag", scopeKey: "press-id", requiredPlanId: "missing-plan", model: "subscription",
			priceUsd: 5, previewMode: "truncate", previewWords: 5, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-11-01", updatedAt: "2026-11-01",
		});
		await expect(callAccess(ctx)).rejects.toMatchObject({ code: "TAXONOMIES_UNAVAILABLE" });
		const getEntryTerms = vi.fn().mockResolvedValue([
			{ taxonomy: "tag", id: "press-id", label: "Press", translationGroup: "press-id" },
		]);
		const locator = { collection: "posts", entryId: demoEntryId, slug: "demo-post" };
		const entry = await resolvePublishedCheckoutContent({ ...ctx, taxonomies: { getEntryTerms } } as never, locator, ctx.request);
		expect(getEntryTerms).toHaveBeenCalledWith("posts", demoEntryId);
		expect(entry?.terms).toEqual([{ taxonomy: "tag", id: "press-id", label: "Press" }]);
		getEntryTerms.mockRejectedValue(new Error("CMS unavailable"));
		await expect(callAccess({ ...ctx, ...{ taxonomies: { getEntryTerms } } })).rejects.toThrow("CMS unavailable");
	});

	it("takes the title and URL from the published entry, not the caller", async () => {
		const ctx = accessContext({
			locator: { collection: "posts", entryId: demoEntryId, slug: "demo-post" },
			requestKind: "browser",
		});

		const result = (await callAccess(ctx)) as { decision: { allowed: boolean } };

		expect(result.decision.allowed).toBe(false);
		const viewed = (await ctx.storage.analytics_events.query()).items.map((item) => item.data);
		expect(viewed).toEqual([
			expect.objectContaining({
				type: "paywall_viewed",
				contentId: "posts/demo-post",
				metadata: expect.objectContaining({ contentTitle: "Server title" }),
			}),
		]);
	});

	it.each([
		["an unknown entry", { collection: "posts", entryId: "01J0000000000000000000000Z", slug: "demo-post" }],
		["an unpublished entry", { collection: "posts", entryId: draftEntryId, slug: "draft-post" }],
		["a slug that is not the entry's", { collection: "posts", entryId: demoEntryId, slug: "cheap-post" }],
		[
			"an entry ID from another collection",
			{ collection: "cheap", entryId: demoEntryId, slug: "demo-post" },
		],
	])("refuses %s and records nothing", async (_label, locator) => {
		const ctx = accessContext({ locator, requestKind: "programmatic" });

		await expect(callAccess(ctx)).rejects.toMatchObject({ status: 404 });
		expect((await ctx.storage.analytics_events.query()).items).toHaveLength(0);
		expect((await ctx.storage.entitlements.query()).items).toHaveLength(0);
	});
});

describe("checkout return rate limit", () => {
	function checkoutContext(input: unknown, options: { cookie?: string; ip?: string | null; kv?: InMemoryKv } = {}) {
		return {
			storage: storageCollections(),
			kv: options.kv ?? new InMemoryKv(),
			content: { get: vi.fn(async () => null) },
			input,
			request: new Request("https://example.com/posts/demo-post", {
				headers: options.cookie ? { cookie: options.cookie } : {},
			}),
			requestMeta: { ip: options.ip ?? null },
		};
	}

	function callCheckout(ctx: ReturnType<typeof checkoutContext>) {
		return createEmCashNativePlugin().routes!.checkout!.handler(ctx as never);
	}

	const finalize = { action: "finalize", sessionId: "cs_test_1" };

	it("accepts only a well-formed Checkout Session ID", () => {
		for (const sessionId of ["cs_test_a1B2", "cs_live_a1B2_c3"]) {
			expect(checkoutInputSchema.safeParse({ action: "finalize", sessionId }).success).toBe(true);
		}
		for (const sessionId of ["", "cs_missing", "pi_123", "cs_test_a/b", "cs_test_<x>", `cs_test_${"a".repeat(241)}`]) {
			expect(checkoutInputSchema.safeParse({ action: "finalize", sessionId }).success).toBe(false);
		}
	});

	it("allows ten returns a minute per reader, in a bucket of their own", async () => {
		const kv = new InMemoryKv();
		const cookie = "em_cash_reader=reader-1";
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await expect(callCheckout(checkoutContext(finalize, { cookie, kv }))).resolves.toBeDefined();
		}
		await expect(callCheckout(checkoutContext(finalize, { cookie, kv }))).rejects.toMatchObject({
			status: 429,
			message: expect.stringMatching(/Too many checkout return attempts/),
		});

		// Starting a checkout is counted separately and still allowed.
		await expect(
			callCheckout(
				checkoutContext(
					{ action: "create", collection: "posts", entryId: "01J00000000000000000000000", slug: "demo-post" },
					{ cookie, kv },
				),
			),
		).resolves.toBeDefined();
		// Another reader is not affected.
		await expect(
			callCheckout(checkoutContext(finalize, { cookie: "em_cash_reader=reader-2", kv })),
		).resolves.toBeDefined();
	});

	it("counts by IP address when EmDash knows it, whatever the cookie", async () => {
		const kv = new InMemoryKv();
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await callCheckout(
				checkoutContext(finalize, { cookie: `em_cash_reader=r${attempt}`, ip: "203.0.113.9", kv }),
			);
		}
		await expect(
			callCheckout(checkoutContext(finalize, { cookie: "em_cash_reader=fresh", ip: "203.0.113.9", kv })),
		).rejects.toMatchObject({ status: 429 });
	});

	it("does not put every cookieless return in one shared bucket", async () => {
		const kv = new InMemoryKv();
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await callCheckout(checkoutContext(finalize, { kv }));
		}
		await expect(callCheckout(checkoutContext(finalize, { kv }))).rejects.toMatchObject({
			status: 429,
		});
		await expect(
			callCheckout(checkoutContext({ action: "finalize", sessionId: "cs_test_2" }, { kv })),
		).resolves.toBeDefined();
	});
});

describe("portal input", () => {
	it("accepts a rule ID and a return path, and nothing that names a customer", () => {
		expect(
			portalInputSchema.parse({
				returnPath: "/membership",
				ruleId: "01HTESTPAGESPAN00000000000",
				customerId: "cus_victim",
				email: "victim@example.com",
			}),
		).toEqual({ returnPath: "/membership", ruleId: "01HTESTPAGESPAN00000000000" });
		expect(portalInputSchema.safeParse({ ruleId: "rule site" }).success).toBe(false);
	});
});

describe("sign-in route", () => {
	function signInContext(
		input: unknown,
		options: {
			kv?: InMemoryKv;
			storage?: ReturnType<typeof storageCollections>;
			email?: { send: (message: unknown) => Promise<void> };
			ip?: string | null;
			cookie?: string;
		} = {},
	) {
		return {
			storage: options.storage ?? storageCollections(),
			kv: options.kv ?? new InMemoryKv(),
			input,
			// A local request (the test config's site URL is localhost) whose
			// Host header names another site. The link must ignore the header.
			request: new Request("http://localhost:4321/_emdash/api/plugins/em-cash/signin", {
				method: "POST",
				headers: {
					host: "evil.example",
					"x-forwarded-host": "evil.example",
					...(options.cookie ? { cookie: options.cookie } : {}),
				},
			}),
			requestMeta: { ip: options.ip === undefined ? "203.0.113.20" : options.ip },
			site: { name: "Demo", url: "", locale: "en" },
			log: { warn: vi.fn(), info: vi.fn(), error: vi.fn(), debug: vi.fn() },
			...(options.email ? { email: options.email } : {}),
		};
	}

	function callSignIn(ctx: ReturnType<typeof signInContext>) {
		return createEmCashNativePlugin().routes!.signin!.handler(ctx as never);
	}

	async function storageWithReader(email: string) {
		const storage = storageCollections();
		await storage.readers.put("reader-1", {
			id: "reader-1",
			wallets: [],
			stripeCustomerId: "cus_known",
			email,
			emailKey: email,
			grantsCount: 1,
			totalSpentUsd: 9,
			createdAt: "2026-11-01T00:00:00.000Z",
			updatedAt: "2026-11-01T00:00:00.000Z",
		});
		return storage;
	}

	it("is public, declares email:send, and keeps grants out of every public route", () => {
		const plugin = createEmCashNativePlugin();
		expect(plugin.capabilities).toEqual(expect.arrayContaining(["email:send"]));
		expect(plugin.routes?.signin).toMatchObject({ public: true });
		expect(plugin.routes?.signin).not.toHaveProperty("cacheControl");
		// The admin route, which gives and revokes access, is never public.
		expect(plugin.routes?.admin).not.toHaveProperty("public", true);
		for (const [name, route] of Object.entries(plugin.routes ?? {})) {
			if ((route as { public?: boolean }).public) expect(name).not.toBe("admin");
		}
	});

	it("accepts sign-in, purchase verification, completion and sign-out actions", () => {
		expect(signInInputSchema.safeParse({ action: "request", email: "a@b.co" }).success).toBe(true);
		expect(signInInputSchema.safeParse({ action: "request-purchase", email: "a@b.co", returnPath: "/membership" }).success).toBe(true);
		expect(
			signInInputSchema.safeParse({ action: "request", email: "a@b.co", returnPath: "/membership" })
				.success,
		).toBe(true);
		expect(signInInputSchema.safeParse({ action: "complete", token: "x" }).success).toBe(true);
		expect(signInInputSchema.safeParse({ action: "signout" }).success).toBe(true);
		for (const input of [
			{ action: "grant", email: "a@b.co" },
			{ action: "verify", token: "x" },
			{ email: "a@b.co" },
			{},
			null,
		]) {
			expect(signInInputSchema.safeParse(input).success).toBe(false);
		}
	});

	it("refuses oversized input", () => {
		expect(signInInputSchema.safeParse({ action: "request-purchase", email: `${"a".repeat(320)}@b.co` }).success).toBe(false);
		expect(
			signInInputSchema.safeParse({ action: "request", email: `${"a".repeat(320)}@b.co` }).success,
		).toBe(false);
		expect(signInInputSchema.safeParse({ action: "complete", token: "a".repeat(257) }).success).toBe(
			false,
		);
		expect(
			signInInputSchema.safeParse({
				action: "request",
				email: "a@b.co",
				returnPath: `/${"a".repeat(2048)}`,
			}).success,
		).toBe(false);
	});

	it.each(["https://evil.example/", "//evil.example", "/\\evil.example", "/\tevil", "evil", ""])(
		"refuses the return path %j",
		(returnPath) => {
			expect(signInInputSchema.safeParse({ action: "request-purchase", email: "a@b.co", returnPath }).success).toBe(false);
			expect(
				signInInputSchema.safeParse({ action: "request", email: "a@b.co", returnPath }).success,
			).toBe(false);
		},
	);

	it("drops anything the browser adds, such as a subject or a customer", () => {
		expect(
			signInInputSchema.parse({
				action: "complete",
				token: "abc",
				subjectId: "member:victim@example.com",
				customerId: "cus_victim",
			}),
		).toEqual({ action: "complete", token: "abc" });
	});

	// Decision 19: the public `signin` route's "complete" action takes exactly
	// `{ action, token }`. "Nothing else from the browser is read" -- not even
	// a harmless-looking display preference such as a locale, which anyone who
	// has (or guesses, or intercepts) a token could otherwise set by POSTing
	// to this route directly, bypassing every origin check the theme applies
	// to its own in-process call.
	it("never accepts a locale on the public complete action", () => {
		expect(
			signInInputSchema.parse({ action: "complete", token: "abc", locale: "fr" }),
		).toEqual({ action: "complete", token: "abc" });
		expect(
			signInInputSchema.safeParse({ action: "complete", token: "abc", locale: "fr" }).success,
		).toBe(true);
	});

	it("sends the link after answering, and answers an unknown address the same way", async () => {
		const send = vi.fn(async () => undefined);
		const storage = await storageWithReader("known@example.com");

		const known = await callSignIn(
			signInContext({ action: "request", email: "known@example.com" }, { storage, email: { send } }),
		);
		const unknown = await callSignIn(
			signInContext({ action: "request", email: "nobody@example.com" }, { storage, email: { send } }),
		);
		expect(known).toEqual({ ok: true, message: SIGNIN_LINK_REQUESTED });
		expect(unknown).toEqual(known);

		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
		const message = (send.mock.calls[0] as unknown[])[0] as { to: string; subject: string; text: string };
		expect(message.to).toBe("known@example.com");
		expect(message.subject).toBe("Your sign-in link for Demo");
		// The test config's site URL, not the request's host.
		expect(message.text).toContain("http://localhost:4321/account?em_cash_token=");
		expect(message.text).not.toContain("evil.example");
	});

	it("verifies a new purchaser's mailbox through the distinct action without granting a session", async () => {
		const send = vi.fn(async () => undefined);
		const storage = await storageWithReader("known@example.com");
		const outputs = [];
		for (const email of ["known@example.com", "new@example.com"]) {
			outputs.push(await callSignIn(signInContext({ action: "request-purchase", email, returnPath: "/membership" }, { storage, email: { send } })));
		}
		expect(outputs[0]).toEqual(outputs[1]);
		expect(outputs[0]).not.toHaveProperty("cookies");
		await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
		expect(send).toHaveBeenCalledWith(expect.objectContaining({ to: "new@example.com", subject: "Verify your email for Demo" }));
	});

	it("does not let purchase verification bypass the ordinary sign-in IP limit", async () => {
		const kv = new InMemoryKv();
		const send = vi.fn(async () => undefined);
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await callSignIn(signInContext({ action: "request", email: `r${attempt}@example.com` }, { kv, email: { send } }));
		}
		await expect(callSignIn(signInContext({ action: "request-purchase", email: "new@example.com" }, { kv, email: { send } }))).rejects.toMatchObject({ status: 429 });
		expect(send).not.toHaveBeenCalled();
	});

	it("uses an hourly client limit only for requests for links", async () => {
		const config = getEmCashConfig();
		const kv = new InMemoryKv();
		const request = (action: string, ip: string) => callSignIn(signInContext({ action, email: "known@example.com" }, { kv, ip }));
		const ip = "203.0.113.1";
		const start = Date.parse("2026-12-01T10:00:00Z");
		vi.useFakeTimers({ toFake: ["Date"] });
		try {
			vi.setSystemTime(start);
			await vi.mocked(getEmCashConfig).withImplementation(
				() => ({ ...config, readerSignIn: { ...config.readerSignIn, maxLinksPerIpPerHour: 2 } }),
				async () => {
					await request("request", ip);
					await request("request-purchase", ip);
					await expect(request("request-signup", ip)).rejects.toMatchObject({ status: 429 });
					await request("request", "203.0.113.2");
					await expect(callSignIn(signInContext({ action: "complete", token: "invalid" }, { kv, ip }))).resolves.toMatchObject({ ok: false });
					vi.setSystemTime(start + 3_599_999);
					await expect(request("request", ip)).rejects.toMatchObject({ status: 429 });
					vi.setSystemTime(start + 3_600_000);
					await request("request-signup", ip);
				},
			);
		} finally {
			vi.useRealTimers();
		}
	});

	/**
	 * EmDash 1.4's method gate for a plugin route, from `dispatchPluginApiRequest`
	 * (dist/http-route-dispatch): a method the route's `methods` does not list
	 * is answered 405 before the input is parsed or the handler runs. It is
	 * mirrored here because that module imports Astro's virtual modules and
	 * cannot load under vitest; scripts/test-http-boundaries.mjs checks the
	 * real one over HTTP.
	 */
	async function overHttp(method: "GET" | "POST", input: unknown, ctx: ReturnType<typeof signInContext>) {
		const route = createEmCashNativePlugin().routes!.signin! as { methods?: string[] };
		if (route.methods && !route.methods.includes(method)) return { status: 405, data: null };
		return { status: 200, data: await callSignIn({ ...ctx, input } as never) };
	}

	it("only accepts POST, so a cross-site GET can neither sign a reader out nor use up a link", async () => {
		expect(createEmCashNativePlugin().routes?.signin).toMatchObject({ methods: ["POST"] });
		const kv = new InMemoryKv();
		const storage = await storageWithReader("known@example.com");
		const repositories = createRepositories({ storage, kv });
		const { token: sessionToken } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_known" }],
			expiresAt: null,
		});
		const cookie = `${EM_CASH_SESSION_COOKIE}=${sessionToken}`;

		// `?action=signout` with the reader's cookie: refused, the session stands.
		const signout = { action: "signout" };
		expect(await overHttp("GET", signout, signInContext(signout, { kv, storage, cookie }))).toEqual({
			status: 405,
			data: null,
		});
		expect(await repositories.sessions.get(sessionToken)).not.toBeNull();

		// A link opened as `?action=complete&token=…`: refused, and the link still works.
		const send = vi.fn(async () => undefined);
		await callSignIn(
			signInContext({ action: "request", email: "known@example.com" }, { kv, storage, email: { send } }),
		);
		await vi.waitFor(() => expect(send).toHaveBeenCalledOnce());
		const text = ((send.mock.calls[0] as unknown[])[0] as { text: string }).text;
		const linkToken = /em_cash_token=([A-Za-z0-9_-]+)/.exec(text)![1]!;
		const complete = { action: "complete", token: linkToken };
		expect((await overHttp("GET", complete, signInContext(complete, { kv, storage }))).status).toBe(405);
		const completed = await overHttp("POST", complete, signInContext(complete, { kv, storage }));
		expect(completed).toMatchObject({ status: 200, data: { ok: true } });

		// A POST signs out as before.
		await overHttp("POST", signout, signInContext(signout, { kv, storage, cookie }));
		expect(await repositories.sessions.get(sessionToken)).toBeNull();
	});

	it("restricts checkout and the billing portal to POST, and leaves the read-only routes open to GET", () => {
		const routes = createEmCashNativePlugin().routes!;
		expect(routes.checkout).toMatchObject({ methods: ["POST"] });
		expect(routes.portal).toMatchObject({ methods: ["POST"] });
		expect(routes["stripe-webhook"]).toMatchObject({ methods: ["POST"] });
		for (const name of ["access", "membership", "plans"] as const) {
			expect(routes[name]).not.toHaveProperty("methods");
		}
	});

	it("answers that email sign-in is not set up when EmDash gives it no email access", async () => {
		const storage = await storageWithReader("known@example.com");
		const result = await callSignIn(
			signInContext({ action: "request", email: "known@example.com" }, { storage }),
		);
		expect(result).toEqual({ ok: false, message: SIGNIN_UNAVAILABLE });
	});

	it("rate limits requests and completions per client, each in its own bucket", async () => {
		const kv = new InMemoryKv();
		const send = vi.fn(async () => undefined);
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await callSignIn(
				signInContext({ action: "request", email: `r${attempt}@example.com` }, { kv, email: { send } }),
			);
		}
		await expect(
			callSignIn(signInContext({ action: "request", email: "r@example.com" }, { kv, email: { send } })),
		).rejects.toMatchObject({ status: 429, message: expect.stringMatching(/Too many sign-in attempts/) });

		for (let attempt = 0; attempt < 10; attempt += 1) {
			await callSignIn(signInContext({ action: "complete", token: "x" }, { kv }));
		}
		await expect(callSignIn(signInContext({ action: "complete", token: "x" }, { kv }))).rejects.toMatchObject({
			status: 429,
		});
		// Checkout is not affected.
		await expect(
			createEmCashNativePlugin().routes!.checkout!.handler({
				...signInContext({ action: "finalize", sessionId: "cs_test_1" }, { kv }),
				content: { get: vi.fn(async () => null) },
			} as never),
		).resolves.toBeDefined();
	});

	describe("signing out of other devices", () => {
		async function twoSessionsForOneSubject(kv: InMemoryKv) {
			const repositories = createRepositories({ storage: storageCollections(), kv });
			const subjects = [{ subjectType: "user" as const, subjectId: "stripe:cus_both" }];
			const thisDevice = await repositories.sessions.create({ subjects, expiresAt: null });
			const otherDevice = await repositories.sessions.create({ subjects, expiresAt: null });
			return { thisDevice, otherDevice };
		}

		it("revokes the other session and reissues a working cookie for this one", async () => {
			const kv = new InMemoryKv();
			const { thisDevice, otherDevice } = await twoSessionsForOneSubject(kv);

			const result = await callSignIn(
				signInContext({ action: "signout-others" }, { kv, cookie: `em_cash_session=${thisDevice.token}` }),
			);

			expect(result).toMatchObject({ ok: true });
			const newToken = result.cookies![0]!.value;
			expect(newToken).not.toBe(thisDevice.token);
			const repositories = createRepositories({ storage: storageCollections(), kv });
			expect(await repositories.sessions.get(otherDevice.token)).toBeNull();
			expect(await repositories.sessions.get(thisDevice.token)).toBeNull();
			expect(await repositories.sessions.get(newToken)).not.toBeNull();
		});

		it("is rejected over GET like every other signin action, and revokes nothing", async () => {
			const kv = new InMemoryKv();
			const { thisDevice, otherDevice } = await twoSessionsForOneSubject(kv);
			const cookie = `em_cash_session=${thisDevice.token}`;

			const refused = await overHttp("GET", { action: "signout-others" }, signInContext({ action: "signout-others" }, { kv, cookie }));
			expect(refused).toEqual({ status: 405, data: null });

			const repositories = createRepositories({ storage: storageCollections(), kv });
			expect(await repositories.sessions.get(thisDevice.token)).not.toBeNull();
			expect(await repositories.sessions.get(otherDevice.token)).not.toBeNull();
		});

		it("shares the per-client rate limit bucket pattern: its own bucket, separate from request and complete", async () => {
			const kv = new InMemoryKv();
			for (let attempt = 0; attempt < 10; attempt += 1) {
				await callSignIn(signInContext({ action: "signout-others" }, { kv }));
			}
			await expect(callSignIn(signInContext({ action: "signout-others" }, { kv }))).rejects.toMatchObject({
				status: 429,
			});
			// A full "signout-others" bucket does not touch "request" or "complete".
			await expect(
				callSignIn(signInContext({ action: "request", email: "fresh@example.com" }, { kv })),
			).resolves.toBeDefined();
			await expect(callSignIn(signInContext({ action: "complete", token: "x" }, { kv }))).resolves.toBeDefined();
		});

		it("answers plainly, with no cookie, for a browser with no session", async () => {
			const result = await callSignIn(signInContext({ action: "signout-others" }));
			expect(result.ok).toBe(false);
			expect(result.cookies ?? []).toEqual([]);
		});

		it("drops anything the browser adds", () => {
			expect(signInInputSchema.parse({ action: "signout-others", subjectId: "stripe:cus_victim" })).toEqual({
				action: "signout-others",
			});
		});
	});

	it("refuses a bad token with no cookie", async () => {
		const result = await callSignIn(signInContext({ action: "complete", token: "A".repeat(43) }));
		expect(result).toEqual({
			ok: false,
			message: "This sign-in link is not valid or has expired. Ask for a new one.",
		});
		expect(result).not.toHaveProperty("cookies");
	});
});

describe("admin status page", () => {
	function adminContext(input: unknown, email?: unknown) {
		return {
			storage: storageCollections(),
			kv: new InMemoryKv(),
			input,
			request: new Request("https://example.com/_emdash/api/plugins/em-cash/admin", { method: "POST" }),
			requestMeta: { ip: null },
			...(email ? { email } : {}),
		};
	}

	const warning = "Members cannot sign in by email until an email provider is set up";

	it("warns when the site cannot send email", async () => {
		const result = await createEmCashNativePlugin().routes!.admin!.handler(
			adminContext({ type: "block_action", page: "/status", action_id: "show_ops" }) as never,
		);
		expect(JSON.stringify(result)).toContain(warning);
	});

	it("does not warn when an email provider is set up", async () => {
		const result = await createEmCashNativePlugin().routes!.admin!.handler(
			adminContext(
				{ type: "block_action", page: "/status", action_id: "show_ops" },
				{ send: async () => undefined },
			) as never,
		);
		expect(JSON.stringify(result)).not.toContain(warning);
	});
});

describe("plans on request and joinable free plans: routes and admin pages", () => {
	function fullContext(input: unknown, options: { cookie?: string; ip?: string | null; kv?: InMemoryKv; user?: { id: string; role: number } } = {}) {
		return {
			storage: createTestStorage(),
			kv: options.kv ?? new InMemoryKv(),
			input,
			user: options.user,
			request: new Request("https://example.com/_emdash/api/plugins/em-cash/free-plan", {
				method: "POST",
				headers: options.cookie ? { cookie: options.cookie } : {},
			}),
			requestMeta: { ip: options.ip ?? null },
		};
	}

	it("declares the free-plan and membership-request routes public, POST only", () => {
		const plugin = createEmCashNativePlugin();
		for (const name of ["free-plan", "membership-request"] as const) {
			expect(plugin.routes![name]).toMatchObject({ public: true, methods: ["POST"] });
		}
	});

	it("rate limits the free-plan route per client, in its own bucket from checkout", async () => {
		const plugin = createEmCashNativePlugin();
		const call = (ctx: ReturnType<typeof fullContext>) => plugin.routes!["free-plan"]!.handler(ctx as never);
		const kv = new InMemoryKv();
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await expect(call(fullContext({ action: "join", ruleId: "does-not-exist" }, { ip: "203.0.113.5", kv }))).resolves.toBeDefined();
		}
		await expect(call(fullContext({ action: "join", ruleId: "does-not-exist" }, { ip: "203.0.113.5", kv }))).rejects.toMatchObject({
			status: 429,
			message: expect.stringMatching(/Too many free plan attempts/),
		});
		// A different bucket (checkout) for the same IP is unaffected.
		await expect(
			plugin.routes!.checkout!.handler(fullContext({ action: "finalize", sessionId: "cs_test_abc" }, { ip: "203.0.113.5", kv }) as never),
		).resolves.toBeDefined();
	});

	it("rate limits the membership-request route per client, separately from free-plan", async () => {
		const plugin = createEmCashNativePlugin();
		const call = (ctx: ReturnType<typeof fullContext>) => plugin.routes!["membership-request"]!.handler(ctx as never);
		const kv = new InMemoryKv();
		for (let attempt = 0; attempt < 10; attempt += 1) {
			await expect(call(fullContext({ action: "apply", ruleId: "does-not-exist" }, { ip: "203.0.113.9", kv }))).resolves.toBeDefined();
		}
		await expect(call(fullContext({ action: "apply", ruleId: "does-not-exist" }, { ip: "203.0.113.9", kv }))).rejects.toMatchObject({
			status: 429,
			message: expect.stringMatching(/Too many plan application attempts/),
		});
	});

	it("refuses an anonymous or a non-administrator free-plan admin page, and lists /free-plans and /members/requests on the admin pages list", async () => {
		const { emCashAdminPages } = await import("./plugin.js");
		expect(emCashAdminPages.map((page) => page.path)).toEqual(expect.arrayContaining(["/free-plans", "/members/requests"]));
		const plugin = createEmCashNativePlugin();
		const adminCall = (page: string, user?: { id: string; role: number }) =>
			plugin.routes!.admin!.handler(fullContext({ type: "page_load", page }, { user }) as never);
		await expect(adminCall("/free-plans")).rejects.toMatchObject({ status: 403 });
		await expect(adminCall("/free-plans", { id: "editor", role: 40 })).rejects.toMatchObject({ status: 403 });
		await expect(adminCall("/free-plans", { id: "owner", role: 50 })).resolves.toBeDefined();
		await expect(adminCall("/members/requests")).rejects.toMatchObject({ status: 403 });
		await expect(adminCall("/members/requests", { id: "owner", role: 50 })).resolves.toBeDefined();
	});
});

