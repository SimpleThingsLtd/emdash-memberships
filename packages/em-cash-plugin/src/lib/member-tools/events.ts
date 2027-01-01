import { normalizeEmail } from "../email.js";
import { type StorageCollection } from "emdash";
import type { Answers } from "./profile.js";
import { sha256Hex } from "../rate-limit.js";

export const memberEventTypes = [
	"member.created", "member.imported", "member.profile_updated", "member.granted", "member.revoked",
	"member.suspended", "member.resumed", "member.plan_requested", "member.plan_request_approved", "member.plan_request_rejected",
	"member.note_added", "member.note_removed", "member.signed_out", "member.erased", "member.consent_changed",
	"member.customer_linked", "subscription.change_requested", "subscription.updated", "purchase.completed", "purchase.refunded",
	"member.plans_changed", "checkout.completed", "subscription.cancel_scheduled", "subscription.ended", "payment.failed",
	"gift.purchased", "gift.redeemed", "team.created", "team.member_joined", "team.member_removed", "download.fetched",
	"settings.questions_changed", "settings.webhook_changed", "members.exported",
] as const;
export type MemberEventType = typeof memberEventTypes[number];
export interface PlanChange { before: string[]; after: string[] }
export interface EventTarget { id: string; generation: string; pull: boolean; profile?: Answers }
export interface MemberEvent {
	version: 1;
	id: string;
	type: MemberEventType;
	memberId: string | null;
	resourceId: string | null;
	actor: string | null;
	occurredAt: string;
	planChange?: PlanChange;
}
export interface StoredEvent extends MemberEvent {
	delivery: "pending" | "delivered" | "failed" | "off" | "waiting";
	attempts: number;
	nextAttempt: string;
	destination: string | null;
	lastStatus?: number;
	planPending?: boolean;
	deferPlan?: DeferredPlanCheck;
	planDependents?: string[];
	fanout?: "pending";
	targets?: EventTarget[];
	queuedAt?: string;
}
export interface IntegrationDelivery extends StoredEvent {
	destination: string;
	generation: string;
	queuedAt: string;
	profile?: Answers;
	hasProfile?: boolean;
}
export type DeferredPlanCheck = { kind: "subscription" | "grant"; id: string };
export interface EventInput {
	deferPlan?: DeferredPlanCheck;
	/** Hashed seat holders whose effective plans follow this operation. Internal to the outbox. */
	planDependents?: string[];
	planChange?: PlanChange;
	type: MemberEventType;
	email?: string | null;
	resource?: string | null;
	actor?: string | null;
	/** Stable identifier of the business operation, including its resource and revision. */
	occurrence: string;
	at?: string;
}
export function eventEnvelope(row: StoredEvent): MemberEvent {
	const { version, id, type, memberId, resourceId, actor, occurredAt } = row;
	return { version, id, type, memberId, resourceId, actor, occurredAt, ...(row.planChange && { planChange: row.planChange }) };
}
export async function planMemberIds(addresses: readonly string[]): Promise<string[]> {
	const emails = new Set(addresses.map(normalizeEmail).filter((email): email is string => email !== null));
	return Promise.all(Array.from(emails, email => sha256Hex(email)));
}

export function httpsDestination(raw?: string | null) {
	if (!raw || !URL.canParse(raw)) return null;
	const url = new URL(raw);
	return url.protocol === "https:" && !url.username && !url.password && !url.search && !url.hash ? url.href : null;
}
export function webhookDestination(env = process.env) {
	const url = httpsDestination(env.EM_CASH_MEMBER_WEBHOOK_URL);
	const secret = env.EM_CASH_MEMBER_WEBHOOK_SECRET;
	return url && secret && secret.length >= 32 ? { url, secret } : null;
}

export async function recordMemberEvent(store: StorageCollection<StoredEvent>, input: EventInput, targets: EventTarget[] = []) {
	const id = await sha256Hex(input.type + "/" + input.occurrence);
	const occurredAt = input.at ?? new Date().toISOString();
	const target = webhookDestination();
	const row: StoredEvent = {
		version: 1, id, type: input.type, memberId: input.email ? await sha256Hex(input.email) : null,
		resourceId: input.resource ? await sha256Hex(input.resource) : null, actor: input.actor ?? null, occurredAt,
		delivery: target ? "pending" : "off", attempts: 0, nextAttempt: occurredAt,
		destination: target ? await sha256Hex(target.url) : null,
		...(input.deferPlan && { planPending: true, deferPlan: input.deferPlan }),
		...(input.planDependents?.length && { planPending: true, planDependents: input.planDependents }),
		...(input.planChange && { planChange: input.planChange }),
		...(targets.length && { fanout: "pending" as const, targets, queuedAt: input.planChange ? occurredAt : new Date().toISOString() }),
	};
	await store.compareAndSet(id, null, row);
	return id;
}

const standingEvents = new Set(["member.created", "member.granted", "member.revoked", "member.imported", "member.customer_linked",
	"subscription.updated", "gift.redeemed", "team.created", "team.member_joined", "team.member_removed", "purchase.refunded"]);
export function standingMailbox(input: EventInput) {
	return !input.deferPlan && standingEvents.has(input.type) ? normalizeEmail(input.email) : null;
}
