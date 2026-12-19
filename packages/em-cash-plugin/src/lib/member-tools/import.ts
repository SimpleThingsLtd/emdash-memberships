import { PluginRouteError } from "emdash";
import { z } from "zod";
import { memberSubjectId, normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { saveMembershipOfferPreference } from "../repositories/lifecycle-delivery.js";
import { importWithdrawal } from "../services/mailchimp.js";
import type { EmCashConfig, EntitlementRecord, RuleRecord } from "../types.js";
import type { MemberToolsContext } from "./context.js";
import { withMemberWrite } from "./member-write.js";
import { portableId } from "./export.js";
import { inputError, parseMemberCsv, type CsvMember } from "./import-csv.js";
import { readQuestions, saveAnswers, validateAnswers, type Question } from "./profile.js";
import { applyCsvLink, inspectCsvLink } from "./stripe-link.js";

export const csvInput = z.object({
	action: z.enum(["preview", "apply"]), csv: z.string().min(1).max(512_000),
	offset: z.number().int().min(0).max(1999).default(0), linkStripe: z.boolean().default(false),
	reviewedAt: z.string().datetime().optional(), reviewKey: z.string().regex(/^[0-9a-f]{64}$/).optional(),
});
const BATCH_SIZE = 3;

async function resolvePlan(repositories: EmCashRepositories, value: string): Promise<RuleRecord> {
	const direct = await repositories.rules.get(value);
	const matches = direct ? [direct] : (await repositories.rules.listByModel("subscription")).filter((r) =>
		r.name?.toLowerCase() === value.toLowerCase() && !r.requiredPlanId);
	const [rule] = matches;
	if (matches.length !== 1 || !rule || rule.model !== "subscription" || rule.requiredPlanId ||
		!["site", "collection"].includes(rule.scopeType)) inputError("Use the ID or unique name of an existing membership plan.");
	return rule;
}

async function grantForRow(repositories: EmCashRepositories, row: CsvMember, rule: RuleRecord, at: string) {
	const stable = row.portable && /^[a-f0-9]{64}$/.test(row.externalId) ? row.externalId :
		await sha256Hex(JSON.stringify(["csv", row.externalId || [row.email, rule.id, row.startsAt]]));
	const id = "csv:" + stable, subjectId = memberSubjectId(row.email);
	// A site can import its own export. Older grants retain their original storage and payment IDs.
	const held = await repositories.entitlements.listForSubject(subjectId);
	let existing = await repositories.entitlements.get(id);
	if (!existing && row.portable) {
		for (const record of held) {
			if ((record.portableId ?? await portableId("entitlement", record.id)) === stable) {
				existing = record;
				break;
			}
		}
	}
	if (existing && (existing.source !== "grant" || existing.subjectId !== subjectId || existing.ruleId !== rule.id)) inputError("This external grant ID already has another owner or plan.");
	if (!existing && !row.externalId && held.some((r) => r.source === "grant" && r.ruleId === rule.id && r.status === "active" && (!r.expiresAt || r.expiresAt > at))) {
		inputError("This member already holds the plan. Supply an external ID for a distinct overlapping grant.");
	}
	const start = row.startsAt ?? at;
	const record: EntitlementRecord = {
		id, portableId: stable, source: "grant", subjectType: "member", subjectId, contentId: "*",
		accessType: "subscription", ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey, ruleModel: "subscription",
		ruleId: rule.id, status: row.grantStatus, createdAt: start, startsAt: start, expiresAt: row.endsAt,
		...(row.compTime ? { compTime: true as const, note: row.grantReason || "CSV membership import" } : {}),
		amountUsd: 0, paymentRef: "grant:" + id, importedAt: at,
	};
	return { record, existing };
}

async function legacyReaderIds(ctx: MemberToolsContext, addresses: Set<string>) {
	const byEmail = new Map<string, string[]>();
	if (!addresses.size) return byEmail;
	let cursor: string | undefined;
	do {
		const page = await ctx.storage.readers.query({ where: { emailKey: null }, limit: 100, cursor });
		for (const { id, data } of page.items) {
			const email = normalizeEmail(data.email);
			if (email && addresses.has(email)) {
				const ids = byEmail.get(email) ?? [];
				ids.push(id);
				byEmail.set(email, ids);
			}
		}
		cursor = page.cursor;
	} while (cursor);
	return byEmail;
}

async function prepareRow(repositories: EmCashRepositories, config: EmCashConfig,
	row: CsvMember, questions: Question[], linkStripe: boolean, at: string, legacy: string[]) {
	const rule = row.grant || row.subscription ? await resolvePlan(repositories, row.plan) : null;
	const grant = row.grant && rule ? await grantForRow(repositories, row, rule, at) : null;
	if (row.subscription && !linkStripe) inputError("Enable Stripe linking to verify this subscription.");
	const link = row.customer && linkStripe ? await inspectCsvLink(repositories, config, row, rule, new Date(at)) : null;
	const answers = validateAnswers(questions, row.answers, false);
	if (Object.keys(row.answers).some((key) => !questions.some((q) => q.key === key))) inputError("Configure the CSV's profile questions before importing these answers.");
	const identities = await repositories.readers.listByEmailKey(row.email);
	const description = [
		(identities.length || legacy.length) ? "Existing member" : "Import member",
		grant ? grant.existing ? row.grantStatus === "revoked" ? "Withdraw matching grant" : "Keep existing grant and its current status" : "Import " + row.grantStatus + " grant" : null,
		link ? link.record ? "Track verified subscription at its Stripe price" : "Link verified Stripe customer" : row.customer ? "Leave Stripe unlinked" : null,
		Object.keys(answers).length ? "Fill missing profile answers" : null,
		row.withdraw ? "Keep newsletter withdrawn" : null,
		row.withdrawOffers ? "Keep membership offers withdrawn" : null,
	].filter(Boolean).join(" · ");
	// The receipt binds the reviewed scope, account, mode and billing terms. A partial apply can
	// change the existence of a row without invalidating the rest of the approved batch.
	const binding = [rule && [rule.id, rule.scopeType, rule.scopeKey], link?.account ?? null, link?.terms ?? null, link?.record && [
		link.record.id, link.record.status, link.record.priceUsd, link.record.interval, link.record.currency,
		link.record.paidThrough, link.record.cancelAtPeriodEnd, link.record.cancelAt,
	], answers];
	return { row, grant, link, answers, description, binding, legacy };
}

async function applyRow(ctx: MemberToolsContext, repositories: EmCashRepositories, config: EmCashConfig,
	prepared: Awaited<ReturnType<typeof prepareRow>>, at: string, actor: string, operation: string) {
	const { row, grant, link, answers } = prepared;
	// Completed rows are immutable even if a reader subsequently changes their answers, consents or grants.
	const doneKey = "member-tools:csv-applied:" + await sha256Hex(operation);
	if (await ctx.kv.get(doneKey)) return "Already applied";
	for (const id of prepared.legacy) {
		const stored = await ctx.storage.readers.getVersioned(id);
		if (stored && normalizeEmail(stored.value.email) === row.email && !stored.value.emailKey &&
			!(await ctx.storage.readers.compareAndSet(id, stored.revision, { ...stored.value, emailKey: row.email })).applied) {
			inputError("The legacy reader identity changed. Review again.");
		}
	}
	if (link) await applyCsvLink(repositories, config, row, link.record, link.account, new Date(at), actor);
	if (grant && !grant.existing) {
		const created = await repositories.entitlements.createIfAbsent({ ...grant.record, grantedBy: actor });
		if (!created) {
			const winner = await repositories.entitlements.get(grant.record.id);
			if (!winner || winner.subjectId !== grant.record.subjectId || winner.ruleId !== grant.record.ruleId) inputError("The grant changed. Review the file again.");
		}
	}
	if (grant?.existing && grant.record.status === "revoked" && grant.existing.status !== "revoked") {
		const current = await repositories.entitlements.getVersioned(grant.existing.id);
		if (!current || (current.record.status !== "revoked" && !(await repositories.entitlements.saveIfUnchanged({
			...current.record, status: "revoked", updatedAt: at,
		}, current.revision)))) inputError("The grant changed. Review again.");
	}
	const exportedId = row.readerRow && /^[a-f0-9]{64}$/.test(row.externalId) ? row.externalId : undefined;
	await repositories.readers.recordVerifiedFree(row.email, new Date(row.startsAt ?? at), undefined, {
		portableId: exportedId, importedAt: at,
		...(row.confirmedJoin ? { membershipJoinedAt: row.confirmedJoin } : {}),
	});
	if (Object.keys(answers).length) await saveAnswers(ctx.kv, row.email, answers, { fillOnly: true });
	if (row.withdraw) await importWithdrawal(ctx.kv, row.email);
	if (row.withdrawOffers) await saveMembershipOfferPreference(ctx.kv, row.email, false);
	await repositories.memberEvent({ type: "member.imported", actor, email: row.email,
		resource: grant?.record.portableId ?? row.subscription ?? row.customer, occurrence: operation, at });
	await ctx.kv.compareAndSet(doneKey, null, true);
	return "Applied";
}

export async function runCsvImport(ctx: MemberToolsContext, repositories: EmCashRepositories, config: EmCashConfig,
	input: z.infer<typeof csvInput>, actor: string, now = new Date()) {
	const at = input.reviewedAt ?? now.toISOString();
	if (Date.parse(at) > now.getTime() + 1000 || now.getTime() - Date.parse(at) > 24 * 3600_000) inputError("Review this file again before applying it.");
	const { questions, revision } = await readQuestions(ctx.kv);
	const file = parseMemberCsv(input.csv, questions);
	if (input.offset >= file.length) inputError("Offset is past the end of the file.");
	const digest = await sha256Hex(input.csv);
	const review: Array<{ line: number; status: string; detail: string; email?: string }> = [];
	const ready = [];
	const bindings = [];
	const batch = file.slice(input.offset, input.offset + BATCH_SIZE);
	const legacy = await legacyReaderIds(ctx, new Set(batch.flatMap((parsed) => parsed.row?.email ?? [])));
	for (const parsed of batch) {
		if (!parsed.row) {
			review.push({ line: parsed.line, status: parsed.error ? "error" : "skipped", detail: parsed.error ?? parsed.ignored! });
			continue;
		}
		try {
			const result = await prepareRow(repositories, config, parsed.row, questions, input.linkStripe, at, legacy.get(parsed.row.email) ?? []);
			bindings.push([parsed.line, result.binding]);
			ready.push(result);
			review.push({ line: parsed.line, status: "ready", email: parsed.row.email, detail: result.description });
		} catch (error) {
			const message = error instanceof PluginRouteError ? error.message : "The row could not be verified. Check the connection and try again.";
			review.push({ line: parsed.line, status: "error", detail: message });
		}
	}
	const reviewKey = await sha256Hex(JSON.stringify([actor, digest, at, input.offset, input.linkStripe, revision, bindings]));
	if (input.action === "apply") {
		if (!input.reviewedAt || input.reviewKey !== reviewKey) throw new PluginRouteError("CONFLICT", "The file, questions or billing terms changed. Review again.", 409);
		for (const result of ready) {
			const item = review.find((r) => r.line === result.row.line)!;
			item.detail = await withMemberWrite(ctx.kv, result.row.email, () => applyRow(ctx, repositories, config, result, at, actor, digest + "/" + result.row.line + "/" + input.linkStripe));
			item.status = "applied";
		}
	}
	const nextOffset = input.offset + BATCH_SIZE;
	return { review, reviewedAt: at, reviewKey, total: file.length, nextOffset: nextOffset < file.length ? nextOffset : null };
}
