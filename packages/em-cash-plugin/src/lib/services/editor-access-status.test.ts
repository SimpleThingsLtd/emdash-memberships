import { describe, expect, it, vi } from "vitest";

/** Translation-group fallback reads `ec_<collection>` directly; see content-translations.test.ts. */
const translationRows = vi.hoisted(() => ({ value: [] as Array<{ slug: string | null }> }));
vi.mock("emdash/runtime", () => ({
	getDb: async () => ({
		withTables: () => ({
			dynamic: { table: (name: string) => ({ as: () => ({ __table: name }) }) },
			selectFrom: () => {
				const builder = {
					select: () => builder,
					where: () => builder,
					limit: () => builder,
					execute: async () => translationRows.value,
				};
				return builder;
			},
		}),
	}),
}));

import { createTestConfig, createTestRepositories } from "../test-utils.js";
import { resolveEditorAccessStatus } from "./editor-access-status.js";

function createRule(overrides: {
	scopeType: "site" | "collection" | "content";
	scopeKey: string;
	model?: "per-article" | "per-article-expiring" | "day-pass" | "metered-free";
	priceUsd?: number;
	ttlHours?: number | null;
	freeCount?: number | null;
	windowDays?: number | null;
}) {
	return {
		id: crypto.randomUUID(),
		scopeType: overrides.scopeType,
		scopeKey: overrides.scopeKey,
		model: overrides.model ?? "per-article",
		priceUsd: overrides.priceUsd ?? 0.05,
		previewMode: "truncate" as const,
		previewWords: 120,
		ttlHours: overrides.ttlHours ?? null,
		freeCount: overrides.freeCount ?? null,
		windowDays: overrides.windowDays ?? null,
		createdAt: "2026-04-09T00:00:00.000Z",
		updatedAt: "2026-04-09T00:00:00.000Z",
	};
}

describe("resolveEditorAccessStatus", () => {
	it("reports a free post when no rule applies", async () => {
		const repositories = createTestRepositories();

		const status = await resolveEditorAccessStatus({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			collection: "posts",
			slug: "free-post",
			title: "Free Post",
		});

		expect(status.state).toBe("free");
		expect(status.statusLabel).toBe("Free to read");
		expect(status.summary).toContain("without paying");
		expect(status.actions).toEqual([
			expect.objectContaining({
				label: "Charge for this post",
				tone: "primary",
				rulesHref: expect.stringContaining("draft_scopeKey=posts%2Ffree-post"),
			}),
			expect.objectContaining({
				label: "Open all EmDash Memberships rules",
				tone: "secondary",
				rulesHref: "/_emdash/admin/plugins/em-cash/status",
			}),
		]);
	});

	it("prefers a direct article rule over broader rules", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(createRule({ scopeType: "site", scopeKey: "default", priceUsd: 0.1 }));
		await repositories.rules.create(createRule({ scopeType: "collection", scopeKey: "posts", priceUsd: 0.08 }));
		await repositories.rules.create(
			createRule({ scopeType: "content", scopeKey: "posts/demo-post", priceUsd: 0.02 }),
		);

		const status = await resolveEditorAccessStatus({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			collection: "posts",
			slug: "demo-post",
			title: "Demo Post",
		});

		expect(status.state).toBe("direct");
		expect(status.sourceLabel).toBe("Direct article rule");
		expect(status.priceLabel).toBe("$0.02");
		expect(status.summary).toContain("Readers pay");
		expect(status.detail).toContain("set on this post only");
		expect(status.actions).toEqual([
			expect.objectContaining({
				label: "Edit this post price",
				rulesHref: expect.stringContaining(`edit_rule=${encodeURIComponent(status.directRule!.id)}`),
			}),
			expect.objectContaining({
				label: "Use the inherited price again",
				rulesHref: expect.stringContaining(`edit_rule=${encodeURIComponent(status.directRule!.id)}`),
			}),
		]);
	});

	it("reports collection inheritance when no direct rule exists", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(createRule({ scopeType: "site", scopeKey: "default", priceUsd: 0.1 }));
		await repositories.rules.create(createRule({ scopeType: "collection", scopeKey: "posts", priceUsd: 0.04 }));

		const status = await resolveEditorAccessStatus({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			collection: "posts",
			slug: "launch-notes",
			title: "Launch Notes",
		});

		expect(status.state).toBe("inherited_collection");
		expect(status.sourceLabel).toBe("posts collection rule");
		expect(status.statusLabel).toBe("Inherited from collection");
		expect(status.summary).toContain("inherits the posts collection rule");
		expect(status.actions).toEqual([
			expect.objectContaining({
				label: "Set a different price for this post",
				rulesHref: expect.stringContaining("draft_scopeKey=posts%2Flaunch-notes"),
			}),
			expect.objectContaining({
				label: "Edit the collection price",
				rulesHref: expect.stringContaining(`edit_rule=${encodeURIComponent(status.collectionRule!.id)}`),
			}),
		]);
	});

	it("falls back to the site default when that is the only rule", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(
			createRule({
				scopeType: "site",
				scopeKey: "default",
				model: "per-article-expiring",
				priceUsd: 0.06,
				ttlHours: 48,
			}),
		);

		const status = await resolveEditorAccessStatus({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			collection: "notes",
			slug: "machine-economy",
			title: "Machine Economy",
		});

		expect(status.state).toBe("inherited_site");
		expect(status.modelLabel).toBe("Expiring unlock (48h)");
		expect(status.summary).toContain("site-wide default rule");
		expect(status.statusLabel).toBe("Inherited from site default");
		expect(status.actions).toEqual([
			expect.objectContaining({
				label: "Set a different price for this post",
				rulesHref: expect.stringContaining("draft_scopeKey=notes%2Fmachine-economy"),
			}),
			expect.objectContaining({
				label: "Edit the site default price",
				rulesHref: expect.stringContaining(`edit_rule=${encodeURIComponent(status.siteRule!.id)}`),
			}),
		]);
	});

	describe("direct protection following a translation group", () => {
		it("reports a translation's direct rule as inherited, not as this entry's own", async () => {
			const repositories = createTestRepositories();
			await repositories.rules.create(createRule({ scopeType: "content", scopeKey: "posts/hello-world", priceUsd: 0.05 }));
			translationRows.value = [{ slug: "hello-world" }];

			const status = await resolveEditorAccessStatus({
				repositories,
				config: createTestConfig({ demoProtectedContentIds: [] }),
				collection: "posts",
				slug: "bonjour",
				title: "Bonjour",
				entryId: "entry-fr",
				translationGroup: "group-1",
			});

			expect(status.state).toBe("inherited_translation");
			expect(status.priceLabel).toBe("$0.05");
			expect(status.sourceLabel).toContain("posts/hello-world");
			expect(status.summary).toContain("posts/hello-world");
			expect(status.actions.map((action) => action.label)).toEqual([
				"Set a different price for this post",
				"Edit the translation's price",
			]);
		});

		it("does not fall back without an entry ID (an older caller that sends only a slug)", async () => {
			const repositories = createTestRepositories();
			await repositories.rules.create(createRule({ scopeType: "content", scopeKey: "posts/hello-world", priceUsd: 0.05 }));
			translationRows.value = [{ slug: "hello-world" }];

			const status = await resolveEditorAccessStatus({
				repositories,
				config: createTestConfig({ demoProtectedContentIds: [] }),
				collection: "posts",
				slug: "bonjour",
				title: "Bonjour",
			});

			expect(status.state).toBe("free");
		});

		it("still prefers this entry's own direct rule over a translation's", async () => {
			const repositories = createTestRepositories();
			await repositories.rules.create(createRule({ scopeType: "content", scopeKey: "posts/hello-world", priceUsd: 0.05 }));
			await repositories.rules.create(createRule({ scopeType: "content", scopeKey: "posts/bonjour", priceUsd: 0.09 }));

			const status = await resolveEditorAccessStatus({
				repositories,
				config: createTestConfig({ demoProtectedContentIds: [] }),
				collection: "posts",
				slug: "bonjour",
				title: "Bonjour",
				entryId: "entry-fr",
				translationGroup: "group-1",
			});

			expect(status.state).toBe("direct");
			expect(status.priceLabel).toBe("$0.09");
		});
	});
});
