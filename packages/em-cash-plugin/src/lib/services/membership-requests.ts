import { emailKeyFromMemberSubjectId } from "../email.js";
import { isMembershipRule } from "../subscription-plans.js";
import { validateAnswers, type Question } from "../member-tools/profile.js";
import { membershipRequestId } from "../repositories/membership-requests.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { freeJoinGrantId } from "./free-plans.js";
import { grantMembership } from "./grants.js";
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
 * `handlePlanCheckout`); it never creates a subscription itself.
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
	// Claim before granting. A rejection either wins the same revision or sees
	// the claim. An interrupted approval resumes with the same grant ID.
	if (record.freeApproval && !input.approve) return { ok: false, error: DECISION_ALREADY_MADE };
	const actor = record.freeApproval?.actor ?? input.actor;
	let rule: RuleRecord | null = null;
	if (input.approve) {
		rule = await input.repositories.rules.get(record.ruleId);
		if (!rule) return { ok: false, error: DECISION_PLAN_GONE };
		if (record.freeApproval && rule.model !== "free") return { ok: false, error: DECISION_PLAN_GONE };
		if (rule.model === "free") {
			if (!record.freeApproval) {
				const claimed = { ...record, freeApproval: { actor, note }, updatedAt: nowIso };
				if (!(await input.repositories.membershipRequests.saveIfUnchanged(claimed, revision))) {
					return { ok: false, error: DECISION_CHANGED };
				}
				const current = await input.repositories.membershipRequests.getVersioned(record.id);
				if (!current?.record.freeApproval || current.record.status !== "pending") return { ok: false, error: DECISION_CHANGED };
				revision = current.revision;
			}
			const id = await freeJoinGrantId(record.emailKey, rule.id);
			const grant = await grantMembership({ repositories: input.repositories, email: record.emailKey, ruleId: rule.id, grantedBy: null, id, now });
			if (!grant.ok) return { ok: false, error: grant.error };
		}
	}
	const decided: MembershipRequestRecord = {
		...record,
		status: desired,
		decidedAt: nowIso,
		decidedBy: actor,
		note: record.freeApproval ? record.freeApproval.note : note,
		updatedAt: nowIso,
	};
	delete decided.freeApproval;
	if (!(await input.repositories.membershipRequests.saveIfUnchanged(decided, revision))) {
		return { ok: false, error: DECISION_CHANGED };
	}
	await input.repositories.memberEvent({
		type: input.approve ? "member.plan_request_approved" : "member.plan_request_rejected",
		email: record.emailKey,
		actor,
		resource: record.id,
		occurrence: record.id + "/" + nowIso,
		at: nowIso,
	});
	if (input.approve && rule && rule.model !== "free") {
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
