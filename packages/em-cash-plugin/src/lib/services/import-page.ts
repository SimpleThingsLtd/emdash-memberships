import type { EmCashRepositories } from "../repositories/index.js";
import { IMPORT_CHUNK_SIZE, type ImportItem, type ImportJobRecord } from "../repositories/imports.js";
import type { BlockResponse, EmCashConfig } from "../types.js";
import {
	buildImportPage,
	IMPORT_PROBLEM_ROWS_LIMIT,
	IMPORT_REVIEW_PAGE_SIZE,
	toProblemRow,
} from "../ui/import.js";
import {
	deleteImportData,
	discardUpload,
	stripeConfigured,
	uploadExport,
	type JobActionResult,
} from "./import-jobs.js";
import { buildImportPreview, hasPendingStripeRead, reviewSourceExpiry } from "./import-plan.js";
import { abandonImport, IMPORT_CHUNK_CONFLICT, runImportBatch, runStripeCheckBatch } from "./import-runner.js";
import { approveRehearsal, retrySavedStripeRead, runRehearsalBatch, startRehearsal } from "./import-rehearsal.js";
import { reverseImportGrants, type ImportReversal } from "./import-reversal.js";

/*
 * The Import admin page: routes each interaction to the importer and
 * renders the result. Admin only: EmDash authenticates the `admin` route
 * before any of this runs, and no public route reaches the importer.
 *
 * Messages shown in a toast come from the importer's fixed set or name a
 * position in the file, never a member's email address.
 */

type Toast = NonNullable<BlockResponse["toast"]>;

function toastFor(result: JobActionResult): Toast {
	return result.ok
		? { type: "success", message: result.message }
		: { type: "error", message: result.error };
}

/** How many members were skipped or failed while the import ran, from the job alone. */
function countProblems(job: ImportJobRecord): number {
	return job.chunks.reduce((sum, chunk) => sum + chunk.totals.skipped + chunk.totals.failed, 0);
}

/**
 * The members skipped or failed while the import ran, first `limit` of them.
 * Only chunks whose totals say they hold such a member are read, one query
 * each, and reading stops once `limit` are found. This runs only on the
 * owner's "Show members that were not imported" press, never in a request
 * that also runs a batch, so a batch's request is not made longer by it.
 */
async function runProblems(
	repositories: EmCashRepositories,
	job: ImportJobRecord,
	limit: number,
): Promise<ImportItem[]> {
	const items: ImportItem[] = [];
	for (const [index, chunk] of job.chunks.entries()) {
		const count = chunk.totals.skipped + chunk.totals.failed;
		if (count === 0 || items.length >= limit) continue;
		const stored = await repositories.imports.getChunk(job.id, index);
		for (const item of stored?.chunk.items ?? []) {
			if (items.length >= limit) break;
			if (item.state === "skipped" || item.state === "failed") items.push(item);
		}
	}
	// Failures first: they are the ones the owner may act on.
	items.sort((left, right) => Number(right.state === "failed") - Number(left.state === "failed"));
	return items;
}

function progressToast(processed: number, pending: number, finished: boolean): Toast {
	if (finished) return { type: "success", message: "Import finished." };
	return {
		type: "info",
		message: `${processed} processed. ${pending} left: press "Continue import".`,
	};
}

export async function buildImportResponse(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	interaction?: {
		type: "page_load" | "block_action" | "form_submit";
		action_id?: string;
		block_id?: string;
		value?: unknown;
		values?: Record<string, unknown>;
	};
	emailAvailable?: boolean;
	actorId?: string | null;
	canDownloadReport?: boolean;
	now?: Date;
}): Promise<BlockResponse> {
	const { repositories, config, interaction } = input;
	const now = input.now ?? new Date();
	let toast: Toast | undefined;
	let stopped: string | null = null;
	let showProblems = false;
	let reviewPage = 0;
	let reviewBatch: string | null = null;
	let reversal: Extract<ImportReversal, { ok: true }> | null = null;

	const runBatch = async (jobId?: string) => {
		const batch = await runImportBatch({ repositories, config, actorId: input.actorId ?? null, now, jobId });
		stopped = batch.stopped;
		if (!batch.job) return;
		toast = stopped
			? { type: "error", message: stopped }
			: batch.conflict
				? { type: "info", message: IMPORT_CHUNK_CONFLICT }
				: progressToast(batch.processed, batch.job.totals.pending, batch.job.state === "finished");
	};
	const reverseBatch = async (batchId: unknown, cursor?: string) => {
		const result = await reverseImportGrants({ repositories, batchId, cursor, actorId: input.actorId, now });
		if (result.ok) reversal = result;
		else toast = toastFor(result);
	};

	if (interaction?.type === "form_submit" && interaction.action_id === "import_upload") {
		toast = toastFor(
			await uploadExport({
				repositories,
				text: interaction.values?.file,
				replace: interaction.values?.replace,
				uploadedBy: input.actorId ?? null,
				rehearsal: { currency: config.currency, values: interaction.values },
				now,
			}),
		);
	} else if (interaction?.type === "form_submit" && interaction.action_id === "import_rehearse") {
		const started = await startRehearsal({ repositories, config, values: interaction.values });
		toast = toastFor(started);
	} else if (interaction?.type === "form_submit" && interaction.action_id === "import_start") {
		const started = await approveRehearsal({ repositories, config, values: interaction.values, formId: interaction.block_id, actorId: input.actorId, now });
		// Keep approval separate from the first write batch so both remain bounded.
		toast = toastFor(started);
	} else if (interaction?.type === "form_submit" && interaction.action_id === "import_reverse") {
		if (interaction.values?.confirm === true) await reverseBatch(interaction.values.batch_id);
		else toast = { type: "error", message: "Confirm reversal for the specified batch." };
	} else if (interaction?.type === "block_action") {
		switch (interaction.action_id) {
			case "import_release_payment_hold": {
				const value = typeof interaction.value === "string" ? interaction.value : "";
				const match = /^(sub_[a-zA-Z0-9_]+):([0-9a-f]{64})$/.exec(value);
				const found = match && input.actorId ? await repositories.subscriptions.getVersioned(match[1]!) : null;
				let released = false;
				if (found && match && input.actorId && found.record.importSource && found.record.status === "canceled" &&
					found.record.canceledPaymentNeedsReview && found.record.canceledPaymentReviewKey === match[2]) {
					released = Boolean(await repositories.subscriptions.saveIfUnchanged({
						...found.record, canceledPaymentNeedsReview: false, updatedAt: now.toISOString(),
						canceledPaymentReviewed: { key: match[2], at: now.toISOString(), by: input.actorId },
					}, found.revision));
				}
				toast = released ? { type: "success", message: "Payment evidence reviewed. The purchase hold was released." }
					: { type: "error", message: "The payment evidence changed or this hold is already closed. Refresh the list before reviewing it." };
				break;
			}
			case "import_continue":
				await runBatch(typeof interaction.value === "string" ? interaction.value : undefined);
				break;
			case "import_abandon":
				toast = toastFor(await abandonImport({ repositories, config, jobId: interaction.value, actorId: input.actorId, now }));
				break;
			case "import_rehearse_continue":
				toast = toastFor(await runRehearsalBatch({ repositories, config, jobId: interaction.value, now }));
				break;
			case "import_retry_saved_read": {
				const value = interaction.value as { batchId?: unknown; row?: unknown } | null;
				toast = toastFor(await retrySavedStripeRead({ repositories, config, jobId: value?.batchId, row: value?.row, now }));
				break;
			}
			case "import_hold_unreadable": {
				const value = interaction.value as { batchId?: unknown; chunk?: unknown; version?: unknown } | null;
				if (typeof value?.chunk !== "number" || typeof value.version !== "number") {
					toast = { type: "error", message: "Open the current dry run before holding rows out." };
					break;
				}
				toast = toastFor(await runRehearsalBatch({ repositories, config, jobId: value.batchId, now,
					holdUnreadable: { chunk: value.chunk, version: value.version } }));
				break;
			}
			case "import_review_page": {
				const match = typeof interaction.value === "string" && /^([0-9A-HJKMNP-TV-Z]{26}):(\d{1,4})$/.exec(interaction.value);
				if (match) {
					reviewBatch = match[1]!;
					reviewPage = Number(match[2]);
				}
				break;
			}
			case "import_reverse_continue": {
				const value = interaction.value as { batchId?: unknown; cursor?: unknown } | null;
				if (typeof value?.cursor === "string") await reverseBatch(value.batchId, value.cursor);
				break;
			}
			case "import_check": {
				const job = await runStripeCheckBatch({ repositories, config, now });
				toast =
					job?.check?.finishedAt
						? { type: "success", message: "Check against Stripe finished." }
						: job?.check
							? { type: "info", message: "Checked a batch. Press \"Continue the check\" for the rest." }
							: { type: "error", message: "Finish the import before checking it against Stripe." };
				break;
			}
			case "import_delete_data":
				toast = toastFor(await deleteImportData({ repositories, now }));
				break;
			case "import_discard":
				toast = toastFor(await discardUpload({ repositories }));
				break;
			case "import_show_problems":
				showProblems = true;
				break;
		}
	}

	const job = await repositories.imports.getJob();
	const preview =
		job?.state === "uploaded" && job.storedAt && !job.removing && (!job.rehearsal || !job.mapping)
			? buildImportPreview({
					job,
					rules: (await repositories.rules.listByModel("subscription")).filter((rule) => !rule.requiredPlanId),
					config,
					stripeConfigured: stripeConfigured(config),
				})
			: null;
	let review: { page: number; items: ImportItem[] } | null = null;
	let unreadable: { version: number; rows: number[] } | undefined;
	if (job?.rehearsal && job.state === "uploaded" && job.mapping && !job.rehearsal.completedAt && !job.removing) {
		const pending = await repositories.imports.getChunk(job.id, job.rehearsal.cursor);
		if (pending) {
			const rows = pending.chunk.items.filter(hasPendingStripeRead).map((item) => item.row!.number);
			if (rows.length) unreadable = { version: pending.chunk.version, rows };
		}
	}
	if (job?.rehearsal?.completedAt && !job.itemsDeletedAt && !job.removing) {
		const page = reviewBatch === job.id ? reviewPage : 0;
		const start = page * IMPORT_REVIEW_PAGE_SIZE;
		if (start < job.counts.memberships) {
			const stored = await repositories.imports.getChunk(job.id, Math.floor(start / IMPORT_CHUNK_SIZE));
			const offset = start % IMPORT_CHUNK_SIZE;
			if (stored) {
				const items = stored.chunk.items.slice(offset, offset + IMPORT_REVIEW_PAGE_SIZE);
				const reviewedAt = new Date(job.rehearsal.completedAt);
				const usesCurrentExpiryReview = job.state === "uploaded" || job.rehearsal.approval?.resolvedAdoptionRows !== undefined;
				review = { page, items: items.map((item) => usesCurrentExpiryReview && item.row?.review
					? { ...item, row: { ...item.row, review: reviewSourceExpiry(item, item.row.review, reviewedAt) } } : item) };
			}
		}
	}

	const finishedWithData = job?.state === "finished" && !job.itemsDeletedAt;
	// The table of who was not imported is read only on its own press.
	const problems =
		finishedWithData && showProblems
			? (await runProblems(repositories, job, IMPORT_PROBLEM_ROWS_LIMIT)).map(toProblemRow)
			: null;

	const inspectHolds = interaction?.type === "block_action" && ["import_show_payment_holds", "import_release_payment_hold"].includes(interaction.action_id ?? "");
	const paymentHolds = inspectHolds ? (await repositories.subscriptions.listAll()).filter((row) =>
		row.importSource && row.status === "canceled" && row.canceledPaymentNeedsReview &&
		(!row.canceledPaymentReviewUntil || row.canceledPaymentReviewUntil > now.toISOString())) : null;
	return buildImportPage({
		canDownloadReport: input.canDownloadReport,
		paymentHolds,
		job,
		preview,
		review,
		unreadable,
		reversal,
		problems,
		problemTotal: job ? countProblems(job) : 0,
		batchSize: config.importBatchSize,
		currency: config.currency,
		emailAvailable: input.emailAvailable,
		stopped,
		toast,
	});
}
