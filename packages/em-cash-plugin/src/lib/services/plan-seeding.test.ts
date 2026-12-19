import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { parseSeedPlans } from "../plan-config.js";
import {
	createCountedTestRepositories,
	createTestConfig,
	createTestContent,
	createTestRepositories,
} from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE, type EmCashConfig, type RuleRecord } from "../types.js";
import { resolveAccess } from "./access.js";
import { buildAdminResponse } from "./admin.js";
import {
	ensureSeededPlans,
	resetPlanSeedingForTests,
	seedPlanWarnings,
} from "./plan-seeding.js";

const NOW = new Date("2026-11-10T12:00:00.000Z");

/** Bronze, Silver and Gold on the videos collection: the example in the README. */
const EXAMPLE = JSON.stringify([
	{ id: "plan-bronze", name: "Bronze", scopeType: "collection", scopeKey: "videos", price: 0.3, interval: "month" },
	{ id: "plan-silver", name: "Silver", scopeType: "collection", scopeKey: "videos", price: 0.5, interval: "month" },
	{ id: "plan-gold", name: "Gold", scopeType: "collection", scopeKey: "videos", price: 1, interval: "month" },
]);

function configWith(raw: string, overrides: Partial<EmCashConfig> = {}): EmCashConfig {
	const parsed = parseSeedPlans(raw);
	return createTestConfig({
		// The example's cheapest plan is 30p, which only pounds allow.
		currency: "gbp",
		demoProtectedContentIds: [],
		seedPlans: parsed.plans,
		seedPlansError: parsed.error,
		...overrides,
	});
}

function seed(
	repositories: ReturnType<typeof createTestRepositories>,
	config: EmCashConfig,
	now: Date = NOW,
) {
	return ensureSeededPlans({ repositories, config, now });
}

beforeEach(() => {
	resetPlanSeedingForTests();
});

afterEach(() => {
	vi.restoreAllMocks();
});

describe("plans from EM_CASH_SEED_PLANS", () => {
	it("creates the configured plans once, in the order listed", async () => {
		const repositories = createTestRepositories();
		const config = configWith(EXAMPLE);

		await seed(repositories, config);

		const plans = await repositories.rules.listByScope("collection", "videos");
		expect(plans.map((plan) => [plan.id, plan.name, plan.priceUsd, plan.interval])).toEqual([
			["plan-bronze", "Bronze", 0.3, "month"],
			["plan-silver", "Silver", 0.5, "month"],
			["plan-gold", "Gold", 1, "month"],
		]);
		expect(plans[0]).toMatchObject({
			model: "subscription",
			previewMode: "truncate",
			previewWords: config.defaultPreviewWords,
			yearlyPriceUsd: null,
			trialDays: null,
		});
		expect(plans[0]).not.toHaveProperty("description");
		// The first listed is the oldest, so it is the one that gates an entry.
		expect((await repositories.rules.resolveForContent("videos", "videos/one"))?.id).toBe(
			"plan-bronze",
		);
		expect(await repositories.planSeeds.get()).toMatchObject({
			seeded: ["plan-bronze", "plan-silver", "plan-gold"],
			skipped: [],
		});

		// Another process seeds again: nothing changes.
		resetPlanSeedingForTests();
		await seed(repositories, config, new Date("2026-11-11T00:00:00.000Z"));
		expect(await repositories.rules.listByScope("collection", "videos")).toEqual(plans);
	});

	it("never overwrites a plan the admin has edited", async () => {
		const repositories = createTestRepositories();
		const config = configWith(EXAMPLE);
		await seed(repositories, config);
		await repositories.rules.update("plan-silver", {
			name: "Silver (edited)",
			priceUsd: 0.75,
			updatedAt: "2026-11-10T13:00:00.000Z",
		});

		resetPlanSeedingForTests();
		await seed(repositories, config);

		expect(await repositories.rules.get("plan-silver")).toMatchObject({
			name: "Silver (edited)",
			priceUsd: 0.75,
		});
	});

	it("does not bring back a plan deleted in the admin", async () => {
		const repositories = createTestRepositories();
		const config = configWith(EXAMPLE);
		await seed(repositories, config);
		await buildAdminResponse({
			repositories,
			config,
			page: "/status",
			interaction: { type: "block_action", action_id: "delete_rule", value: "plan-gold" },
			now: NOW,
		});
		expect(await repositories.rules.get("plan-gold")).toBeNull();

		// The next request in this process, and a new process.
		await seed(repositories, config);
		resetPlanSeedingForTests();
		await seed(repositories, config);

		expect(await repositories.rules.get("plan-gold")).toBeNull();
		expect(await repositories.rules.listByScope("collection", "videos")).toHaveLength(2);
	});

	it("leaves a rule that already has the plan's ID alone, and does not recreate it later", async () => {
		const repositories = createTestRepositories();
		const existing: RuleRecord = {
			id: "plan-silver",
			scopeType: "collection",
			scopeKey: "videos",
			model: "subscription",
			priceUsd: 9,
			interval: "month",
			previewMode: "truncate",
			previewWords: 50,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
		};
		await repositories.rules.create(existing);
		const config = configWith(EXAMPLE);

		await seed(repositories, config);

		expect(await repositories.rules.get("plan-silver")).toEqual(existing);
		expect((await repositories.planSeeds.get())?.seeded).toContain("plan-silver");
	});

	it("seeds nothing from an invalid value and warns on the status page without echoing it", async () => {
		const secret = "sk_live_should_never_be_echoed";
		const raw = JSON.stringify([
			{ id: "plan-ok", name: "Fine", scopeType: "collection", scopeKey: "videos", price: 1, interval: "month" },
			{ id: "plan-bad", name: secret, scopeType: "collection", scopeKey: "videos", price: 1.234, interval: "month" },
		]);
		const repositories = createTestRepositories();
		const config = configWith(raw);
		expect(config.seedPlans).toEqual([]);

		await seed(repositories, config);
		expect(await repositories.rules.list(100)).toEqual([]);

		// Configuration warnings sit in the diagnostics section of the status page.
		const response = await buildAdminResponse({ repositories, config, page: "/status?ops=1", now: NOW });
		const json = JSON.stringify(response.blocks);
		expect(json).toContain(
			"EM_CASH_SEED_PLANS was not used, so no plans were created from it: plans[1].price must be a positive number with at most two decimals.",
		);
		expect(json).not.toContain(secret);
		expect(json).not.toContain("1.234");
		// The admin request created nothing either.
		expect(await repositories.rules.list(100)).toEqual([]);
	});

	it("skips a plan that would share a scope with a one-off rule, and reports it", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			id: "rule-pass",
			scopeType: "collection",
			scopeKey: "videos",
			model: "day-pass",
			priceUsd: 2,
			previewMode: "truncate",
			previewWords: 50,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-10-01T00:00:00.000Z",
			updatedAt: "2026-10-01T00:00:00.000Z",
		});
		const config = configWith(
			JSON.stringify([
				{ id: "plan-videos", name: "Videos", scopeType: "collection", scopeKey: "videos", price: 5, interval: "month" },
				{ id: "plan-site", name: "Everything", scopeType: "site", scopeKey: "default", price: 9, interval: "month", yearlyPrice: 90, trialDays: 7, description: "All of it." },
			]),
		);

		await seed(repositories, config);

		expect(await repositories.rules.get("plan-videos")).toBeNull();
		expect(await repositories.rules.get("plan-site")).toMatchObject({
			name: "Everything",
			description: "All of it.",
			yearlyPriceUsd: 90,
			trialDays: 7,
		});
		const warnings = await seedPlanWarnings({ repositories, config });
		expect(warnings).toEqual([
			'The plan "plan-videos" from EM_CASH_SEED_PLANS was not created: the videos collection already has a day-pass rule, and a membership cannot share a scope with a rule that is not a membership. Put that right and EmDash Memberships tries again after the next restart.',
		]);
		// Configuration warnings sit in the diagnostics section of the status page.
		const response = await buildAdminResponse({ repositories, config, page: "/status?ops=1", now: NOW });
		expect(JSON.stringify(response.blocks)).toContain('The plan \\"plan-videos\\" from EM_CASH_SEED_PLANS');

		// Once the conflict is gone, the next process creates it.
		await repositories.rules.delete("rule-pass");
		resetPlanSeedingForTests();
		await seed(repositories, config);
		expect(await repositories.rules.get("plan-videos")).toMatchObject({ name: "Videos" });
		expect(await seedPlanWarnings({ repositories, config })).toEqual([]);
	});

	it("skips a plan priced below what Stripe will charge in the site's currency", async () => {
		const repositories = createTestRepositories();
		// In dollars the smallest card charge is 50 cents, so Bronze cannot be sold.
		const config = configWith(EXAMPLE, { currency: "usd" });

		await seed(repositories, config);

		expect(await repositories.rules.get("plan-bronze")).toBeNull();
		expect(await repositories.rules.get("plan-silver")).toMatchObject({ name: "Silver" });
		expect(await repositories.rules.get("plan-gold")).toMatchObject({ name: "Gold" });
		expect(await seedPlanWarnings({ repositories, config })).toEqual([
			'The plan "plan-bronze" from EM_CASH_SEED_PLANS was not created: its price is below $0.50, the smallest amount Stripe will charge a card. Put that right and EmDash Memberships tries again after the next restart.',
		]);
	});

	it("keeps going after a storage failure and tries again on the next request", async () => {
		const repositories = createTestRepositories();
		const config = configWith(EXAMPLE);
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const get = vi
			.spyOn(repositories.planSeeds, "get")
			.mockRejectedValueOnce(new Error("database unavailable"));

		await expect(seed(repositories, config)).resolves.toBeUndefined();
		expect(error).toHaveBeenCalledOnce();
		expect(await repositories.rules.list(100)).toEqual([]);

		await seed(repositories, config);
		expect(get).toHaveBeenCalledTimes(2);
		expect(await repositories.rules.listByScope("collection", "videos")).toHaveLength(3);
	});
});

describe("what seeding costs an access check", () => {
	/** A non-member reading a member video: the gate finds the collection's plans. */
	function readVideo(
		repositories: ReturnType<typeof createTestRepositories>,
		config: EmCashConfig,
		cookie = "",
	) {
		return resolveAccess({
			repositories,
			config,
			content: createTestContent({
				collection: "videos",
				slug: "one",
				contentId: "videos/one",
				url: "https://example.com/videos/one",
			}),
			request: new Request("https://example.com/videos/one", { headers: { cookie } }),
			requestKind: "browser",
		});
	}

	it("requires configured plans to be ready before deciding access", async () => {
		const repositories = createTestRepositories();
		const config = configWith(EXAMPLE);
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(repositories.planSeeds, "get").mockRejectedValueOnce(new Error("database unavailable"));
		await expect(readVideo(repositories, config)).rejects.toThrow("database unavailable");
		expect(await readVideo(repositories, config)).toMatchObject({ allowed: false, reason: "preview" });
	});

	async function signedInMember(repositories: ReturnType<typeof createTestRepositories>) {
		await repositories.entitlements.create({
			subjectType: "user",
			subjectId: "stripe:cus_member",
			contentId: "*",
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
			ruleModel: "subscription",
			accessType: "subscription",
			source: "stripe",
			status: "active",
			amountUsd: 0.5,
			paymentRef: "stripe_sub:sub_member",
			createdAt: "2026-11-01T00:00:00.000Z",
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_member" }],
			expiresAt: null,
		});
		return `${EM_CASH_SESSION_COOKIE}=${token}`;
	}

	it("adds no query in steady state and one KV read per process", async () => {
		// Without seeded plans: the same three plans, made in the admin.
		const plain = createCountedTestRepositories();
		const unseeded = createTestConfig({ demoProtectedContentIds: [] });
		const seeded = configWith(EXAMPLE);
		await ensureSeededPlans({ repositories: plain.repositories, config: seeded, now: NOW });
		resetPlanSeedingForTests();
		const plainCookie = await signedInMember(plain.repositories);
		plain.counter.reset();
		expect(await readVideo(plain.repositories, unseeded, plainCookie)).toMatchObject({
			allowed: true,
			reason: "entitlement_subscription",
		});
		// Read the session; entry, path and collection rule lookups; one entitlement query.
		const before = plain.counter.queries;
		expect(before).toBe(5);

		const { repositories, counter } = createCountedTestRepositories();
		const cookie = await signedInMember(repositories);

		// The first request a new site ever serves creates the plans: one KV
		// read, then per plan a read of its ID, a read of its scope and a
		// compare-and-set, then one KV write.
		counter.reset();
		await readVideo(repositories, seeded, cookie);
		expect(counter.queries - before).toBe(1 + 3 * 3 + 1);

		// Every later request in the same process costs what it did before.
		counter.reset();
		expect(await readVideo(repositories, seeded, cookie)).toMatchObject({ allowed: true });
		expect(counter.queries).toBe(before);

		// The first request in a new process reads the marker once.
		resetPlanSeedingForTests();
		counter.reset();
		await readVideo(repositories, seeded, cookie);
		expect(counter.queries).toBe(before + 1);
		expect(counter.byCall["kv.get"]).toBe(2); // the session and the marker
		expect(counter.writes).toBe(0);

		// And then nothing again.
		counter.reset();
		await readVideo(repositories, seeded, cookie);
		expect(counter.queries).toBe(before);
	});

	it("lists every plan in a non-member's paywall at no extra cost", async () => {
		const { repositories, counter } = createCountedTestRepositories();
		const config = configWith(EXAMPLE);
		await ensureSeededPlans({ repositories, config, now: NOW });
		counter.reset();

		const decision = await readVideo(repositories, config);

		if (decision.allowed || decision.reason !== "preview") throw new Error("expected a preview");
		expect(decision.plans.map((plan) => plan.name)).toEqual(["Bronze", "Silver", "Gold"]);
		// Three rule queries and the paywall-view analytics write; no session.
		expect(counter.byCall["rules.query"]).toBe(3);
	});
});
