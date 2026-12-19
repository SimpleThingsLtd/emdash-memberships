import type { KVAccess, StorageCollection } from "emdash";
import { PluginRouteError, ulid } from "emdash";

import { matchesPathPattern, comparePathRules } from "../access-rules.js";
import { readerTermScope } from "../protection-terms.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashConfig, ProtectionTerm, RuleModel, RuleRecord, RuleScopeType } from "../types.js";

export const FREE_CAPABILITIES_KEY = "membership:free-capabilities";

export async function freeCapabilities(kv: KVAccess): Promise<string[]> {
	return (await kv.get<string[]>(FREE_CAPABILITIES_KEY)) ?? [];
}

export interface RulesRepository {
	freeCapabilities(): Promise<string[]>;
	list(limit?: number, models?: readonly RuleModel[]): Promise<RuleRecord[]>;
	get(id: string): Promise<RuleRecord | null>;
	/** Several rules by ID, in one query per 50 IDs. Missing IDs are left out. */
	getMany(ids: string[]): Promise<Map<string, RuleRecord>>;
	/** Every rule of one model, least recently updated first, across all pages of storage. */
	listByModel(model: RuleModel): Promise<RuleRecord[]>;
	create(input: Omit<RuleRecord, "id"> & { id?: string }): Promise<RuleRecord>;
	/**
	 * Creates the rule only if no rule has its ID, in one compare-and-set.
	 * False when one exists, so two requests seeding at once create it once.
	 */
	createIfAbsent(record: RuleRecord): Promise<boolean>;
	/**
	 * Merges `input` into the stored rule. A key set to undefined is removed,
	 * which is how an optional field such as a plan name is cleared.
	 */
	update(
		id: string,
		input: Partial<Omit<RuleRecord, "id" | "createdAt">> & { updatedAt: string },
	): Promise<RuleRecord | null>;
	delete(id: string): Promise<boolean>;
	findProtectionForPlan(planId: string): Promise<RuleRecord | null>;
	/** Serializes editor and pricing writes that change the relationship between rules. */
	withMutation<T>(write: () => Promise<T>): Promise<T>;
	/**
	 * Every rule on one scope in priority order. Equal priorities retain the
	 * editor-selected plan, creation time and ID tie breakers.
	 */
	listByScope(scopeType: RuleScopeType, scopeKey: string): Promise<RuleRecord[]>;
	/** All equally specific matches, in precedence order, for explaining conflicts. */
	matchingScopeRules(collection: string, contentId: string, terms?: readonly ProtectionTerm<string>[], url?: string): Promise<RuleRecord[]>;
	/** The rule that gates this scope. Editing prices does not change precedence. */
	findByScope(scopeType: RuleScopeType, scopeKey: string): Promise<RuleRecord | null>;
	/**
	 * The governing cohort at the most specific entry, path, term, collection or site scope.
	 */
	resolveScopeForContent(collection: string, contentId: string, terms?: readonly ProtectionTerm<string>[], url?: string): Promise<RuleRecord[]>;
	/** The rule that gates an entry: the first of `resolveScopeForContent`. */
	resolveForContent(collection: string, contentId: string, terms?: readonly ProtectionTerm<string>[], url?: string): Promise<RuleRecord | null>;
	listTermProtections(): Promise<RuleRecord[]>;
	listPathRules(): Promise<RuleRecord[]>;
	forTerms(terms: readonly ProtectionTerm<string>[]): Promise<RuleRecord[]>;
	protectedContentIds(collection: string, contentIds: string[]): Promise<string[]>;
	ensureDemoRules(config: EmCashConfig, nowIso: string): Promise<void>;
}

/**
 * Oldest first, by creation time and then ID. Editing a rule changes its
 * `updatedAt` and nothing here, so this order is stable across edits.
 */
export function compareRulesByAge(left: RuleRecord, right: RuleRecord): number {
	return (
		left.createdAt.localeCompare(right.createdAt) ||
		(left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
	);
}

function compareRulePriority(left: RuleRecord, right: RuleRecord): number {
	return (right.priority ?? 0) - (left.priority ?? 0) ||
		Number(Boolean(right.requiredPlanId)) - Number(Boolean(left.requiredPlanId)) ||
		compareRulesByAge(left, right);
}

/** Legacy plans at the same priority retain their shared offers and public exceptions. */
export function governingRules(sorted: RuleRecord[]): RuleRecord[] {
	const first = sorted[0];
	if (!first) return [];
	if (first.requirement || first.model === "reader-access") return [first];
	return sorted.filter(rule => (rule.priority ?? 0) === (first.priority ?? 0) && !rule.requirement && rule.model !== "reader-access");
}

/**
 * A copy without keys whose value is undefined. JSON storage drops them
 * anyway; doing it here keeps an unset field absent everywhere, including
 * in tests whose storage keeps them.
 */
function withoutUndefined(record: RuleRecord): RuleRecord {
	const copy = { ...record } as Record<string, unknown>;
	for (const key of Object.keys(copy)) {
		if (copy[key] === undefined) delete copy[key];
	}
	return copy as unknown as RuleRecord;
}

export async function protectionRuleId(scope: RuleScopeType, key: string): Promise<string> {
	return `editor-protection-${await sha256Hex(`${scope}/${key}`)}`;
}

export function createRulesRepository(collection: StorageCollection<RuleRecord>, kv: KVAccess): RulesRepository {
	return {
		freeCapabilities: () => freeCapabilities(kv),
		async list(limit = 50, models) {
			const result = await collection.query({
				...(models ? { where: { model: { in: [...models] } } } : {}),
				orderBy: { updatedAt: "desc" },
				limit,
			});
			return result.items.map((item) => item.data);
		},

		async get(id) {
			return (await collection.get(id)) ?? null;
		},

		async getMany(ids) {
			const unique = [...new Set(ids)];
			if (unique.length === 0) return new Map();
			return collection.getMany(unique);
		},

		async listByModel(model) {
			const items: RuleRecord[] = [];
			let cursor: string | undefined;
			do {
				const result = await collection.query({
					where: { model },
					orderBy: { updatedAt: "asc" },
					limit: 1000,
					cursor,
				});
				items.push(...result.items.map((item) => item.data));
				cursor = result.cursor;
			} while (cursor);
			return items;
		},

		async create(input) {
			const record = withoutUndefined({
				id: input.id ?? ulid(),
				...input,
			} as RuleRecord);
			await collection.put(record.id, record);
			return record;
		},

		async createIfAbsent(record) {
			const result = await collection.compareAndSet(record.id, null, withoutUndefined(record));
			return result.applied;
		},

		async update(id, input) {
			const existing = await this.get(id);
			if (!existing) return null;

			// An ordinary edit invalidates an unconfirmed review. Once Stripe may have
			// accepted a write, finish that operation from its durable proposal first.
			if (existing.stripePriceChange?.applying && !Object.hasOwn(input, "stripePriceChange")) {
				throw new PluginRouteError("PRICE_CHANGE_PENDING", "Retry the confirmed Stripe price change before editing this plan.", 409);
			}
			const record = withoutUndefined({
				...existing,
				stripePriceChange: undefined,
				...input,
				id,
				createdAt: existing.createdAt,
			});
			await collection.put(id, record);
			return record;
		},

		async delete(id) {
			const rule = await this.get(id);
			if (rule?.stripePriceChange?.applying || Object.values(rule?.stripePrices ?? {}).some(p => p.managed && !rule?.retiredStripeIntervals?.includes(p.interval))) {
				throw new PluginRouteError("MANAGED_PRICE", "Finish any confirmed change and retire the site-managed Stripe prices before deleting this plan.", 409);
			}
			return collection.delete(id);
		},

		async findProtectionForPlan(planId) {
			const result = await collection.query({ where: { requiredPlanId: planId }, limit: 1 });
			return result.items[0]?.data ?? null;
		},

		async withMutation(write) {
			const key = "state:rule-mutation";
			const now = Date.now();
			const current = await kv.getVersioned<{ until: number }>(key);
			if (!current || current.value.until <= now) {
				// The lease is longer than a normal admin request. It recovers a
				// lock left behind by an interrupted request without deleting a successor's lock.
				const lock = await kv.compareAndSet(key, current?.revision ?? null, { until: now + 120_000 });
				if (lock.applied) {
					try {
						return await write();
					} finally {
						await kv.compareAndDelete(key, lock.revision);
					}
				}
			}
			throw new PluginRouteError("RULES_BUSY", "Someone else is changing access rules. Reload and try again.", 409);
		},

		async listByScope(scopeType, scopeKey) {
			// One query unless a scope holds more than 100 rules. Storage can
			// only order by an indexed field, and `createdAt` is not one, so
			// precedence is applied here.
			const items: RuleRecord[] = [];
			let cursor: string | undefined;
			do {
				const result = await collection.query({
					where: { scopeType, scopeKey },
					orderBy: { updatedAt: "asc" },
					limit: 100,
					cursor,
				});
				items.push(...result.items.map((item) => item.data));
				cursor = result.cursor;
			} while (cursor);
			return items.sort(compareRulePriority);
		},

		async findByScope(scopeType, scopeKey) {
			return (await this.listByScope(scopeType, scopeKey))[0] ?? null;
		},

		async listTermProtections() {
			const rules: RuleRecord[] = [];
			let cursor: string | undefined;
			do {
				const page = await collection.query({
					where: { scopeType: { in: ["category", "tag", "term"] } }, limit: 100, cursor,
				});
				rules.push(...page.items.map((item) => item.data));
				cursor = page.cursor;
			} while (cursor);
			return rules;
		},

		async forTerms(terms) {
			const rules: RuleRecord[] = [];
			const scopes = terms.map(readerTermScope);
			for (const scopeType of ["tag", "category", "term"] as const) {
				const keys = [...new Set(scopes.filter(scope => scope.scopeType === scopeType).map(scope => scope.scopeKey))];
				for (let offset = 0; offset < keys.length; offset += 50) {
					let cursor: string | undefined;
					do {
						const page = await collection.query({
							where: { scopeType, scopeKey: { in: keys.slice(offset, offset + 50) } }, limit: 100, cursor,
						});
						rules.push(...page.items.map(item => item.data));
						cursor = page.cursor;
					} while (cursor);
				}
			}
			return rules.sort(compareRulePriority);
		},

		async listPathRules() {
			const rules: RuleRecord[] = [];
			let cursor: string | undefined;
			do {
				const page = await collection.query({ where: { scopeType: "path" }, limit: 100, cursor });
				rules.push(...page.items.map((item) => item.data));
				cursor = page.cursor;
			} while (cursor);
			return rules.sort(comparePathRules);
		},

		async matchingScopeRules(collectionName, contentId, terms = [], url) {
			const direct = await this.listByScope("content", contentId);
			if (direct.length) return direct;
			const pathRules = (await this.listPathRules()).filter((rule) =>
				matchesPathPattern(rule.scopeKey, url ?? `/${contentId}`));
			if (pathRules.length) return pathRules.filter((rule) => rule.scopeKey === pathRules[0].scopeKey).sort(compareRulePriority);
			const matching = await this.forTerms(terms);
			if (matching.length) return matching;
			const inherited = await this.listByScope("collection", collectionName);
			return inherited.length ? inherited : this.listByScope("site", "default");
		},

		async resolveScopeForContent(collectionName, contentId, terms, url) {
			return governingRules(await this.matchingScopeRules(collectionName, contentId, terms, url));
		},

		async resolveForContent(collectionName, contentId, terms, url) {
			return (await this.resolveScopeForContent(collectionName, contentId, terms, url))[0] ?? null;
		},

		async protectedContentIds(collectionName, contentIds) {
			if (contentIds.length === 0) return [];
			if (await this.findByScope("collection", collectionName) || await this.findByScope("site", "default")) {
				return contentIds;
			}
			const protectedIds = new Set<string>();
			for (let offset = 0; offset < contentIds.length; offset += 50) {
				let cursor: string | undefined;
				do {
					const page = await collection.query({
						where: { scopeType: "content", scopeKey: { in: contentIds.slice(offset, offset + 50) } },
						limit: 100,
						cursor,
					});
					for (const item of page.items) protectedIds.add(item.data.scopeKey);
					cursor = page.cursor;
				} while (cursor);
			}
			return [...protectedIds];
		},

		async ensureDemoRules(config, nowIso) {
			for (const contentId of config.demoProtectedContentIds) {
				const existing = await this.findByScope("content", contentId);
				if (existing) continue;
				const rule: RuleRecord = {
					id: ulid(),
					scopeType: "content",
					scopeKey: contentId,
					model: config.defaultModel,
					priceUsd: config.defaultPriceUsd,
					previewMode: config.defaultPreviewMode,
					previewWords: config.defaultPreviewWords,
					ttlHours:
						config.defaultModel === "per-article-expiring"
							? config.defaultTtlHours
							: null,
					freeCount:
						config.defaultModel === "metered-free"
							? config.defaultFreeCount
							: null,
					windowDays:
						config.defaultModel === "metered-free"
							? config.defaultWindowDays
							: null,
					createdAt: nowIso,
					updatedAt: nowIso,
				};
				await collection.put(rule.id, rule);
			}
		},
	};
}
