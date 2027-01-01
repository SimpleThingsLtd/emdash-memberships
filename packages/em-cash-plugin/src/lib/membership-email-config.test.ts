import { describe, expect, it } from "vitest";

import { resolveEmCashConfig } from "./config.js";
import {
	MEMBERSHIP_EMAIL_DEFAULTS,
	parseMembershipEmailSettings,
	parseMembershipEmailSwitches,
	parseOwnerEmails,
	parseWelcomePath,
} from "./membership-email-config.js";

describe("membership email settings", () => {
	it("has the defaults Restrict Content Pro sites expect, less what Stripe sends itself", () => {
		const { enabled, problem } = parseMembershipEmailSwitches(undefined);
		expect(problem).toBeNull();
		expect(enabled).toEqual({
			"member.joined": true,
			"owner.joined": true,
			"member.payment_failed": false,
			"owner.payment_failed": true,
			"member.cancelled": true,
			"owner.cancelled": true,
			"member.ended": true,
			"owner.ended": true,
			"member.renewal_paid": false,
			"owner.renewal_paid": false,
			"member.trial_ending": true,
			"member.win_back": true,
			"member.access_ending": false,
			"member.gift_received": true,
			"member.gift_redeemed": true,
			"member.gift_bought": true,
			"member.gift_redeem_reminder": true,
			"member.gift_ending": true,
			"member.founding_launch_soon": true,
			"member.founding_launch": true,
			"member.founding_reminder": true,
			"member.founding_ended": true,
			"member.team_invited": true,
			"member.team_changed": true,
			"member.plan_approved": true,
		});
	});

	it("applies changes in order, with * for every audience or event", () => {
		const { enabled } = parseMembershipEmailSwitches(
			" *.*=off , member.joined=ON, owner.payment_failed = on ",
		);
		expect(Object.entries(enabled).filter(([, on]) => on).map(([kind]) => kind)).toEqual([
			"member.joined",
			"owner.payment_failed",
		]);
		expect(parseMembershipEmailSwitches("*.renewal_paid=on").enabled["owner.renewal_paid"]).toBe(true);
		expect(parseMembershipEmailSwitches("owner.*=off").enabled["member.ended"]).toBe(true);
	});

	it("sends nothing when EM_CASH_EMAILS cannot be read, and says which item without repeating it", () => {
		for (const value of ["member.welcome=on", "member.joined", "admin.joined=off", "member.joined=yes"]) {
			const { enabled, problem } = parseMembershipEmailSwitches(`owner.ended=off,${value}`);
			expect(Object.values(enabled).every((on) => !on)).toBe(true);
			expect(problem).toContain("item 2");
			expect(problem).not.toContain(value);
		}
	});

	it("takes up to five owner addresses, normalised and without duplicates", () => {
		expect(parseOwnerEmails(" Robin@Example.com, team@example.com,,robin@example.com ")).toEqual({
			addresses: ["robin@example.com", "team@example.com"],
			problem: null,
		});
		const five = ["a", "b", "c", "d", "e"].map((name) => `${name}@example.com`).join(",");
		expect(parseOwnerEmails(five).addresses).toHaveLength(5);
		expect(parseOwnerEmails(undefined)).toEqual({ addresses: [], problem: null });
	});

	it("sends no owner notice when there are more than five or one is not an address, and never repeats them", () => {
		const six = ["a", "b", "c", "d", "e", "f"].map((name) => `${name}@example.com`).join(",");
		const tooMany = parseOwnerEmails(six);
		expect(tooMany.addresses).toEqual([]);
		expect(tooMany.problem).toContain("holds 6 addresses");
		expect(tooMany.problem).not.toContain("@");

		const bad = parseOwnerEmails("robin@example.com, not an address");
		expect(bad.addresses).toEqual([]);
		expect(bad.problem).toContain("item 2");
		expect(bad.problem).not.toContain("robin");
	});

	it("sends nothing when EM_CASH_EMAILS is set but holds no switch at all", () => {
		for (const value of [",,,", " , ", ","]) {
			const { enabled, problem } = parseMembershipEmailSwitches(value);
			expect(Object.values(enabled).every((on) => !on)).toBe(true);
			expect(problem).toContain("EM_CASH_EMAILS");
		}
		expect(parseMembershipEmailSwitches("   ").problem).toBeNull();
	});

	it("takes a welcome path on this site and refuses anything else", () => {
		expect(parseWelcomePath("/videos")).toEqual({ path: "/videos", problem: null });
		expect(parseWelcomePath(undefined)).toEqual({ path: null, problem: null });
		for (const value of [
			"https://evil.example/",
			"//evil.example",
			"videos",
			"/\\evil",
			"/a b",
			"/welcome?email=reader@example.com&token=secret",
			"/welcome#token",
		]) {
			const parsed = parseWelcomePath(value);
			expect(parsed.path).toBeNull();
			expect(parsed.problem).toContain("EM_CASH_WELCOME_PATH");
		}
	});

	it("reaches the config from the environment", () => {
		const config = resolveEmCashConfig({
			EM_CASH_EMAILS: "member.cancelled=off",
			EM_CASH_OWNER_EMAILS: "owner@example.com",
			EM_CASH_WELCOME_PATH: "/start",
		});
		expect(config.membershipEmails).toEqual({
			enabled: { ...MEMBERSHIP_EMAIL_DEFAULTS, "member.cancelled": false },
			ownerAddresses: ["owner@example.com"],
			welcomePath: "/start",
			problems: [],
		});
		expect(parseMembershipEmailSettings({}).ownerAddresses).toEqual([]);
	});
});
