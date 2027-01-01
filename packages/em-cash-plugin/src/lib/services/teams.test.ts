import { describe, expect, it } from "vitest";
import { createTestConfig, createTestRepositories, createTestContent, InMemoryKv } from "../test-utils.js";
import type { SubscriptionRecord } from "../types.js";
import { eraseTeamIdentity, handleTeamAction, teamEntitlements, type TeamAction } from "./teams.js";
import { resolveAccess } from "./access.js";
import { teamsAdminPage, staffTeamOperation } from "./teams-admin.js";
import { completeSignIn, requestSignInLink } from "./sign-in.js";
import { EM_CASH_SIGNIN_TOKEN_PARAM } from "../types.js";
import { grantMembership } from "./grants.js";
import { buildAdminResponse } from "./admin.js";
import { membershipPopulation } from "./memberships-summary.js";
import { getMembershipStatus } from "./membership-status.js";
import { DEFAULT_READER_SIGN_IN } from "../reader-signin-policy.js";

// Several tests below verify the same address again later at the same fixed
// `now`, which the one-per-minute bucket would otherwise block.
const config = createTestConfig({ demoProtectedContentIds: [], publicSiteUrl: "https://example.com",
	readerSignIn: { ...DEFAULT_READER_SIGN_IN, maxLinksPerEmailPerMinute: 0 } });
const now = new Date("2026-12-08T12:00:00Z");
const expiry = "2099-01-01T00:00:00.000Z";
async function fixture() {
	const kv = new InMemoryKv();
	const repositories = createTestRepositories({ kv });
	await repositories.rules.create({
		id: "team-plan", scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: 10,
		interval: "month", teamSeatsMax: 10, previewMode: "truncate", previewWords: 20, ttlHours: null, freeCount: null, windowDays: null,
		createdAt: now.toISOString(), updatedAt: now.toISOString(),
	});
	const initial: SubscriptionRecord = {
		id: "sub_team", stripeCustomerId: "cus_team", verifiedCheckoutEmail: "owner@example.com", email: "owner@example.com",
		ruleId: "team-plan", ruleScopeType: "site", ruleScopeKey: "default", interval: "month", priceUsd: 10, currency: "usd",
		status: "active", currentPeriodEnd: expiry, paidThrough: expiry, cancelAtPeriodEnd: false, endedAt: null,
		createdAt: now.toISOString(), updatedAt: now.toISOString(),
		teamManaged: true, team: { seats: 3, maxSeats: 10, domain: "example.com", itemId: "si_team", priceId: "price_team", livemode: false, members: [], invites: [] },
	};
	await repositories.subscriptions.upsert(initial);
	await repositories.entitlements.createOnceForPayment({
		subjectType: "user", subjectId: "stripe:cus_team", contentId: "*", ruleScopeType: "site", ruleScopeKey: "default",
		ruleModel: "subscription", accessType: "subscription", source: "stripe", status: "active", amountUsd: 30,
		paymentRef: "stripe_sub:sub_team", createdAt: now.toISOString(), expiresAt: expiry,
	});
	async function request(email: string, verified = true) {
		const { token } = await repositories.sessions.create({
			subjects: [verified ? { subjectType: "member", subjectId: "member:" + email } : { subjectType: "user", subjectId: "stripe:cus_team" }], expiresAt: null,
		});
		return new Request("https://example.com/account", { headers: { cookie: `em_cash_session=${token}` } });
	}
	async function action(email: string, payload: TeamAction, verified = true) {
		return handleTeamAction({ repositories, config, now, request: await request(email, verified), payload });
	}
	return { repositories, kv, initial, request, action };
}

describe("per-seat team access", () => {
	it("removes erased identity and invalidates existing join links without changing seat billing", async () => {
		const { repositories, action } = await fixture();
		await action("member@example.com", { action: "join", teamId: "sub_team" });
		await action("owner@example.com", { action: "invite", teamId: "sub_team", email: "another@elsewhere.com" });
		const link = await action("owner@example.com", { action: "rotate", teamId: "sub_team" });
		await eraseTeamIdentity(repositories, "member@example.com");
		await eraseTeamIdentity(repositories, "another@elsewhere.com");
		const record = (await repositories.subscriptions.get("sub_team"))!;
		expect(record.team).toMatchObject({ members: [], invites: [], seats: 3 });
		expect(record.team?.linkHash).toBeUndefined();
		expect(await action("another@elsewhere.com", { action: "join", teamId: "sub_team", token: "token" in link ? link.token : undefined })).toHaveProperty("error");
	});
	it("retains a verified seat's first join after removal and excludes paid seats from complimentary-only totals", async () => {
		const { repositories, action } = await fixture();
		const seat = "seat@example.com";
		const population = async () => membershipPopulation(await repositories.readers.listAll(),
			await repositories.subscriptions.listAll(), await repositories.entitlements.listAll(), now);
		await action("owner@example.com", { action: "invite", teamId: "sub_team", email: seat });
		expect((await population()).accounts).toBe(1);
		await action(seat, { action: "join", teamId: "sub_team" });
		await grantMembership({ repositories, ruleId: "team-plan", email: seat, now });
		expect(await population()).toMatchObject({ accounts: 2, paidAccessAccounts: 1, teamSeatMembers: 1,
			complimentaryOnlyAccounts: 0, growth: { confirmedInWindow: 2, missingJoinDate: 0 } });
		const [joined] = await repositories.readers.listByEmailKey(seat);
		expect(joined!.id).toMatch(/^team:/);
		expect(joined!.membershipJoinedAt).toBe(now.toISOString());
		await repositories.readers.recordTeamJoin(seat, expiry);
		await action("owner@example.com", { action: "remove", teamId: "sub_team", email: seat });
		expect((await repositories.subscriptions.get("sub_team"))!.team?.memberJoinedAt).not.toHaveProperty(seat);
		expect(await population()).toMatchObject({ accounts: 2, teamSeatMembers: 0, complimentaryOnlyAccounts: 1,
			growth: { confirmedInWindow: 2, missingJoinDate: 0 } });
	});

	it("keeps a confirmed team or imported reader's join on its mailbox when a payer changes their contact address", async () => {
		const { repositories } = await fixture();
		for (const source of ["team", "import"]) {
			const first = source + "@elsewhere.com", other = source + "-new@elsewhere.com";
			const purchase = { stripeCustomerId: "cus_" + source, wallet: null, amountUsd: 4 };
			await repositories.readers.recordPurchase({ ...purchase, email: first });
			if (source === "team") await repositories.readers.recordTeamJoin(first, now.toISOString());
			else await repositories.readers.recordVerifiedFree(first, now, undefined, { importedAt: now.toISOString(), membershipJoinedAt: now.toISOString() });
			await repositories.readers.recordPurchase({ ...purchase, email: other });
			const [confirmed] = await repositories.readers.listByEmailKey(first);
			expect(confirmed).toMatchObject({ email: first, membershipJoinedAt: now.toISOString(), stripeCustomerId: null });
			expect((await repositories.readers.listByEmailKey(other))[0]!.membershipJoinedAt).toBeUndefined();
		}
	});

	it("saves and edits per-seat plans through the admin rule form", async () => {
		const repositories = createTestRepositories();
		const response = await buildAdminResponse({ repositories, config, page: "/status", interaction: {
			type: "form_submit", action_id: "save_rule", values: {
				scopeType: "site", scopeKey: "default", model: "subscription", priceUsd: "15", interval: "month", previewWords: "20", teamSeatsMax: "12", teamDomain: "Example.com",
			},
		} });
		expect(response.toast?.type).toBe("success");
		expect(await repositories.rules.list()).toMatchObject([{ priceUsd: 15, teamSeatsMax: 12, teamDomain: "example.com" }]);
	});
	it("binds management to a verified purchaser, rotates links and atomically races the final seat", async () => {
		const { repositories, action } = await fixture();
		expect(await action("owner@example.com", { action: "invite", teamId: "sub_team", email: "invite@elsewhere.com" }, false)).toHaveProperty("error");
		expect(await action("owner@example.com", { action: "invite", teamId: "sub_team", email: "invite@elsewhere.com" })).toHaveProperty("team");
		expect(await action("invite@elsewhere.com", { action: "join", teamId: "sub_team" })).toHaveProperty("team");
		const first = await action("owner@example.com", { action: "rotate", teamId: "sub_team" });
		const next = await action("owner@example.com", { action: "rotate", teamId: "sub_team" });
		expect(first).toHaveProperty("token");
		expect(next).toHaveProperty("token");
		expect(await action("old@elsewhere.com", { action: "join", teamId: "sub_team", token: "token" in first ? first.token : undefined })).toHaveProperty("error");
		const racing = await Promise.all([
			action("new@elsewhere.com", { action: "join", teamId: "sub_team", token: "token" in next ? next.token : undefined }),
			action("domain@example.com", { action: "join", teamId: "sub_team" }),
		]);
		expect(racing.filter(result => "team" in result)).toHaveLength(1);
		expect((await repositories.subscriptions.get("sub_team"))?.team?.members).toHaveLength(2);
		expect(await action("owner@example.com", { action: "resize", teamId: "sub_team", quantity: 2 })).toHaveProperty("error");
		expect(await action("owner@example.com", { action: "remove", teamId: "sub_team", email: "invite@elsewhere.com" })).toHaveProperty("team");
		expect(await action("invite@elsewhere.com", { action: "join", teamId: "sub_team", token: "token" in next ? next.token : undefined })).toHaveProperty("error");
		expect(await action("old@elsewhere.com", { action: "join", teamId: "sub_team", token: "token" in next ? next.token : undefined })).toHaveProperty("team");
	});
	it("borrows access without billing identity and removal does not remove individual access", async () => {
		const { repositories, request, action } = await fixture();
		await action("member@example.com", { action: "join", teamId: "sub_team" });
		const reader = await request("member@example.com");
		const status = await getMembershipStatus({ repositories, request: reader, now });
		expect(status.isMember).toBe(true);
		expect(status.billingMemberships).toEqual([]);
		const content = createTestContent();
		expect((await resolveAccess({ repositories, config, content, request: reader, requestKind: "browser" })).allowed).toBe(true);
		await repositories.entitlements.createOnceForPayment({
			subjectType: "member", subjectId: "member:member@example.com", contentId: content.contentId,
			accessType: "single", source: "grant", status: "active", amountUsd: 0,
			paymentRef: "personal", createdAt: now.toISOString(), expiresAt: null,
		});
		await action("owner@example.com", { action: "remove", teamId: "sub_team", email: "member@example.com" });
		expect((await resolveAccess({ repositories, config, content, request: reader, requestKind: "browser" })).allowed).toBe(true);
	});
	it("expires borrowed access on cancellation while preserving other teams on the plan", async () => {
		const { repositories, initial, action } = await fixture();
		await action("member@example.com", { action: "join", teamId: "sub_team" });
		const subjects = [{ subjectType: "member", subjectId: "member:member@example.com" }] as const;
		expect(await teamEntitlements(repositories, subjects, now.toISOString())).toHaveLength(1);
		await repositories.subscriptions.upsert({ ...initial, id: "sub_other", verifiedCheckoutEmail: "other@example.com", team: { ...initial.team!, members: ["other-member@example.com"] } });
		const record = (await repositories.subscriptions.get(initial.id))!;
		await repositories.subscriptions.upsert({ ...record, status: "canceled" });
		expect(await teamEntitlements(repositories, subjects, now.toISOString())).toHaveLength(0);
		expect((await repositories.subscriptions.get("sub_other"))?.team?.members).toEqual(["other-member@example.com"]);
	});
});


describe("complimentary roster administration", () => {
	it("creates a no-billing partner team, delegates roles, auto-joins a verified domain, protects a full roster and transfers the owner", async () => {
		const { repositories, kv, request } = await fixture();
		const runtime = { repositories, kv, config, actor: "staff-owner" };
		const staff = (payload: Parameters<typeof staffTeamOperation>[0]["payload"]) => staffTeamOperation({ ...runtime, payload });
		const page = await teamsAdminPage({ ...runtime, interaction: {
			type: "form_submit", action_id: "team_create:partner-key", values: {
				ownerEmail: "partner-owner@outside.com", planId: "team-plan", name: "Partner", seats: 3, domain: "partner.test",
			},
		} });
		expect(page.toast?.type).toBe("success");
		const team = (await repositories.entitlements.listComplimentaryTeams())[0]!;
		expect(team).toMatchObject({ source: "grant", amountUsd: 0, complimentaryTeam: { seats: 3, domain: "partner.test", name: "Partner" } });
		expect(await repositories.subscriptions.listAll()).toHaveLength(1); // Only the pre-existing paid team.
		const act = async (email: string, payload: TeamAction) => handleTeamAction({ repositories, config, payload, request: await request(email), now });
		const owner = "partner-owner@outside.com", admin = "delegate@outside.com";
		const teamId = team.id;
		expect(await act(owner, { action: "invite", teamId, email: admin })).toHaveProperty("team");
		expect(await act(owner, { action: "role", teamId, email: admin, role: "admin" })).toHaveProperty("team");
		expect(await act(admin, { action: "join", teamId })).toHaveProperty("team");
		expect(await act(admin, { action: "configure", teamId, name: "Partner renamed", domain: "NewPartner.test" })).toHaveProperty("team");
		expect(await act("unrelated@outside.com", { action: "configure", teamId, name: "Unauthorized", domain: "evil.test" })).toHaveProperty("error");

		async function verifyEmail(email: string) {
			const messages: string[] = [];
			await requestSignInLink({
				repositories, config, request: new Request("https://example.com/account", { method: "POST" }),
				email, now, emailSender: { send: async message => { messages.push(message.text); } },
			});
			expect(messages).toHaveLength(1);
			const link = messages[0]!.split("\n").find(line => line.startsWith("https://"))!;
			const token = new URL(link).searchParams.get(EM_CASH_SIGNIN_TOKEN_PARAM);
			const result = await completeSignIn({ repositories, request: new Request("https://example.com/account", { method: "POST" }), token, now });
			expect(result.ok).toBe(true);
			return new Request("https://example.com/account", { headers: { cookie: `em_cash_session=${result.cookies?.[0]?.value}` } });
		}
		const verifiedDomain = "domain@newpartner.test";
		const joined = await verifyEmail(verifiedDomain);
		expect((await repositories.entitlements.get(teamId))?.complimentaryTeam?.members).toEqual([admin, verifiedDomain]);
		const status = await getMembershipStatus({ repositories, request: joined, now });
		expect(status.memberships[0]).toMatchObject({ teamSeat: true, teamSeats: 3 });
		expect(status.billingMemberships).toEqual([]);
		const full = await verifyEmail("full@newpartner.test");
		expect((await getMembershipStatus({ repositories, request: full, now })).isMember).toBe(false);
		expect(await act(admin, { action: "invite", teamId, email: "another@outside.com" })).toHaveProperty("error");
		expect(await act(admin, { action: "role", teamId, email: verifiedDomain, role: "admin" })).toHaveProperty("team");
		expect(await act(verifiedDomain, { action: "resize", teamId, quantity: 4 })).toHaveProperty("error");
		const personal = await grantMembership({ repositories, email: verifiedDomain, ruleId: "team-plan", now, grantedBy: "staff-owner" });
		expect(personal.ok).toBe(true);
		expect(await act(admin, { action: "remove", teamId, email: verifiedDomain })).toHaveProperty("team");
		expect((await getMembershipStatus({ repositories, request: joined, now })).isMember).toBe(true);
		const reverified = await verifyEmail(verifiedDomain);
		expect((await repositories.entitlements.get(teamId))?.complimentaryTeam?.members).toEqual([admin]);
		expect((await getMembershipStatus({ repositories, request: reverified, now })).isMember).toBe(true);

		expect(await staff({ action: "update-comp", teamId, ownerEmail: owner, name: "Partner renamed", seats: 1, domain: "newpartner.test" })).toHaveProperty("error");
		expect(await staff({ action: "update-comp", teamId, ownerEmail: admin, name: "Partner transferred", seats: 1 })).toHaveProperty("team");
		const transferred = await repositories.entitlements.get(teamId);
		expect(transferred?.subjectId).toBe("member:" + admin);
		expect(transferred?.complimentaryTeam).toMatchObject({ seats: 1, members: [] });
		expect(await staff({ action: "revoke-comp", teamId })).toHaveProperty("team");
		expect((await getMembershipStatus({ repositories, request: await request(admin), now })).isMember).toBe(false);
		expect((await getMembershipStatus({ repositories, request: reverified, now })).isMember).toBe(true);
		expect(await repositories.subscriptions.listAll()).toHaveLength(1);
	});
});
