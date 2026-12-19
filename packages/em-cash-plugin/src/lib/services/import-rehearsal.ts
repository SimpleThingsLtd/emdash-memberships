import {
	classifyStripeReadError,
	retrieveImportStripeCustomer,
	type StripeSubscriptionSnapshot,
} from "../payments/stripe-subscriptions.js";
import { getCurrencyConfigurationError } from "../money.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { IMPORT_CHUNK_SIZE, type ImportItem, type ImportJobRecord, type ImportReason, type ImportRowReview, type ImportStripeAccount } from "../repositories/imports.js";
import type { EmCashConfig, RuleRecord } from "../types.js";
import { findLiveGrant, parseGrantEnd } from "./grants.js";
import { importAccountProblem, readImportAccount } from "./import-account.js";
import { findImportCoverage } from "./import-coverage.js";
import { STRIPE_CUSTOMER_ID_PATTERN } from "./import-format.js";
import { IMPORT_DATA_MISSING, inspectAdoption, readImportSubscription, reviewedAdoptionAccess, reviewedBilling } from "./import-runner.js";
import { changedExpiryException, DO_NOT_IMPORT, hasPendingStripeRead, IMPORT_APPROVAL_FORM, isAdoptionReview, mappableRules, needsAdoptionResolution, needsRenewalRecheck, readMapping, rehearsalBatchSize, reviewSourceExpiry } from "./import-plan.js";
import type { JobActionResult } from "./import-jobs.js";

async function readRows(repositories: EmCashRepositories, job: ImportJobRecord): Promise<ImportItem[] | null> {
	const items: ImportItem[] = [];
	for (let index = 0; index < job.chunkCount; index += 1) {
		const stored = await repositories.imports.getChunk(job.id, index);
		if (!stored) return null;
		items.push(...stored.chunk.items);
	}
	return items;
}

function rowConflicts(items: ImportItem[], mapping: Record<string, string>) {
	const conflicts = new Set<number>();
	const conflictingAdoptions: number[] = [];
	const sources = new Map<string, number>();
	const subscriptions = new Map<string, number>();
	const customers = new Map<string, { email: string; rows: number[]; conflict: boolean }>();
	const access = new Map<string, ImportItem[]>();
	for (const item of items) {
		const row = item.row!;
		for (const [key, seen] of [[row.sourceId, sources], [item.subscriptionId, subscriptions]] as const) {
			if (!key) continue;
			const first = seen.get(key);
			if (first === undefined) seen.set(key, row.number);
			else {
				conflicts.add(first);
				conflicts.add(row.number);
			}
		}

		const mapped = mapping[String(item.levelId)];
		if (item.email && mapped && mapped !== DO_NOT_IMPORT) {
			const key = JSON.stringify([item.email, mapped]);
			const matching = access.get(key) ?? [];
			matching.push(item);
			access.set(key, matching);
		}
		if (item.customerId && item.email) {
			const customer = customers.get(item.customerId) ?? { email: item.email, rows: [], conflict: false };
			customer.rows.push(row.number);
			customer.conflict ||= customer.email !== item.email;
			customers.set(item.customerId, customer);
		}
	}
	for (const customer of customers.values()) {
		if (customer.conflict) for (const row of customer.rows) conflicts.add(row);
	}
	for (const matching of access.values()) {
		const grants = matching.filter((item) => item.action === "grant");
		const adoptions = matching.filter((item) => item.action === "adopt");
		if (new Set(adoptions.map((item) => item.subscriptionId)).size > 1) {
			conflictingAdoptions.push(...adoptions.map((item) => item.row!.number));
		}
		if (grants.length > 1 || matching.some((item) => item.subscriptionId || item.customerId)) {
			for (const item of grants) conflicts.add(item.row!.number);
		}
	}
	return { duplicateRows: [...conflicts], conflictingAdoptions };
}

export async function startRehearsal(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	values?: Record<string, unknown>;
}): Promise<JobActionResult> {
	const { repositories, config } = input;
	const job = await repositories.imports.getJob();
	if (!job?.rehearsal || job.state !== "uploaded" || !job.storedAt || job.removing || job.id !== input.values?.batch_id) {
		return { ok: false, error: "Open the current upload and review its plan mapping." };
	}
	if (job.mapping) return { ok: false, error: "The dry run has already started for this mapping." };
	const currencyError = getCurrencyConfigurationError(config);
	if (currencyError) return { ok: false, error: currencyError };
	if (job.rehearsal.currency !== config.currency) return { ok: false, error: "The site currency changed. Upload the file again." };
	const rules = await repositories.rules.listByModel("subscription");
	const mapping = readMapping({ levels: job.levels, rules, values: input.values, allowAllSkipped: true });
	if (!mapping.ok) return mapping;
	const items = await readRows(repositories, job);
	if (!items) return { ok: false, error: IMPORT_DATA_MISSING };
	const conflicts = rowConflicts(items, mapping.mapping);
	const lookup = job.rehearsal.usesStripe ? await readImportAccount(config) : null;
	if (lookup?.kind === "retry") return { ok: false, error: "Stripe account verification is temporarily unavailable. Start the dry run again." };
	const account = lookup?.kind === "verified" ? lookup.account : null;

	const started = await repositories.imports.updateJob((current) => {
		if (current.id !== job.id || current.mapping || current.removing || current.state !== "uploaded" || !current.rehearsal) return null;
		return { ...current, mapping: mapping.mapping, rehearsal: { ...current.rehearsal, account, ...conflicts } };
	});
	if (started?.id !== job.id || JSON.stringify(started.mapping) !== JSON.stringify(mapping.mapping)) {
		return { ok: false, error: "The current upload or mapping changed. Reload the Import page." };
	}
	return { ok: true, message: "Dry run started." };
}

async function reviewStripe(input: {
	config: EmCashConfig;
	item: ImportItem;
	account: ImportStripeAccount | null;
	review: ImportRowReview;
}): Promise<StripeSubscriptionSnapshot | null> {
	const { config, item, account, review } = input;
	if (!item.subscriptionId && !item.customerId) return null;
	if (!account) {
		review.reasons.push("stripe_account_unavailable");
		return null;
	}
	if (item.subscriptionId) {
		const result = await readImportSubscription(config, item.subscriptionId);
		if (result.kind !== "snapshot") {
			review.reasons.push(result.kind === "failed" ? result.reason :
				result.kind === "retry" ? "stripe_unavailable" : "stripe_account_unavailable");
			return null;
		}
		const { snapshot } = result;
		if (snapshot.id !== item.subscriptionId) {
			review.reasons.push("stripe_id_mismatch");
			return null;
		}
		review.matchedSubscriptionId = snapshot.id;
		review.matchedCustomerId = STRIPE_CUSTOMER_ID_PATTERN.test(snapshot.customerId ?? "") ? snapshot.customerId : null;
		review.billing = reviewedBilling(snapshot);
		if (item.customerId && snapshot.customerId !== item.customerId) review.reasons.push("customer_mismatch");
		if (snapshot.currency !== config.currency) review.reasons.push("currency_mismatch");
		return snapshot;
	}

	try {
		review.matchedCustomerId = await retrieveImportStripeCustomer(config, item.customerId!);
		if (!review.matchedCustomerId) review.reasons.push("stripe_not_found");
	} catch (error) {
		const failure = classifyStripeReadError(error);
		const reason = { not_found: "stripe_not_found", temporary: "stripe_unavailable", unauthorized: "stripe_account_unavailable", other: "stripe_error" } as const;
		review.reasons.push(reason[failure]);
	}
	return null;
}

async function reviewRow(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	job: ImportJobRecord;
	item: ImportItem;
	rules: ReadonlyMap<string, RuleRecord>;
	duplicates: ReadonlySet<number>;
	conflictingAdoptions: ReadonlySet<number>;
	now: Date;
}): Promise<ImportRowReview> {
	const { repositories, config, job, item, rules, duplicates, now } = input;
	const row = item.row!;
	const mapped = job.mapping?.[String(item.levelId)];
	const rule = mapped ? rules.get(mapped) : null;
	const reasons: ImportReason[] = [];
	const review: ImportRowReview = {
		access: "none", expiresAt: null, rule: rule ? { id: rule.id, name: rule.name, scopeType: rule.scopeType, scopeKey: rule.scopeKey } : null,
		matchedCustomerId: null, matchedSubscriptionId: null, billing: null, reasons,
	};
	if (item.reason) reasons.push(item.reason);
	if (duplicates.has(row.number)) reasons.push("duplicate_row");
	if (mapped === DO_NOT_IMPORT) reasons.push("level_not_mapped");
	else if (!rule) reasons.push("rule_missing");

	const currencies = [job.source.currency, row.currency];
	if (currencies.some((currency) => currency && currency.toLowerCase() !== config.currency)) reasons.push("currency_mismatch");
	const snapshot = await reviewStripe({ config, item, account: job.rehearsal!.account, review });
	review.reasons = [...new Set(reasons)];
	const blocked = review.reasons.length > 0;
	if (input.conflictingAdoptions.has(row.number)) review.reasons.push("multiple_subscriptions");
	if (blocked || !rule) return review;

	if (item.action === "grant") {
		const coverage = await findImportCoverage({ repositories, email: item.email, rule, now, graceDays: config.subscriptionGraceDays });
		if (coverage) {
			const { subscription } = coverage;
			return { ...review, access: "existing", expiresAt: coverage.expiresAt, reasons: [coverage.reason],
				existingSubscriptionId: subscription?.id };
		}
		const existing = await findLiveGrant({ repositories, email: item.email, ruleId: rule.id, now });
		if (existing) return { ...review, access: "existing", expiresAt: existing.expiresAt, reasons: ["existing_grant"] };
		const end = parseGrantEnd(item.expirationDate, now);
		if (!end.ok) return { ...review, reasons: ["ended"] };
		return { ...review, access: "complimentary", expiresAt: end.expiresAt, reasons: ["grant_approval_required"] };
	}
	if (item.action !== "adopt" || !snapshot) return review;

	const inspected = await inspectAdoption({ repositories, config, membership: item, rule, snapshot, now, rehearsalBatchId: job.id });
	if (inspected.kind !== "ready") return { ...review, reasons: [...review.reasons, inspected.reason],
		existingSubscriptionId: inspected.existingSubscriptionId };
	const access = reviewedAdoptionAccess(inspected.record, config, now);
	// A verified period may already have ended while its renewal is in grace.
	review.verifiedStripeThrough = inspected.record.paidThrough;
	review.renewalGraceDays = config.subscriptionGraceDays;
	const checked = reviewSourceExpiry(item, { ...review, ...access }, now);
	if (inspected.existing) return { ...checked, access: "existing", reasons: [...checked.reasons, "already_linked"] };
	if (inspected.record.canceledPaymentNeedsReview) checked.reasons.push("payment_review");
	else if (access.access === "tracked") checked.reasons.push("no_paid_period");
	return checked;
}

/** Reopen the saved mapping to check a failed Stripe read or an older renewal projection. */
export async function retrySavedStripeRead(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	jobId: unknown;
	row: unknown;
	now: Date;
}): Promise<JobActionResult> {
	const { repositories, row } = input;
	const job = await repositories.imports.getJob();
	const completedAt = job?.rehearsal?.completedAt;
	if (!job || !completedAt || job.id !== input.jobId || job.state !== "uploaded" || job.removing ||
		typeof row !== "number" || !Number.isSafeInteger(row) || row < 1 || row > job.counts.memberships) {
		return { ok: false, error: "Open the saved row review to retry an unreadable row." };
	}
	const cursor = Math.floor((row - 1) / IMPORT_CHUNK_SIZE);
	const stored = await repositories.imports.getChunk(job.id, cursor);
	const item = stored?.chunk.items[(row - 1) % IMPORT_CHUNK_SIZE];
	if (!item || !(hasPendingStripeRead(item) || needsRenewalRecheck(item.row?.review))) return { ok: false, error: "This saved row has already been reviewed." };
	const refreshRenewals = needsRenewalRecheck(item.row?.review) || job.rehearsal?.approvalFormId;
	const approvalFormId = refreshRenewals ? `${IMPORT_APPROVAL_FORM}-${crypto.randomUUID()}` : undefined;
	const reopened = await repositories.imports.updateJob((current) => {
		if (current.id !== job.id || current.state !== "uploaded" || current.removing ||
			!current.rehearsal || current.rehearsal.completedAt !== completedAt ||
			current.rehearsal.approvalFormId !== job.rehearsal?.approvalFormId) return null;
		return { ...current, rehearsal: { ...current.rehearsal, cursor, completedAt: null, approvalFormId } };
	});
	if (reopened?.id !== job.id || reopened.state !== "uploaded" || reopened.rehearsal?.completedAt !== null ||
		reopened.rehearsal.approvalFormId !== approvalFormId) {
		return { ok: false, error: "The saved review changed. Open the current import before retrying." };
	}
	return runRehearsalBatch(input);
}

/** Check one bounded batch. This writes only the rehearsal job and its uploaded row data. */
export async function runRehearsalBatch(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	jobId: unknown;
	now: Date;
	holdUnreadable?: { chunk: number; version: number };
}): Promise<JobActionResult> {
	const { repositories, config, now } = input;
	const job = await repositories.imports.getJob();
	const rehearsal = job?.rehearsal;
	if (!job || job.id !== input.jobId || !rehearsal || !job.mapping || job.removing || job.state !== "uploaded") {
		return { ok: false, error: "Start the dry run for the current upload first." };
	}
	if (!rehearsal.conflictingAdoptions) return { ok: false, error: "Upload the source again to check plan collisions and expiry gaps." };
	if (rehearsal.completedAt) return { ok: true, message: "Dry run complete. Review the rows before applying." };
	if (config.currency !== rehearsal.currency) return { ok: false, error: "The site currency changed. Upload the file again." };
	if (rehearsal.account) {
		const problem = await importAccountProblem(config, rehearsal.account);
		if (problem) return { ok: false, error: problem };
	}
	let cursor = rehearsal.cursor;
	let awaitingStripe = false;
	if (cursor < job.chunkCount) {
		const stored = await repositories.imports.getChunk(job.id, cursor);
		if (!stored) return { ok: false, error: IMPORT_DATA_MISSING };
		if (input.holdUnreadable && (input.holdUnreadable.chunk !== cursor || input.holdUnreadable.version !== stored.chunk.version)) {
			return { ok: false, error: "The unreadable rows changed. Review the current batch before holding any rows out." };
		}
		const rules = new Map(mappableRules(await repositories.rules.listByModel("subscription")).map((rule) => [rule.id, rule]));
		const duplicates = new Set(rehearsal.duplicateRows);
		const conflictingAdoptions = new Set(rehearsal.conflictingAdoptions);
		let budget = rehearsalBatchSize(config.importBatchSize, "review");
		let changed = false;
		const items = [...stored.chunk.items];
		const needsReview = (item: ImportItem) => !item.row?.review ||
			Boolean(rehearsal.approvalFormId && needsRenewalRecheck(item.row.review));
		for (const [index, item] of items.entries()) {
			const row = item.row!;
			const retry = hasPendingStripeRead(item);
			if (retry && input.holdUnreadable) {
				items[index] = { ...item, row: { ...row, retryStripeRead: false } };
				changed = true;
				continue;
			}
			if ((!needsReview(item) && !retry) || budget <= 0) continue;
			const review = await reviewRow({ ...input, job, item, rules, duplicates, conflictingAdoptions });
			const retryStripeRead = review.reasons.includes("stripe_unavailable");
			items[index] = { ...item, row: { ...row, review, retryStripeRead } };
			budget -= 1;
			changed = true;
		}
		if (changed && !(await repositories.imports.saveChunkIfUnchanged(
			{ ...stored.chunk, version: stored.chunk.version + 1, items }, stored.revision,
		))) return { ok: true, message: "Another request reviewed this batch. Continue the dry run." };
		awaitingStripe = items.some(hasPendingStripeRead);
		if (!awaitingStripe && !items.some(needsReview)) cursor += 1;
	}
	const completedAt = cursor >= job.chunkCount ? now.toISOString() : null;
	if (cursor !== rehearsal.cursor || completedAt) {
		await repositories.imports.updateJob((current) => {
			if (current.id !== job.id || current.state !== "uploaded" || current.removing || !current.rehearsal ||
				current.rehearsal.cursor > cursor || current.rehearsal.completedAt) return null;
			return { ...current, rehearsal: { ...current.rehearsal, cursor, completedAt } };
		});
	}
	if (awaitingStripe) return { ok: false, error: "A Stripe read was temporarily unavailable. Continue the dry run to retry, or hold the unreadable rows out." };
	return { ok: true, message: completedAt ? "Dry run complete. Review the rows before applying." : "Batch checked. Continue the dry run." };
}

function selectedRows(value: unknown): number[] | null {
	const rowText = typeof value === "string" ? value.trim() : "";
	if (rowText.length > 30_000 || (rowText && !/^\d+(?:[,\s]+\d+)*$/.test(rowText))) return null;
	return rowText ? [...new Set(rowText.split(/[,\s]+/).map(Number))].sort((left, right) => left - right) : [];
}

export async function approveRehearsal(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	values?: Record<string, unknown>;
	formId?: string;
	actorId?: string | null;
	now: Date;
}): Promise<JobActionResult> {
	const { repositories, config, actorId, values, now } = input;
	if (!actorId) return { ok: false, error: "Sign in as an administrator to approve this import." };
	const job = await repositories.imports.getJob();
	const rehearsal = job?.rehearsal;
	if (!job || job.id !== values?.batch_id || job.state !== "uploaded" || job.removing || !rehearsal?.completedAt) {
		return { ok: false, error: "Complete and review the dry run for this batch before applying." };
	}
	if (!rehearsal.conflictingAdoptions) return { ok: false, error: "Upload the source again to check plan collisions and expiry gaps." };
	if (config.currency !== rehearsal.currency) return { ok: false, error: "The site currency changed. Run a new rehearsal." };
	if (rehearsal.approvalFormId && input.formId !== rehearsal.approvalFormId) {
		return { ok: false, error: "The saved review changed. Check the refreshed rows and use the current approval form." };
	}
	const grantRows = selectedRows(values.grant_rows);
	const excludeRows = selectedRows(values.exclude_adoption_rows);
	const resolveRows = selectedRows(values.resolve_adoption_rows);
	if (!grantRows || !excludeRows || !resolveRows) {
		return { ok: false, error: "Enter row numbers separated by commas or spaces." };
	}
	const storedItems = await readRows(repositories, job);
	if (!storedItems || storedItems.some((item) => !item.row?.review || item.row.retryStripeRead)) return { ok: false, error: IMPORT_DATA_MISSING };
	const reviewedAt = new Date(rehearsal.completedAt);
	const items = storedItems.map((item) => ({
		...item, row: { ...item.row!, review: reviewSourceExpiry(item, item.row!.review!, reviewedAt) },
	}));
	const byRow = new Map(items.map((item) => [item.row!.number, item]));
	const excluded = new Set(excludeRows);
	const resolved = new Set(resolveRows);
	if (input.formId !== (rehearsal.approvalFormId ?? IMPORT_APPROVAL_FORM) && storedItems.some((item, index) => {
		const row = item.row!;
		return resolved.has(row.number) && changedExpiryException(row.review!, items[index]!.row.review);
	})) {
		return { ok: false, error: "The scheduled cancellation changed the expiry shown for a selected row. Review the corrected dates and submit the updated form." };
	}
	if (grantRows.some((row) => byRow.get(row)?.row?.review?.access !== "complimentary")) {
		return { ok: false, error: "Every approved grant row must have proposed complimentary access in the dry run." };
	}
	if (excludeRows.some((row) => !isAdoptionReview(byRow.get(row)?.row?.review))) {
		return { ok: false, error: "Each excluded row must be a reviewed Stripe adoption." };
	}
	if (resolveRows.some((row) => {
		const review = byRow.get(row)?.row?.review;
		return excluded.has(row) || !isAdoptionReview(review) || !needsAdoptionResolution(review);
	})) {
		return { ok: false, error: "Explicitly resolve only eligible held adoptions that you have verified and are not excluding." };
	}
	const adoptRows: number[] = [];
	const plans = new Set<string>();
	for (const item of items) {
		const { number, review } = item.row!;
		if (!isAdoptionReview(review) || excluded.has(number)) continue;
		if (needsRenewalRecheck(review) && (values.adopt === true || resolved.has(number))) {
			return { ok: false, error: `Recheck the saved renewal dates for row ${number}, or exclude that row before approving.` };
		}
		if (!resolved.has(number) && (values.adopt !== true || needsAdoptionResolution(review))) continue;
		const key = JSON.stringify([item.email, review?.rule?.id]);
		if (plans.has(key)) return { ok: false, error: "Choose only one subscription for each member and mapped plan." };
		plans.add(key);
		adoptRows.push(number);
	}
	const adopt = adoptRows.length > 0;
	const noAccess = values.finish_without_access === true;
	if (noAccess && (adopt || grantRows.length)) {
		return { ok: false, error: "Clear the selected approvals to finish with all rows held out." };
	}
	if (!adopt && !grantRows.length && !noAccess) {
		return { ok: false, error: "Select reviewed rows or confirm that all rows should be held out." };
	}
	if (adopt) {
		const problem = await importAccountProblem(config, rehearsal.account);
		if (problem) return { ok: false, error: problem };
	}

	const at = now.toISOString();
	const approval = { actorId, at, adopt, adoptRows, resolvedAdoptionRows: resolveRows, checkedCancellationExpiry: true, grantRows };
	const approved = await repositories.imports.updateJob((current) => {
		if (current.id !== job.id || current.state !== "uploaded" || current.removing ||
			!current.rehearsal || current.rehearsal.completedAt !== rehearsal.completedAt ||
			current.rehearsal.approvalFormId !== rehearsal.approvalFormId) return null;
		return { ...current, state: "running", startedAt: at,
			rehearsal: { ...current.rehearsal, approval } };
	});
	if (approved?.id !== job.id || approved.state !== "running" ||
		JSON.stringify(approved.rehearsal?.approval) !== JSON.stringify(approval)) {
		return { ok: false, error: "The current import changed. Reload the Import page." };
	}
	return { ok: true, message: "Reviewed rows approved for apply." };
}
