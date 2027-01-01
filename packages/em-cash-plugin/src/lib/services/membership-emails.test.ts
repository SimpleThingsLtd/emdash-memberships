import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";

const stripeSubscriptionsMock = vi.hoisted(() => ({
	retrieveStripeSubscription: vi.fn(),
	inspectStripeSubscriptionCheckout: vi.fn(),
}));

vi.mock("../payments/stripe-subscriptions.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../payments/stripe-subscriptions.js")>()),
	retrieveStripeSubscription: stripeSubscriptionsMock.retrieveStripeSubscription,
	inspectStripeSubscriptionCheckout: stripeSubscriptionsMock.inspectStripeSubscriptionCheckout,
}));

import { parseMembershipEmailSettings } from "../membership-email-config.js";
import { createTestConfig, createTestRepositories } from "../test-utils.js";
import type { EmCashConfig, RuleRecord, SubscriptionRecord } from "../types.js";
import { handleStripeWebhookEvent } from "./checkout.js";
import { runLifecycleDeliveries } from "./lifecycle-delivery.js";
import {
	JOIN_EMAIL_WINDOW_MS,
	membershipEmailOccurrences,
	sendMembershipEmails,
	type MembershipEmailOccurrence,
	type MembershipEmailRuntime,
} from "./membership-emails.js";
import { createImportedEntitlement, subscriptionPaymentRef, syncSubscription } from "./subscriptions.js";
import * as checkoutProof from "./verified-checkout-purchase.js";

const DAY_IN_MS = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-11-10T12:00:00.000Z");
const PERIOD_ONE_END = "2026-12-10T12:00:00.000Z";
const PERIOD_TWO_END = "2027-01-10T12:00:00.000Z";
const MEMBER = "ada@example.com";
const OWNERS = ["owner-one@example.com", "owner-two@example.com"];

const later = (days: number) => new Date(NOW.getTime() + days * DAY_IN_MS);

const bronze: RuleRecord = {
	id: "test-bronze",
	name: "Bronze",
	scopeType: "collection",
	scopeKey: "videos",
	model: "subscription",
	priceUsd: 0.3,
	interval: "month",
	yearlyPriceUsd: null,
	trialDays: null,
	previewMode: "truncate",
	previewWords: 150,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
};

function snapshot(overrides: Partial<StripeSubscriptionSnapshot> = {}): StripeSubscriptionSnapshot {
	return {
		id: "sub_123",
		status: "active",
		customerId: "cus_123",
		email: MEMBER,
		customerName: "Ada Reader",
		createdAt: new Date(NOW.getTime() - 60_000).toISOString(),
		currentPeriodEnd: PERIOD_ONE_END,
		cancelAtPeriodEnd: false,
		cancelAt: null,
		cancellationReason: null,
		endedAt: null,
		interval: "month",
		intervalCount: 1,
		unitAmount: 30,
		currency: "gbp",
		livemode: false,
		latestInvoicePaid: true,
		latestInvoiceId: "in_first",
		metadata: {
			ruleId: bronze.id,
			ruleModel: "subscription",
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
		},
		...overrides,
	};
}

function stripeReturns(value: StripeSubscriptionSnapshot | null) {
	stripeSubscriptionsMock.retrieveStripeSubscription.mockResolvedValue({
		enabled: true,
		subscription: value,
	});
}

function configWith(env: Record<string, string> = {}): EmCashConfig {
	return createTestConfig({
		stripeSecretKey: "sk_test_123",
		stripeWebhookSecret: "whsec_123",
		publicSiteUrl: "https://yoga.example.com",
		currency: "gbp",
		membershipEmails: parseMembershipEmailSettings({
			EM_CASH_OWNER_EMAILS: OWNERS.join(", "),
			EM_CASH_WELCOME_PATH: "/videos",
			...env,
		}),
	});
}

interface Sent {
	to: string;
	subject: string;
	text: string;
	html?: string;
}

function emailRuntime(options: { fail?: (message: Sent) => boolean } = {}) {
	const sent: Sent[] = [];
	const warnings: string[] = [];
	const runtime: MembershipEmailRuntime = {
		sender: {
			send: vi.fn(async (message: Sent) => {
				if (options.fail?.(message)) throw new TypeError(`refused ${message.to}`);
				sent.push(message);
			}),
		},
		siteName: "Robin's Studio",
		log: { warn: (message) => warnings.push(message) },
	};
	return { runtime, sent, warnings };
}

/** "member.joined -> ada@example.com" lines, to compare whole sets at once. */
function summary(sent: Sent[]): string[] {
	return sent.map((message) => `${kindOf(message)} -> ${message.to}`).sort();
}

function kindOf(message: Sent): string {
	const subject = message.subject;
	if (subject.startsWith("Welcome to ")) return "member.joined";
	if (subject.startsWith("New member on ")) return "owner.joined";
	if (subject.includes("did not go through")) return "member.payment_failed";
	if (subject.startsWith("Renewal failed on ")) return "owner.payment_failed";
	if (subject.endsWith("membership is cancelled")) return "member.cancelled";
	if (subject.startsWith("Member cancelled on ")) return "owner.cancelled";
	if (subject.endsWith("membership has ended")) return "member.ended";
	if (subject.startsWith("Membership ended on ")) return "owner.ended";
	if (subject.startsWith("Payment received for ")) return "member.renewal_paid";
	if (subject.startsWith("Renewal paid on ")) return "owner.renewal_paid";
	return `unknown: ${subject}`;
}

const toOwners = (kind: string) => OWNERS.map((owner) => `${kind} -> ${owner}`);
const toMember = (kind: string) => [`${kind} -> ${MEMBER}`];
const expected = (...groups: string[][]) => groups.flat().sort();

async function setup(env: Record<string, string> = {}) {
	const repositories = createTestRepositories();
	await repositories.rules.create(bronze);
	const config = configWith(env);
	const email = emailRuntime();
	const sync = (options: { now?: Date; source?: "return" | "webhook" | "reconcile"; runtime?: MembershipEmailRuntime } = {}) =>
		syncSubscription({
			repositories,
			config,
			subscriptionId: "sub_123",
			source: options.source ?? "webhook",
			emails: options.runtime ?? email.runtime,
			now: options.now ?? NOW,
		});
	return { repositories, config, sync, ...email };
}

/** A member who joined and whose join emails have gone; `sent` is emptied. */
async function joinedMember(env: Record<string, string> = {}) {
	const context = await setup(env);
	stripeReturns(snapshot());
	await context.sync();
	context.sent.length = 0;
	return context;
}

describe("membership emails: one occurrence, one email (rule 1)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	it("welcomes a new member and tells each owner address, once", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot());

		const outcome = await sync();

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(summary(sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
	});

	it("uses the verified sign-in address for welcome and cancellation when Stripe has another address", async () => {
		const { sync, sent } = await setup();
		const current = snapshot({ email: "stripe-address@example.com" });
		current.metadata.verifiedEmailKey = MEMBER;
		// Sale authentication itself has processor-binding regression tests;
		// this test checks that its canonical identity survives the mail path.
		vi.spyOn(checkoutProof, "verifyCheckoutPurchase").mockResolvedValueOnce({
			status: "verified", purchase: {
				ruleId: bronze.id, ruleScopeType: bronze.scopeType, ruleScopeKey: bronze.scopeKey,
				interval: "month", priceUsd: bronze.priceUsd, currency: "gbp",
				verifiedEmailKey: MEMBER, termsRequired: false,
			},
		});
		stripeReturns(current);
		await sync();
		expect(summary(sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
		sent.length = 0;
		stripeReturns({ ...current, status: "canceled", endedAt: later(1).toISOString() });
		await sync({ now: later(1) });
		expect(summary(sent)).toEqual(expected(toMember("member.cancelled"), toOwners("owner.cancelled"), toMember("member.ended"), toOwners("owner.ended")));
		expect(sent.some((message) => message.to === "stripe-address@example.com")).toBe(false);
	});

	it("sends nothing more for the same join delivered again, by the return and by every other event", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot());

		await sync({ source: "return" });
		await sync();
		await sync();
		await sync({ now: later(0.01) });

		expect(summary(sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
	});

	it("sends one welcome when the return and a webhook arrive together", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot());

		await Promise.all([sync({ source: "return" }), sync(), sync(), sync()]);

		expect(summary(sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
	});

	it("claims each email before sending, so two senders of one occurrence send it once", async () => {
		const { repositories, config, runtime, sent } = await setup();
		const record = (await syncedRecord(repositories, config))!;
		const occurrence: MembershipEmailOccurrence = {
			event: "joined",
			subscriptionId: record.id,
			occurrence: "joined",
			date: PERIOD_ONE_END,
			trial: false,
			endReason: null,
			record,
			memberEmail: MEMBER,
			memberName: "Ada Reader",
		};

		await Promise.all([
			sendMembershipEmails({ repositories, config, runtime, occurrences: [occurrence], now: NOW }),
			sendMembershipEmails({ repositories, config, runtime, occurrences: [occurrence], now: NOW }),
		]);

		expect(summary(sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
	});

	it("tells the owner of a failed renewal once per invoice, however often Stripe retries it", async () => {
		const { sync, sent } = await joinedMember();
		const failed = snapshot({
			status: "past_due",
			currentPeriodEnd: PERIOD_TWO_END,
			latestInvoicePaid: false,
			latestInvoiceId: "in_renewal",
		});
		stripeReturns(failed);

		await sync({ now: later(30) });
		// Stripe's retries of the same invoice, and its other events for it.
		await sync({ now: later(31) });
		await sync({ now: later(33) });

		expect(summary(sent)).toEqual(toOwners("owner.payment_failed").sort());
		expect(sent[0]!.text).toContain("13 December 2026"); // paid through plus 3 days' grace
	});

	it("sends nothing on a paid renewal or on recovery, with the defaults", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoiceId: "in_renewal" }));
		await sync({ now: later(30) });
		expect(sent).toEqual([]);

		stripeReturns(
			snapshot({
				status: "past_due",
				currentPeriodEnd: "2027-02-10T12:00:00.000Z",
				latestInvoicePaid: false,
				latestInvoiceId: "in_third",
			}),
		);
		await sync({ now: later(61) });
		sent.length = 0;
		stripeReturns(
			snapshot({ currentPeriodEnd: "2027-02-10T12:00:00.000Z", latestInvoiceId: "in_third" }),
		);
		await sync({ now: later(62) });
		expect(sent).toEqual([]);
	});

	it("tells the owner again when a later renewal fails on a new invoice", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ status: "past_due", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false, latestInvoiceId: "in_two" }));
		await sync({ now: later(30) });
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoiceId: "in_two" }));
		await sync({ now: later(31) });
		stripeReturns(snapshot({ status: "past_due", currentPeriodEnd: "2027-02-10T12:00:00.000Z", latestInvoicePaid: false, latestInvoiceId: "in_three" }));
		await sync({ now: later(61) });

		expect(summary(sent)).toEqual(expected(toOwners("owner.payment_failed"), toOwners("owner.payment_failed")));
	});

	it("sends a paid renewal once per invoice when it is switched on", async () => {
		const { sync, sent } = await joinedMember({ EM_CASH_EMAILS: "*.renewal_paid=on" });
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoiceId: "in_renewal" }));

		await sync({ now: later(30) });
		await sync({ now: later(30.1) });

		expect(summary(sent)).toEqual(expected(toMember("member.renewal_paid"), toOwners("owner.renewal_paid")));
		expect(sent.find((message) => message.to === MEMBER)!.text).toContain("10 January 2027");
	});

	it("confirms a cancellation at period end, with the date access ends", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));

		await sync({ now: later(5) });
		await sync({ now: later(5.1) });

		expect(summary(sent)).toEqual(expected(toMember("member.cancelled"), toOwners("owner.cancelled")));
		const member = sent.find((message) => message.to === MEMBER)!;
		expect(member.text).toContain("You keep your access until 10 December 2026");
	});

	it("does not confirm again when a member keeps the membership and cancels again for the same date", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));
		await sync({ now: later(5) });
		stripeReturns(snapshot());
		await sync({ now: later(6) });
		stripeReturns(snapshot({ cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));
		await sync({ now: later(7) });

		expect(summary(sent)).toEqual(expected(toMember("member.cancelled"), toOwners("owner.cancelled")));
	});

	it("confirms again for a cancellation in a later period, which ends on a different date", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));
		await sync({ now: later(5) });
		stripeReturns(snapshot());
		await sync({ now: later(6) });
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoiceId: "in_two" }));
		await sync({ now: later(30) });
		stripeReturns(snapshot({ currentPeriodEnd: PERIOD_TWO_END, latestInvoiceId: "in_two", cancelAtPeriodEnd: true, cancelAt: PERIOD_TWO_END }));
		await sync({ now: later(35) });

		expect(summary(sent)).toEqual(
			expected(toMember("member.cancelled"), toOwners("owner.cancelled"), toMember("member.cancelled"), toOwners("owner.cancelled")),
		);
		expect(sent.filter((message) => message.to === MEMBER).map((message) => message.text.includes("10 January 2027"))).toEqual([false, true]);
	});

	it("says it ended when the period of a scheduled cancellation runs out, and nothing else", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));
		await sync({ now: later(5) });
		sent.length = 0;
		stripeReturns(snapshot({ status: "canceled", cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END, endedAt: PERIOD_ONE_END, cancellationReason: "cancellation_requested" }));

		await sync({ now: later(30) });
		// The late "updated" event for the scheduling, after the deletion: Stripe now says canceled.
		await sync({ now: later(30.1) });

		expect(summary(sent)).toEqual(expected(toMember("member.ended"), toOwners("owner.ended")));
		expect(sent[0]!.text).toContain("stopped on 10 December 2026");
	});

	it("confirms and ends an outright cancellation, once each", async () => {
		const { sync, sent } = await joinedMember();
		const endedAt = later(5).toISOString();
		stripeReturns(snapshot({ status: "canceled", endedAt, cancellationReason: "cancellation_requested" }));

		await sync({ now: later(5) });
		await sync({ now: later(5.01) });

		expect(summary(sent)).toEqual(
			expected(toMember("member.cancelled"), toOwners("owner.cancelled"), toMember("member.ended"), toOwners("owner.ended")),
		);
		const cancelled = sent.find((message) => message.to === MEMBER && kindOf(message) === "member.cancelled")!;
		expect(cancelled.text).toContain("your access has ended");
	});

	it("treats an outright cancellation after a scheduled one as the ending only", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));
		await sync({ now: later(5) });
		sent.length = 0;
		stripeReturns(snapshot({ status: "canceled", endedAt: later(6).toISOString(), cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));

		await sync({ now: later(6) });

		expect(summary(sent)).toEqual(expected(toMember("member.ended"), toOwners("owner.ended")));
	});

	it("does not call it a cancellation when Stripe ends it for an unpaid renewal", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ status: "past_due", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false, latestInvoiceId: "in_two" }));
		await sync({ now: later(30) });
		sent.length = 0;
		stripeReturns(snapshot({ status: "canceled", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false, latestInvoiceId: "in_two", endedAt: later(45).toISOString(), cancellationReason: "payment_failed" }));

		await sync({ now: later(45) });

		expect(summary(sent)).toEqual(expected(toMember("member.ended"), toOwners("owner.ended")));
		expect(sent.find((message) => message.to === MEMBER)!.text).toContain("did not go through");
	});

	it("ends a membership Stripe marks unpaid", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot({ status: "past_due", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false, latestInvoiceId: "in_two" }));
		await sync({ now: later(30) });
		sent.length = 0;
		stripeReturns(snapshot({ status: "unpaid", currentPeriodEnd: PERIOD_TWO_END, latestInvoicePaid: false, latestInvoiceId: "in_two" }));

		await sync({ now: later(45) });
		await sync({ now: later(46) });

		expect(summary(sent)).toEqual(expected(toMember("member.ended"), toOwners("owner.ended")));
	});

	it("sends nothing for an event that brings no change, in any order", async () => {
		const { sync, sent } = await joinedMember();
		stripeReturns(snapshot());

		await sync({ now: later(1) });
		await sync({ now: later(2) });

		expect(sent).toEqual([]);
	});
});

describe("membership emails: an import is not a join (rule 2)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	function importedRecord(overrides: Partial<SubscriptionRecord> = {}): SubscriptionRecord {
		return {
			id: "sub_123",
			stripeCustomerId: "cus_123",
			email: MEMBER,
			ruleId: bronze.id,
			ruleScopeType: "collection",
			ruleScopeKey: "videos",
			interval: "month",
			priceUsd: 0.3,
			currency: "gbp",
			status: "active",
			currentPeriodEnd: PERIOD_ONE_END,
			paidThrough: PERIOD_ONE_END,
			cancelAtPeriodEnd: false,
			endedAt: null,
			createdAt: NOW.toISOString(),
			updatedAt: NOW.toISOString(),
			importSource: "restrict-content-pro",
			importedAt: NOW.toISOString(),
			...overrides,
		};
	}

	it("notifies the WordPress address about prepaid cancellation, without saying future access has ended", async () => {
		const { repositories, sync, sent } = await setup();
		const accessUntil = later(1 / 48).toISOString(); // Even 30 minutes of paid time still remains.
		const record = importedRecord({ paidThrough: accessUntil, importPaidThrough: accessUntil, currentPeriodEnd: accessUntil });
		await repositories.subscriptions.saveIfUnchanged(record, null);
		await createImportedEntitlement({ repositories, record, state: { status: "active", expiresAt: accessUntil }, nowIso: NOW.toISOString() });
		stripeReturns(snapshot({ email: "stripe-address@example.com", status: "canceled", endedAt: NOW.toISOString(), cancellationReason: "cancellation_requested" }));
		expect(await sync()).toMatchObject({ hasAccess: true });
		await sync();
		expect(summary(sent)).toEqual(expected(toMember("member.cancelled"), toOwners("owner.cancelled")));
		const member = sent.find((message) => message.to === MEMBER)!;
		expect(member.text).toContain("You keep your access until 10 November 2026");
		expect(member.text).not.toContain("your access has ended");
		expect(member.text).not.toContain("you can keep your membership");
		expect(sent.some((message) => message.to === "stripe-address@example.com")).toBe(false);
	});

	it("sends the configured renewal notice to the WordPress address after recovering an unpaid import", async () => {
		const { repositories, sync, sent } = await setup({ EM_CASH_EMAILS: "*.renewal_paid=on" });
		const record = importedRecord({ status: "past_due", paidThrough: null });
		await repositories.subscriptions.saveIfUnchanged(record, null);
		await createImportedEntitlement({ repositories, record, state: { status: "expired", expiresAt: NOW.toISOString() }, nowIso: NOW.toISOString() });
		stripeReturns(snapshot({ email: "stripe-address@example.com", latestInvoiceId: "in_recovered" }));
		await sync();
		await sync();
		expect(summary(sent)).toEqual(expected(toMember("member.renewal_paid"), toOwners("owner.renewal_paid")));
	});

	it("sends nothing from 'Check against Stripe', even for a cancellation it finds", async () => {
		const { repositories, sync, sent } = await setup();
		await repositories.subscriptions.saveIfUnchanged(importedRecord(), null);
		stripeReturns(snapshot({ status: "canceled", endedAt: NOW.toISOString(), createdAt: "2025-01-01T00:00:00.000Z" }));

		const outcome = await sync({ source: "reconcile" });

		expect(outcome.status).toBe("synced");
		expect(sent).toEqual([]);
	});

	it("sends nothing from the webhook that finishes an interrupted import", async () => {
		// Every email on, so anything the change could call for would go.
		const { repositories, sync, sent } = await setup({ EM_CASH_EMAILS: "*.*=on" });
		// The importer wrote the record and stopped before the entitlement.
		await repositories.subscriptions.saveIfUnchanged(importedRecord(), null);
		// Since then: a renewal paid, and a cancellation scheduled.
		stripeReturns(
			snapshot({
				createdAt: NOW.toISOString(),
				currentPeriodEnd: PERIOD_TWO_END,
				latestInvoiceId: "in_two",
				cancelAtPeriodEnd: true,
				cancelAt: PERIOD_TWO_END,
			}),
		);

		const outcome = await sync({ now: later(30) });

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(sent).toEqual([]);
	});

	it("sends nothing when another request creates the entitlement while this one finishes an import", async () => {
		const { repositories, sync, sent } = await setup({ EM_CASH_EMAILS: "*.*=on" });
		const record = importedRecord();
		await repositories.subscriptions.saveIfUnchanged(record, null);
		stripeReturns(
			snapshot({
				createdAt: NOW.toISOString(),
				currentPeriodEnd: PERIOD_TWO_END,
				latestInvoiceId: "in_two",
				cancelAtPeriodEnd: true,
				cancelAt: PERIOD_TWO_END,
			}),
		);
		// This pass finds no entitlement; the importer creates it before this
		// pass's own create, which then reports that it created nothing.
		const update = repositories.entitlements.updateByPaymentRef.bind(repositories.entitlements);
		let raced = false;
		repositories.entitlements.updateByPaymentRef = (async (
			...args: Parameters<typeof update>
		) => {
			const found = await update(...args);
			if (!found && !raced) {
				raced = true;
				await createImportedEntitlement({
					repositories,
					record,
					state: { status: "active", expiresAt: PERIOD_ONE_END },
					nowIso: NOW.toISOString(),
				});
			}
			return found;
		}) as typeof repositories.entitlements.updateByPaymentRef;

		const outcome = await sync({ now: later(30) });

		expect(raced).toBe(true);
		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(sent).toEqual([]);
	});

	it("never welcomes an imported member, but tells the owner when they leave", async () => {
		const { repositories, config, sync, sent } = await setup();
		const record = importedRecord();
		await repositories.subscriptions.saveIfUnchanged(record, null);
		await createImportedEntitlement({
			repositories,
			record,
			state: { status: "active", expiresAt: PERIOD_ONE_END },
			nowIso: NOW.toISOString(),
		});
		expect(config.membershipEmails.enabled["owner.joined"]).toBe(true);
		stripeReturns(snapshot({ createdAt: "2025-01-01T00:00:00.000Z" }));
		await sync({ now: later(1) });
		expect(sent).toEqual([]);

		stripeReturns(snapshot({ createdAt: "2025-01-01T00:00:00.000Z", cancelAtPeriodEnd: true, cancelAt: PERIOD_ONE_END }));
		await sync({ now: later(2) });
		expect(summary(sent)).toEqual(expected(toMember("member.cancelled"), toOwners("owner.cancelled")));
	});

	it("does not welcome an old subscription first seen through a late event, but still gives access", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot({ createdAt: new Date(NOW.getTime() - 90 * DAY_IN_MS).toISOString() }));

		const outcome = await sync();

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(sent).toEqual([]);
	});

	it("welcomes only within Stripe's three-day retry window, and not when Stripe gives no creation date", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot({ createdAt: new Date(NOW.getTime() - JOIN_EMAIL_WINDOW_MS - 1000).toISOString() }));
		await sync();
		expect(sent).toEqual([]);

		const fresh = await setup();
		stripeReturns(snapshot({ createdAt: null }));
		await fresh.sync();
		expect(fresh.sent).toEqual([]);

		const inside = await setup();
		stripeReturns(snapshot({ createdAt: new Date(NOW.getTime() - JOIN_EMAIL_WINDOW_MS + 60_000).toISOString() }));
		await inside.sync();
		expect(summary(inside.sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
	});

	it("decides nothing for reconcile or for the pass that creates an imported entitlement", () => {
		const record = importedRecord();
		const base = {
			previous: { ...record, cancelAtPeriodEnd: false },
			record: { ...record, status: "canceled" as const, endedAt: NOW.toISOString() },
			snapshot: snapshot(),
			accessUntil: NOW.toISOString(),
			now: NOW,
		};
		expect(membershipEmailOccurrences({ ...base, source: "reconcile", importedEntitlementCreated: false })).toEqual([]);
		expect(membershipEmailOccurrences({ ...base, source: "webhook", importedEntitlementCreated: true })).toEqual([]);
		expect(membershipEmailOccurrences({ ...base, source: "webhook", importedEntitlementCreated: false }).map((item) => item.event)).toEqual(["cancelled", "ended"]);
	});
});

describe("membership emails: another site's events (rule 3)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	it("sends nothing for a subscription to a plan this site does not have", async () => {
		const { repositories, sync, sent, runtime } = await setup();
		stripeReturns(snapshot({ metadata: { ...snapshot().metadata, ruleId: "plan-bronze" } }));

		const outcome = await sync();
		// And its later life on the other site: cancelled, ended.
		stripeReturns(snapshot({ status: "canceled", endedAt: NOW.toISOString(), metadata: { ...snapshot().metadata, ruleId: "plan-bronze" } }));
		await sync({ now: later(1) });

		expect(outcome.status).toBe("rejected");
		expect(sent).toEqual([]);
		expect(runtime.sender!.send).not.toHaveBeenCalled();
		expect(await repositories.subscriptions.get("sub_123")).toBeNull();
	});

	it("sends nothing for a subscription EmDash Memberships did not create", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot({ metadata: {} }));

		expect((await sync()).status).toBe("ignored");
		expect(sent).toEqual([]);
	});
});

describe("membership emails never change access or fail a webhook (rule 4)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
		// The webhook reads the real clock, and the join email only goes to a
		// subscription created in the last JOIN_EMAIL_WINDOW_MS: pin the clock
		// to NOW so these tests do not expire three days after it.
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(NOW);
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	function webhook(input: {
		repositories: ReturnType<typeof createTestRepositories>;
		config: EmCashConfig;
		runtime: MembershipEmailRuntime;
	}) {
		return handleStripeWebhookEvent({
			repositories: input.repositories,
			config: input.config,
			eventType: "customer.subscription.created",
			sessionId: "sub_123",
			eventObject: { id: "sub_123" },
			resolveContent: async () => null,
			emails: input.runtime,
		});
	}

	it("handles a signed trial reminder with unchanged billing state, and rechecks Stripe on replay", async () => {
		const { repositories, config, runtime, sync, sent } = await setup({ EM_CASH_EMAILS: "*.*=off,member.trial_ending=on" });
		const trial = snapshot({ status: "trialing", trialEndsAt: later(3).toISOString(), currentPeriodEnd: later(3).toISOString() });
		stripeReturns(trial);
		await sync();
		const notify = () => handleStripeWebhookEvent({
			repositories, config, eventType: "customer.subscription.trial_will_end", sessionId: null,
			eventObject: { id: trial.id, customer_details: { email: "spoof@example.test" } }, resolveContent: async () => null, emails: runtime,
		});
		expect((await notify()).status).toBe("processed");
		await notify();
		expect(sent).toHaveLength(1);
		expect(sent[0]).toMatchObject({ to: MEMBER, subject: "Your Robin's Studio trial ends on 13 November 2026" });
		stripeReturns({ ...trial, trialEndsAt: later(7).toISOString() });
		await notify();
		stripeReturns({ ...trial, customerId: "cus_other" });
		await notify();
		stripeReturns({ ...trial, status: "active" });
		await notify();
		expect(sent).toHaveLength(1);
	});

	it("sends the scheduled trial reminder in the reader's own locale", async () => {
		const { repositories, config, runtime, sync, sent } = await setup({ EM_CASH_EMAILS: "*.*=off,member.trial_ending=on" });
		await repositories.readers.recordPurchase({ email: MEMBER, stripeCustomerId: "cus_123", wallet: null, amountUsd: 0 });
		await repositories.readers.recordLocale(MEMBER, "de");
		const trial = snapshot({ status: "trialing", trialEndsAt: later(3).toISOString(), currentPeriodEnd: later(3).toISOString() });
		stripeReturns(trial);
		await sync();
		await handleStripeWebhookEvent({
			repositories, config, eventType: "customer.subscription.trial_will_end", sessionId: null,
			eventObject: { id: trial.id }, resolveContent: async () => null, emails: runtime,
		});
		expect(sent).toHaveLength(1);
		expect(sent[0]!.subject).toBe("Ihre Testphase bei Robin's Studio endet am 13 November 2026");
	});

	it("grants access and answers 'processed' when every send throws, and records the failure without the address", async () => {
		const { repositories, config } = await setup();
		const { runtime, warnings } = emailRuntime({ fail: () => true });
		stripeReturns(snapshot());

		const result = await webhook({ repositories, config, runtime });

		expect(result.status).toBe("processed");
		const entitlement = await repositories.entitlements.findByPaymentRef(subscriptionPaymentRef("sub_123"));
		expect(entitlement).toMatchObject({ status: "active", subjectId: "stripe:cus_123" });
		const problems = await repositories.membershipEmails.listProblems();
		expect(problems.map((problem) => `${problem.kind} ${problem.reason}`).sort()).toEqual([
			"member.joined TypeError",
			"owner.joined TypeError",
			"owner.joined TypeError",
		]);
		const stored = JSON.stringify(problems) + warnings.join("\n");
		for (const secret of [MEMBER, ...OWNERS, "Ada Reader"]) expect(stored).not.toContain(secret);
	});

	it("does not resend after a failed send: at most once, not at least once", async () => {
		const { repositories, config } = await setup();
		const failing = emailRuntime({ fail: () => true });
		stripeReturns(snapshot());
		await webhook({ repositories, config, runtime: failing.runtime });
		const working = emailRuntime();
		await webhook({ repositories, config, runtime: working.runtime });

		expect(working.sent).toEqual([]);
	});

	it("answers 'processed' when storage for the claims fails", async () => {
		const { repositories, config, runtime, sent } = await setup();
		repositories.membershipEmails.claim = async () => {
			throw new Error("KV is down");
		};
		stripeReturns(snapshot());

		const result = await webhook({ repositories, config, runtime });

		expect(result.status).toBe("processed");
		expect(sent).toEqual([]);
	});

	it("sends after the answer when the caller can defer, so the webhook never waits on the provider", async () => {
		const { repositories, config, runtime, sent } = await setup();
		const deferred: Array<() => Promise<void>> = [];
		stripeReturns(snapshot());

		const result = await webhook({ repositories, config, runtime: { ...runtime, defer: (task) => deferred.push(task) } });

		expect(result.status).toBe("processed");
		expect(sent).toEqual([]);
		expect(deferred).toHaveLength(1);
		await deferred[0]!();
		expect(summary(sent)).toEqual(expected(toMember("member.joined"), toOwners("owner.joined")));
	});
});

describe("membership emails: nothing personal in logs (rule 5)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	it("logs a failed send by kind and error name only", async () => {
		const { repositories, config } = await setup();
		const { runtime, warnings } = emailRuntime({ fail: (message) => message.to === OWNERS[1] });
		const info = vi.spyOn(console, "info");
		const log = vi.spyOn(console, "log");
		stripeReturns(snapshot());

		await syncSubscription({ repositories, config, subscriptionId: "sub_123", source: "webhook", emails: runtime, now: NOW });

		expect(warnings).toEqual(["EmDash Memberships could not send a membership email (owner.joined): TypeError"]);
		for (const call of [...info.mock.calls, ...log.mock.calls]) {
			const line = call.join(" ");
			for (const secret of [MEMBER, ...OWNERS, "Ada Reader"]) expect(line).not.toContain(secret);
		}
		info.mockRestore();
		log.mockRestore();
	});

	it("records no analytics event for an email", async () => {
		const { repositories, sync } = await setup();
		stripeReturns(snapshot());
		await sync();

		const events = await repositories.analytics.listRecent(50);
		expect(events.map((event) => event.type)).toEqual(["stripe_paid"]);
	});
});

describe("membership emails: no provider, no send (rule 6)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	it("skips quietly without an email provider, and claims nothing", async () => {
		const { repositories, sync, warnings } = await setup();
		stripeReturns(snapshot());

		const outcome = await sync({ runtime: { sender: null, siteName: "Robin's Studio", log: { warn: (line) => warnings.push(line) } } });

		expect(outcome).toMatchObject({ status: "synced", hasAccess: true });
		expect(warnings).toEqual([]);
		expect(await repositories.membershipEmails.listProblems()).toEqual([]);
		// A claim would block a later send; with no provider none is made.
		expect(await repositories.membershipEmails.claim("member.joined:sub_123:joined", NOW)).toBe(true);
	});

	it("sends nothing to the owner with no owner addresses, and still welcomes the member", async () => {
		const { sync, sent } = await setup({ EM_CASH_OWNER_EMAILS: "" });
		stripeReturns(snapshot());
		await sync();

		expect(summary(sent)).toEqual(toMember("member.joined"));
	});

	it("follows each switch", async () => {
		const { sync, sent } = await setup({ EM_CASH_EMAILS: "member.joined=off,owner.*=off" });
		stripeReturns(snapshot());
		await sync();
		expect(sent).toEqual([]);
	});
});

describe("membership emails: the access-ending reminder ignores renewal grace (rule 7)", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	/**
	 * Regression for the real webhook path: a subscription scheduled to
	 * cancel at period end will never renew, so the reminder it schedules
	 * must be keyed to the real period end, never to the renewal-retry
	 * grace `entitlementStateFor` adds on top of it for a subscription
	 * still trying to renew (decision 9). The site's default grace
	 * (`subscriptionGraceDays`) is nonzero here on purpose, the same as an
	 * upgrading site: with the old, buggy computation the reminder's due
	 * date and the date it quotes would both land `subscriptionGraceDays`
	 * late, right on (or after) the real last day of access.
	 */
	it("schedules accessEndingDays before the real period end, not the grace-inflated expiry, through a live webhook sync", async () => {
		const { repositories, config, sync } = await setup({ EM_CASH_EMAILS: "member.access_ending=on" });
		expect(config.subscriptionGraceDays).toBeGreaterThan(0);
		expect(config.accessEndingDays).toBeGreaterThan(0);
		stripeReturns(snapshot());
		await sync(); // the member joins
		stripeReturns(snapshot({ cancelAtPeriodEnd: true }));
		await sync(); // the member schedules a cancellation, still live until the period ends

		const jobs = (await repositories.lifecycleJobs.query({ where: { kind: "member.access_ending" } })).items;
		expect(jobs).toHaveLength(1);
		const job = jobs[0]!.data;
		expect(job.source).toMatchObject({ type: "subscription", date: PERIOD_ONE_END });
		expect(job.dueAt).toBe(new Date(Date.parse(PERIOD_ONE_END) - config.accessEndingDays * DAY_IN_MS).toISOString());
		// The buggy computation would instead land the reminder right on the real last day.
		expect(job.dueAt).not.toBe(PERIOD_ONE_END);
	});

	it("sends with the real period end as its {{date}}, not the renewal-grace date", async () => {
		const { repositories, config, sync, runtime, sent } = await setup({ EM_CASH_EMAILS: "member.access_ending=on" });
		stripeReturns(snapshot());
		await sync();
		stripeReturns(snapshot({ cancelAtPeriodEnd: true }));
		await sync();
		sent.length = 0;

		const due = new Date(Date.parse(PERIOD_ONE_END) - config.accessEndingDays * DAY_IN_MS);
		await runLifecycleDeliveries({ repositories, config, runtime, now: due });

		expect(sent).toHaveLength(1);
		expect(sent[0]!.subject).toContain("ends on 10 December 2026");
		expect(sent[0]!.text).toContain("10 December 2026");
	});
});

describe("membership email content", () => {
	beforeEach(() => {
		stripeSubscriptionsMock.retrieveStripeSubscription.mockReset();
	});

	it("includes both configured help contacts in member messages", async () => {
		const { config, sync, sent } = await setup();
		config.supportEmails = ["studio@example.org", "team@example.com"];
		stripeReturns(snapshot());
		await sync();
		const member = sent.find((message) => message.to === MEMBER)!;
		expect(member.text).toContain("For help with Robin's Studio, contact studio@example.org or team@example.com.");
		expect(member.html).toContain('href="mailto:studio%40example.org"');
		expect(member.html).toContain('href="mailto:team%40example.com"');
		expect(sent.find((message) => message.to === OWNERS[0])!.text).not.toContain("For help");
	});

	it("carries the site, the plan, its price, the date and links built on PUBLIC_SITE_URL", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot());
		await sync();

		const welcome = sent.find((message) => message.to === MEMBER)!;
		expect(welcome.subject).toBe("Welcome to Robin's Studio");
		// The name typed at checkout is never repeated to the member.
		expect(welcome.text).toContain("Hello,");
		expect(welcome.text).not.toContain("Ada Reader");
		expect(welcome.html).not.toContain("Ada Reader");
		expect(welcome.text).toContain("Plan: Bronze");
		expect(welcome.text).toContain("Price: £0.30 a month");
		expect(welcome.text).toContain("Next payment: 10 December 2026");
		expect(welcome.text).toContain("Start here: https://yoga.example.com/videos");
		expect(welcome.text).toContain("Your account: https://yoga.example.com/account");
		expect(welcome.html).toContain('<a href="https://yoga.example.com/account">');

		const owner = sent.find((message) => message.to === OWNERS[0])!;
		expect(owner.subject).toBe(`New member on Robin's Studio: ${MEMBER}`);
		expect(owner.text).toContain("Name: Ada Reader");
		expect(owner.text).toContain(`Email: ${MEMBER}`);
		expect(owner.text).toContain("Joined on: 10 November 2026");
		expect(owner.text).not.toContain("Start here");
	});

	it("renders the member's email in the locale they last signed in with, and the owner's in the site default", async () => {
		const { repositories, sync, sent } = await setup();
		await repositories.readers.recordPurchase({ email: MEMBER, stripeCustomerId: "cus_123", wallet: null, amountUsd: 0 });
		await repositories.readers.recordLocale(MEMBER, "fr");
		stripeReturns(snapshot());
		await sync();

		const welcome = sent.find((message) => message.to === MEMBER)!;
		expect(welcome.subject).toBe("Bienvenue sur Robin's Studio");
		expect(welcome.text).toContain("Bonjour,");
		expect(welcome.text).toContain("Prix: £0.30 a month");

		const owner = sent.find((message) => message.to === OWNERS[0])!;
		expect(owner.subject).toBe(`New member on Robin's Studio: ${MEMBER}`);
		expect(owner.text).toContain("Name: Ada Reader");
	});

	it("falls back to English for a reader whose stored locale is not one EmDash Memberships ships", async () => {
		const { repositories, sync, sent } = await setup();
		await repositories.readers.recordPurchase({ email: MEMBER, stripeCustomerId: "cus_123", wallet: null, amountUsd: 0 });
		await repositories.readers.recordLocale(MEMBER, "pt");
		stripeReturns(snapshot());
		await sync();

		const welcome = sent.find((message) => message.to === MEMBER)!;
		expect(welcome.subject).toBe("Welcome to Robin's Studio");
	});

	it("escapes Stripe's values in the HTML and keeps them to one line in the subject", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot({ customerName: 'Mallory <script>alert("x")</script>\r\nBcc: victim@example.com' }));
		await sync();

		const owner = sent.find((message) => message.to === OWNERS[0])!;
		expect(owner.subject).not.toMatch(/[\r\n]/);
		// Nothing typed at checkout reaches a subject line.
		expect(owner.subject).not.toContain("Mallory");
		expect(owner.text).toContain("Name: Mallory");
		expect(owner.html).not.toContain("<script>");
		expect(owner.html).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;");
		expect(owner.text).not.toMatch(/Mallory[^\n]*\n[^\n]*Bcc/);
	});

	it("describes a trial", async () => {
		const { sync, sent } = await setup();
		stripeReturns(snapshot({ status: "trialing" }));
		await sync();

		const welcome = sent.find((message) => message.to === MEMBER)!;
		expect(welcome.text).toContain("Your free trial has started.");
		expect(welcome.text).toContain("Free trial ends: 10 December 2026");
	});

	it("sends nothing and says why when PUBLIC_SITE_URL is missing; it never falls back to the request", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(bronze);
		const config = { ...configWith(), publicSiteUrl: null };
		const { runtime, sent } = emailRuntime();
		stripeReturns(snapshot());

		await syncSubscription({ repositories, config, subscriptionId: "sub_123", source: "return", emails: runtime, now: NOW });

		expect(sent).toEqual([]);
		const problems = await repositories.membershipEmails.listProblems();
		expect(problems.map((problem) => problem.reason)).toEqual(["site_url_not_configured", "site_url_not_configured"]);
	});

	it("calls the plan 'Membership' when the rule has no name", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({ ...bronze, name: undefined });
		const { runtime, sent } = emailRuntime();
		stripeReturns(snapshot());
		await syncSubscription({ repositories, config: configWith(), subscriptionId: "sub_123", source: "webhook", emails: runtime, now: NOW });

		expect(sent.find((message) => message.to === MEMBER)!.text).toContain("Plan: Membership");
	});
});

async function syncedRecord(
	repositories: ReturnType<typeof createTestRepositories>,
	config: EmCashConfig,
): Promise<SubscriptionRecord | null> {
	stripeReturns(snapshot());
	await syncSubscription({ repositories, config, subscriptionId: "sub_123", source: "webhook", now: NOW });
	return repositories.subscriptions.get("sub_123");
}
