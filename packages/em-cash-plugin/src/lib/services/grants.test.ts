import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/*
 * Access the site owner gives by hand. A grant is held by `member:<emailKey>`,
 * so the member reaches it by signing in with an emailed link. It is never
 * revenue, and nothing about it is in Stripe.
 */

const stripeMock = vi.hoisted(() => ({ createStripeBillingPortalSession: vi.fn() }));

vi.mock("../payments/stripe-subscriptions.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe-subscriptions.js")>()),
	createStripeBillingPortalSession: stripeMock.createStripeBillingPortalSession,
}));

import { createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import {
	EM_CASH_SESSION_COOKIE,
	EM_CASH_SIGNIN_TOKEN_PARAM,
	type EntitlementRecord,
	type RuleRecord,
} from "../types.js";
import { resolveAccess } from "./access.js";
import { buildAdminResponse } from "./admin.js";
import { buildBusinessDashboardData } from "./business-dashboard.js";
import {
	countGrantedMembers,
	GRANT_END_PAST,
	GRANT_RULE_INVALID,
	grantMembership,
	resumeGrant,
	REVOKE_NOT_A_GRANT,
	revokeGrant,
	suspendGrant,
} from "./grants.js";
import { getMembershipStatus } from "./membership-status.js";
import { membershipPopulation, summarizeMemberships, withMembershipTiles } from "./memberships-summary.js";
import { completeSignIn, requestSignInLink } from "./sign-in.js";
import { openBillingPortal } from "./subscriptions.js";

const config = createTestConfig({
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
	demoProtectedContentIds: [],
	currency: "gbp",
});

const NOW = new Date("2026-11-10T12:00:00.000Z");

afterEach(() => {
	vi.useRealTimers();
});

const yogaVideo = createTestContent({
	collection: "videos",
	entryId: "01J00000000000000000000009",
	slug: "morning-flow",
	contentId: "videos/morning-flow",
	url: "https://example.com/videos/morning-flow",
});

function membershipRule(overrides: Partial<RuleRecord> = {}): RuleRecord {
	return {
		id: "rule-videos",
		scopeType: "collection",
		scopeKey: "videos",
		model: "subscription",
		priceUsd: 12,
		interval: "month",
		previewMode: "truncate",
		previewWords: 20,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-11-01T00:00:00.000Z",
		updatedAt: "2026-11-01T00:00:00.000Z",
		...overrides,
	};
}

async function site() {
	const repositories = createTestRepositories();
	await repositories.rules.create(membershipRule());
	await repositories.rules.create(
		membershipRule({ id: "rule-one-off", scopeType: "content", scopeKey: "posts/x", model: "per-article" }),
	);
	return repositories;
}

/** Signs a browser in as `email` through the emailed link, as a reader would. */
async function signIn(repositories: ReturnType<typeof createTestRepositories>, email: string) {
	const sent: Array<{ text: string }> = [];
	await requestSignInLink({
		repositories,
		config,
		request: new Request("https://example.com/_emdash/api/plugins/em-cash/signin", { method: "POST" }),
		email,
		emailSender: { send: async (message) => void sent.push(message) },
	});
	expect(sent).toHaveLength(1);
	const link = sent[0]!.text.split("\n").find((line) => line.startsWith("https://"))!;
	const result = await completeSignIn({
		repositories,
		request: new Request("https://example.com/account", { method: "POST" }),
		token: new URL(link).searchParams.get(EM_CASH_SIGNIN_TOKEN_PARAM)!,
	});
	expect(result.ok).toBe(true);
	return `${EM_CASH_SESSION_COOKIE}=${result.cookies![0]!.value}`;
}

function readVideo(repositories: ReturnType<typeof createTestRepositories>, cookie?: string) {
	return resolveAccess({
		repositories,
		config,
		content: yogaVideo,
		request: new Request(yogaVideo.url, {
			headers: { accept: "text/html", ...(cookie ? { cookie } : {}) },
		}),
		requestKind: "browser",
	});
}

describe("granting access by hand", () => {
	beforeEach(() => {
		stripeMock.createStripeBillingPortalSession.mockReset();
	});

	it("records a grant as a zero-amount membership held by the proved address", async () => {
		const repositories = await site();

		const result = await grantMembership({
			repositories,
			email: " Guest@Example.com ",
			ruleId: "rule-videos",
			endsOn: "2027-01-31",
			note: "Teacher training cohort",
			grantedBy: "admin-user-1",
			now: NOW,
		});

		expect(result.ok).toBe(true);
		if (!result.ok) return;
		expect(result.updated).toBe(false);
		expect(result.record).toMatchObject({
			subjectType: "member",
			subjectId: "member:guest@example.com",
			contentId: "*",
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
			ruleModel: "subscription",
			ruleId: "rule-videos",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: `grant:${result.record.id}`,
			expiresAt: "2027-01-31T23:59:59.999Z",
			note: "Teacher training cohort",
			grantedBy: "admin-user-1",
		});
	});

	it("lets the member read once signed in, and not after the grant is revoked", async () => {
		const repositories = await site();
		const granted = await grantMembership({
			repositories,
			email: "guest@example.com",
			ruleId: "rule-videos",
		});
		expect(granted.ok).toBe(true);

		expect(await readVideo(repositories)).toMatchObject({ allowed: false });
		const cookie = await signIn(repositories, "guest@example.com");
		expect(await readVideo(repositories, cookie)).toMatchObject({
			allowed: true,
			reason: "entitlement_subscription",
		});

		const revoked = await revokeGrant({
			repositories,
			id: granted.ok ? granted.record.id : "",
		});
		expect(revoked.ok).toBe(true);
		expect(await readVideo(repositories, cookie)).toMatchObject({ allowed: false });
		expect(await getMembershipStatus({ repositories, request: new Request(yogaVideo.url, { headers: { cookie } }) })).toEqual({
			isMember: false,
			signedIn: true,
			memberships: [],
			billingMemberships: [],
			pendingRequests: [],
		});
	});

	it("tells the browser why the member got in, and nothing the owner stored about them", async () => {
		const repositories = await site();
		await grantMembership({
			repositories,
			email: "guest@example.com",
			ruleId: "rule-videos",
			note: "Comp after the studio flood",
			grantedBy: "admin-user-1",
		});
		const cookie = await signIn(repositories, "guest@example.com");

		// The public access route returns this decision as it is.
		const decision = await readVideo(repositories, cookie);

		expect(decision).toMatchObject({ allowed: true });
		expect(decision.allowed && decision.entitlement).toEqual({
			accessType: "subscription",
			source: "grant",
			status: "active",
			expiresAt: null,
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
		});
		const sent = JSON.stringify(decision);
		for (const secret of ["guest@example.com", "member:", "grant:", "studio flood", "admin-user-1"]) {
			expect(sent).not.toContain(secret);
		}
	});

	it("does not grant once its end date has passed", async () => {
		const repositories = await site();
		await repositories.entitlements.put({
			id: "grant-old",
			subjectType: "member",
			subjectId: "member:guest@example.com",
			contentId: "*",
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
			ruleModel: "subscription",
			ruleId: "rule-videos",
			accessType: "subscription",
			source: "grant",
			status: "active",
			amountUsd: 0,
			paymentRef: "grant:grant-old",
			createdAt: "2026-01-01T00:00:00.000Z",
			expiresAt: "2026-02-01T00:00:00.000Z",
		});
		const { token } = await repositories.sessions.create({
			subjects: [{ subjectType: "member", subjectId: "member:guest@example.com" }],
			expiresAt: "2099-01-01T00:00:00.000Z",
		});
		const cookie = `${EM_CASH_SESSION_COOKIE}=${token}`;

		expect(await readVideo(repositories, cookie)).toMatchObject({ allowed: false });
		expect(
			(await getMembershipStatus({ repositories, request: new Request(yogaVideo.url, { headers: { cookie } }) }))
				.isMember,
		).toBe(false);
	});

	it("updates the live grant instead of stacking a second one", async () => {
		const repositories = await site();
		const first = await grantMembership({
			repositories,
			email: "guest@example.com",
			ruleId: "rule-videos",
			endsOn: "2027-01-31",
			now: NOW,
		});
		const second = await grantMembership({
			repositories,
			email: "GUEST@example.com",
			ruleId: "rule-videos",
			endsOn: "",
			note: "Extended",
			now: NOW,
		});

		expect(second).toMatchObject({ ok: true, updated: true });
		const grants = await repositories.entitlements.listGrants();
		expect(grants).toHaveLength(1);
		expect(grants[0]).toMatchObject({
			id: first.ok ? first.record.id : "",
			expiresAt: null,
			note: "Extended",
		});
	});

	it("starts a new grant when the earlier one was revoked", async () => {
		const repositories = await site();
		const first = await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos" });
		await revokeGrant({ repositories, id: first.ok ? first.record.id : "" });
		const second = await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos" });

		expect(second).toMatchObject({ ok: true, updated: false });
		const statuses = (await repositories.entitlements.listGrants()).map((grant) => grant.status).sort();
		expect(statuses).toEqual(["active", "revoked"]);
	});

	it("refuses a plan that is not a membership, an end date in the past, and a bad address", async () => {
		const repositories = await site();
		expect(
			await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-one-off" }),
		).toEqual({ ok: false, error: GRANT_RULE_INVALID });
		expect(
			await grantMembership({
				repositories,
				email: "guest@example.com",
				ruleId: "rule-videos",
				endsOn: "2026-11-09",
				now: NOW,
			}),
		).toEqual({ ok: false, error: GRANT_END_PAST });
		expect(
			(await grantMembership({ repositories, email: "not an address", ruleId: "rule-videos" })).ok,
		).toBe(false);
		expect(await repositories.entitlements.listGrants()).toEqual([]);
	});

	it("revokes only grants: a paid purchase is refunded in Stripe instead", async () => {
		const repositories = await site();
		const paid = await repositories.entitlements.create({
			subjectType: "user",
			subjectId: "stripe:cus_1",
			contentId: "*",
			accessType: "subscription",
			source: "stripe",
			status: "active",
			amountUsd: 12,
			paymentRef: "stripe_sub:sub_1",
			createdAt: NOW.toISOString(),
			expiresAt: null,
		});

		expect(await revokeGrant({ repositories, id: paid.id })).toEqual({
			ok: false,
			error: REVOKE_NOT_A_GRANT,
		});
		expect((await repositories.entitlements.get(paid.id))?.status).toBe("active");
	});

	it("shows in the reader's membership status as granted, with no price", async () => {
		// getMembershipStatus and grantMembership here read the clock; the grant
		// ends 2027-01-31, so the test runs as of NOW whatever today is.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
		const repositories = await site();
		await grantMembership({
			repositories,
			email: "guest@example.com",
			ruleId: "rule-videos",
			endsOn: "2027-01-31",
		});
		const cookie = await signIn(repositories, "guest@example.com");

		const status = await getMembershipStatus({
			repositories,
			request: new Request("https://example.com/membership", { headers: { cookie } }),
			currency: "gbp",
		});

		expect(status).toEqual({
			isMember: true,
			signedIn: true,
			billingMemberships: [],
			memberships: [
				{
					ruleId: "rule-videos",
					name: null,
					scopeType: "collection",
					scopeKey: "videos",
					status: "active",
					interval: null,
					price: null,
					currency: "gbp",
					paidThrough: "2027-01-31T23:59:59.999Z",
					cancelAtPeriodEnd: false,
					granted: true,
				},
			],
			pendingRequests: [],
		});
		expect(JSON.stringify(status)).not.toContain("guest@example.com");
	});

	it("answers the billing portal for a grant holder plainly, without calling Stripe", async () => {
		const repositories = await site();
		await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos" });
		const cookie = await signIn(repositories, "guest@example.com");

		for (const ruleId of [undefined, "rule-videos"]) {
			const result = await openBillingPortal({
				repositories,
				config,
				request: new Request("https://example.com/_emdash/api/plugins/em-cash/portal", {
					headers: { cookie },
				}),
				ruleId,
			});
			expect(result).toEqual({ enabled: true, error: "No membership is linked to this browser." });
		}
		expect(stripeMock.createStripeBillingPortalSession).not.toHaveBeenCalled();
	});
});

describe("a grant is never revenue", () => {
	const paidPurchase: EntitlementRecord = {
		id: "paid-1",
		subjectType: "user",
		subjectId: "stripe:cus_1",
		contentId: "posts/x",
		ruleScopeType: "content",
		ruleScopeKey: "posts/x",
		ruleModel: "per-article",
		accessType: "single",
		source: "stripe",
		status: "active",
		amountUsd: 4,
		paymentRef: "stripe:pi_1",
		createdAt: "2026-11-09T10:00:00.000Z",
		expiresAt: null,
	};
	const grant: EntitlementRecord = {
		id: "grant-1",
		subjectType: "member",
		subjectId: "member:guest@example.com",
		contentId: "*",
		ruleScopeType: "collection",
		ruleScopeKey: "videos",
		ruleModel: "subscription",
		ruleId: "rule-videos",
		accessType: "subscription",
		source: "grant",
		status: "active",
		amountUsd: 0,
		paymentRef: "grant:grant-1",
		createdAt: "2026-11-09T11:00:00.000Z",
		expiresAt: null,
	};

	it("leaves every business figure as it would be without the grant", () => {
		const base = {
			analytics: [],
			readers: [],
			rules: [membershipRule()],
			windowDays: 30 as const,
			paymentMethod: "all" as const,
			now: NOW,
		};
		const withoutGrant = buildBusinessDashboardData({
			...base,
			entitlements: [paidPurchase],
			historicalEntitlements: [paidPurchase],
		});
		const withGrant = buildBusinessDashboardData({
			...base,
			entitlements: [paidPurchase, grant],
			historicalEntitlements: [paidPurchase, grant],
		});

		expect(withGrant).toEqual(withoutGrant);
	});

	it("counts a granted member as active and adds nothing to recurring revenue", () => {
		const nowIso = NOW.toISOString();
		const granted = countGrantedMembers(
			[grant, { ...grant, id: "grant-2", ruleId: "rule-site" }, { ...grant, id: "grant-3", subjectId: "member:other@example.com", status: "revoked" }],
			nowIso,
		);
		expect(granted).toBe(1);

		const population = membershipPopulation([], [], [grant], NOW);
		const response = withMembershipTiles({ blocks: [{ type: "header", text: "Business" }] }, population, summarizeMemberships([]), "gbp");
		const tiles = response.blocks.flatMap(block => block.type === "stats" ? block.items : block.type === "table" ? block.rows : []);
		expect(tiles).toEqual(expect.arrayContaining([
			{ label: "Members with access", value: 1 },
			{ label: "Monthly recurring revenue", value: "£0.00" },
			{ label: "Complimentary only", value: 1 },
		]));
	});

	it("does not make the grant holder a reader in the owner's readers list", async () => {
		const repositories = await site();
		await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos" });
		expect(await repositories.readers.listAll()).toEqual([]);
	});
});

describe("the Members admin page", () => {
	function texts(value: unknown): string {
		return JSON.stringify(value);
	}

	it("grants from the form, lists the grant with its rule, end date and status, and revokes it", async () => {
		const repositories = await site();

		const granted = await buildAdminResponse({
			repositories,
			config,
			page: "/members",
			interaction: {
				type: "form_submit",
				action_id: "grant_access",
				values: { email: "guest@example.com", ruleId: "rule-videos", endsOn: "2099-01-31", note: "Comp" },
			},
			emailAvailable: true,
			actorId: "admin-1",
			now: NOW,
		});

		expect(granted.toast).toEqual({ type: "success", message: "Access given." });
		expect(texts(granted.blocks)).toContain("guest@example.com");
		expect(texts(granted.blocks)).toContain("videos membership");
		expect(texts(granted.blocks)).toContain("2099-01-31");
		expect(texts(granted.blocks)).toContain("Active");
		const [record] = await repositories.entitlements.listGrants();
		expect(record?.grantedBy).toBe("admin-1");
		const revokeButton = JSON.stringify(granted.blocks).includes('"action_id":"revoke_grant"');
		expect(revokeButton).toBe(true);

		const revoked = await buildAdminResponse({
			repositories,
			config,
			page: "/members",
			interaction: { type: "block_action", action_id: "revoke_grant", value: record!.id },
			now: NOW,
		});
		expect(revoked.toast).toEqual({ type: "success", message: "Access revoked." });
		expect(texts(revoked.blocks)).toContain("Revoked");
		expect(texts(revoked.blocks)).not.toContain('"action_id":"revoke_grant"');
	});

	it("offers only membership rules in the form", async () => {
		const repositories = await site();
		const page = await buildAdminResponse({ repositories, config, page: "/members" });
		const form = page.blocks.find((block) => block.type === "form") as
			| { fields: Array<{ action_id: string; options?: Array<{ value: string }> }> }
			| undefined;
		const ruleField = form?.fields.find((field) => field.action_id === "ruleId");
		expect(ruleField?.options?.map((option) => option.value)).toEqual(["rule-videos"]);
	});

	it("reports a refused grant as an error and stores nothing", async () => {
		const repositories = await site();
		const page = await buildAdminResponse({
			repositories,
			config,
			page: "/members",
			interaction: {
				type: "form_submit",
				action_id: "grant_access",
				values: { email: "guest@example.com", ruleId: "rule-one-off" },
			},
		});
		expect(page.toast).toEqual({ type: "error", message: GRANT_RULE_INVALID });
		expect(await repositories.entitlements.listGrants()).toEqual([]);
	});
});

describe("suspending and resuming a grant", () => {
	it("gives no access while suspended, without losing its note, end date or history, and resuming restores it exactly", async () => {
		const repositories = await site();
		const granted = await grantMembership({
			repositories,
			email: "guest@example.com",
			ruleId: "rule-videos",
			endsOn: "2027-01-31",
			note: "Teacher training cohort",
			grantedBy: "admin-user-1",
			now: NOW,
		});
		if (!granted.ok) throw new Error("setup failed");
		const cookie = await signIn(repositories, "guest@example.com");
		expect(await readVideo(repositories, cookie)).toMatchObject({ allowed: true });

		const suspended = await suspendGrant({ repositories, id: granted.record.id, actor: "admin-2", now: NOW });
		expect(suspended.ok).toBe(true);
		expect(await readVideo(repositories, cookie)).toMatchObject({ allowed: false });
		const afterSuspend = await repositories.entitlements.get(granted.record.id);
		expect(afterSuspend).toMatchObject({
			status: "active",
			suspendedAt: NOW.toISOString(),
			suspendedBy: "admin-2",
			note: "Teacher training cohort",
			expiresAt: "2027-01-31T23:59:59.999Z",
			createdAt: granted.record.createdAt,
		});

		const resumed = await resumeGrant({ repositories, id: granted.record.id, actor: "admin-2", now: NOW });
		expect(resumed.ok).toBe(true);
		expect(await readVideo(repositories, cookie)).toMatchObject({ allowed: true });
		const afterResume = await repositories.entitlements.get(granted.record.id);
		expect(afterResume).toMatchObject({
			suspendedAt: null,
			suspendedBy: null,
			note: "Teacher training cohort",
			expiresAt: "2027-01-31T23:59:59.999Z",
		});
	});

	it("suspending twice, and resuming a grant that is not suspended, are idempotent", async () => {
		const repositories = await site();
		const granted = await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos", now: NOW });
		if (!granted.ok) throw new Error("setup failed");

		const resumedFirst = await resumeGrant({ repositories, id: granted.record.id, actor: "admin-1", now: NOW });
		expect(resumedFirst).toMatchObject({ ok: true, already: true });

		const first = await suspendGrant({ repositories, id: granted.record.id, actor: "admin-1", now: NOW });
		expect(first).toMatchObject({ ok: true, already: false });
		const second = await suspendGrant({ repositories, id: granted.record.id, actor: "admin-2", now: NOW });
		expect(second).toMatchObject({ ok: true, already: true });
		// The second, idempotent call did not overwrite who first suspended it.
		expect((await repositories.entitlements.get(granted.record.id))?.suspendedBy).toBe("admin-1");
	});

	it("cannot suspend or resume a revoked grant, or something that is not a grant at all", async () => {
		const repositories = await site();
		const granted = await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos", now: NOW });
		if (!granted.ok) throw new Error("setup failed");
		await revokeGrant({ repositories, id: granted.record.id, now: NOW });

		expect((await suspendGrant({ repositories, id: granted.record.id, now: NOW })).ok).toBe(false);
		expect((await resumeGrant({ repositories, id: granted.record.id, now: NOW })).ok).toBe(false);
		expect((await suspendGrant({ repositories, id: "does-not-exist", now: NOW })).ok).toBe(false);
	});

	it("two concurrent suspend requests: exactly one is applied, the other is refused rather than double-recorded", async () => {
		const repositories = await site();
		const granted = await grantMembership({ repositories, email: "guest@example.com", ruleId: "rule-videos", now: NOW });
		if (!granted.ok) throw new Error("setup failed");

		const [a, b] = await Promise.all([
			suspendGrant({ repositories, id: granted.record.id, actor: "admin-1", now: NOW }),
			suspendGrant({ repositories, id: granted.record.id, actor: "admin-2", now: NOW }),
		]);
		expect([a.ok, b.ok].filter(Boolean)).toHaveLength(1);
		expect((await repositories.entitlements.get(granted.record.id))?.suspendedAt).toBe(NOW.toISOString());
	});
});
