import type { KVAccess, StorageCollection } from "emdash";
import type { RuleScopeType } from "../types.js";

/*
 * Storage for the Restrict Content Pro importer.
 *
 * EmDash sites run on Cloudflare D1, which counts every storage call as a
 * database query and caps the queries one request may make (1,000 on
 * Workers Paid, 50 on Free). So the importer stores as few rows as it can:
 *
 * - One import job at a time, in plugin KV under one key. It holds what the
 *   owner needs to see after the file data is gone: where the file came
 *   from, its counts, the level-to-rule mapping, the state, a cursor, and
 *   each chunk's totals. It never holds an email address.
 * - Rehearsals store every row in `import_chunks` for review. Older jobs
 *   stored only adoption and grant candidates. The chunks can be deleted
 *   after apply, leaving the job's totals.
 */

export type ImportJobState = "uploaded" | "running" | "finished";
export type ImportItemState = "pending" | "adopted" | "tracked" | "prepaid" | "granted" | "skipped" | "failed";
/** What planning decided. Only `adopt` and `grant` are ever stored. */
export type ImportAction = "adopt" | "grant" | "skip";
export type StoredImportAction = Exclude<ImportAction, "skip">;

/**
 * Why a membership was skipped or failed. Planning decides the first group
 * from the file alone, and those memberships are counted, not stored; the
 * rest come from the owner's mapping, from Stripe or from running the item.
 */
export const importReasons = [
	// Planning (no Stripe call). Counted in the job, never stored.
	"expired",
	"pending",
	"disabled",
	"no_email",
	"ended",
	"invalid",
	"free_level",
	"unsupported_gateway",
	// The owner's choice, applied when the item is run.
	"level_not_mapped",
	// Adopting a subscription.
	"stripe_not_found",
	"stripe_id_mismatch",
	"customer_mismatch",
	"currency_mismatch",
	"unsupported_price",
	"unsupported_interval",
	"unsupported_billing",
	"identity_conflict",
	"not_live",
	"no_paid_period",
	"stripe_error",
	"stripe_unavailable",
	// Either kind.
	"rule_missing",
	"grant_refused",
	"row_invalid",
	"billing_unverified",
	"expiry_unverified",
	"duplicate_row",
	"grant_approval_required",
	"access_unapproved",
	"existing_grant",
	"already_linked",
	"payment_review",
	"stripe_account_unavailable",
	"stripe_changed",
	"multiple_subscriptions",
	"existing_paid_access",
	"existing_billing",
	"billing_ambiguous",
	"source_access_gap",
	"abandoned",
] as const;
export type ImportReason = (typeof importReasons)[number];

export interface ImportTotals {
	pending: number;
	adopted: number;
	granted: number;
	skipped: number;
	failed: number;
	/** Verified ongoing subscriptions with no current access. Missing on older jobs. */
	tracked?: number;
	/** Cancelled subscriptions retaining only their verified WordPress paid expiry. */
	prepaid?: number;
}

/** A level that has members to import, as the preview shows it. No emails. */
export interface ImportLevelSummary {
	levelId: number;
	name: string;
	/** The level's current price as stored in the file, or null. */
	price: string | null;
	/** Memberships with a Stripe subscription to adopt. */
	adopt: number;
	/** Memberships to grant by hand. */
	grant: number;
	/** What the members to adopt pay now, each amount with how many pay it. */
	prices: Array<{ amount: string; count: number }>;
}

/** What the file restricts, kept for the coverage warnings. Capped in size. */
export interface ImportRestrictionSummary {
	postTypes: string[];
	entries: Array<{ postType: string; slug: string | null }>;
	entryCount: number;
	terms: Array<{ taxonomy: string; slug: string | null }>;
	termCount: number;
}

export interface ImportCheckProgress {
	/**
	 * Raised by one on every write of the check's progress. A batch saves its
	 * progress only if the stored generation is still the one it started
	 * from, so a slow request never puts an older cursor or older counts back.
	 * Missing on a check stored before it existed, which counts as 0.
	 */
	generation?: number;
	startedAt: string;
	finishedAt: string | null;
	/**
	 * Where the next batch starts in the list of imported subscription
	 * records: the storage cursor the last batch was given, or null at the start.
	 */
	cursor: string | null;
	unchanged: number;
	changed: number;
	ended: number;
	unreadable: number;
	/** After subscription sync, retry unresolved stored adoption candidates, one chunk at a time. */
	candidateChunk?: number;
	candidateOffset?: number;
	recovered?: number;
	unresolved?: number;
	/** File data was deleted while unresolved candidates still remained. */
	candidatesUnavailable?: boolean;
}

/**
 * One chunk's totals, as of the chunk write numbered `version`. The job's
 * totals are the sum of these and the planned skips, so a total only moves
 * when a chunk write succeeded, and recording the same write twice changes
 * nothing.
 */
export interface ImportChunkProgress {
	version: number;
	totals: ImportTotals;
}

export interface ImportStripeAccount {
	id: string;
	mode: "test" | "live";
}

export interface ImportRowReview {
	access: "paid" | "trial" | "prepaid" | "complimentary" | "tracked" | "existing" | "none";
	expiresAt: string | null;
	verifiedStripeThrough?: string | null;
	/** Older dry runs omitted this value and could cut grace at an intervening renewal. */
	renewalGraceDays?: number;
	rule: { id: string; name?: string | null; scopeType: RuleScopeType; scopeKey: string } | null;
	matchedCustomerId: string | null;
	matchedSubscriptionId: string | null;
	existingSubscriptionId?: string;
	billing: {
		currency: string | null;
		unitAmount: number | null;
		interval: "month" | "year" | null;
		intervalCount: number | null;
		periodEnd: string | null;
		cancelAt: string | null;
		cancelAtPeriodEnd: boolean;
		status: string;
	} | null;
	reasons: ImportReason[];
}

export interface ImportRehearsal {
	columns: Record<string, string> | null;
	usesStripe: boolean;
	currency: string;
	account: ImportStripeAccount | null;
	cursor: number;
	duplicateRows: number[];
	conflictingAdoptions?: number[];
	completedAt: string | null;
	/** Rechecking an older renewal projection can make held rows eligible for bulk approval. */
	approvalFormId?: string;
	approval: {
		actorId: string;
		at: string;
		adopt: boolean;
		adoptRows?: number[];
		resolvedAdoptionRows?: number[];
		grantRows: number[];
		/** This approval used the scheduled cancellation cutoff when reviewing source access. */
		checkedCancellationExpiry?: boolean;
	} | null;
	abandoned?: { actorId: string; at: string };
	lastApply?: { actorId: string; at: string };
	/** A write checkpoint survives a request lost before its chunk progress was saved. */
	applyWindow?: { chunk: number; positions: number[]; token: string; until: number };
}

export interface ImportJobRecord {
	id: string;
	uploadedAt: string;
	/** The EmDash user ID of the admin who uploaded the file, when known. */
	uploadedBy: string | null;
	exportedAt: string | null;
	source: {
		pluginVersion: string | null;
		wordpressVersion: string | null;
		siteUrl: string | null;
		/** Upper case, as the file has it. */
		currency: string | null;
	};
	counts: {
		levels: number;
		memberships: number;
		membershipsByStatus: Record<string, number>;
		membershipsWithoutEmail: number | null;
		entriesWithRestrictShortcode: number | null;
	};
	levels: ImportLevelSummary[];
	/** Memberships planning skipped, by reason. They were never stored. */
	plannedSkips: Partial<Record<ImportReason, number>>;
	restrictions: ImportRestrictionSummary;
	/** Level ID (as a string) to a membership rule ID, or "skip". Set on start. */
	mapping: Record<string, string> | null;
	state: ImportJobState;
	/**
	 * When every chunk was stored. Null while the upload is still writing
	 * them, or when it stopped part way: such a job cannot be started, only
	 * discarded or replaced.
	 */
	storedAt: string | null;
	/** How many chunk rows the upload writes, numbered from 0. */
	chunkCount: number;
	/** The chunk the runner works on. Every chunk before it has nothing pending. */
	cursor: number;
	/** Each chunk's totals, by chunk number. */
	chunks: ImportChunkProgress[];
	startedAt: string | null;
	finishedAt: string | null;
	/** Planned skips plus the sum of `chunks`. Kept here so the page need not add them up. */
	totals: ImportTotals;
	/** Set when the owner deleted the chunks, which hold the emails. */
	itemsDeletedAt: string | null;
	/** Fences approval while an upload is being removed, including interrupted cleanup. */
	removing?: boolean;
	check: ImportCheckProgress | null;
	/** Missing on jobs stored before row review was introduced. */
	rehearsal?: ImportRehearsal;
}

/**
 * One membership to import, as a chunk stores it: only what the runner
 * needs. The email is normalised (trimmed, lower case, checked by
 * `normalizeEmail`) at upload. The Stripe IDs are set only for `adopt`.
 */
export interface ImportItem {
	/** The membership's ID in the file. */
	id: number;
	action: ImportAction;
	email: string;
	levelId: number;
	customerId: string | null;
	subscriptionId: string | null;
	expirationDate: string | null;
	state: ImportItemState;
	reason: ImportReason | null;
	/** Tries that ended in an error that may be temporary. */
	attempts: number;
	row?: {
		number: number;
		sourceId: string;
		status: string;
		currency: string | null;
		explicitNoEnd?: boolean;
		sourceBilling?: {
			gateway: string | null;
			amount: string | null;
			autoRenew: boolean | null;
			currency: string | null;
			lastRenewedAt: string | null;
		};
		/** The operator can retry the Stripe read on this mapping or hold the row out. */
		retryStripeRead?: boolean;
		review?: ImportRowReview;
	};
	appliedBy?: string;
}

export interface ImportChunkRecord {
	jobId: string;
	index: number;
	/** Raised by one on every write, so the job keeps only the latest totals. */
	version: number;
	items: ImportItem[];
}

/**
 * Items per chunk row. A row is a plugin storage value, which EmDash caps at
 * 1 MiB of JSON. The largest possible item is about 2.2 KB: an email of 254
 * characters (the most `normalizeEmail` accepts), each of which JSON may
 * write as a six-byte `\uXXXX` escape, two Stripe IDs of 254 characters
 * (the format's cap) and a date of 27. So 200 items are at most 446,286
 * bytes, under half the cap. A test builds that chunk and measures it.
 */
export const IMPORT_CHUNK_SIZE = 200;

export const IMPORT_JOB_KEY = "import:job";

export function emptyTotals(): ImportTotals {
	return { pending: 0, adopted: 0, granted: 0, skipped: 0, failed: 0 };
}

export function chunkId(jobId: string, index: number): string {
	return `${jobId}:${index}`;
}

/** Counts a chunk's items by state. */
export function countChunk(items: readonly ImportItem[]): ImportTotals {
	const totals = emptyTotals();
	for (const item of items) totals[item.state] = (totals[item.state] ?? 0) + 1;
	return totals;
}

/** The job's totals: the planned skips plus every chunk's latest totals. */
export function deriveTotals(
	job: Pick<ImportJobRecord, "plannedSkips" | "chunks">,
): ImportTotals {
	const totals = emptyTotals();
	for (const count of Object.values(job.plannedSkips)) totals.skipped += count ?? 0;
	for (const chunk of job.chunks) {
		for (const state of Object.keys(chunk.totals) as Array<keyof ImportTotals>) {
			totals[state] = (totals[state] ?? 0) + (chunk.totals[state] ?? 0);
		}
	}
	return totals;
}

export interface ImportRepository {
	getJob(): Promise<ImportJobRecord | null>;
	/** Creates the job when none exists. Its revision, or null when one does. */
	createJob(job: ImportJobRecord): Promise<string | null>;
	/** Replaces the job only if nobody wrote it since `revision`. */
	saveJobIfUnchanged(job: ImportJobRecord, revision: string): Promise<boolean>;
	/**
	 * Changes the job with compare-and-set, repeating on conflict. `change`
	 * returns the new job, or null to leave it alone. Returns the stored job.
	 */
	updateJob(change: (job: ImportJobRecord) => ImportJobRecord | null): Promise<ImportJobRecord | null>;
	/** Deletes the job if it is the one with this ID, so a slow request never deletes a newer job. */
	deleteJob(jobId: string): Promise<void>;
	/** Stores a new chunk. False when a row with its ID exists already. */
	createChunk(chunk: ImportChunkRecord): Promise<boolean>;
	getChunk(jobId: string, index: number): Promise<{ chunk: ImportChunkRecord; revision: string } | null>;
	/** Stores the chunk only if nobody else wrote it since `revision` was read. */
	saveChunkIfUnchanged(chunk: ImportChunkRecord, revision: string): Promise<boolean>;
	/** Deletes a job's chunks 0 to `count - 1`, by ID. Returns how many existed. */
	deleteChunks(jobId: string, count: number): Promise<number>;
	archiveAudit(job: ImportJobRecord): Promise<void>;
}

export function createImportRepository(input: {
	kv: KVAccess;
	chunks: StorageCollection<ImportChunkRecord>;
}): ImportRepository {
	const { kv, chunks } = input;

	return {
		async getJob() {
			return (await kv.get<ImportJobRecord>(IMPORT_JOB_KEY)) ?? null;
		},

		async createJob(job) {
			const result = await kv.compareAndSet(IMPORT_JOB_KEY, null, job);
			return result.applied ? result.revision : null;
		},

		async saveJobIfUnchanged(job, revision) {
			return (await kv.compareAndSet(IMPORT_JOB_KEY, revision, job)).applied;
		},

		async updateJob(change) {
			for (let attempt = 0; attempt < 5; attempt += 1) {
				const stored = await kv.getVersioned<ImportJobRecord>(IMPORT_JOB_KEY);
				if (!stored) return null;
				const next = change(stored.value);
				if (!next) return stored.value;
				const result = await kv.compareAndSet(IMPORT_JOB_KEY, stored.revision, next);
				if (result.applied) return next;
			}
			throw new Error("The import job is being changed by another request. Try again.");
		},

		async deleteJob(jobId) {
			const stored = await kv.getVersioned<ImportJobRecord>(IMPORT_JOB_KEY);
			if (!stored || stored.value.id !== jobId) return;
			await kv.compareAndDelete(IMPORT_JOB_KEY, stored.revision);
		},

		async createChunk(chunk) {
			// Compare-and-set rather than put: it refuses a value over EmDash's
			// 1 MiB cap instead of storing it, and never overwrites a row.
			const result = await chunks.compareAndSet(chunkId(chunk.jobId, chunk.index), null, chunk);
			return result.applied;
		},

		async getChunk(jobId, index) {
			const versioned = await chunks.getVersioned(chunkId(jobId, index));
			if (!versioned || versioned.value.jobId !== jobId) return null;
			return { chunk: versioned.value, revision: versioned.revision };
		},

		async saveChunkIfUnchanged(chunk, revision) {
			const result = await chunks.compareAndSet(chunkId(chunk.jobId, chunk.index), revision, chunk);
			return result.applied;
		},

		async deleteChunks(jobId, count) {
			if (count <= 0) return 0;
			const ids = Array.from({ length: count }, (_, index) => chunkId(jobId, index));
			// EmDash deletes up to 50 IDs per statement.
			return chunks.deleteMany(ids);
		},

		async archiveAudit(job) {
			if (!job.rehearsal || job.state !== "finished") return;
			const { approval, lastApply, abandoned } = job.rehearsal;
			await kv.compareAndSet(`import:audit:${job.id}`, null, { approval, lastApply, abandoned, totals: job.totals, finishedAt: job.finishedAt });
		},
	};
}
