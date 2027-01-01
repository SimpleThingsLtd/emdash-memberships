import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Levels: several named membership plans on one scope (decision 27). The
 * Stripe SDK is mocked, so checkout runs the real service and Stripe layer
 * and the test sees exactly what would be sent to Stripe.
 */
const createSessionMock = vi.fn();

vi.mock("stripe", () => {
	class Stripe {
		checkout = { sessions: { create: createSessionMock, retrieve: vi.fn() } };
		subscriptions = { retrieve: vi.fn() };
	}
	return { default: Stripe };
});

import { projectAccessDecision } from "../../site.js";
import { createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import {
	EM_CASH_SESSION_COOKIE,
	type CheckoutRouteInput,
	type RuleRecord,
	type SubscriptionRecord,
} from "../types.js";
import { resolveAccess } from "./access.js";
import { buildAdminResponse } from "./admin.js";
import { handleCheckout } from "./checkout.js";
import { coversScope, getMembershipStatus, listMembershipPlans } from "./membership-status.js";
import { subscriptionPaymentRef } from "./subscriptions.js";

type Repositories = ReturnType<typeof createTestRepositories>;

const NOW = new Date("2026-11-10T12:00:00.000Z");
const FUTURE = "2099-12-10T12:00:00.000Z";
const config = createTestConfig({
	demoProtectedContentIds: [],
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
	currency: "gbp",
});

function plan(overrides: Partial<RuleRecord> & Pick<RuleRecord, "id">): RuleRecord {
	return {
		scopeType: "collection",
		scopeKey: "videos",
		model: "subscription",
		priceUsd: 5,
		interval: "month",
		yearlyPriceUsd: null,
		trialDays: null,
		previewMode: "truncate",
		previewWords: 20,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
		...overrides,
	};
}

const monthly = plan({
	id: "plan-monthly",
	name: "Monthly",
	priceUsd: 5,
	createdAt: "2026-11-01T00:00:00.000Z",
});
const supporter = plan({
	id: "plan-supporter",
	name: "Supporter",
	description: "Every video, and a thank-you in the credits.",
	priceUsd: 12,
	createdAt: "2026-11-02T00:00:00.000Z",
	updatedAt: "2026-11-02T00:00:00.000Z",
});
const patron = plan({
	id: "plan-patron",
	priceUsd: 30,
	interval: "year",
	createdAt: "2026-11-03T00:00:00.000Z",
	updatedAt: "2026-11-03T00:00:00.000Z",
});

async function repositoriesWith(...rules: RuleRecord[]): Promise<Repositories> {
	const repositories = createTestRepositories();
	for (const rule of rules) await repositories.rules.create(rule);
	return repositories;
}

/** Submits the admin rule form, as a new rule or an edit of `editing`. */
function saveRule(
	repositories: Repositories,
	values: Record<string, unknown>,
	editing?: string,
	now: Date = NOW,
) {
	return buildAdminResponse({
		repositories,
		config,
		page: "/status",
		interaction: {
			type: "form_submit",
			action_id: editing ? `save_rule:${editing}` : "save_rule",
			values,
		},
		now,
	});
}

const membershipForm = {
	scopeType: "collection",
	scopeKey: "videos",
	model: "subscription",
	priceUsd: "5",
	previewWords: "20",
	interval: "month",
};

async function storedRules(repositories: Repositories): Promise<RuleRecord[]> {
	return repositories.rules.list(100);
}

describe("plan names and descriptions", () => {
	it("stores them cleaned: control characters removed, trimmed, capped", async () => {
		const repositories = createTestRepositories();
		const response = await saveRule(repositories, {
			...membershipForm,
			name: `  Sup\u0000porter\n\t ${"x".repeat(100)}  `,
			description: `‮Gold\u0007 ${"y".repeat(400)}`,
		});

		expect(response.toast).toMatchObject({ type: "success", message: "Rule created." });
		const [stored] = await storedRules(repositories);
		expect(stored!.name).toBe(`Sup porter ${"x".repeat(100)}`.slice(0, 80));
		expect(Array.from(stored!.name!)).toHaveLength(80);
		expect(stored!.description!.startsWith("Gold y")).toBe(true);
		expect(Array.from(stored!.description!)).toHaveLength(300);
		expect(stored!.name).not.toMatch(/[\u0000-\u001F\u007F-\u009F‮]/);
		expect(stored!.description).not.toMatch(/[\u0000-\u001F\u007F-\u009F‮]/);
	});

	it("treats a blank name as not set, and clearing it on edit removes it", async () => {
		const repositories = createTestRepositories();
		await saveRule(repositories, { ...membershipForm, name: "   ", description: "\n" });
		const [blank] = await storedRules(repositories);
		expect(blank).not.toHaveProperty("name");
		expect(blank).not.toHaveProperty("description");

		await saveRule(repositories, { ...membershipForm, name: "Supporter" }, blank!.id);
		expect((await repositories.rules.get(blank!.id))?.name).toBe("Supporter");

		await saveRule(repositories, { ...membershipForm, name: "" }, blank!.id);
		expect(await repositories.rules.get(blank!.id)).not.toHaveProperty("name");
	});

	it("never stores a name or description on a rule that is not a membership", async () => {
		const repositories = createTestRepositories();
		await saveRule(repositories, {
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: "0.50",
			previewWords: "100",
			name: "Should not be kept",
			description: "Nor this",
		});
		const [stored] = await storedRules(repositories);
		expect(stored).toMatchObject({ model: "per-article" });
		expect(stored).not.toHaveProperty("name");
		expect(stored).not.toHaveProperty("description");
	});

	it("shows the name on the saved rule in the admin", async () => {
		const repositories = await repositoriesWith(supporter);
		const response = await buildAdminResponse({ repositories, config, page: "/status", now: NOW });
		const json = JSON.stringify(response.blocks);
		expect(json).toContain("Supporter · Collection membership · videos");
		expect(json).toContain('"label":"Plan name","value":"Supporter"');
	});

	it("lists name and description on plans, null when unset, and nothing else new", async () => {
		const repositories = await repositoriesWith(monthly, supporter, patron);
		const plans = await listMembershipPlans({ repositories, config });

		expect(plans.map((item) => [item.ruleId, item.name, item.description])).toEqual([
			["plan-monthly", "Monthly", null],
			["plan-supporter", "Supporter", "Every video, and a thank-you in the credits."],
			["plan-patron", null, null],
		]);
		for (const item of plans) {
			expect(Object.keys(item).sort()).toEqual([
				"currency",
				"description",
				"kind",
				"name",
				"offers",
				"requiresApproval",
				"ruleId",
				"scopeKey",
				"scopeType",
				"trialDays",
			]);
		}
	});

	it("names a reader's membership after its plan, and adds nothing else", async () => {
		const repositories = await repositoriesWith(supporter);
		const record: SubscriptionRecord = {
			id: "sub_supporter",
			stripeCustomerId: "cus_reader",
			email: "reader@example.com",
			ruleId: supporter.id,
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
			interval: "month",
			priceUsd: 12,
			currency: "gbp",
			status: "active",
			currentPeriodEnd: FUTURE,
			paidThrough: FUTURE,
			cancelAtPeriodEnd: false,
			endedAt: null,
			createdAt: "2026-11-02T00:00:00.000Z",
			updatedAt: "2026-11-02T00:00:00.000Z",
		};
		await holdMembership(repositories, record);
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "user", subjectId: "stripe:cus_reader" }],
			expiresAt: null,
		});

		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/", {
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			}),
			now: NOW,
		});

		expect(status.memberships).toHaveLength(1);
		expect(status.memberships[0]!.name).toBe("Supporter");
		expect(Object.keys(status.memberships[0]!).sort()).toEqual([
			"cancelAtPeriodEnd",
			"currency",
			"granted",
			"interval",
			"name",
			"paidThrough",
			"price",
			"ruleId",
			"scopeKey",
			"scopeType",
			"status",
		]);
		// The description is not part of a membership summary.
		expect(JSON.stringify(status)).not.toContain("thank-you");
	});
});

/** Stores a subscription and the entitlement EmDash Memberships keeps beside it. */
async function holdMembership(repositories: Repositories, record: SubscriptionRecord) {
	await repositories.subscriptions.upsert(record);
	await repositories.entitlements.createOnceForPayment({
		subjectType: "user",
		subjectId: `stripe:${record.stripeCustomerId}`,
		contentId: "*",
		ruleScopeType: record.ruleScopeType,
		ruleScopeKey: record.ruleScopeKey,
		ruleModel: "subscription",
		accessType: "subscription",
		source: "stripe",
		status: "active",
		amountUsd: record.priceUsd,
		paymentRef: subscriptionPaymentRef(record.id),
		createdAt: record.createdAt,
		expiresAt: FUTURE,
	});
}

describe("several membership plans on one scope", () => {
	it("lets the admin add a second and a third membership plan to a collection", async () => {
		const repositories = createTestRepositories();
		for (const [index, [name, price]] of (
			[
				["Monthly", "5"],
				["Supporter", "12"],
				["Patron", "30"],
			] as const
		).entries()) {
			const response = await saveRule(
				repositories,
				{ ...membershipForm, name, priceUsd: price },
				undefined,
				new Date(NOW.getTime() + index * 60_000),
			);
			expect(response.toast).toMatchObject({ type: "success", message: "Rule created." });
		}
		const plans = await repositories.rules.listByScope("collection", "videos");
		expect(plans.map((item) => [item.name, item.priceUsd])).toEqual([
			["Monthly", 5],
			["Supporter", 12],
			["Patron", 30],
		]);
	});

	it("refuses a one-off rule on a scope that holds membership plans", async () => {
		const repositories = await repositoriesWith(monthly, supporter);
		const response = await saveRule(repositories, {
			scopeType: "collection",
			scopeKey: "videos",
			model: "day-pass",
			priceUsd: "2",
			previewWords: "20",
		});
		expect(response.toast).toMatchObject({ type: "error" });
		expect(response.toast?.message).toContain("collection:videos already has membership plans");
		expect(await repositories.rules.listByScope("collection", "videos")).toHaveLength(2);
	});

	it("refuses a membership on a scope that holds a one-off rule", async () => {
		const pass = plan({ id: "rule-pass", model: "day-pass", priceUsd: 2, interval: null });
		const repositories = await repositoriesWith(pass);
		const response = await saveRule(repositories, { ...membershipForm, name: "Monthly" });
		expect(response.toast).toMatchObject({ type: "error" });
		expect(response.toast?.message).toContain(
			"Several membership plans can share a scope, but a membership cannot share one with a rule that is not a membership.",
		);
		expect(await repositories.rules.listByScope("collection", "videos")).toEqual([pass]);
	});

	it("still refuses two one-off rules on a scope, and a second rule for one entry", async () => {
		const pass = plan({ id: "rule-pass", model: "day-pass", priceUsd: 2, interval: null });
		const repositories = await repositoriesWith(
			pass,
			plan({ id: "rule-entry", scopeType: "content", scopeKey: "videos/one" }),
		);
		const second = await saveRule(repositories, {
			scopeType: "collection",
			scopeKey: "videos",
			model: "metered-free",
			priceUsd: "1",
			previewWords: "20",
			freeCount: "3",
			windowDays: "30",
		});
		expect(second.toast).toMatchObject({ type: "error" });
		const entry = await saveRule(repositories, {
			...membershipForm,
			scopeType: "content",
			scopeKey: "videos/one",
		});
		expect(entry.toast).toMatchObject({
			type: "error",
			message: "A rule already exists for content:videos/one. Edit the existing rule instead.",
		});
	});

	it("lets a plan be edited in place on a shared scope", async () => {
		const repositories = await repositoriesWith(monthly, supporter);
		const response = await saveRule(
			repositories,
			{ ...membershipForm, name: "Supporter plus", priceUsd: "15" },
			supporter.id,
		);
		expect(response.toast).toMatchObject({ type: "success", message: "Rule updated." });
		expect(await repositories.rules.get(supporter.id)).toMatchObject({
			name: "Supporter plus",
			priceUsd: 15,
		});
	});

	it("gates entries by the oldest plan, and editing a newer plan does not change that", async () => {
		const repositories = await repositoriesWith(patron, supporter, monthly);
		expect((await repositories.rules.resolveForContent("videos", "videos/one"))?.id).toBe(
			"plan-monthly",
		);

		await saveRule(repositories, { ...membershipForm, name: "Edited", priceUsd: "6" }, supporter.id);
		await saveRule(repositories, { ...membershipForm, interval: "year", priceUsd: "40" }, patron.id);

		expect((await repositories.rules.resolveForContent("videos", "videos/one"))?.id).toBe(
			"plan-monthly",
		);
		expect((await repositories.rules.findByScope("collection", "videos"))?.id).toBe("plan-monthly");
		expect(
			(await repositories.rules.resolveScopeForContent("videos", "videos/one")).map((rule) => rule.id),
		).toEqual(["plan-monthly", "plan-supporter", "plan-patron"]);
	});

	it("breaks a tie in creation time by ID", async () => {
		const sameTime = "2026-11-05T00:00:00.000Z";
		const repositories = await repositoriesWith(
			plan({ id: "plan-b", createdAt: sameTime, updatedAt: "2026-11-01T00:00:00.000Z" }),
			plan({ id: "plan-a", createdAt: sameTime, updatedAt: "2026-11-09T00:00:00.000Z" }),
		);
		expect((await repositories.rules.resolveForContent("videos", "videos/one"))?.id).toBe("plan-a");
	});
});

describe("reading a collection that has several plans", () => {
	const content = createTestContent({
		collection: "videos",
		slug: "one",
		contentId: "videos/one",
		url: "https://example.com/videos/one",
	});

	async function readAs(repositories: Repositories, customer: string | null) {
		let cookie = "";
		if (customer) {
			const { token } = await repositories.sessions.create({
				subjects: [{ subjectType: "user", subjectId: `stripe:${customer}` }],
				expiresAt: null,
			});
			cookie = `${EM_CASH_SESSION_COOKIE}=${token}`;
		}
		return resolveAccess({
			repositories,
			config,
			content,
			request: new Request(content.url, { headers: { cookie } }),
			requestKind: "browser",
		});
	}

	async function memberOf(repositories: Repositories, rule: RuleRecord, customer: string) {
		await holdMembership(repositories, {
			id: `sub_${customer}`,
			stripeCustomerId: customer,
			email: null,
			ruleId: rule.id,
			ruleScopeType: rule.scopeType,
			ruleScopeKey: rule.scopeKey,
			interval: rule.interval ?? "month",
			priceUsd: rule.priceUsd,
			currency: "gbp",
			status: "active",
			currentPeriodEnd: FUTURE,
			paidThrough: FUTURE,
			cancelAtPeriodEnd: false,
			endedAt: null,
			createdAt: rule.createdAt,
			updatedAt: rule.createdAt,
		});
	}

	it.each([monthly, supporter, patron])("lets a member of $id read the collection", async (held) => {
		const repositories = await repositoriesWith(monthly, supporter, patron);
		await memberOf(repositories, held, `cus_${held.id}`);

		const decision = await readAs(repositories, `cus_${held.id}`);
		expect(decision).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
	});

	it("keeps out a reader who holds none of the plans", async () => {
		const repositories = await repositoriesWith(monthly, supporter, patron);
		await memberOf(repositories, supporter, "cus_member");
		// A membership of another collection opens nothing here.
		const elsewhere = plan({ id: "plan-other", scopeKey: "recipes" });
		await repositories.rules.create(elsewhere);
		await memberOf(repositories, elsewhere, "cus_elsewhere");

		expect(await readAs(repositories, null)).toMatchObject({ allowed: false, reason: "preview" });
		expect(await readAs(repositories, "cus_elsewhere")).toMatchObject({
			allowed: false,
			reason: "preview",
		});
	});

	it("lists every plan on the scope in the paywall, oldest first", async () => {
		const repositories = await repositoriesWith(patron, supporter, monthly);
		const decision = await readAs(repositories, null);

		expect(decision).toMatchObject({ allowed: false, reason: "preview" });
		if (decision.allowed || decision.reason !== "preview") throw new Error("expected a preview");
		expect(decision.rule.id).toBe("plan-monthly");
		expect(decision.plans.map((item) => [item.ruleId, item.name, item.offers])).toEqual([
			["plan-monthly", "Monthly", [{ interval: "month", price: 5 }]],
			["plan-supporter", "Supporter", [{ interval: "month", price: 12 }]],
			["plan-patron", null, [{ interval: "year", price: 30 }]],
		]);

		const projected = projectAccessDecision({
			decision,
			requestKind: "browser",
			contentId: content.contentId,
		});
		expect(projected.paywall?.plans.map((item) => item.ruleId)).toEqual([
			"plan-monthly",
			"plan-supporter",
			"plan-patron",
		]);
		expect(projected.paywall?.plans[1]).toEqual({
			ruleId: "plan-supporter",
			name: "Supporter",
			description: "Every video, and a thank-you in the credits.",
			scopeType: "collection",
			scopeKey: "videos",
			offers: [{ interval: "month", price: 12 }],
			trialDays: null,
			currency: "gbp",
			kind: "paid",
			requiresApproval: false,
		});
	});

	it("lists no plans in the paywall of a rule that is not a membership", async () => {
		const repositories = await repositoriesWith(
			plan({ id: "rule-pass", model: "day-pass", priceUsd: 2, interval: null }),
		);
		const decision = await readAs(repositories, null);
		if (decision.allowed || decision.reason !== "preview") throw new Error("expected a preview");
		expect(decision.plans).toEqual([]);
	});
});

describe("what a member is offered", () => {
	it("offers a member of one plan none of the others on that scope, and plans elsewhere", async () => {
		const recipes = plan({ id: "plan-recipes", name: "Recipes", scopeKey: "recipes" });
		const repositories = await repositoriesWith(monthly, supporter, patron, recipes);
		const plans = await listMembershipPlans({ repositories, config });
		// What /membership does: hide every plan the reader's memberships cover.
		const held = [{ scopeType: "collection" as const, scopeKey: "videos" }];
		const offered = plans.filter(
			(item) => !coversScope(held, { scopeType: item.scopeType, scopeKey: item.scopeKey }),
		);
		expect(offered.map((item) => item.ruleId)).toEqual(["plan-recipes"]);
	});
});

describe("buying one of several plans", () => {
	beforeEach(() => {
		createSessionMock.mockReset();
		createSessionMock.mockResolvedValue({
			id: "cs_test_plan",
			url: "https://checkout.stripe.com/c/pay/cs_test_plan",
		});
	});

	async function buy(repositories: Repositories, ruleId: string) {
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: "member:buyer@example.com" }],
			expiresAt: null,
		});
		return handleCheckout({
			repositories,
			config,
			request: new Request("https://example.com/_emdash/api/plugins/em-cash/checkout", {
				method: "POST",
				headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
			}),
			payload: { action: "create", ruleId, returnPath: "/videos/one" } as CheckoutRouteInput,
			resolveContent: vi.fn(async () => null),
			readerId: "reader-1",
		});
	}

	it.each([
		["plan-monthly", monthly, 500, "Monthly"],
		["plan-supporter", supporter, 1200, "Supporter"],
		["plan-patron (no name)", patron, 3000, "Yearly membership"],
	] as const)("charges %s its own price under its own name", async (_label, chosen, amount, name) => {
		const repositories = await repositoriesWith(monthly, supporter, patron);
		const result = await buy(repositories, chosen.id);

		expect(result).toMatchObject({ enabled: true, sessionId: "cs_test_plan" });
		expect(createSessionMock).toHaveBeenCalledOnce();
		const sent = createSessionMock.mock.calls[0]?.[0];
		expect(sent.line_items[0].price_data).toMatchObject({
			currency: "gbp",
			unit_amount: amount,
			recurring: { interval: chosen.interval },
			product_data: { name },
		});
		expect(sent.metadata).toMatchObject({ ruleId: chosen.id, ruleScopeKey: "videos" });
		expect(sent.subscription_data.metadata).toMatchObject({ ruleId: chosen.id });
		expect(sent.success_url).toContain("/videos/one");
	});
});
