import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { validateBlockResponse } from "@emdash-cms/blocks/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const stripeMock = vi.hoisted(() => ({ retrieve: vi.fn(), account: vi.fn(), customer: vi.fn(), inventory: vi.fn() }));

vi.mock("../payments/stripe-subscriptions.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe-subscriptions.js")>()),
	retrieveStripeSubscription: stripeMock.retrieve,
	retrieveImportStripeAccount: stripeMock.account,
	retrieveImportStripeCustomer: stripeMock.customer,
}));

vi.mock("stripe", () => ({
	default: class {
		subscriptions = { list: () => ({ autoPagingToArray: stripeMock.inventory }) };
	},
}));

import { buildImportReport } from "./import-report.js";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { isActiveEntitlement } from "../repositories/entitlements.js";
import type { BlockResponse, RuleRecord } from "../types.js";
import { buildAdminResponse } from "./admin.js";
import { adoptMembership } from "./import-runner.js";
import { subscriptionPaymentRef, syncSubscription } from "./subscriptions.js";
import { grantMembership } from "./grants.js";
import { IMPORT_REPLACE_NEEDS_CONFIRM, IMPORT_STORE_FAILED } from "./import-jobs.js";
import { createEmCashNativePlugin, emCashAdminPages, emCashStorage } from "./plugin.js";

const FIXTURE_TEXT = readFileSync(
	fileURLToPath(
		new URL("../../../../../tools/rcp-export/fixtures/example-export.json", import.meta.url),
	),
	"utf8",
);

const account = { id: "acct_SyntheticSource", mode: "test" };

const config = createTestConfig({
	currency: "gbp",
	stripeSecretKey: "sk_test_123",
	publicSiteUrl: "https://example.com",
});

const siteRule: RuleRecord = {
	id: "rule-site",
	scopeType: "site",
	scopeKey: "default",
	model: "subscription",
	priceUsd: 15,
	interval: "month",
	previewMode: "truncate",
	previewWords: 150,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
};

type Repositories = ReturnType<typeof createTestRepositories>;
type Interaction = NonNullable<Parameters<typeof buildAdminResponse>[0]["interaction"]>;

/** The fixture was "exported" at this moment. Pages are built as of then, whatever the clock says. */
const NOW = new Date("2026-11-10T12:00:00.000Z");

beforeEach(() => {
	stripeMock.account.mockReset().mockResolvedValue(account);
	stripeMock.customer.mockReset().mockImplementation(async (_config, id) => id);
	stripeMock.retrieve.mockReset();
	stripeMock.retrieve.mockImplementation(async ({ subscriptionId }: { subscriptionId: string }) => {
		const suffix = subscriptionId.slice("sub_".length);
		// Generated members have cancelled their subscriptions in Stripe.
		const cancelled = subscriptionId.startsWith("sub_GEN");
		if (subscriptionId === "sub_TEST0005") {
			throw Object.assign(new Error("missing"), {
				type: "StripeInvalidRequestError",
				statusCode: 404,
				code: "resource_missing",
			});
		}
		return {
			enabled: true,
			subscription: {
				id: subscriptionId,
				status: cancelled ? "canceled" : "active",
				customerId: `cus_${suffix}`,
				email: null,
				currentPeriodEnd: "2099-12-05T23:59:59.000Z",
				cancelAtPeriodEnd: false,
				endedAt: null,
				interval: "month",
				intervalCount: 1,
				unitAmount: subscriptionId === "sub_TEST0003" ? 1200 : 1000,
				currency: "gbp",
				livemode: false,
				latestInvoicePaid: subscriptionId !== "sub_TEST0002",
				metadata: {},
			},
		};
	});
});

async function page(repositories: Repositories, interaction?: Interaction, actorId = "admin-1", runtimeConfig = config, now = NOW): Promise<BlockResponse> {
	const response = await buildAdminResponse({
		repositories,
		config: runtimeConfig,
		page: "/import",
		interaction: interaction ?? { type: "page_load" },
		emailAvailable: true,
		actorId,
		now,
	});
	// Every response is one the admin will render: valid Block Kit within its size limits.
	const validation = validateBlockResponse(response, { pluginPagePaths: ["/import"] });
	expect(validation.errors).toEqual([]);
	return response;
}

function text(response: BlockResponse): string {
	return JSON.stringify(response.blocks);
}

async function siteWithRule(): Promise<Repositories> {
	const repositories = createTestRepositories();
	await repositories.rules.create(siteRule);
	return repositories;
}

function stripeTerms(overrides: Partial<StripeSubscriptionSnapshot>) {
	const read = stripeMock.retrieve.getMockImplementation()!;
	stripeMock.retrieve.mockImplementation(async (input) => {
		const result = await read(input);
		return { ...result, subscription: { ...result.subscription, ...overrides } };
	});
}

const upload = (file: string, replace?: boolean): Interaction => ({
	type: "form_submit",
	action_id: "import_upload",
	values: { file, ...(replace === undefined ? {} : { replace }) },
});

const form = (action_id: string, values: Record<string, unknown>): Interaction => ({
	type: "form_submit", action_id, values,
});

const click = (action_id: string, value?: unknown): Interaction => ({
	type: "block_action", action_id, value,
});

async function currentJob(repositories: Repositories) {
	return (await repositories.imports.getJob())!;
}

async function rehearse(repositories: Repositories, mapping: Record<string, string> = { level_1: "rule-site", level_2: "rule-site", level_3: "skip" }, runtimeConfig = config) {
	const { id } = await currentJob(repositories);
	const started = await page(repositories, form("import_rehearse", { batch_id: id, ...mapping }), "admin-1", runtimeConfig);
	expect(started.toast?.type, started.toast?.message).toBe("success");
	let response = started;
	for (let press = 0; press < 60; press += 1) {
		response = await page(repositories, click("import_rehearse_continue", id), "admin-1", runtimeConfig);
		if ((await currentJob(repositories)).rehearsal?.completedAt) return { id, response };
	}
	throw new Error("The rehearsal did not finish");
}

async function apply(repositories: Repositories, id: string) {
	let response: BlockResponse;
	for (let press = 0; press < 10; press += 1) {
		response = await page(repositories, click("import_continue", id));
		if ((await currentJob(repositories)).state === "finished") return response;
	}
	throw new Error("Apply did not finish");
}

function reviewRows(response: BlockResponse) {
	const table = response.blocks.find((block) => block.type === "table" && block.block_id === "import-row-review");
	if (table?.type !== "table") throw new Error("No row review table");
	return table.rows;
}

function approvalFormId(response: BlockResponse) {
	const approval = response.blocks.find((block) => block.type === "form" && block.submit.action_id === "import_start");
	if (approval?.type !== "form") throw new Error("Missing approval form");
	return approval.block_id;
}

function actionButton(response: BlockResponse, actionId: string) {
	const button = response.blocks.flatMap((block) => block.type === "actions" ? block.elements : [])
		.find((element) => element.type === "button" && element.action_id === actionId);
	if (button?.type !== "button") throw new Error(`Missing ${actionId} button`);
	return button;
}

const csvValues = {
	format: "csv", column_id: "Source", column_email: "Login", column_levelId: "Tier",
	column_status: "State", column_expirationDate: "End", column_gatewayCustomerId: "Customer",
	column_gatewaySubscriptionId: "Subscription", column_currency: "Currency", column_autoRenew: "Renew",
};

const csvFile = [
	"Source,Login,Tier,State,End,Customer,Subscription,Currency,Renew",
	'pay,paid@example.com,"Reader, monthly",active,2099-01-01,cus_TEST0003,sub_TEST0003,GBP,yes',
	'new,unpaid@example.com,"Reader, monthly",active,2099-01-01,cus_TEST0002,sub_TEST0002,GBP,yes',
	'free,approved@example.com,"Reader, monthly",active,2099-01-01,,,GBP,no',
	'wait,unapproved@example.com,"Reader, monthly",active,none,,,GBP,no',
	'keep,manual@example.com,"Reader, monthly",active,none,,,GBP,no',
	'edit,edited@example.com,"Reader, monthly",active,none,,,GBP,no',
	'dup,duplicate@example.com,"Reader, monthly",active,none,,,GBP,no',
	'dup,DUPLICATE@example.com,"Reader, monthly",active,2099-03-01,,,GBP,no',
	'currency,foreign@example.com,"Reader, monthly",active,none,,,USD,no',
	'disabled,,"Reader, monthly",expired,2020-01-01,cus_TEST0001,sub_TEST0001,GBP,no',
	'customer,customer@example.com,"Reader, monthly",active,none,cus_TEST0004,,GBP,no',
	'missing,missing@example.com,"Reader, monthly",active,2099-01-01,cus_TEST0005,sub_TEST0005,GBP,yes',
	'wrong,wrong@example.com,"Reader, monthly",active,none,cus_OTHER,sub_TEST0040,GBP,no',
	'bad,bad@example.com,"Reader, monthly",active,2099-02-31,,,GBP,no',
].join("\r\n");

it("reconciles the reviewed Stripe references against a processor-only agreement", async () => {
	const repositories = await siteWithRule();
	await page(repositories, upload(FIXTURE_TEXT));
	const { id } = await rehearse(repositories);
	stripeMock.inventory.mockResolvedValueOnce([
		{ id: "sub_TEST0001" },
		{ id: "sub_STRIPEONLY", status: "active", customer: { id: "cus_STRIPEONLY", email: "stripe-only@example.invalid" },
			items: { data: [{ current_period_end: 2000000000, price: { unit_amount: 800, currency: "gbp", recurring: { interval: "month", interval_count: 1 } } }] } },
	]);
	const report = await buildImportReport(repositories, config);
	expect(report).toMatchObject({
		batch: id,
		stripeInventoryReadAt: expect.any(String),
		stripeOnly: [{
			subscription: "sub_STRIPEONLY", customer: "cus_STRIPEONLY", email: "stripe-only@example.invalid",
			billing: { unitAmount: 800, currency: "gbp" }, nextRenewal: { kind: "projected" },
		}],
	});
	expect(report?.rows.find((row) => row.evidence.subscriptionReference === "sub_TEST0001")?.stripe.subscription).toBe("sub_TEST0001");
	expect(stripeMock.inventory).toHaveBeenCalledWith({ limit: 1000 });
});

describe("the Import page", () => {
	it("starts with the checklist and a paste box, and never echoes the file back", async () => {
		const repositories = await siteWithRule();
		const empty = await page(repositories);
		expect(text(empty)).toContain("Import from Restrict Content Pro");
		expect(text(empty)).toContain("import_upload");
		expect(text(empty)).toContain("disable its webhook endpoint in the Stripe Dashboard");
		expect(text(empty)).toContain("Stripe setup for memberships");

		const previewed = await page(repositories, upload(FIXTURE_TEXT));
		expect(previewed.toast).toMatchObject({ type: "success" });
		expect(text(previewed)).not.toContain("sub_TEST0001");
	});

	it("requires plan mapping and finishes a read-only row review of the native JSON export", async () => {
		const repositories = await siteWithRule();
		const mapped = await page(repositories, upload(FIXTURE_TEXT));
		expect(text(mapped)).toContain("fixed columns");
		expect(text(mapped)).toContain("Nothing has changed yet.");
		expect(text(mapped)).toContain("[restrict] shortcode");
		expect(text(mapped)).toContain("Choose a membership rule");
		expect(stripeMock.retrieve).not.toHaveBeenCalled();

		const { id } = await currentJob(repositories);
		expect((await page(repositories, form("import_start", { batch_id: id, adopt: true }))).toast?.type).toBe("error");
		expect((await page(repositories, form("import_rehearse", { batch_id: id, level_1: "rule-site" }))).toast?.type).toBe("error");
		const { response } = await rehearse(repositories);
		expect(reviewRows(response)).toHaveLength(12);
		expect(text(response)).toContain("The membership had expired.");
		expect(text(response)).toContain("Stripe has no such subscription");
		expect(text(response)).toContain("https://dashboard.stripe.com/acct_SyntheticSource/test/subscriptions/sub_TEST0001");
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([]);
		expect(await repositories.readers.listAll()).toEqual([]);
	});

	it("can review excluded rows before there is a membership rule", async () => {
		const repositories = createTestRepositories();
		const preview = await page(repositories, upload(FIXTURE_TEXT));
		expect(text(preview)).toContain("Create a membership rule first");
		const { response } = await rehearse(repositories, { level_1: "skip", level_2: "skip", level_3: "skip" });
		expect(reviewRows(response)).toHaveLength(12);
		expect((await page(repositories, form("import_start", { batch_id: (await currentJob(repositories)).id, adopt: true }))).toast?.type).toBe("error");
		expect(await repositories.subscriptions.listAll()).toEqual([]);
	});

	it("refuses a bad file with a message that names no member", async () => {
		const repositories = await siteWithRule();
		const file = JSON.parse(FIXTURE_TEXT);
		file.memberships[0].email = ["active.standard@example.com"];
		const refused = await page(repositories, upload(JSON.stringify(file)));
		expect(refused.toast).toMatchObject({ type: "error" });
		expect(refused.toast!.message).toBe(
			"The file is not in the expected shape: memberships[0].email is not valid.",
		);
		expect(await repositories.imports.getJob()).toBeNull();
	});

	it("maps CSV columns, reviews every row, and applies only explicitly approved access", async () => {
		const repositories = await siteWithRule();
		const manual = await grantMembership({
			repositories, email: "manual@example.com", ruleId: siteRule.id, endsOn: "2099-04-01", note: "Existing", now: NOW,
		});
		if (!manual.ok) throw new Error(manual.error);
		const uploaded = await page(repositories, form("import_upload", { ...csvValues, file: csvFile }));
		expect(uploaded.toast?.type).toBe("success");
		expect(text(uploaded)).toContain("Reader, monthly");
		expect(text(uploaded)).toContain('"value":"Subscription"');
		const { response, id } = await rehearse(repositories, { level_1: siteRule.id, level_2: "skip" });
		const rows = reviewRows(response);
		expect(rows).toHaveLength(14);
		expect(rows[0]).toMatchObject({ access: expect.stringContaining("Paid access"), billing: expect.stringContaining("£12.00"), expires: "2099-12-08T23:59:59.000Z" });
		expect(rows[1]).toMatchObject({ access: "Held · Track billing without access · rule-site", expires: "—", exception: expect.stringContaining("No current paid period") });
		expect(rows[2]).toMatchObject({ access: "Complimentary if approved · rule-site", expires: "2099-01-01T23:59:59.999Z" });
		expect(rows[3]).toMatchObject({ expires: "No end date" });
		expect(rows[4]).toMatchObject({ access: "Keep existing access record · rule-site" });
		for (const row of [rows[6], rows[7]]) expect(row).toMatchObject({ exception: expect.stringContaining("Reconcile repeated") });
		expect(rows[8]).toMatchObject({ exception: expect.stringContaining("different currency") });
		expect(rows[9]).toMatchObject({ access: "No new access", subscription: { label: "sub_TEST0001" } });
		expect(rows[10]).toMatchObject({ customer: { label: "cus_TEST0004" } });
		expect(rows[11]).toMatchObject({ exception: expect.stringContaining("Stripe has no such subscription") });
		expect(rows[12]).toMatchObject({ exception: expect.stringContaining("different customer") });
		expect(rows[13]).toMatchObject({ exception: expect.stringContaining("malformed or missing") });
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect(await repositories.entitlements.listAll()).toEqual([manual.record]);

		const invalid = await page(repositories, form("import_start", { batch_id: id, grant_rows: "3, 7" }));
		expect(invalid.toast?.type).toBe("error");
		expect((await page(repositories, form("import_start", { batch_id: id, adopt: true, resolve_adoption_rows: "2", grant_rows: "3, 6, 3" }))).toast?.type).toBe("success");
		expect((await page(repositories, form("import_reverse", { batch_id: id, confirm: true }))).toast?.type).toBe("error");
		expect((await page(repositories, upload(FIXTURE_TEXT, true))).toast?.type).toBe("error");

		const write = vi.spyOn(repositories.imports, "saveChunkIfUnchanged").mockResolvedValueOnce(false);
		await page(repositories, click("import_continue", id), "admin-resuming");
		const key = `import-${id}-3`;
		const approved = await repositories.entitlements.get(key);
		expect(approved).toMatchObject({
			amountUsd: 0, grantedBy: "admin-1", importAppliedBy: "admin-resuming", importBatchId: id,
			paymentRef: `grant:${key}`, expiresAt: "2099-01-01T23:59:59.999Z",
		});
		const wroteStripe = await repositories.subscriptions.listAll();
		expect(wroteStripe).toHaveLength(2);
		expect(wroteStripe.find((sub) => sub.id === "sub_TEST0003")).toMatchObject({
			stripeCustomerId: "cus_TEST0003", priceUsd: 12, currentPeriodEnd: "2099-12-05T23:59:59.000Z",
		});
		expect(wroteStripe.find((sub) => sub.id === "sub_TEST0002")).toMatchObject({
			paidThrough: null, importPaidThrough: null,
		});

		// Retry the first interrupted write, then interrupt the write of the second grant.
		await page(repositories, click("import_continue", id));
		write.mockResolvedValueOnce(false);
		await page(repositories, click("import_continue", id));

		// Change the second grant between its write and a successful chunk save.
		const edited = await grantMembership({
			repositories, email: "edited@example.com", ruleId: siteRule.id, endsOn: "2099-06-01",
			note: "Edited by staff", grantedBy: "admin-2", now: NOW,
		});
		if (!edited.ok) throw new Error(edited.error);
		expect(edited.record).toMatchObject({ updatedAt: NOW.toISOString(), importGrantEdited: true });
		write.mockRestore();
		const finished = await apply(repositories, id);
		expect(finished.toast?.message).toBe("Import finished.");
		expect(await repositories.entitlements.get(key)).toEqual(approved);
		expect(await repositories.entitlements.get(edited.record.id)).toEqual(edited.record);
		expect(await repositories.entitlements.listGrants()).toHaveLength(3);
		expect(text(finished)).toContain("This row was not selected for apply.");
		const tracked = await repositories.entitlements.findByPaymentRef("stripe_sub:sub_TEST0002");
		expect(tracked).toMatchObject({ status: "expired", amountUsd: 0 });

		const unrelated = await grantMembership({
			repositories, email: "unrelated@example.com", ruleId: siteRule.id, endsOn: null, now: NOW,
		});
		if (!unrelated.ok) throw new Error(unrelated.error);
		const deleted = await page(repositories, click("import_delete_data"));
		expect(deleted.toast?.type).toBe("success");
		expect(text(deleted)).not.toContain("@example.com");
		await page(repositories, upload(FIXTURE_TEXT));
		const reversed = await page(repositories, form("import_reverse", { batch_id: id, confirm: true }));
		expect(text(reversed)).toContain("Revoked 1 and preserved 1 edited grants");
		expect(await repositories.entitlements.get(key)).toMatchObject({ status: "revoked", importGrantRevokedBy: "admin-1" });
		expect(await repositories.entitlements.get(manual.record.id)).toEqual(manual.record);
		expect(await repositories.entitlements.get(edited.record.id)).toEqual(edited.record);
		expect(await repositories.entitlements.get(unrelated.record.id)).toEqual(unrelated.record);
		expect(await repositories.subscriptions.listAll()).toEqual(wroteStripe);
		expect(await repositories.entitlements.findByPaymentRef("stripe_sub:sub_TEST0003")).toMatchObject({ status: "active" });
		const again = await page(repositories, form("import_reverse", { batch_id: id, confirm: true }));
		expect(text(again)).toContain("Revoked 0 and preserved 1 edited grants");
	});

	it("rejects ambiguous CSV column mapping before storing rows", async () => {
		const repositories = await siteWithRule();
		const refused = await page(repositories, form("import_upload", { ...csvValues, column_email: "Source", file: csvFile }));
		expect(refused.toast).toMatchObject({ type: "error", message: expect.stringContaining("Sign-in email") });
		expect(await repositories.imports.getJob()).toBeNull();
	});

	it("paginates all row results, including exclusions", async () => {
		const repositories = await siteWithRule();
		const first = csvFile.split("\r\n")[0];
		const file = [first, ...Array.from({ length: 52 }, (_, index) =>
			`row-${index + 1},row-${index + 1}@example.com,Reader,expired,2020-01-01,,,GBP,no`)].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id, response } = await rehearse(repositories);
		expect(reviewRows(response).map((row) => row.row)).toEqual(Array.from({ length: 25 }, (_, index) => index + 1));
		const middle = await page(repositories, click("import_review_page", `${id}:1`));
		expect(reviewRows(middle).map((row) => row.row)).toEqual(Array.from({ length: 25 }, (_, index) => index + 26));
		const end = await page(repositories, click("import_review_page", `${id}:2`));
		expect(reviewRows(end).map((row) => row.row)).toEqual([51, 52]);
	});

	it("holds repeated email and target plan grants across different source IDs and plans", async () => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0],
			'one,repeat@example.com,"Reader, monthly",active,none,,,GBP,no',
			'two,REPEAT@example.com,"Reader, yearly",active,2099-04-01,,,GBP,no',
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id, response } = await rehearse(repositories, { level_1: siteRule.id, level_2: siteRule.id });
		for (const row of reviewRows(response)) expect(row.exception).toContain("Reconcile repeated");
		expect((await page(repositories, form("import_start", { batch_id: id, grant_rows: "1, 2" }))).toast?.type).toBe("error");
		expect(await repositories.entitlements.listAll()).toEqual([]);
	});

	it("preserves Stripe-confirmed prepaid time on a canceled subscription", async () => {
		const repositories = await siteWithRule();
		const read = stripeMock.retrieve.getMockImplementation()!;
		const paidThrough = "2099-01-15T12:00:00.000Z";
		stripeMock.retrieve.mockImplementation(async (input) => {
			const result = await read(input);
			if (input.subscriptionId === "sub_TEST0004") {
				result.subscription = { ...result.subscription, status: "canceled", canceledPayment: { paidThrough, requiresReview: false } };
			}
			return result;
		});
		await page(repositories, upload(FIXTURE_TEXT));
		const { id, response } = await rehearse(repositories);
		expect(reviewRows(response)[3]).toMatchObject({ access: expect.stringContaining("Prepaid access · rule-site"), expires: paidThrough });
		const access = reviewRows(response)[3]!.access as string;
		await page(repositories, form("import_start", { batch_id: id, adopt: true, ...(access.startsWith("Held") ? { resolve_adoption_rows: "4" } : {}) }));
		await apply(repositories, id);
		expect(await repositories.entitlements.findByPaymentRef("stripe_sub:sub_TEST0004")).toMatchObject({ status: "active", expiresAt: paidThrough });
	});

	it("halts when the Stripe account changes and holds rows whose Stripe terms change", async () => {
		const repositories = await siteWithRule();
		await page(repositories, upload(FIXTURE_TEXT));
		const { id } = await rehearse(repositories);
		stripeMock.account.mockResolvedValue({ id: "acct_WrongAccount", mode: "test" });
		expect((await page(repositories, form("import_start", { batch_id: id, adopt: true }))).toast?.type).toBe("error");
		stripeMock.account.mockResolvedValue(account);
		await page(repositories, form("import_start", { batch_id: id, adopt: true }));
		stripeMock.account.mockResolvedValue({ ...account, mode: "live" });
		expect((await page(repositories, click("import_continue", id))).toast?.type).toBe("error");
		expect(await repositories.subscriptions.listAll()).toEqual([]);

		stripeMock.account.mockResolvedValue(account);
		const read = stripeMock.retrieve.getMockImplementation()!;
		stripeMock.retrieve.mockImplementation(async (input) => {
			const result = await read(input);
			if (input.subscriptionId === "sub_TEST0001") result.subscription.unitAmount = 2000;
			return result;
		});
		const finished = await apply(repositories, id);
		expect(text(finished)).toContain("changed after review");
		expect(await repositories.subscriptions.get("sub_TEST0001")).toBeNull();
		await page(repositories, click("import_check"));
		expect(await repositories.subscriptions.get("sub_TEST0001")).toBeNull();
	});

	it("holds same-plan Stripe collisions across chunks and allows one verified subscription", async () => {
		const repositories = await siteWithRule();
		const other = { ...siteRule, id: "rule-other", name: "Video archive" };
		await repositories.rules.create(other);
		const file = [csvFile.split("\r\n")[0],
			"first,dual@example.com,Reader,active,2099-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
			...Array.from({ length: 199 }, (_, i) => `old-${i},old${i}@example.com,Reader,expired,2020-01-01,,,GBP,no`),
			"second,DUAL@example.com,Reader,active,2099-01-01,cus_TEST0003,sub_TEST0003,GBP,yes",
			"different,dual@example.com,Archive,active,2099-01-01,cus_TEST0004,sub_TEST0004,GBP,yes",
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id, response } = await rehearse(repositories, { level_1: siteRule.id, level_2: other.id });
		expect(reviewRows(response)[0]).toMatchObject({ access: "Held · Paid access · rule-site", exception: expect.stringContaining("Several Stripe subscriptions") });
		const end = await page(repositories, click("import_review_page", `${id}:8`));
		expect(reviewRows(end)[0]).toMatchObject({ access: "Held · Paid access · rule-site" });
		expect(reviewRows(end)[1]).toMatchObject({ access: "Paid access · Video archive" });
		expect((await page(repositories, form("import_start", { batch_id: id, adopt: true, resolve_adoption_rows: "1,201" }))).toast?.type).toBe("error");
		await page(repositories, form("import_start", { batch_id: id, adopt: true, resolve_adoption_rows: "201" }));
		await apply(repositories, id);
		expect((await repositories.subscriptions.listAll()).map((row) => row.id).sort()).toEqual(["sub_TEST0003", "sub_TEST0004"]);

		const nextFile = [csvFile.split("\r\n")[0],
			"different-charge,dual@example.com,Reader,active,2099-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
			"comp,dual@example.com,Reader,active,none,,,GBP,no",
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file: nextFile }));
		const next = await rehearse(repositories);
		expect(reviewRows(next.response)[0]).toMatchObject({ access: "No new access", exception: expect.stringContaining("Existing subscription: sub_TEST0003") });
		expect((await page(repositories, form("import_start", { batch_id: next.id, finish_without_access: true }))).toast?.type).toBe("success");
		await apply(repositories, next.id);
		expect(await repositories.entitlements.listGrants()).toEqual([]);
	});

	it("holds later complimentary access for a paid or tracked plan and applies a distinct plan", async () => {
		const repositories = await siteWithRule();
		await repositories.rules.create({ ...siteRule, id: "rule-archive", name: "Archive" });
		const header = csvFile.split("\r\n")[0];
		await page(repositories, form("import_upload", { ...csvValues, file: [header,
			"paid,paid@example.com,Reader,active,2099-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
			"future,future@example.com,Reader,active,,cus_TEST0002,sub_TEST0002,GBP,yes",
		].join("\n") }));
		const first = await rehearse(repositories);
		expect(reviewRows(first.response)[1]!.exception).toContain("Source expiry unknown");
		await page(repositories, form("import_start", { batch_id: first.id, adopt: true, resolve_adoption_rows: "2" }));
		await apply(repositories, first.id);
		await page(repositories, form("import_upload", { ...csvValues, file: [header,
			"comp1,PAID@example.com,Reader,active,none,,,GBP,no",
			"comp2,future@example.com,Reader,active,none,,,GBP,no",
			"archive,paid@example.com,Archive,active,none,,,GBP,no",
		].join("\n") }));
		const next = await rehearse(repositories, { level_1: siteRule.id, level_2: "rule-archive" });
		const rows = reviewRows(next.response);
		expect(rows[0]).toMatchObject({ expires: "2099-12-08T23:59:59.000Z", exception: expect.stringContaining("Existing access covers") });
		expect(rows[1]).toMatchObject({ expires: "—", exception: expect.stringContaining("tracked for future billing") });
		expect(rows[2]).toMatchObject({ access: "Complimentary if approved · Archive" });
		await page(repositories, form("import_start", { batch_id: next.id, grant_rows: "3" }));
		await apply(repositories, next.id);
		expect((await repositories.entitlements.listGrants()).map((grant) => grant.ruleId)).toEqual(["rule-archive"]);
	});

	it("rechecks stale grant approval against a canonical customer linked after review", async () => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0], "comp,member@example.com,Reader,active,none,,,GBP,no"].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id } = await rehearse(repositories);
		await page(repositories, form("import_start", { batch_id: id, grant_rows: "1" }));
		expect(await adoptMembership({ repositories, config, rule: siteRule, now: NOW, membership: {
			id: 77, email: "member@example.com", customerId: "cus_TEST0002", subscriptionId: "sub_TEST0002", expirationDate: null,
		} })).toMatchObject({ kind: "tracked" });
		const subscription = (await repositories.subscriptions.get("sub_TEST0002"))!;
		await repositories.subscriptions.upsert({ ...subscription, email: null });
		const finished = await apply(repositories, id);
		expect(reviewRows(finished)[0]).toMatchObject({ exception: expect.stringContaining("tracked for future billing") });
		expect(await repositories.entitlements.listGrants()).toEqual([]);
	});

	it("holds an active Stripe entitlement when its same-scope plan cannot be established", async () => {
		const repositories = await siteWithRule();
		await repositories.readers.recordIdentity({ email: "member@example.com", stripeCustomerId: "cus_STRAY", now: NOW });
		await repositories.entitlements.create({
			source: "stripe", paymentRef: "stripe_sub:sub_STRAY", amountUsd: 15, subjectType: "user",
			subjectId: "stripe:cus_STRAY", status: "active", accessType: "subscription", contentId: "*",
			ruleScopeType: siteRule.scopeType, ruleScopeKey: siteRule.scopeKey, createdAt: NOW.toISOString(), expiresAt: "2099-01-01T00:00:00.000Z",
		});
		const file = [csvFile.split("\r\n")[0], "comp,member@example.com,Reader,active,none,,,GBP,no"].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id, response } = await rehearse(repositories);
		expect(reviewRows(response)[0]).toMatchObject({ exception: expect.stringContaining("existing customer, entitlement and plan") });
		expect((await page(repositories, form("import_start", { batch_id: id, grant_rows: "1" }))).toast?.type).toBe("error");
	});

	it("holds a longer RCP expiry, lets the operator exclude another adoption, and retries an account lookup outage", async () => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0],
			"gap,gap@example.com,Reader,active,2100-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
			"selected,yes@example.com,Reader,active,2099-01-01,cus_TEST0003,sub_TEST0003,GBP,yes",
			"excluded,no@example.com,Reader,active,2099-01-01,cus_TEST0004,sub_TEST0004,GBP,yes",
			"lifetime,forever@example.com,Reader,active,none,cus_TEST0002,sub_TEST0002,GBP,yes",
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id } = await currentJob(repositories);
		stripeMock.account.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }));
		const failed = await page(repositories, form("import_rehearse", { batch_id: id, level_1: siteRule.id }));
		expect(failed.toast?.message).toContain("temporarily unavailable");
		expect((await currentJob(repositories)).mapping).toBeNull();
		const { response } = await rehearse(repositories);
		expect(reviewRows(response)[0]).toMatchObject({ access: "Held · Paid access · rule-site", expires: "2099-12-08T23:59:59.000Z",
			exception: expect.stringContaining("Source expiry: 2100-01-01T23:59:59.999Z") });
		expect(reviewRows(response)[0]!.exception).toContain("Verified Stripe period ends at 2099-12-05T23:59:59.000Z");
		expect(reviewRows(response)[3]).toMatchObject({ access: "Held · Track billing without access · rule-site",
			exception: expect.stringContaining("Source expiry: no end date") });
		await page(repositories, form("import_start", { batch_id: id, adopt: true, exclude_adoption_rows: "3" }));
		await apply(repositories, id);
		expect((await repositories.subscriptions.listAll()).map((row) => row.id)).toEqual(["sub_TEST0003"]);
	});

	it("requires billing evidence for CSV comps and reports an unknown reversal batch", async () => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0], "comp,unknown@example.com,Reader,active,none,,,GBP,no"].join("\n");
		const uploadResponse = await page(repositories, form("import_upload", { ...csvValues, column_autoRenew: "", file }));
		expect(text(uploadResponse)).toContain("Billing is unknown");
		const { response } = await rehearse(repositories);
		expect(reviewRows(response)[0]).toMatchObject({ access: "No new access", exception: expect.stringContaining("Check whether this membership renews") });
		const reversed = await page(repositories, form("import_reverse", { batch_id: "00000000000000000000000001", confirm: true }));
		expect(reversed.toast?.message).toContain("No attributable complimentary grants");
		expect(text(reversed)).not.toContain("Reversal complete");
	});

	it.each([
		{ source: "2099-12-05", paid: "2099-12-05T23:59:59.000Z", grace: 0, held: false },
		{ source: "2099-12-05", paid: "2099-12-05T10:00:00.000Z", grace: 3, held: false },
		{ source: "2099-12-05", paid: "2099-12-05T10:00:00.000Z", grace: 0, held: true },
		{ source: "2099-12-08T10:00:01Z", paid: "2099-12-05T10:00:00.000Z", grace: 3, held: true },
	])("compares RCP $source to the proposed access from $paid with $grace grace days", async ({ source, paid, grace, held }) => {
		const repositories = await siteWithRule();
		const runtimeConfig = { ...config, subscriptionGraceDays: grace };
		const fetchSubscription = stripeMock.retrieve.getMockImplementation()!;
		stripeMock.retrieve.mockImplementation(async (input) => {
			const result = await fetchSubscription(input);
			result.subscription.currentPeriodEnd = paid;
			return result;
		});
		const file = [csvFile.split("\r\n")[0], `row,member@example.com,Reader,active,${source},cus_TEST0001,sub_TEST0001,GBP,yes`].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }), "admin-1", runtimeConfig);
		const { id, response } = await rehearse(repositories, { level_1: siteRule.id }, runtimeConfig);
		const [row] = reviewRows(response);
		expect(String(row!.access).startsWith("Held")).toBe(held);
		expect(row!.exception).toContain(`Verified Stripe period ends at ${paid}`);
		const approval = await page(repositories, form("import_start", { batch_id: id, adopt: true }), "admin-1", runtimeConfig);
		expect(approval.toast?.type).toBe(held ? "error" : "success");
	});

	describe("a Stripe cancellation in an RCP rehearsal", () => {
		const paid = "2099-12-05T10:00:00.000Z";
		const early = "2099-12-05T08:00:00.000Z";
		const withGrace = "2099-12-08T10:00:00.000Z";
		const later = "2100-01-01T00:00:00.000Z";
		const duringGrace = "2099-12-06T10:00:00.000Z";

		it.each([
			{ status: "active", atPeriodEnd: true, cancelAt: null, source: "2099-12-05", expires: paid, held: true },
			{ status: "active", atPeriodEnd: true, cancelAt: null, source: paid, expires: paid, held: false },
			{ status: "trialing", atPeriodEnd: true, cancelAt: null, source: "2099-12-05T10:00:01Z", expires: paid, held: true },
			{ status: "active", atPeriodEnd: false, cancelAt: early, source: "2099-12-05T08:00:01Z", expires: early, held: true },
			{ status: "active", atPeriodEnd: false, cancelAt: early, source: early, expires: early, held: false },
			{ status: "active", atPeriodEnd: false, cancelAt: later, source: "2099-12-06", expires: withGrace, held: false },
			{ status: "trialing", atPeriodEnd: false, cancelAt: later, source: withGrace, expires: withGrace, held: false },
			{ status: "active", atPeriodEnd: false, cancelAt: duringGrace, source: duringGrace, expires: duringGrace, held: false },
			{ status: "active", atPeriodEnd: false, cancelAt: duringGrace, source: "2099-12-06T10:00:01Z", expires: duringGrace, held: true },
			{ status: "active", atPeriodEnd: true, cancelAt: later, source: "2099-12-05", expires: paid, held: true },
			{ status: "canceled", atPeriodEnd: false, cancelAt: early, source: paid, expires: paid, held: false },
		] as const)("reviews $status with cancelAt=$cancelAt, period-end=$atPeriodEnd and source=$source", async (row) => {
			const repositories = await siteWithRule();
			stripeTerms({ currentPeriodEnd: paid, status: row.status, cancelAtPeriodEnd: row.atPeriodEnd, cancelAt: row.cancelAt,
				...(row.status === "canceled" ? { canceledPayment: { paidThrough: paid, requiresReview: false } } : {}) });
			const file = [csvFile.split("\r\n")[0], `one,reader@example.com,Reader,active,${row.source},cus_TEST0001,sub_TEST0001,GBP,no`].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id, response } = await rehearse(repositories);
			const [proposal] = reviewRows(response);
			expect(proposal!.expires).toBe(row.expires);
			expect(String(proposal!.access).startsWith("Held")).toBe(row.held);
			expect(proposal!.exception).toContain(`Verified Stripe period ends at ${paid}`);
			expect(String(proposal!.exception).includes("additional time")).toBe(row.expires > paid);
			const approved = await page(repositories, form("import_start", { batch_id: id, adopt: true }));
			expect(approved.toast?.type).toBe(row.held ? "error" : "success");
			if (!row.held) {
				await apply(repositories, id);
				expect(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"))).toMatchObject({ expiresAt: row.expires });
			}
		});

		it("reviews a verified period that ended during the current renewal grace", async () => {
			const repositories = await siteWithRule();
			const periodEnd = "2026-11-10T11:30:00.000Z"; // Thirty minutes before the review.
			stripeTerms({ currentPeriodEnd: periodEnd, cancelAt: later });
			const file = [csvFile.split("\r\n")[0], "grace,member@example.com,Reader,active,2026-11-11,cus_TEST0001,sub_TEST0001,GBP,yes"].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id, response } = await rehearse(repositories);
			expect(reviewRows(response)[0]).toMatchObject({ access: "Paid access · rule-site", expires: "2026-11-13T11:30:00.000Z",
				exception: expect.stringContaining(periodEnd) });
			await page(repositories, form("import_start", { batch_id: id, adopt: true }));
			await apply(repositories, id);
			const entitlement = await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"));
			expect(isActiveEntitlement(entitlement!, NOW.toISOString())).toBe(true);
		});

		it.each(["active", "past_due"] as const)("keeps an intervening unpaid %s renewal readable until grace or the stop", async (status) => {
			const repositories = await siteWithRule();
			const terms: Partial<StripeSubscriptionSnapshot> = { currentPeriodEnd: paid, cancelAt: later,
				status: status === "active" ? "trialing" : "active" };
			stripeTerms(terms);
			const file = [csvFile.split("\r\n")[0], `ok,member@example.com,Reader,active,${paid},cus_TEST0001,sub_TEST0001,GBP,yes`].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id } = await rehearse(repositories);
			await page(repositories, form("import_start", { batch_id: id, adopt: true }));
			await apply(repositories, id);
			const afterRenewal = new Date(Date.parse(paid) + 30 * 60000);
			Object.assign(terms, { status, latestInvoicePaid: false, currentPeriodEnd: later, cancelAtPeriodEnd: true });
			const sync = () => syncSubscription({ repositories, config, subscriptionId: "sub_TEST0001", source: "webhook", now: afterRenewal });
			const entitlement = () => repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"));
			await sync();
			const renewing = (await entitlement())!;
			expect(renewing.expiresAt).toBe(withGrace);
			expect(isActiveEntitlement(renewing, afterRenewal.toISOString())).toBe(true);
			expect(isActiveEntitlement(renewing, withGrace)).toBe(false);
			// An earlier candidate may already have written this member's shorter expiry.
			await repositories.entitlements.put({ ...renewing, expiresAt: paid });
			await page(repositories, click("import_check"), "admin-1", config, afterRenewal);
			expect((await entitlement())!.expiresAt).toBe(withGrace);
			Object.assign(terms, { cancelAtPeriodEnd: false, cancelAt: duringGrace });
			await sync();
			const shortened = (await entitlement())!;
			expect(shortened.expiresAt).toBe(duringGrace);
			expect(isActiveEntitlement(shortened, afterRenewal.toISOString())).toBe(true);
			expect(isActiveEntitlement(shortened, duringGrace)).toBe(false);
		});

		it.each([false, true])("handles a saved review that cut off an intervening renewal (previously approved=%s)", async (approved) => {
			const repositories = await siteWithRule();
			stripeTerms({ currentPeriodEnd: paid, cancelAt: later });
			const file = [csvFile.split("\r\n")[0], "old,member@example.com,Reader,active,2099-12-06,cus_TEST0001,sub_TEST0001,GBP,yes"].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id, response } = await rehearse(repositories);
			const submit = form("import_start", { batch_id: id, adopt: true });
			if (approved) await page(repositories, submit);
			const stored = (await repositories.imports.getChunk(id, 0))!;
			const review = stored.chunk.items[0]!.row!.review!;
			delete review.renewalGraceDays;
			review.expiresAt = paid;
			review.reasons = ["source_access_gap"];
			await repositories.imports.saveChunkIfUnchanged({ ...stored.chunk, version: stored.chunk.version + 1 }, stored.revision);
			if (approved) {
				await apply(repositories, id);
				expect((await repositories.imports.getChunk(id, 0))!.chunk.items[0]).toMatchObject({ state: "skipped", reason: "stripe_changed" });
				expect(await repositories.subscriptions.listAll()).toHaveLength(0);
				return;
			}
			const stale = { ...submit, block_id: approvalFormId(response) };
			const blocked = await page(repositories, stale);
			expect(blocked.toast?.message).toContain("Recheck the saved renewal dates for row 1");
			expect(reviewRows(blocked)[0]!.expires).toBe("Awaiting recheck");
			const retry = actionButton(blocked, "import_retry_saved_read");
			const fresh = await page(repositories, click(retry.action_id, retry.value));
			expect(reviewRows(fresh)[0]).toMatchObject({ access: "Paid access · rule-site", expires: withGrace });
			expect((await page(repositories, stale)).toast?.message).toContain("current approval form");
			expect((await page(repositories, { ...submit, block_id: approvalFormId(fresh) })).toast?.type).toBe("success");
			await apply(repositories, id);
			expect(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0001"))).toMatchObject({ expiresAt: withGrace });
		});

		it.each([
			{ legacy: false, resolve: false, adopted: 1 },
			{ legacy: false, resolve: true, adopted: 2 },
			{ legacy: true, resolve: false, adopted: 1 },
			{ legacy: true, resolve: true, adopted: 1 },
		])("rechecks a saved expiry on approval and apply (legacy=$legacy, resolved=$resolve)", async ({ legacy, resolve, adopted }) => {
			const repositories = await siteWithRule();
			stripeTerms({ currentPeriodEnd: paid, cancelAtPeriodEnd: true });
			const file = [csvFile.split("\r\n")[0],
				"gap,gap@example.com,Reader,active,2099-12-05,cus_TEST0001,sub_TEST0001,GBP,no",
				`covered,covered@example.com,Reader,active,${early},cus_TEST0003,sub_TEST0003,GBP,no`,
			].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id } = await rehearse(repositories);
			const stored = (await repositories.imports.getChunk(id, 0))!;
			for (const item of stored.chunk.items) {
				item.row!.review!.expiresAt = withGrace;
				item.row!.review!.reasons = [];
			}
			await repositories.imports.saveChunkIfUnchanged({ ...stored.chunk, version: stored.chunk.version + 1 }, stored.revision);
			const updated = await page(repositories);
			const [gap, covered] = reviewRows(updated);
			expect(gap).toMatchObject({ expires: paid, access: "Held · Paid access · rule-site" });
			expect(covered).toMatchObject({ expires: paid, access: "Paid access · rule-site" });
			const submit = form("import_start", { batch_id: id, adopt: true, resolve_adoption_rows: resolve ? "1" : "" });
			if (resolve) {
				const stale = await page(repositories, { ...submit, block_id: "import-approval" });
				expect(stale.toast?.message).toContain("Review the corrected dates");
				expect((await currentJob(repositories)).state).toBe("uploaded");
			}
			await page(repositories, { ...submit, block_id: approvalFormId(updated) });
			expect((await currentJob(repositories)).rehearsal!.approval!.adoptRows).toEqual(resolve ? [1, 2] : [2]);
			if (legacy) {
				// Older approvals could include this row in bulk, or resolve a different exception against the longer expiry.
				await repositories.imports.updateJob((job) => ({ ...job, rehearsal: { ...job.rehearsal!,
					approval: { ...job.rehearsal!.approval!, checkedCancellationExpiry: undefined, adoptRows: [1, 2] } } }));
			}
			await apply(repositories, id);
			expect(await repositories.subscriptions.listAll()).toHaveLength(adopted);
			expect(await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_TEST0003"))).toMatchObject({ expiresAt: paid });
			const outcome = (await repositories.imports.getChunk(id, 0))!.chunk.items[0]!;
			if (legacy) expect(outcome).toMatchObject({ state: "skipped", reason: "source_access_gap" });
		});

		it("holds an adoption if Stripe schedules a cancellation after approval", async () => {
			const repositories = await siteWithRule();
			const terms: Partial<StripeSubscriptionSnapshot> = { currentPeriodEnd: paid };
			stripeTerms(terms);
			const file = [csvFile.split("\r\n")[0], "ok,member@example.com,Reader,active,2099-12-05,cus_TEST0001,sub_TEST0001,GBP,yes"].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id } = await rehearse(repositories);
			await page(repositories, form("import_start", { batch_id: id, adopt: true }));
			terms.cancelAtPeriodEnd = true;
			await apply(repositories, id);
			expect((await repositories.imports.getChunk(id, 0))!.chunk.items[0]).toMatchObject({ state: "skipped", reason: "stripe_changed" });
			expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		});

		it("updates the import entitlement when Stripe changes, withdraws and completes a scheduled cancellation", async () => {
			const repositories = await siteWithRule();
			const terms: Partial<StripeSubscriptionSnapshot> = { currentPeriodEnd: paid, cancelAt: early, cancelAtPeriodEnd: true };
			stripeTerms(terms);
			const file = [csvFile.split("\r\n")[0], `ok,member@example.com,Reader,active,${early},cus_TEST0001,sub_TEST0001,GBP,no`].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, file }));
			const { id } = await rehearse(repositories);
			await page(repositories, form("import_start", { batch_id: id, adopt: true }));
			await apply(repositories, id);
			const subscriptionId = "sub_TEST0001";
			const entitlement = () => repositories.entitlements.findByPaymentRef(subscriptionPaymentRef(subscriptionId));
			const sync = (now: Date) => syncSubscription({ repositories, config, subscriptionId, source: "webhook", now });
			expect(await entitlement()).toMatchObject({ expiresAt: early });
			terms.cancelAt = paid;
			await sync(NOW);
			expect(await repositories.subscriptions.get(subscriptionId)).toMatchObject({ cancelAt: paid, paidThrough: paid });
			expect(await entitlement()).toMatchObject({ expiresAt: paid });
			Object.assign(terms, { cancelAt: null, cancelAtPeriodEnd: false });
			await sync(NOW);
			expect(await entitlement()).toMatchObject({ expiresAt: withGrace });
			terms.cancelAtPeriodEnd = true;
			await sync(NOW);
			expect(await entitlement()).toMatchObject({ expiresAt: paid });
			Object.assign(terms, { status: "canceled", endedAt: paid });
			await sync(new Date(Date.parse(paid) + 1000));
			expect(await entitlement()).toMatchObject({ status: "expired", expiresAt: paid });
		});
	});

	it.each([{ cell: "", mapped: true }, { cell: "2099-12-05", mapped: false }])(
		"holds an unknown expiry, including on stored reviews (expiry column mapped: $mapped)", async ({ cell, mapped }) => {
			const repositories = await siteWithRule();
			const file = [csvFile.split("\r\n")[0], `row,member@example.com,Reader,active,${cell},cus_TEST0001,sub_TEST0001,GBP,yes`].join("\n");
			await page(repositories, form("import_upload", { ...csvValues, column_expirationDate: mapped ? "End" : "", file }));
			const { id } = await rehearse(repositories);
			const stored = (await repositories.imports.getChunk(id, 0))!;
			const item = stored.chunk.items[0]!;
			// Earlier rehearsals did not write the unknown-expiry exception.
			item.row!.review!.reasons = [];
			await repositories.imports.saveChunkIfUnchanged({ ...stored.chunk, version: stored.chunk.version + 1 }, stored.revision);
			expect(reviewRows(await page(repositories))[0]).toMatchObject({
				access: "Held · Paid access · rule-site", exception: expect.stringContaining("Source expiry unknown"),
			});
			expect((await page(repositories, form("import_start", { batch_id: id, adopt: true }))).toast?.type).toBe("error");
			expect((await page(repositories, form("import_start", { batch_id: id, resolve_adoption_rows: "1" }))).toast?.type).toBe("success");
			if (!mapped) {
				// A bulk approval saved by the earlier build has no record of an operator resolving the missing expiry.
				await repositories.imports.updateJob((job) => ({
					...job, rehearsal: { ...job.rehearsal!, approval: { ...job.rehearsal!.approval!, resolvedAdoptionRows: undefined } },
				}));
			}
			await apply(repositories, id);
			expect(await repositories.subscriptions.listAll()).toHaveLength(mapped ? 1 : 0);
		},
	);

	it.each(["retry", "hold"])("can %s a temporary Stripe read without re-uploading or rechecking successful rows", async (action) => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0],
			"one,one@example.com,Reader,active,2099-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
			"two,two@example.com,Reader,active,2099-01-01,cus_TEST0003,sub_TEST0003,GBP,yes",
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id } = await currentJob(repositories);
		await page(repositories, form("import_rehearse", { batch_id: id, level_1: siteRule.id }));
		stripeMock.retrieve.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }));
		const pending = await page(repositories, click("import_rehearse_continue", id));
		expect(text(pending)).toContain("Stripe could not read row 1.");
		expect((await currentJob(repositories)).rehearsal?.completedAt).toBeNull();
		expect((await page(repositories, form("import_start", { batch_id: id, adopt: true }))).toast?.type).toBe("error");
		const chunk = (await repositories.imports.getChunk(id, 0))!.chunk;
		const button = actionButton(pending, "import_hold_unreadable");
		expect(button.value).toEqual({ batchId: id, chunk: 0, version: chunk.version });
		const stale = click(button.action_id, { batchId: id, chunk: 0, version: chunk.version - 1 });
		expect((await page(repositories, stale)).toast?.type).toBe("error");
		const hold = JSON.parse(JSON.stringify(click(button.action_id, button.value)));
		const reviewed = await page(repositories, action === "hold" ? hold : click("import_rehearse_continue", id));
		expect(reviewRows(reviewed)[0]!.access).toBe(action === "hold" ? "No new access" : "Paid access · rule-site");
		expect(reviewRows(reviewed)[1]!.access).toBe("Paid access · rule-site");
		expect(stripeMock.retrieve).toHaveBeenCalledTimes(action === "hold" ? 2 : 3);
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
	});

	it("reopens an unreadable row from an older completed dry run on the saved mapping", async () => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0],
			"one,one@example.com,Reader,active,2099-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
			"two,two@example.com,Reader,active,2099-01-01,cus_TEST0003,sub_TEST0003,GBP,yes",
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id } = await currentJob(repositories);
		await page(repositories, form("import_rehearse", { batch_id: id, level_1: siteRule.id }));
		stripeMock.retrieve.mockRejectedValueOnce(Object.assign(new Error("timeout"), { type: "StripeConnectionError" }));
		const pending = await page(repositories, click("import_rehearse_continue", id));
		const hold = actionButton(pending, "import_hold_unreadable");
		const held = await page(repositories, click(hold.action_id, hold.value));
		expect(text(held)).not.toContain("import_retry_saved_read");
		const stored = (await repositories.imports.getChunk(id, 0))!;
		// Before row-level retries were introduced, the row stored only the failure reason.
		delete stored.chunk.items[0]!.row!.retryStripeRead;
		await repositories.imports.saveChunkIfUnchanged({ ...stored.chunk, version: stored.chunk.version + 1 }, stored.revision);
		const retry = actionButton(await page(repositories), "import_retry_saved_read");
		const retried = await page(repositories, click(retry.action_id, retry.value));
		expect(reviewRows(retried)[0]!.access).toBe("Paid access · rule-site");
		expect(stripeMock.retrieve).toHaveBeenCalledTimes(3);
		expect(await repositories.subscriptions.listAll()).toHaveLength(0);
		expect((await page(repositories, click(retry.action_id, retry.value))).toast?.type).toBe("error");
		expect((await page(repositories, form("import_start", { batch_id: id, adopt: true }))).toast?.type).toBe("success");
		expect((await page(repositories, click(retry.action_id, retry.value))).toast?.type).toBe("error");
	});

	it.each([
		{ agent: "Node.js", size: 8, checked: 5, applied: 3 },
		{ agent: "Cloudflare-Workers", size: 8, checked: 2, applied: 2 },
		{ agent: "Cloudflare-Workers", size: 1, checked: 1, applied: 1 },
	])("bounds review and apply on $agent with configured size $size", async ({ agent, size, checked, applied }) => {
		vi.stubGlobal("navigator", { userAgent: agent });
		try {
			const repositories = await siteWithRule();
			const runtimeConfig = { ...config, importBatchSize: size };
			const interact = (interaction: Interaction) => page(repositories, interaction, "admin-1", runtimeConfig);
			const file = [csvFile.split("\r\n")[0], ...Array.from({ length: 6 }, (_, i) =>
				`row-${i},batch-${i}@example.com,Reader,active,2099-01-01,,,GBP,no`)].join("\n");
			await interact(form("import_upload", { ...csvValues, file }));
			const { id } = await currentJob(repositories);
			await interact(form("import_rehearse", { batch_id: id, level_1: siteRule.id }));
			await interact(click("import_rehearse_continue", id));
			const stored = (await repositories.imports.getChunk(id, 0))!;
			expect(stored.chunk.items.filter((item) => item.row?.review)).toHaveLength(checked);
			for (let reviewed = checked; reviewed < 6; reviewed += checked) {
				await interact(click("import_rehearse_continue", id));
			}
			const approved = await interact(form("import_start", { batch_id: id, grant_rows: "1,2,3,4,5,6" }));
			expect(approved.toast?.type).toBe("success");
			await interact(click("import_continue", id));
			expect(await repositories.entitlements.listGrants()).toHaveLength(applied);
		} finally {
			vi.unstubAllGlobals();
		}
	});

	it.each(["unknown", "cancellation"])("recovers an interrupted adoption from an older %s expiry review", async (kind) => {
		const repositories = await siteWithRule();
		const scheduled = kind === "cancellation";
		if (scheduled) stripeTerms({ cancelAtPeriodEnd: true });
		const expiry = scheduled ? "2099-12-06" : "";
		const file = [csvFile.split("\r\n")[0], `old,member@example.com,Reader,active,${expiry},cus_TEST0001,sub_TEST0001,GBP,yes`].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id } = await rehearse(repositories);
		await page(repositories, form("import_start", { batch_id: id, resolve_adoption_rows: "1" }));
		const write = vi.spyOn(repositories.imports, "saveChunkIfUnchanged").mockResolvedValueOnce(false);
		await page(repositories, click("import_continue", id), "applying-admin");
		write.mockRestore();
		expect(await repositories.subscriptions.listAll()).toHaveLength(1);
		if (scheduled) {
			const stored = (await repositories.imports.getChunk(id, 0))!;
			stored.chunk.items[0]!.row!.review!.expiresAt = "2099-12-08T23:59:59.000Z";
			await repositories.imports.saveChunkIfUnchanged({ ...stored.chunk, version: stored.chunk.version + 1 }, stored.revision);
		}
		await repositories.imports.updateJob((job) => ({
			...job, rehearsal: { ...job.rehearsal!, approval: { ...job.rehearsal!.approval!, resolvedAdoptionRows: undefined, checkedCancellationExpiry: undefined } },
		}));
		const stopped = await page(repositories, click("import_continue", id));
		expect(stopped.toast?.message).toContain("Abandon remaining rows to reconcile completed work");
		const abandoned = await page(repositories, click("import_abandon", id));
		expect((await currentJob(repositories)).totals.adopted).toBe(1);
		expect(reviewRows(abandoned)[0]!.exception).toContain("Applied by applying-admin");
		expect(await repositories.subscriptions.listAll()).toHaveLength(1);
	});

	it("abandons a stopped request without Stripe and recovers an interrupted local grant", async () => {
		const repositories = await siteWithRule();
		const file = [csvFile.split("\r\n")[0],
			"one,done@example.com,Reader,active,none,,,GBP,no",
			"two,pending@example.com,Reader,active,2099-01-01,cus_TEST0001,sub_TEST0001,GBP,yes",
		].join("\n");
		await page(repositories, form("import_upload", { ...csvValues, file }));
		const { id } = await rehearse(repositories);
		await page(repositories, form("import_start", { batch_id: id, adopt: true, grant_rows: "1" }));
		const original = stripeMock.retrieve.getMockImplementation()!;
		let signal: () => void;
		const reading = new Promise<void>((resolve) => { signal = resolve; });
		let unblock: () => void;
		const wait = new Promise<void>((resolve) => { unblock = resolve; });
		stripeMock.retrieve.mockImplementation(async (input) => { signal(); await wait; return original(input); });
		const chunkWrite = vi.spyOn(repositories.imports, "saveChunkIfUnchanged").mockResolvedValueOnce(false);
		const inFlight = page(repositories, click("import_continue", id), "admin-applied");
		await reading;
		const stale = { ...config, currency: "usd" };
		const waiting = await page(repositories, click("import_abandon", id), "admin-stopped", stale);
		expect(waiting.toast?.message).toContain("in-flight");
		unblock!();
		await inFlight;
		chunkWrite.mockRestore();
		stripeMock.account.mockRejectedValue(new Error("offline"));
		const count = stripeMock.account.mock.calls.length;
		const abandoned = await page(repositories, click("import_abandon", id), "admin-continuing-stop", stale);
		expect(stripeMock.account.mock.calls).toHaveLength(count);
		expect(reviewRows(abandoned)[0]).toMatchObject({ exception: expect.stringContaining("Applied by admin-applied") });
		expect(reviewRows(abandoned)[1]).toMatchObject({ exception: expect.stringContaining("administrator abandoned") });
		expect(text(abandoned)).toContain("Abandoned by admin-stopped");
		expect(await repositories.subscriptions.listAll()).toEqual([]);
		expect((await page(repositories, upload(FIXTURE_TEXT))).toast?.type).toBe("success");
		const reversed = await page(repositories, form("import_reverse", { batch_id: id, confirm: true }));
		expect(text(reversed)).toContain("Revoked 1");
	});

	it("offers only Discard for an upload that was not stored completely", async () => {
		const repositories = await siteWithRule();
		vi.spyOn(repositories.imports, "createChunk").mockRejectedValueOnce(new Error("D1 is busy"));
		vi.spyOn(repositories.imports, "deleteChunks").mockRejectedValueOnce(new Error("still busy"));
		const failed = await page(repositories, upload(FIXTURE_TEXT));
		expect(failed.toast).toEqual({ type: "error", message: IMPORT_STORE_FAILED });
		expect(text(failed)).toContain("This upload is incomplete");
		expect(text(failed)).toContain("import_discard");
		expect(text(failed)).not.toContain("import_start");

		const discarded = await page(repositories, { type: "block_action", action_id: "import_discard" });
		expect(discarded.toast).toMatchObject({ type: "success" });
		expect(await repositories.imports.getJob()).toBeNull();
	});

	it("replaces an unfinished import only after the owner confirms", async () => {
		const repositories = await siteWithRule();
		await page(repositories, upload(FIXTURE_TEXT));
		const firstJob = (await repositories.imports.getJob())!;

		const refused = await page(repositories, upload(FIXTURE_TEXT));
		expect(refused.toast).toEqual({ type: "error", message: IMPORT_REPLACE_NEEDS_CONFIRM });
		expect((await repositories.imports.getJob())!.id).toBe(firstJob.id);
		expect(text(refused)).toContain("Replace the unfinished import");

		const replaced = await page(repositories, upload(FIXTURE_TEXT, true));
		expect(replaced.toast).toMatchObject({ type: "success" });
		const secondJob = (await repositories.imports.getJob())!;
		expect(secondJob.id).not.toBe(firstJob.id);
		// The first job's chunks, which hold emails, are gone.
		expect(await repositories.imports.getChunk(firstJob.id, 0)).toBeNull();
		expect((await repositories.imports.getChunk(secondJob.id, 0))!.chunk.items).toHaveLength(12);
	});

	it("discards an upload that was never started", async () => {
		const repositories = await siteWithRule();
		await page(repositories, upload(FIXTURE_TEXT));
		const discarded = await page(repositories, { type: "block_action", action_id: "import_discard" });
		expect(discarded.toast).toMatchObject({ type: "success" });
		expect(await repositories.imports.getJob()).toBeNull();
	});
});

describe("the importer's place in the plugin", () => {
	it("is reached only through the admin route, which is never public", () => {
		const plugin = createEmCashNativePlugin();
		const routes = plugin.routes ?? {};
		expect(routes.admin).not.toHaveProperty("public", true);
		const publicRoutes = Object.entries(routes)
			.filter(([, route]) => (route as { public?: boolean }).public === true)
			.map(([name]) => name)
			.sort();
		// The public routes are the reader-facing ones; none of them is the admin route
		// or takes an admin interaction.
		expect(publicRoutes).toEqual([
			"access",
			"billing-changes",
			"capabilities",
			"checkout",
			"free-plan",
			"gifts",
			"mailing-preference",
			"member-event-feed",
			"member-profile",
			"membership",
			"membership-offers-preference",
			"membership-request",
			"plans",
			"portal",
			"signin",
			"stripe-webhook",
			"teams",
		]);
		expect(emCashAdminPages.map((adminPage) => adminPage.path)).toContain("/import");
	});

	it("declares its chunk collection, and the index the Stripe check pages by", () => {
		expect(emCashStorage).not.toHaveProperty("import_items");
		expect(emCashStorage.import_chunks.indexes).toEqual(["jobId"]);
		expect(emCashStorage.subscriptions.indexes).toContain("importSource");
	});
});
