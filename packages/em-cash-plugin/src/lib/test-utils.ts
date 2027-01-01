import { DEFAULT_READER_SIGN_IN } from "./reader-signin-policy.js";
import type { RegisterViewRecord } from "./member-tools/register-view.js";
import type { MemberPlanState } from "./member-tools/plan-events.js";
import type { PaymentAlertHistory } from "./services/payment-alerts.js";
import type { GrantBatch } from "./member-tools/bulk-grants.js";
import type { MemberNote } from "./member-tools/operator.js";
import type { StoredEvent, IntegrationDelivery } from "./member-tools/events.js";
import type { BillingChange } from "./services/retention-policy.js";
import type { LifecycleJob } from "./repositories/lifecycle-delivery.js";
import type { McpAuditRecord } from "./repositories/mcp-audit.js";
import type { KVAccess, StorageCollection } from "emdash";

import { defaultMembershipEmailSettings } from "./membership-email-config.js";
import { createRepositories } from "./repositories/index.js";
import type { ImportChunkRecord } from "./repositories/imports.js";
import type {
	AnalyticsEventRecord,
	ContentReference,
	EmCashConfig,
	EntitlementRecord,
	MembershipRequestRecord,
	ReaderRecord,
	RuleRecord,
	SubscriptionRecord,
} from "./types.js";

type QueryOptions = Parameters<StorageCollection["query"]>[0];

function compareValues(a: unknown, b: unknown): number {
	if (typeof a === "string" && typeof b === "string") return a.localeCompare(b);
	if (typeof a === "number" && typeof b === "number") return a - b;
	return String(a ?? "").localeCompare(String(b ?? ""));
}

function matchesWhereClause(recordValue: unknown, clause: unknown): boolean {
	if (
		clause &&
		typeof clause === "object" &&
		!("length" in clause) &&
		Object.keys(clause as Record<string, unknown>).some((key) =>
			["eq", "gte", "gt", "lte", "lt", "in"].includes(key),
		)
	) {
		const operators = clause as {
			eq?: unknown;
			gte?: unknown;
			gt?: unknown;
			lte?: unknown;
			lt?: unknown;
			in?: unknown[];
		};
		if (operators.eq !== undefined && compareValues(recordValue, operators.eq) !== 0) return false;
		if (operators.gte !== undefined && compareValues(recordValue, operators.gte) < 0) return false;
		if (operators.gt !== undefined && compareValues(recordValue, operators.gt) <= 0) return false;
		if (operators.lte !== undefined && compareValues(recordValue, operators.lte) > 0) return false;
		if (operators.lt !== undefined && compareValues(recordValue, operators.lt) >= 0) return false;
		if (operators.in && !operators.in.some((value) => compareValues(recordValue, value) === 0)) {
			return false;
		}
		return true;
	}

	return compareValues(recordValue, clause) === 0;
}

export class InMemoryStorageCollection<T extends object>
	implements StorageCollection<T>
{
	private items = new Map<string, T>();
	private revisions = new Map<string, number>();

	private bumpRevision(id: string): string {
		const revision = (this.revisions.get(id) ?? 0) + 1;
		this.revisions.set(id, revision);
		return String(revision);
	}

	async get(id: string): Promise<T | null> {
		return this.items.get(id) ?? null;
	}

	async put(id: string, data: T): Promise<void> {
		this.items.set(id, structuredClone(data));
		this.bumpRevision(id);
	}

	async delete(id: string): Promise<boolean> {
		const deleted = this.items.delete(id);
		if (deleted) this.revisions.delete(id);
		return deleted;
	}

	async exists(id: string): Promise<boolean> {
		return this.items.has(id);
	}

	async getVersioned(id: string) {
		const value = this.items.get(id);
		if (!value) return null;
		return {
			value: structuredClone(value),
			revision: String(this.revisions.get(id) ?? 1),
		};
	}

	async compareAndSet(id: string, expectedRevision: string | null, data: T) {
		const current = this.items.get(id);
		const revision = current ? String(this.revisions.get(id) ?? 1) : null;
		if (revision !== expectedRevision) return { applied: false } as const;
		this.items.set(id, structuredClone(data));
		return { applied: true, revision: this.bumpRevision(id) } as const;
	}

	async compareAndDelete(id: string, expectedRevision: string) {
		const currentRevision = this.items.has(id)
			? String(this.revisions.get(id) ?? 1)
			: null;
		if (currentRevision !== expectedRevision) return { applied: false };
		await this.delete(id);
		return { applied: true };
	}

	async getMany(ids: string[]): Promise<Map<string, T>> {
		const result = new Map<string, T>();
		for (const id of ids) {
			const item = this.items.get(id);
			if (item) result.set(id, structuredClone(item));
		}
		return result;
	}

	async putMany(items: Array<{ id: string; data: T }>): Promise<void> {
		for (const item of items) {
			await this.put(item.id, item.data);
		}
	}

	async deleteMany(ids: string[]): Promise<number> {
		let count = 0;
		for (const id of ids) {
			if (await this.delete(id)) count += 1;
		}
		return count;
	}

	async query(options?: QueryOptions) {
		let entries = Array.from(this.items.entries()).map(([id, data]) => ({
			id,
			data: structuredClone(data),
		}));

		if (options?.where) {
			entries = entries.filter(({ data }) =>
				Object.entries(options.where ?? {}).every(
					([key, value]) =>
						matchesWhereClause((data as Record<string, unknown>)[key], value),
				),
			);
		}

		if (options?.orderBy) {
			const [field, direction] = Object.entries(options.orderBy)[0] ?? [];
			if (field && direction) {
				entries.sort((left, right) => {
					const delta = compareValues(
						(left.data as Record<string, unknown>)[field],
						(right.data as Record<string, unknown>)[field],
					);
					return direction === "desc" ? -delta : delta;
				});
			}
		}

		// Pages like EmDash's storage: the cursor says where the next page
		// starts, and a page holds 50 rows unless asked for more, 100 at most.
		const start = options?.cursor ? Number(options.cursor) : 0;
		const limit = Math.max(1, Math.min(options?.limit ?? 50, 100));
		const items = entries.slice(start, start + limit);
		const hasMore = start + items.length < entries.length;
		return {
			items,
			cursor: hasMore ? String(start + items.length) : undefined,
			hasMore,
		};
	}

	async count(where?: NonNullable<QueryOptions>["where"]): Promise<number> {
		if (!where) return this.items.size;
		return Array.from(this.items.values()).filter((data) =>
			Object.entries(where).every(([key, value]) =>
				matchesWhereClause((data as Record<string, unknown>)[key], value),
			),
		).length;
	}

	async updateIf(
		id: string,
		args: Parameters<StorageCollection<T>["updateIf"]>[1],
	) {
		const current = this.items.get(id);
		if (!current) return { applied: false } as const;
		const record = current as Record<string, unknown>;
		if (
			!Object.entries(args.where).every(([key, clause]) =>
				matchesWhereClause(record[key], clause),
			)
		) {
			return { applied: false } as const;
		}
		const next: Record<string, unknown> = { ...record, ...(args.set ?? {}) };
		const deltas = (args.delta ?? {}) as Record<
			string,
			{ inc: number } | { dec: number }
		>;
		for (const [key, delta] of Object.entries(deltas)) {
			const base = typeof next[key] === "number" ? next[key] : 0;
			next[key] = "inc" in delta ? base + delta.inc : base - delta.dec;
		}
		await this.put(id, next as T);
		return { applied: true, data: structuredClone(next as T) } as const;
	}
}

export class InMemoryKv implements KVAccess {
	private values = new Map<string, unknown>();
	private revisions = new Map<string, number>();

	async get<T>(key: string): Promise<T | null> {
		return (this.values.get(key) as T | undefined) ?? null;
	}

	async getVersioned<T>(key: string) {
		if (!this.values.has(key)) return null;
		return {
			value: structuredClone(this.values.get(key)) as T,
			revision: String(this.revisions.get(key) ?? 1),
		};
	}

	async compareAndSet(key: string, expectedRevision: string | null, value: unknown) {
		const revision = this.values.has(key) ? String(this.revisions.get(key) ?? 1) : null;
		if (revision !== expectedRevision) return { applied: false } as const;
		this.values.set(key, structuredClone(value));
		const nextRevision = (this.revisions.get(key) ?? 0) + 1;
		this.revisions.set(key, nextRevision);
		return { applied: true, revision: String(nextRevision) } as const;
	}

	async compareAndDelete(key: string, expectedRevision: string) {
		const revision = this.values.has(key) ? String(this.revisions.get(key) ?? 1) : null;
		if (revision !== expectedRevision) return { applied: false };
		await this.delete(key);
		return { applied: true };
	}

	async set(key: string, value: unknown): Promise<void> {
		this.values.set(key, structuredClone(value));
		this.revisions.set(key, (this.revisions.get(key) ?? 0) + 1);
	}

	async delete(key: string): Promise<boolean> {
		const deleted = this.values.delete(key);
		if (deleted) this.revisions.delete(key);
		return deleted;
	}

	async list(prefix = ""): Promise<Array<{ key: string; value: unknown }>> {
		return Array.from(this.values.entries())
			.filter(([key]) => key.startsWith(prefix))
			.map(([key, value]) => ({ key, value: structuredClone(value) }));
	}
}

export function createTestStorage() {
	return {
		payment_alerts: new InMemoryStorageCollection<PaymentAlertHistory>(),
		member_notes: new InMemoryStorageCollection<MemberNote>(),
		member_register_pages: new InMemoryStorageCollection<RegisterViewRecord>(),
		member_grant_batches: new InMemoryStorageCollection<GrantBatch>(),
		member_events: new InMemoryStorageCollection<StoredEvent>(),
		member_plan_state: new InMemoryStorageCollection<MemberPlanState>(),
		member_event_deliveries: new InMemoryStorageCollection<IntegrationDelivery>(),
		lifecycle_jobs: new InMemoryStorageCollection<LifecycleJob>(),
		retention_changes: new InMemoryStorageCollection<BillingChange>(),
		entitlements: new InMemoryStorageCollection<EntitlementRecord>(),
		rules: new InMemoryStorageCollection<RuleRecord>(),
		readers: new InMemoryStorageCollection<ReaderRecord>(),
		analytics_events: new InMemoryStorageCollection<AnalyticsEventRecord>(),
		subscriptions: new InMemoryStorageCollection<SubscriptionRecord>(),
		import_chunks: new InMemoryStorageCollection<ImportChunkRecord>(),
		membership_requests: new InMemoryStorageCollection<MembershipRequestRecord>(),
		mcp_audit_log: new InMemoryStorageCollection<McpAuditRecord>(),
	};
}

/** Pass `kv` to write raw session records the way an older version stored them. */
export function createTestRepositories(options: { kv?: InMemoryKv } = {}) {
	return createRepositories({
		storage: createTestStorage(),
		kv: options.kv ?? new InMemoryKv(),
	});
}

/** How many database queries EmDash's storage makes for each call, on D1. */
const STORAGE_QUERIES: Record<string, (args: unknown[]) => number> = {
	get: () => 1,
	getVersioned: () => 1,
	compareAndSet: () => 1,
	compareAndDelete: () => 1,
	put: () => 1,
	set: () => 1,
	delete: () => 1,
	exists: () => 1,
	count: () => 1,
	query: () => 1,
	list: () => 1,
	updateIf: () => 1,
	// One INSERT per item: EmDash's putMany loops inside a transaction, and
	// D1 runs without transactions, so each is its own query.
	putMany: (args) => (args[0] as unknown[]).length,
	// One statement per 50 IDs (EmDash's SQL_BATCH_SIZE).
	deleteMany: (args) => Math.ceil((args[0] as unknown[]).length / 50),
	getMany: (args) => Math.ceil((args[0] as unknown[]).length / 50),
};
const WRITE_METHODS = new Set([
	"compareAndSet",
	"compareAndDelete",
	"put",
	"set",
	"delete",
	"updateIf",
	"putMany",
	"deleteMany",
]);

export interface QueryCounter {
	/** Queries D1 would run for the storage calls made so far. */
	queries: number;
	/** The part of `queries` that writes or deletes. */
	writes: number;
	/** Queries by `<collection or kv>.<method>`. */
	byCall: Record<string, number>;
	reset(): void;
}

/**
 * Wraps a storage object so every call is counted as the queries EmDash's
 * D1 storage would make for it. Calls go to the real object, so its own
 * internal calls (putMany calling put) are not counted twice.
 */
function counted<T extends object>(target: T, name: string, counter: QueryCounter): T {
	const wrapper: Record<string, unknown> = {};
	let proto: object | null = target;
	const seen = new Set<string>();
	while (proto && proto !== Object.prototype) {
		for (const key of Object.getOwnPropertyNames(proto)) {
			if (key === "constructor" || seen.has(key)) continue;
			const value = (target as Record<string, unknown>)[key];
			if (typeof value !== "function") continue;
			seen.add(key);
			wrapper[key] = (...args: unknown[]) => {
				const cost = STORAGE_QUERIES[key]?.(args) ?? 0;
				counter.queries += cost;
				if (WRITE_METHODS.has(key)) counter.writes += cost;
				counter.byCall[`${name}.${key}`] = (counter.byCall[`${name}.${key}`] ?? 0) + cost;
				return (value as (...inner: unknown[]) => unknown).apply(target, args);
			};
		}
		proto = Object.getPrototypeOf(proto);
	}
	return wrapper as T;
}

/**
 * Test repositories that count the database queries their storage calls
 * would make on Cloudflare D1, and expose the raw storage so a test can
 * search what was stored.
 */
export function createCountedTestRepositories() {
	const storage = createTestStorage();
	const kv = new InMemoryKv();
	const counter: QueryCounter = {
		queries: 0,
		writes: 0,
		byCall: {},
		reset() {
			this.queries = 0;
			this.writes = 0;
			this.byCall = {};
		},
	};
	const repositories = createRepositories({
		storage: {
			member_events: counted(storage.member_events, "member_events", counter),
			member_plan_state: counted(storage.member_plan_state, "member_plan_state", counter),
			member_event_deliveries: counted(storage.member_event_deliveries, "member_event_deliveries", counter),
			lifecycle_jobs: counted(storage.lifecycle_jobs, "lifecycle_jobs", counter),
			retention_changes: counted(storage.retention_changes, "retention_changes", counter),
			entitlements: counted(storage.entitlements, "entitlements", counter),
			rules: counted(storage.rules, "rules", counter),
			readers: counted(storage.readers, "readers", counter),
			analytics_events: counted(storage.analytics_events, "analytics_events", counter),
			subscriptions: counted(storage.subscriptions, "subscriptions", counter),
			import_chunks: counted(storage.import_chunks, "import_chunks", counter),
			membership_requests: counted(storage.membership_requests, "membership_requests", counter),
			mcp_audit_log: counted(storage.mcp_audit_log, "mcp_audit_log", counter),
		},
		kv: counted(kv, "kv", counter),
	});
	return { repositories, storage, kv, counter };
}

export function createTestConfig(overrides: Partial<EmCashConfig> = {}): EmCashConfig {
	return {
		readerSignIn: { ...DEFAULT_READER_SIGN_IN },
		creatorWallet: "0x1111111111111111111111111111111111111111",
		x402PayerPrivateKeyAvailable: false,
		x402FacilitatorUrl: "https://x402.org/facilitator",
		x402Network: "eip155:84532",
		asset: "USDC",
		defaultPreviewMode: "truncate",
		defaultPreviewWords: 150,
		defaultPriceUsd: 0.01,
		defaultModel: "per-article",
		defaultTtlHours: 24,
		defaultFreeCount: 3,
		defaultWindowDays: 30,
		publicSiteUrl: "http://localhost:4321",
		stripeSecretKey: null,
		stripeWebhookSecret: null,
		stripeAllowPromotionCodes: false,
		subscriptionGraceDays: 3,
		demoProtectedContentIds: ["posts/demo-post"],
		currency: "usd",
		signInPath: "/account",
		importBatchSize: 20,
		requireTerms: false,
		termsMessage: null,
		seedPlans: [],
		seedPlansError: null,
		membershipEmails: defaultMembershipEmailSettings(),
		signOutEndedSubscriptions: false,
		readerLocale: "en",
		accessEndingDays: 3,
		...overrides,
	};
}

export function createTestContent(overrides: Partial<ContentReference> = {}): ContentReference {
	return {
		collection: "posts",
		entryId: "01J00000000000000000000000",
		slug: "demo-post",
		contentId: "posts/demo-post",
		title: "Demo Post",
		url: "http://localhost:4321/posts/demo-post",
		excerpt: "Demo excerpt",
		content: [
			{
				_key: "block-1",
				_type: "block",
				style: "normal",
				children: [
					{
						_key: "span-1",
						_type: "span",
						text: "This is the protected article body.",
					},
				],
			},
		],
		...overrides,
	};
}
