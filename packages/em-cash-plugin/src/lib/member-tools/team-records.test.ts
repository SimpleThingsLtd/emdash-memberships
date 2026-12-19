import { expect, it, vi } from "vitest";
import { sha256Hex } from "../rate-limit.js";
import { createComplimentaryTeam, handleTeamAction } from "../services/teams.js";
import { createCountedTestRepositories, createTestConfig } from "../test-utils.js";
import type { SubscriptionRecord } from "../types.js";
import { eraseMember } from "./erase.js";
import { exportPage } from "./export.js";
import { parseMemberCsv } from "./import-csv.js";
import { accountHistory } from "./operator.js";
import { memberColumns, memberCsvRow } from "./transfer-format.js";

it("exports separately paged seats and erases one member without changing the team's bill or other seats", async () => {
	const { repositories, kv, storage } = createCountedTestRepositories();
	const ctx = { kv, storage, log: { info: vi.fn() } }, config = createTestConfig();
	const email = "seat@example.org", owner = "owner@example.org", other = "other@example.org";
	const expires = "2099-01-01T00:00:00.000Z";
	const subscription: SubscriptionRecord = {
		id: "sub_team", stripeCustomerId: "cus_owner", verifiedCheckoutEmail: owner, email: owner,
		status: "active", ruleId: "team", ruleScopeType: "site", ruleScopeKey: "default",
		priceUsd: 5, currency: "usd", interval: "month", currentPeriodEnd: expires, paidThrough: expires,
		cancelAtPeriodEnd: false, endedAt: null, createdAt: "2020-01-01", updatedAt: "2020-01-01",
		membershipJoinedAt: "2019-01-01", teamManaged: true,
		team: { seats: 3, maxSeats: 10, priceId: "price_team", itemId: "si_team", livemode: false, domain: "example.org",
			members: [email, other], invites: ["invited@example.org"], linkHash: "private-link-hash" },
	};
	await repositories.subscriptions.upsert(subscription);
	await repositories.entitlements.createOnceForPayment({ subjectType: "user", subjectId: "stripe:cus_owner",
		paymentRef: "stripe_sub:sub_team", source: "stripe", status: "active", amountUsd: 15,
		contentId: "*", accessType: "subscription", createdAt: "2020-01-01", expiresAt: expires });
	await repositories.readers.recordVerifiedFree(other, new Date());
	expect((await exportPage(ctx, { section: "readers", limit: 1 })).rows[0]).toMatchObject({ status: "team" });
	const billing = await exportPage(ctx, { section: "subscriptions", limit: 1 });
	expect(billing.rows[0]).toMatchObject({ team_seats: 3, price: 5, starts_at: "2019-01-01", stripe_customer_id: "cus_owner" });
	const first = await exportPage(ctx, { section: "team_seats", limit: 1 });
	const second = await exportPage(ctx, { section: "team_seats", limit: 1, cursor: first.cursor! });
	expect(first.rows).toMatchObject([{ record_type: "team_seat", status: "active", email, plan: "team", ends_at: expires }]);
	expect(second.rows).toMatchObject([{ email: other }]);
	expect(second.cursor).toBeNull();
	for (const secret of ["private-link-hash", "invited@example.org", "cus_owner"]) expect(JSON.stringify(first.rows)).not.toContain(secret);
	const csv = memberColumns.join(",") + "\r\n" + memberCsvRow(billing.rows[0]!) + memberCsvRow(first.rows[0]!);
	expect(parseMemberCsv(csv, []).map(row => row.ignored)).toEqual([expect.stringContaining("team"), expect.stringContaining("team")]);

	const history = await accountHistory(ctx, repositories, email);
	expect(history).toMatchObject({ found: true, billing: [], teams: [{ role: "member", plan: "team" }] });
	await eraseMember(ctx, repositories, config, email, "admin", crypto.randomUUID());
	const remaining = (await repositories.subscriptions.get("sub_team"))!;
	expect(remaining).toMatchObject({ stripeCustomerId: "cus_owner", team: { members: [other], seats: 3,
		excludedMailboxHashes: [await sha256Hex(email)] } });
	expect(JSON.stringify(remaining)).not.toContain(email);
	const request = async (address: string) => {
		const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + address }], expiresAt: null });
		return new Request("https://example.org/account", { headers: { cookie: "em_cash_session=" + token } });
	};
	const join = { action: "join" as const, teamId: "sub_team" };
	expect(await handleTeamAction({ repositories, config, request: await request(email), payload: join })).toHaveProperty("error");
	const invite = { action: "invite" as const, teamId: "sub_team", email };
	// The legacy fixture was overbooked by an outstanding invitation.
	// Erasure frees one occupied seat, but the remaining invitation still
	// reserves it. Free capacity before explicitly re-inviting.
	expect(await handleTeamAction({ repositories, config, request: await request(owner), payload: invite })).toHaveProperty("error");
	expect(await handleTeamAction({ repositories, config, request: await request(owner), payload: { action: "remove", teamId: "sub_team", email: "invited@example.org" } })).toHaveProperty("team");
	expect(await handleTeamAction({ repositories, config, request: await request(owner), payload: invite })).toHaveProperty("team");
	expect(await handleTeamAction({ repositories, config, request: await request(email), payload: join })).toHaveProperty("team");
});

it("exports complimentary owners and delegated seats, erasing a delegated member without deleting the team", async () => {
	const { repositories, kv, storage } = createCountedTestRepositories();
	const ctx = { kv, storage, log: { info: vi.fn() } }, config = createTestConfig();
	const owner = "owner@example.org", member = "delegate@example.org", other = "other@example.org";
	await repositories.rules.create({ id: "partner-plan", model: "subscription", scopeType: "site", scopeKey: "default", priceUsd: 5,
		interval: "month", previewMode: "truncate", previewWords: 10, ttlHours: null, freeCount: null, windowDays: null,
		createdAt: "2026-01-01", updatedAt: "2026-01-01" });
	const create = () => createComplimentaryTeam({ repositories, kv, config, ownerEmail: owner, planId: "partner-plan", name: "Partner", seats: 3,
		domain: "example.org", actor: "staff", key: "partner-team" });
	const created = await create();
	if (!("team" in created)) throw new Error(created.error);
	const id = created.team.id;
	const root = (await repositories.entitlements.get(id))!;
	await repositories.entitlements.put({ ...root, complimentaryTeam: { ...root.complimentaryTeam!, members: [member, other], admins: [member], linkHash: "private" } });
	const seats = await exportPage(ctx, { section: "team_seats", limit: 3 });
	expect(seats.rows).toMatchObject([
		{ email: owner, team_kind: "complimentary", team_role: "owner", status: "active" },
		{ email: member, team_kind: "complimentary", team_role: "admin", status: "active" },
		{ email: other, team_kind: "complimentary", team_role: "member", status: "active" },
	]);
	expect(seats.cursor).toBeNull();
	expect(JSON.stringify(seats.rows)).not.toContain("private");
	const rootRow = (await exportPage(ctx, { section: "entitlements", limit: 3 })).rows[0]!;
	expect(rootRow).toMatchObject({ source: "team", team_seats: 3, team_kind: "complimentary" });
	expect(parseMemberCsv(memberColumns.join(",") + "\r\n" + memberCsvRow(rootRow), [])[0]?.ignored).toContain("team");
	expect(await accountHistory(ctx, repositories, member)).toMatchObject({ teams: [{ kind: "complimentary", role: "admin", plan: "partner-plan" }], billing: [] });
	await eraseMember(ctx, repositories, config, member, "staff", crypto.randomUUID());
	const remaining = (await repositories.entitlements.get(id))!;
	expect(remaining).toMatchObject({ subjectId: "member:" + owner, complimentaryTeam: { members: [other], admins: [], excludedMailboxHashes: [await sha256Hex(member)] } });
	expect(JSON.stringify(remaining)).not.toContain(member);
	expect(await repositories.subscriptions.listAll()).toEqual([]);
	const { token } = await repositories.sessions.create({ subjects: [{ subjectType: "member", subjectId: "member:" + member }], expiresAt: null });
	expect(await handleTeamAction({ repositories, config, request: new Request("https://example.org", { headers: { cookie: `em_cash_session=${token}` } }),
		payload: { action: "join", teamId: id } })).toHaveProperty("error");
	await eraseMember(ctx, repositories, config, owner, "staff", crypto.randomUUID());
	expect(await repositories.entitlements.get(id)).toBeNull();
	expect(await create()).toHaveProperty("error");
});
