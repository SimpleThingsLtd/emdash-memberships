import { PluginRouteError, type StorageCollection } from "emdash";
import { z } from "zod";
import { normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { compTimeSchema } from "../services/capabilities-admin.js";
import { grantCompTime } from "../services/comp-time.js";
import { isCapabilityPlan } from "../services/named-capabilities.js";
import type { RuleScopeType } from "../types.js";
import type { MemberToolsContext } from "./context.js";
import { openCursor, sealCursor } from "./pagination.js";

const batchId = z.uuid();
const previewInput = compTimeSchema.pick({ days: true, reason: true, planId: true }).extend({
	action: z.literal("preview"), id: batchId, addresses: z.array(z.string().max(512)).min(1).max(200),
}).strict();
export const bulkInput = z.discriminatedUnion("action", [
	previewInput,
	z.object({ action: z.literal("list"), cursor: z.string().max(4096).optional() }).strict(),
	z.object({ action: z.literal("get"), id: batchId }).strict(),
	z.object({ action: z.literal("apply"), id: batchId }).strict(),
]);

interface ReviewRow {
	line: number;
	address: string | null;
	status: "ready" | "invalid" | "duplicate" | "applied" | "erased";
	key?: string;
	grantId?: string;
	startsAt?: string;
	expiresAt?: string | null;
}
export interface GrantBatch {
	id: string;
	digest: string;
	createdAt: string;
	reviewedBy: string;
	approvedBy?: string;
	approvedAt?: string;
	planId: string;
	planName: string;
	scopeType: RuleScopeType;
	scopeKey: string;
	days: number;
	reason: string;
	rows: ReviewRow[];
}
export function batchSummary(batch: GrantBatch) {
	return { id: batch.id, createdAt: batch.createdAt, reviewedBy: batch.reviewedBy, approvedBy: batch.approvedBy,
		plan: batch.planName, days: batch.days, ready: batch.rows.filter(row => row.status === "ready").length,
		applied: batch.rows.filter(row => row.status === "applied").length };
}
const conflict = (message: string): never => { throw new PluginRouteError("CONFLICT", message, 409); };

async function savedBatch(store: StorageCollection<GrantBatch>, id: string) {
	const stored = await store.getVersioned(id);
	if (!stored) throw new PluginRouteError("NOT_FOUND", "This reviewed batch could not be found.", 404);
	return stored;
}

async function preview(ctx: MemberToolsContext, repos: EmCashRepositories, input: z.infer<typeof previewInput>, actor: string) {
	const { id, addresses, planId, days, reason } = input;
	const digest = await sha256Hex(JSON.stringify([actor, planId, days, reason, addresses]));
	const store = ctx.storage.member_grant_batches;
	const prior = await store.get(id);
	if (prior) return prior.digest === digest ? prior : conflict("The batch ID already belongs to a different review.");
	const plan = await repos.rules.get(planId);
	if (!plan || !isCapabilityPlan(plan)) throw new PluginRouteError("INVALID_PLAN", "Choose a saved membership plan.", 400);
	const seen = new Set<string>();
	const rows: ReviewRow[] = [];
	for (const [index, raw] of addresses.entries()) {
		const address = normalizeEmail(raw);
		const line = index + 1;
		if (!address) rows.push({ line, address: raw, status: "invalid" });
		else if (seen.has(address)) rows.push({ line, address, status: "duplicate" });
		else {
			seen.add(address);
			rows.push({ line, address, status: "ready", key: "bulk:" + id + ":" + await sha256Hex(address) });
		}
	}
	const batch: GrantBatch = { id, digest, createdAt: new Date().toISOString(), reviewedBy: actor,
		planId, planName: plan.name || plan.id, scopeType: plan.scopeType, scopeKey: plan.scopeKey, days, reason, rows };
	if ((await store.compareAndSet(id, null, batch)).applied) return batch;
	const raced = await savedBatch(store, id);
	return raced.value.digest === digest ? raced.value : conflict("The batch ID already belongs to a different review.");
}

/** Commit one reviewed recipient per host request. A lost response before or after either write reuses the same grant. */
async function apply(ctx: MemberToolsContext, repos: EmCashRepositories, id: string, actor: string) {
	const store = ctx.storage.member_grant_batches;
	let saved = await savedBatch(store, id);
	const row = saved.value.rows.find(row => row.status === "ready");
	if (!row?.address || !row.key) return saved.value;
	if (!saved.value.approvedBy) {
		const approved = { ...saved.value, approvedBy: actor, approvedAt: new Date().toISOString() };
		await store.compareAndSet(id, saved.revision, approved);
		saved = await savedBatch(store, id);
		if (!saved.value.approvedBy) return conflict("The review changed. Reload this batch to continue.");
	}
	if (saved.value.rows[row.line - 1]?.status !== "ready") return saved.value;
	const batch = saved.value;
	const grant = await grantCompTime({ repositories: repos, kv: ctx.kv, actor: batch.approvedBy!, reason: batch.reason,
		email: row.address, planId: batch.planId, days: batch.days, key: row.key, review: { at: batch.createdAt, scopeType: batch.scopeType, scopeKey: batch.scopeKey } });
	for (let attempt = 0; attempt < 8; attempt++) {
		const current = saved.value.rows[row.line - 1];
		if (current?.status !== "ready") return saved.value;
		const rows = [...saved.value.rows];
		rows[row.line - 1] = { ...current, status: "applied", grantId: grant.id, startsAt: grant.startsAt, expiresAt: grant.expiresAt };
		const next = { ...saved.value, rows };
		if ((await store.compareAndSet(id, saved.revision, next)).applied) return next;
		saved = await savedBatch(store, id);
	}
	return conflict("Another administrator is updating this batch. Resume it to confirm progress.");
}

export async function bulkGrants(ctx: MemberToolsContext, repos: EmCashRepositories, input: z.infer<typeof bulkInput>, actor: string) {
	const store = ctx.storage.member_grant_batches;
	switch (input.action) {
		case "preview": return preview(ctx, repos, input, actor);
		case "apply": return apply(ctx, repos, input.id, actor);
		case "get": return (await savedBatch(store, input.id)).value;
		case "list": {
			const purpose = "member-grant-batches";
			const page = await store.query({ orderBy: { createdAt: "desc" }, limit: 10, cursor: await openCursor(ctx.kv, purpose, input.cursor) });
			return { batches: page.items.map(({ data }) => batchSummary(data)), cursor: await sealCursor(ctx.kv, purpose, page.cursor ?? null) };
		}
	}
}

/** Under the mailbox erasure lock, retire any reviewed work and remove its recipient address. */
export async function eraseBatchRecipient(store: StorageCollection<GrantBatch>, email: string) {
	let cursor: string | undefined;
	do {
		const page = await store.query({ limit: 100, cursor, orderBy: { createdAt: "asc" } });
		for (const { id, data } of page.items) {
			if (!data.rows.some(row => row.address === email)) continue;
			for (let retry = 0; retry < 8; retry++) {
				const saved = await savedBatch(store, id);
				const rows = saved.value.rows.map(row => row.address === email ? { line: row.line, address: null, status: "erased" as const } : row);
				if ((await store.compareAndSet(id, saved.revision, { ...saved.value, rows })).applied) break;
				if (retry === 7) conflict("A reviewed batch changed. Retry erasing this member.");
			}
		}
		cursor = page.cursor;
	} while (cursor);
}
