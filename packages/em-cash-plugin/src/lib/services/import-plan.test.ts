import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import { emptyTotals, type ImportJobRecord } from "../repositories/imports.js";
import type { RuleRecord } from "../types.js";
import { parseRcpExport, type RcpExport } from "./import-format.js";
import {
	buildImportPreview,
	DO_NOT_IMPORT,
	MAPPING_INCOMPLETE,
	NO_MEMBERSHIP_RULE,
	planFile,
	readMapping,
	uncoveredRestrictions,
} from "./import-plan.js";

const FIXTURE_TEXT = readFileSync(
	fileURLToPath(
		new URL("../../../../../tools/rcp-export/fixtures/example-export.json", import.meta.url),
	),
	"utf8",
);
/** The fixture was "exported" at this moment. */
const NOW = new Date("2026-11-10T12:00:00.000Z");

function fixtureFile(change?: (file: Record<string, any>) => void): RcpExport {
	const raw = JSON.parse(FIXTURE_TEXT);
	change?.(raw);
	const parsed = parseRcpExport(JSON.stringify(raw));
	if (!parsed.ok) throw new Error(parsed.error);
	return parsed.file;
}

function rule(overrides: Partial<RuleRecord> & Pick<RuleRecord, "id">): RuleRecord {
	return {
		scopeType: "site",
		scopeKey: "default",
		model: "subscription",
		priceUsd: 15,
		interval: "month",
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

function jobFor(file: RcpExport): ImportJobRecord {
	const plan = planFile(file, NOW);
	return {
		id: "job-1",
		uploadedAt: NOW.toISOString(),
		uploadedBy: null,
		exportedAt: file.exportedAt,
		source: {
			pluginVersion: file.source.pluginVersion,
			wordpressVersion: file.source.wordpressVersion,
			siteUrl: file.source.siteUrl,
			currency: file.source.currency,
		},
		counts: {
			levels: file.counts.levels,
			memberships: file.counts.memberships,
			membershipsByStatus: file.counts.membershipsByStatus ?? {},
			membershipsWithoutEmail: file.counts.membershipsWithoutEmail,
			entriesWithRestrictShortcode: file.counts.entriesWithRestrictShortcode,
		},
		levels: plan.levels,
		plannedSkips: plan.plannedSkips,
		restrictions: plan.restrictions,
		mapping: null,
		state: "uploaded",
		startedAt: null,
		finishedAt: null,
		totals: emptyTotals(),
		itemsDeletedAt: null,
		check: null,
	};
}

const gbp = { currency: "gbp", stripeSecretKey: "sk_test_123" };

describe("planning the fixture", () => {
	it("gives each membership the action its README row implies", () => {
		const plans = Object.fromEntries(
			planFile(fixtureFile(), NOW).plans.map(({ membership, plan }) => [membership.id, plan]),
		);
		expect(plans).toEqual({
			1: { action: "adopt", reason: null }, // active, Stripe, level 1
			2: { action: "adopt", reason: null }, // active, Stripe, level 2
			3: { action: "adopt", reason: null }, // active, Stripe, old price
			4: { action: "adopt", reason: null }, // cancelled, expiry in the future
			5: { action: "adopt", reason: null }, // cancelled, expiry past: Stripe decides
			6: { action: "skip", reason: "expired" },
			7: { action: "skip", reason: "pending" },
			8: { action: "grant", reason: null }, // manual, expiry 2027-03-31
			9: { action: "grant", reason: null }, // manual, never expires
			10: { action: "skip", reason: "free_level" },
			11: { action: "skip", reason: "disabled" },
			12: { action: "skip", reason: "no_email" },
		});
	});

	it("summarises levels by count and price, with no member's address in the summary", () => {
		const plan = planFile(fixtureFile(), NOW);
		expect(plan.levels).toEqual([
			{
				levelId: 1,
				name: "Monthly Standard",
				price: "10.00",
				adopt: 2,
				grant: 1,
				prices: [{ amount: "10.00", count: 2 }],
			},
			{
				levelId: 2,
				name: "Monthly Plus",
				price: "15.00",
				adopt: 3,
				grant: 1,
				prices: [
					{ amount: "15.00", count: 2 },
					{ amount: "12.00", count: 1 },
				],
			},
		]);
		expect(plan.plannedSkips).toEqual({
			expired: 1,
			pending: 1,
			free_level: 1,
			disabled: 1,
			no_email: 1,
		});
		const summary = JSON.stringify({ ...plan, plans: undefined });
		expect(summary).not.toContain("@");
	});

	it("skips a grant whose expiry has passed, another gateway's subscription and a broken address", () => {
		const file = fixtureFile((raw) => {
			raw.memberships[7].expirationDate = "2026-11-01T00:00:00Z";
			raw.memberships[8].gateway = "paypal";
			raw.memberships[8].gatewaySubscriptionId = "I-PAYPAL123";
			raw.memberships[0].email = "not an address";
			raw.memberships[1].status = "unknown";
			raw.memberships[2].levelId = 99;
			raw.memberships[3].gatewayCustomerId = null;
		});
		const plans = Object.fromEntries(
			planFile(file, NOW).plans.map(({ membership, plan }) => [membership.id, plan.reason]),
		);
		expect(plans[8]).toBe("ended");
		expect(plans[9]).toBe("unsupported_gateway");
		expect(plans[1]).toBe("invalid");
		expect(plans[2]).toBe("invalid");
		expect(plans[3]).toBe("invalid");
		expect(plans[4]).toBe("invalid");
	});
});

describe("the preview", () => {
	it("preselects the only membership rule and can start", () => {
		const preview = buildImportPreview({
			job: jobFor(fixtureFile()),
			rules: [rule({ id: "rule-site" })],
			config: gbp,
			stripeConfigured: true,
		});
		expect(preview.blockers).toEqual([]);
		expect(preview.canStart).toBe(true);
		expect(preview.levels.map((level) => level.selected)).toEqual(["rule-site", "rule-site"]);
		// Two entries contain a [restrict] shortcode.
		expect(preview.warnings.some((warning) => warning.includes("[restrict] shortcode"))).toBe(true);
	});

	it("leaves the choice open with several rules", () => {
		const preview = buildImportPreview({
			job: jobFor(fixtureFile()),
			rules: [rule({ id: "rule-site" }), rule({ id: "rule-videos", scopeType: "collection", scopeKey: "videos" })],
			config: gbp,
			stripeConfigured: true,
		});
		expect(preview.canStart).toBe(true);
		expect(preview.levels.map((level) => level.selected)).toEqual([null, null]);
	});

	it("cannot start without a membership rule", () => {
		const preview = buildImportPreview({
			job: jobFor(fixtureFile()),
			// A per-article rule is not a membership.
			rules: [rule({ id: "rule-article", model: "per-article", scopeType: "content", scopeKey: "posts/a" })],
			config: gbp,
			stripeConfigured: true,
		});
		expect(preview.canStart).toBe(false);
		expect(preview.blockers).toContain(NO_MEMBERSHIP_RULE);
	});

	it("cannot start when the file's currency is not the site's", () => {
		const preview = buildImportPreview({
			job: jobFor(fixtureFile()),
			rules: [rule({ id: "rule-site" })],
			config: { currency: "usd", stripeSecretKey: "sk_test_123" },
			stripeConfigured: true,
		});
		expect(preview.canStart).toBe(false);
		expect(preview.blockers[0]).toMatch(/The file is in GBP but this site charges in USD/);
	});

	it("cannot start adoptions without Stripe, and warns when the file names no currency", () => {
		const preview = buildImportPreview({
			job: jobFor(fixtureFile((raw) => (raw.source.currency = null))),
			rules: [rule({ id: "rule-site" })],
			config: gbp,
			stripeConfigured: false,
		});
		expect(preview.canStart).toBe(false);
		expect(preview.blockers[0]).toMatch(/Stripe is not set up/);
		expect(preview.warnings[0]).toMatch(/does not say which currency/);
	});

	it("warns about restrictions no membership rule appears to cover", () => {
		const job = jobFor(fixtureFile());
		const collectionOnly = uncoveredRestrictions(job.restrictions, [
			rule({ id: "rule-videos", scopeType: "collection", scopeKey: "videos" }),
		]);
		// videos is covered; the page, the post and the category are not.
		expect(collectionOnly.join(" ")).not.toMatch(/post types/);
		expect(collectionOnly.join(" ")).toMatch(/page "members-guide"/);
		expect(collectionOnly.join(" ")).toMatch(/post "monthly-notes"/);
		expect(collectionOnly.join(" ")).toMatch(/category "members-only"/);

		const nothing = uncoveredRestrictions(job.restrictions, []);
		expect(nothing[0]).toMatch(/post types .*: videos/);

		// A site membership covers everything.
		expect(uncoveredRestrictions(job.restrictions, [rule({ id: "rule-site" })])).toEqual([]);
	});
});

describe("reading the mapping", () => {
	const rules = [rule({ id: "rule-site" }), rule({ id: "rule-videos", scopeType: "collection", scopeKey: "videos" })];
	const levels = [{ levelId: 1 }, { levelId: 2 }];

	it("maps several levels to one rule, or leaves a level out", () => {
		expect(readMapping({ levels, rules, values: { level_1: "rule-site", level_2: "rule-site" } })).toEqual({
			ok: true,
			mapping: { "1": "rule-site", "2": "rule-site" },
		});
		expect(
			readMapping({ levels, rules, values: { level_1: "rule-videos", level_2: DO_NOT_IMPORT, other: "x" } }),
		).toEqual({ ok: true, mapping: { "1": "rule-videos", "2": DO_NOT_IMPORT } });
	});

	it("refuses a missing choice, an unknown rule, or nothing to import", () => {
		expect(readMapping({ levels, rules, values: { level_1: "rule-site" } })).toEqual({
			ok: false,
			error: MAPPING_INCOMPLETE,
		});
		expect(readMapping({ levels, rules, values: { level_1: "rule-gone", level_2: "rule-site" } }).ok).toBe(false);
		expect(readMapping({ levels, rules, values: { level_1: "", level_2: "rule-site" } }).ok).toBe(false);
		expect(
			readMapping({ levels, rules, values: { level_1: DO_NOT_IMPORT, level_2: DO_NOT_IMPORT } }).ok,
		).toBe(false);
	});
});
