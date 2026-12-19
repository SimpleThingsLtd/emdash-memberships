import { ulid } from "emdash";

import { getStripeSecretKeyConfigurationError } from "../payments/stripe.js";
import type { EmCashRepositories } from "../repositories/index.js";
import {
	countChunk,
	deriveTotals,
	IMPORT_CHUNK_SIZE,
	type ImportChunkRecord,
	type ImportItem,
	type ImportJobRecord,
} from "../repositories/imports.js";
import type { EmCashConfig } from "../types.js";
import { readRehearsalSource } from "./import-columns.js";
import { parseRcpExport, STRIPE_CUSTOMER_ID_PATTERN, STRIPE_SUBSCRIPTION_ID_PATTERN } from "./import-format.js";
import { buildImportPreview, planFile, readMapping, toImportItem } from "./import-plan.js";

/*
 * The import job's life: upload a file, start it with a level-to-rule
 * mapping, and afterwards delete the file data or discard an upload that
 * was never started. Running the batches is in `import-runner.ts`.
 *
 * Only the `admin` route reaches these functions. EmDash authenticates it.
 */

export type JobActionResult = { ok: true; message: string } | { ok: false; error: string };

/** Rehearsal row limit, including exclusions. At most 25 chunks of 200 rows. */
export const IMPORT_MAX_IMPORTABLE = 5000;

export const IMPORT_REPLACE_NEEDS_CONFIRM =
	"An import is already under way and has not finished. Tick \"Replace the unfinished import\" to replace it with this file.";
export const IMPORT_NO_JOB = "There is no import file. Upload one first.";
export const IMPORT_STORE_FAILED =
	"The file could not be saved, so nothing was imported and nothing changed. Try again. If it keeps failing, the site's database may be busy or full.";
export const IMPORT_NOT_STORED =
	"This upload was not saved completely, so it cannot be started. Discard it and upload the file again.";

export function stripeConfigured(config: Pick<EmCashConfig, "stripeSecretKey">): boolean {
	return getStripeSecretKeyConfigurationError(config.stripeSecretKey) === null;
}

export function tooManyToImportMessage(count: number): string {
	return `The file has ${count.toLocaleString("en-US")} memberships to import. The importer takes at most ${IMPORT_MAX_IMPORTABLE.toLocaleString("en-US")} in one upload. Export the levels in two or more files and import them one after another.`;
}

/** Fence approval before deleting row data. Keep the job around if cleanup stops. */
async function removeJob(repositories: EmCashRepositories, job: ImportJobRecord): Promise<boolean> {
	if (job.rehearsal) {
		const removing = await repositories.imports.updateJob((current) => {
			if (current.id !== job.id || current.state !== job.state || current.state === "running" || current.removing) return null;
			return { ...current, removing: true };
		});
		if (removing?.id !== job.id || !removing.removing) return false;
	}
	if (job.rehearsal && job.state === "finished") await repositories.imports.archiveAudit(job);
	await repositories.imports.deleteChunks(job.id, job.chunkCount);
	await repositories.imports.deleteJob(job.id);
	return true;
}

/**
 * Reads and plans an export file and stores it as the one import job.
 * Nothing is imported yet; the owner sees the preview next.
 *
 * Rehearsals keep every row for review, IMPORT_CHUNK_SIZE to a chunk.
 * The legacy format kept only adoption and grant candidates.
 *
 * Replacing a job that has not finished needs `replace: true`. The earlier
 * job's chunks are deleted, because they hold members' email addresses.
 *
 * The job is written first, saying how many chunks it will have and that
 * they are not all stored yet; then the chunks; then the job is marked
 * stored. A job not marked stored cannot be started. If a chunk cannot be
 * written, what was written is removed and the owner gets a plain message.
 * If even that fails, or the request is cut off, the job stays unstored and
 * "Discard this file" (or the next upload) removes it and its chunks.
 */
export async function uploadExport(input: {
	repositories: EmCashRepositories;
	text: unknown;
	replace?: unknown;
	uploadedBy?: string | null;
	now?: Date;
	rehearsal?: { currency: string; values?: Record<string, unknown> };
}): Promise<JobActionResult> {
	const { repositories } = input;
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const rehearsal = input.rehearsal;
	const source = rehearsal ? readRehearsalSource({
		text: input.text, format: rehearsal.values?.format, values: rehearsal.values, maxRows: IMPORT_MAX_IMPORTABLE,
	}) : null;
	const parsed = source ?? parseRcpExport(input.text);
	if (!parsed.ok) return parsed;
	const file = parsed.file;
	if (source?.ok && file.memberships.length > IMPORT_MAX_IMPORTABLE) {
		return { ok: false, error: `The rehearsal takes up to ${IMPORT_MAX_IMPORTABLE.toLocaleString("en-US")} rows per file. Split the export and upload each part separately.` };
	}

	const plan = planFile(file, now, !!source);
	const items: ImportItem[] = [];
	for (const [index, { membership, plan: decided }] of plan.plans.entries()) {
		if (!source?.ok) {
			if (decided.action !== "skip") items.push(toImportItem(membership, decided.action));
			continue;
		}
		const row = source.rows[index]!;
		let reason = row.invalid ? "row_invalid" as const : decided.reason;
		if (!reason && decided.action === "grant") {
			if (!membership.gateway && membership.autoRenew === null) reason = "billing_unverified";
			else if (!row.expiryKnown) reason = "expiry_unverified";
		}
		items.push({
			...toImportItem(membership, "adopt"),
			action: reason ? "skip" : decided.action,
			customerId: STRIPE_CUSTOMER_ID_PATTERN.test(membership.gatewayCustomerId ?? "") ? membership.gatewayCustomerId : null,
			subscriptionId: STRIPE_SUBSCRIPTION_ID_PATTERN.test(membership.gatewaySubscriptionId ?? "") ? membership.gatewaySubscriptionId : null,
			reason,
			row: { number: index + 1, sourceId: row.sourceId, status: membership.status, currency: membership.currency ?? file.source.currency,
				sourceBilling: {
					gateway: membership.gateway, amount: membership.recurringAmount, autoRenew: membership.autoRenew,
					currency: membership.currency ?? file.source.currency, lastRenewedAt: membership.renewedDate,
				},
				...(row.expiryKnown && !membership.expirationDate ? { explicitNoEnd: true } : {}) },
		});
	}
	if (items.length > IMPORT_MAX_IMPORTABLE) {
		return { ok: false, error: tooManyToImportMessage(items.length) };
	}

	const existing = await repositories.imports.getJob();
	if (existing?.rehearsal && existing.state === "running") {
		return { ok: false, error: "Finish applying this import before replacing its file." };
	}
	if (existing && existing.state !== "finished" && input.replace !== true) {
		return { ok: false, error: IMPORT_REPLACE_NEEDS_CONFIRM };
	}
	if (existing && !(await removeJob(repositories, existing))) {
		return { ok: false, error: "The current import changed. Reload the Import page." };
	}

	const jobId = ulid();
	const chunks: ImportChunkRecord[] = [];
	for (let start = 0; start < items.length; start += IMPORT_CHUNK_SIZE) {
		chunks.push({
			jobId,
			index: chunks.length,
			version: 0,
			items: items.slice(start, start + IMPORT_CHUNK_SIZE),
		});
	}
	const job: ImportJobRecord = {
		id: jobId,
		uploadedAt: nowIso,
		uploadedBy: input.uploadedBy ?? null,
		exportedAt: file.exportedAt,
		source: {
			pluginVersion: file.source.pluginVersion,
			wordpressVersion: file.source.wordpressVersion,
			siteUrl: file.source.siteUrl,
			currency: file.source.currency,
		},
		counts: {
			levels: file.counts.levels,
			memberships: file.counts.memberships,
			membershipsByStatus: file.counts.membershipsByStatus ?? {},
			membershipsWithoutEmail: file.counts.membershipsWithoutEmail,
			entriesWithRestrictShortcode: file.counts.entriesWithRestrictShortcode,
		},
		levels: plan.levels,
		plannedSkips: rehearsal ? {} : plan.plannedSkips,
		restrictions: plan.restrictions,
		mapping: null,
		state: "uploaded",
		storedAt: null,
		chunkCount: chunks.length,
		cursor: 0,
		chunks: chunks.map((chunk) => ({ version: 0, totals: countChunk(chunk.items) })),
		startedAt: null,
		finishedAt: null,
		totals: { pending: 0, adopted: 0, granted: 0, skipped: 0, failed: 0 },
		itemsDeletedAt: null,
		check: null,
		...(rehearsal && source?.ok ? { rehearsal: {
			columns: source.columns,
			usesStripe: items.some((item) => item.customerId || item.subscriptionId),
			currency: rehearsal.currency,
			account: null,
			cursor: 0,
			duplicateRows: [],
			completedAt: null,
			approval: null,
		} } : {}),
	};
	job.totals = deriveTotals(job);

	const revision = await repositories.imports.createJob(job);
	if (!revision) {
		return {
			ok: false,
			error: "Another upload finished at the same moment. Reload the page and try again.",
		};
	}

	let stored: boolean;
	try {
		stored = true;
		for (const chunk of chunks) {
			// False when a row with its ID exists. EmDash throws for a value over 1 MiB.
			if (!(await repositories.imports.createChunk(chunk))) {
				stored = false;
				break;
			}
		}
		// False when another request replaced or discarded the job meanwhile.
		if (stored) {
			stored = await repositories.imports.saveJobIfUnchanged({ ...job, storedAt: nowIso }, revision);
		}
	} catch {
		stored = false;
	}
	if (!stored) {
		try {
			if (!(await removeJob(repositories, job))) {
				const current = await repositories.imports.getJob();
				if (current?.id !== job.id) await repositories.imports.deleteChunks(job.id, job.chunkCount);
			}
		} catch {
			// The job stays unstored: it cannot be started, and discarding it
			// (or the next upload) removes it and its chunks.
		}
		return { ok: false, error: IMPORT_STORE_FAILED };
	}
	return { ok: true, message: rehearsal ? "File read. Map the plans and run the dry run." : "File read. Nothing has changed yet: check the preview, then start the import." };
}

/**
 * Starts an uploaded import with the owner's choice of rule for each level.
 * The preview's checks run again here, so a blocker the page showed cannot
 * be skipped by sending the form anyway. Members of a level set to "Do not
 * import" stay stored and are skipped by the runner without a Stripe call.
 */
export async function startImport(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	values: Record<string, unknown> | undefined;
	now?: Date;
}): Promise<JobActionResult> {
	const { repositories } = input;
	const nowIso = (input.now ?? new Date()).toISOString();
	const job = await repositories.imports.getJob();
	if (!job) return { ok: false, error: IMPORT_NO_JOB };
	if (job.state !== "uploaded") return { ok: false, error: "This import has already started." };
	if (job.rehearsal) return { ok: false, error: "Complete and approve the row review before applying this import." };
	if (!job.storedAt) return { ok: false, error: IMPORT_NOT_STORED };

	const rules = await repositories.rules.listByModel("subscription");
	const preview = buildImportPreview({
		job,
		rules,
		config: input.config,
		stripeConfigured: stripeConfigured(input.config),
	});
	if (!preview.canStart) return { ok: false, error: preview.blockers[0]! };
	const mapping = readMapping({ levels: job.levels, rules, values: input.values });
	if (!mapping.ok) return mapping;

	const started = await repositories.imports.updateJob((current) =>
		current.id === job.id && current.state === "uploaded" && current.storedAt
			? { ...current, mapping: mapping.mapping, state: "running", startedAt: nowIso }
			: null,
	);
	if (!started || started.state !== "running" || started.startedAt !== nowIso) {
		return { ok: false, error: "This import has already started." };
	}
	return { ok: true, message: "Import started." };
}

/**
 * Deletes the stored chunks, which hold the members' email addresses, once
 * the import has finished. The job keeps its totals. At most 25 rows, in one
 * query.
 */
export async function deleteImportData(input: {
	repositories: EmCashRepositories;
	now?: Date;
}): Promise<JobActionResult> {
	const job = await input.repositories.imports.getJob();
	if (!job) return { ok: false, error: IMPORT_NO_JOB };
	if (job.state !== "finished") {
		return { ok: false, error: "The import has not finished. Finish it first, or upload a new file to replace it." };
	}
	await input.repositories.imports.deleteChunks(job.id, job.chunkCount);
	const nowIso = (input.now ?? new Date()).toISOString();
	await input.repositories.imports.updateJob((current) =>
		current.id === job.id ? { ...current, itemsDeletedAt: current.itemsDeletedAt ?? nowIso } : null,
	);
	return { ok: true, message: "The imported file data was deleted. The totals are kept." };
}

/** Throws away an uploaded file that was never started, stored completely or not. */
export async function discardUpload(input: {
	repositories: EmCashRepositories;
}): Promise<JobActionResult> {
	const job = await input.repositories.imports.getJob();
	if (!job) return { ok: false, error: IMPORT_NO_JOB };
	if (job.state !== "uploaded") {
		return { ok: false, error: "This import has started, so it cannot be discarded." };
	}
	if (!(await removeJob(input.repositories, job))) {
		return { ok: false, error: "The current import changed. Reload the Import page." };
	}
	return { ok: true, message: "The uploaded file was discarded." };
}
