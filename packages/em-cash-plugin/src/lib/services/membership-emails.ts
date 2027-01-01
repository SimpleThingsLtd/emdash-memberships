import { sha256Hex } from "../rate-limit.js";
import { renderLifecycleEmail } from "../lifecycle-templates.js";
import { normalizeEmail } from "../email.js";
import {
	membershipEmailAudiences,
	type MembershipEmailAudience,
	type MembershipEmailEvent,
	type MembershipEmailKind,
} from "../membership-email-config.js";
import {
	cleanEmailValue,
	withEmailSupport,
	type MembershipEmailFacts,
} from "../membership-email-templates.js";
import { formatMoney } from "../money.js";
import type { StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { emailErrorName } from "../repositories/membership-emails.js";
import { isLocalHostname, tryParseHttpUrl } from "../site-url.js";
import type { EmCashConfig, RuleRecord, SubscriptionRecord, SubscriptionStatus } from "../types.js";
import type { DeferTask, SignInEmailSender } from "./sign-in.js";
import { signInSiteName } from "./sign-in.js";

/*
 * Membership lifecycle emails (decision 31).
 *
 * The subscription sync decides what happened, from the change one save
 * made to the stored record (`previous` to `record`), the same change its
 * analytics follow. Compare-and-set lets exactly one request save each
 * change, so a repeated, late or out-of-order Stripe event finds nothing
 * new and decides nothing. Then, before any email is sent, its occurrence
 * is claimed in KV with compare-and-set: one claim per email per
 * occurrence, so an occurrence that two changes both describe (cancelling,
 * keeping and cancelling again for the same date) still sends once.
 *
 * What one occurrence is:
 * - joined: once per subscription.
 * - payment_failed: once per Stripe invoice, however many times Stripe
 *   retries it.
 * - cancelled: once per scheduled end date, or once for an outright
 *   cancellation.
 * - ended: once per ending.
 * - renewal_paid: once per Stripe invoice.
 *
 * Email never changes access and never fails a webhook. It is sent after
 * the sync has stored its state, every failure is caught, and nothing here
 * writes anything but its own claims and problem list.
 */

/** What sends the email: EmDash's `ctx.email`, present only with a provider. */
export type MembershipEmailSender = SignInEmailSender;

/** What the caller's request supplies. Absent, nothing is sent. */
export interface MembershipEmailRuntime {
	/** Ensures postponed messages have a recurring EmDash scheduler task. */
	ensureLifecycleSchedule?: () => Promise<void>;
	sender: MembershipEmailSender | null | undefined;
	/** EmDash's site name, for the emails. */
	siteName?: string | null;
	/** Never given an address, a name or a token. */
	log?: { warn(message: string): void };
	/** Runs the sending after the response. Without one, it runs before. */
	defer?: DeferTask;
}

/**
 * A subscription created at Stripe longer ago than this is not welcomed.
 * Stripe retries an undelivered webhook for up to three days, so a member
 * who joined is seen within it; a subscription EmDash Memberships first hears of after
 * that (a late event for an old one) joined long before, and a welcome
 * would be wrong.
 */
export const JOIN_EMAIL_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;

const LIVE_STATUSES: readonly SubscriptionStatus[] = ["active", "trialing", "past_due"];
const isLive = (status: SubscriptionStatus) => LIVE_STATUSES.includes(status);

/** Stripe ended it for an unpaid or disputed payment, not because anyone asked. */
function endedForPayment(reason: string | null | undefined): boolean {
	return reason === "payment_failed" || reason === "payment_disputed";
}

export interface MembershipEmailOccurrence {
	event: MembershipEmailEvent;
	subscriptionId: string;
	/** What makes this occurrence one. Part of the claim's key. */
	occurrence: string;
	/** The date the email is about, as an ISO date. */
	date: string;
	trial: boolean;
	endReason: MembershipEmailFacts["endReason"];
	record: SubscriptionRecord;
	/** Canonical sign-in address from the saved record; Stripe is only a fallback. */
	memberEmail: string | null;
	memberName: string | null;
}

function day(iso: string): string {
	return iso.slice(0, 10);
}

function earliest(...dates: Array<string | null | undefined>): string | null {
	const present = dates.filter((date): date is string => typeof date === "string" && date !== "");
	if (present.length === 0) return null;
	return present.reduce((left, right) => (Date.parse(right) < Date.parse(left) ? right : left));
}

/**
 * Which emails one saved change calls for.
 *
 * Returns nothing for the owner's "Check against Stripe" (`reconcile`, which
 * the importer also uses for a record that already exists) and for the pass
 * that created an imported subscription's entitlement, which finishes an
 * interrupted import: an import is not a join. A record the importer wrote
 * is never `previous: null` here, so it is never welcomed either; its later
 * changes (a cancellation, an ending) are real and are sent.
 */
export function membershipEmailOccurrences(input: {
	previous: SubscriptionRecord | null;
	record: SubscriptionRecord;
	snapshot: Pick<
		StripeSubscriptionSnapshot,
		"email" | "customerName" | "createdAt" | "latestInvoiceId" | "cancelAt" | "cancellationReason"
	>;
	source: "return" | "webhook" | "reconcile";
	/** True when this pass created the entitlement of an imported subscription. */
	importedEntitlementCreated: boolean;
	/** When access ends for the record as saved: the entitlement's expiry. */
	accessUntil: string;
	now: Date;
}): MembershipEmailOccurrence[] {
	const { previous, record, snapshot, now } = input;
	if (input.source === "reconcile" || input.importedEntitlementCreated) return [];
	const nowIso = now.toISOString();
	const base = {
		subscriptionId: record.id,
		record,
		memberEmail: normalizeEmail(record.email) ?? normalizeEmail(snapshot.email),
		memberName: snapshot.customerName ?? null,
		trial: false,
		endReason: null,
	} satisfies Omit<MembershipEmailOccurrence, "event" | "occurrence" | "date">;

	if (!previous) {
		// Only a subscription bought through EmDash Memberships' checkout is ever first
		// seen here; the importer writes its own records.
		if (record.importSource || !isLive(record.status)) return [];
		const createdMs = snapshot.createdAt ? Date.parse(snapshot.createdAt) : Number.NaN;
		if (!Number.isFinite(createdMs) || now.getTime() - createdMs > JOIN_EMAIL_WINDOW_MS) return [];
		return [
			{
				...base,
				event: "joined",
				occurrence: "joined",
				date: record.paidThrough ?? record.currentPeriodEnd ?? nowIso,
				trial: record.status === "trialing",
			},
		];
	}

	const occurrences: MembershipEmailOccurrence[] = [];
	const wasLive = isLive(previous.status);
	const liveNow = isLive(record.status);

	if (record.status === "past_due" && (previous.status === "active" || previous.status === "trialing")) {
		occurrences.push({
			...base,
			event: "payment_failed",
			occurrence: snapshot.latestInvoiceId
				? `invoice:${snapshot.latestInvoiceId}`
				: `period:${record.currentPeriodEnd ?? ""}`,
			date: input.accessUntil,
		});
	}

	if (liveNow && record.cancelAtPeriodEnd && !previous.cancelAtPeriodEnd) {
		const ends =
			earliest(snapshot.cancelAt ?? record.currentPeriodEnd, input.accessUntil) ?? input.accessUntil;
		occurrences.push({ ...base, event: "cancelled", occurrence: `ends:${day(ends)}`, date: ends });
	}

	if (
		wasLive &&
		record.status === "canceled" &&
		!previous.cancelAtPeriodEnd &&
		!endedForPayment(snapshot.cancellationReason)
	) {
		occurrences.push({
			...base,
			event: "cancelled",
			occurrence: "outright",
			date: input.accessUntil,
		});
	}

	if (wasLive && !liveNow && Date.parse(input.accessUntil) <= now.getTime()) {
		const endReason: MembershipEmailFacts["endReason"] =
			record.status === "paused"
				? "paused"
				: record.status === "canceled" && !endedForPayment(snapshot.cancellationReason)
					? "cancelled"
					: "unpaid";
		occurrences.push({
			...base,
			event: "ended",
			occurrence:
				record.status === "canceled"
					? `canceled:${record.endedAt ?? ""}`
					: `${record.status}:${record.paidThrough ?? ""}`,
			date: input.accessUntil,
			endReason,
		});
	}

	if (
		record.status === "active" &&
		record.paidThrough !== null &&
		((previous.paidThrough !== null && record.paidThrough > previous.paidThrough) ||
			(previous.paidThrough === null && Boolean(record.importSource)))
	) {
		occurrences.push({
			...base,
			event: "renewal_paid",
			occurrence: snapshot.latestInvoiceId
				? `invoice:${snapshot.latestInvoiceId}`
				: `through:${record.paidThrough}`,
			date: record.paidThrough,
		});
	}

	return occurrences;
}

const dateFormat = new Intl.DateTimeFormat("en-GB", {
	day: "numeric",
	month: "long",
	year: "numeric",
	timeZone: "UTC",
});

/** "10 December 2026", in UTC. */
export function formatEmailDate(iso: string): string {
	const ms = Date.parse(iso);
	return Number.isFinite(ms) ? dateFormat.format(new Date(ms)) : iso;
}

export type MembershipEmailSiteUrlProblem = "not_configured" | "invalid" | "insecure";

/**
 * The origin links in membership emails are built on: PUBLIC_SITE_URL and
 * nothing else. These emails are sent from webhooks, whose Host header is
 * whatever reached the server, so the request is never consulted.
 */
export function membershipEmailOrigin(
	publicSiteUrl: string | null,
): { origin: string } | { problem: MembershipEmailSiteUrlProblem } {
	if (!publicSiteUrl) return { problem: "not_configured" };
	const parsed = tryParseHttpUrl(publicSiteUrl);
	if (!parsed || parsed.username || parsed.password || parsed.search || parsed.hash) {
		return { problem: "invalid" };
	}
	if (parsed.protocol !== "https:" && !isLocalHostname(parsed.hostname)) {
		return { problem: "insecure" };
	}
	return { origin: parsed.origin };
}

/**
 * The locale a member email renders in: the locale the reader used when
 * they joined or last signed in (`ReaderRecord.locale`), or the site's
 * default. Never throws: a lookup failure falls back to the site default
 * rather than blocking the email.
 */
async function resolveMemberLocale(
	repositories: EmCashRepositories,
	record: SubscriptionRecord,
	siteDefault: string,
): Promise<string> {
	try {
		if (record.stripeCustomerId) {
			const reader = await repositories.readers.findByStripeCustomerId(record.stripeCustomerId);
			if (reader?.locale) return reader.locale;
		}
		const email = normalizeEmail(record.verifiedCheckoutEmail ?? record.email);
		if (email) {
			const [reader] = await repositories.readers.listByEmailKey(email);
			if (reader?.locale) return reader.locale;
		}
	} catch {
		// A storage hiccup must never block a membership email.
	}
	return siteDefault;
}

function recipientsFor(
	audience: MembershipEmailAudience,
	occurrence: MembershipEmailOccurrence,
	config: EmCashConfig,
): string[] {
	if (audience === "owner") return config.membershipEmails.ownerAddresses;
	const address = normalizeEmail(occurrence.memberEmail);
	return address ? [address] : [];
}

/** The emails that are on and have someone to go to. */
function wanted(
	occurrences: readonly MembershipEmailOccurrence[],
	config: EmCashConfig,
): Array<{ occurrence: MembershipEmailOccurrence; audience: MembershipEmailAudience; kind: MembershipEmailKind }> {
	const out = [];
	for (const occurrence of occurrences) {
		for (const audience of membershipEmailAudiences) {
			const kind: MembershipEmailKind = `${audience}.${occurrence.event}`;
			if (!config.membershipEmails.enabled[kind]) continue;
			if (audience === "owner" && config.membershipEmails.ownerAddresses.length === 0) continue;
			out.push({ occurrence, audience, kind });
		}
	}
	return out;
}

/**
 * Sends the emails the occurrences call for, each at most once. Never
 * throws for a failed send: it is recorded (kind and error name, never the
 * recipient) and logged the same way.
 */
export async function sendMembershipEmails(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	runtime: MembershipEmailRuntime;
	occurrences: readonly MembershipEmailOccurrence[];
	now?: Date;
}): Promise<void> {
	const { repositories, config, runtime } = input;
	// No provider, no send. The status page says so.
	const sender = runtime.sender;
	if (!sender) return;
	const items = wanted(input.occurrences, config);
	if (items.length === 0) return;
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();

	const site = membershipEmailOrigin(config.publicSiteUrl);
	if ("problem" in site) {
		for (const { kind } of items) {
			await repositories.membershipEmails.recordProblem({
				at: nowIso,
				kind,
				reason: `site_url_${site.problem}`,
			});
		}
		runtime.log?.warn(
			"EmDash Memberships did not send membership emails: PUBLIC_SITE_URL must be set to the site's address (https, or http on localhost).",
		);
		return;
	}
	const origin = site.origin;
	const siteName = signInSiteName(runtime.siteName, origin);
	const accountUrl = new URL(config.signInPath, origin).toString();
	const welcomeUrl = config.membershipEmails.welcomePath
		? new URL(config.membershipEmails.welcomePath, origin).toString()
		: null;

	const rules = new Map<string, RuleRecord | null>();
	const ruleFor = async (id: string) => {
		if (!rules.has(id)) rules.set(id, await repositories.rules.get(id));
		return rules.get(id) ?? null;
	};

	for (const { occurrence, audience, kind } of items) {
		const recipients = recipientsFor(audience, occurrence, config);
		if (recipients.length === 0) {
			await repositories.membershipEmails.recordProblem({
				at: nowIso,
				kind,
				reason: "no_member_address",
			});
			continue;
		}
		const { record } = occurrence;
		const locale = audience === "member" ? await resolveMemberLocale(repositories, record, config.readerLocale) : config.readerLocale;
		const template = await repositories.membershipEmails.template(kind, locale);
		// The claim comes first. Exactly one request gets it per occurrence.
		const claimed = await repositories.membershipEmails.claim(
			`${kind}:${occurrence.subscriptionId}:${occurrence.occurrence}`,
			now,
		);
		if (!claimed) continue;

		const rule = await ruleFor(record.ruleId);
		const facts: MembershipEmailFacts = {
			siteName,
			planName: cleanEmailValue(rule?.name, 80) ?? "Membership",
			price: `${formatMoney(record.priceUsd, record.currency ?? "usd")} a ${record.interval}`,
			memberName: cleanEmailValue(occurrence.memberName),
			memberEmail: normalizeEmail(occurrence.memberEmail),
			accountUrl,
			welcomeUrl: occurrence.event === "joined" ? welcomeUrl : null,
			date: formatEmailDate(occurrence.date),
			today: formatEmailDate(nowIso),
			dateHasPassed: Date.parse(occurrence.date) <= now.getTime(),
			canResume: record.status !== "canceled",
			trial: occurrence.trial,
			endReason: occurrence.endReason,
		};
		const built = renderLifecycleEmail(kind, facts, template?.value, undefined, locale);
		const message = audience === "member" ? withEmailSupport(built, siteName, config.supportEmails) : built;
		for (const to of recipients) {
			const memberId = audience === "member" ? await sha256Hex(to) : undefined;
			try {
				await sender.send({ to, ...message });
			} catch (error) {
				const reason = emailErrorName(error);
				runtime.log?.warn(`EmDash Memberships could not send a membership email (${kind}): ${reason}`);
				try {
					await repositories.membershipEmails.recordProblem({ at: nowIso, kind, reason });
					await repositories.membershipEmails.recordDelivery({ at: nowIso, kind, status: "unconfirmed", reason }, memberId);
				} catch {
					// The status page misses one entry.
				}
				continue;
			}
			try {
				await repositories.membershipEmails.recordDelivery({ at: nowIso, kind, status: "accepted" }, memberId);
			} catch {
				runtime.log?.warn("EmDash accepted a membership email but its history could not be saved.");
			}
		}
	}
}

/**
 * Sends after the response when the caller can defer, otherwise now.
 * Whatever goes wrong is caught here: email can never fail the request
 * that changed the membership.
 */
export async function queueMembershipEmails(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	runtime: MembershipEmailRuntime;
	occurrences: readonly MembershipEmailOccurrence[];
	now?: Date;
}): Promise<void> {
	if (input.occurrences.length === 0 || !input.runtime.sender) return;
	const task = async () => {
		try {
			await sendMembershipEmails(input);
		} catch (error) {
			input.runtime.log?.warn(`EmDash Memberships could not send membership emails: ${emailErrorName(error)}`);
		}
	};
	if (input.runtime.defer) {
		try {
			input.runtime.defer(task);
		} catch (error) {
			input.runtime.log?.warn(`EmDash Memberships could not send membership emails: ${emailErrorName(error)}`);
		}
	} else {
		await task();
	}
}
