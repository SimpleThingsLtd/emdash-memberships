import { describe, expect, it } from "vitest";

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
});
