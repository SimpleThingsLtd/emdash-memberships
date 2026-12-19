import { describe, expect, it } from "vitest";

import type { BlockResponse, ReaderRecord, SubscriptionRecord } from "../types.js";
import { articleAcquisition, firstPaidSources, membershipPopulation, summarizeMemberships, withArticleAcquisition, withMembershipTiles } from "./memberships-summary.js";

let nextId = 0;

function membership(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
	nextId += 1;
	return {
		id: `sub_${nextId}`,
		stripeCustomerId: "cus_123",
		email: "reader@example.com",
		ruleId: "rule-membership",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 9,
		status: "active",
		currentPeriodEnd: "2026-12-10T00:00:00.000Z",
		paidThrough: "2026-12-10T00:00:00.000Z",
		cancelAtPeriodEnd: false,
		endedAt: null,
		createdAt: "2026-11-10T00:00:00.000Z",
		updatedAt: "2026-11-10T00:00:00.000Z",
		...overrides,
	};
}

describe("summarizeMemberships", () => {
	it("counts live members and spreads yearly prices over twelve months", () => {
		const summary = summarizeMemberships([
			membership(),
			membership({ interval: "year", priceUsd: 120 }),
			membership({ status: "past_due" }),
			membership({ status: "trialing" }),
			membership({ cancelAtPeriodEnd: true }),
			membership({ status: "canceled" }),
			membership({ status: "unpaid" }),
		]);

		expect(summary).toEqual({
			activeMembers: 5,
			trialing: 1,
			pastDue: 1,
			cancelling: 1,
			// 9 + 10 + 9 (past due) + 9 (cancelling). The trial pays nothing yet.
			mrrUsd: 37,
			arrUsd: 444,
		});
	});

	it("reports zeros for a site with no memberships", () => {
		expect(summarizeMemberships([])).toEqual({
			activeMembers: 0,
			trialing: 0,
			pastDue: 0,
			cancelling: 0,
			mrrUsd: 0, arrUsd: 0,
		});
	});

	it("annualises a yearly price without monthly rounding", () => {
		const summary = summarizeMemberships([membership({ interval: "year", priceUsd: 100 })]);
		expect(summary.mrrUsd).toBe(8.33);
		expect(summary.arrUsd).toBe(100);
	});
});

it("keeps an adopted owner's prepaid term through cancellation or pause, with no recurring revenue", () => {
	const now = new Date("2026-12-01T10:00:00.000Z"), end = now.toISOString();
	const before = new Date(+now - 1);
	const terms = [
		membership({ email: "cancelled@example.org", importSource: "restrict-content-pro", status: "canceled", paidThrough: end }),
		membership({ email: "prepaid@example.org", importSource: "restrict-content-pro", status: "canceled", paidThrough: null, importPaidThrough: end }),
		membership({ email: "paused@example.org", importSource: "restrict-content-pro", status: "paused", billingPaused: true, paidThrough: null, importPaidThrough: end }),
	];
	expect(membershipPopulation([], terms, [], before)).toMatchObject({ paidAccessAccounts: 3, formerPaidAccounts: 0 });
	expect(membershipPopulation([], terms, [], now)).toMatchObject({ paidAccessAccounts: 0, formerPaidAccounts: 3 });
	expect(summarizeMemberships(terms)).toMatchObject({ activeMembers: 0, cancelling: 0, mrrUsd: 0 });
});

describe("withMembershipTiles", () => {
	const dashboard: BlockResponse = {
		blocks: [{ type: "header", text: "Business" }, { type: "divider" }],
	};

	const now = new Date("2026-12-01T10:00:00Z");
	const tiles = (rows: SubscriptionRecord[], currency = "usd") => withMembershipTiles(dashboard,
		membershipPopulation([], rows, [], now), summarizeMemberships(rows, currency), currency);

	it("shows zero population and growth on a new site", () => {
		const response = tiles([]);
		expect(response.blocks).toContainEqual(expect.objectContaining({ type: "stats",
			items: expect.arrayContaining([{ label: "Member accounts", value: 0 }, { label: "Paying owners", value: 0 }]) }));
		expect(response.blocks).toContainEqual(expect.objectContaining({ type: "chart", block_id: "membership-daily-joins" }));
	});

	it("puts the tiles straight under the heading", () => {
		const response = tiles([membership()]);

		expect(response.blocks[0]).toEqual(dashboard.blocks[0]);
		expect(response.blocks.at(-1)).toEqual(dashboard.blocks[1]);
		expect(JSON.stringify(response.blocks)).toContain("Monthly recurring revenue");
		expect(JSON.stringify(response.blocks)).toContain("$9.00");
	});

	it("shows monthly recurring revenue in the site currency", () => {
		const response = tiles(
			[membership({ priceUsd: 25, currency: "gbp" })],
			"gbp",
		);

		expect(JSON.stringify(response.blocks)).toContain(
			'{"label":"Monthly recurring revenue","value":"£25.00"}',
		);
	});
});


it("counts one first paid subscription per mailbox and keeps historical sources unknown", () => {
	const result = firstPaidSources([
		membership({ firstPaidAt: "2026-11-17", checkoutOrigin: "posts/winner" }),
		membership({ firstPaidAt: "2026-11-20", checkoutOrigin: "posts/second" }),
		membership({ email: "old@example.invalid" }),
		membership({ email: "old@example.invalid", firstPaidAt: "2026-11-21", checkoutOrigin: "posts/upgrade" }),
		membership({ email: "adopted@example.invalid", importSource: "restrict-content-pro", createdAt: "2026-11-19" }),
		membership({ email: "adopted@example.invalid", firstPaidAt: "2026-11-22", checkoutOrigin: "posts/returning" }),
		membership({ email: "trial@example.invalid", firstPaidAt: null, checkoutOrigin: "posts/trial" }),
	], "2026-11-01");
	expect(result).toEqual([["posts/winner", 1], [null, 1]]);
});

it("reports confirmed free and first paid signups by entry, including free-only and historical readers", () => {
	const reader = (id: string, createdAt: string, freeSignupOrigin?: string): ReaderRecord => ({
		id, email: "private@example.invalid", wallets: [], stripeCustomerId: null,
		grantsCount: 0, totalSpentUsd: 0, createdAt, updatedAt: createdAt, freeSignupOrigin,
	});
	const readers = [
		reader("free:one", "2026-11-12", "posts/first"), reader("free:two", "2026-11-16", "posts/free-only"),
		reader("free:legacy", "2026-11-08"), reader("stripe:existing", "2026-11-14"),
		reader("free:before", "2026-10-31", "posts/first"),
	];
	const subscriptions = [membership({ firstPaidAt: "2026-11-20", checkoutOrigin: "posts/first" })];
	const counts = articleAcquisition(readers, subscriptions, "2026-11-01");
	expect(Object.fromEntries(counts)).toEqual({
		"posts/first": { free: 1, paid: 1 }, "posts/free-only": { free: 1, paid: 0 },
		Unattributed: { free: 1, paid: 0 },
	});
	const selected = withArticleAcquisition({ blocks: [{ type: "header", text: "Business" }] },
		readers, subscriptions, "2026-11-01", "posts/other");
	expect(JSON.stringify(selected)).toContain('{"article":"posts/other","free":0,"paid":0}');
	expect(JSON.stringify(selected)).not.toContain("private@example.invalid");
});
