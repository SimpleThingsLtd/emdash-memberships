import { observeRecurringRevenue } from "./recurring-revenue.js";
import { ulid } from "emdash";
import { memberSubjectId, normalizeEmail } from "../email.js";
import {
	classifyStripeReadError,
	retrieveStripeSubscription,
	type StripeSubscriptionSnapshot,
} from "../payments/stripe-subscriptions.js";
import type { EmCashRepositories } from "../repositories/index.js";
import {
	countChunk,
	deriveTotals,
	type ImportCheckProgress,
	type ImportChunkProgress,
	type ImportItem,
	type ImportJobRecord,
	type ImportReason,
	type ImportRowReview,
} from "../repositories/imports.js";
import type { EmCashConfig, RuleRecord, SubscriptionRecord } from "../types.js";
import { IMPORT_BATCH_SIZE_DEFAULT, IMPORT_BATCH_SIZE_MAX } from "../config.js";
import { GRANT_ALREADY_LIVE, GRANT_END_PAST, grantMembership } from "./grants.js";
import { changedExpiryException, DO_NOT_IMPORT, isAdoptionReview, rehearsalBatchSize, reviewSourceExpiry } from "./import-plan.js";
import { importAccountProblem } from "./import-account.js";
import { findImportCoverage } from "./import-coverage.js";
import type { JobActionResult } from "./import-jobs.js";
import { isPlanRule } from "./membership-status.js";
import {
	canceledPaymentReview,
	createImportedEntitlement,
	entitlementStateFor,
	paidThroughFor,
	purchaseHoldEmails,
	syncSubscription,
} from "./subscriptions.js";

/*
 * Runs the import, a chunk at a time.
 *
 * Each adoption is a Stripe call and several database queries, and
 * Cloudflare caps both per request, so one admin action processes at most
 * `config.importBatchSize` pending members (EM_CASH_IMPORT_BATCH_SIZE,
 * default 20), all from the chunk the job's cursor points at.
 *
 * There is no per-member claim. The chunk is read with its revision and
 * written back with compare-and-set, so if two admin tabs work the same
 * chunk at once, one write loses. The losing tab's adoptions and grants
 * have still happened, but every step is safe to repeat and safe to run at
 * the same moment: a subscription record is created with compare-and-set
 * against "does not exist" and then its entitlement once per payment
 * reference (compare-and-set on a fixed ID), the reader record under a fixed
 * ID per customer, and a grant under a fixed ID per import job and
 * membership. A member whose record already exists is brought in line with
 * Stripe by the ordinary sync instead.
 * The losing tab's members stay pending in storage and resolve as already
 * done on the next action. Totals only change when a chunk write succeeds,
 * so nothing is counted twice.
 *
 * Nothing here records a sale. An imported member keeps paying Stripe what
 * they paid before, and the next real renewal is recorded by the ordinary
 * sync, as for a trial.
 */

/** Tries before an item whose Stripe read keeps failing temporarily is marked failed. */
export const IMPORT_MAX_ATTEMPTS = 3;
const APPLY_WINDOW_MS = 90_000;
// Leave time for a local write that started while its lease was still held.
const APPLY_WRITE_DRAIN_MS = 15_000;

/** The batch size to use: the caller's, else the configured one, kept within 1 to 50. */
function batchSizeFor(requested: number | undefined, config: Pick<EmCashConfig, "importBatchSize">): number {
	const size = requested ?? config.importBatchSize;
	return Number.isInteger(size) && size >= 1 && size <= IMPORT_BATCH_SIZE_MAX
		? size
		: IMPORT_BATCH_SIZE_DEFAULT;
}

const LIVE_STATUSES = new Set(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"]);

export const IMPORT_NOTE_PREFIX = "Imported from Restrict Content Pro";

/** What happened to one item. */
export type ItemOutcome =
	| { kind: "adopted"; appliedBy?: string }
	| { kind: "tracked"; appliedBy?: string }
	| { kind: "prepaid"; appliedBy?: string }
	| { kind: "granted"; appliedBy?: string }
	| { kind: "skipped"; reason: ImportReason }
	| { kind: "failed"; reason: ImportReason }
	/** A Stripe error that may be temporary. The item stays pending. */
	| { kind: "retry" }
	/** Stripe is not usable at all (not configured, or the key was refused). Stop the batch. */
	| { kind: "stop"; message: string };

export const STRIPE_KEY_REFUSED =
	"Stripe refused the secret key, so the import stopped. Check STRIPE_SECRET_KEY is a key for the Stripe account the old site used, then continue.";

/** What adopting or granting one member reads from its stored item. */
export type ImportMember = Pick<
	ImportItem,
	"id" | "email" | "customerId" | "subscriptionId" | "expirationDate"
>;

function verifiedExpiry(value: string | null): string | null {
	if (!value) return null;
	const timestamp = Date.parse(value);
	return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function identityMatches(record: SubscriptionRecord, membership: ImportMember, rule: RuleRecord): boolean {
	return record.stripeCustomerId === membership.customerId &&
		normalizeEmail(record.email) === normalizeEmail(membership.email) &&
		record.ruleId === rule.id && record.ruleScopeType === rule.scopeType &&
		record.ruleScopeKey === rule.scopeKey;
}

function adoptedOutcome(record: SubscriptionRecord, hasAccess: boolean): ItemOutcome {
	const appliedBy = record.importAppliedBy;
	const audit = appliedBy ? { appliedBy } : {};
	if (record.canceledPaymentNeedsReview && !hasAccess) return { kind: "tracked", ...audit };
	if (record.status === "canceled" && hasAccess) return { kind: "prepaid", ...audit };
	return { kind: LIVE_STATUSES.has(record.status) && !hasAccess ? "tracked" : "adopted", ...audit };
}

/**
 * When access runs to. Stripe's paid period comes first. An active
 * subscription whose latest invoice is not paid yet (or one past due) has
 * none, so the file's expiry date stands in when it is in the future, but
 * never later than Stripe's current period end.
 */
function importedPaidThrough(
	snapshot: StripeSubscriptionSnapshot,
	membership: ImportMember,
	now: Date,
): string | null {
	const fromStripe = paidThroughFor(snapshot, null);
	if (fromStripe) return fromStripe;
	if (!membership.expirationDate || !snapshot.currentPeriodEnd) return null;
	const expiryMs = Date.parse(membership.expirationDate);
	const periodEndMs = Date.parse(snapshot.currentPeriodEnd);
	if (!Number.isFinite(expiryMs) || !Number.isFinite(periodEndMs) || expiryMs <= now.getTime()) {
		return null;
	}
	return new Date(Math.min(expiryMs, periodEndMs)).toISOString();
}

/**
 * Brings an adopted subscription whose record already exists in line with
 * Stripe, through the same sync webhooks use. That covers a retry after a
 * request stopped between writing the record and its entitlement, and a
 * cancellation or renewal since: the sync rewrites the record from Stripe
 * and creates or updates the entitlement to match (at no charge, with no
 * sale recorded for the import itself). Its canonical identity stays fixed;
 * the result distinguishes paid access, ongoing billing without access and
 * cancelled prepaid access.
 */
async function reconcileAdopted(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	subscriptionId: string;
	membership: ImportMember;
	rule: RuleRecord;
	existing: SubscriptionRecord;
	now: Date;
}): Promise<ItemOutcome> {
	if (!identityMatches(input.existing, input.membership, input.rule)) {
		return { kind: "failed", reason: "identity_conflict" };
	}
	let outcome: Awaited<ReturnType<typeof syncSubscription>>;
	try {
		outcome = await syncSubscription({
			repositories: input.repositories,
			config: input.config,
			subscriptionId: input.subscriptionId,
			source: "reconcile",
			now: input.now,
		});
	} catch (error) {
		// Stripe answered the read just before this one, so anything but a
		// refused key is treated as temporary.
		return classifyStripeReadError(error) === "unauthorized"
			? { kind: "stop", message: STRIPE_KEY_REFUSED }
			: { kind: "retry" };
	}
	if (outcome.status === "disabled") return { kind: "stop", message: outcome.message };
	if (outcome.status !== "synced") return { kind: "retry" };
	if (!identityMatches(outcome.subscription, input.membership, input.rule)) {
		return { kind: "failed", reason: "identity_conflict" };
	}
	await input.repositories.readers.recordIdentity({
		email: outcome.subscription.email!,
		stripeCustomerId: outcome.subscription.stripeCustomerId!,
		now: input.now,
	});
	return adoptedOutcome(outcome.subscription, outcome.hasAccess);
}

/** Read the referenced subscription and convert Stripe errors to row outcomes. */
export async function readImportSubscription(config: EmCashConfig, subscriptionId: string): Promise<
	| { kind: "snapshot"; snapshot: StripeSubscriptionSnapshot }
	| Extract<ItemOutcome, { kind: "failed" | "retry" | "stop" }>
> {
	let fetched: Awaited<ReturnType<typeof retrieveStripeSubscription>>;
	try {
		fetched = await retrieveStripeSubscription({ config, subscriptionId, checkCanceledPayment: true });
	} catch (error) {
		switch (classifyStripeReadError(error)) {
			case "temporary":
				return { kind: "retry" };
			case "not_found":
				return { kind: "failed", reason: "stripe_not_found" };
			case "unauthorized":
				return { kind: "stop", message: STRIPE_KEY_REFUSED };
			default:
				return { kind: "failed", reason: "stripe_error" };
		}
	}
	if (!fetched.enabled) {
		return { kind: "stop", message: fetched.error ?? "Stripe is not configured." };
	}
	const snapshot = fetched.subscription;
	if (!snapshot) return { kind: "failed", reason: "stripe_not_found" };
	return { kind: "snapshot", snapshot };
}

type AdoptionInspection =
	| { kind: "ready"; record: SubscriptionRecord; existing: SubscriptionRecord | null }
	| (Extract<ItemOutcome, { kind: "failed" | "skipped" }> & { existingSubscriptionId?: string });

/** Check terms and identity and build the record proposed by both review and apply. */
export async function inspectAdoption(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	membership: ImportMember;
	rule: RuleRecord;
	snapshot: StripeSubscriptionSnapshot;
	now: Date;
	rehearsalBatchId?: string;
	includeInactive?: boolean;
}): Promise<AdoptionInspection> {
	const { repositories, config, membership, rule, snapshot, now, rehearsalBatchId } = input;
	const { subscriptionId, customerId } = membership;
	const emailKey = normalizeEmail(membership.email);
	if (!subscriptionId || !customerId || !emailKey) return { kind: "failed", reason: "invalid" };
	if (snapshot.id !== subscriptionId) return { kind: "failed", reason: "stripe_id_mismatch" };
	if (snapshot.customerId !== customerId) return { kind: "failed", reason: "customer_mismatch" };
	if (snapshot.currency !== config.currency) return { kind: "failed", reason: "currency_mismatch" };
	if (
		!snapshot.interval ||
		typeof snapshot.unitAmount !== "number" ||
		!Number.isInteger(snapshot.unitAmount) ||
		snapshot.unitAmount <= 0
	) {
		return { kind: "failed", reason: "unsupported_price" };
	}
	// Billed every three months, say. EmDash Memberships would track it as monthly at
	// the quarterly price.
	if (snapshot.intervalCount !== 1) return { kind: "failed", reason: "unsupported_interval" };
	if (snapshot.unsupportedFeatures?.length) return { kind: "failed", reason: "unsupported_billing" };

	const existing = await repositories.subscriptions.get(subscriptionId);
	if (existing) {
		if (!identityMatches(existing, membership, rule)) return { kind: "failed", reason: "identity_conflict" };
		return { kind: "ready", record: existing, existing };
	}

	const importPaidThrough = rehearsalBatchId ? null : verifiedExpiry(membership.expirationDate);
	const prepaid = snapshot.status === "canceled" && [importPaidThrough, snapshot.canceledPayment?.paidThrough]
		.some((end) => end && Date.parse(end) > now.getTime());
	const review = canceledPaymentReview(snapshot, now);
	if (!input.includeInactive && !LIVE_STATUSES.has(snapshot.status) && !prepaid && !review.canceledPaymentNeedsReview) return { kind: "skipped", reason: "not_live" };
	const paidThrough = rehearsalBatchId ? paidThroughFor(snapshot, null) : importedPaidThrough(snapshot, membership, now);
	const reader = await repositories.readers.findByStripeCustomerId(customerId);
	if (reader?.email && normalizeEmail(reader.email) !== emailKey) {
		return { kind: "failed", reason: "identity_conflict" };
	}
	if (rehearsalBatchId) {
		const coverage = await findImportCoverage({ repositories, email: emailKey, rule, now,
			graceDays: config.subscriptionGraceDays, incoming: { customerId, subscriptionId } });
		if (coverage) return { kind: "skipped", reason: coverage.reason, existingSubscriptionId: coverage.subscription?.id };
	}

	const nowIso = now.toISOString();
	const record: SubscriptionRecord = {
		id: snapshot.id,
		stripeCustomerId: customerId,
		email: emailKey,
		purchaseHoldEmails: purchaseHoldEmails(undefined, snapshot.email),
		ruleId: rule.id,
		ruleScopeType: rule.scopeType,
		ruleScopeKey: rule.scopeKey,
		interval: snapshot.interval,
		// The member's own price from Stripe, not the rule's. Two decimals
		// are guaranteed by the supported currencies.
		priceUsd: Number((snapshot.unitAmount / 100).toFixed(2)),
		currency: config.currency,
		status: snapshot.status,
		currentPeriodEnd: snapshot.currentPeriodEnd,
		paidThrough,
		cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
		endedAt: snapshot.endedAt,
		createdAt: nowIso,
		updatedAt: nowIso,
		...(snapshot.createdAt ? { membershipJoinedAt: snapshot.createdAt } : {}),
		importSource: "restrict-content-pro",
		importPaidThrough,
		...review,
		importedAt: nowIso,
		...(rehearsalBatchId ? { importBatchId: rehearsalBatchId, cancelAt: snapshot.cancelAt ?? null } : {}),
	};

	observeRecurringRevenue(record, null, snapshot);
	return { kind: "ready", record, existing: null };
}

/**
 * Record an approved subscription locally, then make its entitlement and reader identity.
 * A rehearsed adoption compares fresh Stripe terms with the row review before
 * the first write. If the subscription write already succeeded, finish its
 * entitlement and reader after retry without overwriting another batch's record.
 */
export async function adoptMembership(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	membership: ImportMember;
	rule: RuleRecord;
	now: Date;
	reviewed?: { batchId: string; row: ImportRowReview; appliedBy?: string; canWrite?: () => Promise<boolean> };
}): Promise<ItemOutcome> {
	const { repositories, config, membership, rule, now } = input;
	const subscriptionId = membership.subscriptionId;
	const customerId = membership.customerId;
	const emailKey = normalizeEmail(membership.email);
	if (!subscriptionId || !customerId || !emailKey) return { kind: "failed", reason: "invalid" };

	const fetched = await readImportSubscription(config, subscriptionId);
	if (fetched.kind !== "snapshot") return fetched;
	const inspected = await inspectAdoption({
		...input, snapshot: fetched.snapshot, rehearsalBatchId: input.reviewed?.batchId,
	});
	if (inspected.kind !== "ready") return inspected;

	const { record, existing } = inspected;
	const finishAdoption = (saved: SubscriptionRecord) => finishImportedAdoption(repositories, saved, config.subscriptionGraceDays, now);
	const finishExisting = async (saved: SubscriptionRecord): Promise<ItemOutcome> => {
		if (!identityMatches(saved, membership, rule)) {
			return { kind: "failed", reason: "identity_conflict" };
		}
		if (input.reviewed) {
			if (saved.importBatchId !== input.reviewed.batchId) return { kind: "skipped", reason: "already_linked" };
			if (input.reviewed.canWrite && !(await input.reviewed.canWrite())) return importWriteStopped();
			return finishAdoption(saved);
		}
		return reconcileAdopted({ repositories, config, subscriptionId, membership, rule, existing: saved, now });
	};
	if (existing) return finishExisting(existing);

	if (input.reviewed) {
		const reviewed = input.reviewed.row;
		const access = reviewedAdoptionAccess(record, config, now);
		if (reviewed.access !== access.access || reviewed.expiresAt !== access.expiresAt ||
			JSON.stringify(reviewed.billing) !== JSON.stringify(reviewedBilling(fetched.snapshot)) ||
			reviewed.reasons.includes("payment_review") !== !!record.canceledPaymentNeedsReview) {
			return { kind: "skipped", reason: "stripe_changed" };
		}
		if (input.reviewed.appliedBy) record.importAppliedBy = input.reviewed.appliedBy;
		if (input.reviewed.canWrite && !(await input.reviewed.canWrite())) return importWriteStopped();
	}

	if (await repositories.subscriptions.saveIfUnchanged(record, null)) return finishAdoption(record);
	const raced = await repositories.subscriptions.get(subscriptionId);
	return raced ? finishExisting(raced) : { kind: "retry" };
}

async function finishImportedAdoption(repositories: EmCashRepositories, record: SubscriptionRecord, graceDays: number, now: Date): Promise<ItemOutcome> {
	const nowIso = now.toISOString();
	const state = entitlementStateFor({ record, graceDays, now });
	await createImportedEntitlement({ repositories, record, state, nowIso });
	await repositories.readers.recordIdentity({ email: record.email!, stripeCustomerId: record.stripeCustomerId!, now });
	return adoptedOutcome(record, state.status === "active" && state.expiresAt > nowIso);
}

function importWriteStopped(): ItemOutcome {
	return { kind: "stop", message: "This apply request no longer holds the batch. Reload the Import page." };
}

export function reviewedBilling(snapshot: StripeSubscriptionSnapshot): ImportRowReview["billing"] {
	return {
		currency: snapshot.currency, unitAmount: snapshot.unitAmount, interval: snapshot.interval,
		intervalCount: snapshot.intervalCount, periodEnd: snapshot.currentPeriodEnd,
		cancelAt: snapshot.cancelAt ?? null, cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd, status: snapshot.status,
	};
}

export function reviewedAdoptionAccess(record: SubscriptionRecord, config: EmCashConfig, now: Date):
	Pick<ImportRowReview, "access" | "expiresAt"> {
	const state = entitlementStateFor({ record, graceDays: config.subscriptionGraceDays, now });
	if (state.status !== "active" || state.expiresAt <= now.toISOString()) {
		return { access: "tracked", expiresAt: null };
	}
	const access = record.status === "canceled" ? "prepaid" : record.status === "trialing" ? "trial" : "paid";
	return { access, expiresAt: state.expiresAt };
}

/**
 * Gives a membership with no Stripe subscription access by hand, until the
 * file's expiry. A new grant gets a fixed ID from the job and the
 * membership, so two tabs granting the same member at once make one grant.
 */
export async function grantImportedMembership(input: {
	repositories: EmCashRepositories;
	jobId: string;
	membership: ImportMember;
	rule: RuleRecord;
	actorId: string | null;
	now: Date;
	createOnly?: boolean;
	appliedBy?: string;
	graceDays?: number;
	canWrite?: () => Promise<boolean>;
}): Promise<ItemOutcome> {
	const result = await grantMembership({
		repositories: input.repositories,
		email: input.membership.email,
		ruleId: input.rule.id,
		endsOn: input.membership.expirationDate,
		note: `${IMPORT_NOTE_PREFIX} (membership ${input.membership.id}).`,
		grantedBy: input.actorId,
		id: `import-${input.jobId}-${input.membership.id}`,
		importBatchId: input.createOnly ? input.jobId : undefined,
		importAppliedBy: input.appliedBy,
		deferPlan: true,
		checkBeforeCreate: input.createOnly ? async (rule) => {
			if (rule.scopeType !== input.rule.scopeType || rule.scopeKey !== input.rule.scopeKey) return "stripe_changed";
			const coverage = await findImportCoverage({ repositories: input.repositories, email: input.membership.email,
				rule, now: input.now, graceDays: input.graceDays ?? 0 });
			if (coverage) return coverage.reason;
			return input.canWrite && !(await input.canWrite()) ? "batch_stopped" : null;
		} : undefined,
		now: input.now,
	});
	if (result.ok) return { kind: "granted", ...(result.record.importAppliedBy ? { appliedBy: result.record.importAppliedBy } : {}) };
	if (result.error === "batch_stopped") return importWriteStopped();
	if (result.error === "existing_paid_access" || result.error === "existing_billing" || result.error === "billing_ambiguous" || result.error === "stripe_changed") {
		return { kind: "skipped", reason: result.error };
	}
	if (result.error === GRANT_ALREADY_LIVE) return { kind: "skipped", reason: "existing_grant" };
	if (result.error === GRANT_END_PAST) return { kind: "skipped", reason: "ended" };
	return { kind: "failed", reason: "grant_refused" };
}

async function processItem(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	job: ImportJobRecord;
	item: ImportItem;
	rule: string;
	rules: Map<string, RuleRecord | null>;
	actorId: string | null;
	appliedBy?: string;
	canWrite?: () => Promise<boolean>;
	now: Date;
}): Promise<ItemOutcome> {
	const { item, job } = input;
	if (!input.rules.has(input.rule)) {
		input.rules.set(input.rule, await input.repositories.rules.get(input.rule));
	}
	const rule = input.rules.get(input.rule);
	if (!rule || !isPlanRule(rule)) return { kind: "failed", reason: "rule_missing" };
	const reviewed = item.row?.review;
	if (job.rehearsal && (reviewed?.rule?.id !== rule.id || reviewed.rule.scopeKey !== rule.scopeKey ||
		reviewed.rule.scopeType !== rule.scopeType)) return { kind: "skipped", reason: "stripe_changed" };
	if (item.action === "adopt") {
		return adoptMembership({
			repositories: input.repositories,
			config: input.config,
			membership: item,
			rule,
			now: input.now,
			reviewed: reviewed ? { batchId: job.id, row: reviewed, appliedBy: input.appliedBy, canWrite: input.canWrite } : undefined,
		});
	}
	return grantImportedMembership({
		repositories: input.repositories,
		jobId: job.id,
		membership: item,
		rule,
		actorId: input.actorId,
		now: input.now,
		createOnly: !!job.rehearsal,
		appliedBy: input.appliedBy,
		graceDays: input.config.subscriptionGraceDays,
		canWrite: input.canWrite,
	});
}

/**
 * The item after an outcome. A batch that stopped leaves the item pending
 * without counting a try: the fault was not the item's.
 */
function applyOutcome(item: ImportItem, outcome: ItemOutcome): ImportItem {
	switch (outcome.kind) {
		case "adopted":
		case "tracked":
		case "prepaid":
		case "granted":
			return { ...item, state: outcome.kind, reason: null, ...(outcome.appliedBy ? { appliedBy: outcome.appliedBy } : {}) };
		case "skipped":
		case "failed":
			return { ...item, state: outcome.kind, reason: outcome.reason };
		case "retry": {
			const attempts = item.attempts + 1;
			return attempts >= IMPORT_MAX_ATTEMPTS
				? { ...item, attempts, state: "failed", reason: "stripe_unavailable" }
				: { ...item, attempts };
		}
		case "stop":
			return item;
	}
}

export const IMPORT_DATA_MISSING =
	"The stored file data for this import is missing, so it cannot continue. Upload the file again.";
export const IMPORT_CHUNK_CONFLICT =
	"Another tab or request ran the same members at the same moment. Nothing was done twice: press \"Continue import\" to carry on.";

export interface BatchResult {
	job: ImportJobRecord | null;
	/** Members worked on: adoptions and grants tried, not counting skips of unmapped levels. */
	processed: number;
	/** Set when the batch stopped early for a reason the owner must fix. */
	stopped: string | null;
	/** True when another request wrote the chunk first, so this batch's results were not saved. */
	conflict: boolean;
}

/**
 * One admin action of the import.
 *
 * Reads the job and the chunk at its cursor (moving past chunks with
 * nothing pending), then works through up to `batchSize` pending members of
 * that one chunk in order. Members of a level set to "Do not import" are
 * marked skipped without a query and do not count against the batch. The
 * chunk is written back with compare-and-set; only if that write lands are
 * the chunk's totals recorded in the job. The cursor moves past a chunk
 * once it has nothing pending, so a chunk whose only pending members are
 * waiting for a retry holds the cursor, and is retried on each action until
 * each member is done or has failed IMPORT_MAX_ATTEMPTS times. When the
 * cursor passes the last chunk the job is finished.
 */
export async function runImportBatch(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	actorId?: string | null;
	now?: Date;
	batchSize?: number;
	jobId?: string;
}): Promise<BatchResult> {
	const { repositories } = input;
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const job = await repositories.imports.getJob();
	if (!job || job.state !== "running") return { job, processed: 0, stopped: null, conflict: false };
	if (input.jobId && job.id !== input.jobId) {
		return { job, processed: 0, stopped: "Reload the current import before continuing.", conflict: false };
	}
	const rehearsal = job.rehearsal;
	const approval = rehearsal?.approval;
	if (rehearsal?.abandoned) {
		return { job, processed: 0, stopped: "Continue abandonment for this batch.", conflict: false };
	}
	if (rehearsal && !input.actorId) {
		return { job, processed: 0, stopped: "Sign in as an administrator to apply this batch.", conflict: false };
	}
	if (rehearsal && (!approval || rehearsal.currency !== input.config.currency)) {
		return { job, processed: 0, stopped: "The review approval or site currency changed. Check this batch before continuing.", conflict: false };
	}
	if (rehearsal && !approval?.adoptRows) {
		return { job, processed: 0, stopped: "This approval predates individual row selection. Abandon remaining rows and run a new rehearsal.", conflict: false };
	}
	if (rehearsal && approval?.adopt) {
		const problem = await importAccountProblem(input.config, rehearsal.account);
		if (problem) return { job, processed: 0, stopped: problem, conflict: false };
	}
	const requestedBatchSize = batchSizeFor(input.batchSize, input.config);
	const batchSize = rehearsal ? rehearsalBatchSize(requestedBatchSize, "apply") : requestedBatchSize;
	const approvedGrants = new Set(approval?.grantRows);
	const approvedAdoptions = new Set(approval?.adoptRows);
	const resolvedAdoptions = new Set(approval?.resolvedAdoptionRows);
	const reviewedAt = rehearsal?.completedAt ? new Date(rehearsal.completedAt) : null;
	const token = rehearsal ? ulid() : null;
	let claimed = false;
	let checkpoint: NonNullable<typeof rehearsal>["applyWindow"];
	const canWrite = token ? async () => {
		const current = await repositories.imports.getJob();
		const window = current?.rehearsal?.applyWindow;
		return current?.id === job.id && current.state === "running" && !current.rehearsal?.abandoned &&
			window?.token === token && window.until - Date.now() > APPLY_WRITE_DRAIN_MS;
	} : undefined;

	const rules = new Map<string, RuleRecord | null>();
	const progress: Array<ImportChunkProgress & { index: number }> = [];
	let cursor = job.cursor;
	let processed = 0;
	let stopped: string | null = null;
	let conflict = false;

	try {
		while (cursor < job.chunkCount) {
			const stored = await repositories.imports.getChunk(job.id, cursor);
			if (!stored) {
				stopped = IMPORT_DATA_MISSING;
				break;
			}
			const { chunk, revision } = stored;
			if (!chunk.items.some((item) => item.state === "pending")) {
				// Done already, by another tab or a request that stopped before
				// updating the job. Record its totals and move on.
				progress.push({ index: cursor, version: chunk.version, totals: countChunk(chunk.items) });
				cursor += 1;
				continue;
			}
			const expiryHolds = new Map<number, ImportReason>();
			const items = chunk.items.map((item) => {
				const row = item.row;
				if (!reviewedAt || item.state !== "pending" || item.action !== "adopt" || !row?.review ||
					!approvedAdoptions.has(row.number)) return item;
				const review = reviewSourceExpiry(item, row.review, reviewedAt);
				// An earlier approval may have resolved a different exception using the longer expiry.
				const changed = approval?.checkedCancellationExpiry ? undefined : changedExpiryException(row.review, review);
				if (changed) expiryHolds.set(row.number, changed);
				else if (!resolvedAdoptions.has(row.number) && review.reasons.includes("expiry_unverified")) expiryHolds.set(row.number, "expiry_unverified");
				return { ...item, row: { ...row, review } };
			});
			const isApproved = (item: ImportItem) => {
				const number = item.row?.number ?? 0;
				return item.action === "adopt" ? approvedAdoptions.has(number) && !expiryHolds.has(number) : approvedGrants.has(number);
			};
			const priorWindow = rehearsal?.applyWindow;
			if (priorWindow?.chunk === cursor && priorWindow.positions.some((i) => expiryHolds.has(items[i]?.row?.number ?? 0))) {
				stopped = "An interrupted write used an earlier expiry review. Abandon remaining rows to reconcile completed work, then rehearse the pending rows.";
				break;
			}
			if (token && input.actorId) {
				// The journal precedes every side effect. An abandonment arriving while
				// Stripe reads are in flight fences their next local write.
				const positions = chunk.items.flatMap((item, position) => item.state === "pending" && isApproved(item) ? [position] : []).slice(0, batchSize);
				if (positions.length > 0) {
					const nowMs = Date.now();
					const actorId = input.actorId;
					const reserved = await repositories.imports.updateJob((current) => {
						if (current.id !== job.id || current.state !== "running" || !current.rehearsal || current.rehearsal.abandoned ||
							current.cursor > cursor || (current.chunks[cursor]?.version ?? 0) > chunk.version) return null;
						const previous = current.rehearsal.applyWindow;
						if (previous && previous.until > nowMs) return null;
						const retained = previous?.chunk === cursor ? previous.positions : [];
						return { ...current, rehearsal: { ...current.rehearsal,
							lastApply: { actorId, at: nowIso },
							applyWindow: { token, until: nowMs + APPLY_WINDOW_MS, chunk: cursor, positions: [...new Set([...retained, ...positions])] },
						} };
					});
					checkpoint = reserved?.rehearsal?.applyWindow;
					if (checkpoint?.token !== token) return { job: reserved, processed, stopped, conflict: true };
					claimed = true;
					const currentChunk = await repositories.imports.getChunk(job.id, cursor);
					if (currentChunk?.revision !== revision) return { job: reserved, processed, stopped, conflict: true };
				}
			}

			let budget = batchSize;
			let changed = false;
			for (let position = 0; position < items.length; position += 1) {
				const item = items[position]!;
				if (item.state !== "pending") continue;
				if (rehearsal) {
					const review = item.row?.review;
					const eligible = isAdoptionReview(review) || review?.access === "complimentary";
					const approved = isApproved(item);
					if (!eligible || !approved) {
						const reason = expiryHolds.get(item.row?.number ?? 0) ?? (eligible ? "access_unapproved" : review?.reasons[0] ?? "invalid");
						items[position] = applyOutcome(item, { kind: "skipped", reason });
						changed = true;
						continue;
					}
				}
				const mapped = job.mapping?.[String(item.levelId)];
				if (!mapped || mapped === DO_NOT_IMPORT) {
					items[position] = applyOutcome(item, { kind: "skipped", reason: "level_not_mapped" });
					changed = true;
					continue;
				}
				if (budget === 0 || stopped) continue;
				budget -= 1;
				let outcome: ItemOutcome;
				try {
					outcome = await processItem({
						repositories,
						config: input.config,
						job,
						item,
						rule: mapped,
						rules,
						actorId: approval?.actorId ?? input.actorId ?? null,
						appliedBy: rehearsal ? input.actorId ?? undefined : undefined,
						canWrite,
						now,
					});
				} catch {
					// Storage or an unexpected error. Counted as a try, like a
					// temporary Stripe error, so a lasting fault ends in `failed`.
					outcome = { kind: "retry" };
				}
				processed += 1;
				if (outcome.kind === "stop") {
					stopped = outcome.message;
					continue;
				}
				items[position] = applyOutcome(item, outcome);
				changed = true;
			}

			if (changed) {
				const next = { ...chunk, version: chunk.version + 1, items };
				if (await repositories.imports.saveChunkIfUnchanged(next, revision)) {
					if (checkpoint) checkpoint = { ...checkpoint, positions: checkpoint.positions.filter((position) => items[position]?.state === "pending") };
					const totals = countChunk(items);
					progress.push({ index: cursor, version: next.version, totals });
					if (totals.pending === 0) cursor += 1;
				} else {
					conflict = true;
				}
			}
			// One chunk with work per action.
			break;
		}

		const finishing = cursor >= job.chunkCount && !stopped;
		if (progress.length === 0 && cursor === job.cursor && !finishing) {
			return { job, processed, stopped, conflict };
		}
		const updated = await repositories.imports.updateJob((current) => {
			if (current.id !== job.id) return null;
			const chunks = current.chunks.map((entry) => ({ ...entry, totals: { ...entry.totals } }));
			for (const entry of progress) {
				const known = chunks[entry.index];
				// Only a later write replaces a chunk's totals, so a slow request
				// cannot put older totals back.
				if (!known || entry.version >= known.version) {
					chunks[entry.index] = { version: entry.version, totals: entry.totals };
				}
			}
			const nextCursor = Math.max(current.cursor, cursor);
			const next: ImportJobRecord = { ...current, chunks, cursor: nextCursor };
			if (claimed && next.rehearsal?.applyWindow?.token === token) {
				next.rehearsal = { ...next.rehearsal, applyWindow: checkpoint?.positions.length ? { ...checkpoint, until: 0 } : undefined };
			}
			next.totals = deriveTotals(next);
			if (nextCursor >= current.chunkCount && current.state === "running") {
				next.state = "finished";
				next.finishedAt = nowIso;
			}
			return next;
		});
		claimed = false;
		return { job: updated, processed, stopped, conflict };
	} finally {
		if (claimed) {
			await repositories.imports.updateJob((current) => {
				const window = current.rehearsal?.applyWindow;
				if (current.id !== job.id || !current.rehearsal || !window || window.token !== token) return null;
				return { ...current, rehearsal: { ...current.rehearsal, applyWindow: { ...window, until: 0 } } };
			});
		}
	}
}

async function recoverCheckpoint(input: {
	repositories: EmCashRepositories;
	job: ImportJobRecord;
	items: ImportItem[];
	positions: readonly number[];
	config: EmCashConfig;
	now: Date;
}): Promise<void> {
	const { repositories, job, items, positions, config, now } = input;
	const pending = positions.filter((position) => items[position]?.state === "pending");
	const grantIds = pending.flatMap((position) => items[position]!.action === "grant" ? [`import-${job.id}-${items[position]!.id}`] : []);
	const subscriptionIds = pending.flatMap((position) => items[position]?.subscriptionId ?? []);
	const [grants, subscriptions] = await Promise.all([
		repositories.entitlements.getMany(grantIds),
		repositories.subscriptions.getMany(subscriptionIds),
	]);
	for (const position of pending) {
		const item = items[position]!;
		const mappedPlan = job.mapping?.[String(item.levelId)];
		const grant = grants.get(`import-${job.id}-${item.id}`);
		if (grant?.source === "grant" && grant.importBatchId === job.id && grant.ruleId === mappedPlan &&
			grant.subjectId === memberSubjectId(item.email)) {
			items[position] = applyOutcome(item, { kind: "granted", appliedBy: grant.importAppliedBy });
			continue;
		}
		const subscription = item.subscriptionId ? subscriptions.get(item.subscriptionId) : undefined;
		if (subscription?.importBatchId === job.id && subscription.ruleId === mappedPlan &&
			subscription.email === item.email && subscription.stripeCustomerId === item.customerId) {
			const outcome = await finishImportedAdoption(repositories, subscription, config.subscriptionGraceDays, now);
			items[position] = applyOutcome(item, outcome);
		}
	}
}

/** Fence further writes, drain any writer, then account for local commits before skipping remaining rows. */
export async function abandonImport(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	jobId: unknown;
	actorId?: string | null;
	now: Date;
}): Promise<JobActionResult> {
	const { repositories, jobId, actorId, now } = input;
	if (typeof jobId !== "string" || !actorId) {
		return { ok: false, error: "Sign in as an administrator and reload the batch to abandon it." };
	}
	const at = now.toISOString();
	const job = await repositories.imports.updateJob((current) => {
		if (current.id !== jobId || current.state !== "running" || !current.rehearsal || current.rehearsal.abandoned) return null;
		return { ...current, rehearsal: { ...current.rehearsal, abandoned: { actorId, at } } };
	});
	if (!job || job.id !== jobId || !job.rehearsal?.abandoned) return { ok: false, error: "This batch has no apply in progress to abandon." };
	if (job.state === "finished") return { ok: true, message: "Remaining rows have been abandoned." };
	const window = job.rehearsal.applyWindow;
	if (window && window.until > Date.now()) {
		return { ok: true, message: "Abandonment requested. Continue abandonment after the in-flight apply request ends." };
	}

	const progress = [...job.chunks];
	let cursor = job.cursor;
	const stopAt = Math.min(cursor + 8, job.chunkCount);
	for (; cursor < stopAt; cursor += 1) {
		const stored = await repositories.imports.getChunk(job.id, cursor);
		if (!stored) {
			const summary = progress[cursor];
			if (summary) progress[cursor] = { ...summary, totals: { ...summary.totals,
				skipped: summary.totals.skipped + summary.totals.pending, pending: 0 } };
			continue;
		}
		const { chunk, revision } = stored;
		const items = [...chunk.items];
		const needsLegacyRecovery = cursor === job.cursor && !job.rehearsal.approval?.adoptRows;
		const positions = window?.chunk === cursor ? window.positions
			: needsLegacyRecovery ? items.map((_, position) => position) : [];
		if (positions.length) await recoverCheckpoint({ ...input, job, items, positions });
		const next = { ...chunk, version: chunk.version + 1,
			items: items.map((item) => item.state === "pending" ? applyOutcome(item, { kind: "skipped", reason: "abandoned" }) : item) };
		if (!(await repositories.imports.saveChunkIfUnchanged(next, revision))) {
			return { ok: true, message: "Another request updated progress. Continue abandonment to finish this batch." };
		}
		progress[cursor] = { version: next.version, totals: countChunk(next.items) };
	}
	const updated = await repositories.imports.updateJob((current) => {
		if (current.id !== job.id || current.state !== "running" || !current.rehearsal?.abandoned ||
			current.cursor > cursor) return null;
		const chunks = current.chunks.map((summary, index) => progress[index] && progress[index]!.version >= summary.version ? progress[index]! : summary);
		const finishing = cursor >= current.chunkCount;
		return { ...current, cursor, chunks, totals: deriveTotals({ ...current, chunks }),
			...(finishing ? { state: "finished", finishedAt: at, rehearsal: { ...current.rehearsal, applyWindow: undefined } } : {}) };
	});
	if (updated?.id === job.id && updated.state === "finished") {
		await repositories.imports.archiveAudit(updated);
		return { ok: true, message: "Remaining rows abandoned. Completed work was kept." };
	}
	return { ok: true, message: "Abandonment progress saved. Continue abandonment." };
}

/*
 * Check against Stripe.
 *
 * After the owner points Stripe's webhook at the new site, this runs the
 * ordinary sync over every adopted subscription, a batch at a time, and
 * reports how many were unchanged, changed, ended or could not be read.
 * The sync is the same one webhooks use, so a renewal paid since the import
 * is recorded once, as a renewal.
 *
 * It walks the subscription records the importer created (those with
 * `importSource` set), one storage page per action, not the stored file, so
 * it still works after the file data is deleted. Each action reads the job,
 * one page of up to `importBatchSize` records, syncs each, and writes the
 * job, then retries failed or skipped candidates from the stored file with
 * the same validation and owner mapping. Planned skips are never retried.
 * Without file data, outstanding candidates stay visible as unresolved.
 */

type CheckResult = "unchanged" | "changed" | "ended" | "unreadable";

/** Owner skips stay skipped. Failed manual grants need review, never an automatic retry. */
function unresolvedCandidate(item: ImportItem): boolean {
	return (item.state === "failed" || item.state === "skipped") && item.reason !== "level_not_mapped";
}

function sameState(left: SubscriptionRecord, right: SubscriptionRecord): boolean {
	return (
		left.status === right.status &&
		left.currentPeriodEnd === right.currentPeriodEnd &&
		left.paidThrough === right.paidThrough &&
		(left.cancelAt ?? null) === (right.cancelAt ?? null) &&
		left.cancelAtPeriodEnd === right.cancelAtPeriodEnd &&
		left.endedAt === right.endedAt
	);
}

async function checkOne(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	before: SubscriptionRecord;
	now: Date;
}): Promise<CheckResult> {
	let outcome: Awaited<ReturnType<typeof syncSubscription>>;
	try {
		outcome = await syncSubscription({
			repositories: input.repositories,
			config: input.config,
			subscriptionId: input.before.id,
			source: "reconcile",
			now: input.now,
		});
	} catch {
		return "unreadable";
	}
	if (outcome.status !== "synced") return "unreadable";
	const after = outcome.subscription;
	if (after.canceledPaymentNeedsReview) return "unreadable";
	if (LIVE_STATUSES.has(input.before.status) && !LIVE_STATUSES.has(after.status)) return "ended";
	return sameState(input.before, after) ? "unchanged" : "changed";
}

/**
 * Checks the next batch of adopted subscriptions against Stripe. Starts a
 * new check when none is in progress (or `restart` is set), otherwise
 * continues from where the last batch stopped.
 *
 * Two tabs can run batches at once, each from its own reading of the
 * check's progress. The progress is saved only if the stored check is still
 * the one this batch started from (same generation, same start): otherwise
 * another batch saved first, and this batch's cursor and counts are
 * discarded. The subscriptions it synced stay synced; only its tally is
 * lost, and the next batch carries on from the newer cursor.
 */
export async function runStripeCheckBatch(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	restart?: boolean;
	now?: Date;
	batchSize?: number;
}): Promise<ImportJobRecord | null> {
	const { repositories } = input;
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const job = await repositories.imports.getJob();
	if (!job || job.state !== "finished") return job;

	const startedFrom = job.check;
	const generation = (startedFrom?.generation ?? 0) + 1;
	const fresh = input.restart || !startedFrom || startedFrom.finishedAt !== null;
	const progress: ImportCheckProgress = fresh
		? {
				generation,
				startedAt: nowIso,
				finishedAt: null,
				cursor: null,
				unchanged: 0,
				changed: 0,
				ended: 0,
				unreadable: 0,
			}
		: { ...startedFrom, generation };

	let budget = batchSizeFor(input.batchSize, input.config);
	const chunkProgress: Array<ImportChunkProgress & { index: number }> = [];
	if (progress.candidateChunk === undefined) {
		const page = await repositories.subscriptions.listImported({ limit: budget, cursor: progress.cursor });
		for (const before of page.records) {
			progress[await checkOne({ repositories, config: input.config, before, now })] += 1;
			budget -= 1;
		}
		progress.cursor = page.cursor;
		if (page.cursor === null) {
			progress.candidateChunk = job.rehearsal ? job.chunkCount : 0;
			progress.candidateOffset = 0;
			progress.recovered = 0;
			progress.unresolved = 0;
		}
	}

	if (progress.candidateChunk !== undefined) {
		// Job summaries let us skip successful chunks without reading their email data.
		while (progress.candidateChunk < job.chunkCount) {
			const summary = job.chunks[progress.candidateChunk];
			if (summary && summary.totals.failed + summary.totals.skipped === 0) {
				progress.candidateChunk += 1;
				progress.candidateOffset = 0;
				continue;
			}
			if (job.itemsDeletedAt) {
				progress.candidatesUnavailable = true;
				progress.unresolved = (progress.unresolved ?? 0) + (summary?.totals.failed ?? 0) + (summary?.totals.skipped ?? 0);
				progress.candidateChunk += 1;
				continue;
			}
			if (budget <= 0) break;
			const stored = await repositories.imports.getChunk(job.id, progress.candidateChunk);
			if (!stored) {
				progress.candidatesUnavailable = true;
				progress.unresolved = (progress.unresolved ?? 0) + (summary?.totals.failed ?? 0) + (summary?.totals.skipped ?? 0);
				progress.candidateChunk += 1;
				progress.candidateOffset = 0;
				break;
			}
			const items = [...stored.chunk.items];
			const rules = new Map<string, RuleRecord | null>();
			let position = progress.candidateOffset ?? 0;
			let changed = false;
			for (; position < items.length; position += 1) {
				const item = items[position]!;
				if (!unresolvedCandidate(item)) continue;
				const mapped = job.mapping?.[String(item.levelId)];
				if (item.action !== "adopt" || !mapped || mapped === DO_NOT_IMPORT) {
					progress.unresolved = (progress.unresolved ?? 0) + 1;
					continue;
				}
				if (budget <= 0) break;
				budget -= 1;
				let outcome: ItemOutcome;
				try {
					outcome = await processItem({ repositories, config: input.config, job, item, rule: mapped, rules, actorId: null, now });
				} catch {
					outcome = { kind: "retry" };
				}
				items[position] = applyOutcome(item, outcome);
				changed = true;
				if (outcome.kind === "adopted" || outcome.kind === "tracked" || outcome.kind === "prepaid") {
					progress.recovered = (progress.recovered ?? 0) + 1;
				} else {
					progress.unresolved = (progress.unresolved ?? 0) + 1;
				}
				if (outcome.kind === "stop") {
					progress.unreadable += 1;
					position += 1;
					break;
				}
			}
			if (changed) {
				const next = { ...stored.chunk, version: stored.chunk.version + 1, items };
				// Another batch won: keep its chunk and progress; our writes are safe to retry.
				if (!(await repositories.imports.saveChunkIfUnchanged(next, stored.revision))) return repositories.imports.getJob();
				chunkProgress.push({ index: progress.candidateChunk, version: next.version, totals: countChunk(items) });
			} else {
				// Repair a job summary left behind when an earlier request saved the chunk then stopped.
				chunkProgress.push({ index: progress.candidateChunk, version: stored.chunk.version, totals: countChunk(items) });
			}
			if (position >= items.length) {
				progress.candidateChunk += 1;
				progress.candidateOffset = 0;
			} else {
				progress.candidateOffset = position;
			}
			// At most one chunk with exceptions per action, keeping storage work bounded.
			break;
		}
		if (progress.candidateChunk >= job.chunkCount) progress.finishedAt = nowIso;
	}

	return repositories.imports.updateJob((current) => {
		if (current.id !== job.id) return null;
		const chunks = [...current.chunks];
		for (const entry of chunkProgress) {
			if (entry.version >= (chunks[entry.index]?.version ?? 0)) {
				chunks[entry.index] = { version: entry.version, totals: entry.totals };
			}
		}
		const next = { ...current, chunks, check: sameCheck(current.check, startedFrom) ? progress : current.check };
		return { ...next, totals: deriveTotals(next) };
	});
}

/** Whether the stored check is still the one a batch read when it started. */
function sameCheck(stored: ImportCheckProgress | null, startedFrom: ImportCheckProgress | null): boolean {
	if (stored === null || startedFrom === null) return stored === startedFrom;
	return (
		(stored.generation ?? 0) === (startedFrom.generation ?? 0) &&
		stored.startedAt === startedFrom.startedAt &&
		stored.cursor === startedFrom.cursor &&
		stored.candidateChunk === startedFrom.candidateChunk &&
		stored.candidateOffset === startedFrom.candidateOffset &&
		stored.finishedAt === startedFrom.finishedAt
	);
}
