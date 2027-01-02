import { PluginRouteError } from "emdash";
import { emailKeyFromMemberSubjectId } from "../email.js";
import { isMembershipRule } from "../subscription-plans.js";
import { validateAnswers, type Question } from "../member-tools/profile.js";
import { membershipRequestId } from "../repositories/membership-requests.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { freeJoinGrantId } from "./free-plans.js";
import { findLiveGrant, grantMembership } from "./grants.js";
import { queueMembershipNotice } from "./lifecycle-delivery.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";
import { currentSession } from "./reader-session.js";
import { buildMembershipRequestsPage } from "../ui/membership-requests.js";
import type {
	AdminInteraction,
	BlockResponse,
	EmCashConfig,
	MembershipRequestRecord,
	MembershipRequestStatus,
	RuleRecord,
} from "../types.js";

/*
 * Plans on request (0.7). A verified reader applies for a plan the
 * publisher marked as needing approval; the application is stored pending
 * and grants nothing. Approving a free plan writes an ordinary owner-grant
 * entitlement through `grantMembership`. Approving a paid plan records an
 * approval that lets the reader start Stripe Checkout for it (checked in
 * `startVerifiedSubscriptionCheckout`); it never creates a subscription itself.
 */

export const REQUEST_SIGN_IN_REQUIRED =
	"Sign in with a verified email link first, then apply from the membership page.";
export const REQUEST_PLAN_INVALID = "This plan is not accepting applications.";
export const REQUEST_RECEIVED_MESSAGE =
	"If you don't already have an application for this plan, it has been received. The publisher will let you know their decision.";
export const DECISION_NOT_FOUND = "Application not found.";
export const DECISION_ALREADY_MADE = "This application was already decided.";
export const DECISION_CHANGED = "Someone else just decided this application. Reload and try again.";
export const DECISION_PLAN_GONE = "The plan for this application no longer exists.";
export const DECISION_NOTE_MAX_LENGTH = 500;

/** The session's one unambiguous proved address, or null (not signed in, or more than one). */
export async function sessionMemberEmail(
	repositories: EmCashRepositories,
	request: Request,
	now: Date,
): Promise<string | null> {
	const session = await currentSession(repositories, request, now);
	const mailboxes = session?.session.subjects.filter((subject) => subject.subjectType === "member") ?? [];
	return mailboxes.length === 1 ? emailKeyFromMemberSubjectId(mailboxes[0]!.subjectId) : null;
}

/**
 * A verified reader applies for a plan that needs approval, optionally
 * answering the site's profile questions. One pending (or approved)
 * application per reader and plan; the response never says whether this
 * reader already had one, including between "already applied" and "just
 * applied": both answer `{ ok: true, message: REQUEST_RECEIVED_MESSAGE }`.
 */
export async function applyForPlan(input: {
	repositories: EmCashRepositories;
	request: Request;
	ruleId: unknown;
	answers?: Record<string, unknown>;
	profileQuestions: Question[];
	now?: Date;
}): Promise<{ ok: boolean; message: string }> {
	const now = input.now ?? new Date();
	const email = await sessionMemberEmail(input.repositories, input.request, now);
	if (!email) return { ok: false, message: REQUEST_SIGN_IN_REQUIRED };
	const rule =
		typeof input.ruleId === "string" && input.ruleId ? await input.repositories.rules.get(input.ruleId) : null;
	if (!rule || rule.requiredPlanId || !isMembershipRule(rule) || !rule.requiresApproval) {
		return { ok: false, message: REQUEST_PLAN_INVALID };
	}
	const answers = validateAnswers(input.profileQuestions, input.answers ?? {}, false);
	const result = await input.repositories.membershipRequests.apply({ rule, emailKey: email, answers, now: now.toISOString() });
	if (result.applied) {
		await input.repositories.memberEvent({
			type: "member.plan_requested",
			email,
			resource: rule.id,
			occurrence: (await membershipRequestId(rule.id, email)) + "/" + result.record.createdAt,
			at: result.record.createdAt,
		});
	}
	return { ok: true, message: REQUEST_RECEIVED_MESSAGE };
}

export type DecisionResult =
	| { ok: true; record: MembershipRequestRecord; already: boolean }
	| { ok: false; error: string };

/**
 * Approves or rejects a pending application. Idempotent and race-safe: a
 * second caller that finds the same decision already made is told so
 * without erroring, and a conflicting decision (or a vanished application)
 * is refused. Rejecting sends nothing by default.
 */
export async function decideMembershipRequest(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	emails: MembershipEmailRuntime;
	id: unknown;
	approve: boolean;
	note?: unknown;
	actor: string;
	now?: Date;
}): Promise<DecisionResult> {
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const stored =
		typeof input.id === "string" && input.id ? await input.repositories.membershipRequests.getVersioned(input.id) : null;
	if (!stored) return { ok: false, error: DECISION_NOT_FOUND };
	const { record } = stored;
	let revision = stored.revision;
	const desired: MembershipRequestStatus = input.approve ? "approved" : "rejected";
	if (record.status !== "pending") {
		if (record.status === desired) return { ok: true, record, already: true };
		return { ok: false, error: DECISION_ALREADY_MADE };
	}
	const note =
		typeof input.note === "string" && input.note.trim()
			? input.note.trim().slice(0, DECISION_NOTE_MAX_LENGTH)
			: null;
	const { repositories } = input;
	const rule = input.approve || record.freeApproval ? await repositories.rules.get(record.ruleId) : null;
	const freeDecision = !!record.freeApproval || (input.approve && rule?.model === "free");
	const actor = input.approve && record.freeApproval ? record.freeApproval.actor : input.actor;
	const decided: MembershipRequestRecord = {
		...record,
		status: desired,
		decidedAt: nowIso,
		decidedBy: actor,
		note: input.approve && record.freeApproval ? record.freeApproval.note : note,
		updatedAt: nowIso,
	};
	delete decided.freeApproval;

	async function persist(): Promise<string | null> {
		if (freeDecision) {
			// Only the winning revision may start a grant. A normal rejection
			// can still win before the claim, even from another Worker.
			if (!record.freeApproval) {
				const claimed = { ...record, freeApproval: { actor, note }, updatedAt: nowIso };
				if (!(await repositories.membershipRequests.saveIfUnchanged(claimed, revision))) return DECISION_CHANGED;
			}
			const current = await repositories.membershipRequests.getVersioned(record.id);
			if (!current?.record.freeApproval || current.record.status !== "pending" ||
				(record.freeApproval && current.revision !== revision)) return DECISION_CHANGED;
			revision = current.revision;
			const activeRule = await repositories.rules.get(record.ruleId);
			if (activeRule?.model !== "free") {
				// Deletion preserves existing grants. After a crash allow exactly
				// the decision consistent with access, without creating a new grant.
				const grant = await findLiveGrant({ repositories, email: record.emailKey, ruleId: record.ruleId, now });
				if (input.approve && !grant) return DECISION_PLAN_GONE;
				if (!input.approve && grant) return DECISION_ALREADY_MADE;
			} else {
				if (!input.approve) return DECISION_ALREADY_MADE;
				const id = await freeJoinGrantId(record.emailKey, record.ruleId);
				const grant = await grantMembership({ repositories, email: record.emailKey, ruleId: record.ruleId, grantedBy: null, id, now });
				if (!grant.ok) return grant.error;
			}
		} else if (input.approve && !rule) {
			return DECISION_PLAN_GONE;
		}
		return await repositories.membershipRequests.saveIfUnchanged(decided, revision) ? null : DECISION_CHANGED;
	}

	// Serialize recovery with any in-flight grant. The durable claim survives
	// an interrupted Worker even after the existing rule mutation lease expires.
	try {
		const error = freeDecision ? await repositories.rules.withMutation(persist) : await persist();
		if (error) return { ok: false, error };
	} catch (error) {
		if (error instanceof PluginRouteError && error.code === "RULES_BUSY") return { ok: false, error: DECISION_CHANGED };
		throw error;
	}
	await input.repositories.memberEvent({
		type: input.approve ? "member.plan_request_approved" : "member.plan_request_rejected",
		email: record.emailKey,
		actor,
		resource: record.id,
		occurrence: record.id + "/" + nowIso,
		at: nowIso,
	});
	if (input.approve && rule && !freeDecision) {
		await queueMembershipNotice({
			repositories: input.repositories,
			config: input.config,
			runtime: input.emails,
			kind: "member.plan_approved",
			eventId: record.id + "/" + nowIso,
			recipient: record.emailKey,
			planName: rule.name ?? "Membership",
		});
	}
	return { ok: true, record: decided, already: false };
}

const DECIDE_PREFIX = "membership_request_decide:";

/**
 * The `/members/requests` admin page. Only an administrator reaches it
 * (`requireAdministrator` runs for every `/members...` page before this).
 */
export async function membershipRequestsAdminPage(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	emails: MembershipEmailRuntime;
	ui: AdminInteraction;
	actorId: string;
	now?: Date;
}): Promise<BlockResponse> {
	let toast: BlockResponse["toast"];
	if (input.ui.type === "form_submit" && input.ui.action_id?.startsWith(DECIDE_PREFIX)) {
		const id = input.ui.action_id.slice(DECIDE_PREFIX.length);
		const approve = input.ui.values?.decision !== "reject";
		const result = await decideMembershipRequest({
			repositories: input.repositories,
			config: input.config,
			emails: input.emails,
			id,
			approve,
			note: input.ui.values?.note,
			actor: input.actorId,
			now: input.now,
		});
		toast = result.ok
			? { type: "success", message: approve ? "Application approved." : "Application rejected." }
			: { type: "error", message: result.error };
	}
	const page = await input.repositories.membershipRequests.listPending(50);
	const rules = page.items.length ? await input.repositories.rules.getMany(page.items.map((item) => item.ruleId)) : new Map();
	return buildMembershipRequestsPage({ pending: page.items, rules, toast });
}
