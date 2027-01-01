import { eraseEventProfiles } from "./outbox.js";
import { planMemberIds } from "./events.js";
import { PluginRouteError, type KVAccess } from "emdash";
import { normalizeEmail } from "../email.js";
import { classifyStripeSecretKeyMode, getStripeClient } from "../payments/stripe.js";
import { inspectPendingSubscriptionCheckout, retrieveImportStripeAccount } from "../payments/stripe-subscriptions.js";
import { sha256Hex } from "../rate-limit.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { saveMembershipOfferPreference, type LifecycleJob } from "../repositories/lifecycle-delivery.js";
import { importWithdrawal } from "../services/mailchimp.js";
import { countsAsPriorSubscription } from "../services/subscription-access.js";
import { subscriptionPaymentRef } from "../services/subscriptions.js";
import { eraseConfirmedBillingChanges } from "../services/retention.js";
import type { EmCashConfig, EntitlementRecord } from "../types.js";
import type { MemberToolsContext } from "./context.js";
import { journalKey, withMemberWrite } from "./member-write.js";
import { accountRecords } from "./operator.js";
import { registerViewKey } from "./register-view.js";
import { eraseBatchRecipient } from "./bulk-grants.js";
import { eraseAnswers } from "./profile.js";
import { eraseTeamIdentity } from "../services/teams.js";
import { locateOfferSession, closeOneTimeAttempt } from "../offers/one-time-sale.js";
import { eraseGiftRecord, retireGiftAttempts } from "./gift-records.js";
import { revokeMemberSessions } from "./session-revocation.js";

const terminal = new Set(["canceled", "incomplete_expired"]);
const blocked = (message: string): never => { throw new PluginRouteError("CONFLICT", message, 409); };

// Moved to session-revocation.js, which has far fewer dependencies, so the
// subscription sync's sign-out decision can call it without pulling in the
// rest of member-tools. Re-exported so existing imports from this module
// keep working.
export { revokeMemberSessions };

interface Erasure {
	subjects: string[]; customers: string[]; readers: string[]; entitlements: string[]; subscriptions: string[];
	attempts: string[]; claims: string[]; teams: string[]; gifts: string[]; teamSeatIds: string[];
	/** Plan applications ("plans on request"), pending or decided. See `services/membership-requests.ts`. */
	membershipRequests: string[];
}

async function retireMemberEmails(repos: EmCashRepositories, email: string, memberId: string, target: Erasure) {
	const now = new Date().toISOString();
	const keptGifts = await repos.entitlements.getMany(target.gifts);
	function change(job: LifecycleJob) {
		const source = job.source;
		if (!source) return null;
		if (source.type === "subscription") return source.emailHash === memberId || target.subscriptions.includes(source.id) ? "retire" : null;
		if (normalizeEmail(source.recipient) === email) return "retire";
		if (!source.giftId || !target.gifts.includes(source.giftId)) return null;
		if (!keptGifts.has(source.giftId)) return "retire";
		return source.personalMessage ? "removeMessage" : null;
	}
	let cursor: string | undefined;
	for (;;) {
		const page = await repos.lifecycleJobs.query({ where: { state: { in: ["pending", "sending"] } }, cursor, limit: 100 });
		let retiredInPage = false;
		for (const { id, data } of page.items) {
			if (!change(data)) continue;
			const current = await repos.lifecycleJobs.getVersioned(id);
			if (!current) continue;
			const job = current.value;
			const action = change(job);
			if (!action) continue;
			if (job.state === "sending" && job.dueAt > now) blocked("An email is being delivered. Retry erasure after it finishes.");
			const updated: LifecycleJob = action === "removeMessage" && job.source?.type === "notice"
				? { ...job, source: { ...job.source, personalMessage: undefined } }
				: { kind: job.kind, attempts: job.attempts, dueAt: now, state: "finished" };
			if (!(await repos.lifecycleJobs.compareAndSet(id, current.revision, updated)).applied) blocked("Email delivery changed. Retry erasure.");
			retiredInPage = true;
		}
		if (retiredInPage) continue;
		if (!page.cursor) break;
		cursor = page.cursor;
	}
}

async function reconcileOneTimeErasure(repos: EmCashRepositories, config: EmCashConfig, attempt: CheckoutAttempt,
	entitlements: EntitlementRecord[], gifts: EntitlementRecord[]) {
	const giftId = attempt.params.metadata?.emdash_gift;
	if (typeof giftId === "string") {
		const gift = gifts.find(record => record.id === giftId);
		if ((gift?.gift && gift.gift.state !== "pending") || await repos.paymentHistory.isErased(giftId)) return;
	}
	if (attempt.oneTimeClosed || attempt.state === "preparing") {
		await closeOneTimeAttempt(repos, attempt);
		return;
	}
	const now = new Date();
	if (!attempt.sessionId && (attempt.params.expires_at ?? 0) * 1000 > now.getTime()) {
		blocked("Reconcile the unfinished one-time Checkout before erasing the account.");
	}
	const stripe = getStripeClient(config);
	if (!stripe || classifyStripeSecretKeyMode(config.stripeSecretKey) !== attempt.processorMode ||
		(await stripe.accounts.retrieve()).id !== attempt.oneTime!.accountId) {
		return blocked("Reconnect the original Stripe account and mode to reconcile this one-time Checkout.");
	}
	const session = await locateOfferSession(stripe, attempt, now);
	if (!session || session.status === "expired") {
		await closeOneTimeAttempt(repos, attempt);
		return;
	}
	const intent = typeof session.payment_intent === "string" ? session.payment_intent : session.payment_intent?.id;
	const ref = "stripe:" + (intent ?? session.id);
	if (session.status === "complete" && session.payment_status !== "unpaid" && !giftId &&
		(entitlements.some(record => record.paymentRef === ref) || await repos.paymentHistory.isErased(ref))) return;
	blocked("Reconcile the open or unrecorded one-time Checkout before erasing the account.");
}

async function verifiedErasure(ctx: MemberToolsContext, repos: EmCashRepositories, config: EmCashConfig, email: string, prior: Erasure | null): Promise<Erasure> {
	const records = await accountRecords(repos, email);
	if (records.sharedWallet || records.subscriptions.some((s) => !terminal.has(s.status) || s.canceledPaymentNeedsReview ||
		[s.email, s.verifiedCheckoutEmail].some((address) => address && normalizeEmail(address) !== email))) {
		blocked("Resolve ongoing billing or disputed account ownership before erasure.");
	}
	for (const customer of new Set([...records.customers, ...(prior?.customers ?? [])])) {
		const owners = await repos.readers.listByStripeCustomerId(customer);
		const links = owners.flatMap((r) => r.csvStripeAccount ? [r.csvStripeAccount] : []);
		if (links.length) {
			const account = await retrieveImportStripeAccount(config);
			if (!account || links.some((link) => link.id !== account.id || link.mode !== account.mode)) {
				blocked("Reconnect the Stripe account and mode used to link this member.");
			}
		}
		if (owners.some((r) => r.email && normalizeEmail(r.email) !== email)) blocked("Resolve the conflicting customer identity before erasing.");
		const stripe = getStripeClient(config);
		if (!stripe) return blocked("Reconnect Stripe so ongoing billing can be checked before erasure.");
		for await (const sub of stripe.subscriptions.list({ customer, status: "all", limit: 100 })) {
			if (!terminal.has(sub.status)) blocked("End or move this customer’s ongoing Stripe subscriptions before erasure.");
		}
	}
	let cursor: string | undefined;
	do {
		const page = await ctx.storage.import_chunks.query({ cursor, limit: 10 });
		if (page.items.some(({ data }) => data.items.some((r) => normalizeEmail(r.email) === email))) {
			blocked("Delete the retained RCP upload from Import before erasing this member.");
		}
		cursor = page.cursor;
	} while (cursor);
	const attempts: string[] = [], claims: string[] = [];
	const knownSubscriptions = new Set([...records.subscriptions.map((sub) => sub.id), ...(prior?.subscriptions ?? [])]);
	const keys = await Promise.all(["test:", "live:"].map((prefix) => sha256Hex(prefix + email)));
	for (const { key, value } of await ctx.kv.list("checkout:sale:")) {
		const a = value as CheckoutAttempt;
		if (a.oneTime) {
			// Managed offers keep the verified mailbox in their frozen server-created parameters.
			if (normalizeEmail(a.params.customer_email) !== email) continue;
			await reconcileOneTimeErasure(repos, config, a, records.entitlements, records.gifts);
		} else if (!a.identityKeys?.some((k) => keys.includes(k))) {
			continue;
		} else if (a.state !== "superseded") {
			if (!a.sessionId) return blocked("Reconcile the unfinished checkout before erasing this member.");
			const sale = await inspectPendingSubscriptionCheckout({ config, sessionId: a.sessionId });
			if (sale.status === "open" || !sale.status || (sale.status === "complete" && (!sale.subscriptionId || !knownSubscriptions.has(sale.subscriptionId)))) {
				blocked("Reconcile the open or unrecorded checkout before erasing this member.");
			}
		}
		attempts.push(key);
		for (const alias of a.identityKeys) {
			const claimKey = "checkout:identity:" + alias, claim = await ctx.kv.get<{ attemptId: string }>(claimKey);
			if (claim?.attemptId === a.id) claims.push(claimKey);
		}
	}
	return { customers: records.customers, subjects: records.subjects, readers: records.readers.map((r) => r.id),
		entitlements: records.entitlements.map((r) => r.id), subscriptions: records.subscriptions.map((r) => r.id),
		teams: records.teams.map(team => team.id), gifts: records.gifts.map(gift => gift.id), attempts, claims,
		membershipRequests: await repos.membershipRequests.listIdsForEmail(email),
		teamSeatIds: await planMemberIds([...records.entitlements.flatMap(e => e.complimentaryTeam?.members ?? []),
			...records.subscriptions.flatMap(s => s.team?.members ?? [])]) };
}

export async function eraseMember(ctx: MemberToolsContext, repos: EmCashRepositories, config: EmCashConfig, email: string, actor: string, operation: string) {
	const memberId = await sha256Hex(email), key = journalKey(memberId);
	return withMemberWrite(ctx.kv, email, async () => {
		const prior = await ctx.kv.get<Erasure & { operation?: string }>(key);
		const receiptKey = "member-tools:erase-operation:" + await sha256Hex(memberId + "/" + operation);
		const requested = await ctx.kv.get<string>(receiptKey) ?? operation;
		const completed = async (id: string) => ctx.storage.member_events.get(await sha256Hex("member.erased/" + memberId + "/" + id));
		if (await completed(requested)) {
			if (prior?.operation === requested) await ctx.kv.delete(key);
			return;
		}
		const original = prior?.operation ?? requested;
		if (original !== requested) {
			// A second operator can finish an interrupted erase. Both command IDs refer to the same receipt.
			await ctx.kv.set(receiptKey, original);
			if (await completed(original)) { await ctx.kv.delete(key); return; }
		}
		const fresh = await verifiedErasure(ctx, repos, config, email, prior);
		if (!prior && !fresh.readers.length && !fresh.entitlements.length && !fresh.subscriptions.length && !fresh.teams.length && !fresh.gifts.length && !fresh.attempts.length && !fresh.membershipRequests.length) {
			throw new PluginRouteError("NOT_FOUND", "Member not found.", 404);
		}
		// If execution stopped after a reader or billing row was removed, the journal retains the
		// original ownership graph until the remaining deletes have completed.
		const merged = <K extends keyof Erasure>(field: K) => [...new Set([...(prior?.[field] ?? []), ...fresh[field]])];
		const target: Erasure = { subjects: merged("subjects"), customers: merged("customers"), readers: merged("readers"),
			subscriptions: merged("subscriptions"), entitlements: merged("entitlements"), claims: merged("claims"), attempts: merged("attempts"),
			teams: merged("teams"), gifts: merged("gifts"), teamSeatIds: merged("teamSeatIds"), membershipRequests: merged("membershipRequests") };
		await repos.refreshMemberPlans(email, { baseline: true });
		await ctx.kv.set(key, { ...target, operation: original });
		const erasedAt = new Date().toISOString();
		await ctx.kv.set("member-tools:erased-before:" + memberId, erasedAt);
		if (target.teams.length) await eraseTeamIdentity(repos, email, target.teams);
		for (const id of target.gifts) await eraseGiftRecord(ctx, repos, config, id, email);
		await retireGiftAttempts(ctx.kv, new Set(target.gifts));
		await retireMemberEmails(repos, email, memberId, target);
		await saveMembershipOfferPreference(ctx.kv, email, false);
		for (const id of target.subscriptions) {
			await eraseConfirmedBillingChanges(repos, ctx.kv, id);
			await repos.paymentHistory.erase(subscriptionPaymentRef(id), async () => {
				const sub = await ctx.storage.subscriptions.getVersioned(id);
				if (!sub) return;
				if (!terminal.has(sub.value.status) || sub.value.canceledPaymentNeedsReview) blocked("Billing changed during erasure. Reconcile it and retry.");
				if (countsAsPriorSubscription(sub.value)) await repos.paymentHistory.rememberPriorSubscription(email);
				if (!(await ctx.storage.subscriptions.compareAndDelete(id, sub.revision)).applied) blocked("Billing changed during erasure. Reconcile it and retry.");
			});
		}
		const entitlements = await ctx.storage.entitlements.getMany(target.entitlements);
		for (const record of entitlements.values()) {
			if (record.source === "stripe" || record.source === "x402") {
				await repos.paymentHistory.erase(record.paymentRef, () => ctx.storage.entitlements.delete(record.id));
			}
		}
		await revokeMemberSessions(ctx.kv, email, target.subjects);
		const attemptKeys = new Set(target.attempts);
		for (const key of target.claims) {
			const claim = await ctx.kv.getVersioned<{ attemptId: string }>(key);
			if (claim && attemptKeys.has("checkout:sale:" + claim.value.attemptId)) await ctx.kv.compareAndDelete(key, claim.revision);
		}
		for (const key of attemptKeys) {
			const attempt = await ctx.kv.get<CheckoutAttempt>(key);
			if (attempt?.oneTime && attempt.sessionId) {
				const sessionId = attempt.sessionId;
				await repos.paymentHistory.erase("checkout:" + sessionId, async () => {
					await ctx.kv.delete("offers:session:" + sessionId);
					await ctx.kv.delete(key);
				});
			} else {
				await ctx.kv.delete(key);
			}
		}
		await ctx.storage.entitlements.deleteMany([...entitlements.values()].filter((e) => e.source === "grant").map((e) => e.id));
		await ctx.storage.readers.deleteMany(target.readers);
		// Plan applications hold the applicant's email and any profile answers
		// given (member-tools/profile.ts), pending or decided; nothing else
		// reads them once decided (the admin page lists only the pending
		// queue), so erasure removes the rows outright rather than anonymising
		// them in place.
		if (target.membershipRequests.length) await ctx.storage.membership_requests.deleteMany(target.membershipRequests);
		for (;;) {
			const notes = await ctx.storage.member_notes.query({ where: { memberId }, limit: 100 });
			if (!notes.items.length) break;
			await ctx.storage.member_notes.deleteMany(notes.items.map((n) => n.id));
		}
		await eraseBatchRecipient(ctx.storage.member_grant_batches, email);
		await repos.membershipEmails.clearMemberHistory(memberId, erasedAt);
		await eraseAnswers(ctx.kv, email);
		await eraseEventProfiles(ctx.storage, memberId);
		await importWithdrawal(ctx.kv, email, true);
		await repos.refreshMemberPlans(email, { erased: true });
		// Discard the key after removing the sources. A concurrent build with the previous key also becomes unreadable.
		await ctx.kv.delete(registerViewKey);
		await repos.memberEvent({ type: "member.erased", email, actor, occurrence: memberId + "/" + original, planDependents: target.teamSeatIds });
		await ctx.kv.delete(key);
	}, true);
}
