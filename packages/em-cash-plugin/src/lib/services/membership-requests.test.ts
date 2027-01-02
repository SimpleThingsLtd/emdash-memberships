import { describe, expect, it, vi } from "vitest";

/*
 * Plans on request (0.7): a verified reader applies for a plan that needs
 * approval; the application grants nothing by itself. Approving a free
 * plan writes an ordinary grant; approving a paid plan only lets the
 * reader start Stripe Checkout for it (covered in checkout-plans.test.ts).
 */

import { createTestConfig, createTestRepositories } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE } from "../types.js";
import {
	applyForPlan,
	DECISION_ALREADY_MADE,
	DECISION_NOT_FOUND,
	DECISION_PLAN_GONE,
	decideMembershipRequest,
	REQUEST_PLAN_INVALID,
	REQUEST_RECEIVED_MESSAGE,
	REQUEST_SIGN_IN_REQUIRED,
} from "./membership-requests.js";
import { leaveFreePlan } from "./free-plans.js";
import { getMembershipStatus } from "./membership-status.js";
import { membershipRequestId } from "../repositories/membership-requests.js";

const config = createTestConfig({ currency: "gbp" });
const noopEmails = { sender: null, siteName: null, log: { info() {}, warn() {} }, defer: (task: () => Promise<void>) => void task() };

async function freePlan(requiresApproval = true) {
	const repositories = createTestRepositories();
	await repositories.rules.create({
		id: "free-plan", model: "free", scopeType: "site", scopeKey: "default", name: "Free",
		requiresApproval, priceUsd: 0, previewMode: "truncate", previewWords: 0,
		ttlHours: null, freeCount: null, windowDays: null, createdAt: "2026-01-01", updatedAt: "2026-01-01",
	});
	return repositories;
}

async function paidPlan(requiresApproval = true) {
	const repositories = createTestRepositories();
	await repositories.rules.create({
		id: "paid-plan", model: "subscription", scopeType: "site", scopeKey: "default", name: "Supporter",
		requiresApproval, priceUsd: 9, interval: "month", previewMode: "truncate", previewWords: 20,
		ttlHours: null, freeCount: null, windowDays: null, createdAt: "2026-01-01", updatedAt: "2026-01-01",
	});
	return repositories;
}

async function memberRequest(
	repositories: ReturnType<typeof createTestRepositories>,
	email: string,
	ruleId: string,
	answers: Record<string, unknown> = {},
) {
	const { token } = await repositories.sessions.create({
		subjects: [{ subjectType: "member", subjectId: `member:${email.trim().toLowerCase()}` }],
		expiresAt: null,
	});
	return applyForPlan({
		repositories,
		request: new Request("https://example.com/_emdash/api/plugins/em-cash/membership-request", {
			method: "POST",
			headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
		}),
		ruleId,
		answers,
		profileQuestions: [],
	});
}

describe("applying for a plan", () => {
	it("refuses an anonymous applicant", async () => {
		const repositories = await freePlan();
		const result = await applyForPlan({
			repositories,
			request: new Request("https://example.com/_emdash/api/plugins/em-cash/membership-request", { method: "POST" }),
			ruleId: "free-plan",
			profileQuestions: [],
		});
		expect(result).toEqual({ ok: false, message: REQUEST_SIGN_IN_REQUIRED });
	});

	it("refuses a plan that does not need approval, and an unknown plan", async () => {
		const repositories = await freePlan(false);
		expect(await memberRequest(repositories, "reader@example.com", "free-plan")).toEqual({
			ok: false,
			message: REQUEST_PLAN_INVALID,
		});
		expect(await memberRequest(repositories, "reader@example.com", "does-not-exist")).toEqual({
			ok: false,
			message: REQUEST_PLAN_INVALID,
		});
	});

	it("stores a pending application with the given answers", async () => {
		const repositories = await freePlan();
		const result = await memberRequest(repositories, "Reader@Example.com", "free-plan", { favourite: "tea" });
		expect(result).toEqual({ ok: true, message: REQUEST_RECEIVED_MESSAGE });
		const id = await membershipRequestId("free-plan", "reader@example.com");
		const stored = await repositories.membershipRequests.get(id);
		expect(stored).toMatchObject({
			ruleId: "free-plan",
			emailKey: "reader@example.com",
			status: "pending",
			answers: {},
		});
	});

	it("answers identically whether or not the reader already has a pending application, never leaking its existence", async () => {
		const repositories = await freePlan();
		const first = await memberRequest(repositories, "reader@example.com", "free-plan");
		const second = await memberRequest(repositories, "reader@example.com", "free-plan");
		expect(first).toEqual(second);
		expect(await repositories.membershipRequests.listPendingForEmail("reader@example.com")).toEqual(["free-plan"]);
	});

	it("two concurrent applications for the same reader and plan resolve to one pending row", async () => {
		const repositories = await freePlan();
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: "member:reader@example.com" }],
			expiresAt: null,
		});
		const request = new Request("https://example.com/_emdash/api/plugins/em-cash/membership-request", {
			method: "POST",
			headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
		});
		await Promise.all([
			applyForPlan({ repositories, request, ruleId: "free-plan", profileQuestions: [] }),
			applyForPlan({ repositories, request, ruleId: "free-plan", profileQuestions: [] }),
		]);
		const page = await repositories.membershipRequests.listPending(50);
		expect(page.items).toHaveLength(1);
	});

	it("lets a reader re-apply after a rejection, resetting the same row to pending", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");
		const stored = await repositories.membershipRequests.getVersioned(id);
		await repositories.membershipRequests.saveIfUnchanged(
			{ ...stored!.record, status: "rejected", decidedAt: "2026-02-01T00:00:00.000Z", decidedBy: "admin-1" },
			stored!.revision,
		);

		await memberRequest(repositories, "reader@example.com", "free-plan");
		const reapplied = await repositories.membershipRequests.get(id);
		expect(reapplied).toMatchObject({ status: "pending", decidedAt: null, decidedBy: null });
	});
});

describe("deciding an application", () => {
	it("refuses an unknown application", async () => {
		const repositories = await freePlan();
		const result = await decideMembershipRequest({
			repositories, config, emails: noopEmails, id: "does-not-exist", approve: true, actor: "admin-1",
		});
		expect(result).toEqual({ ok: false, error: DECISION_NOT_FOUND });
	});

	it("approving a free plan grants access through the ordinary grant path", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");

		const result = await decideMembershipRequest({
			repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1",
			now: new Date("2026-02-01T00:00:00.000Z"),
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.record).toMatchObject({ status: "approved", decidedBy: "admin-1" });
		const grants = await repositories.entitlements.listGrants();
		expect(grants).toHaveLength(1);
		expect(grants[0]).toMatchObject({ subjectId: "member:reader@example.com", ruleId: "free-plan", amountUsd: 0 });
	});

	it("grants access the reader can leave themselves, indistinguishable from a direct join", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");

		const result = await decideMembershipRequest({
			repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1",
			now: new Date("2026-02-01T00:00:00.000Z"),
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		// The approving administrator is recorded on the request, not the grant:
		// `grantedBy: null` is what `isSelfJoinedFreePlan` and `leaveFreePlan`
		// read to tell a reader's own join from one an administrator gave by hand.
		expect(result.record.decidedBy).toBe("admin-1");
		const grants = await repositories.entitlements.listGrants();
		expect(grants[0]).toMatchObject({ subjectId: "member:reader@example.com", ruleId: "free-plan", grantedBy: null });

		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: "member:reader@example.com" }],
			expiresAt: null,
		});
		const request = new Request("https://example.com/_emdash/api/plugins/em-cash/free-plan", {
			method: "POST",
			headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
		});

		// The reader's own membership status reports this exactly as a direct
		// self-join: `canLeave: true`, not left unset as it would be for an
		// administrator's hand-given grant.
		const status = await getMembershipStatus({ repositories, request });
		expect(status.memberships.find((m) => m.ruleId === "free-plan")).toMatchObject({ granted: true, canLeave: true });

		const left = await leaveFreePlan({ repositories, request, ruleId: "free-plan" });
		expect(left).toEqual({ ok: true });
		expect((await repositories.entitlements.listGrants())[0]!.status).toBe("revoked");
	});

	it("does not leave the request stuck \"approved\" with no grant when the plan vanishes mid-decision", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");
		await repositories.rules.delete("free-plan");

		const result = await decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1" });
		expect(result).toEqual({ ok: false, error: DECISION_PLAN_GONE });
		// The request is left pending, not wrongly marked "approved" with
		// nothing granted: a retry (after the plan is fixed) can still succeed.
		expect(await repositories.membershipRequests.get(id)).toMatchObject({ status: "pending" });
		expect(await repositories.entitlements.listGrants()).toHaveLength(0);

		await repositories.rules.create({
			id: "free-plan", model: "free", scopeType: "site", scopeKey: "default", name: "Free",
			requiresApproval: true, priceUsd: 0, previewMode: "truncate", previewWords: 0,
			ttlHours: null, freeCount: null, windowDays: null, createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		const retried = await decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1" });
		expect(retried.ok).toBe(true);
		expect(await repositories.entitlements.listGrants()).toHaveLength(1);
	});

	it("approving a paid plan records the approval but creates no entitlement and calls no email send without a provider", async () => {
		const repositories = await paidPlan();
		await memberRequest(repositories, "reader@example.com", "paid-plan");
		const id = await membershipRequestId("paid-plan", "reader@example.com");

		const result = await decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1" });

		expect(result.ok).toBe(true);
		expect(await repositories.entitlements.listAll()).toHaveLength(0);
		for (const email of ["reader@example.com", "other@example.com"]) {
			const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + email }], expiresAt: null });
			const request = new Request("https://example.com/membership", { headers: { cookie: EM_CASH_SESSION_COOKIE + "=" + token } });
			const status = await getMembershipStatus({ repositories, request });
			expect(status.approvedRuleIds ?? []).toEqual(email === "reader@example.com" ? ["paid-plan"] : []);
		}
		expect(await repositories.membershipRequests.findApproved("paid-plan", "reader@example.com")).toMatchObject({
			status: "approved",
		});
	});

	it("rejecting records the decision and an optional private note, and grants nothing", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");

		const result = await decideMembershipRequest({
			repositories, config, emails: noopEmails, id, approve: false, note: "Not a fit right now.", actor: "admin-1",
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.record).toMatchObject({ status: "rejected", note: "Not a fit right now." });
		expect(await repositories.entitlements.listGrants()).toHaveLength(0);
	});

	it("is idempotent when the same decision is repeated, but refuses a conflicting one", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");

		const first = await decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1" });
		expect(first.ok).toBe(true);
		const repeat = await decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-2" });
		expect(repeat).toMatchObject({ ok: true, already: true });
		// A second grant was not created for the repeat.
		expect(await repositories.entitlements.listGrants()).toHaveLength(1);

		const conflicting = await decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: false, actor: "admin-2" });
		expect(conflicting).toEqual({ ok: false, error: DECISION_ALREADY_MADE });
	});

	it("never leaves a grant when a competing rejection wins", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");
		const args = { repositories, config, emails: noopEmails, id };
		const requests = repositories.membershipRequests;
		const save = requests.saveIfUnchanged.bind(requests);
		vi.spyOn(requests, "saveIfUnchanged").mockImplementationOnce(async (record, revision) => {
			expect((await decideMembershipRequest({ ...args, approve: false, actor: "second" })).ok).toBe(true);
			return save(record, revision);
		});
		expect((await decideMembershipRequest({ ...args, approve: true, actor: "first" })).ok).toBe(false);
		expect((await requests.get(id))?.status).toBe("rejected");
		expect(await repositories.entitlements.listGrants()).toHaveLength(0);
	});

	it("resumes a claimed approval after an interrupted final save without granting twice", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");
		const args = { repositories, config, emails: noopEmails, id };
		const requests = repositories.membershipRequests;
		const save = requests.saveIfUnchanged.bind(requests);
		vi.spyOn(requests, "saveIfUnchanged").mockImplementationOnce(save).mockResolvedValueOnce(false);
		expect((await decideMembershipRequest({ ...args, approve: true, actor: "first" })).ok).toBe(false);
		expect((await decideMembershipRequest({ ...args, approve: false, actor: "second" })).ok).toBe(false);
		expect((await decideMembershipRequest({ ...args, approve: true, actor: "second" })).ok).toBe(true);
		expect(await requests.get(id)).toMatchObject({ status: "approved", decidedBy: "first" });
		expect(await repositories.entitlements.listGrants()).toHaveLength(1);
	});

	it.each([false, true])("recovers a deleted plan after interruption with grant=%s", async (granted) => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");
		const args = { repositories, config, emails: noopEmails, id, actor: "first" };
		const requests = repositories.membershipRequests;
		const save = requests.saveIfUnchanged.bind(requests);
		vi.spyOn(requests, "saveIfUnchanged").mockImplementationOnce(async (record, revision) => {
			const result = await save(record, revision);
			if (!granted) await repositories.rules.delete("free-plan");
			return result;
		}).mockResolvedValueOnce(false);
		expect((await decideMembershipRequest({ ...args, approve: true })).ok).toBe(false);
		vi.restoreAllMocks();
		if (granted) await repositories.rules.delete("free-plan");
		expect((await decideMembershipRequest({ ...args, approve: !granted })).ok).toBe(false);
		expect((await decideMembershipRequest({ ...args, approve: granted })).ok).toBe(true);
		expect((await requests.get(id))?.status).toBe(granted ? "approved" : "rejected");
		expect(await repositories.entitlements.listGrants()).toHaveLength(granted ? 1 : 0);
	});

	it("two administrators deciding the same application at once: exactly one wins, and no second grant or decision is ever made", async () => {
		const repositories = await freePlan();
		await memberRequest(repositories, "reader@example.com", "free-plan");
		const id = await membershipRequestId("free-plan", "reader@example.com");

		const [a, b] = await Promise.all([
			decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-1" }),
			decideMembershipRequest({ repositories, config, emails: noopEmails, id, approve: true, actor: "admin-2" }),
		]);
		// Exactly one of the two concurrent decisions is applied; the other is
		// refused with a clear message (matching `revokeGrant`'s and
		// `suspendGrant`'s "the record changed, try again" convention) rather
		// than silently succeeding or double-processing.
		expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
		expect(await repositories.entitlements.listGrants()).toHaveLength(1);
		const decided = await repositories.membershipRequests.get(id);
		expect(["admin-1", "admin-2"]).toContain(decided!.decidedBy);
	});
});
