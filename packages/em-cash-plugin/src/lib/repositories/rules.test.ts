import { beforeEach, describe, expect, it, vi } from "vitest";

/** Translation-group fallback reads `ec_<collection>` directly; see content-translations.test.ts. */
const translationRows = vi.hoisted(() => ({ value: [] as Array<{ slug: string | null }> }));
// `translationSiblingContentIdsForSlugs` (the batched fallback `protectedContentIds`
// uses) issues up to two queries in one call; those tests queue one result
// per expected query here instead of reusing `translationRows.value`.
const queuedRows = vi.hoisted(() => ({
	queue: [] as Array<Array<{ id: string; slug: string | null; translation_group: string | null }>>,
}));
const i18n = vi.hoisted(() => ({ enabled: false }));
vi.mock("emdash", async (importOriginal) => ({
	...(await importOriginal<object>()),
	isI18nEnabled: () => i18n.enabled,
}));
vi.mock("emdash/runtime", () => ({
	getDb: async () => ({
		withTables: () => ({
			dynamic: { table: (name: string) => ({ as: () => ({ __table: name }) }) },
			selectFrom: () => {
				const builder = {
					select: () => builder,
					where: () => builder,
					limit: () => builder,
					execute: async () => (queuedRows.queue.length ? queuedRows.queue.shift()! : translationRows.value),
				};
				return builder;
			},
		}),
	}),
}));

import type { RuleRecord } from "../types.js";
import { InMemoryKv, InMemoryStorageCollection } from "../test-utils.js";
import { createRulesRepository } from "./rules.js";

function rule(overrides: Partial<RuleRecord>): RuleRecord {
	return {
		id: overrides.id ?? crypto.randomUUID(),
		scopeType: overrides.scopeType ?? "content",
		scopeKey: overrides.scopeKey ?? "posts/demo-post",
		model: overrides.model ?? "per-article",
		priceUsd: overrides.priceUsd ?? 0.01,
		previewMode: overrides.previewMode ?? "truncate",
		previewWords: overrides.previewWords ?? 150,
		ttlHours: overrides.ttlHours ?? null,
		freeCount: overrides.freeCount ?? null,
		windowDays: overrides.windowDays ?? null,
		createdAt: overrides.createdAt ?? "2026-04-06T00:00:00.000Z",
		updatedAt: overrides.updatedAt ?? "2026-04-06T00:00:00.000Z",
	};
}

describe("rules repository", () => {
	it("refuses a second admin writer while a rule change is in progress", async () => {
		const repository = createRulesRepository(new InMemoryStorageCollection<RuleRecord>(), new InMemoryKv());
		const started = Promise.withResolvers<void>();
		const finish = Promise.withResolvers<void>();
		const first = repository.withMutation(() => {
			started.resolve();
			return finish.promise;
		});
		await started.promise;
		try {
			await expect(repository.withMutation(async () => "second")).rejects.toMatchObject({ code: "RULES_BUSY" });
		} finally {
			finish.resolve();
			await first;
		}
		await expect(repository.withMutation(async () => "retried")).resolves.toBe("retried");
	});

	it("resolves content rules before collection and site fallbacks", async () => {
		const storage = new InMemoryStorageCollection<RuleRecord>();
		const repository = createRulesRepository(storage, new InMemoryKv());

		await storage.put(
			"site",
			rule({
				id: "site",
				scopeType: "site",
				scopeKey: "default",
				model: "metered-free",
			}),
		);
		await storage.put(
			"collection",
			rule({
				id: "collection",
				scopeType: "collection",
				scopeKey: "posts",
				model: "day-pass",
			}),
		);
		await storage.put(
			"content",
			rule({
				id: "content",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article-expiring",
			}),
		);

		await expect(
			repository.resolveForContent("posts", "posts/demo-post"),
		).resolves.toMatchObject({
			id: "content",
			model: "per-article-expiring",
		});

		await expect(
			repository.resolveForContent("posts", "posts/other-post"),
		).resolves.toMatchObject({
			id: "collection",
			model: "day-pass",
		});

		await expect(
			repository.resolveForContent("pages", "pages/about"),
		).resolves.toMatchObject({
			id: "site",
			model: "metered-free",
		});
	});

	it("updates and deletes saved rules", async () => {
		const storage = new InMemoryStorageCollection<RuleRecord>();
		const repository = createRulesRepository(storage, new InMemoryKv());

		const created = await repository.create(
			rule({
				id: "rule-1",
				scopeKey: "posts/building-for-the-long-term",
				model: "per-article",
			}),
		);

		await expect(
			repository.update(created.id, {
				model: "day-pass",
				ttlHours: null,
				updatedAt: "2026-04-06T12:00:00.000Z",
			}),
		).resolves.toMatchObject({
			id: created.id,
			model: "day-pass",
			updatedAt: "2026-04-06T12:00:00.000Z",
		});

		await expect(repository.delete(created.id)).resolves.toBe(true);
		await expect(repository.get(created.id)).resolves.toBeNull();
	});

	describe("direct protection follows a translation group", () => {
		it("still wins outright with an explicit rule on the exact content ID (no translation lookup)", async () => {
			translationRows.value = [{ slug: "should-not-be-read" }];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("en", rule({ id: "en", scopeKey: "posts/hello-world" }));

			await expect(
				repository.resolveForContent("posts", "posts/hello-world", [], undefined, {
					entryId: "entry-en", translationGroup: "group-1",
				}),
			).resolves.toMatchObject({ id: "en" });
		});

		it("falls back to a sibling translation's direct rule when this entry has none of its own", async () => {
			translationRows.value = [{ slug: "bonjour" }];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("fr", rule({ id: "fr", scopeKey: "posts/bonjour", model: "metered-free" }));

			await expect(
				repository.resolveForContent("posts", "posts/hello-world", [], undefined, {
					entryId: "entry-en", translationGroup: "group-1",
				}),
			).resolves.toMatchObject({ id: "fr", model: "metered-free" });
		});

		it("does not fall back without a translation context", async () => {
			translationRows.value = [{ slug: "bonjour" }];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("fr", rule({ id: "fr", scopeKey: "posts/bonjour" }));
			await storage.put("site", rule({ id: "site", scopeType: "site", scopeKey: "default", model: "day-pass" }));

			await expect(
				repository.resolveForContent("posts", "posts/hello-world"),
			).resolves.toMatchObject({ id: "site" });
		});

		it("does not fall back on a site with no translations (translationGroup equals the entry's own id)", async () => {
			translationRows.value = [{ slug: "bonjour" }];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("fr", rule({ id: "fr", scopeKey: "posts/bonjour" }));
			await storage.put("site", rule({ id: "site", scopeType: "site", scopeKey: "default", model: "day-pass" }));

			await expect(
				repository.resolveForContent("posts", "posts/hello-world", [], undefined, {
					entryId: "entry-en", translationGroup: "entry-en",
				}),
			).resolves.toMatchObject({ id: "site" });
		});

		it("falls through to path, term, collection and site rules when no sibling has a direct rule either", async () => {
			translationRows.value = [];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("collection", rule({ id: "collection", scopeType: "collection", scopeKey: "posts", model: "day-pass" }));

			await expect(
				repository.resolveForContent("posts", "posts/hello-world", [], undefined, {
					entryId: "entry-en", translationGroup: "group-1",
				}),
			).resolves.toMatchObject({ id: "collection" });
		});

		it("picks the oldest rule when more than one sibling translation has its own direct rule", async () => {
			translationRows.value = [{ slug: "bonjour" }, { slug: "hallo" }];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("de", rule({ id: "de", scopeKey: "posts/hallo", createdAt: "2026-05-01T00:00:00.000Z", updatedAt: "2026-05-01T00:00:00.000Z" }));
			await storage.put("fr", rule({ id: "fr", scopeKey: "posts/bonjour", createdAt: "2026-04-01T00:00:00.000Z", updatedAt: "2026-04-01T00:00:00.000Z" }));

			await expect(
				repository.resolveForContent("posts", "posts/hello-world", [], undefined, {
					entryId: "entry-en", translationGroup: "group-1",
				}),
			).resolves.toMatchObject({ id: "fr" });
		});
	});

	// `protectedContentIds` is the batched (no-entry-loaded) exact-scopeKey
	// lookup `distributionRouteHandler` uses when a site has no path rules —
	// the common case. Unlike `resolveForContent` above, it previously had no
	// translation-group fallback at all, so a translation protected only
	// through a sibling's direct rule was reported as unprotected.
	describe("protectedContentIds follows a translation group", () => {
		beforeEach(() => {
			i18n.enabled = false;
			queuedRows.queue = [];
		});

		it("reports a translation with no rule of its own as protected through its sibling's direct rule", async () => {
			i18n.enabled = true;
			queuedRows.queue = [
				[{ id: "entry-fr", slug: "bonjour", translation_group: "group-1" }],
				[
					{ id: "entry-en", slug: "hello-world", translation_group: "group-1" },
					{ id: "entry-fr", slug: "bonjour", translation_group: "group-1" },
				],
			];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("en", rule({ id: "en", scopeKey: "posts/hello-world" }));

			await expect(
				repository.protectedContentIds("posts", ["posts/bonjour", "posts/hello-world"]),
			).resolves.toEqual(expect.arrayContaining(["posts/bonjour", "posts/hello-world"]));
		});

		it("does not report a translation as protected when no sibling has a direct rule either", async () => {
			i18n.enabled = true;
			queuedRows.queue = [
				[{ id: "entry-fr", slug: "bonjour", translation_group: "group-1" }],
				[
					{ id: "entry-en", slug: "hello-world", translation_group: "group-1" },
					{ id: "entry-fr", slug: "bonjour", translation_group: "group-1" },
				],
			];
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());

			await expect(
				repository.protectedContentIds("posts", ["posts/bonjour", "posts/hello-world"]),
			).resolves.toEqual([]);
		});

		it("runs no extra query, and returns exactly the exact-match result, on a site with no i18n", async () => {
			i18n.enabled = false;
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("en", rule({ id: "en", scopeKey: "posts/hello-world" }));

			await expect(
				repository.protectedContentIds("posts", ["posts/bonjour", "posts/hello-world"]),
			).resolves.toEqual(["posts/hello-world"]);
			expect(queuedRows.queue).toEqual([]);
		});

		it("does not ask about a content ID that already has its own direct rule", async () => {
			i18n.enabled = true;
			const storage = new InMemoryStorageCollection<RuleRecord>();
			const repository = createRulesRepository(storage, new InMemoryKv());
			await storage.put("en", rule({ id: "en", scopeKey: "posts/hello-world" }));

			// Only "hello-world" is asked for, and it already has its own rule,
			// so the translation lookup is never reached (queue stays full).
			queuedRows.queue = [[{ id: "entry-en", slug: "hello-world", translation_group: "group-1" }]];
			await expect(
				repository.protectedContentIds("posts", ["posts/hello-world"]),
			).resolves.toEqual(["posts/hello-world"]);
			expect(queuedRows.queue).toHaveLength(1);
		});
	});
});
