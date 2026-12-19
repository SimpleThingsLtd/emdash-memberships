import { blocks, elements } from "@emdash-cms/blocks";
import type { Block, FormField } from "@emdash-cms/blocks";

import { formatMoney, isSupportedCurrency } from "../money.js";
import type {
	ImportItem,
	ImportJobRecord,
	ImportReason,
	ImportRowReview,
} from "../repositories/imports.js";
import { CSV_IMPORT_COLUMNS } from "../services/import-columns.js";
import { IMPORT_FILE_MAX_BYTES } from "../services/import-format.js";
import { IMPORT_MAX_IMPORTABLE, IMPORT_NOT_STORED } from "../services/import-jobs.js";
import { DO_NOT_IMPORT, hasPendingStripeRead, IMPORT_APPROVAL_FORM, IMPORT_REASON_TEXT, isAdoptionReview, needsAdoptionResolution, needsRenewalRecheck, rehearsalBatchSize, type ImportPreview } from "../services/import-plan.js";
import type { ImportReversal } from "../services/import-reversal.js";
import type { BlockResponse, RuleRecord, SubscriptionRecord } from "../types.js";
import { EMAIL_SIGNIN_UNAVAILABLE_WARNING } from "./members.js";

/*
 * The Import page. Every value from the file reaches the page as plain text
 * in a Block Kit field; Block Kit renders text, never HTML. The row review is paginated and shows only normalized member details.
 */

/** Rows listed in the skipped-or-failed table. The rest are counted. */
export const IMPORT_PROBLEM_ROWS_LIMIT = 100;
/** Divides the stored chunk size, so a review page needs only one chunk read. */
export const IMPORT_REVIEW_PAGE_SIZE = 25;

/** Operational prerequisites. Shown on every state of the page. */
export const SWITCH_OVER_CHECKLIST = [
	"Back up both systems and close new purchases with EM_CASH_CHECKOUT_ENABLED=false. Freeze WordPress PHP/web and admin writes, cron, queues, and payment/email egress; also disable its webhook endpoint in the Stripe Dashboard. A maintenance page or webhook removal alone does not stop its jobs, emails or writes. Any public archive must be static, without PHP.",
	"Export the frozen source with the reviewed \"Export for EmDash Memberships\" exporter (see tools/rcp-export/README.md). Import it here, check every outcome and resolve excluded or unsupported members separately.",
	"Enable EmDash Memberships' webhook endpoint with the events under \"Stripe setup for memberships\" in the README, set STRIPE_WEBHOOK_SECRET, and verify delivery before opening purchases.",
	"Run \"Check against Stripe\" through completion. It rechecks tracked billing. Review remaining exceptions in the row results before opening purchases.",
	"Prove sign-in delivery, protected access and each customer's billing portal, including cancellation and failed-payment recovery. Imported sign-in uses the current WordPress user email in the export, which may differ from Stripe's receipt email. Configure EM_CASH_SUPPORT_EMAILS and a verified recovery process for unreachable mailboxes.",
	"Open purchases only after those checks pass, then tell members how to sign in without buying again. Keep WordPress frozen and monitor billing, access and email through a full renewal cycle.",
	"Leave any Stripe Connect connection intact until ownership, application fees and renewal dependencies are documented and a full billing cycle has been observed. Disconnecting it is a separate reviewed decision.",
];

export interface ImportProblemRow {
	membershipId: number;
	email: string;
	levelId: number;
	state: "skipped" | "failed";
	reason: ImportReason | null;
}

export interface ImportPageModel {
	canDownloadReport?: boolean;
	paymentHolds?: Pick<SubscriptionRecord, "id" | "canceledPaymentReviewKey" | "canceledPaymentReviewUntil">[] | null;
	job: ImportJobRecord | null;
	/** Only while the job is uploaded and not started. */
	preview: ImportPreview | null;
	review?: { page: number; items: ImportItem[] } | null;
	unreadable?: { version: number; rows: number[] };
	reversal?: Extract<ImportReversal, { ok: true }> | null;
	/**
	 * Members skipped or failed while the import ran, first
	 * {@link IMPORT_PROBLEM_ROWS_LIMIT}, when the owner pressed "Show members
	 * that were not imported". Null otherwise: reading them costs a query per
	 * chunk, so no other request does.
	 */
	problems: ImportProblemRow[] | null;
	/** How many were skipped or failed, from the job's totals. */
	problemTotal: number;
	/** Members one press works through (EM_CASH_IMPORT_BATCH_SIZE). */
	batchSize: number;
	currency: string;
	emailAvailable: boolean | undefined;
	/** Why the last batch stopped early, when it did. */
	stopped?: string | null;
	toast?: BlockResponse["toast"];
}

export function toProblemRow(item: ImportItem): ImportProblemRow {
	return {
		membershipId: item.id,
		email: item.email,
		levelId: item.levelId,
		state: item.state === "failed" ? "failed" : "skipped",
		reason: item.reason,
	};
}

function describePlan(rule: Pick<RuleRecord, "scopeType" | "scopeKey">): string {
	if (rule.scopeType === "site") return "Site-wide membership";
	if (rule.scopeType === "collection") return `${rule.scopeKey} membership`;
	return `Membership for ${rule.scopeKey}`;
}

function describeRule(rule: RuleRecord, currency: string): string {
	const interval = rule.interval === "year" ? "year" : "month";
	// A named plan shows its name first, so levels can be matched to plans on one scope.
	const plan = rule.name ? `${rule.name}: ${describePlan(rule)}` : describePlan(rule);
	return `${plan} (${formatMoney(rule.priceUsd, currency)} a ${interval} for new members)`;
}

function describeDate(iso: string | null): string {
	return iso ? iso.slice(0, 10) : "unknown";
}

function totalsStats(job: ImportJobRecord): Block {
	return blocks.stats([
		{ label: "Adopted", value: job.totals.adopted },
		{ label: "Tracked without access", value: job.totals.tracked ?? 0 },
		{ label: "Prepaid, not renewing", value: job.totals.prepaid ?? 0 },
		{ label: "Given by hand", value: job.totals.granted },
		{ label: "Skipped", value: job.totals.skipped },
		{ label: "Failed", value: job.totals.failed },
		{ label: "Left to do", value: job.totals.pending },
	]);
}

function plannedSkipLines(job: ImportJobRecord): string[] {
	return Object.entries(job.plannedSkips)
		.filter(([, count]) => (count ?? 0) > 0)
		.map(([reason, count]) => `${count} skipped: ${IMPORT_REASON_TEXT[reason as ImportReason]}`);
}

function fileFacts(job: ImportJobRecord): Block {
	const byStatus = Object.entries(job.counts.membershipsByStatus)
		.map(([status, count]) => `${count} ${status}`)
		.join(", ");
	return blocks.fields([
		...(job.rehearsal ? [{ label: "Batch ID", value: job.id }] : []),
		{ label: "Old site", value: job.source.siteUrl ?? "unknown" },
		{ label: "Exported", value: describeDate(job.exportedAt) },
		{ label: "Uploaded", value: describeDate(job.uploadedAt) },
		{ label: "Currency in the file", value: job.source.currency ?? "unknown" },
		{ label: "Restrict Content Pro", value: job.source.pluginVersion ?? "unknown" },
		{
			label: "Memberships in the file",
			value: byStatus ? `${job.counts.memberships} (${byStatus})` : String(job.counts.memberships),
		},
	]);
}

const accessLabels: Record<ImportRowReview["access"], string> = {
	paid: "Paid access", trial: "Stripe trial", prepaid: "Prepaid access", complimentary: "Complimentary if approved",
	tracked: "Track billing without access", existing: "Keep existing access record", none: "No new access",
};

function mappedRehearsalBlocks(job: ImportJobRecord, preview: ImportPreview): Block[] {
	const output: Block[] = [blocks.header("Map membership plans"), blocks.context("Nothing has changed yet.")];
	const columns = job.rehearsal?.columns;
	output.push(columns
		? blocks.fields(CSV_IMPORT_COLUMNS.filter(({ key }) => columns[key]).map(({ key, label }) => ({ label, value: columns[key]! })))
		: blocks.context("The RCP exporter supplies fixed columns for membership ID, email, level, status, expiry, currency, gateway and Stripe IDs."));
	if (columns && !columns.gateway && !columns.autoRenew) {
		output.push(blocks.context("Billing is unknown on CSV rows without Stripe references. Map a gateway or an auto-renew column to review possible complimentary access."));
	}
	if (columns && !columns.expirationDate) {
		output.push(blocks.context("No expiry column is mapped. Stripe adoptions require individual expiry review. Complimentary grants require a source date or an explicit no-end value."));
	}
	for (const warning of [...preview.blockers, ...preview.warnings]) {
		output.push(blocks.banner({ title: "Check this", description: warning, variant: "alert" }));
	}
	const options = [
		{ label: "Choose a membership rule", value: "" },
		...preview.rules.map((rule) => ({ label: describeRule(rule, job.rehearsal!.currency), value: rule.id })),
		{ label: "Do not import", value: DO_NOT_IMPORT },
	];
	output.push(blocks.form({
		blockId: "import-mapping",
		fields: [elements.textInput("batch_id", "Batch ID", { initialValue: job.id }),
			...preview.levels.map((level) => elements.select(
				`level_${level.levelId}`, `${level.name} (level ${level.levelId})`, options, { initialValue: "" },
			)),
		],
		submit: { label: "Start dry run", actionId: "import_rehearse" },
	}));
	return output;
}

function rehearsalBlocks(model: ImportPageModel, job: ImportJobRecord): Block[] {
	const rehearsal = job.rehearsal!;
	const account = rehearsal.account;
	const source = account ? `${account.id} (${account.mode} mode)` : rehearsal.usesStripe ? "Unverified" : "No Stripe references in file";
	const output: Block[] = [blocks.header("Dry run"), blocks.fields([
		{ label: "Stripe account", value: source }, { label: "Currency", value: rehearsal.currency.toUpperCase() },
	])];
	if (job.state === "uploaded" && !rehearsal.conflictingAdoptions) {
		output.push(blocks.context("Upload the source again to check plan collisions and expiry gaps."));
		return output;
	}
	if (!rehearsal.completedAt) {
		const actions = [elements.button("import_rehearse_continue", "Continue dry run", { value: job.id, style: "primary" })];
		if (model.unreadable) {
			const rows = model.unreadable.rows;
			const label = rows.length === 1 ? "row" : "rows";
			output.push(blocks.context(`Stripe could not read ${label} ${rows.join(", ")}. Continue to retry with the same mapping, or hold the unreadable rows out of this import.`));
			actions.push(elements.button("import_hold_unreadable", "Hold unreadable rows", {
				value: { batchId: job.id, chunk: rehearsal.cursor, version: model.unreadable.version },
			}));
		}
		output.push(blocks.context("The dry run reads Stripe and prepares row results. Billing and access stay untouched."), blocks.actions(actions));
		return output;
	}
	output.push(blocks.context(`Reviewed ${job.counts.memberships} rows. Stripe prices and billing dates come from the matched subscription. Verify complimentary rows against the source before approving them.`));
	if (model.canDownloadReport && !job.itemsDeletedAt && !job.removing && job.state !== "running") {
		output.push(blocks.section("Store the reconciliation report with your private migration records.", {
			accessory: elements.link("Open reconciliation report", {
				kind: "plugin-page", path: "/import-report",
			}),
		}));
	}
	const { review } = model;
	if (review) {
		const start = review.page * IMPORT_REVIEW_PAGE_SIZE;
		const sourcePlans = new Map(job.levels.map((level) => [level.levelId, level.name]));
		const stripeLink = (id: string | null, path: string) => id && account ? elements.link(id, {
			kind: "external", url: `https://dashboard.stripe.com/${account.id}/${account.mode === "test" ? "test/" : ""}${path}/${encodeURIComponent(id)}`,
		}) : null;
		output.push(blocks.table({
			blockId: "import-row-review", pageActionId: "import_review_page",
			columns: [
				{ key: "row", label: "Row" }, { key: "member", label: "Member and source" },
				{ key: "access", label: "Proposed access" }, { key: "expires", label: "Access expiry (UTC)" },
				{ key: "customer", label: "Stripe customer", format: "element" },
				{ key: "subscription", label: "Stripe subscription", format: "element" },
				{ key: "billing", label: "Stripe terms" }, { key: "exception", label: "Exceptions and apply result" },
			],
			rows: review.items.map((item) => {
				const { number, sourceId, status, review: result } = item.row!;
				const billing = result?.billing;
				const price = billing?.unitAmount != null && billing.currency
					? isSupportedCurrency(billing.currency) ? formatMoney(billing.unitAmount / 100, billing.currency)
						: `${billing.unitAmount} ${billing.currency.toUpperCase()} minor units`
					: null;
				const terms = billing ? [billing.status,
					price && billing.interval ? `${price} per ${billing.intervalCount === 1 ? "" : `${billing.intervalCount ?? "?"} `}${billing.interval}` : price,
					billing.periodEnd ? `Period ends ${billing.periodEnd}` : null,
					billing.cancelAt ? `Cancels ${billing.cancelAt}` : billing.cancelAtPeriodEnd ? "Cancels at period end" : null,
				].filter(Boolean).join(" · ") : "—";
				const staleRenewal = job.state === "uploaded" && needsRenewalRecheck(result);
				const reasons = (result?.reasons ?? []).filter((reason) => !staleRenewal || reason !== "source_access_gap")
					.map((reason) => IMPORT_REASON_TEXT[reason]);
				if (item.state !== "pending" && item.reason && !result?.reasons.includes(item.reason)) reasons.push(IMPORT_REASON_TEXT[item.reason]);
				if (item.state !== "pending") reasons.push(`Apply: ${item.state}.`);
				if (item.appliedBy) reasons.push(`Applied by ${item.appliedBy}.`);
				if (item.expirationDate) reasons.push(`Source expiry: ${item.expirationDate}.`);
				else if (item.row?.explicitNoEnd) reasons.push("Source expiry: no end date.");
				else reasons.push("Source expiry unknown.");
				if (result?.verifiedStripeThrough) {
					reasons.push(`Verified Stripe period ends at ${result.verifiedStripeThrough}.`);
					if (result.expiresAt && result.expiresAt > result.verifiedStripeThrough) reasons.push("The proposed access expiry includes additional time under the site’s access rules.");
				} else if (isAdoptionReview(result)) {
					reasons.push("No current paid or trial period was verified with Stripe.");
				}
				if (item.state === "granted") reasons.push(`Grant key: grant:import-${job.id}-${item.id}.`);
				const claims = [item.customerId !== result?.matchedCustomerId ? item.customerId : null,
					item.subscriptionId !== result?.matchedSubscriptionId ? item.subscriptionId : null].filter(Boolean);
				if (claims.length) reasons.push(`Source reference: ${claims.join(", ")}.`);
				if (result?.existingSubscriptionId) reasons.push(`Existing subscription: ${result.existingSubscriptionId}.`);
				const plan = result?.rule?.name?.trim() || result?.rule?.id;
				if (staleRenewal) reasons.push("This saved result needs a fresh Stripe read to verify grace before cancellation.");
				const access = result ? accessLabels[result.access] : "Pending";
				const held = isAdoptionReview(result) && needsAdoptionResolution(result);
				return {
					row: number, member: `#${sourceId || "?"} · ${item.email || "No valid email"} · ${sourcePlans.get(item.levelId) ?? "Unknown plan"} · ${status || "Unknown status"}`,
					access: staleRenewal ? "Recheck renewal dates" : [held ? "Held" : null, access, result?.access !== "none" ? plan : null].filter(Boolean).join(" · "),
					expires: staleRenewal ? "Awaiting recheck" : result?.expiresAt ?? (result?.access === "complimentary" || result?.reasons.includes("existing_grant") ? "No end date" : "—"),
					customer: stripeLink(result?.matchedCustomerId ?? null, "customers"),
					subscription: stripeLink(result?.matchedSubscriptionId ?? null, "subscriptions"),
					billing: terms, exception: reasons.join(" ") || "—",
				};
			}),
		}));
		const actions = [];
		const retry = review.items.find((item) => hasPendingStripeRead(item) || needsRenewalRecheck(item.row?.review));
		if (job.state === "uploaded" && retry?.row) {
			const label = needsRenewalRecheck(retry.row.review) ? "Recheck renewal dates" : "Retry unreadable Stripe reads";
			actions.push(elements.button("import_retry_saved_read", label, {
				value: { batchId: job.id, row: retry.row.number },
			}));
		}
		if (review.page > 0) actions.push(elements.button("import_review_page", "Previous rows", { value: `${job.id}:${review.page - 1}` }));
		if (start + review.items.length < job.counts.memberships) actions.push(elements.button("import_review_page", "Next rows", { value: `${job.id}:${review.page + 1}` }));
		output.push(blocks.context(`Rows ${start + 1}–${start + review.items.length} of ${job.counts.memberships}`));
		if (actions.length) output.push(blocks.actions(actions));
	}
	if (job.state === "uploaded") {
		output.push(blocks.form({
			blockId: rehearsal.approvalFormId ?? IMPORT_APPROVAL_FORM, fields: [
				elements.textInput("batch_id", "Batch ID", { initialValue: job.id }),
				...(account ? [elements.toggle("adopt", "Approve eligible Stripe adoptions", {
					description: "Eligible rows can include tracked billing without current access. Resolve payment, expiry and duplicate exceptions below.",
				}), elements.textInput("exclude_adoption_rows", "Stripe adoption rows to hold out", { multiline: true }),
				elements.textInput("resolve_adoption_rows", "Stripe adoption rows whose exceptions you resolved", {
					placeholder: "Enter only verified rows. Select one subscription per member and plan.", multiline: true,
				})] : []),
				elements.textInput("grant_rows", "Approved complimentary row numbers", {
					placeholder: "Example: 2, 5, 11", multiline: true,
				}),
				elements.toggle("finish_without_access", "Finish with all rows held out"),
			], submit: { label: "Approve selected rows for apply", actionId: "import_start" },
		}));
	}
	return output;
}

function problemsBlocks(model: ImportPageModel): Block[] {
	const job = model.job!;
	if (job.itemsDeletedAt) {
		return [
			blocks.context(
				`The imported file data (including members' email addresses) was deleted on ${describeDate(job.itemsDeletedAt)}. The totals above are kept.`,
			),
		];
	}
	if (model.problemTotal === 0) {
		return [blocks.context("Nothing was skipped or failed while importing.")];
	}
	if (model.problems === null) {
		return [
			blocks.section("Skipped or failed while importing"),
			blocks.context(
				`${model.problemTotal} ${model.problemTotal === 1 ? "member was" : "members were"} skipped or failed while importing. The list shows who, and why.`,
			),
			blocks.actions([
				elements.button("import_show_problems", "Show members that were not imported", {
					style: "secondary",
				}),
			]),
		];
	}
	const levelNames = new Map(job.levels.map((level) => [level.levelId, level.name] as const));
	const output: Block[] = [
		blocks.section("Skipped or failed while importing"),
		blocks.table({
			blockId: "import-problems",
			pageActionId: "noop_page",
			columns: [
				{ key: "membership", label: "Membership" },
				{ key: "email", label: "Member" },
				{ key: "level", label: "Level" },
				{ key: "outcome", label: "Outcome" },
				{ key: "reason", label: "Why" },
			],
			rows: model.problems.map((row) => ({
				membership: String(row.membershipId),
				email: row.email ?? "(no email)",
				level: levelNames.get(row.levelId) ?? `Level ${row.levelId}`,
				outcome: row.state === "failed" ? "Failed" : "Skipped",
				reason: row.reason ? IMPORT_REASON_TEXT[row.reason] : "",
			})),
			emptyText: "Nothing was skipped and nothing failed.",
		}),
	];
	const more = model.problemTotal - model.problems.length;
	if (more > 0) {
		output.push(blocks.context(`Showing the first ${model.problems.length}. ${more} more are not listed.`));
	}
	return output;
}

/** Memberships planning skipped. Counted only: they were never stored. */
function plannedSkipBlocks(job: ImportJobRecord): Block[] {
	const lines = plannedSkipLines(job);
	if (lines.length === 0) return [];
	return [
		blocks.section("Not imported from the file"),
		blocks.context(
			"These memberships were counted when the file was read and not kept, so EmDash Memberships holds no details of them.",
		),
		...lines.map((line) => blocks.context(line)),
	];
}

function checkBlocks(job: ImportJobRecord, batchSize: number): Block[] {
	const check = job.check;
	const inProgress = check !== null && check.finishedAt === null;
	const output: Block[] = [
		blocks.header("Check against Stripe"),
		blocks.context(
			job.rehearsal
				? "Reconcile already adopted subscriptions with Stripe. Run a new rehearsal to change any approval or resolve a row exception."
				: `Run this after Stripe's webhook points at this site. It reads every tracked subscription from Stripe again, ${batchSize} at a time, then retries retained failed or skipped adoption candidates using their saved mapping. Planning exclusions, levels marked Do not import and deleted candidate data cannot be recovered here. This changes no Stripe billing and sends no membership notices.`,
		),
	];
	if (check) {
		output.push(
			blocks.stats([
				{ label: "Unchanged", value: check.unchanged },
				{ label: "Changed", value: check.changed },
				{ label: "Ended", value: check.ended },
				{ label: "Could not be read", value: check.unreadable },
				{ label: "Recovered candidates", value: check.recovered ?? 0 },
				{ label: "Unresolved candidates", value: check.unresolved ?? 0 },
			]),
			blocks.context(
				inProgress
					? `Check started ${describeDate(check.startedAt)} and is not finished. Continue it.`
					: `Last check finished ${describeDate(check.finishedAt)}.`,
			),
		);
		if (check.unreadable || check.unresolved || check.candidatesUnavailable) {
			output.push(blocks.banner({
				title: "The Stripe check still has exceptions",
				description: check.candidatesUnavailable
					? "Some candidates could not be retried because their file data was deleted. Upload the export again with the same mappings, and review every remaining exception before switching over."
					: "Review the members that were not imported and resolve the reported exceptions, then run this check again. A finished check does not mean every membership was recovered.",
				variant: "alert",
			}));
		}
	}
	output.push(
		blocks.actions([
			elements.button("import_check", inProgress ? "Continue the check" : "Check against Stripe", {
				style: "primary",
			}),
		]),
	);
	return output;
}

function uploadBlocks(job: ImportJobRecord | null): Block[] {
	if (job?.rehearsal && job.state === "running") return [];
	const unfinished = job !== null && job.state !== "finished";
	const maxMb = (IMPORT_FILE_MAX_BYTES / (1024 * 1024)).toFixed(0);
	const fields: FormField[] = [
		elements.select("format", "File format", [
			{ label: "RCP exporter JSON", value: "json" }, { label: "CSV with column mapping", value: "csv" },
		], { initialValue: "json" }),
		elements.textInput("file", "Export file", {
			placeholder: "Paste the JSON export or CSV, including its header row.",
			multiline: true,
		}),
		...CSV_IMPORT_COLUMNS.map(({ key, label, required }) => elements.textInput(`column_${key}`, `CSV header for ${label.toLowerCase()}${required ? " (required for CSV)" : ""}`)),
	];
	if (unfinished) {
		fields.push(
			elements.toggle("replace", "Replace the unfinished import", {
				description:
					"The current import has not finished. Its remaining file data is deleted. Members already imported keep their access.",
			}),
		);
	}
	return [
		blocks.header(job ? "Upload a different file" : "Upload the export file"),
		blocks.context(
			`Up to ${maxMb} MB and ${IMPORT_MAX_IMPORTABLE.toLocaleString("en-US")} rows per rehearsal. For CSV, enter the exact header for each mapped field. Use a UTC timestamp, YYYY-MM-DD (end of day UTC) or “none” for the expiry. Map the gateway or auto-renew column for complimentary access. Missing values in both fields leave billing unknown.`,
		),
		blocks.form({
			blockId: "import-upload",
			fields,
			submit: { label: "Read file", actionId: "import_upload" },
		}),
	];
}

function checklistBlocks(): Block[] {
	return [
		blocks.header("Switching over"),
		...SWITCH_OVER_CHECKLIST.map((step, index) => blocks.context(`${index + 1}. ${step}`)),
	];
}

export function buildImportPage(model: ImportPageModel): BlockResponse {
	const job = model.job;
	const output: Block[] = [
		blocks.header("Import from Restrict Content Pro"),
		blocks.context(
			"Review an RCP export against one Stripe account and this site’s currency. Apply reviewed adoptions and approved complimentary access after the dry run.",
		),
	];
	if (model.emailAvailable === false) {
		output.push(
			blocks.banner({
				title: "Email sign-in is off",
				description: `${EMAIL_SIGNIN_UNAVAILABLE_WARNING} Imported members can only reach their membership by signing in.`,
				variant: "alert",
			}),
		);
	}
	if (model.stopped) {
		output.push(blocks.banner({ title: "The import stopped", description: model.stopped, variant: "error" }));
	}

	if (job) {
		output.push(fileFacts(job));
		if (job.state === "uploaded" && !job.storedAt) {
			output.push(
				blocks.banner({ title: "This upload is incomplete", description: IMPORT_NOT_STORED, variant: "error" }),
				blocks.actions([elements.button("import_discard", "Discard this file", { style: "secondary" })]),
			);
		}
		if (job.state === "uploaded" && model.preview) {
			if (job.rehearsal) output.push(...mappedRehearsalBlocks(job, model.preview));
			else output.push(blocks.context("Upload the source file again to review each row before applying."));
		}
		if (job.rehearsal && job.mapping && !job.itemsDeletedAt && !job.removing) output.push(...rehearsalBlocks(model, job));
		if (job.state === "uploaded" && job.storedAt) {
			output.push(
				blocks.actions([
					elements.button("import_discard", "Discard this file", {
						style: "secondary",
						confirm: {
							title: "Discard this file?",
							text: "The uploaded file data is deleted. Nothing was imported from it.",
							confirm: "Discard",
							deny: "Keep it",
						},
					}),
				]),
			);
		}
		if (job.state === "running") {
			const abandoned = job.rehearsal?.abandoned;
			output.push(
				blocks.header(abandoned ? "Abandoning remaining rows" : "Importing"),
				totalsStats(job),
				blocks.context(
					`${job.totals.pending} ${job.totals.pending === 1 ? "row remains" : "rows remain"}. Apply up to ${job.rehearsal ? rehearsalBatchSize(model.batchSize, "apply") : model.batchSize} members per batch.`,
				),
				blocks.actions([
					...(!abandoned ? [elements.button("import_continue", job.rehearsal ? "Apply next batch" : "Continue import", { style: "primary", value: job.id })] : []),
					...(job.rehearsal ? [elements.button("import_abandon", abandoned ? "Continue abandonment" : "Abandon remaining rows", {
						value: job.id, style: abandoned ? "primary" : "secondary",
						...(abandoned ? {} : { confirm: { title: "Abandon remaining rows?", text: "Completed imports stay in place. Remaining rows will be held out.", confirm: "Abandon rows", deny: "Keep applying" } }),
					})] : []),
				]),
			);
		}
		if (job.rehearsal?.approval) output.push(blocks.context(`Approved by ${job.rehearsal.approval.actorId} at ${job.rehearsal.approval.at}.`));
		if (job.rehearsal?.lastApply) output.push(blocks.context(`Last apply requested by ${job.rehearsal.lastApply.actorId} at ${job.rehearsal.lastApply.at}.`));
		if (job.rehearsal?.abandoned) output.push(blocks.context(`Abandoned by ${job.rehearsal.abandoned.actorId} at ${job.rehearsal.abandoned.at}.`));
		if (job.state === "finished") {
			output.push(
				blocks.header("Import finished"),
				totalsStats(job),
				...plannedSkipBlocks(job),
				...(job.rehearsal ? [] : problemsBlocks(model)),
				...checkBlocks(job, model.batchSize),
			);
			if (!job.itemsDeletedAt) {
				output.push(
					blocks.header("Delete imported file data"),
					blocks.context(
						job.rehearsal ? "Delete stored row results and email addresses once review is complete. Keep the batch ID if you need to reverse complimentary grants later."
							: "The import retains candidate details, including email addresses, for exception review and recovery. Delete them only after exceptions are resolved or securely recorded elsewhere. Check against Stripe cannot retry deleted candidates; existing subscription, reader and access records and the totals remain.",
					),
					blocks.actions([
						elements.button("import_delete_data", "Delete imported file data", {
							style: "danger",
							confirm: {
								title: "Delete the imported file data?",
								text: "Uploaded candidate details and their email addresses are deleted and cannot be retried. Existing membership and reader records remain. The totals stay.",
								confirm: "Delete",
								deny: "Cancel",
								style: "danger",
							},
						}),
					]),
				);
			}
		}
	}
	output.push(
		blocks.header("Reverse complimentary grants"),
		blocks.context("Use the batch ID to revoke its unchanged complimentary grants. This also works after deleting the file or uploading another batch."),
		blocks.form({
			blockId: "import-reversal", fields: [
				elements.textInput("batch_id", "Batch ID", { initialValue: job?.state === "finished" && job.rehearsal ? job.id : "" }),
				elements.toggle("confirm", "Confirm reversal of this batch’s complimentary grants"),
			], submit: { label: "Reverse grants", actionId: "import_reverse" },
		}),
	);
	if (model.reversal) {
		const { batchId, revoked, preserved, cursor } = model.reversal;
		output.push(blocks.context(`Batch ${batchId}. Revoked ${revoked} and preserved ${preserved} edited grants on this page.${cursor ? "" : " Reversal complete."}`));
		if (cursor) output.push(blocks.actions([elements.button("import_reverse_continue", "Continue reversal", { value: { batchId, cursor } })]));
	}

	output.push(blocks.actions([elements.button("import_show_payment_holds", "Review canceled payments")]));
	if (model.paymentHolds) {
		if (!model.paymentHolds.length) output.push(blocks.context("No canceled payments are holding a new purchase for review."));
		for (const hold of model.paymentHolds) {
			output.push(blocks.context(`Subscription ${hold.id}. Hold ends ${hold.canceledPaymentReviewUntil ?? "after manual review"}.`));
			if (hold.canceledPaymentReviewKey) output.push(blocks.actions([elements.button("import_release_payment_hold", "Release reviewed hold", {
				value: `${hold.id}:${hold.canceledPaymentReviewKey}`, confirm: {
					title: "Release this purchase hold?", text: "Confirm you have checked this subscription’s invoice, refunds and remaining paid access. This can allow a new purchase after existing access ends.",
					confirm: "Release reviewed hold", deny: "Keep hold",
				},
			})]));
		}
	}
	output.push(blocks.divider(), ...checklistBlocks(), blocks.divider(), ...uploadBlocks(job));
	return { blocks: output, toast: model.toast };
}
