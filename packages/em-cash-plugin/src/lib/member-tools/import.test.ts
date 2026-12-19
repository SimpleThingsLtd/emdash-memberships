import { afterEach, describe, expect, it, vi } from "vitest";
import { isActiveEntitlement } from "../entitlement-match.js";
import { createCountedTestRepositories, createTestConfig } from "../test-utils.js";
import { memberWithdrawal, saveMailingConsent } from "../services/mailchimp.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { retrieveImportStripeAccount, retrieveStripeSubscription } from "../payments/stripe-subscriptions.js";
import { getStripeClient } from "../payments/stripe.js";
import { createEmCashNativePlugin } from "../services/plugin.js";
import { makeDownload } from "./download.js";
import { csvInput, runCsvImport } from "./import.js";
import { readAnswers, saveQuestions } from "./profile.js";
import { membershipPopulation } from "../services/memberships-summary.js";
import { hasUntrackedBilling } from "./customer-billing.js";
import { readOfferConsent, saveMembershipOfferPreference } from "../repositories/lifecycle-delivery.js";

vi.mock("../payments/stripe-subscriptions.js", async (orig) => ({
	...await orig<typeof import("../payments/stripe-subscriptions.js")>(), retrieveImportStripeAccount: vi.fn(), retrieveStripeSubscription: vi.fn(),
}));
vi.mock("../payments/stripe.js", async (orig) => ({ ...await orig<typeof import("../payments/stripe.js")>(), getStripeClient: vi.fn() }));

const now = new Date("2026-12-01T10:00:00Z");
const config = createTestConfig({ currency: "gbp" });
const field = { key: "interest", label: "Interest", type: "text" as const, required: false, atSignup: true, options: [] };

async function fixture() {
	const { storage, kv, repositories, counter } = createCountedTestRepositories();
	const ctx = { storage, kv, user: { id: "owner", role: 50 }, log: { info: vi.fn() } };
	await storage.rules.put("support", { id: "support", model: "subscription", scopeKey: "default", scopeType: "site", priceUsd: 30, name: "Supporter" } as never);
	await saveQuestions(kv, [field], null);
	const run = (csv: string, input: object = {}) => runCsvImport(ctx, repositories, config,
		csvInput.parse({ action: "preview", csv, ...input }), "owner", now);
	async function apply(csv: string, extra: object = {}) {
		const review = [];
		let offset: number | null = 0;
		do {
			const batch = await run(csv, { ...extra, offset });
			const applied = await run(csv, { ...extra, action: "apply", offset, reviewedAt: batch.reviewedAt, reviewKey: batch.reviewKey });
			review.push(...applied.review); offset = batch.nextOffset;
		} while (offset !== null);
		return review;
	}
	const read = async (path: string) => createEmCashNativePlugin().routes!["members-export"]!.handler({ ...ctx,
		input: Object.fromEntries(new URL(path, "https://example.org").searchParams) } as never);
	return { storage, kv, ctx, repositories, counter, run, apply, read };
}

const csv = `Email Address,Membership Level,External ID,Start Date,End Date,Status,profile_interest,newsletter
Reader@example.org,Supporter,one,2020-03-04,2030-01-01,active,"Arts, music",withdrawn
reader@example.org,support,two,2025-01-01,2031-01-01,active,,
free@example.org,,free,2019-03-05,,free,Books,true
new@example.org,support,next,2028-01-01,,active,,`;

afterEach(() => vi.resetAllMocks());

describe("generic member CSV", () => {
	it("repairs an older unindexed identity even when the member also has a current reader record", async () => {
		const f = await fixture(), email = "both@example.org";
		const current = await f.repositories.readers.recordVerifiedFree(email, now);
		await f.storage.readers.put("legacy-customer", { ...current, id: "legacy-customer", email: "Both@Example.org", emailKey: null, stripeCustomerId: "cus_old" });
		await f.apply("email\n" + email);
		expect((await f.repositories.readers.listByEmailKey(email)).map((r) => r.id).sort()).toEqual([current.id, "legacy-customer"].sort());
	});

	it("previews without writes, restores old IDs/dates and overlapping grants, and preserves withdrawals and revocations on replay", async () => {
		const f = await fixture();
		await f.storage.readers.put("old", { id: "old", email: "READER@Example.org", wallets: [], stripeCustomerId: null,
			createdAt: "2015-03-04T00:00:00.000Z", updatedAt: "2015-03-04T00:00:00.000Z", totalSpentUsd: 0, grantsCount: 0 });
		f.counter.reset();
		const preview = await f.run(csv);
		expect(preview.review.map((r) => r.status)).toEqual(["ready", "ready", "ready"]);
		expect(f.counter.writes).toBe(0);
		expect(await f.kv.list()).toHaveLength(1);
		await expect(f.run(csv, { action: "apply" })).rejects.toMatchObject({ status: 409 });
		await f.apply(csv);
		expect((await f.repositories.readers.listAll()).map((r) => r.id)).toHaveLength(3);
		expect((await f.storage.readers.get("old"))?.emailKey).toBe("reader@example.org");
		expect(await memberWithdrawal(f.kv, "reader@example.org")).toBe(true);
		expect(await readAnswers(f.kv, "reader@example.org")).toEqual({ interest: "Arts, music" });
		const grants = await f.repositories.entitlements.listGrants();
		expect(grants).toHaveLength(3);
		expect(isActiveEntitlement(grants.find((r) => r.subjectId.includes("new@"))!, now.toISOString())).toBe(false);
		const grant = grants.find((r) => r.subjectId.includes("reader@"))!;
		await f.storage.entitlements.put(grant.id, { ...grant, status: "revoked" });
		await f.apply(csv);
		expect((await f.storage.entitlements.get(grant.id))?.status).toBe("revoked");

		const exported = await (await makeDownload("csv", f.read as never)).text();
		const next = await fixture();
		expect((await next.apply(exported)).every((row) => row.status === "applied")).toBe(true);
		const restored = await next.repositories.entitlements.listGrants();
		expect(restored.map((r) => [r.portableId, r.createdAt, r.expiresAt, r.status]).sort())
			.toEqual((await f.repositories.entitlements.listGrants()).map((r) => [r.portableId, r.createdAt, r.expiresAt, r.status]).sort());
		expect(await readAnswers(next.kv, "reader@example.org")).toEqual({ interest: "Arts, music" });
		expect(await memberWithdrawal(next.kv, "reader@example.org")).toBe(true);
		expect((await next.repositories.readers.listByEmailKey("reader@example.org"))[0]?.createdAt).toBe("2015-03-04T00:00:00.000Z");
	});

	it("keeps explicitly dated and undated imports distinct through export, reimport and later seat acceptance", async () => {
		const source = await fixture();
		await source.apply("email,starts_at\ndated@example.org,2026-11-29T23:59:59Z\nundated@example.org,");
		const original = (await source.repositories.readers.listByEmailKey("dated@example.org"))[0]!;
		expect(original).toMatchObject({ importedAt: now.toISOString(), membershipJoinedAt: "2026-11-29T23:59:59.000Z" });
		await source.repositories.readers.recordTeamJoin("undated@example.org", new Date(+now + 1).toISOString());
		await source.repositories.readers.recordVerifiedFree("native@example.org", new Date("2026-11-30T00:00:00Z"));
		const csv = await (await makeDownload("csv", source.read as never)).text();
		const restored = await fixture();
		await restored.apply(csv);
		for (const repo of [source.repositories, restored.repositories]) {
			const results = membershipPopulation(await repo.readers.listAll(), [], [], now);
			expect(results).toMatchObject({ accounts: 3, growth: { confirmedInWindow: 2, missingJoinDate: 1 } });
			expect(results.growth.daily.slice(-3)).toEqual([
				{ date: "2026-11-29", newMembers: 1 }, { date: "2026-11-30", newMembers: 1 }, { date: "2026-12-01", newMembers: 0 },
			]);
		}
		const legacy = await fixture();
		await legacy.apply("record_type,record_id,email,starts_at\nreader,earlier,legacy@example.org,2026-12-01");
		expect(membershipPopulation(await legacy.repositories.readers.listAll(), [], [], now).growth.missingJoinDate).toBe(1);
	});

	it("detects duplicate IDs, invalid calendar dates, unknown headers and stale reviews; a CSV never opts a member in", async () => {
		const f = await fixture();
		const dupes = "email,external_id,starts_at\na@example.org,ref,2026-01-01\nb@example.org,ref,2026-01-01\nc@example.org,c,2026-02-31";
		expect((await f.run(dupes)).review.map((r) => r.status)).toEqual(["error", "error", "error"]);
		await expect(f.run("mail\nreader@example.org")).rejects.toThrow("email column");
		const audience = { id: "dc/audience", key: "", endpoint: "" };
		await saveMailingConsent(f.kv, audience, "free@example.org", false);
		const preview = await f.run(csv);
		await expect(f.run(csv.replace("Music", "X").replace("Books", "News"), { action: "apply", ...{ reviewedAt: preview.reviewedAt, reviewKey: preview.reviewKey } })).rejects.toMatchObject({ status: 409 });
		await f.apply(csv);
		expect(await memberWithdrawal(f.kv, "free@example.org")).toBe(true);
	});

	it("round trips a membership-offer withdrawal independently of newsletter consent", async () => {
		const f = await fixture(), email = "offers@example.org";
		await saveMembershipOfferPreference(f.kv, email, true);
		await f.apply("email,newsletter,membership_offers\n" + email + ",true,withdrawn");
		expect((await readOfferConsent(f.kv, email))?.enabled).toBe(false);
		expect(await memberWithdrawal(f.kv, email)).toBe(false);
		const restored = await fixture();
		await restored.apply(await (await makeDownload("csv", f.read as never)).text());
		await restored.apply("email,membership_offers\n" + email + ",true");
		expect((await readOfferConsent(restored.kv, email))?.enabled).toBe(false);
	});
});

describe("read-only Stripe customer linking", () => {
	it("checks every local owner, including a partial subscription or older duplicate reader, before linking a customer", async () => {
		const f = await fixture(), email = "member@example.org";
		const api = { customers: { retrieve: vi.fn().mockResolvedValue({ id: "cus_fixture", email, livemode: false }) } };
		vi.mocked(getStripeClient).mockReturnValue(api as never);
		vi.mocked(retrieveImportStripeAccount).mockResolvedValue({ id: "acct_fixture", mode: "test" });
		const csv = "email,stripe_customer_id\n" + email + ",cus_fixture";
		const before = await f.run(csv, { linkStripe: true });
		expect(before.review[0]?.status).toBe("ready");
		await f.storage.subscriptions.put("sub_partial", { id: "sub_partial", stripeCustomerId: "cus_fixture", email: null,
			verifiedCheckoutEmail: "another@example.org" } as never);
		expect((await f.run(csv, { linkStripe: true })).review[0]).toMatchObject({ status: "error", detail: expect.stringContaining("different local member") });
		await expect(f.run(csv, { action: "apply", linkStripe: true, reviewedAt: before.reviewedAt, reviewKey: before.reviewKey })).rejects.toMatchObject({ status: 409 });
		await f.storage.subscriptions.delete("sub_partial");
		const older = await f.repositories.readers.recordIdentity({ stripeCustomerId: "cus_fixture", email: "Another@Example.org", now });
		await f.storage.readers.put("newer", { ...older, id: "newer", email, emailKey: email, updatedAt: new Date(+now + 1000).toISOString() });
		expect((await f.run(csv, { linkStripe: true })).review[0]?.status).toBe("error");
		expect(await f.repositories.readers.listAll()).toHaveLength(2);
	});

	it("binds approval to the processor account, verifies ownership and keeps the billed legacy price with exactly one subscription and entitlement", async () => {
		const f = await fixture();
		const api = { customers: { retrieve: vi.fn().mockResolvedValue({ id: "cus_abc", email: "member@example.org", livemode: false }) },
			subscriptions: { create: vi.fn(), list: vi.fn() }, checkout: { sessions: { create: vi.fn() } } };
		vi.mocked(getStripeClient).mockReturnValue(api as never);
		vi.mocked(retrieveImportStripeAccount).mockResolvedValue({ id: "acct_abc", mode: "test" });
		const snapshot: StripeSubscriptionSnapshot = { id: "sub_abc", customerId: "cus_abc", email: "member@example.org", status: "active",
			currentPeriodEnd: "2027-01-01T00:00:00.000Z", interval: "month", currency: "gbp", unitAmount: 700, intervalCount: 1,
			cancelAtPeriodEnd: false, endedAt: null, latestInvoicePaid: true, livemode: false, metadata: {} };
		vi.mocked(retrieveStripeSubscription).mockResolvedValue({ enabled: true, subscription: snapshot });
		const csv = "email,plan,stripe_customer_id,stripe_subscription_id,created_at\nmember@example.org,support,cus_abc,sub_abc,2018-01-02";
		const preview = await f.run(csv, { linkStripe: true });
		expect(preview.review[0]?.status).toBe("ready");
		expect(await f.repositories.subscriptions.listAll()).toEqual([]);
		vi.mocked(retrieveImportStripeAccount).mockResolvedValueOnce({ id: "acct_other", mode: "test" });
		await expect(f.run(csv, { action: "apply", linkStripe: true, reviewedAt: preview.reviewedAt, reviewKey: preview.reviewKey })).rejects.toMatchObject({ status: 409 });
		await f.apply(csv, { linkStripe: true });
		await f.apply(csv, { linkStripe: true });
		expect(await f.repositories.subscriptions.listAll()).toMatchObject([{ id: "sub_abc", priceUsd: 7, importSource: "csv", createdAt: "2018-01-02T00:00:00.000Z" }]);
		expect(await f.repositories.entitlements.listAll()).toMatchObject([{ source: "stripe", amountUsd: 0, status: "active" }]);
		expect(await f.repositories.readers.listAll()).toMatchObject([{ stripeCustomerId: "cus_abc", totalSpentUsd: 0 }]);
		const downloaded = await (await makeDownload("csv", f.read as never)).text();
		const restored = await fixture();
		const imported = await restored.apply(downloaded, { linkStripe: true });
		expect(imported.map((r) => r.status)).toEqual(["applied", "applied", "skipped"]);
		expect(await restored.repositories.subscriptions.listAll()).toMatchObject([{ id: "sub_abc", priceUsd: 7, currency: "gbp" }]);
		const again = JSON.parse(await (await makeDownload("json", restored.read as never)).text());
		expect(again.members).toContainEqual(expect.objectContaining({ email: "member@example.org", record_type: "reader", status: "paid" }));
		expect(api.subscriptions.create).not.toHaveBeenCalled(); expect(api.checkout.sessions.create).not.toHaveBeenCalled();
		const denied = await f.run(csv.replace("member@example.org", "other@example.org"), { linkStripe: true });
		expect(denied.review[0]?.status).toBe("error");
		api.subscriptions.list.mockReturnValue((async function* () { yield { id: "sub_unknown", status: "active" }; })());
		expect(await hasUntrackedBilling(config, await f.repositories.readers.listAll(), await f.repositories.subscriptions.listAll())).toBe(true);
	});
});
