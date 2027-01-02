import { publishedOffers } from "../offers/public.js";
import { founderBadgePaymentStatus, hasFounderBadge } from "../gift-access.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { teamEntitlements } from "./teams.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { compareRulesByAge } from "../repositories/rules.js";
import { isFreePlanRule, isMembershipRule, subscriptionOffers } from "../subscription-plans.js";
import { isLiveGrant } from "./grants.js";
import { emailKeyFromMemberSubjectId } from "../email.js";
import { sessionSubjects } from "./reader-session.js";
import { billingMembershipKey, sessionBillingRecords } from "./billing-memberships.js";
import {
	SUBSCRIPTION_PAYMENT_REF_PREFIX,
	type EmCashConfig,
	type EntitlementRecord,
	type MembershipPlan,
	type MembershipRouteOutput,
	type MembershipSummary,
	type RuleRecord,
	type RuleScopeType,
	type SubscriptionRecord,
} from "../types.js";

/** Records written before currencies existed were all charged in US dollars. */
const LEGACY_SUBSCRIPTION_CURRENCY = "usd";

/** Only site and collection memberships can be bought from a page that is not an entry. */
export function isPlanRule(
	rule: RuleRecord,
): rule is RuleRecord & { scopeType: "site" | "collection" } {
	return (
		!rule.requiredPlanId &&
		isMembershipRule(rule) &&
		(rule.scopeType === "site" || rule.scopeType === "collection")
	);
}

/**
 * The public face of a plan rule. Built field by field so that anything
 * added to stored rules later does not reach the browser by accident.
 */
export function toMembershipPlan(rule: RuleRecord, currency: string): MembershipPlan {
	return {
		ruleId: rule.id,
		...(rule.teamSeatsMax ? { teamSeatsMax: rule.teamSeatsMax } : {}),
		name: rule.name ?? null,
		description: rule.description ?? null,
		scopeType: rule.scopeType,
		scopeKey: rule.scopeKey,
		offers: subscriptionOffers(rule).map((offer) => ({
			interval: offer.interval,
			price: offer.priceUsd,
		})),
		trialDays:
			typeof rule.trialDays === "number" && rule.trialDays > 0 ? Math.floor(rule.trialDays) : null,
		currency,
		kind: isFreePlanRule(rule) ? "free" : "paid",
		requiresApproval: rule.requiresApproval === true,
	};
}

const SCOPE_ORDER = { site: 0, collection: 1 };

/**
 * Every membership a reader can buy from a plan button: site-wide plans
 * first, then by collection, then oldest first within a scope (the order
 * the gate uses, decision 27).
 */
export async function listMembershipPlans(input: {
	repositories: EmCashRepositories;
	config: Pick<EmCashConfig, "currency"> &
		Partial<Pick<EmCashConfig, "stripeSecretKey" | "stripeAllowPromotionCodes">>;
}): Promise<MembershipPlan[]> {
	const [subscriptionRules, freeRules] = await Promise.all([
		input.repositories.rules.listByModel("subscription"),
		input.repositories.rules.listByModel("free"),
	]);
	const rules = [...subscriptionRules, ...freeRules];
	const plans = rules
		.filter(isPlanRule)
		.sort(
			(left, right) =>
				SCOPE_ORDER[left.scopeType] - SCOPE_ORDER[right.scopeType] ||
				left.scopeKey.localeCompare(right.scopeKey) ||
				compareRulesByAge(left, right),
		)
		.map((rule) => toMembershipPlan(rule, input.config.currency));
	return publishedOffers(input.repositories.offers, input.config, plans);
}

function isLiveEntitlement(entitlement: EntitlementRecord, nowIso: string): boolean {
	return (
		entitlement.subjectType !== "email" &&
		entitlement.accessType === "subscription" &&
		entitlement.status === "active" &&
		entitlement.expiresAt !== null &&
		entitlement.expiresAt > nowIso &&
		entitlement.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX)
	);
}

/**
 * The reader-facing view of one subscription. Built field by field: the
 * stored record holds the subscriber's email and Stripe IDs, and none of
 * those may leave the server.
 */
function toMembershipSummary(
	record: SubscriptionRecord,
	name: string | null,
	teamSeat = false,
): MembershipSummary {
	return {
		ruleId: record.ruleId,
		...(record.team ? { teamSeat, teamSeats: record.team.seats } : {}),
		name,
		scopeType: record.ruleScopeType,
		scopeKey: record.ruleScopeKey,
		status: record.status,
		interval: record.interval,
		price: record.priceUsd,
		currency: record.currency ?? LEGACY_SUBSCRIPTION_CURRENCY,
		paidThrough: record.paidThrough,
		cancelAtPeriodEnd: record.cancelAtPeriodEnd,
		granted: false,
	};
}

/**
 * The reader-facing view of an owner grant. Nothing is billed, so there is
 * no interval or price; `paidThrough` is the grant's end date, or null when
 * it has none. The address it is held by is not included.
 */
function toGrantedMembershipSummary(
	entitlement: EntitlementRecord,
	ruleId: string,
	currency: string,
	name: string | null,
	canLeave: boolean,
): MembershipSummary {
	return {
		ruleId,
		name,
		scopeType: entitlement.ruleScopeType ?? "site",
		scopeKey: entitlement.ruleScopeKey ?? "default",
		status: "active",
		interval: null,
		price: null,
		currency,
		paidThrough: entitlement.expiresAt,
		cancelAtPeriodEnd: false,
		granted: entitlement.source === "grant" && !entitlement.gift,
		...(canLeave ? { canLeave: true } : {}),
		...(entitlement.borrowedTeamSeats ? { teamSeat: true, teamSeats: entitlement.borrowedTeamSeats } : {}),
		...(entitlement.gift ? { oneTimeKind: entitlement.gift.kind } : {}),
	};
}

/**
 * A free plan the reader joined themselves (not an admin hand-grant, a gift,
 * complimentary time or a team seat): `grantMembership` records that with
 * no acting admin. It is the only kind of grant a reader can leave on their
 * own, from the account page.
 */
function isSelfJoinedFreePlan(entitlement: EntitlementRecord, rule: RuleRecord | undefined): boolean {
	return (
		rule?.model === "free" &&
		entitlement.source === "grant" &&
		!entitlement.gift &&
		!entitlement.compTime &&
		!entitlement.complimentaryTeam &&
		!entitlement.importBatchId &&
		(entitlement.grantedBy ?? null) === null
	);
}

/**
 * The live memberships of the reader holding the EmDash Memberships session cookie on
 * this request. Only entitlements held by that session's own subjects (its
 * Stripe customers and wallets) are read, so no other reader's membership
 * can be returned. A membership is live while its entitlement is active and
 * unexpired, which already allows for the grace period after a failed
 * renewal. A live owner grant held by the session's proved address
 * (`member:<emailKey>`) is a membership too, marked `granted: true`.
 *
 * `signedIn` is true when the cookie points at a live session holding at
 * least one subject, whether or not it holds a membership. It says nothing
 * about who the reader is.
 */
export async function getMembershipStatus(input: {
	repositories: EmCashRepositories;
	request: Request;
	now?: Date;
	/** The site's currency, reported on granted memberships. */
	currency?: string;
}): Promise<MembershipRouteOutput> {
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	const subjects = await sessionSubjects(input.repositories, input.request, now);
	const billingRecords = await sessionBillingRecords(input.repositories, subjects);

	// Everything the session's subjects hold, in one paged query, grouped by
	// subject in the session's order and newest first within each. Only
	// entitlements whose subject type and ID are both the session's come back.
	const entitlements = [
		...(await input.repositories.entitlements.listForSubjects(subjects)),
		...(await teamEntitlements(input.repositories, subjects, nowIso)),
	];
	const subscriptionIds: string[] = [];
	const seen = new Set<string>();
	// Where each membership goes in the list, so the order is the entitlements' order.
	const order: Array<{ grant: EntitlementRecord; ruleId: string } | { subscriptionId: string }> =
		[];
	for (const entitlement of entitlements) {
		if (
			isLiveGrant(entitlement, nowIso) ||
			(entitlement.gift?.state === "redeemed" && isActiveEntitlement(entitlement, nowIso))
		) {
			const ruleId = entitlement.ruleId;
			if (!ruleId || seen.has(entitlement.gift ? entitlement.id : `grant:${ruleId}`)) continue;
			seen.add(entitlement.gift ? entitlement.id : `grant:${ruleId}`);
			order.push({ grant: entitlement, ruleId });
			continue;
		}
		if (!isLiveEntitlement(entitlement, nowIso)) continue;
		const subscriptionId = entitlement.paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length);
		if (seen.has(subscriptionId)) continue;
		seen.add(subscriptionId);
		subscriptionIds.push(subscriptionId);
		order.push({ subscriptionId });
	}
	// The subscription records behind the live memberships, in one query per 50.
	const records = await input.repositories.subscriptions.getMany(subscriptionIds);
	// The plans' current names, in one query per 50 rules, only when there is
	// a membership to name. A deleted rule leaves the name null.
	const ruleIds = order
		.map((entry) =>
			"grant" in entry ? entry.ruleId : (records.get(entry.subscriptionId)?.ruleId ?? null),
		)
		.filter((ruleId): ruleId is string => ruleId !== null);
	ruleIds.push(...billingRecords.map((record) => record.ruleId));
	const rules: Map<string, RuleRecord> =
		ruleIds.length > 0 ? await input.repositories.rules.getMany(ruleIds) : new Map();
	const nameOf = (ruleId: string) => rules.get(ruleId)?.name ?? null;
	const memberships: MembershipSummary[] = [];
	for (const entry of order) {
		if ("grant" in entry) {
			memberships.push(
				toGrantedMembershipSummary(
					entry.grant,
					entry.ruleId,
					input.currency ?? LEGACY_SUBSCRIPTION_CURRENCY,
					nameOf(entry.ruleId),
					isSelfJoinedFreePlan(entry.grant, rules.get(entry.ruleId)),
				),
			);
			continue;
		}
		const record = records.get(entry.subscriptionId);
		if (record)
			memberships.push(
				toMembershipSummary(
					record,
					nameOf(record.ruleId),
					Boolean(record.team && !billingRecords.some((billing) => billing.id === record.id)),
				),
			);
	}
	const accessibleSubscriptions = new Set(subscriptionIds);
	const billingMemberships = await Promise.all(
		billingRecords.map(async (record) => ({
			...toMembershipSummary(record, nameOf(record.ruleId)),
			membershipKey: await billingMembershipKey(record.id),
			hasAccess: accessibleSubscriptions.has(record.id),
		})),
	);
	const badgeRecords = entitlements.filter(hasFounderBadge);
	const foundingBadges = [
		...new Map(
			badgeRecords.map((record) => [
				record.gift!.offerId,
				{
					offerId: record.gift!.offerId,
					name: record.gift!.name,
					earnedAt: record.gift!.redeemedAt ?? record.createdAt,
					paymentStatus: founderBadgePaymentStatus(record),
				},
			]),
		).values(),
	];
	const memberEmails = [
		...new Set(
			subjects.flatMap((subject) =>
				subject.subjectType === "member" ? [emailKeyFromMemberSubjectId(subject.subjectId)] : [],
			).filter((email): email is string => email !== null),
		),
	];
	const approvedRuleIds = memberEmails.length === 1 && memberEmails[0]
		? await input.repositories.membershipRequests.listApprovedForEmail(memberEmails[0])
		: [];
	const pendingRequests = memberEmails.length
		? [
				...new Set(
					(
						await Promise.all(
							memberEmails.map((email) => input.repositories.membershipRequests.listPendingForEmail(email)),
						)
					).flat(),
				),
			]
		: [];
	return {
		isMember: memberships.length > 0,
		signedIn: subjects.length > 0,
		memberships,
		billingMemberships,
		pendingRequests,
		...(approvedRuleIds.length ? { approvedRuleIds } : {}),
		...(foundingBadges.length ? { foundingBadges } : {}),
	};
}

/**
 * Whether any of these memberships covers a scope. A site membership covers
 * everything. A collection membership covers that collection and every
 * entry in it (content IDs are `<collection>/<slug>`). A content membership
 * covers exactly that entry.
 */
export function coversScope(
	memberships: ReadonlyArray<Pick<MembershipSummary, "scopeType" | "scopeKey">>,
	target: { scopeType: RuleScopeType; scopeKey: string },
): boolean {
	const targetCollection =
		target.scopeType === "collection"
			? target.scopeKey
			: target.scopeType === "content" && target.scopeKey.indexOf("/") > 0
				? target.scopeKey.slice(0, target.scopeKey.indexOf("/"))
				: null;
	return memberships.some((membership) => {
		switch (membership.scopeType) {
			case "site":
				return true;
			case "collection":
				return targetCollection !== null && membership.scopeKey === targetCollection;
			case "content":
				return target.scopeType === "content" && membership.scopeKey === target.scopeKey;
			default:
				return false;
		}
	});
}
