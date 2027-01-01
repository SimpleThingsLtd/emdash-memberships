import { PluginRouteError, type KVAccess, type PluginContext } from "emdash";
import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { isSameSitePost } from "../http-origin.js";
import { withMemberWrite } from "../member-tools/member-write.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { isPaidFounder } from "../gift-access.js";
import { effectiveGiftExpiry, hasRecurringGiftCoverage } from "./gift-notice-eligibility.js";
import { renderLifecycleEmail } from "../lifecycle-templates.js";
import type { MembershipNoticeKind } from "../membership-email-config.js";
import { cleanEmailValue, escapeEmailHtml, withEmailSupport, type MembershipEmailFacts } from "../membership-email-templates.js";
import { formatMoney } from "../money.js";
import { retrieveStripeSubscription, type StripeSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { membershipOfferPreference, saveMembershipOfferPreference, type LifecycleJob, type LifecycleJobSource } from "../repositories/lifecycle-delivery.js";
import { emailErrorName, type EmailDelivery } from "../repositories/membership-emails.js";
import { sanitizeReturnPath } from "../return-path.js";
import { scheduledImportStop } from "./subscription-access.js";
import type { EmCashConfig, SessionSubject, SubscriptionRecord } from "../types.js";
import { formatEmailDate, membershipEmailOrigin, type MembershipEmailRuntime } from "./membership-emails.js";
import { currentSession } from "./reader-session.js";
import { signInSiteName } from "./sign-in.js";

export { membershipOfferPreference, saveMembershipOfferPreference };

/**
 * The locale a scheduled member email renders in: the reader record tied to
 * this particular subscription (by Stripe customer ID, the same way
 * `resolveMemberLocale` in `membership-emails.ts` does for the ten core
 * events), else the newest reader record for the address, else the site
 * default. The customer-ID lookup matters because one address can hold more
 * than one reader record (decision 18): without it, a reminder about this
 * subscription could pick up the locale last recorded against an unrelated
 * record for the same address. Never throws: a lookup failure falls back to
 * the default.
 */
async function resolveReaderEmailLocale(repositories: EmCashRepositories, email: string, siteDefault: string, stripeCustomerId?: string): Promise<string> {
	try {
		if (stripeCustomerId) {
			const reader = await repositories.readers.findByStripeCustomerId(stripeCustomerId);
			if (reader?.locale) return reader.locale;
		}
		const [reader] = await repositories.readers.listByEmailKey(email);
		if (reader?.locale) return reader.locale;
	} catch {
		// A storage hiccup must never block a membership email.
	}
	return siteDefault;
}

export async function readerOfferPreference(repositories: EmCashRepositories, kv: KVAccess, request: Request, enabled?: boolean) {
	if (enabled !== undefined && (request.method !== "POST" || !isSameSitePost(request))) {
		throw new PluginRouteError("FORBIDDEN", "Change email preferences from your account on this site.", 403);
	}
	const session = await currentSession(repositories, request);
	const emails = new Set((session?.session.subjects ?? []).flatMap((subject) => {
		const email = subject.subjectType === "member" ? emailKeyFromMemberSubjectId(subject.subjectId) : null;
		return email ? [email] : [];
	}));
	const [email] = emails;
	if (emails.size !== 1 || !email) return { available: false, enabled: false };
	if (enabled !== undefined) {
		await withMemberWrite(kv, email, async () => {
			if (!(await currentSession(repositories, request))) throw new PluginRouteError("FORBIDDEN", "Sign in again before changing your email preferences.", 403);
			await saveMembershipOfferPreference(kv, email, enabled);
			const preference = await repositories.membershipEmails.offerConsent(email);
			if (preference) await repositories.memberEvent({ type: "member.consent_changed", email,
				occurrence: "offers/" + email + "/" + preference.generation, at: preference.changedAt });
		});
	}
	return { available: true, ...await membershipOfferPreference(kv, email) };
}

export const LIFECYCLE_EMAIL_TASK = "membership-email-delivery";
const DAY = 86_400_000;
const MINUTE = 60_000;
const RETRY_DELAYS = [5 * MINUTE, 30 * MINUTE, 2 * 60 * MINUTE, 12 * 60 * MINUTE];
const SENDING_LEASE = 15 * MINUTE;
const WIN_BACK_DELAY = 7 * DAY;

interface DeliveryContext {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	runtime: MembershipEmailRuntime;
	now?: Date;
}

export async function ensureLifecycleSchedule(cron: PluginContext["cron"]): Promise<void> {
	if (cron && !(await cron.list()).some((task) => task.name === LIFECYCLE_EMAIL_TASK)) {
		await cron.schedule(LIFECYCLE_EMAIL_TASK, { schedule: "*/5 * * * *" });
	}
}

async function enqueue(input: DeliveryContext, job: LifecycleJob, eventId: string): Promise<void> {
	const id = await sha256Hex(JSON.stringify([job.kind, eventId]));
	const saved = await input.repositories.lifecycleJobs.compareAndSet(id, null, job);
	if (!saved.applied) {
		const existing = await input.repositories.lifecycleJobs.get(id);
		if (existing?.state !== "pending") return;
	}
	await input.runtime.ensureLifecycleSchedule?.();
	if (job.dueAt > (input.now ?? new Date()).toISOString()) return;
	const attempt = () => deliverJob(input, id);
	if (input.runtime.defer) input.runtime.defer(attempt);
	else await attempt();
}

/** The purchaser or team workflow supplies its durable source event ID, bound recipient and local action path. */
export async function queueMembershipNotice(input: DeliveryContext & {
	kind: MembershipNoticeKind;
	eventId: string;
	recipient: string;
	planName: string;
	actionPath?: string;
	personalMessage?: string;
	redeemBy?: string;
	giftId?: string;
	noticeDate?: string;
}): Promise<boolean> {
	if (!input.config.membershipEmails.enabled[input.kind]) return false;
	const recipient = normalizeEmail(input.recipient);
	if (!recipient || !input.eventId.trim() || input.eventId.length > 512) throw new Error("A membership notice needs a valid recipient and source event.");
	if (input.actionPath !== undefined && (input.actionPath.length > 2048 || sanitizeReturnPath(input.actionPath) !== input.actionPath)) {
		throw new Error("A membership notice needs a link on this site.");
	}
	if (input.personalMessage !== undefined && (input.kind !== "member.gift_received" || input.personalMessage.length > 500)) throw new Error("A gift message can contain up to 500 characters.");
	if (input.giftId !== undefined && (!/^gift:[a-f0-9]{64}$/.test(input.giftId) || !(input.kind.startsWith("member.gift_") || input.kind.startsWith("member.founding_")))) throw new Error("Supply the saved gift identifier.");
	const redeemBy = input.redeemBy ? new Date(input.redeemBy) : null;
	const noticeDate = input.noticeDate ? new Date(input.noticeDate) : null;
	if (noticeDate && !Number.isFinite(noticeDate.getTime())) throw new Error("Supply a valid membership notice date.");
	if (redeemBy && !Number.isFinite(redeemBy.getTime())) throw new Error("Supply a valid gift redemption deadline.");
	await enqueue(input, {
		state: "pending", attempts: 0, kind: input.kind, dueAt: (input.now ?? new Date()).toISOString(),
		source: { type: "notice", recipient, planName: cleanEmailValue(input.planName, 80) ?? "Membership",
			actionPath: input.actionPath, personalMessage: cleanEmailValue(input.personalMessage, 500) ?? undefined, redeemBy: redeemBy?.toISOString(), giftId: input.giftId, noticeDate: noticeDate?.toISOString() },
	}, input.eventId);
	return true;
}

function canonicalEmail(record: SubscriptionRecord) {
	return normalizeEmail(record.verifiedCheckoutEmail ?? record.email);
}

function confirmedTrialEnd(snapshot: StripeSubscriptionSnapshot, now: Date) {
	const end = snapshot.trialEndsAt;
	const remaining = end ? Date.parse(end) - now.getTime() : Number.NaN;
	return snapshot.status === "trialing" && !snapshot.cancelAtPeriodEnd && !(snapshot.cancelAt && end && snapshot.cancelAt <= end) &&
		remaining > 0 && remaining <= 3 * DAY + 5 * MINUTE ? end : null;
}

/**
 * Called only after subscription sync confirms this site's purchase and its
 * current Stripe customer.
 */
export async function queueSubscriptionLifecycle(input: DeliveryContext & {
	record: SubscriptionRecord;
	snapshot: StripeSubscriptionSnapshot;
	trialEnding: boolean;
}): Promise<void> {
	const { record, snapshot, config, repositories } = input;
	const email = canonicalEmail(record);
	if (!email || !record.stripeCustomerId || record.stripeCustomerId !== snapshot.customerId) return;
	const now = input.now ?? new Date();
	if (input.trialEnding && config.membershipEmails.enabled["member.trial_ending"]) {
		const date = confirmedTrialEnd(snapshot, now);
		if (date && record.status === "trialing") {
			await enqueue(input, {
				kind: "member.trial_ending", state: "pending", attempts: 0, dueAt: now.toISOString(),
				source: { type: "subscription", id: record.id, emailHash: await sha256Hex(email), date },
			}, JSON.stringify([record.id, date]));
		}
	}
	// Access-ending reminder: switchable, off by default (decision 31's
	// approach to new email). Scheduled `accessEndingDays` before the
	// subscription's own scheduled stop -- never the renewal-retry grace
	// `entitlementStateFor` adds for a subscription still trying to renew
	// (decision 9): a subscription set to cancel at period end will not
	// renew, so no grace belongs in this date. Still live (not yet
	// "canceled") while this fires. No Stripe call: the stop is read from
	// the stored record alone, both now and again, from the stored record
	// alone, when the job is due (below).
	const scheduledStop = record.cancelAtPeriodEnd && record.status !== "canceled"
		? scheduledImportStop(record, record.currentPeriodEnd, record.paidThrough)
		: null;
	if (scheduledStop && config.membershipEmails.enabled["member.access_ending"]) {
		const reminderAt = new Date(Date.parse(scheduledStop) - config.accessEndingDays * DAY);
		await enqueue(input, {
			kind: "member.access_ending", state: "pending", attempts: 0, dueAt: reminderAt.toISOString(),
			source: { type: "subscription", id: record.id, emailHash: await sha256Hex(email), date: scheduledStop },
		}, JSON.stringify(["access_ending", record.id, scheduledStop]));
	}
	if (record.status !== "canceled" || !record.endedAt || !config.membershipEmails.enabled["member.win_back"]) return;
	// Allow independently prepaid time to run out first. The stable Stripe ending identifies a replay.
	const endTime = Math.max(
		Date.parse(record.endedAt),
		...(record.importSource ? [record.paidThrough, record.importPaidThrough].filter((date): date is string => Boolean(date)).map(Date.parse) : []),
	);
	if (!Number.isFinite(endTime) || now.getTime() > endTime + WIN_BACK_DELAY + 30 * DAY) return;
	const consent = await repositories.membershipEmails.offerConsent(email);
	if (!consent?.enabled || Date.parse(consent.changedAt) > endTime) return;
	await enqueue(input, {
		kind: "member.win_back", state: "pending", attempts: 0, dueAt: new Date(endTime + WIN_BACK_DELAY).toISOString(),
		source: { type: "subscription", id: record.id, emailHash: await sha256Hex(email), date: record.endedAt, consentGeneration: consent.generation },
	}, JSON.stringify([record.id, record.endedAt]));
}

async function hasCurrentMembership(repositories: EmCashRepositories, email: string, record: SubscriptionRecord, now: Date) {
	const readers = await repositories.readers.listByEmailKey(email);
	const customers = [...new Set([record.stripeCustomerId, ...readers.map((reader) => reader.stripeCustomerId)].filter((id): id is string => Boolean(id)))];
	const subjects: SessionSubject[] = [
		{ subjectType: "member", subjectId: memberSubjectId(email) },
		...customers.map((id) => ({ subjectType: "user" as const, subjectId: `stripe:${id}` })),
	];
	const [held, subscriptions] = await Promise.all([
		repositories.entitlements.listForSubjects(subjects),
		repositories.subscriptions.listByCustomers(customers),
	]);
	return held.some((item) => item.accessType === "subscription" && isActiveEntitlement(item, now.toISOString())) ||
		subscriptions.some((sub) => ["active", "trialing", "past_due", "paused"].includes(sub.status));
}

type Destination = { recipient: string; recipientName?: string; planName: string; price: string; date: string; actionPath?: string; personalMessage?: string; redeemBy?: string; stripeCustomerId?: string };
type Disposition = { status: "skipped" | "retry"; reason: string };

async function resolveGiftNotice(input: DeliveryContext, job: LifecycleJob, source: Extract<LifecycleJobSource, { type: "notice" }>, now: Date): Promise<Destination | Disposition> {
	const purchase = source.giftId ? await input.repositories.entitlements.get(source.giftId) : null;
	const gift = purchase?.gift;
	const skip: Disposition = { status: "skipped", reason: "gift_changed" };
	if (!purchase || !gift || purchase.status !== "active" || await input.repositories.refunds.isRefunded(purchase.paymentRef)) return skip;
	const nowIso = now.toISOString();
	const buyerNotice = job.kind === "member.gift_bought" || job.kind === "member.gift_redeemed";
	const recipient = normalizeEmail(buyerNotice ? gift.buyer : gift.recipient);
	if (!recipient || recipient !== source.recipient) return skip;
	const readyNotice = job.kind === "member.gift_received" || job.kind === "member.gift_redeem_reminder";
	if (readyNotice && (gift.state !== "ready" || gift.deliveryAt > nowIso || gift.redeemBy <= nowIso)) return skip;
	if (job.kind === "member.gift_bought" && !["ready", "redeemed"].includes(gift.state)) return skip;
	if (!buyerNotice && !readyNotice && gift.state !== "redeemed") return skip;
	if (job.kind === "member.gift_redeemed" && gift.state !== "redeemed") return skip;
	if (job.kind === "member.gift_ending") {
		const expiry = await effectiveGiftExpiry(input.repositories, purchase);
		if (gift.kind !== "gift" || !expiry || expiry !== source.noticeDate || expiry <= nowIso || Date.parse(expiry) - now.getTime() > 5 * DAY) return skip;
	}
	if (job.kind.startsWith("member.founding_")) {
		if (!isPaidFounder(purchase) || !gift.launchAt || !gift.graceUntil) return skip;
		if (job.kind === "member.founding_launch_soon") {
			if (source.noticeDate !== gift.launchAt || nowIso >= gift.launchAt) return skip;
		} else {
			if (source.noticeDate !== gift.graceUntil || nowIso < gift.launchAt) return skip;
			if (job.kind === "member.founding_reminder" && nowIso >= gift.graceUntil) return skip;
			if (job.kind === "member.founding_ended" && nowIso < gift.graceUntil) return skip;
		}
	}
	if ((job.kind === "member.gift_ending" || job.kind === "member.founding_reminder" || job.kind === "member.founding_ended") && await hasRecurringGiftCoverage(input.repositories, recipient, purchase, now)) return { status: "skipped", reason: "membership_current" };
	// Resolve the display name from the retained gift only after checking the
	// recipient. Do not duplicate it in the queued job or its delivery history.
	const recipientName = job.kind === "member.gift_received" ? cleanEmailValue(gift.recipientName) ?? undefined : undefined;
	return { ...source, recipientName, price: formatMoney(purchase.amountUsd, gift.currency), date: source.noticeDate ?? source.redeemBy ?? gift.deliveryAt };
}

async function resolveDestination(input: DeliveryContext, job: LifecycleJob, source: LifecycleJobSource, now: Date): Promise<Destination | Disposition> {
	if (!input.config.membershipEmails.enabled[job.kind]) return { status: "skipped", reason: "notice_disabled" };
	if (source.type === "notice") {
		if (source.giftId) return resolveGiftNotice(input, job, source, now);
		if (job.kind === "member.gift_received" && source.redeemBy && source.redeemBy <= now.toISOString()) return { status: "skipped", reason: "gift_expired" };
		return { ...source, price: "See your account", date: source.noticeDate ?? source.redeemBy ?? now.toISOString() };
	}
	const { repositories, config } = input;
	const record = await repositories.subscriptions.get(source.id);
	const email = record && canonicalEmail(record);
	if (!record || !email || !record.stripeCustomerId || await sha256Hex(email) !== source.emailHash) return { status: "skipped", reason: "member_changed" };
	const rule = await repositories.rules.get(record.ruleId);
	if (job.kind === "member.trial_ending") {
		if (record.status !== "trialing" || record.cancelAtPeriodEnd || source.date <= now.toISOString()) return { status: "skipped", reason: "trial_changed" };
		// A retry can outlive a cancellation or extension that has not reached our webhook yet.
		const fresh = await retrieveStripeSubscription({ config, subscriptionId: source.id });
		if (!fresh.enabled || !fresh.subscription) return { status: "retry", reason: "stripe_unavailable" };
		if (fresh.subscription.id !== source.id || fresh.subscription.customerId !== record.stripeCustomerId ||
			confirmedTrialEnd(fresh.subscription, now) !== source.date) return { status: "skipped", reason: "trial_changed" };
	} else if (job.kind === "member.access_ending") {
		// No Stripe call: resuming or rescheduling only ever reaches this
		// reminder through the stored record a webhook already synced.
		if (!record.cancelAtPeriodEnd || record.status === "canceled") return { status: "skipped", reason: "resumed" };
		const scheduledStop = scheduledImportStop(record, record.currentPeriodEnd, record.paidThrough);
		if (scheduledStop !== source.date) return { status: "skipped", reason: "schedule_changed" };
	} else {
		if (record.status !== "canceled" || record.endedAt !== source.date || await hasCurrentMembership(repositories, email, record, now)) {
			return { status: "skipped", reason: "membership_current" };
		}
		const consent = await repositories.membershipEmails.offerConsent(email);
		if (!consent?.enabled || consent.generation !== source.consentGeneration) return { status: "skipped", reason: "offer_consent_changed" };
	}
	return {
		recipient: email, planName: cleanEmailValue(rule?.name, 80) ?? "Membership", date: source.date,
		price: `${formatMoney(record.priceUsd, record.currency ?? "usd")} a ${record.interval}`,
		stripeCustomerId: record.stripeCustomerId,
	};
}

function knownRefusal(error: unknown): boolean {
	if (!(error instanceof Error)) return false;
	const detail = error as Error & { code?: string; status?: number; statusCode?: number };
	return error.name === "EmailNotConfiguredError" || detail.status === 429 || detail.statusCode === 429 ||
		["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(detail.code ?? "");
}

async function recordOutcome(input: DeliveryContext, id: string, revision: string, job: LifecycleJob, status: EmailDelivery["status"], reason?: string) {
	const now = input.now ?? new Date();
	const delay = RETRY_DELAYS[job.attempts - 1];
	if (status === "retry" && delay === undefined) status = "failed";
	const next: LifecycleJob = status === "retry"
		? { ...job, state: "pending", dueAt: new Date(now.getTime() + delay!).toISOString() }
		: { kind: job.kind, attempts: job.attempts, state: "finished", dueAt: now.toISOString() };
	if ((await input.repositories.lifecycleJobs.compareAndSet(id, revision, next)).applied) {
		const memberId = job.source?.type === "subscription" ? job.source.emailHash
			: job.source?.type === "notice" ? await sha256Hex(job.source.recipient) : undefined;
		await input.repositories.membershipEmails.recordDelivery({ at: now.toISOString(), kind: job.kind, status, ...(reason ? { reason } : {}) }, memberId);
	}
}

async function deliverJob(input: DeliveryContext, id: string): Promise<void> {
	const { repositories, config, runtime } = input;
	const now = input.now ?? new Date();
	const current = await repositories.lifecycleJobs.getVersioned(id);
	if (!current || current.value.state === "finished" || current.value.dueAt > now.toISOString()) return;
	const job = current.value;
	if (job.state === "sending") {
		// EmDash has no transport idempotency key. A crash after provider submission leaves delivery uncertain.
		await recordOutcome(input, id, current.revision, job, "unconfirmed", "provider_outcome_unknown");
		return;
	}
	if (!job.source) return;
	const sending: LifecycleJob = { ...job, attempts: job.attempts + 1, state: "sending", dueAt: new Date(now.getTime() + SENDING_LEASE).toISOString() };
	const claim = await repositories.lifecycleJobs.compareAndSet(id, current.revision, sending);
	if (!claim.applied) return;
	let outcome: EmailDelivery["status"] = "accepted";
	let reason: string | undefined;
	let submitted = false;
	try {
		const site = membershipEmailOrigin(config.publicSiteUrl);
		const destination = await resolveDestination(input, job, job.source, now);
		if ("status" in destination) {
			outcome = destination.status;
			reason = destination.reason;
		} else if ("problem" in site || !runtime.sender) {
			outcome = "retry";
			reason = "problem" in site ? `site_url_${site.problem}` : "no_email_provider";
		} else {
			const siteName = signInSiteName(runtime.siteName, site.origin);
			// Only the translated scheduled kinds need the reader's own
			// locale (an extra storage read); gift, team and founding notices
			// render in English regardless, so looking it up for them would
			// cost a read for nothing.
			const translatable =
				job.kind === "member.trial_ending" ||
				job.kind === "member.win_back" ||
				job.kind === "member.access_ending" ||
				job.kind === "member.plan_approved";
			const locale = translatable
				? await resolveReaderEmailLocale(repositories, destination.recipient, config.readerLocale, destination.stripeCustomerId)
				: config.readerLocale;
			const template = await repositories.membershipEmails.template(job.kind, locale);
			const facts: MembershipEmailFacts = {
				siteName, planName: destination.planName, price: destination.price, date: formatEmailDate(destination.date),
				accountUrl: new URL(config.signInPath, site.origin).href, today: formatEmailDate(now.toISOString()),
				welcomeUrl: null, memberName: null, memberEmail: null, dateHasPassed: false, trial: job.kind === "member.trial_ending", endReason: null,
			};
			const action = destination.actionPath ? new URL(destination.actionPath, site.origin).href : undefined;
			const built = renderLifecycleEmail(job.kind, facts, template?.value, action, locale);
			if (destination.recipientName) {
				const greeting = "Hi " + destination.recipientName + ",";
				built.text = greeting + "\n\n" + built.text;
				built.html = "<p>" + escapeEmailHtml(greeting) + "</p>\n" + built.html;
			}
			if (destination.redeemBy) {
				const deadline = "Redeem by " + formatEmailDate(destination.redeemBy) + ".";
				built.text += "\n\n" + deadline;
				built.html += "\n<p>" + escapeEmailHtml(deadline) + "</p>";
			}
			if (destination.personalMessage) {
				built.text += "\n\nMessage from the gift sender:\n" + destination.personalMessage;
				built.html += "\n<p>Message from the gift sender</p><blockquote>" + escapeEmailHtml(destination.personalMessage) + "</blockquote>";
			}
			const message = withEmailSupport(built, siteName, config.supportEmails);
			submitted = true;
			await runtime.sender.send({ to: destination.recipient, ...message });
		}
	} catch (error) {
		outcome = !submitted || knownRefusal(error) ? "retry" : "unconfirmed";
		reason = emailErrorName(error);
	}
	await recordOutcome(input, id, claim.revision, sending, outcome, reason);
}

/** Bound each scheduler pass. Pending rows have a due-date index and completed rows retain only their deduplication marker. */
export async function runLifecycleDeliveries(input: Omit<DeliveryContext, "config"> & {
	config: EmCashConfig | (() => Promise<EmCashConfig>);
	limit?: number;
}): Promise<void> {
	const now = input.now ?? new Date();
	const due = await input.repositories.lifecycleJobs.query({
		where: { state: { in: ["pending", "sending"] }, dueAt: { lte: now.toISOString() } },
		orderBy: { dueAt: "asc" }, limit: input.limit ?? 10,
	});
	if (!due.items.length) return;
	const context = { ...input, config: typeof input.config === "function" ? await input.config() : input.config };
	for (const { id } of due.items) {
		try {
			await deliverJob(context, id);
		} catch (error) {
			input.runtime.log?.warn(`Membership email processing could not finish (${emailErrorName(error)}).`);
		}
	}
}
