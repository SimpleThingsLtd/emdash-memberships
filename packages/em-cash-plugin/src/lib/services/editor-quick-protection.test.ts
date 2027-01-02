import { quickExpectations } from "../quick-expectations.js";
import { describe, expect, it } from "vitest";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { RuleRecord } from "../types.js";
import { applyQuickProtection, quickProtectionState } from "./editor-quick-protection.js";

const config = createTestConfig();
const now = "2026-11-20T00:00:00.000Z";
const contentId = "posts/demo-post";

function plan(id: string): RuleRecord {
	return {
		id, scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 5,
		previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
		createdAt: now, updatedAt: now,
	};
}

describe("applyQuickProtection", () => {
	it("overrides an inherited plan and still detects a concurrent direct change", async () => {
		const repositories = createTestRepositories();
		const sibling = { ...plan("original"), scopeType: "content" as const, scopeKey: "posts/original", requiredPlanId: "paid", lockedView: { kind: "teaser" as const, blocks: 2 } };
		await repositories.rules.create(sibling);
		const expected = quickExpectations(quickProtectionState(null, sibling, contentId));
		await applyQuickProtection(repositories, contentId, { access: "free", ...expected }, config, now);
		expect(await repositories.rules.findByScope("content", contentId)).toMatchObject({ free: true });
		expect(await repositories.rules.get(sibling.id)).toMatchObject({ requiredPlanId: "paid" });
		await expect(applyQuickProtection(repositories, contentId, { access: "signed_in", ...expected }, config, now)).rejects.toMatchObject({ code: "PROTECTION_CHANGED" });
	});

	it("creates a free override, a signed-in requirement, or a plan rule from nothing", async () => {
		const repositories = createTestRepositories();
		await applyQuickProtection(repositories, contentId, { access: "free" }, config, now);
		let saved = await repositories.rules.findByScope("content", contentId);
		expect(saved).toMatchObject({ free: true });
		expect(saved?.requirement).toBeUndefined();

		await applyQuickProtection(repositories, contentId, { access: "signed_in", expectedAccess: "free" }, config, now);
		saved = await repositories.rules.findByScope("content", contentId);
		expect(saved).toMatchObject({ model: "reader-access", requirement: { kind: "signed_in" } });
		expect(saved?.free).toBeUndefined();

		const theplan = await repositories.rules.create(plan("plan-1"));
		await applyQuickProtection(repositories, contentId, { access: "plan", planId: theplan.id, expectedAccess: "signed_in" }, config, now);
		saved = await repositories.rules.findByScope("content", contentId);
		expect(saved).toMatchObject({ requiredPlanId: theplan.id });
		expect(saved?.requirement).toBeUndefined();
		expect(saved?.free).toBeUndefined();
	});

	it("clears the entry's own rule on \"none\"", async () => {
		const repositories = createTestRepositories();
		await applyQuickProtection(repositories, contentId, { access: "free" }, config, now);
		await applyQuickProtection(repositories, contentId, { access: "none", expectedAccess: "free" }, config, now);
		expect(await repositories.rules.findByScope("content", contentId)).toBeNull();
	});

	it("\"none\" on an entry with no rule is a no-op, not an error", async () => {
		const repositories = createTestRepositories();
		await expect(applyQuickProtection(repositories, contentId, { access: "none" }, config, now)).resolves.toBeUndefined();
	});

	it("sets and clears a teaser length in paragraphs, clamped to the existing maximum", async () => {
		const repositories = createTestRepositories();
		await applyQuickProtection(repositories, contentId, { access: "signed_in", previewBlocks: 3 }, config, now);
		expect(await repositories.rules.findByScope("content", contentId)).toMatchObject({ lockedView: { kind: "teaser", blocks: 3 } });

		await applyQuickProtection(repositories, contentId, { access: "signed_in", previewBlocks: 999, expectedAccess: "signed_in", expectedPreviewBlocks: 3 }, config, now);
		expect(await repositories.rules.findByScope("content", contentId)).toMatchObject({ lockedView: { kind: "teaser", blocks: 50 } });

		await applyQuickProtection(repositories, contentId, { access: "signed_in", previewBlocks: null, expectedPreviewBlocks: 50 }, config, now);
		expect((await repositories.rules.findByScope("content", contentId))?.lockedView).toBeUndefined();
	});

	it("leaves an unrelated field (the preview length) alone when only the access choice changes", async () => {
		const repositories = createTestRepositories();
		await applyQuickProtection(repositories, contentId, { access: "signed_in", previewBlocks: 4 }, config, now);
		await applyQuickProtection(repositories, contentId, { access: "free" }, config, now);
		expect(await repositories.rules.findByScope("content", contentId)).toMatchObject({ lockedView: { kind: "teaser", blocks: 4 } });
	});

	it("rejects a plan choice with no plan ID, and an unknown or non-membership plan ID", async () => {
		const repositories = createTestRepositories();
		await expect(applyQuickProtection(repositories, contentId, { access: "plan" }, config, now))
			.rejects.toMatchObject({ code: "INVALID_PLAN" });
		await expect(applyQuickProtection(repositories, contentId, { access: "plan", planId: "missing" }, config, now))
			.rejects.toMatchObject({ code: "INVALID_PLAN" });
		await repositories.rules.create({
			id: "not-a-plan", scopeType: "content", scopeKey: "posts/other", model: "per-article", priceUsd: 0.05,
			previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: now, updatedAt: now,
		});
		await expect(applyQuickProtection(repositories, contentId, { access: "plan", planId: "not-a-plan" }, config, now))
			.rejects.toMatchObject({ code: "INVALID_PLAN" });
	});

	it("rejects a stale save (optimistic concurrency), and a reload clears the conflict", async () => {
		const repositories = createTestRepositories();
		await applyQuickProtection(repositories, contentId, { access: "free" }, config, now);

		await expect(
			applyQuickProtection(repositories, contentId, { access: "signed_in", expectedAccess: "none" }, config, now),
		).rejects.toMatchObject({ code: "PROTECTION_CHANGED" });
		await expect(
			applyQuickProtection(repositories, contentId, { access: "plan", planId: "x", expectedPlanId: "something-else" }, config, now),
		).rejects.toMatchObject({ code: "PROTECTION_CHANGED" });
		await expect(
			applyQuickProtection(repositories, contentId, { access: "free", previewBlocks: 2, expectedPreviewBlocks: 9 }, config, now),
		).rejects.toMatchObject({ code: "PROTECTION_CHANGED" });

		await expect(
			applyQuickProtection(repositories, contentId, { access: "signed_in", expectedAccess: "free" }, config, now),
		).resolves.toBeUndefined();
	});

	it("a repeated identical save changes nothing and does not throw", async () => {
		const repositories = createTestRepositories();
		const theplan = await repositories.rules.create(plan("plan-1"));
		await applyQuickProtection(repositories, contentId, { access: "plan", planId: theplan.id }, config, now);
		const first = await repositories.rules.findByScope("content", contentId);
		await applyQuickProtection(repositories, contentId, { access: "plan", planId: theplan.id }, config, now);
		expect(await repositories.rules.findByScope("content", contentId)).toEqual(first);
	});
});

describe("quickProtectionState", () => {
	it("reports \"none\" when there is no rule at all", () => {
		expect(quickProtectionState(null, null, contentId)).toEqual({
			access: "none", planId: null, previewBlocks: null, maxPreviewBlocks: 50, inheritedFromContentId: null,
		});
	});

	it("reports the entry's own direct rule, never as inherited", () => {
		const own: RuleRecord = {
			id: "r", scopeType: "content", scopeKey: contentId, model: "per-article", priceUsd: 0.05,
			previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
			free: true, createdAt: now, updatedAt: now,
		};
		expect(quickProtectionState(own, own, contentId)).toMatchObject({ access: "free", inheritedFromContentId: null });
	});

	it("reports a sibling translation's rule as inherited when this entry has none of its own", () => {
		const sibling: RuleRecord = {
			id: "r", scopeType: "content", scopeKey: "posts/hello-world", model: "per-article", priceUsd: 0.05,
			previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
			requiredPlanId: "plan-1", createdAt: now, updatedAt: now,
		};
		expect(quickProtectionState(null, sibling, contentId)).toEqual({
			access: "plan", planId: "plan-1", previewBlocks: null, maxPreviewBlocks: 50,
			inheritedFromContentId: "posts/hello-world",
		});
	});

	it("never reports a broader (collection or site) effective rule as inherited from a translation", () => {
		const collectionRule: RuleRecord = {
			id: "r", scopeType: "collection", scopeKey: "posts", model: "per-article", priceUsd: 0.05,
			previewMode: "truncate", previewWords: 150, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: now, updatedAt: now,
		};
		expect(quickProtectionState(null, collectionRule, contentId)).toMatchObject({ access: "none", inheritedFromContentId: null });
	});
});
