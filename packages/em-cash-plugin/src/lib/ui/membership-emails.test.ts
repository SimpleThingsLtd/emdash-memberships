import { describe, expect, it } from "vitest";

import { parseMembershipEmailSettings } from "../membership-email-config.js";
import { buildAdminResponse } from "../services/admin.js";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import {
	MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING,
	MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING,
} from "./membership-emails.js";

const OWNERS = "robin@example.com, team@example.com";

async function statusPage(input: { env?: Record<string, string>; emailAvailable?: boolean }) {
	const repositories = createTestRepositories();
	await repositories.membershipEmails.recordProblem({
		at: "2026-11-10T12:00:00.000Z",
		kind: "owner.joined",
		reason: "TypeError",
	});
	const response = await buildAdminResponse({
		repositories,
		config: createTestConfig({
			demoProtectedContentIds: [],
			membershipEmails: parseMembershipEmailSettings({ EM_CASH_OWNER_EMAILS: OWNERS, ...input.env }),
		}),
		page: "/status",
		emailAvailable: input.emailAvailable,
	});
	return JSON.stringify(response);
}

describe("the status page's membership emails section", () => {
	it("says which emails are on and how many owner addresses there are, never the addresses", async () => {
		const page = await statusPage({ emailAvailable: true });

		expect(page).toContain("Membership emails");
		expect(page).toContain('"label":"Member: welcome","value":"On"');
		expect(page).toContain('"label":"Member: payment failed","value":"Off"');
		expect(page).toContain('"label":"Owner: renewal failed","value":"On"');
		expect(page).toContain('"label":"Owner addresses","value":"2 configured"');
		expect(page).toContain("The email provider refused it (TypeError)");
		expect(page).not.toContain("robin@example.com");
		expect(page).not.toContain("team@example.com");
		expect(page).not.toContain(MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING);
		expect(page).toContain(MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING);
	});

	it("warns when emails are on but the site has no email provider", async () => {
		const page = await statusPage({ emailAvailable: false });
		expect(page).toContain(MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING);
	});

	it("removes the external failed-payment sender warning when that member notice is enabled", async () => {
		const page = await statusPage({
			emailAvailable: false,
			env: { EM_CASH_EMAILS: "member.payment_failed=on" },
		});
		expect(page).not.toContain(MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING);
		expect(page).toContain(MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING);
		expect(page).toContain('"label":"Member: payment failed","value":"On"');
	});

	it("does not warn about the provider when every email is off", async () => {
		const page = await statusPage({ emailAvailable: false, env: { EM_CASH_EMAILS: "*.*=off" } });
		expect(page).not.toContain(MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING);
		expect(page).toContain(MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING);
	});

	it("shows why a setting was refused, without its value", async () => {
		const page = await statusPage({
			emailAvailable: true,
			env: { EM_CASH_OWNER_EMAILS: "robin@example.com, nonsense" },
		});
		expect(page).toContain("EM_CASH_OWNER_EMAILS could not be read (item 2");
		expect(page).toContain('"label":"Owner addresses","value":"None configured"');
		expect(page).not.toContain("nonsense");
		expect(page).not.toContain("robin@example.com");
	});
});
