import { describe, expect, it } from "vitest";

import { createTestRepositories } from "../test-utils.js";
import type { SubscriptionRecord } from "../types.js";

function subscription(overrides: Partial<SubscriptionRecord>): SubscriptionRecord {
	return {
		id: `sub_${Math.random().toString(36).slice(2)}`,
		stripeCustomerId: "cus_reader",
		email: "reader@example.com",
		ruleId: "rule-1",
		ruleScopeType: "site",
		ruleScopeKey: "default",
		interval: "month",
		priceUsd: 5,
		status: "active",
		currentPeriodEnd: "2026-12-01T00:00:00.000Z",
		paidThrough: "2026-12-01T00:00:00.000Z",
		cancelAtPeriodEnd: false,
		endedAt: null,
		createdAt: "2026-01-01T00:00:00.000Z",
		updatedAt: "2026-01-01T00:00:00.000Z",
		...overrides,
	};
}

describe("listEndingSoon", () => {
	it("pages records matching any of the given statuses, on the indexed status field", async () => {
		const repositories = createTestRepositories();
		const active = subscription({ id: "sub_active", status: "active" });
		const trialing = subscription({ id: "sub_trialing", status: "trialing" });
		const pastDue = subscription({ id: "sub_past_due", status: "past_due" });
		const canceled = subscription({ id: "sub_canceled", status: "canceled" });
		for (const record of [active, trialing, pastDue, canceled]) {
			await repositories.subscriptions.saveIfUnchanged(record, null);
		}

		const first = await repositories.subscriptions.listEndingSoon({
			statuses: ["active", "trialing"],
			limit: 1,
			cursor: null,
		});
		expect(first.records).toHaveLength(1);
		expect(first.cursor).not.toBeNull();
		const second = await repositories.subscriptions.listEndingSoon({
			statuses: ["active", "trialing"],
			limit: 1,
			cursor: first.cursor,
		});
		expect(second.records).toHaveLength(1);
		expect(second.cursor).toBeNull();
		expect(new Set([...first.records, ...second.records].map((r) => r.id))).toEqual(
			new Set(["sub_active", "sub_trialing"]),
		);

		const pastDuePage = await repositories.subscriptions.listEndingSoon({
			statuses: ["past_due"],
			limit: 10,
			cursor: null,
		});
		expect(pastDuePage.records.map((r) => r.id)).toEqual(["sub_past_due"]);
	});
});
