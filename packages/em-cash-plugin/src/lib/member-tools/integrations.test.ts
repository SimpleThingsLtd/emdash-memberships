import { describe, expect, it, vi } from "vitest";
import { sha256Hex } from "../rate-limit.js";
import { createCountedTestRepositories } from "../test-utils.js";
import { revokeComplimentaryTeam } from "../services/teams.js";
import { grantMembership } from "../services/grants.js";
import type { EntitlementRecord } from "../types.js";
import { changeDestination, destinations } from "./destinations.js";
import { eraseEventProfiles, publishMemberEvent, recoverFanout, subscriberFeed } from "./outbox.js";
import { settleMemberPlans } from "./plan-events.js";
import { saveAnswers, saveQuestions } from "./profile.js";

const email = "reader@example.test";
describe("durable membership integrations", () => {
	it("recovers a free member's first plan gain when the grant committed before its event", async () => {
		const { repositories, storage } = createCountedTestRepositories();
		const at = new Date().toISOString();
		await repositories.rules.create({ id: "annual", model: "subscription", scopeType: "site", scopeKey: "default",
			priceUsd: 10, interval: "year", previewMode: "truncate", previewWords: 10, ttlHours: null, freeCount: null,
			windowDays: null, createdAt: at, updatedAt: at });
		const grant = () => grantMembership({ repositories, email, id: "first-grant", distinct: true, ruleId: "annual" });
		vi.spyOn(repositories, "memberEvent").mockRejectedValueOnce(new Error("interrupted publication"));
		await expect(grant()).rejects.toThrow("interrupted publication");
		expect(await storage.entitlements.get("first-grant")).toMatchObject({ status: "active" });
		expect((await storage.member_plan_state.get(await sha256Hex(email)))?.plans).toEqual([]);
		await grant();
		await grant();
		const changes = await storage.member_events.query({ where: { type: "member.plans_changed" } });
		expect(changes.items.map(row => row.data.planChange)).toEqual([{ before: [], after: ["annual"] }]);
	});

	it("recovers interrupted fan-out with the original audience and field selection, and erases unacknowledged answers", async () => {
		const { storage, kv } = createCountedTestRepositories();
		await saveQuestions(kv, ["region", "private"].map(key => ({ key, label: key, type: "text", atSignup: true, required: false, options: [] })), null);
		await saveAnswers(kv, email, { region: "original answer", private: "private answer" });
		const add = async (name: string, profileFields: string[]) => changeDestination(kv, { action: "destination-add", name, url: null, types: ["member.profile_updated"], enabled: true,
			profileFields, revision: (await destinations(kv))?.revision ?? null });
		const first = await add("Listener A", ["region"]), second = await add("Listener B", []);
		const event = { type: "member.profile_updated" as const, email, occurrence: "saved-revision" };
		vi.spyOn(storage.member_event_deliveries, "compareAndSet").mockRejectedValueOnce(new Error("interrupted"));
		await expect(publishMemberEvent(storage, kv, event)).rejects.toThrow("interrupted");
		const third = await add("New listener", ["private"]);
		await saveAnswers(kv, email, { region: "later answer", private: "private answer" });
		await Promise.all([recoverFanout(storage), publishMemberEvent(storage, kv, event)]);
		expect(await storage.member_event_deliveries.count()).toBe(2);
		expect(JSON.stringify((await storage.member_events.query()).items)).not.toContain("answer");
		const read = (d: typeof first) => subscriberFeed(storage, kv, d.id, d.secret!, 1);
		const batch = await read(first);
		expect(batch.events?.[0]?.profile).toEqual({ region: "original answer" });
		expect((await read(second)).events?.[0]?.profile).toBeUndefined();
		expect((await read(third)).events).toEqual([]);
		await expect(subscriberFeed(storage, kv, second.id, second.secret!, 1, batch.receipt!)).rejects.toMatchObject({ status: 400 });
		await eraseEventProfiles(storage, await sha256Hex(email));
		expect((await read(first)).events).toEqual([]);
		expect(JSON.stringify((await storage.member_event_deliveries.query()).items)).not.toContain("answer");
	});

	it("reports overlapping grants, scheduled starts and expiry from the same access calculation as the reader", async () => {
		const { repositories, storage } = createCountedTestRepositories();
		const start = new Date("2030-01-01"), next = new Date("2030-01-02"), end = new Date("2030-01-03"), after = new Date("2030-01-04");
		const grant = (id: string, from: Date, until: Date): EntitlementRecord => ({ id, subjectType: "member", subjectId: "member:" + email, ruleId: "annual",
			contentId: "*", accessType: "subscription", source: "grant", status: "active", amountUsd: 0, paymentRef: id,
			createdAt: start.toISOString(), startsAt: from.toISOString(), expiresAt: until.toISOString() });
		await storage.entitlements.put("one", grant("one", next, end));
		await storage.entitlements.put("two", grant("two", next, after));
		await repositories.refreshMemberPlans(email, { now: start });
		const settle = (date: Date) => settleMemberPlans(storage.member_plan_state, repositories, storage.member_events, date);
		const changes = async () => (await storage.member_events.query({ where: { type: "member.plans_changed" }, orderBy: { occurredAt: "asc" } })).items.map(r => r.data.planChange);
		expect(await changes()).toEqual([]);
		await settle(next); await settle(end);
		expect(await changes()).toEqual([{ before: [], after: ["annual"] }]);
		await Promise.all([settle(after), settle(after)]);
		expect(await changes()).toEqual([{ before: [], after: ["annual"] }, { before: ["annual"], after: [] }]);
	});

	it("rechecks a revoked team's occupied seats in batches and preserves a separately held plan", async () => {
		const { repositories, storage } = createCountedTestRepositories();
		const now = new Date();
		const members = Array.from({ length: 7 }, (_, index) => "seat" + index + "@example.test");
		const teamId = "comp-team-fixture";
		const grant: EntitlementRecord = {
			id: teamId, subjectType: "member", subjectId: "member:owner@example.test", ruleId: "annual",
			contentId: "*", accessType: "subscription", source: "grant", status: "active", amountUsd: 0,
			paymentRef: teamId, createdAt: now.toISOString(), expiresAt: null, teamManaged: true,
			complimentaryTeam: { seats: 8, maxSeats: 8, members, invites: [], creationDigest: "fixture" },
		};
		await storage.entitlements.put(teamId, grant);
		await storage.entitlements.put("own", { ...grant, id: "own", subjectId: "member:" + members[6], teamManaged: false, complimentaryTeam: undefined });
		for (const email of members) await repositories.refreshMemberPlans(email, { baseline: true });
		for (let retry = 0; retry < 2; retry++) expect(await revokeComplimentaryTeam(repositories, teamId, now)).toHaveProperty("team");
		const losses = () => storage.member_events.query({ where: { type: "member.plans_changed" } });
		expect((await losses()).items).toHaveLength(1); // The team owner's own grant.
		const tick = () => settleMemberPlans(storage.member_plan_state, repositories, storage.member_events, now);
		await tick();
		expect((await losses()).items).toHaveLength(6);
		await Promise.all([tick(), tick()]);
		const changes = (await losses()).items.map(row => row.data);
		expect(changes).toHaveLength(7);
		expect(changes.every(event => event.planChange?.before[0] === "annual" && event.planChange.after.length === 0)).toBe(true);
		expect(changes.map(event => event.memberId)).not.toContain(await sha256Hex(members[6]!));
	});
});
