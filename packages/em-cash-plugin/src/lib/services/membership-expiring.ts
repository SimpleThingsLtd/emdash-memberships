import type { KVAccess } from "emdash";
import { z } from "zod";

import { emailKeyFromMemberSubjectId } from "../email.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { openCursor, sealCursor } from "../member-tools/pagination.js";
import type { EntitlementRecord, SubscriptionRecord } from "../types.js";
import { scheduledImportStop } from "./subscription-access.js";

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_WINDOW_DAYS = 14;
const MAX_WINDOW_DAYS = 90;

/** Mirrors the other MCP tools' page shape: cursor plus a bounded limit. */
export const expiringInput = z
	.object({
		cursor: z.string().max(4096).optional(),
		limit: z.number().int().min(1).max(100).default(25),
		/** How many days ahead to look. Default 14, capped at 90. */
		days: z.number().int().min(1).max(MAX_WINDOW_DAYS).default(DEFAULT_WINDOW_DAYS),
	})
	.strict();

export type ExpiringInput = z.infer<typeof expiringInput>;

export type ExpiringReason =
	| "cancellation_scheduled"
	| "payment_past_due"
	| "trial_ending"
	| "grant_ending"
	| "gift_ending"
	| "team_seat_ending";

export interface ExpiringMembership {
	reason: ExpiringReason;
	/** When access ends, if nothing changes before then. */
	endsAt: string;
	email: string | null;
	ruleId: string | null;
	scopeType: string | null;
	scopeKey: string | null;
	/** The subscription or entitlement ID this came from. */
	resource: string;
}

/**
 * Stage order a lookup walks through, one bounded storage query per call.
 * Each stage is backed by a single indexed query (`status`, or `status` +
 * `expiresAt`), so a call never scans more than one page of one collection,
 * matching the neighbouring MCP tools' pagination and staying well inside
 * Cloudflare D1's per-request query limits. A stage can report an empty
 * page before moving on, the same contract `members_find` already documents
 * ("continue … even when a filtered page is empty").
 *
 * Exported so a caller that wants one stage on its own (the "Ending soon"
 * admin page budgets passes per stage rather than sharing one pool across
 * all four; see `expiring-admin.ts`) can start there directly with the
 * cursor `` `${stage}:` ``: `decodeCursor` reads the empty sealed half as
 * "no inner cursor yet", exactly what `encodeCursor` already writes for a
 * stage's first page.
 */
export const STAGES = ["subscriptions_active", "subscriptions_past_due", "grants", "gifts"] as const;
type Stage = (typeof STAGES)[number];

function isStage(value: string): value is Stage {
	return (STAGES as readonly string[]).includes(value);
}

function decodeCursor(value: string | undefined): { stage: Stage; sealed: string | null } {
	if (value) {
		const separator = value.indexOf(":");
		const stage = separator === -1 ? value : value.slice(0, separator);
		if (isStage(stage)) {
			return { stage, sealed: separator === -1 ? null : value.slice(separator + 1) || null };
		}
	}
	return { stage: STAGES[0], sealed: null };
}

function encodeCursor(stage: Stage, sealed: string | null): string {
	return `${stage}:${sealed ?? ""}`;
}

function nextStage(stage: Stage): Stage | null {
	return STAGES[STAGES.indexOf(stage) + 1] ?? null;
}

function subscriptionEmail(record: SubscriptionRecord): string | null {
	return record.verifiedCheckoutEmail ?? record.email ?? null;
}

function entitlementEmail(record: EntitlementRecord): string | null {
	return record.subjectType === "member" ? emailKeyFromMemberSubjectId(record.subjectId) : null;
}

/**
 * A subscription scheduled to stop at a known date, whichever of Stripe's
 * two ways of saying so it carries. Returns null when nothing is
 * scheduled: an ordinarily renewing subscription is not "ending soon"
 * just because its current paid period has an end date.
 */
function cancellationRow(record: SubscriptionRecord): ExpiringMembership | null {
	const stop = scheduledImportStop(
		{ cancelAt: record.cancelAt, cancelAtPeriodEnd: record.cancelAtPeriodEnd },
		record.currentPeriodEnd,
		record.paidThrough,
	);
	if (!stop) return null;
	return {
		reason: "cancellation_scheduled",
		endsAt: stop,
		email: subscriptionEmail(record),
		ruleId: record.ruleId,
		scopeType: record.ruleScopeType,
		scopeKey: record.ruleScopeKey,
		resource: record.id,
	};
}

/**
 * A trial's own end date. `paidThrough` already equals the trial's end
 * while a subscription is trialing (decision 9: it only moves on a trial or
 * a paid invoice), so nothing new needs to be read. Whether a payment
 * method is on file is not something EmDash Memberships stores today (see
 * docs/MEMBERSHIPS_0_7_MCP.md), so every trial ending in the window is
 * listed rather than guessing.
 */
function trialRow(record: SubscriptionRecord): ExpiringMembership | null {
	if (!record.paidThrough) return null;
	return {
		reason: "trial_ending",
		endsAt: record.paidThrough,
		email: subscriptionEmail(record),
		ruleId: record.ruleId,
		scopeType: record.ruleScopeType,
		scopeKey: record.ruleScopeKey,
		resource: record.id,
	};
}

/** The date the configured grace period runs out for a past-due subscription. */
function pastDueRow(record: SubscriptionRecord, graceDays: number): ExpiringMembership | null {
	if (!record.paidThrough) return null;
	return {
		reason: "payment_past_due",
		endsAt: new Date(Date.parse(record.paidThrough) + graceDays * DAY_MS).toISOString(),
		email: subscriptionEmail(record),
		ruleId: record.ruleId,
		scopeType: record.ruleScopeType,
		scopeKey: record.ruleScopeKey,
		resource: record.id,
	};
}

function entitlementRow(record: EntitlementRecord): ExpiringMembership | null {
	if (!record.expiresAt) return null;
	const reason: ExpiringReason =
		record.teamManaged || record.complimentaryTeam || record.borrowedTeamSeats
			? "team_seat_ending"
			: record.gift
				? "gift_ending"
				: "grant_ending";
	return {
		reason,
		endsAt: record.expiresAt,
		email: entitlementEmail(record),
		ruleId: record.ruleId ?? null,
		scopeType: record.ruleScopeType ?? null,
		scopeKey: record.ruleScopeKey ?? null,
		resource: record.id,
	};
}

export interface ExpiringPage {
	items: ExpiringMembership[];
	cursor: string | null;
}

/**
 * One page of memberships that will lose access inside the window, read
 * with no new Stripe calls. Each call does exactly one indexed storage
 * query (bounded by `limit`, 100 at most) and filters that one page to the
 * window in memory; it never scans a whole collection. Keep calling with
 * the returned cursor until it is null.
 */
export async function membersEndingSoon(
	repositories: Pick<EmCashRepositories, "subscriptions" | "entitlements">,
	config: { subscriptionGraceDays: number },
	kv: KVAccess,
	input: ExpiringInput,
	now = new Date(),
): Promise<ExpiringPage> {
	const { stage, sealed } = decodeCursor(input.cursor);
	const purpose = "members-expiring:" + stage;
	const innerCursor = (await openCursor(kv, purpose, sealed ?? undefined)) ?? null;
	const nowIso = now.toISOString();
	const throughIso = new Date(now.getTime() + input.days * DAY_MS).toISOString();
	const inWindow = (item: ExpiringMembership | null): item is ExpiringMembership =>
		item !== null && item.endsAt >= nowIso && item.endsAt <= throughIso;

	const finish = async (items: Array<ExpiringMembership | null>, pageCursor: string | null): Promise<ExpiringPage> => {
		const continuing = pageCursor ? stage : nextStage(stage);
		const continuingInner = pageCursor ?? null;
		const cursor =
			continuing === null
				? null
				: encodeCursor(continuing, continuingInner ? await sealCursor(kv, "members-expiring:" + continuing, continuingInner) : null);
		return { items: items.filter(inWindow), cursor };
	};

	if (stage === "subscriptions_active") {
		const page = await repositories.subscriptions.listEndingSoon({
			statuses: ["active", "trialing"],
			limit: input.limit,
			cursor: innerCursor,
		});
		return finish(
			page.records.map((record) => cancellationRow(record) ?? (record.status === "trialing" ? trialRow(record) : null)),
			page.cursor,
		);
	}
	if (stage === "subscriptions_past_due") {
		const page = await repositories.subscriptions.listEndingSoon({
			statuses: ["past_due"],
			limit: input.limit,
			cursor: innerCursor,
		});
		return finish(
			page.records.map((record) => cancellationRow(record) ?? pastDueRow(record, config.subscriptionGraceDays)),
			page.cursor,
		);
	}
	if (stage === "grants") {
		const page = await repositories.entitlements.listEndingSoon({
			source: "grant",
			from: nowIso,
			through: throughIso,
			limit: input.limit,
			cursor: innerCursor,
		});
		return finish(page.records.map(entitlementRow), page.cursor);
	}
	const page = await repositories.entitlements.listEndingSoon({
		giftKinds: ["gift", "founding"],
		from: nowIso,
		through: throughIso,
		limit: input.limit,
		cursor: innerCursor,
	});
	return finish(page.records.map(entitlementRow), page.cursor);
}
