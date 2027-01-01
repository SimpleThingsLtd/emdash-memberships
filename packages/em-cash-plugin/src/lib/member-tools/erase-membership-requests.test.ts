import { expect, it, vi } from "vitest";
import { createCountedTestRepositories, createTestConfig } from "../test-utils.js";
import { EM_CASH_SESSION_COOKIE } from "../types.js";
import { applyForPlan } from "../services/membership-requests.js";
import { grantMembership } from "../services/grants.js";
import { membershipRequestId } from "../repositories/membership-requests.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { eraseMember } from "./erase.js";

/*
 * Plan applications (`membership_requests`) hold the applicant's email and
 * any profile answers given, indefinitely once decided (see
 * docs/MEMBERSHIPS_0_7_REQUESTS.md). Erasure must find and remove them: on
 * their own, when nothing else about the reader exists, and alongside other
 * footprint.
 */

async function freePlanRequiringApproval(repositories: EmCashRepositories) {
	await repositories.rules.create({
		id: "free-plan", model: "free", scopeType: "site", scopeKey: "default", name: "Free",
		requiresApproval: true, priceUsd: 0, previewMode: "truncate", previewWords: 0,
		ttlHours: null, freeCount: null, windowDays: null, createdAt: "2026-01-01", updatedAt: "2026-01-01",
	});
}

async function apply(repositories: EmCashRepositories, email: string, answers: Record<string, unknown> = {}) {
	const { token } = await repositories.sessions.create({
		subjects: [{ subjectType: "member", subjectId: `member:${email}` }],
		expiresAt: null,
	});
	return applyForPlan({
		repositories,
		request: new Request("https://example.com/_emdash/api/plugins/em-cash/membership-request", {
			method: "POST",
			headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` },
		}),
		ruleId: "free-plan",
		answers,
		profileQuestions: [],
	});
}

it("erases a reader who only ever applied for a plan, with no reader record or entitlement", async () => {
	const { repositories, kv, storage } = createCountedTestRepositories(), config = createTestConfig();
	const ctx = { kv, storage, log: { info: vi.fn() } };
	const email = "applicant@example.org";
	await freePlanRequiringApproval(repositories);
	await apply(repositories, email, { favourite: "tea" });
	const id = await membershipRequestId("free-plan", email);
	expect(await repositories.membershipRequests.get(id)).toMatchObject({ emailKey: email, status: "pending" });

	// Before the fix this threw NOT_FOUND: nothing in readers, entitlements,
	// subscriptions, teams, gifts or attempts named this reader, even though
	// their application did.
	await eraseMember(ctx, repositories, config, email, "admin", crypto.randomUUID());

	expect(await repositories.membershipRequests.get(id)).toBeNull();
});

it("removes a decided application's email and answers when erasing a member who also has other footprint", async () => {
	const { repositories, kv, storage } = createCountedTestRepositories(), config = createTestConfig();
	const ctx = { kv, storage, log: { info: vi.fn() } };
	const email = "member@example.org";
	await freePlanRequiringApproval(repositories);
	await apply(repositories, email, { favourite: "coffee" });
	const id = await membershipRequestId("free-plan", email);
	await repositories.membershipRequests.saveIfUnchanged(
		{ ...(await repositories.membershipRequests.get(id))!, status: "rejected", decidedAt: "2026-02-01T00:00:00.000Z", decidedBy: "admin-1" },
		(await repositories.membershipRequests.getVersioned(id))!.revision,
	);
	// An unrelated hand-given grant gives this reader other footprint, so
	// erasure succeeds even without the membership_requests fix.
	await grantMembership({ repositories, email, ruleId: "free-plan", grantedBy: "admin-1" });

	await eraseMember(ctx, repositories, config, email, "admin", crypto.randomUUID());

	// Before the fix, erasure completed "successfully" but silently left this
	// decided request's email and answers in storage forever.
	expect(await repositories.membershipRequests.get(id)).toBeNull();
});
