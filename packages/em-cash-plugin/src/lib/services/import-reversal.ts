import type { EmCashRepositories } from "../repositories/index.js";
import { GRANT_PAYMENT_REF_PREFIX, type EntitlementRecord } from "../types.js";
import { importedGrantFingerprint } from "./grants.js";

export type ImportReversal =
	| { ok: true; batchId: string; revoked: number; preserved: number; cursor?: string }
	| { ok: false; error: string };

function belongsToImport(record: EntitlementRecord, batchId: string): boolean {
	return record.importBatchId === batchId && record.source === "grant" && record.subjectType === "member" &&
		record.amountUsd === 0 && record.id.startsWith(`import-${batchId}-`) &&
		record.paymentRef === `${GRANT_PAYMENT_REF_PREFIX}${record.id}`;
}

/** Reverses one page of unchanged complimentary grants. The batch ID works after file cleanup. */
export async function reverseImportGrants(input: {
	repositories: EmCashRepositories;
	batchId: unknown;
	actorId?: string | null;
	cursor?: string;
	now: Date;
}): Promise<ImportReversal> {
	const { repositories, batchId, actorId, cursor, now } = input;
	if (typeof batchId !== "string" || !/^[0-9A-HJKMNP-TV-Z]{26}$/.test(batchId) || !actorId) {
		return { ok: false, error: "Enter a valid import batch ID while signed in as an administrator." };
	}
	const job = await repositories.imports.getJob();
	if (job?.id === batchId && job.state !== "finished") {
		return { ok: false, error: "Finish applying this batch before reversing its grants." };
	}
	const entitlements = repositories.entitlements;
	const page = await entitlements.listImportGrants(batchId, cursor);
	if (page.items.length === 0) {
		return { ok: false, error: "No attributable complimentary grants were found for this batch ID." };
	}
	let revoked = 0;
	let preserved = 0;
	for (const candidate of page.items) {
		if (candidate.status === "revoked") continue;
		const stored = await entitlements.getVersioned(candidate.id);
		if (!stored || stored.record.status === "revoked") continue;
		const record = stored.record;
		if (!belongsToImport(record, batchId) || record.importGrantEdited || !record.importGrantOriginal ||
			record.importGrantOriginal !== await importedGrantFingerprint(record)) {
			preserved += 1;
			continue;
		}
		const saved = await entitlements.saveIfUnchanged({
			...record, status: "revoked", updatedAt: now.toISOString(), importGrantRevokedBy: actorId,
		}, stored.revision);
		if (saved) revoked += 1;
		else {
			// Retry this page. Successfully reversed grants cannot be reversed twice.
			return { ok: false, error: "A grant changed during reversal. Start the reversal again to finish the batch." };
		}
	}
	return { ok: true, batchId, revoked, preserved, cursor: page.cursor };
}
