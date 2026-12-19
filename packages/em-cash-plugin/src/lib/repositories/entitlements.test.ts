import { describe, expect, it } from "vitest";

import { createTestRepositories } from "../test-utils.js";
import type { EntitlementRecord } from "../types.js";

const SUBJECT = "stripe:cus_reader";
const NOW = "2026-11-10T12:00:00.000Z";

function purchase(overrides: Partial<Omit<EntitlementRecord, "id">>): Omit<EntitlementRecord, "id"> {
	return {
		subjectType: "user",
		subjectId: SUBJECT,
		contentId: "posts/one-off",
		ruleScopeType: "content",
		ruleScopeKey: "posts/one-off",
		ruleModel: "per-article",
		accessType: "single",
		source: "stripe",
		status: "active",
		amountUsd: 1,
		paymentRef: "stripe:pi_default",
		createdAt: "2026-01-01T00:00:00.000Z",
		expiresAt: null,
		...overrides,
	};
}

/** One old entitlement, then 150 newer purchases by the same reader. */
async function seedBehindNewerPurchases(old: Partial<Omit<EntitlementRecord, "id">>) {
	const repositories = createTestRepositories();
	await repositories.entitlements.create(purchase({ ...old, createdAt: "2025-01-01T00:00:00.000Z" }));
	for (let index = 0; index < 150; index += 1) {
		await repositories.entitlements.create(
			purchase({
				contentId: `posts/later-${index}`,
				ruleScopeKey: `posts/later-${index}`,
				paymentRef: `stripe:pi_later_${index}`,
				createdAt: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
			}),
		);
	}
	return repositories;
}

describe("entitlement lookups", () => {
	it("finds a membership that sits behind more than 100 newer purchases", async () => {
		const repositories = await seedBehindNewerPurchases({
			contentId: "*",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			ruleModel: "subscription",
			accessType: "subscription",
			paymentRef: "stripe_sub:sub_old",
			expiresAt: "2026-12-01T00:00:00.000Z",
		});

		const match = await repositories.entitlements.findActiveWildcard({
			subjectIds: [SUBJECT],
			nowIso: NOW,
			contentId: "videos/members-only",
			collection: "videos",
		});

		expect(match?.paymentRef).toBe("stripe_sub:sub_old");
	});

	it("finds a single purchase that sits behind more than 100 newer purchases", async () => {
		const repositories = await seedBehindNewerPurchases({
			contentId: "posts/first-purchase",
			ruleScopeKey: "posts/first-purchase",
			paymentRef: "stripe:pi_first",
		});

		const match = await repositories.entitlements.findActiveForContent(
			[SUBJECT],
			"posts/first-purchase",
			NOW,
		);

		expect(match?.paymentRef).toBe("stripe:pi_first");
	});

	it("does not return another subject's entitlement", async () => {
		const repositories = await seedBehindNewerPurchases({
			contentId: "posts/first-purchase",
			ruleScopeKey: "posts/first-purchase",
			paymentRef: "stripe:pi_first",
		});

		expect(
			await repositories.entitlements.findActiveForContent(
				["stripe:cus_someone_else"],
				"posts/first-purchase",
				NOW,
			),
		).toBeNull();
	});
});
