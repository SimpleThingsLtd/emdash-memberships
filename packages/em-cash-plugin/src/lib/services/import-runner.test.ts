import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";

const stripeMock = vi.hoisted(() => ({ retrieve: vi.fn() }));

// Only the Stripe read is replaced. Everything else in the module, such as
// the error classifier, is the real code.
vi.mock("../payments/stripe-subscriptions.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe-subscriptions.js")>()),
	retrieveStripeSubscription: stripeMock.retrieve,
	retrieveImportStripeAccount: vi.fn(async () => ({ id: "acct_SyntheticSource", mode: "test" })),
}));

import { classifyStripeReadError } from "../payments/stripe-subscriptions.js";
import {
	chunkId,
	IMPORT_CHUNK_SIZE,
	type ImportChunkRecord,
	type ImportItem,
	type ImportJobRecord,
} from "../repositories/imports.js";
import {
	createCountedTestRepositories,
	createTestConfig,
	createTestContent,
	createTestRepositories,
} from "../test-utils.js";
import { normalizeEmail } from "../email.js";
import { EM_CASH_SESSION_COOKIE, type RuleRecord, type SubscriptionRecord } from "../types.js";
import { resolveAccess } from "./access.js";
import { buildAdminResponse } from "./admin.js";
import { buildBusinessDashboardData } from "./business-dashboard.js";
import { handleStripeWebhookEvent } from "./checkout.js";
import { countGrantedMembers } from "./grants.js";
import {
	deleteImportData,
	discardUpload,
	IMPORT_MAX_IMPORTABLE,
	IMPORT_NOT_STORED,
	IMPORT_STORE_FAILED,
	startImport,
	uploadExport,
} from "./import-jobs.js";
import {
	adoptMembership,
	grantImportedMembership,
	IMPORT_MAX_ATTEMPTS,
	runImportBatch,
	runStripeCheckBatch,
	STRIPE_KEY_REFUSED,
} from "./import-runner.js";
import { summarizeMemberships } from "./memberships-summary.js";
import { completeSignIn, requestSignInLink, type SignInEmailSender } from "./sign-in.js";
import { subscriptionPaymentRef, syncSubscription } from "./subscriptions.js";

const FIXTURE_TEXT = readFileSync(
	fileURLToPath(
		new URL("../../../../../tools/rcp-export/fixtures/example-export.json", import.meta.url),
	),
	"utf8",
);

/** The fixture was "exported" at this moment. */
const NOW = new Date("2026-11-10T12:00:00.000Z");
/** Stripe's current period ends far in the future, so access checks that use the clock still pass. */
const PERIOD_END = "2099-12-05T23:59:59.000Z";
const LATER_PERIOD_END = "2100-01-05T23:59:59.000Z";

const config = createTestConfig({
	currency: "gbp",
	stripeSecretKey: "sk_test_123",
	stripeWebhookSecret: "whsec_123",
	publicSiteUrl: "https://example.com",
	subscriptionGraceDays: 3,
});

/** The plan new members buy: £15 a month, for the whole site. */
const siteRule: RuleRecord = {
	id: "rule-site",
	scopeType: "site",
	scopeKey: "default",
	model: "subscription",
	priceUsd: 15,
	interval: "month",
	yearlyPriceUsd: null,
	trialDays: null,
	previewMode: "truncate",
	previewWords: 150,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
};

type Repositories = ReturnType<typeof createTestRepositories>;

function stripeError(type: string, statusCode: number | null, code?: string) {
	return Object.assign(new Error(`${type} (no detail)`), { type, statusCode, code });
}

function snapshot(
	number: number,
	unitAmount: number,
	overrides: Partial<StripeSubscriptionSnapshot> = {},
): StripeSubscriptionSnapshot {
	const suffix = String(number).padStart(4, "0");
	return {
		id: `sub_TEST${suffix}`,
		status: "active",
		customerId: `cus_TEST${suffix}`,
		email: null,
		currentPeriodEnd: PERIOD_END,
		cancelAtPeriodEnd: false,
		endedAt: null,
		interval: "month",
		intervalCount: 1,
		unitAmount,
		currency: "gbp",
		livemode: false,
		latestInvoicePaid: true,
		// Restrict Content Pro's subscriptions carry no EmDash Memberships metadata.
		metadata: { rcp_subscription_level_id: "1" },
		...overrides,
	};
}

/** What Stripe holds, by subscription ID. Tests change it to make Stripe say something else. */
let stripe: Map<string, StripeSubscriptionSnapshot | Error>;

function defaultStripe() {
	return new Map<string, StripeSubscriptionSnapshot | Error>([
		["sub_TEST0001", snapshot(1, 1000)],
		["sub_TEST0002", snapshot(2, 1500)],
		// On a price the level no longer charges.
		["sub_TEST0003", snapshot(3, 1200)],
		["sub_TEST0004", snapshot(4, 1000, { cancelAtPeriodEnd: true })],
		["sub_TEST0005", snapshot(5, 1500, { status: "canceled", endedAt: "2026-09-20T23:59:59.000Z" })],
	]);
}

/** Generated members (`sub_GEN…`) are live in Stripe at 10.00 unless a test says otherwise. */
function generatedSnapshot(subscriptionId: string): StripeSubscriptionSnapshot | undefined {
	const match = /^sub_GEN(\d+)$/.exec(subscriptionId);
	if (!match) return undefined;
	return { ...snapshot(0, 1000), id: subscriptionId, customerId: `cus_GEN${match[1]}` };
}

beforeEach(() => {
	stripe = defaultStripe();
	stripeMock.retrieve.mockReset();
	stripeMock.retrieve.mockImplementation(async ({ subscriptionId }: { subscriptionId: string }) => {
		const found = stripe.get(subscriptionId) ?? generatedSnapshot(subscriptionId);
		if (found instanceof Error) throw found;
		if (!found) throw stripeError("StripeInvalidRequestError", 404, "resource_missing");
		return { enabled: true, subscription: structuredClone(found) };
	});
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.useRealTimers();
});

async function uploadedSite(rules: RuleRecord[] = [siteRule]): Promise<Repositories> {
	const repositories = createTestRepositories();
	for (const rule of rules) await repositories.rules.create(rule);
	const uploaded = await uploadExport({ repositories, text: FIXTURE_TEXT, now: NOW });
	expect(uploaded).toMatchObject({ ok: true });
	return repositories;
}

const BOTH_LEVELS = { level_1: "rule-site", level_2: "rule-site" };

async function finishImport(repositories: Repositories): Promise<ImportJobRecord> {
	for (let round = 0; round < 10; round += 1) {
		const batch = await runImportBatch({ repositories, config, now: NOW, actorId: "admin-1" });
		if (batch.job?.state === "finished") return batch.job;
	}
	throw new Error("The import did not finish.");
}

async function importedSite(): Promise<Repositories> {
	const repositories = await uploadedSite();
	expect(await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW })).toMatchObject({
		ok: true,
	});
	await finishImport(repositories);
	return repositories;
}

/** Every stored item of the current job, read from its chunks. */
async function storedItems(repositories: Repositories): Promise<ImportItem[]> {
	const job = (await repositories.imports.getJob())!;
	const items: ImportItem[] = [];
	for (let index = 0; index < job.chunkCount; index += 1) {
		items.push(...((await repositories.imports.getChunk(job.id, index))?.chunk.items ?? []));
	}
	return items;
}

async function itemsByMembership(repositories: Repositories): Promise<Record<number, ImportItem>> {
	return Object.fromEntries((await storedItems(repositories)).map((item) => [item.id, item]));
}

function membershipFromFile(id: number) {
	const file = JSON.parse(FIXTURE_TEXT);
	const membership = file.memberships.find((entry: { id: number }) => entry.id === id);
	return {
		id: membership.id as number,
		email: normalizeEmail(membership.email)!,
		customerId: membership.gatewayCustomerId as string | null,
		subscriptionId: membership.gatewaySubscriptionId as string | null,
		expirationDate: membership.expirationDate as string | null,
	};
}

type RawMembership = Record<string, unknown>;

/**
 * The fixture with its memberships replaced: `adopt` live Stripe members
 * (`sub_GEN…`, level 1), `grant` members given access by hand (level 2)
 * and `expired` members, each with its own address.
 */
function generatedFile(counts: { adopt?: number; grant?: number; expired?: number }): string {
	const file = JSON.parse(FIXTURE_TEXT);
	const template = (id: number) => file.memberships.find((entry: RawMembership) => entry.id === id);
	const memberships: RawMembership[] = [];
	let id = 10_000;
	for (let index = 0; index < (counts.adopt ?? 0); index += 1) {
		id += 1;
		memberships.push({
			...template(1),
			id,
			email: `adopt${index}@example.com`,
			gatewayCustomerId: `cus_GEN${id}`,
			gatewaySubscriptionId: `sub_GEN${id}`,
		});
	}
	for (let index = 0; index < (counts.grant ?? 0); index += 1) {
		id += 1;
		memberships.push({ ...template(9), id, email: `grant${index}@example.com` });
	}
	for (let index = 0; index < (counts.expired ?? 0); index += 1) {
		id += 1;
		memberships.push({ ...template(6), id, email: `expired${index}@example.com` });
	}
	file.memberships = memberships;
	file.counts.memberships = memberships.length;
	return JSON.stringify(file);
}

/** A request whose session holds one subject. */
async function sessionFor(repositories: Repositories, subjectId: string): Promise<Request> {
	const session = await repositories.sessions.create({
		subjects: [{ subjectType: "user", subjectId }],
		expiresAt: null,
	});
	return new Request("https://example.com/posts/members-guide", {
		headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}` },
	});
}

const membersArticle = createTestContent({
	entryId: "01J00000000000000000000002",
	slug: "members-guide",
	contentId: "posts/members-guide",
	title: "Members guide",
	url: "https://example.com/posts/members-guide",
});

describe("adopting the fixture's subscriptions", () => {
	it("adopts each live subscription at the member's own price and leaves the rule's price alone", async () => {
		const repositories = await importedSite();
		const job = (await repositories.imports.getJob())!;
		expect(job.state).toBe("finished");
		expect(job.totals).toEqual({ pending: 0, adopted: 4, granted: 2, skipped: 6, failed: 0 });

		const oldPrice = (await repositories.subscriptions.get("sub_TEST0003"))!;
		expect(oldPrice).toMatchObject({
			stripeCustomerId: "cus_TEST0003",
			email: "old.price@example.com",
			ruleId: "rule-site",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			interval: "month",
			priceUsd: 12,
			currency: "gbp",
			status: "active",
			currentPeriodEnd: PERIOD_END,
			paidThrough: PERIOD_END,
			cancelAtPeriodEnd: false,
			importSource: "restrict-content-pro",
			importedAt: NOW.toISOString(),
		});
		expect((await repositories.rules.get("rule-site"))!.priceUsd).toBe(15);
		expect((await repositories.subscriptions.get("sub_TEST0004"))!.cancelAtPeriodEnd).toBe(true);

		const items = await itemsByMembership(repositories);
		expect(items[5]).toMatchObject({ state: "skipped", reason: "not_live" });
		expect(await repositories.subscriptions.get("sub_TEST0005")).toBeNull();
		// Planning skipped these, so Stripe was never asked about them.
		const asked = stripeMock.retrieve.mock.calls.map(([input]) => input.subscriptionId);
		expect(asked).not.toContain("sub_TEST0011");
		expect(asked).not.toContain("sub_TEST0012");
	});

	it("preserves and backfills an adopted membership's verified join date for drip access", async () => {
		const joinedAt = "2023-01-01T00:00:00.000Z";
		stripe.set("sub_TEST0003", snapshot(3, 1200, { createdAt: joinedAt }));
		const repositories = await importedSite();
		const record = (await repositories.subscriptions.get("sub_TEST0003"))!;
		expect(record).toMatchObject({ createdAt: NOW.toISOString(), membershipJoinedAt: joinedAt });
		await repositories.rules.update("rule-site", { dripDays: 7, updatedAt: NOW.toISOString() });
		const session = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: "member:old.price@example.com" }],
			expiresAt: null,
		});
		const request = new Request(membersArticle.url, {
			headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${session.token}` },
		});
		const read = () => resolveAccess({ repositories, config, content: membersArticle, request, requestKind: "browser", now: NOW });
		expect(await read()).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
		// Older imports have only the adoption timestamp until Stripe confirms the join date.
		const { membershipJoinedAt: _joinedAt, ...legacy } = record;
		await repositories.subscriptions.upsert(legacy);
		expect(await read()).toMatchObject({ allowed: false });
		const synced = await syncSubscription({ repositories, config, subscriptionId: record.id, source: "reconcile", now: NOW });
		expect(synced).toMatchObject({ status: "synced", subscription: { membershipJoinedAt: joinedAt } });
		expect(await read()).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
		expect((await repositories.subscriptions.get(record.id))?.createdAt).toBe(record.createdAt);
	});

	it("lets the paying customer, and nobody else, read what the rule covers", async () => {
		const repositories = await importedSite();
		const entitlement = (await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_TEST0003"),
		))!;
		expect(entitlement).toMatchObject({
			subjectType: "user",
			subjectId: "stripe:cus_TEST0003",
			contentId: "*",
			ruleScopeType: "site",
			source: "stripe",
			status: "active",
			amountUsd: 0,
			importedAt: NOW.toISOString(),
		});
		const nowIso = NOW.toISOString();
		const lookup = (subjectId: string) =>
			repositories.entitlements.findActiveWildcard({
				subjectIds: [subjectId],
				nowIso,
				contentId: "videos/morning-flow",
				collection: "videos",
			});
		expect(await lookup("stripe:cus_TEST0003")).toMatchObject({ id: entitlement.id });
		expect(await lookup("stripe:cus_someone_else")).toBeNull();
		// The adopted membership is the customer's, not the typed address's.
		expect(await lookup("member:old.price@example.com")).toBeNull();
	});

	it("is not a sale: no payment event, no revenue and no purchase on the reader's record", async () => {
		const repositories = await importedSite();
		expect(await repositories.analytics.listAll()).toEqual([]);

		const readers = await repositories.readers.listAll();
		expect(readers.map((reader) => reader.stripeCustomerId).sort()).toEqual([
			"cus_TEST0001",
			"cus_TEST0002",
			"cus_TEST0003",
			"cus_TEST0004",
		]);
		for (const reader of readers) {
			expect(reader).toMatchObject({ grantsCount: 0, totalSpentUsd: 0 });
			expect(reader.emailKey).toBe(reader.email);
		}

		// Members count as active and add their own price to recurring revenue.
		const subscriptions = await repositories.subscriptions.listAll();
		expect(summarizeMemberships(subscriptions)).toMatchObject({
			activeMembers: 4,
			cancelling: 1,
			mrrUsd: 47,
		});
		const grants = await repositories.entitlements.listGrants();
		expect(countGrantedMembers(grants, NOW.toISOString())).toBe(2);

		// Revenue taken, purchases and buyers are all zero.
		const entitlements = await repositories.entitlements.listAll();
		const dashboard = buildBusinessDashboardData({
			analytics: await repositories.analytics.listAll(),
			entitlements,
			historicalEntitlements: entitlements,
			readers,
			rules: [siteRule],
			windowDays: 30,
			paymentMethod: "all",
			now: NOW,
		});
		expect(dashboard.summary).toMatchObject({
			grossRevenueUsd: 0,
			netRevenueUsd: 0,
			paidUnlocks: 0,
			payingReaders: 0,
		});
	});

	it("records a later paid renewal once, as a renewal", async () => {
		const repositories = await importedSite();
		stripe.set("sub_TEST0003", snapshot(3, 1200, { currentPeriodEnd: LATER_PERIOD_END }));
		const later = new Date("2026-12-15T00:00:00.000Z");
		for (let delivery = 0; delivery < 3; delivery += 1) {
			const outcome = await syncSubscription({
				repositories,
				config,
				subscriptionId: "sub_TEST0003",
				source: "webhook",
				now: later,
			});
			expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		}

		const events = await repositories.analytics.listAll();
		expect(events.map((event) => event.type)).toEqual(["subscription_renewed"]);
		expect(events[0]).toMatchObject({ amountUsd: 12 });
		const reader = (await repositories.readers.findByStripeCustomerId("cus_TEST0003"))!;
		expect(reader).toMatchObject({ grantsCount: 1, totalSpentUsd: 12 });
		const entitlement = (await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_TEST0003"),
		))!;
		expect(entitlement.amountUsd).toBe(12);
		expect((await repositories.subscriptions.get("sub_TEST0003"))!).toMatchObject({
			priceUsd: 12,
			paidThrough: LATER_PERIOD_END,
		});
	});

	it("falls back to the file's expiry when Stripe shows no paid period, never past the period end", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		stripe.set(
			"sub_TEST0004",
			snapshot(4, 1000, { latestInvoicePaid: false, currentPeriodEnd: "2027-02-01T00:00:00.000Z" }),
		);
		// The file says 2027-01-15, before Stripe's period end.
		expect(
			await adoptMembership({ repositories, config, membership: membershipFromFile(4), rule: siteRule, now: NOW }),
		).toEqual({ kind: "adopted" });
		expect((await repositories.subscriptions.get("sub_TEST0004"))!.paidThrough).toBe(
			"2027-01-15T23:59:59.000Z",
		);

		// Here the file's date is later than Stripe's period end, which wins.
		stripe.set(
			"sub_TEST0003",
			snapshot(3, 1200, { status: "past_due", latestInvoicePaid: false, currentPeriodEnd: "2026-12-01T00:00:00.000Z" }),
		);
		expect(
			await adoptMembership({ repositories, config, membership: membershipFromFile(3), rule: siteRule, now: NOW }),
		).toEqual({ kind: "adopted" });
		expect((await repositories.subscriptions.get("sub_TEST0003"))!.paidThrough).toBe(
			"2026-12-01T00:00:00.000Z",
		);

		// Neither gives a date: track billing ownership, without granting access.
		stripe.set("sub_TEST0001", snapshot(1, 1000, { latestInvoicePaid: false }));
		const noDate = { ...membershipFromFile(1), expirationDate: "2026-11-01T00:00:00Z" };
		expect(
			await adoptMembership({ repositories, config, membership: noDate, rule: siteRule, now: NOW }),
		).toEqual({ kind: "tracked" });
		expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ paidThrough: null });
	});
});

describe("recovering billing during the cutover", () => {
	it.each(["active", "past_due", "unpaid", "paused", "incomplete"] as const)(
		"preserves finite WordPress access for %s through the source expiry, without extending it", async (status) => {
			const repositories = createTestRepositories();
			await repositories.rules.create(siteRule);
			const expiry = "2026-12-15T00:00:00.000Z";
			const membership = { ...membershipFromFile(1), expirationDate: expiry };
			stripe.set("sub_TEST0001", snapshot(1, 2000, { status, latestInvoicePaid: false, currentPeriodEnd: "2026-11-11T00:00:00.000Z" }));
			expect(await adoptMembership({ repositories, config, membership, rule: siteRule, now: NOW })).toEqual({ kind: "adopted" });
			expect(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"))).toMatchObject({ status: "active", expiresAt: expiry });
			expect(await syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "reconcile", now: NOW })).toMatchObject({ hasAccess: true });
			expect(await syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "reconcile", now: new Date(expiry) })).toMatchObject({ hasAccess: false });
			expect(await repositories.analytics.listAll()).toEqual([]);
		},
	);

	it.each(["active", "past_due", "unpaid", "paused", "incomplete"] as const)(
		"tracks %s without unpaid access and accepts a later metadata-free invoice.paid",
		async (status) => {
			const repositories = createTestRepositories();
			await repositories.rules.create(siteRule);
			const membership = { ...membershipFromFile(1), expirationDate: "2026-11-01T00:00:00.000Z" };
			stripe.set("sub_TEST0001", snapshot(1, 2000, { status, latestInvoicePaid: false, email: "stripe-address@example.com" }));
			expect(await adoptMembership({ repositories, config, membership, rule: siteRule, now: NOW })).toEqual({ kind: "tracked" });
			expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ paidThrough: null, email: membership.email, priceUsd: 20 });
			expect(await repositories.readers.findByStripeCustomerId("cus_TEST0001")).toMatchObject({ email: membership.email });
			const unpaid = await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"));
			expect(unpaid).toMatchObject({ status: "expired", expiresAt: NOW.toISOString(), amountUsd: 0 });
			expect(await repositories.analytics.listAll()).toEqual([]);

			stripe.set("sub_TEST0001", snapshot(1, 2000, { email: "stripe-address@example.com" }));
			for (let delivery = 0; delivery < 2; delivery += 1) {
				expect(await handleStripeWebhookEvent({
					repositories, config, eventType: "invoice.paid", eventObject: { subscription: "sub_TEST0001" }, resolveContent: async () => null,
				})).toMatchObject({ status: "processed" });
			}
			expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ status: "active", paidThrough: PERIOD_END, priceUsd: 20, email: membership.email });
			expect(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"))).toMatchObject({ status: "active" });
			expect(await repositories.entitlements.listAll()).toHaveLength(1);
			expect((await repositories.analytics.listAll()).map((event) => event.type)).toEqual(["subscription_renewed"]);
			expect(await repositories.readers.findByStripeCustomerId("cus_TEST0001")).toMatchObject({ totalSpentUsd: 20, grantsCount: 1 });
			expect((await repositories.rules.get(siteRule.id))!.priceUsd).toBe(siteRule.priceUsd);
		},
	);

	it("counts tracked and prepaid outcomes separately from paid adoptions and manual grants", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		const file = JSON.parse(generatedFile({ adopt: 2 }));
		file.memberships[0].expirationDate = "2026-11-01T00:00:00.000Z";
		stripe.set("sub_GEN10001", { ...generatedSnapshot("sub_GEN10001")!, status: "past_due", latestInvoicePaid: false });
		stripe.set("sub_GEN10002", { ...generatedSnapshot("sub_GEN10002")!, status: "canceled", endedAt: NOW.toISOString() });
		await uploadExport({ repositories, text: JSON.stringify(file), now: NOW });
		await startImport({ repositories, config, values: { level_1: siteRule.id }, now: NOW });
		const finished = await finishImport(repositories);
		expect(finished.totals).toEqual({ pending: 0, adopted: 0, granted: 0, skipped: 0, failed: 0, tracked: 1, prepaid: 1 });
		const response = await buildAdminResponse({ repositories, config, page: "/import", now: NOW });
		const shown = JSON.stringify(response.blocks);
		expect(shown).toContain('"label":"Tracked without access","value":1');
		expect(shown).toContain('"label":"Prepaid, not renewing","value":1');
	});

	it("preserves exactly the cancelled member's verified expiry across retries, without grace or a new grant", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		const membership = { ...membershipFromFile(1), expirationDate: "2026-12-01T06:30:00.000Z" };
		stripe.set("sub_TEST0001", snapshot(1, 2000, { status: "canceled", endedAt: NOW.toISOString() }));
		for (let retry = 0; retry < 3; retry += 1) {
			expect(await adoptMembership({ repositories, config, membership, rule: siteRule, now: NOW })).toEqual({ kind: "prepaid" });
		}
		expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ status: "canceled", importPaidThrough: membership.expirationDate, priceUsd: 20 });
		const entitlement = (await repositories.entitlements.listAll())[0]!;
		expect(entitlement).toMatchObject({ subjectId: "stripe:cus_TEST0001", expiresAt: membership.expirationDate, amountUsd: 0 });
		expect(await repositories.entitlements.listAll()).toHaveLength(1);
		expect(await repositories.entitlements.listGrants()).toHaveLength(0);
		expect(await repositories.analytics.listAll()).toEqual([]);
		// Re-uploading a later date cannot extend the saved source evidence.
		await adoptMembership({ repositories, config, membership: { ...membership, expirationDate: PERIOD_END }, rule: siteRule, now: NOW });
		expect(await repositories.entitlements.get(entitlement.id)).toMatchObject({ expiresAt: membership.expirationDate });
		expect(await syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "reconcile", now: new Date(membership.expirationDate) })).toMatchObject({ hasAccess: false });
	});

	it.each([null, "2026-11-01T00:00:00.000Z", "invalid"])("does not invent cancelled paid time from expiry %s", async (expirationDate) => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		stripe.set("sub_TEST0001", snapshot(1, 2000, { status: "canceled" }));
		expect(await adoptMembership({ repositories, config, membership: { ...membershipFromFile(1), expirationDate }, rule: siteRule, now: NOW })).toEqual({ kind: "skipped", reason: "not_live" });
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});

	it("keeps existing customer, member, rule and expiry identities when another import conflicts", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		const membership = membershipFromFile(1);
		await adoptMembership({ repositories, config, membership, rule: siteRule, now: NOW });
		const before = await repositories.subscriptions.get("sub_TEST0001");
		for (const change of [
			{ membership: { ...membership, email: "other@example.com" }, rule: siteRule },
			{ membership, rule: { ...siteRule, id: "other-rule" } },
		]) {
			expect(await adoptMembership({ repositories, config, ...change, now: NOW })).toEqual({ kind: "failed", reason: "identity_conflict" });
		}
		expect(await repositories.subscriptions.get("sub_TEST0001")).toEqual(before);
		expect(await repositories.readers.findByStripeCustomerId("cus_TEST0001")).toMatchObject({ email: membership.email });
	});

	it("refuses a new subscription whose existing customer reader belongs to another address", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		await repositories.readers.recordIdentity({ email: "known@example.com", stripeCustomerId: "cus_TEST0001", now: NOW });
		expect(await adoptMembership({ repositories, config, membership: membershipFromFile(1), rule: siteRule, now: NOW })).toEqual({ kind: "failed", reason: "identity_conflict" });
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
		expect(await repositories.readers.findByStripeCustomerId("cus_TEST0001")).toMatchObject({ email: "known@example.com" });
	});

	it.each(["multiple_items", "quantity", "paused_collection", "schedule", "discount", "non_automatic_collection"])("refuses unsupported billing %s before writing", async (feature) => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		stripe.set("sub_TEST0001", snapshot(1, 2000, { unsupportedFeatures: [feature] }));
		expect(await adoptMembership({ repositories, config, membership: membershipFromFile(1), rule: siteRule, now: NOW })).toEqual({ kind: "failed", reason: "unsupported_billing" });
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});
});

describe("refusing a subscription Stripe does not confirm", () => {
	async function adoptFirst(stripeSays: StripeSubscriptionSnapshot | Error | null) {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		if (stripeSays === null) {
			stripeMock.retrieve.mockResolvedValueOnce({ enabled: true, subscription: null, error: "x" });
		} else {
			stripe.set("sub_TEST0001", stripeSays);
		}
		const outcome = await adoptMembership({
			repositories,
			config,
			membership: membershipFromFile(1),
			rule: siteRule,
			now: NOW,
		});
		// Nothing is written for a refused subscription.
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
		expect(await repositories.readers.listAll()).toEqual([]);
		return outcome;
	}

	it("refuses each claim Stripe contradicts, with its reason", async () => {
		expect(await adoptFirst(stripeError("StripeInvalidRequestError", 404, "resource_missing"))).toEqual({
			kind: "failed",
			reason: "stripe_not_found",
		});
		expect(await adoptFirst(null)).toEqual({ kind: "failed", reason: "stripe_not_found" });
		expect(await adoptFirst(snapshot(1, 1000, { id: "sub_OTHER0001" }))).toEqual({
			kind: "failed",
			reason: "stripe_id_mismatch",
		});
		expect(await adoptFirst(snapshot(1, 1000, { customerId: "cus_ATTACKER" }))).toEqual({
			kind: "failed",
			reason: "customer_mismatch",
		});
		expect(await adoptFirst(snapshot(1, 1000, { currency: "usd" }))).toEqual({
			kind: "failed",
			reason: "currency_mismatch",
		});
		expect(await adoptFirst(snapshot(1, 1000, { status: "incomplete_expired" }))).toEqual({
			kind: "skipped",
			reason: "not_live",
		});
		expect(await adoptFirst(snapshot(1, 1000, { interval: null }))).toEqual({
			kind: "failed",
			reason: "unsupported_price",
		});
		expect(await adoptFirst(snapshot(1, 0))).toEqual({ kind: "failed", reason: "unsupported_price" });
		// Billed every three months: refused, not taken as monthly at the quarterly price.
		expect(await adoptFirst(snapshot(1, 3000, { intervalCount: 3 }))).toEqual({
			kind: "failed",
			reason: "unsupported_interval",
		});
		expect(await adoptFirst(snapshot(1, 1000, { intervalCount: null }))).toEqual({
			kind: "failed",
			reason: "unsupported_interval",
		});
		expect(await adoptFirst(stripeError("StripeInvalidRequestError", 400, "parameter_invalid"))).toEqual({
			kind: "failed",
			reason: "stripe_error",
		});
	});

	it("marks a refused item failed with its reason when the batch runs", async () => {
		stripe.set("sub_TEST0002", snapshot(2, 1500, { customerId: "cus_ATTACKER" }));
		const repositories = await importedSite();
		const items = await itemsByMembership(repositories);
		expect(items[2]).toMatchObject({ state: "failed", reason: "customer_mismatch" });
		expect((await repositories.imports.getJob())!.totals).toMatchObject({ adopted: 3, failed: 1 });
	});
});

describe("the webhook path", () => {
	it("still ignores a subscription EmDash Memberships did not create, even one listed in the file", async () => {
		const repositories = await uploadedSite();
		const outcome = await syncSubscription({
			repositories,
			config,
			subscriptionId: "sub_TEST0001",
			source: "webhook",
			now: NOW,
		});
		expect(outcome).toMatchObject({ status: "ignored" });
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});

	it("syncs an adopted subscription normally afterwards", async () => {
		const repositories = await importedSite();
		const before = (await repositories.subscriptions.get("sub_TEST0001"))!;
		const outcome = await syncSubscription({
			repositories,
			config,
			subscriptionId: "sub_TEST0001",
			source: "webhook",
			now: NOW,
		});
		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.subscriptions.get("sub_TEST0001")).toEqual(before);

		stripe.set("sub_TEST0001", snapshot(1, 1000, { status: "canceled", endedAt: "2026-11-20T00:00:00.000Z" }));
		const ended = await syncSubscription({
			repositories,
			config,
			subscriptionId: "sub_TEST0001",
			source: "webhook",
			now: new Date("2026-11-21T00:00:00.000Z"),
		});
		expect(ended).toMatchObject({ status: "synced", hasAccess: true });
		expect((await repositories.analytics.listAll()).map((event) => event.type)).toEqual([]);
	});
});

describe("running it again", () => {
	async function snapshotState(repositories: Repositories) {
		const withoutGrantTimes = (await repositories.entitlements.listAll())
			.map(({ updatedAt: _updatedAt, ...rest }) => rest)
			.sort((left, right) => left.paymentRef.localeCompare(right.paymentRef));
		return {
			subscriptions: (await repositories.subscriptions.listAll()).sort((left, right) =>
				left.id.localeCompare(right.id),
			),
			entitlements: withoutGrantTimes.map((entitlement) =>
				entitlement.source === "grant" ? { ...entitlement, id: "grant", paymentRef: "grant" } : entitlement,
			),
			readers: (await repositories.readers.listAll())
				.map(({ id: _id, ...rest }) => rest)
				.sort((left, right) => String(left.stripeCustomerId).localeCompare(String(right.stripeCustomerId))),
			analytics: await repositories.analytics.listAll(),
		};
	}

	it("changes nothing when run after it finished", async () => {
		const repositories = await importedSite();
		const before = await snapshotState(repositories);
		const batch = await runImportBatch({ repositories, config, now: NOW });
		expect(batch.processed).toBe(0);
		expect(await snapshotState(repositories)).toEqual(before);
	});

	it("gives the same records and the same totals when the whole file is imported twice", async () => {
		const repositories = await importedSite();
		const first = await snapshotState(repositories);
		const firstTotals = (await repositories.imports.getJob())!.totals;

		const again = await uploadExport({ repositories, text: FIXTURE_TEXT, now: NOW });
		expect(again).toMatchObject({ ok: true });
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		const job = await finishImport(repositories);

		expect(job.totals).toEqual(firstTotals);
		expect(await snapshotState(repositories)).toEqual(first);
		expect(await repositories.entitlements.listGrants()).toHaveLength(2);
	});

	it("heals a run that stopped after the subscription record was written but before its entitlement", async () => {
		const repositories = await uploadedSite();
		// The state a crash would leave: the record, and nothing else.
		const record: SubscriptionRecord = {
			id: "sub_TEST0003",
			stripeCustomerId: "cus_TEST0003",
			email: "old.price@example.com",
			ruleId: "rule-site",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			interval: "month",
			priceUsd: 12,
			currency: "gbp",
			status: "active",
			currentPeriodEnd: PERIOD_END,
			paidThrough: PERIOD_END,
			cancelAtPeriodEnd: false,
			endedAt: null,
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
			importSource: "restrict-content-pro",
			importedAt: NOW.toISOString(),
		};
		expect(await repositories.subscriptions.saveIfUnchanged(record, null)).not.toBeNull();

		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		await finishImport(repositories);

		expect(await repositories.subscriptions.get("sub_TEST0003")).toEqual({
			...record, purchaseHoldEmails: [],
			revenueHistory: [{ at: record.updatedAt, annualMinor: 14400, opening: true }],
		});
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0003")),
		).toMatchObject({ subjectId: "stripe:cus_TEST0003", amountUsd: 0, status: "active" });
		expect(await repositories.readers.findByStripeCustomerId("cus_TEST0003")).toMatchObject({
			email: "old.price@example.com",
			grantsCount: 0,
		});
		expect((await itemsByMembership(repositories))[3]).toMatchObject({ state: "adopted" });
		expect(await repositories.analytics.listAll()).toEqual([]);
	});

	it("writes nothing when saving the record fails, and a cancellation before retry retains only the prepaid expiry", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		const save = vi
			.spyOn(repositories.subscriptions, "saveIfUnchanged")
			.mockRejectedValueOnce(new Error("storage went away"));
		await runImportBatch({ repositories, config, now: NOW });
		save.mockRestore();
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "pending", attempts: 1 });
		// The record is written first, so a failed save leaves nothing behind.
		expect(await repositories.subscriptions.get("sub_TEST0001")).toBeNull();
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001")),
		).toBeNull();

		// Stripe cancels the subscription before the retry.
		stripe.set("sub_TEST0001", snapshot(1, 1000, { status: "canceled", endedAt: "2026-11-10T13:00:00.000Z" }));
		const later = new Date("2026-11-10T14:00:00.000Z");
		await finishImport(repositories);
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "prepaid", reason: null });
		// A webhook preserves that verified paid date without restarting billing.
		expect(
			await syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "webhook", now: later }),
		).toMatchObject({ status: "synced", hasAccess: true });
		expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ status: "canceled" });
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001")),
		).toMatchObject({ status: "active", expiresAt: new Date(membershipFromFile(1).expirationDate!).toISOString() });
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(later);
		const decision = await resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: await sessionFor(repositories, "stripe:cus_TEST0001"),
			requestKind: "browser",
		});
		expect(decision.allowed).toBe(true);
	});

	it("keeps verified paid time when Stripe cancels between the record and entitlement and a retry follows", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		// The record is saved, then creating the entitlement fails.
		const create = vi
			.spyOn(repositories.entitlements, "createOnceForPayment")
			.mockRejectedValueOnce(new Error("request cut off"));
		await runImportBatch({ repositories, config, now: NOW });
		create.mockRestore();
		expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ status: "active" });
		expect(
			await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001")),
		).toBeNull();
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "pending", attempts: 1 });

		stripe.set("sub_TEST0001", snapshot(1, 1000, { status: "canceled", endedAt: "2026-11-10T13:00:00.000Z" }));
		const later = new Date("2026-11-10T14:00:00.000Z");
		for (let round = 0; round < 10; round += 1) {
			const batch = await runImportBatch({ repositories, config, now: later });
			if (batch.job?.state === "finished") break;
		}
		// It was adopted; Stripe now says it has ended, and the record says so.
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "prepaid" });
		expect(await repositories.subscriptions.get("sub_TEST0001")).toMatchObject({ status: "canceled" });
		const entitlement = (await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_TEST0001"),
		))!;
		expect(entitlement).toMatchObject({ status: "active", amountUsd: 0, expiresAt: PERIOD_END });

		// A webhook afterwards agrees, without adding grace or charging again.
		expect(
			await syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "webhook", now: later }),
		).toMatchObject({ status: "synced", hasAccess: true });
		const decision = await resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: await sessionFor(repositories, "stripe:cus_TEST0001"),
			requestKind: "browser",
		});
		expect(decision.allowed).toBe(true);
		// Neither a sale nor an access ending while paid time remains.
		const events = (await repositories.analytics.listAll()).filter(
			(event) => event.metadata?.subscriptionId === "sub_TEST0001",
		);
		expect(events.map((event) => event.type)).toEqual([]);
		expect(await repositories.readers.findByStripeCustomerId("cus_TEST0001")).toMatchObject({
			grantsCount: 0,
			totalSpentUsd: 0,
		});
	});

	it("records a webhook between the record and the entitlement as an import, not a sale", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		const create = repositories.entitlements.createOnceForPayment.bind(repositories.entitlements);
		let webhookRan = false;
		vi.spyOn(repositories.entitlements, "createOnceForPayment").mockImplementation(async (entitlement) => {
			if (!webhookRan) {
				// The record is stored; the webhook arrives before the importer
				// creates the entitlement.
				webhookRan = true;
				expect(await repositories.subscriptions.get("sub_TEST0001")).not.toBeNull();
				expect(
					await syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "webhook", now: NOW }),
				).toMatchObject({ status: "synced", hasAccess: true });
			}
			return create(entitlement);
		});
		expect(
			await adoptMembership({ repositories, config, membership: membershipFromFile(1), rule: siteRule, now: NOW }),
		).toEqual({ kind: "adopted" });
		expect(webhookRan).toBe(true);

		const entitlements = (await repositories.entitlements.listAll()).filter(
			(entitlement) => entitlement.paymentRef === subscriptionPaymentRef("sub_TEST0001"),
		);
		expect(entitlements).toHaveLength(1);
		expect(entitlements[0]).toMatchObject({ amountUsd: 0, status: "active", importedAt: NOW.toISOString() });
		expect(await repositories.analytics.listAll()).toEqual([]);
		expect(await repositories.readers.findByStripeCustomerId("cus_TEST0001")).toMatchObject({
			grantsCount: 0,
			totalSpentUsd: 0,
		});
	});

	it("ends with the renewed expiry when Stripe renews between two attempts", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		const create = vi
			.spyOn(repositories.entitlements, "createOnceForPayment")
			.mockRejectedValueOnce(new Error("request cut off"));
		await runImportBatch({ repositories, config, now: NOW });
		create.mockRestore();
		expect((await repositories.subscriptions.get("sub_TEST0001"))!.paidThrough).toBe(PERIOD_END);

		stripe.set("sub_TEST0001", snapshot(1, 1000, { currentPeriodEnd: LATER_PERIOD_END }));
		await finishImport(repositories);
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "adopted" });
		expect((await repositories.subscriptions.get("sub_TEST0001"))!.paidThrough).toBe(LATER_PERIOD_END);
		const entitlement = (await repositories.entitlements.findByPaymentRef(
			subscriptionPaymentRef("sub_TEST0001"),
		))!;
		const graceMs = config.subscriptionGraceDays * 24 * 60 * 60 * 1000;
		expect(entitlement).toMatchObject({
			status: "active",
			expiresAt: new Date(Date.parse(LATER_PERIOD_END) + graceMs).toISOString(),
			// The renewal was paid here, so it is recorded as one.
			amountUsd: 10,
		});
		const events = (await repositories.analytics.listAll()).filter(
			(event) => event.metadata?.subscriptionId === "sub_TEST0001",
		);
		expect(events.map((event) => event.type)).toEqual(["subscription_renewed"]);
	});

	it("does nothing twice when two tabs run the same chunk at once", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		const [left, right] = await Promise.all([
			runImportBatch({ repositories, config, now: NOW }),
			runImportBatch({ repositories, config, now: NOW }),
		]);
		// Both worked on every member of the one chunk, and one chunk write lost.
		expect(left.processed).toBe(7);
		expect(right.processed).toBe(7);
		expect([left.conflict, right.conflict].sort()).toEqual([false, true]);
		// The winner's totals are recorded, and only once.
		expect((await repositories.imports.getJob())!.totals).toEqual({
			pending: 0,
			adopted: 4,
			granted: 2,
			skipped: 6,
			failed: 0,
		});

		const finished = await finishImport(repositories);
		expect(finished.totals).toEqual({ pending: 0, adopted: 4, granted: 2, skipped: 6, failed: 0 });
		// One subscription record, one entitlement and one reader per adopted member.
		const subscriptions = await repositories.subscriptions.listAll();
		expect(subscriptions.map((record) => record.id).sort()).toEqual([
			"sub_TEST0001",
			"sub_TEST0002",
			"sub_TEST0003",
			"sub_TEST0004",
		]);
		const entitlements = await repositories.entitlements.listAll();
		for (const record of subscriptions) {
			expect(
				entitlements.filter((entry) => entry.paymentRef === subscriptionPaymentRef(record.id)),
			).toHaveLength(1);
		}
		const readers = await repositories.readers.listAll();
		expect(readers.map((reader) => reader.stripeCustomerId).sort()).toEqual([
			"cus_TEST0001",
			"cus_TEST0002",
			"cus_TEST0003",
			"cus_TEST0004",
		]);
		// One grant per member given access by hand.
		expect((await repositories.entitlements.listGrants()).map((grant) => grant.subjectId).sort()).toEqual([
			"member:manual.dated@example.com",
			"member:manual.forever@example.com",
		]);
		expect(await repositories.analytics.listAll()).toEqual([]);
	});

	it("leaves a lost chunk write's members pending, and the next action finds them done", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		// This action's adoptions and grants happen, then its chunk write loses.
		const save = vi.spyOn(repositories.imports, "saveChunkIfUnchanged").mockResolvedValueOnce(false);
		const lost = await runImportBatch({ repositories, config, now: NOW });
		save.mockRestore();
		expect(lost.conflict).toBe(true);
		expect(lost.job!.totals).toMatchObject({ pending: 7, adopted: 0, granted: 0 });
		expect(Object.values(await itemsByMembership(repositories)).every((item) => item.state === "pending")).toBe(
			true,
		);
		expect(await repositories.subscriptions.listAll()).toHaveLength(4);

		const next = await runImportBatch({ repositories, config, now: NOW });
		expect(next.job).toMatchObject({ state: "finished" });
		expect(next.job!.totals).toEqual({ pending: 0, adopted: 4, granted: 2, skipped: 6, failed: 0 });
		expect(await repositories.subscriptions.listAll()).toHaveLength(4);
		expect(await repositories.entitlements.listGrants()).toHaveLength(2);
		expect(await repositories.entitlements.listAll()).toHaveLength(6);
		expect(await repositories.readers.listAll()).toHaveLength(4);
	});
});

describe("Stripe errors that may be temporary", () => {
	it("leaves the item pending and adopts it on a later batch", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		stripe.set("sub_TEST0001", stripeError("StripeConnectionError", null));
		const first = await runImportBatch({ repositories, config, now: NOW });
		expect(first.job?.state).toBe("running");
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "pending", attempts: 1 });

		stripe.set("sub_TEST0001", snapshot(1, 1000));
		const second = await runImportBatch({ repositories, config, now: NOW });
		expect(second.job?.state).toBe("finished");
		expect((await itemsByMembership(repositories))[1]).toMatchObject({ state: "adopted", attempts: 1 });
	});

	it(`marks the item failed after ${IMPORT_MAX_ATTEMPTS} tries`, async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		stripe.set("sub_TEST0002", stripeError("StripeRateLimitError", 429, "rate_limit"));
		for (let round = 1; round < IMPORT_MAX_ATTEMPTS; round += 1) {
			await runImportBatch({ repositories, config, now: NOW });
			expect((await itemsByMembership(repositories))[2]).toMatchObject({ state: "pending", attempts: round });
		}
		const last = await runImportBatch({ repositories, config, now: NOW });
		expect((await itemsByMembership(repositories))[2]).toMatchObject({
			state: "failed",
			reason: "stripe_unavailable",
			attempts: IMPORT_MAX_ATTEMPTS,
		});
		expect(last.job).toMatchObject({ state: "finished" });
		expect(last.job!.totals).toMatchObject({ adopted: 3, failed: 1 });
	});

	it("fails a definite answer at once", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		stripe.delete("sub_TEST0002");
		await runImportBatch({ repositories, config, now: NOW });
		expect((await itemsByMembership(repositories))[2]).toMatchObject({
			state: "failed",
			reason: "stripe_not_found",
			attempts: 0,
		});
	});

	it("stops the batch, without counting a try, when Stripe refuses the key", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		stripe.set("sub_TEST0001", stripeError("StripeAuthenticationError", 401));
		const batch = await runImportBatch({ repositories, config, now: NOW });
		expect(batch.stopped).toBe(STRIPE_KEY_REFUSED);
		expect(batch.processed).toBe(1);
		const items = await itemsByMembership(repositories);
		expect(items[1]).toMatchObject({ state: "pending", attempts: 0 });
		expect(items[2]).toMatchObject({ state: "pending", attempts: 0 });
		expect(batch.job!.totals.pending).toBe(7);
	});

	it("keeps the cursor on a chunk whose only pending member awaits a retry, then moves on", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		// Two chunks: the first has 200 members, the last of which keeps failing.
		await uploadExport({ repositories, text: generatedFile({ adopt: IMPORT_CHUNK_SIZE + 5 }), now: NOW });
		await startImport({ repositories, config, values: { level_1: "rule-site" }, now: NOW });
		const stuck = `sub_GEN${10_000 + IMPORT_CHUNK_SIZE}`;
		stripe.set(stuck, stripeError("StripeConnectionError", null));

		let job = (await repositories.imports.getJob())!;
		while (job.cursor === 0 && job.chunks[0]!.totals.pending > 1) {
			job = (await runImportBatch({ repositories, config, now: NOW, batchSize: 50 })).job!;
		}
		// Only the retrying member is left in chunk 0, tried once; the cursor waits for it.
		expect(job.cursor).toBe(0);
		expect(job.chunks[0]!.totals.pending).toBe(1);
		expect((await itemsByMembership(repositories))[10_000 + IMPORT_CHUNK_SIZE]).toMatchObject({
			state: "pending",
			attempts: 1,
		});
		for (let round = 2; round < IMPORT_MAX_ATTEMPTS; round += 1) {
			job = (await runImportBatch({ repositories, config, now: NOW, batchSize: 50 })).job!;
			expect(job.cursor).toBe(0);
			// Chunk 1 was not touched while chunk 0 had something pending.
			expect(job.chunks[1]!.totals.pending).toBe(5);
		}
		job = (await runImportBatch({ repositories, config, now: NOW, batchSize: 50 })).job!;
		expect(job.cursor).toBe(1);
		expect(job.chunks[0]!.totals).toMatchObject({ pending: 0, failed: 1, adopted: IMPORT_CHUNK_SIZE - 1 });
		job = (await runImportBatch({ repositories, config, now: NOW, batchSize: 50 })).job!;
		expect(job).toMatchObject({ state: "finished", cursor: 2 });
		expect(job.totals).toEqual({ pending: 0, adopted: IMPORT_CHUNK_SIZE + 4, granted: 0, skipped: 0, failed: 1 });
	});

	it("classifies Stripe's errors by type, status and code only", () => {
		expect(classifyStripeReadError(stripeError("StripeConnectionError", null))).toBe("temporary");
		expect(classifyStripeReadError(stripeError("StripeAPIError", 500))).toBe("temporary");
		expect(classifyStripeReadError(stripeError("StripeInvalidRequestError", 503))).toBe("temporary");
		expect(classifyStripeReadError(new TypeError("fetch failed"))).toBe("temporary");
		expect(classifyStripeReadError(stripeError("StripeInvalidRequestError", 404, "resource_missing"))).toBe(
			"not_found",
		);
		expect(classifyStripeReadError(stripeError("StripePermissionError", 403))).toBe("unauthorized");
		expect(classifyStripeReadError(stripeError("StripeCardError", 402, "card_declined"))).toBe("other");
	});
});

describe("grants from the file", () => {
	it("gives a manual membership access until the file's expiry, and one with none an open-ended grant", async () => {
		const repositories = await importedSite();
		const grants = await repositories.entitlements.listGrants();
		const bySubject = Object.fromEntries(grants.map((grant) => [grant.subjectId, grant]));
		expect(bySubject["member:manual.dated@example.com"]).toMatchObject({
			subjectType: "member",
			source: "grant",
			status: "active",
			amountUsd: 0,
			ruleId: "rule-site",
			ruleScopeType: "site",
			expiresAt: "2027-03-31T23:59:59.000Z",
			grantedBy: "admin-1",
		});
		expect(bySubject["member:manual.dated@example.com"]!.note).toMatch(
			/^Imported from Restrict Content Pro \(membership 8\)/,
		);
		expect(bySubject["member:manual.forever@example.com"]).toMatchObject({ expiresAt: null });
		// The free level's member is not given anything.
		expect(bySubject["member:free@example.com"]).toBeUndefined();
	});

	it("leaves one grant per member when imported twice", async () => {
		const repositories = await importedSite();
		await uploadExport({ repositories, text: FIXTURE_TEXT, now: NOW });
		await startImport({ repositories, config, values: BOTH_LEVELS, now: NOW });
		await finishImport(repositories);
		const grants = await repositories.entitlements.listGrants();
		expect(grants.map((grant) => grant.subjectId).sort()).toEqual([
			"member:manual.dated@example.com",
			"member:manual.forever@example.com",
		]);
	});

	it("skips the members of a level the owner chose not to import", async () => {
		const repositories = await uploadedSite();
		await startImport({ repositories, config, values: { level_1: "rule-site", level_2: "skip" }, now: NOW });
		await finishImport(repositories);
		const items = await itemsByMembership(repositories);
		for (const id of [2, 3, 5, 9]) {
			expect(items[id]).toMatchObject({ state: "skipped", reason: "level_not_mapped" });
		}
		const asked = stripeMock.retrieve.mock.calls.map(([input]) => input.subscriptionId);
		expect(asked.sort()).toEqual(["sub_TEST0001", "sub_TEST0004"]);
		expect((await repositories.imports.getJob())!.totals).toEqual({
			pending: 0,
			adopted: 2,
			granted: 1,
			skipped: 9,
			failed: 0,
		});
	});
});

describe("signing in after the import", () => {
	type Mail = Parameters<SignInEmailSender["send"]>[0];

	function sender() {
		const sent: Mail[] = [];
		return { sent, sender: { send: async (message: Mail) => void sent.push(message) } };
	}

	function tokenFrom(mail: Mail): string {
		const link = mail.text.split("\n").find((line) => line.startsWith("https://"))!;
		return new URL(link).searchParams.get("em_cash_token")!;
	}

	async function access(repositories: Repositories, cookie?: string) {
		return resolveAccess({
			repositories,
			config,
			content: membersArticle,
			request: new Request(membersArticle.url, {
				headers: { accept: "text/html", ...(cookie ? { cookie } : {}) },
			}),
			requestKind: "browser",
		});
	}

	async function signIn(repositories: Repositories, email: string) {
		const mail = sender();
		await requestSignInLink({
			repositories,
			config,
			request: new Request("https://example.com/_emdash/api/plugins/em-cash/signin", { method: "POST" }),
			email,
			emailSender: mail.sender,
			now: NOW,
		});
		return mail.sent;
	}

	it("lets an imported member complete an emailed link and read member content", async () => {
		// resolveAccess reads the clock; the session made at NOW lasts a year.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		const repositories = await importedSite();
		expect(await access(repositories)).toMatchObject({ allowed: false });

		const sent = await signIn(repositories, "Old.Price@example.com");
		expect(sent).toHaveLength(1);
		const result = await completeSignIn({
			repositories,
			request: new Request("https://example.com/account", { method: "POST" }),
			token: tokenFrom(sent[0]!),
			now: NOW,
		});
		expect(result.ok).toBe(true);
		const session = result.cookies!.find((cookie) => cookie.name === EM_CASH_SESSION_COOKIE)!;
		expect(await access(repositories, `${EM_CASH_SESSION_COOKIE}=${session.value}`)).toMatchObject({
			allowed: true,
			reason: "entitlement_subscription",
		});
	});

	it("sends nobody else a link, and a session without the link reads nothing", async () => {
		const repositories = await importedSite();
		expect(await signIn(repositories, "stranger@example.com")).toHaveLength(0);
		// A member skipped by the import (expired) is not known either.
		expect(await signIn(repositories, "expired@example.com")).toHaveLength(0);
		expect(await access(repositories, `${EM_CASH_SESSION_COOKIE}=not-a-session`)).toMatchObject({
			allowed: false,
		});
	});
});

describe("deleting the imported file data", () => {
	it("removes every chunk and keeps the totals", async () => {
		const repositories = await importedSite();
		const before = (await repositories.imports.getJob())!;
		expect(before.chunkCount).toBe(1);
		expect(await storedItems(repositories)).toHaveLength(7);

		expect(await deleteImportData({ repositories, now: NOW })).toMatchObject({ ok: true });
		const after = (await repositories.imports.getJob())!;
		expect(await repositories.imports.getChunk(before.id, 0)).toBeNull();
		expect(after.totals).toEqual(before.totals);
		expect(after.itemsDeletedAt).toBe(NOW.toISOString());
	});

	it("refuses before the import has finished", async () => {
		const repositories = await uploadedSite();
		expect(await deleteImportData({ repositories, now: NOW })).toMatchObject({ ok: false });
		expect(await storedItems(repositories)).toHaveLength(7);
	});

	it("puts no email address in an analytics event, the job record or a log line", async () => {
		const logged: unknown[][] = [];
		for (const method of ["log", "info", "warn", "error", "debug"] as const) {
			vi.spyOn(console, method).mockImplementation((...args: unknown[]) => void logged.push(args));
		}
		stripe.set("sub_TEST0002", stripeError("StripeConnectionError", null));
		const repositories = await importedSite();
		stripe.set("sub_TEST0003", snapshot(3, 1200, { currentPeriodEnd: LATER_PERIOD_END }));
		await runStripeCheckBatch({ repositories, config, now: NOW });

		expect(JSON.stringify(await repositories.analytics.listAll())).not.toContain("@");
		expect(JSON.stringify(await repositories.imports.getJob())).not.toContain("@");
		expect(JSON.stringify(logged)).not.toContain("@");
	});
});

describe("checking against Stripe", () => {
	it("retries failed, not-live and legacy no-paid-period candidates with the saved mapping in bounded batches", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		await uploadExport({ repositories, text: generatedFile({ adopt: 3, grant: 1, expired: 1 }), now: NOW });
		stripe.set("sub_GEN10001", stripeError("StripeConnectionError", null));
		stripe.set("sub_GEN10002", { ...generatedSnapshot("sub_GEN10002")!, status: "incomplete_expired" });
		stripe.set("sub_GEN10003", { ...generatedSnapshot("sub_GEN10003")!, currency: "usd" });
		await startImport({ repositories, config, values: { level_1: siteRule.id, level_2: "skip" }, now: NOW });
		await finishImport(repositories);
		const initial = (await repositories.imports.getJob())!;
		const stored = (await repositories.imports.getChunk(initial.id, 0))!;
		// A stored outcome from an older version of the importer must also recover.
		await repositories.imports.saveChunkIfUnchanged({
			...stored.chunk,
			items: stored.chunk.items.map((item) => item.subscriptionId === "sub_GEN10003" ? { ...item, state: "skipped", reason: "no_paid_period" } : item),
		}, stored.revision);
		stripe.clear();
		stripeMock.retrieve.mockClear();
		let checked: ImportJobRecord | null = null;
		for (let batch = 0; batch < 5; batch += 1) {
			const before = stripeMock.retrieve.mock.calls.length;
			checked = await runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 1 });
			expect(stripeMock.retrieve.mock.calls.length - before).toBeLessThanOrEqual(1);
			if (checked!.check!.finishedAt) break;
		}
		expect(checked!.check).toMatchObject({ recovered: 3, unresolved: 0, finishedAt: NOW.toISOString() });
		expect(checked!.totals).toMatchObject({ adopted: 3, failed: 0, skipped: 2 });
		expect(await repositories.subscriptions.listAll()).toHaveLength(3);
		expect(await repositories.entitlements.listGrants()).toEqual([]);
		expect((await storedItems(repositories)).find((item) => item.action === "grant")).toMatchObject({ state: "skipped", reason: "level_not_mapped" });
	});

	it("keeps unresolved billing exceptions visible and recovers them on a later check", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		await uploadExport({ repositories, text: generatedFile({ adopt: 1 }), now: NOW });
		stripe.set("sub_GEN10001", { ...generatedSnapshot("sub_GEN10001")!, customerId: "cus_OTHER" });
		await startImport({ repositories, config, values: { level_1: siteRule.id }, now: NOW });
		await finishImport(repositories);
		const first = await runStripeCheckBatch({ repositories, config, now: NOW });
		expect(first!.check).toMatchObject({ recovered: 0, unresolved: 1, finishedAt: NOW.toISOString() });
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		stripe.clear();
		const next = await runStripeCheckBatch({ repositories, config, now: NOW });
		expect(next!.check).toMatchObject({ recovered: 1, unresolved: 0 });
		expect(next!.totals).toMatchObject({ adopted: 1, failed: 0 });
	});

	it("reports unresolved candidates whose deleted file data prevents retry", async () => {
		const repositories = await importedSite();
		await deleteImportData({ repositories, now: NOW });
		const checked = await runStripeCheckBatch({ repositories, config, now: NOW });
		expect(checked!.check).toMatchObject({ candidatesUnavailable: true, unresolved: 1 });
	});

	it("reports unchanged, changed, ended and unreadable subscriptions", async () => {
		const repositories = await importedSite();
		stripe.set("sub_TEST0002", snapshot(2, 1500, { currentPeriodEnd: LATER_PERIOD_END }));
		stripe.set("sub_TEST0003", snapshot(3, 1200, { status: "canceled", endedAt: "2026-11-11T00:00:00.000Z" }));
		stripe.set("sub_TEST0004", stripeError("StripeConnectionError", null));

		const job = await runStripeCheckBatch({ repositories, config, now: new Date("2026-11-12T00:00:00.000Z") });
		expect(job!.check).toMatchObject({ unchanged: 1, changed: 1, ended: 1, unreadable: 1 });
		expect(job!.check!.finishedAt).not.toBeNull();
		expect((await repositories.subscriptions.get("sub_TEST0003"))!.status).toBe("canceled");
		// The renewal found by the check is recorded once, as a renewal.
		expect((await repositories.analytics.listAll()).map((event) => event.type).sort()).toEqual([
			"subscription_renewed",
		]);
	});

	it("keeps the newer progress when a slower batch from another tab finishes last", async () => {
		const repositories = await importedSite();
		// Tab A starts a check and stalls on its first Stripe read.
		let releaseA!: () => void;
		const gate = new Promise<void>((resolve) => {
			releaseA = resolve;
		});
		let aStalled!: () => void;
		const stalled = new Promise<void>((resolve) => {
			aStalled = resolve;
		});
		const read = stripeMock.retrieve.getMockImplementation()!;
		stripeMock.retrieve.mockImplementationOnce(async (input: { subscriptionId: string }) => {
			aStalled();
			await gate;
			return read(input);
		});
		const tabA = runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 2 });
		await stalled;

		// Tab B checks two batches meanwhile.
		await runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 2 });
		const tabB = await runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 2 });
		expect(tabB!.check).toMatchObject({ unchanged: 4, cursor: null });

		releaseA();
		await tabA;
		// A's older cursor and counts were discarded.
		expect((await repositories.imports.getJob())!.check).toEqual(tabB!.check);
	});

	it("works through the subscriptions a batch at a time, then starts again", async () => {
		const repositories = await importedSite();
		const first = await runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 3 });
		expect(first!.check).toMatchObject({ unchanged: 3, finishedAt: null });
		expect(first!.check!.cursor).not.toBeNull();
		const second = await runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 3 });
		expect(second!.check).toMatchObject({ unchanged: 4, cursor: null });
		expect(second!.check!.finishedAt).not.toBeNull();
		const third = await runStripeCheckBatch({ repositories, config, now: NOW, batchSize: 3 });
		expect(third!.check).toMatchObject({ unchanged: 3, finishedAt: null });
	});

	it("uses EM_CASH_IMPORT_BATCH_SIZE for its batches", async () => {
		const repositories = await importedSite();
		const job = await runStripeCheckBatch({ repositories, config: { ...config, importBatchSize: 2 }, now: NOW });
		expect(job!.check).toMatchObject({ unchanged: 2, finishedAt: null });
	});

	it("walks the imported subscription records, so it still works after the file data is deleted", async () => {
		const repositories = await importedSite();
		// A subscription bought on this site is not part of the check.
		const imported = (await repositories.subscriptions.get("sub_TEST0001"))!;
		const { importSource: _source, importedAt: _at, ...bought } = imported;
		await repositories.subscriptions.upsert({ ...bought, id: "sub_BOUGHT" });
		await deleteImportData({ repositories, now: NOW });
		const job = await runStripeCheckBatch({ repositories, config, now: NOW });
		expect(job!.check).toMatchObject({ unchanged: 4, changed: 0, ended: 0, unreadable: 0 });
		expect(job!.check!.finishedAt).not.toBeNull();
		const asked = stripeMock.retrieve.mock.calls.map(([input]) => input.subscriptionId);
		expect(asked).not.toContain("sub_BOUGHT");
	});
});

describe("what an upload stores", () => {
	it("stores only the members to adopt or grant; a planned skip is a count, nowhere in storage", async () => {
		const { repositories, storage, kv } = createCountedTestRepositories();
		await repositories.rules.create(siteRule);
		expect(await uploadExport({ repositories, text: FIXTURE_TEXT, now: NOW })).toMatchObject({ ok: true });
		const job = (await repositories.imports.getJob())!;
		expect(job.plannedSkips).toEqual({ expired: 1, pending: 1, free_level: 1, disabled: 1, no_email: 1 });
		expect(job.totals).toEqual({ pending: 7, adopted: 0, granted: 0, skipped: 5, failed: 0 });
		expect((await storedItems(repositories)).map((item) => [item.id, item.action])).toEqual([
			[1, "adopt"],
			[2, "adopt"],
			[3, "adopt"],
			[4, "adopt"],
			[5, "adopt"],
			[8, "grant"],
			[9, "grant"],
		]);

		// Every row and every KV value, as stored.
		const everything = JSON.stringify({
			chunks: (await storage.import_chunks.query()).items,
			kv: await kv.list(),
		});
		expect(everything).toContain("active.standard@example.com");
		for (const skipped of ["expired@example.com", "pending@example.com", "free@example.com", "disabled@example.com"]) {
			expect(everything).not.toContain(skipped);
		}
		// Nor their Stripe IDs.
		for (const id of ["sub_TEST0006", "sub_TEST0011", "sub_TEST0012", "cus_TEST0012"]) {
			expect(everything).not.toContain(id);
		}
	});

	it("writes one row per 200 members to import, plus a constant few", async () => {
		const { repositories, counter } = createCountedTestRepositories();
		await repositories.rules.create(siteRule);
		const text = generatedFile({ adopt: 450, grant: 200, expired: 300 });
		counter.reset();
		expect(await uploadExport({ repositories, text, now: NOW })).toMatchObject({ ok: true });
		const { queries, writes } = counter;
		const job = (await repositories.imports.getJob())!;
		expect(job.chunkCount).toBe(4);
		// Writes: the job, 4 chunks, the job marked stored.
		expect(writes).toBe(job.chunkCount + 2);
		// Queries: those and one read of any earlier job.
		expect(queries).toBe(job.chunkCount + 3);

		// Replacing it deletes the old chunks (one query) and the old job (two).
		counter.reset();
		expect(await uploadExport({ repositories, text, replace: true, now: NOW })).toMatchObject({ ok: true });
		expect(counter.queries).toBe(job.chunkCount + 6);
		expect(await repositories.imports.getChunk(job.id, 0)).toBeNull();
	});

	it(`fits the largest upload, ${IMPORT_MAX_IMPORTABLE.toLocaleString("en-US")} members, in the Free plan's 50 queries`, async () => {
		const { repositories, counter } = createCountedTestRepositories();
		await uploadExport({ repositories, text: FIXTURE_TEXT, now: NOW });
		counter.reset();
		const text = generatedFile({ adopt: IMPORT_MAX_IMPORTABLE });
		expect(await uploadExport({ repositories, text, replace: true, now: NOW })).toMatchObject({ ok: true });
		expect(counter.queries).toBe(31);
		expect((await repositories.imports.getJob())!.chunkCount).toBe(25);

		const tooMany = generatedFile({ adopt: IMPORT_MAX_IMPORTABLE + 1, expired: 10 });
		const refused = await uploadExport({ repositories, text: tooMany, replace: true, now: NOW });
		expect(refused).toMatchObject({ ok: false });
		expect((refused as { error: string }).error).toMatch(/5,001 memberships to import\. The importer takes at most 5,000/);
	});

	it("keeps a chunk of 200 of the largest possible members under EmDash's 1 MiB value cap", () => {
		// The longest address normalizeEmail accepts, in characters JSON writes as six-byte escapes.
		const email = `${"\ud800".repeat(249)}@a.bc`;
		expect(normalizeEmail(email)).toBe(email);
		const item: ImportItem = {
			id: Number.MAX_SAFE_INTEGER,
			action: "adopt",
			email,
			levelId: Number.MAX_SAFE_INTEGER,
			customerId: `cus_${"A".repeat(250)}`,
			subscriptionId: `sub_${"A".repeat(250)}`,
			expirationDate: "2026-11-10T12:00:00.123456Z",
			state: "adopted",
			reason: "unsupported_gateway",
			attempts: IMPORT_MAX_ATTEMPTS,
		};
		const chunk: ImportChunkRecord = {
			jobId: "01JZZZZZZZZZZZZZZZZZZZZZZZ",
			index: 24,
			version: Number.MAX_SAFE_INTEGER,
			items: Array.from({ length: IMPORT_CHUNK_SIZE }, () => item),
		};
		const bytes = new TextEncoder().encode(JSON.stringify(chunk)).byteLength;
		expect(bytes).toBeLessThan(1024 * 1024);
		expect(bytes).toBeLessThan(470_000);
	});

	it("removes what it wrote and says so plainly when storing fails part way", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		const create = repositories.imports.createChunk.bind(repositories.imports);
		let calls = 0;
		vi.spyOn(repositories.imports, "createChunk").mockImplementation(async (chunk) => {
			calls += 1;
			if (calls === 3) throw new Error("D1_ERROR: too many SQL variables");
			return create(chunk);
		});
		const text = generatedFile({ adopt: 650 });
		const result = await uploadExport({ repositories, text, now: NOW });
		expect(result).toEqual({ ok: false, error: IMPORT_STORE_FAILED });
		expect(await repositories.imports.getJob()).toBeNull();
		expect(stripeMock.retrieve).not.toHaveBeenCalled();
	});

	it("leaves a job that cannot be started, only discarded, when even the clean-up fails", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		const create = repositories.imports.createChunk.bind(repositories.imports);
		let calls = 0;
		vi.spyOn(repositories.imports, "createChunk").mockImplementation(async (chunk) => {
			calls += 1;
			if (calls === 2) throw new Error("storage went away");
			return create(chunk);
		});
		vi.spyOn(repositories.imports, "deleteChunks").mockRejectedValueOnce(new Error("still gone"));
		const result = await uploadExport({ repositories, text: generatedFile({ adopt: 450 }), now: NOW });
		expect(result).toEqual({ ok: false, error: IMPORT_STORE_FAILED });

		const job = (await repositories.imports.getJob())!;
		expect(job).toMatchObject({ state: "uploaded", storedAt: null, chunkCount: 3 });
		expect(await startImport({ repositories, config, values: { level_1: "rule-site" }, now: NOW })).toEqual({
			ok: false,
			error: IMPORT_NOT_STORED,
		});
		expect((await runImportBatch({ repositories, config, now: NOW })).processed).toBe(0);

		expect(await discardUpload({ repositories })).toMatchObject({ ok: true });
		expect(await repositories.imports.getJob()).toBeNull();
		expect(await repositories.imports.getChunk(job.id, 0)).toBeNull();
		expect(stripeMock.retrieve).not.toHaveBeenCalled();
	});
});

describe("running across several chunks", () => {
	it("finishes with the right totals, and resumes after an action that died part way", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		await uploadExport({ repositories, text: generatedFile({ adopt: 430, grant: 20, expired: 50 }), now: NOW });
		await startImport({ repositories, config, values: { level_1: "rule-site", level_2: "rule-site" }, now: NOW });
		expect((await repositories.imports.getJob())!.chunkCount).toBe(3);

		let actions = 0;
		const run = () => {
			actions += 1;
			return runImportBatch({ repositories, config, now: NOW, actorId: "admin-1", batchSize: 50 });
		};
		for (let index = 0; index < 5; index += 1) await run();

		// An action whose chunk write fails after it adopted members: it throws,
		// as the request would, and records nothing.
		vi.spyOn(repositories.imports, "saveChunkIfUnchanged").mockRejectedValueOnce(new Error("request cut off"));
		await expect(run()).rejects.toThrow("request cut off");
		const midway = (await repositories.imports.getJob())!;
		expect(midway.state).toBe("running");

		let job = midway;
		while (job.state !== "finished") {
			job = (await run()).job!;
			expect(actions).toBeLessThan(30);
		}
		expect(job.totals).toEqual({ pending: 0, adopted: 430, granted: 20, skipped: 50, failed: 0 });
		expect(job.cursor).toBe(3);
		expect(await repositories.subscriptions.listAll()).toHaveLength(430);
		expect(await repositories.readers.listAll()).toHaveLength(430);
		expect(await repositories.entitlements.listGrants()).toHaveLength(20);
		expect(await repositories.entitlements.listAll()).toHaveLength(450);
		expect((await storedItems(repositories)).every((item) => item.state !== "pending")).toBe(true);
	});

	it(`honours EM_CASH_IMPORT_BATCH_SIZE`, async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		await uploadExport({ repositories, text: generatedFile({ adopt: 12 }), now: NOW });
		await startImport({ repositories, config, values: { level_1: "rule-site" }, now: NOW });
		const small = { ...config, importBatchSize: 5 };
		const first = await runImportBatch({ repositories, config: small, now: NOW });
		expect(first.processed).toBe(5);
		expect(first.job!.totals).toMatchObject({ pending: 7, adopted: 5 });
		expect(stripeMock.retrieve).toHaveBeenCalledTimes(5);
		// A value outside 1 to 50 that reached the runner falls back to 20.
		const wild = await runImportBatch({ repositories, config: { ...config, importBatchSize: 500 }, now: NOW });
		expect(wild.processed).toBe(7);
		expect(wild.job).toMatchObject({ state: "finished" });
	});

	it("skips the members of a level set to \"Do not import\" without counting them against the batch", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(siteRule);
		await uploadExport({ repositories, text: generatedFile({ adopt: 3, grant: 40 }), now: NOW });
		await startImport({ repositories, config, values: { level_1: "rule-site", level_2: "skip" }, now: NOW });
		const batch = await runImportBatch({ repositories, config: { ...config, importBatchSize: 3 }, now: NOW });
		expect(batch.processed).toBe(3);
		expect(batch.job).toMatchObject({ state: "finished" });
		expect(batch.job!.totals).toEqual({ pending: 0, adopted: 3, granted: 0, skipped: 40, failed: 0 });
	});
});

/**
 * Storage queries one whole admin request on the Import page makes, as the
 * tests below measure them (with EmDash Memberships' demo rules already in place).
 * The figures in config.ts, the README and docs/SECURITY_BOUNDARIES.md
 * come from here. `show` is the part that does not depend on the number of
 * chunks; the press reads one more query per chunk holding a member who
 * was not imported, 25 at most.
 */
const IMPORT_PAGE_QUERIES = {
	upload: 31,
	continue20: 148,
	continue4: 36,
	// Three adoptions and one subscription Stripe reports cancelled. A
	// finishing press costs what a continuing press of the same members does.
	final4: 30,
	show: 2,
};

describe("what each step costs in database queries", () => {
	it("measures an adoption, a grant, a whole action and a Stripe check batch", async () => {
		const { repositories, counter } = createCountedTestRepositories();
		await repositories.rules.create(siteRule);

		counter.reset();
		await adoptMembership({ repositories, config, membership: membershipFromFile(1), rule: siteRule, now: NOW });
		const adoption = counter.queries;
		counter.reset();
		await grantImportedMembership({
			repositories,
			jobId: "job-1",
			membership: membershipFromFile(8),
			rule: siteRule,
			actorId: null,
			now: NOW,
		});
		const grant = counter.queries;
		// Recording a grant reads the publisher’s event subscriptions and defers the plan lookup.
		expect({ adoption, grant }).toEqual({ adoption: 7, grant: 5 });

		await uploadExport({ repositories, text: generatedFile({ adopt: 20 }), replace: true, now: NOW });
		await startImport({ repositories, config, values: { level_1: "rule-site" }, now: NOW });
		counter.reset();
		const batch = await runImportBatch({ repositories, config, now: NOW });
		expect(batch.processed).toBe(20);
		// Read the job, the chunk and the rule; write the chunk; read and write the job.
		expect(counter.queries).toBe(6 + 20 * adoption);

		counter.reset();
		const checked = await runStripeCheckBatch({ repositories, config, now: NOW });
		expect(checked!.check!.unchanged).toBe(20);
		// Read the job and one page of records, read and write the job; each
		// unchanged record's sync reads the record twice, verifies its canonical
		// reader mapping, finds its entitlement, writes it back and records the audited event.
		// Registering a payment lease, checking the erasure marker and releasing the lease add three queries.
		const perCheck = (counter.queries - 4) / 20;
		expect(perCheck).toBe(10);
	});

	/** One whole admin request on the Import page, with the queries it made. */
	async function press(
		setup: ReturnType<typeof createCountedTestRepositories>,
		interaction: NonNullable<Parameters<typeof buildAdminResponse>[0]["interaction"]>,
		batchSize: number,
	) {
		setup.counter.reset();
		const response = await buildAdminResponse({
			repositories: setup.repositories,
			config: { ...config, importBatchSize: batchSize },
			page: "/import",
			interaction,
			actorId: "admin-1",
			now: NOW,
		});
		return { queries: setup.counter.queries, writes: setup.counter.writes, response };
	}
	const continuePress = { type: "block_action" as const, action_id: "import_continue" };
	const showPress = { type: "block_action" as const, action_id: "import_show_problems" };

	/**
	 * Test repositories with a membership rule, after one page load, so Em
	 * Cash's demo-rule check is in the state it has on every request but a
	 * site's first (one query; the first adds up to two more).
	 */
	async function countedSite() {
		const setup = createCountedTestRepositories();
		await setup.repositories.rules.create(siteRule);
		await press(setup, { type: "page_load" }, 4);
		return setup;
	}

	it("measures each kind of press on the Import page", async () => {
		// The largest upload: 5,000 members to import, 25 chunks.
		const big = await countedSite();
		const file = generatedFile({ adopt: IMPORT_MAX_IMPORTABLE });
		expect(
			(await press(big, { type: "form_submit", action_id: "import_upload", values: { file } }, 4)).queries,
		).toBe(IMPORT_PAGE_QUERIES.upload);

		for (const batchSize of [20, 4] as const) {
			const legacy = await countedSite();
			await uploadExport({ repositories: legacy.repositories, text: generatedFile({ adopt: 40 }), now: NOW });
			await startImport({ repositories: legacy.repositories, config, values: { level_1: "rule-site" }, now: NOW });
			expect((await press(legacy, continuePress, batchSize)).queries).toBe(
				IMPORT_PAGE_QUERIES[`continue${batchSize}`],
			);
		}

		const setup = await countedSite();
		await press(setup, { type: "form_submit", action_id: "import_upload", values: { file: generatedFile({ adopt: 10 }) } }, 20);
		const batch_id = (await setup.repositories.imports.getJob())!.id;
		const mapped = await press(setup, { type: "form_submit", action_id: "import_rehearse", values: { batch_id, level_1: "rule-site" } }, 20);
		expect(mapped.response.toast?.type).toBe("success");
		for (let i = 0; i < 2; i += 1) {
			const checked = await press(setup, { type: "block_action", action_id: "import_rehearse_continue", value: batch_id }, 20);
			expect(checked.response.toast?.type).toBe("success");
			expect(checked.queries).toBeLessThan(50);
		}
		const approved = await press(setup, { type: "form_submit", action_id: "import_start", values: { batch_id, adopt: true } }, 20);
		expect(approved.response.toast?.type).toBe("success");
		expect(await setup.repositories.subscriptions.listAll()).toEqual([]);
		const applied = await press(setup, { ...continuePress, value: batch_id }, 20);
		expect(applied.response.toast?.type).toBe("info");
		expect(await setup.repositories.subscriptions.listAll()).toHaveLength(3);
		expect(applied.queries).toBe(51);
		const smaller = await press(setup, { ...continuePress, value: batch_id }, 2);
		expect(await setup.repositories.subscriptions.listAll()).toHaveLength(5);
		expect(smaller.queries).toBeLessThan(45);

		// The press that finishes, a full batch of 4 with one member Stripe
		// reports as cancelled. It shows the totals and the button, and reads
		// no chunk for the list.
		const ending = await countedSite();
		await uploadExport({ repositories: ending.repositories, text: generatedFile({ adopt: 8 }), now: NOW });
		await startImport({ repositories: ending.repositories, config, values: { level_1: "rule-site" }, now: NOW });
		await runImportBatch({ repositories: ending.repositories, config: { ...config, importBatchSize: 4 }, now: NOW });
		stripe.set("sub_GEN10008", snapshot(0, 1000, { id: "sub_GEN10008", customerId: "cus_GEN10008", status: "incomplete_expired" }));
		const last = await press(ending, continuePress, 4);
		const lastText = JSON.stringify(last.response.blocks);
		expect(lastText).toContain("Import finished");
		expect(lastText).toContain("import_show_problems");
		expect(lastText).not.toContain("@");
		expect(last.response.blocks.find((block) => block.type === "table")).toBeUndefined();
		expect(last.queries).toBe(IMPORT_PAGE_QUERIES.final4);
		expect(last.queries).toBeLessThanOrEqual(IMPORT_PAGE_QUERIES.continue4);
		expect(ending.counter.byCall["import_chunks.getVersioned"]).toBe(1);

		// "Show members that were not imported" reads, and writes nothing.
		const shown = await press(ending, showPress, 4);
		expect(JSON.stringify(shown.response.blocks)).toContain("adopt7@example.com");
		expect(shown.writes).toBe(0);
		expect(shown.queries).toBe(IMPORT_PAGE_QUERIES.show + 1);
	});

	it("reads at most every chunk, and nothing else, to list who was not imported", async () => {
		const setup = await countedSite();
		await uploadExport({
			repositories: setup.repositories,
			text: generatedFile({ adopt: IMPORT_MAX_IMPORTABLE }),
			now: NOW,
		});
		// Every one of the 25 chunks says it holds a failure, so each is read.
		await setup.repositories.imports.updateJob((job) => ({
			...job,
			state: "finished",
			chunks: Array.from({ length: job.chunkCount }, () => ({
				version: 1,
				totals: { pending: 0, adopted: 199, granted: 0, skipped: 0, failed: 1 },
			})),
		}));
		const shown = await press(setup, showPress, 4);
		expect(shown.writes).toBe(0);
		expect(shown.queries).toBe(IMPORT_PAGE_QUERIES.show + 25);
	});
});
