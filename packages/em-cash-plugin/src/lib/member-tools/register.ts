import { emailKeyFromMemberSubjectId, normalizeEmail } from "../email.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { hasFounderBadge, isPaidFounder, stackGiftEntitlements } from "../gift-access.js";
import { createRepositories } from "../repositories/index.js";
import type { MemberToolsContext } from "./context.js";
import { pageRegister, type RegisterEntry } from "./register-view.js";
import { entitlementStateFor } from "../services/subscription-access.js";
import { activePaidTeamEntitlement } from "../services/teams.js";
import { SUBSCRIPTION_PAYMENT_REF_PREFIX, type EntitlementRecord, type ReaderRecord, type SubscriptionRecord } from "../types.js";

export const registerFilters = ["all", "paid", "free", "founder", "complimentary", "gift", "team", "former", "trial", "access", "no_access"] as const;
export type RegisterFilter = typeof registerFilters[number];
export type AccessKind = "paid" | "complimentary" | "gift" | "team" | "trial" | "subscription";

export interface RegisterAccount {
	email: string;
	joined: string | null;
	/** Earliest evidenced membership join, independent of local first-seen dates. */
	confirmedJoinedAt: string | null;
	hasPaidTeamSeat: boolean;
	access: Set<AccessKind>;
	plans: Set<string>;
	customers: Set<string>;
	billing: Set<string>;
	founder: boolean;
	previouslyPaid: boolean;
}

export interface RegisterMember {
	member_id: string;
	email: string;
	/** Earliest stored association, preserved for existing register consumers. */
	joined: string | null;
	confirmed_joined_at: string | null;
	access: AccessKind[];
	plans: string[];
	customers: string[];
	billing: string[];
	founder: boolean;
	former: boolean;
}

export interface RegisterQuery {
	view?: string;
	exactEmail?: boolean;
	register: RegisterFilter;
	q: string;
	cursor?: string;
	limit: number;
	earlyOnly?: boolean;
	memberId?: string;
}

function addAccess(account: RegisterAccount, kind: AccessKind, plan?: string | null) {
	account.access.add(kind);
	if (plan) account.plans.add(plan);
}

export function matchesRegisterFilter(account: RegisterAccount, filter: RegisterFilter) {
	switch (filter) {
		case "all": return true;
		case "founder": return account.founder;
		case "access": return account.access.size > 0;
		case "no_access": return !account.access.size;
		case "free": return !account.access.size && !account.previouslyPaid;
		case "former": return account.previouslyPaid && !account.access.has("paid");
		default: return account.access.has(filter);
	}
}

/** Operator reporting only. Group stored identities by mailbox without changing a reader or creating a session. */
export function classifyRegisterMembers(readers: readonly ReaderRecord[], subscriptions: readonly SubscriptionRecord[],
	records: readonly EntitlementRecord[], now = new Date()): RegisterAccount[] {
	const at = now.toISOString();
	const accounts = new Map<string, RegisterAccount>();
	const undatedImports = new Map<string, number>();
	function confirmJoin(account: RegisterAccount, value?: string | null) {
		const time = value ? Date.parse(value) : NaN;
		if (!Number.isFinite(time) || time > now.getTime()) return;
		const date = new Date(time).toISOString();
		if (!account.confirmedJoinedAt || date < account.confirmedJoinedAt) account.confirmedJoinedAt = date;
	}
	function importedWithoutDate(account: RegisterAccount, importedAt: string) {
		const time = Date.parse(importedAt);
		if (Number.isFinite(time)) undatedImports.set(account.email, Math.min(time, undatedImports.get(account.email) ?? Infinity));
	}
	function accountFor(address: unknown, joined?: string | null) {
		const email = normalizeEmail(address);
		if (!email) return null;
		let account = accounts.get(email);
		if (!account) {
			account = { email, joined: null, confirmedJoinedAt: null, hasPaidTeamSeat: false, access: new Set(), plans: new Set(), customers: new Set(), billing: new Set(), founder: false, previouslyPaid: false };
			accounts.set(email, account);
		}
		if (joined && (!account.joined || joined < account.joined)) account.joined = joined;
		return account;
	}
	// An ambiguous legacy customer never supplies a fallback address for someone else's invoice.
	const customers = new Map<string, string | null>();
	for (const reader of readers) {
		const account = accountFor(reader.email, reader.createdAt);
		if (!account) continue;
		// Native signup and gift redemption create free:<hash> only after confirmation.
		// A Stripe customer link or a purchase profile alone does not date a membership.
		if (reader.id.startsWith("free:") && !reader.importedAt) confirmJoin(account, reader.createdAt);
		if (reader.membershipJoinedAt) confirmJoin(account, reader.membershipJoinedAt);
		else if (reader.importedAt || reader.csvStripeAccount) importedWithoutDate(account, reader.importedAt ?? reader.createdAt);
		const id = reader.stripeCustomerId;
		if (!id) continue;
		account.customers.add(id);
		customers.set(id, customers.has(id) && customers.get(id) !== account.email ? null : account.email);
	}
	const subscriptionsByRef = new Map<string, SubscriptionRecord>();
	const payments = new Map(records.filter(e => e.source === "stripe" && e.accessType === "subscription").map(e => [e.paymentRef, e]));
	function seats(roster: { members: string[]; seats: number; memberJoinedAt?: Record<string, string> },
		plan: string, active: boolean, source: "paid" | "complimentary") {
		for (const [i, address] of roster.members.entries()) {
			const joinedAt = roster.memberJoinedAt?.[address];
			const account = accountFor(address, joinedAt);
			if (!account) continue;
			confirmJoin(account, joinedAt);
			if (!active || i >= roster.seats - 1) continue;
			addAccess(account, "team", plan);
			if (source === "complimentary") addAccess(account, "complimentary", plan);
			else account.hasPaidTeamSeat = true;
		}
	}
	for (const sub of subscriptions) {
		const ref = SUBSCRIPTION_PAYMENT_REF_PREFIX + sub.id;
		subscriptionsByRef.set(ref, sub);
		const stored = sub.stripeCustomerId ? customers.get(sub.stripeCustomerId) : undefined;
		const account = accountFor(sub.verifiedCheckoutEmail ?? stored ?? sub.email, sub.membershipJoinedAt ?? sub.createdAt);
		const payment = payments.get(ref);
		if (sub.team && normalizeEmail(sub.verifiedCheckoutEmail)) {
			seats(sub.team, sub.ruleId, !!activePaidTeamEntitlement(sub, payment, at), "paid");
		}
		if (!account) continue;
		// Abandoned, unconfirmed Checkout cannot create a join just by creating a Stripe subscription.
		if (sub.firstPaidAt || sub.paidThrough || sub.trialStartedAt || sub.importPaidThrough) {
			if (sub.membershipJoinedAt) confirmJoin(account, sub.membershipJoinedAt);
			else if (sub.importSource) importedWithoutDate(account, sub.importedAt ?? sub.createdAt);
			else confirmJoin(account, sub.trialStartedAt ?? sub.firstPaidAt ?? sub.createdAt);
		}
		if (sub.stripeCustomerId) account.customers.add(sub.stripeCustomerId);
		account.billing.add(sub.billingPaused ? "paused" : sub.status);
		// RCP can verify a prepaid period independently of the current Stripe invoice or billing state.
		const importedPaidThrough = sub.importSource === "restrict-content-pro" && sub.status !== "trialing" &&
			sub.priceUsd > 0 ? sub.importPaidThrough : null;
		const everPaid = Boolean(sub.firstPaidAt || importedPaidThrough ||
			(sub.firstPaidAt === undefined && sub.status !== "trialing" && sub.priceUsd > 0 && sub.paidThrough));
		account.previouslyPaid ||= everPaid;
		// Use the stored right, including revocations and grace. Early installations may have only the billing row.
		const period = entitlementStateFor({ record: sub, graceDays: 0, now });
		const current = payment ? isActiveEntitlement(payment, at) : period.status === "active" && period.expiresAt > at;
		if (!current) continue;
		const paidPeriod = Boolean(sub.paidThrough && sub.paidThrough > at);
		const prepaid = Boolean(importedPaidThrough && importedPaidThrough > at) ||
			(sub.importSource === "restrict-content-pro" && sub.status === "canceled" && paidPeriod);
		const paid = everPaid && (prepaid || (!sub.billingPaused && ["active", "past_due"].includes(sub.status) && paidPeriod));
		addAccess(account, paid ? "paid" : sub.status === "trialing" ? "trial" : "subscription", sub.ruleId);
	}
	for (const record of stackGiftEntitlements(records)) {
		if (record.accessType !== "subscription" || subscriptionsByRef.has(record.paymentRef)) continue;
		const owner = emailKeyFromMemberSubjectId(record.subjectId) ?? (record.subjectType === "user" && record.subjectId.startsWith("stripe:") ? customers.get(record.subjectId.slice(7)) : null);
		const originalStart = record.startsAt && record.startsAt < record.createdAt ? record.startsAt : record.createdAt;
		const account = accountFor(owner, record.gift?.redeemedAt ?? originalStart);
		if (!account) continue;
		const live = isActiveEntitlement(record, at);
		if (record.complimentaryTeam && record.teamManaged && record.ruleId) {
			seats(record.complimentaryTeam, record.ruleId, live, "complimentary");
		}
		const founder = isPaidFounder(record);
		account.founder ||= hasFounderBadge(record);
		const selfPaid = record.source === "stripe" && (!record.gift || founder || normalizeEmail(record.gift.buyer) === account.email) && record.amountUsd > 0;
		if (record.gift?.state === "redeemed") confirmJoin(account, record.gift.redeemedAt);
		else if (selfPaid && !record.gift && !record.importedAt) confirmJoin(account, record.createdAt);
		account.previouslyPaid ||= selfPaid && (!record.gift || record.gift.state === "redeemed");
		if (!live || (record.gift && record.gift.state !== "redeemed")) continue;
		if (selfPaid) addAccess(account, "paid", record.ruleId);
		else if (record.gift?.kind === "gift") addAccess(account, "gift", record.ruleId);
		else if (record.source === "grant") addAccess(account, "complimentary", record.ruleId);
	}
	// An imported member known to predate a later signup or purchase did not join on that later day.
	for (const [email, seen] of undatedImports) {
		const account = accounts.get(email)!;
		if (account.confirmedJoinedAt && Date.parse(account.confirmedJoinedAt) >= seen) account.confirmedJoinedAt = null;
	}
	return [...accounts.values()];
}

export async function registerPage(ctx: Pick<MemberToolsContext, "storage" | "kv">, input: RegisterQuery, now = new Date()) {
	return pageRegister(ctx, input, async () => {
		const repos = createRepositories(ctx);
		const [readers, subscriptions, records] = await Promise.all([
			repos.readers.listAll(), repos.subscriptions.listAll(), repos.entitlements.listAll(),
		]);
		const accounts = classifyRegisterMembers(readers, subscriptions, records, now)
			.sort((a, b) => a.email < b.email ? -1 : a.email > b.email ? 1 : 0);
		return accounts.map((account): RegisterEntry => ({
			member: { email: account.email, joined: account.joined, confirmed_joined_at: account.confirmedJoinedAt,
				access: [...account.access].sort(), plans: [...account.plans].sort(), customers: [...account.customers].sort(),
				billing: [...account.billing].sort(), founder: account.founder, former: matchesRegisterFilter(account, "former") },
			filters: registerFilters.filter(filter => matchesRegisterFilter(account, filter)),
		}));
	});
}
