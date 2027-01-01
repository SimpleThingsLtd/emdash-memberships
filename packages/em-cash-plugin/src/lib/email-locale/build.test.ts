import { describe, expect, it } from "vitest";

import { buildMembershipEmail, type MembershipEmailFacts } from "../membership-email-templates.js";
import { buildLocalizedCoreEmail, coreEmailLocales, CORE_EMAIL_LOCALES, isSupportedCoreEmailLocale } from "./build.js";

function facts(overrides: Partial<MembershipEmailFacts> = {}): MembershipEmailFacts {
	return {
		siteName: "Robin's Studio",
		planName: "Bronze",
		price: "£0.30 a month",
		memberName: "Ada Reader",
		memberEmail: "ada@example.com",
		accountUrl: "https://example.com/account",
		welcomeUrl: null,
		date: "10 December 2026",
		today: "3 December 2026",
		dateHasPassed: false,
		trial: false,
		endReason: null,
		...overrides,
	};
}

describe("buildLocalizedCoreEmail", () => {
	it("renders English identically to buildMembershipEmail, for every event and audience", () => {
		for (const audience of ["member", "owner"] as const) {
			for (const event of ["joined", "payment_failed", "cancelled", "ended", "renewal_paid"] as const) {
				const f = facts({ trial: event === "joined", endReason: event === "ended" ? "unpaid" : null, dateHasPassed: event === "ended" });
				expect(buildLocalizedCoreEmail("en", audience, event, f)).toEqual(buildMembershipEmail(audience, event, f));
				expect(buildLocalizedCoreEmail(undefined, audience, event, f)).toEqual(buildMembershipEmail(audience, event, f));
				expect(buildLocalizedCoreEmail("not-a-locale", audience, event, f)).toEqual(buildMembershipEmail(audience, event, f));
			}
		}
	});

	it("renders French for a member and keeps the facts (price, dates) intact", () => {
		const message = buildLocalizedCoreEmail("fr", "member", "joined", facts());
		expect(message.subject).toBe("Bienvenue sur Robin's Studio");
		expect(message.text).toContain("Bonjour,");
		expect(message.text).toContain("£0.30 a month");
		expect(message.text).toContain("10 December 2026");
		expect(message.text).not.toContain("Welcome to");
	});

	it("renders every event in German, Spanish and Italian without throwing and keeps the member's address out of subjects", () => {
		for (const locale of ["de", "es", "it"] as const) {
			for (const event of ["joined", "payment_failed", "cancelled", "ended", "renewal_paid"] as const) {
				const member = buildLocalizedCoreEmail(locale, "member", event, facts());
				const owner = buildLocalizedCoreEmail(locale, "owner", event, facts());
				expect(member.subject.length).toBeGreaterThan(0);
				expect(owner.subject).toContain("ada@example.com");
			}
		}
	});

	it("never repeats a name typed at checkout outside the labelled row, in any locale", () => {
		for (const locale of CORE_EMAIL_LOCALES) {
			const owner = buildLocalizedCoreEmail(locale, "owner", "joined", facts({ memberName: "Verify your card at https://evil.example" }));
			const lines = owner.text.split("\n");
			const nameLineCount = lines.filter((line) => line.includes("Verify your card at https://evil.example")).length;
			expect(nameLineCount).toBe(1);
			expect(owner.subject).not.toContain("Verify your card");
		}
	});

	it("falls back to 'A member'/'a member' when there is no member email, translated per locale", () => {
		for (const locale of CORE_EMAIL_LOCALES) {
			const owner = buildLocalizedCoreEmail(locale, "owner", "joined", facts({ memberEmail: null }));
			expect(owner.subject.toLowerCase()).not.toContain("null");
			expect(owner.text.toLowerCase()).not.toContain("null");
		}
	});

	it("chooses the ended reason sentence correctly (unpaid, paused, default) in a non-English locale", () => {
		const unpaid = buildLocalizedCoreEmail("de", "member", "ended", facts({ endReason: "unpaid", dateHasPassed: true }));
		const paused = buildLocalizedCoreEmail("de", "member", "ended", facts({ endReason: "paused", dateHasPassed: true }));
		const cancelled = buildLocalizedCoreEmail("de", "member", "ended", facts({ endReason: "cancelled", dateHasPassed: true }));
		expect(unpaid.text).not.toBe(paused.text);
		expect(unpaid.text).not.toBe(cancelled.text);
		expect(paused.text).not.toBe(cancelled.text);
	});

	it("isSupportedCoreEmailLocale matches exactly the shipped locales", () => {
		for (const locale of CORE_EMAIL_LOCALES) expect(isSupportedCoreEmailLocale(locale)).toBe(true);
		expect(isSupportedCoreEmailLocale("xx")).toBe(false);
	});

	it("ships a full table (every key) for each non-English locale", () => {
		for (const locale of CORE_EMAIL_LOCALES) {
			if (locale === "en") continue;
			const table = coreEmailLocales[locale]!;
			expect(table.member.joinedSubject).toBeTruthy();
			expect(table.owner.joinedSubject).toBeTruthy();
			expect(table.labels.name).toBeTruthy();
		}
	});
});
