import { memberPaymentAlerts } from "../services/payment-alerts.js";
import { PluginRouteError, type KVAccess } from "emdash";
import { z } from "zod";
import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { EntitlementRecord } from "../types.js";
import type { MemberToolsContext } from "./context.js";
import { eventEnvelope } from "./events.js";
import { exportPage, portableId } from "./export.js";
import { sealCursor } from "./pagination.js";
import type { MemberRow } from "./transfer-format.js";
import { readAnswers } from "./profile.js";
import { journalKey } from "./member-write.js";
import { teamRole } from "../services/teams.js";
import { stackGiftEntitlements } from "../gift-access.js";

import { registerFilters, registerPage } from "./register.js";

export const lookupSchema = z.object({
	view: z.union([z.literal("new"), z.string().uuid()]).optional(),
	exactEmail: z.literal("1").optional(),
	resource: z.enum(["members", "plans", "entitlements", "subscriptions", "events"]),
	q: z.string().max(254).default(""), cursor: z.string().max(4096).optional(),
	limit: z.coerce.number().int().min(1).max(100).default(10), memberId: z.string().regex(/^[a-f0-9]{64}$/).optional(),
	type: z.string().max(80).optional(), register: z.enum(registerFilters).optional(), earlyOnly: z.boolean().optional(),
});

async function directoryPage(ctx: MemberToolsContext, cursor: string | undefined, limit: number) {
	const separator = cursor?.indexOf(":") ?? -1;
	const section = separator < 0 ? "readers" : cursor!.slice(0, separator);
	const next = separator < 0 ? undefined : cursor!.slice(separator + 1) || undefined;
	if (section !== "readers" && section !== "subscriptions" && section !== "entitlements" && section !== "team_seats") throw new PluginRouteError("INVALID_CURSOR", "Invalid member cursor.", 400);
	const page = await exportPage(ctx, { section, cursor: next, limit: Math.min(limit, 6) });
	const nextSection = { readers: "subscriptions:", subscriptions: "entitlements:", entitlements: "team_seats:", team_seats: null };
	const continuation = page.cursor ? section + ":" + page.cursor : nextSection[section];
	if (section === "readers") return { rows: page.rows, cursor: continuation };
	const rows: MemberRow[] = [];
	for (const item of page.rows) {
		if (!("record_type" in item) || typeof item.email !== "string") continue;
		const rawEmail = item.email;
		const row: MemberRow = item;
		const email = normalizeEmail(row.email);
		if (!email) continue;
		if (section === "entitlements" && row.source !== "manual" && row.source !== "import") continue;
		const hasReader = await ctx.storage.readers.query({ where: { emailKey: email }, limit: 1 });
		if (hasReader.items.length || (await ctx.storage.readers.query({ where: { email: rawEmail }, limit: 1 })).items.length) continue;
		if (row.stripe_customer_id && (await ctx.storage.readers.query({ where: { stripeCustomerId: row.stripe_customer_id }, limit: 1 })).items.length) continue;
		const billing = await ctx.storage.subscriptions.query({ where: { email: rawEmail }, limit: 1 });
		if (section === "subscriptions") {
			if (billing.items[0]?.id !== row.stripe_subscription_id) continue;
		} else {
			if (billing.items.length || row.stripe_subscription_id) continue;
			const grant = (await ctx.storage.entitlements.query({ where: { subjectId: memberSubjectId(email), source: "grant" }, limit: 1 })).items[0];
			if (section === "team_seats" ? !!grant && !grant.data.complimentaryTeam : !grant || (grant.data.portableId ?? await portableId("entitlement", grant.id)) !== row.record_id) continue;
		}
		rows.push(row);
	}
	return { rows, cursor: continuation };
}

export async function lookup(ctx: MemberToolsContext, input: z.infer<typeof lookupSchema>) {
	const { resource, cursor, limit, q, type, memberId } = input;
	if (resource === "members" && input.register) return registerPage(ctx, { ...input, exactEmail: input.exactEmail === "1", register: input.register });
	const query = q.toLowerCase();
	if (resource === "events") {
		const page = await ctx.storage.member_events.query({ where: { ...(memberId ? { memberId } : {}), ...(type ? { type } : {}) },
			orderBy: { occurredAt: "desc" }, limit, cursor });
		return { rows: page.items.filter(({ data }) => !query || data.id === query || data.type.includes(query)).map(({ data }) => ({
			...eventEnvelope(data), delivery: data.delivery, attempts: data.attempts, lastStatus: data.lastStatus,
		})), cursor: page.cursor ?? null };
	}
	const page = resource === "members" ? await directoryPage(ctx, cursor, limit) :
		await exportPage(ctx, { section: resource === "plans" ? "rules" : resource, limit, cursor });
	return { ...page, rows: page.rows.filter((row) => (!memberId || ("member_id" in row && row.member_id === memberId)) && (!query || Object.entries(row).some(([key, value]) =>
		["id", "name", "email", "plan", "status", "record_id", "member_id", "stripe_customer_id", "stripe_subscription_id", "source", "scopeKey"].includes(key) &&
		String(value ?? "").toLowerCase().includes(query)))) };
}

export function validMailbox(value: unknown) {
	const email = normalizeEmail(value);
	if (!email) throw new PluginRouteError("INVALID_INPUT", "Enter a valid member email.", 400);
	return email;
}

/** Called under the mailbox write lock. Keep the receipt after erasure so retrying an old
 * command cannot attach its note or grant to a later account with the same address. */
export async function runMemberCommand<T>(kv: KVAccess, email: string, actor: string, input: { action: string; operation: string },
	run: (startedAt: string) => Promise<T>) {
	const key = "member-tools:command:" + await sha256Hex(JSON.stringify([email, input.action, input.operation]));
	const digest = await sha256Hex(JSON.stringify([actor, input]));
	const prior = await kv.get<{ digest: string; startedAt: string; result?: T }>(key);
	if (prior && prior.digest !== digest) throw new PluginRouteError("CONFLICT", "The operation ID was already used for a different request.", 409);
	if (prior?.result !== undefined) return prior.result;
	const startedAt = prior?.startedAt ?? new Date().toISOString();
	if (!prior) await kv.set(key, { digest, startedAt });
	const result = await run(startedAt);
	await kv.set(key, { digest, startedAt, result });
	return result;
}

// An operator may search historical rows that predate emailKey, including mixed-case addresses.
// These associations are private to the operator. They never add subjects to a reader's session.
export async function accountRecords(repos: EmCashRepositories, email: string) {
	const allReaders = await repos.readers.listAll();
	const readers = allReaders.filter((r) => normalizeEmail(r.email) === email);
	const customers = new Set(readers.flatMap((r) => r.stripeCustomerId ? [r.stripeCustomerId] : []));
	const allSubscriptions = await repos.subscriptions.listAll();
	const teams: Array<{ id: string; plan: string; role: string; kind: "paid" | "complimentary" }> = allSubscriptions.flatMap(s => {
		const role = s.team && normalizeEmail(s.verifiedCheckoutEmail) === email ? "owner" : teamRole(s.team, email);
		return role ? [{ id: s.id, plan: s.ruleId, role, kind: "paid" }] : [];
	});
	const byMailbox = allSubscriptions.filter((s) => [s.email, s.verifiedCheckoutEmail].some((address) => normalizeEmail(address) === email));
	for (const s of byMailbox) if (s.stripeCustomerId) customers.add(s.stripeCustomerId);
	readers.push(...allReaders.filter((r) => !r.email && customers.has(r.stripeCustomerId ?? "")));
	const subscriptions = [...new Set([...byMailbox, ...allSubscriptions.filter((s) => customers.has(s.stripeCustomerId ?? ""))])];
	const wallets = new Set(readers.flatMap((r) => r.wallets ?? []));
	const sharedWallet = allReaders.some((r) => r.email && normalizeEmail(r.email) !== email && r.wallets?.some((w) => wallets.has(w)));
	const subjects = new Set([memberSubjectId(email), ...wallets]);
	for (const id of customers) subjects.add("stripe:" + id);
	for (const s of subscriptions) subjects.add("stripe:" + (s.stripeCustomerId ?? s.id));
	const allEntitlements = await repos.entitlements.listAll();
	for (const record of allEntitlements) {
		if (!record.complimentaryTeam || !record.ruleId) continue;
		const role = emailKeyFromMemberSubjectId(record.subjectId) === email ? "owner" : teamRole(record.complimentaryTeam, email);
		if (role) teams.push({ id: record.id, plan: record.ruleId, role, kind: "complimentary" });
	}
	const gifts = allEntitlements.filter(e => e.gift && [e.gift.buyer, e.gift.recipient].some(address => normalizeEmail(address) === email));
	const entitlements = allEntitlements.filter((e) => subjects.has(e.subjectId) ||
		(e.subjectType === "email" && normalizeEmail(e.subjectId.replace(/^email:/, "")) === email));
	return { readers, subscriptions, entitlements, gifts, teams, customers: [...customers], subjects: [...subjects], sharedWallet };
}

interface MemberNote { id: string; memberId: string; body: string; actor: string; createdAt: string }
export type { MemberNote };

export async function accountHistory(ctx: MemberToolsContext, repos: EmCashRepositories, email: string) {
	const { readers, subscriptions, entitlements, teams, gifts } = await accountRecords(repos, email);
	const memberId = await sha256Hex(email);
	const notes = await ctx.storage.member_notes.query({ where: { memberId }, orderBy: { createdAt: "desc" }, limit: 30 });
	const events = await lookup(ctx, { resource: "events", memberId, limit: 30, q: "" });
	events.cursor = await sealCursor(ctx.kv, "lookup/events", events.cursor);
	const nowIso = new Date().toISOString();
	const access = await Promise.all(stackGiftEntitlements(entitlements).map(async (e: EntitlementRecord) => ({
		id: e.source === "grant" && !e.gift ? e.id : await portableId("entitlement", e.id), plan: e.ruleId ?? e.ruleScopeKey ?? e.contentId,
		source: e.gift?.kind ?? e.source,
		status: e.status !== "active" ? e.status : e.suspendedAt ? "suspended" : e.startsAt && e.startsAt > nowIso ? "scheduled" : e.expiresAt && e.expiresAt <= nowIso ? "expired" : "active",
		start: e.gift?.redeemedAt ?? e.startsAt ?? e.createdAt, end: e.expiresAt,
		...(e.compTime ? { compTime: true, reason: e.note, grantedBy: e.grantedBy } : {}),
	})));
	const erasurePending = Boolean(await ctx.kv.get(journalKey(memberId)));
	const deliveries = await repos.membershipEmails.memberHistory(memberId);
	const paymentAlerts = await memberPaymentAlerts(ctx.storage.payment_alerts, email, [...entitlements, ...gifts], subscriptions);
	return { email, memberId, erasurePending, paymentAlerts, deliveries, found: !!(erasurePending || readers.length || subscriptions.length || entitlements.length || teams.length || gifts.length),
		teams: await Promise.all(teams.map(async team => ({ ...team, id: await portableId(team.kind === "paid" ? "subscription" : "entitlement", team.id) }))),
		gifts: await Promise.all(gifts.map(async record => ({ id: await portableId("entitlement", record.id), kind: record.gift!.kind,
			state: record.gift!.state, status: record.status, recipientMode: record.gift!.unassigned ? "open" : "named",
			buyer: normalizeEmail(record.gift!.buyer) === email, recipient: normalizeEmail(record.gift!.recipient) === email,
			deliveryAt: record.gift!.deliveryAt, redeemBy: record.gift!.redeemBy, redeemedAt: record.gift!.redeemedAt }))),
		profile: await readAnswers(ctx.kv, email), access, billing: subscriptions.map((s) => ({
			customer: s.stripeCustomerId, subscription: s.id, plan: s.ruleId, status: s.status, price: s.priceUsd, currency: s.currency ?? "usd",
		})), notes: notes.items.map(({ data }) => data), events };
}

type NoteRemoval = { memberId: string; actor: string; at: string };
const removedNoteKey = (id: string) => "member-tools:removed-note:" + id;

export async function addNote(ctx: MemberToolsContext, repositories: EmCashRepositories, email: string, body: string, actor: string, operation: string) {
	const memberId = await sha256Hex(email), id = await sha256Hex(memberId + "/" + operation);
	// A write may have saved the note before its command receipt. Retrying that
	// add after a removal must never restore the deleted private text.
	if (await ctx.kv.get<NoteRemoval>(removedNoteKey(id))) return;
	const note: MemberNote = { id, memberId, body, actor, createdAt: new Date().toISOString() };
	const created = await ctx.storage.member_notes.compareAndSet(id, null, note);
	if (!created.applied) {
		const previous = await ctx.storage.member_notes.get(id);
		if (previous?.body !== body || previous.actor !== actor) throw new PluginRouteError("CONFLICT", "The operation ID was already used for a different note.", 409);
	}
	await repositories.memberEvent({ type: "member.note_added", email, actor, resource: id, occurrence: id });
}

/** Called under the member write lock. Save the removal receipt before
 * deleting the text so an interrupted operation can finish its audit event. */
export async function removeNote(ctx: MemberToolsContext, repositories: EmCashRepositories, email: string, id: string, actor: string, at: string) {
	const memberId = await sha256Hex(email);
	const key = removedNoteKey(id);
	const stored = await ctx.storage.member_notes.getVersioned(id);
	const previous = await ctx.kv.get<NoteRemoval>(key);
	if ((stored && stored.value.memberId !== memberId) || (previous && previous.memberId !== memberId) || (!stored && !previous)) {
		throw new PluginRouteError("NOT_FOUND", "Note not found for this member.", 404);
	}
	const removal = previous ?? { memberId, actor, at };
	if (!previous && !(await ctx.kv.compareAndSet(key, null, removal)).applied) {
		throw new PluginRouteError("CONFLICT", "The note changed. Retry the removal.", 409);
	}
	if (stored && !(await ctx.storage.member_notes.compareAndDelete(id, stored.revision)).applied) {
		throw new PluginRouteError("CONFLICT", "The note changed. Retry the removal.", 409);
	}
	await repositories.memberEvent({ type: "member.note_removed", email, actor: removal.actor, resource: id, occurrence: id, at: removal.at });
}
