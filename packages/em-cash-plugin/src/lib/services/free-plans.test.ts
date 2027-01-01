import { describe, expect, it } from "vitest";

/*
 * Joinable free plans (0.7): a first-class `model: "free"` rule, joined and
 * left through the ordinary owner-grant path so the member register, MCP
 * tools and erasure see it exactly as an owner's hand-given grant.
 */

import { createTestConfig, createTestRepositories } from "../test-utils.js";
import {
	EM_CASH_SESSION_COOKIE,
	EM_CASH_SIGNIN_TOKEN_PARAM,
} from "../types.js";
import { findScopeConflict } from "../subscription-plans.js";
import {
	createFreePlan,
	deleteFreePlan,
	FREE_PLAN_NOT_FOUND,
	FREE_PLAN_SCOPE_INVALID,
	JOIN_NEEDS_APPROVAL,
	JOIN_SIGN_IN_REQUIRED,
	joinFreePlan,
	LEAVE_NOT_FOUND,
	leaveFreePlan,
	updateFreePlan,
} from "./free-plans.js";
import { listMembershipPlans } from "./membership-status.js";
import { completeSignIn, requestSignInLink } from "./sign-in.js";

const config = createTestConfig({ currency: "gbp", publicSiteUrl: "https://example.com" });

async function signIn(repositories: ReturnType<typeof createTestRepositories>, email: string) {
	const sent: Array<{ text: string }> = [];
	await requestSignInLink({
		repositories,
		config,
		request: new Request("https://example.com/_emdash/api/plugins/em-cash/signin", { method: "POST" }),
		email,
		purpose: "signup",
		emailSender: { send: async (message) => void sent.push(message) },
	});
	const link = sent[0]!.text.split("\n").find((line) => line.startsWith("https://"))!;
	const result = await completeSignIn({
		repositories,
		request: new Request("https://example.com/account", { method: "POST" }),
		token: new URL(link).searchParams.get(EM_CASH_SIGNIN_TOKEN_PARAM)!,
	});
	expect(result.ok).toBe(true);
	return `${EM_CASH_SESSION_COOKIE}=${result.cookies![0]!.value}`;
}

function signedInRequest(cookie: string) {
	return new Request("https://example.com/_emdash/api/plugins/em-cash/free-plan", {
		method: "POST",
		headers: { cookie },
	});
}

describe("creating and editing free plans", () => {
	it("creates a site-wide free plan, defaulting to no approval needed", async () => {
		const repositories = createTestRepositories();
		const result = await createFreePlan({
			repositories,
			values: { scopeType: "site", name: "Free reader" },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.rule).toMatchObject({
			model: "free",
			scopeType: "site",
			scopeKey: "default",
			name: "Free reader",
			requiresApproval: false,
			priceUsd: 0,
		});
	});

	it("requires a collection slug for a collection scope, and refuses a bad one", async () => {
		const repositories = createTestRepositories();
		const missing = await createFreePlan({ repositories, values: { scopeType: "collection", name: "Free" } });
		expect(missing).toEqual({ ok: false, error: FREE_PLAN_SCOPE_INVALID });
		const invalid = await createFreePlan({
			repositories,
			values: { scopeType: "collection", scopeKey: "Not Valid!", name: "Free" },
		});
		expect(invalid).toEqual({ ok: false, error: FREE_PLAN_SCOPE_INVALID });
		const ok = await createFreePlan({
			repositories,
			values: { scopeType: "collection", scopeKey: "videos", name: "Free" },
		});
		expect(ok.ok).toBe(true);
	});

	it("requires a name", async () => {
		const repositories = createTestRepositories();
		const result = await createFreePlan({ repositories, values: { scopeType: "site", name: "   " } });
		expect(result.ok).toBe(false);
	});

	it("may require approval", async () => {
		const repositories = createTestRepositories();
		const result = await createFreePlan({
			repositories,
			values: { scopeType: "site", name: "Free reader", requiresApproval: true },
		});
		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.rule.requiresApproval).toBe(true);
	});

	it("lets several plans, free and paid, share one scope, but refuses a one-off rule on the same scope", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			id: "rule-site", model: "subscription", scopeType: "site", scopeKey: "default", priceUsd: 5,
			interval: "month", previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		const sharesWithPaid = await createFreePlan({ repositories, values: { scopeType: "site", name: "Free" } });
		expect(sharesWithPaid.ok).toBe(true);

		const oneOffRepositories = createTestRepositories();
		await oneOffRepositories.rules.create({
			id: "rule-one-off", model: "per-article", scopeType: "site", scopeKey: "default", priceUsd: 1,
			previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		const conflicts = await createFreePlan({
			repositories: oneOffRepositories,
			values: { scopeType: "site", name: "Free" },
		});
		expect(conflicts).toEqual({
			ok: false,
			error: expect.stringContaining("already has a rule that is not a membership"),
		});
	});

	it("findScopeConflict treats free and subscription models as the same kind of plan", () => {
		const paid = { id: "a", model: "subscription" as const, scopeType: "site" as const };
		const free = { id: "b", model: "free" as const, scopeType: "site" as const, scopeKey: "default", priceUsd: 0,
			previewMode: "truncate" as const, previewWords: 0, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "", updatedAt: "" };
		expect(findScopeConflict(paid, [free])).toBeNull();
	});

	it("updates name, description and the approval flag, but never the scope, and refuses an unknown or non-free rule", async () => {
		const repositories = createTestRepositories();
		const created = await createFreePlan({ repositories, values: { scopeType: "site", name: "Free reader" } });
		if (!created.ok) throw new Error("setup failed");

		const updated = await updateFreePlan({
			repositories,
			id: created.rule.id,
			values: { name: "Free supporter", description: "No cost, ever.", requiresApproval: true },
		});
		expect(updated.ok).toBe(true);
		if (!updated.ok) return;
		expect(updated.rule).toMatchObject({
			name: "Free supporter",
			description: "No cost, ever.",
			requiresApproval: true,
			scopeType: "site",
			scopeKey: "default",
		});

		const missing = await updateFreePlan({ repositories, id: "does-not-exist", values: { name: "X" } });
		expect(missing).toEqual({ ok: false, error: FREE_PLAN_NOT_FOUND });

		await repositories.rules.create({
			id: "paid-plan", model: "subscription", scopeType: "collection", scopeKey: "videos", priceUsd: 5,
			interval: "month", previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		const wrongKind = await updateFreePlan({ repositories, id: "paid-plan", values: { name: "X" } });
		expect(wrongKind).toEqual({ ok: false, error: FREE_PLAN_NOT_FOUND });
	});

	it("deletes a free plan, but refuses to delete a plan of another kind", async () => {
		const repositories = createTestRepositories();
		const created = await createFreePlan({ repositories, values: { scopeType: "site", name: "Free reader" } });
		if (!created.ok) throw new Error("setup failed");
		expect(await deleteFreePlan({ repositories, id: created.rule.id })).toEqual({ ok: true });
		expect(await repositories.rules.get(created.rule.id)).toBeNull();

		await repositories.rules.create({
			id: "paid-plan", model: "subscription", scopeType: "site", scopeKey: "default", priceUsd: 5,
			interval: "month", previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		expect(await deleteFreePlan({ repositories, id: "paid-plan" })).toEqual({ ok: false, error: FREE_PLAN_NOT_FOUND });
	});

	it("appears beside paid plans in listMembershipPlans, with kind and requiresApproval reported", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			id: "paid-plan", model: "subscription", scopeType: "site", scopeKey: "default", priceUsd: 5,
			interval: "month", previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
			createdAt: "2026-01-01", updatedAt: "2026-01-01",
		});
		const freeResult = await createFreePlan({ repositories, values: { scopeType: "collection", scopeKey: "videos", name: "Free" } });
		expect(freeResult.ok).toBe(true);
		const plans = await listMembershipPlans({ repositories, config });
		expect(plans).toHaveLength(2);
		const free = plans.find((plan) => plan.kind === "free")!;
		expect(free).toMatchObject({ kind: "free", requiresApproval: false, offers: [] });
		const paid = plans.find((plan) => plan.kind === "paid")!;
		expect(paid).toMatchObject({ kind: "paid", requiresApproval: false });
	});
});

describe("joining and leaving a free plan", () => {
	async function site(requiresApproval = false) {
		const repositories = createTestRepositories();
		const created = await createFreePlan({
			repositories,
			values: { scopeType: "collection", scopeKey: "videos", name: "Free reader", requiresApproval },
		});
		if (!created.ok) throw new Error("setup failed");
		return { repositories, ruleId: created.rule.id };
	}

	it("refuses to join or leave without a signed-in reader", async () => {
		const { repositories, ruleId } = await site();
		const anonymous = new Request("https://example.com/_emdash/api/plugins/em-cash/free-plan", { method: "POST" });
		expect(await joinFreePlan({ repositories, request: anonymous, ruleId })).toEqual({
			ok: false,
			error: JOIN_SIGN_IN_REQUIRED,
		});
		expect(await leaveFreePlan({ repositories, request: anonymous, ruleId })).toEqual({
			ok: false,
			error: JOIN_SIGN_IN_REQUIRED,
		});
	});

	it("joins in one click, through the ordinary grant path, and the second click is idempotent", async () => {
		const { repositories, ruleId } = await site();
		const cookie = await signIn(repositories, "reader@example.com");
		const request = signedInRequest(cookie);

		const first = await joinFreePlan({ repositories, request, ruleId });
		expect(first).toEqual({ ok: true, message: "You have joined this plan." });
		const grants = await repositories.entitlements.listGrants();
		expect(grants).toHaveLength(1);
		expect(grants[0]).toMatchObject({
			subjectId: "member:reader@example.com",
			source: "grant",
			amountUsd: 0,
			ruleId,
			grantedBy: null,
		});

		const second = await joinFreePlan({ repositories, request, ruleId });
		expect(second).toEqual({ ok: true, message: "You already have this plan." });
		expect(await repositories.entitlements.listGrants()).toHaveLength(1);
	});

	it("refuses to join a plan that needs approval; applying is the only way in", async () => {
		const { repositories, ruleId } = await site(true);
		const cookie = await signIn(repositories, "reader@example.com");
		const result = await joinFreePlan({ repositories, request: signedInRequest(cookie), ruleId });
		expect(result).toEqual({ ok: false, error: JOIN_NEEDS_APPROVAL });
		expect(await repositories.entitlements.listGrants()).toHaveLength(0);
	});

	it("leaves a plan the reader joined themselves, removing their access", async () => {
		const { repositories, ruleId } = await site();
		const cookie = await signIn(repositories, "reader@example.com");
		const request = signedInRequest(cookie);
		await joinFreePlan({ repositories, request, ruleId });

		const left = await leaveFreePlan({ repositories, request, ruleId });
		expect(left).toEqual({ ok: true });
		const grants = await repositories.entitlements.listGrants();
		expect(grants[0]!.status).toBe("revoked");

		const leftAgain = await leaveFreePlan({ repositories, request, ruleId });
		expect(leftAgain.ok).toBe(false);
	});

	it("rejoins a plan the reader left, restoring access rather than leaving it revoked", async () => {
		const { repositories, ruleId } = await site();
		const cookie = await signIn(repositories, "reader@example.com");
		const request = signedInRequest(cookie);
		await joinFreePlan({ repositories, request, ruleId });
		await leaveFreePlan({ repositories, request, ruleId });
		expect((await repositories.entitlements.listGrants())[0]!.status).toBe("revoked");

		const rejoined = await joinFreePlan({ repositories, request, ruleId });
		expect(rejoined).toEqual({ ok: true, message: "You have joined this plan." });
		const grants = await repositories.entitlements.listGrants();
		expect(grants).toHaveLength(1);
		expect(grants[0]).toMatchObject({ status: "active", subjectId: "member:reader@example.com", ruleId, grantedBy: null });

		// Access is actually restored, not just reported as restored.
		const { isActiveEntitlement } = await import("../repositories/entitlements.js");
		expect(isActiveEntitlement(grants[0]!, new Date().toISOString())).toBe(true);

		// Leaving again works, exactly as it would for a grant that was never revoked.
		const leftAgain = await leaveFreePlan({ repositories, request, ruleId });
		expect(leftAgain).toEqual({ ok: true });
		expect((await repositories.entitlements.listGrants())[0]!.status).toBe("revoked");
	});

	it("cannot undo an administrator's suspension by rejoining", async () => {
		const { repositories, ruleId } = await site();
		const cookie = await signIn(repositories, "reader@example.com");
		const request = signedInRequest(cookie);
		const joined = await joinFreePlan({ repositories, request, ruleId });
		expect(joined.ok).toBe(true);
		const grantId = (await repositories.entitlements.listGrants())[0]!.id;

		const { suspendGrant } = await import("./grants.js");
		const suspended = await suspendGrant({ repositories, id: grantId, actor: "admin-1" });
		expect(suspended.ok).toBe(true);

		const rejoined = await joinFreePlan({ repositories, request, ruleId });
		expect(rejoined).toEqual({ ok: true, message: "You already have this plan." });
		const grants = await repositories.entitlements.listGrants();
		expect(grants).toHaveLength(1);
		expect(grants[0]).toMatchObject({ status: "active", suspendedAt: expect.any(String) });

		const { isActiveEntitlement } = await import("../repositories/entitlements.js");
		expect(isActiveEntitlement(grants[0]!, new Date().toISOString())).toBe(false);
	});

	it("cannot leave a plan the reader never joined", async () => {
		const { repositories, ruleId } = await site();
		const cookie = await signIn(repositories, "reader@example.com");
		const result = await leaveFreePlan({ repositories, request: signedInRequest(cookie), ruleId });
		expect(result).toEqual({ ok: false, error: LEAVE_NOT_FOUND });
	});

	it("cannot leave an owner's hand-given grant on the same plan", async () => {
		const { repositories, ruleId } = await site();
		const { grantMembership } = await import("./grants.js");
		await grantMembership({ repositories, email: "reader@example.com", ruleId, grantedBy: "admin-1" });
		const cookie = await signIn(repositories, "reader@example.com");
		const result = await leaveFreePlan({ repositories, request: signedInRequest(cookie), ruleId });
		expect(result).toEqual({ ok: false, error: LEAVE_NOT_FOUND });
		expect((await repositories.entitlements.listGrants())[0]!.status).toBe("active");
	});

	it("two concurrent joins only ever produce one grant", async () => {
		const { repositories, ruleId } = await site();
		const cookie = await signIn(repositories, "reader@example.com");
		const request = signedInRequest(cookie);
		await Promise.all([
			joinFreePlan({ repositories, request, ruleId }),
			joinFreePlan({ repositories, request, ruleId }),
		]);
		expect(await repositories.entitlements.listGrants()).toHaveLength(1);
	});
});
