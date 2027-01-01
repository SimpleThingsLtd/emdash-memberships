import { acceptsPrice } from "../payments/stripe-prices.js";
import { oneTimeOfferCatalogue, publishedOffers } from "../offers/public.js";
import {
	DAY_PASS_CONTENT_ID,
	SUBSCRIPTION_PAYMENT_REF_PREFIX,
	type AccessDecision,
	type AccessContent,
	type CookieInstruction,
	type EmCashConfig,
	type DecisionEntitlement,
	type EntitlementRecord,
	type MeterWindowEntry,
	type ReadPublishedAccessFields,
	type RuleRecord,
	type SessionRecord,
	type ViewerIdentity,
} from "../types.js";
import { teamEntitlements } from "./teams.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { isActiveEntitlement, matchActiveEntitlements } from "../repositories/entitlements.js";
import {
	getX402Availability,
	hasX402PaymentHeader,
	settleX402Payment,
} from "../payments/x402.js";
import { getStripeSecretKeyConfigurationError } from "../payments/stripe.js";
import { contentIdFor } from "../content-locator.js";
import { requestUsesSecureTransport } from "../http-origin.js";
import { getCurrencyConfigurationError } from "../money.js";
import { isSubscriptionRule, subscriptionOffers } from "../subscription-plans.js";
import { isPlanRule, toMembershipPlan } from "./membership-status.js";
import { publicAccess, dripEligible, lockedRedirect } from "../access-rules.js";
import { protectionPlans } from "./protection-plan.js";
import { emailKeyFromMemberSubjectId } from "../email.js";
import { capabilitiesFromEntitlements } from "./named-capabilities.js";
import { ensureConfiguredRules } from "./plan-seeding.js";
import {
	currentSession,
	expandVerifiedSessionSubjects,
	grantSessionSubject,
	readerCookie,
	readerIdFrom,
} from "./reader-session.js";

function accessTypeForRule(rule: RuleRecord): EntitlementRecord["accessType"] {
	if (rule.model === "day-pass") return "pass_24h";
	return "single";
}

function expiryForRule(rule: RuleRecord, now: Date): string | null {
	if (rule.model === "day-pass") {
		return new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString();
	}
	if (rule.model === "per-article-expiring") {
		const ttlHours = rule.ttlHours ?? 24;
		return new Date(now.getTime() + ttlHours * 60 * 60 * 1000).toISOString();
	}
	return null;
}

/** Who is reading: the anonymous reader cookie plus every subject the session holds. */
async function resolveViewerIdentity(
	repositories: EmCashRepositories,
	request: Request,
	secureCookies: boolean,
	now: Date,
): Promise<ViewerIdentity> {
	const existingReaderId = readerIdFrom(request);
	const readerId = existingReaderId ?? crypto.randomUUID();
	const session = (await currentSession(repositories, request, now))?.session ?? null;

	return {
		readerId,
		session,
		subjects: await expandVerifiedSessionSubjects(repositories, session?.subjects ?? []),
		newReaderCookie: existingReaderId ? null : readerCookie(readerId, secureCookies),
	};
}

/** The reader's own entries (array order irrelevant) plus `other`'s, one row per `contentId`, earliest `seenAt` kept. */
function mergeMeterEntries(entries: MeterWindowEntry[], other: MeterWindowEntry[]): MeterWindowEntry[] {
	if (!other.length) return entries;
	const byContentId = new Map(entries.map((entry) => [entry.contentId, entry]));
	for (const entry of other) {
		const existing = byContentId.get(entry.contentId);
		if (!existing || entry.seenAt < existing.seenAt) byContentId.set(entry.contentId, entry);
	}
	return [...byContentId.values()];
}

/**
 * How far back a reader's cookie-counted reads are still trusted as theirs
 * when folding them into their email-keyed allowance. A read counted
 * moments before the reader clicks their sign-in link is almost certainly
 * theirs, so it still carries over. A read counted longer ago is left out
 * of the merge: on a shared or previously-borrowed browser, an old cookie
 * count may belong to whoever used that browser earlier, not to whoever
 * happens to sign in on it next, so it must not be folded into a
 * different person's permanent, email-keyed count. See
 * docs/MEMBERSHIPS_0_7_CONTENT.md.
 */
const VERIFIED_READER_CARRYOVER_WINDOW_MS = 15 * 60 * 1000;

/**
 * A verified reader's key into the meter when `rule.meterByVerifiedReader`
 * is on: the proved email of the newest `member` subject in the session, if
 * any. Reads nothing new — the session is already loaded for the request —
 * so this costs no extra query either way.
 */
function verifiedMeterKey(rule: RuleRecord, viewer: ViewerIdentity | null): string | null {
	if (!rule.meterByVerifiedReader || !viewer?.session) return null;
	for (const subject of viewer.session.subjects) {
		const emailKey = subject.subjectType === "member" ? emailKeyFromMemberSubjectId(subject.subjectId) : null;
		if (emailKey) return `member:${emailKey}`;
	}
	return null;
}

async function hasMeteredAllowance(input: {
	repositories: EmCashRepositories;
	rule: RuleRecord;
	readerId: string;
	verifiedReaderId: string | null;
	content: AccessContent;
	nowIso: string;
}): Promise<boolean> {
	const scopeKey = `${input.rule.scopeType}:${input.rule.scopeKey}`;
	const windowDays = input.rule.windowDays ?? 30;
	const cutoff = new Date(Date.parse(input.nowIso) - windowDays * 24 * 60 * 60 * 1000).toISOString();
	const fresh = (entries: MeterWindowEntry[]) => entries.filter((entry) => entry.seenAt >= cutoff);

	const cookieEntries = fresh(await input.repositories.meter.get(scopeKey, input.readerId));
	// Only cookie reads recent enough to trust as this verified reader's own
	// are folded into their email-keyed allowance; see
	// VERIFIED_READER_CARRYOVER_WINDOW_MS. Once folded in, both keys are kept
	// in sync: signing out again still sees every trusted read counted while
	// signed in, so toggling sign-in cannot refresh the allowance.
	const carryOverCutoff = Date.parse(input.nowIso) - VERIFIED_READER_CARRYOVER_WINDOW_MS;
	const trustedCookieEntries = input.verifiedReaderId
		? cookieEntries.filter((entry) => Date.parse(entry.seenAt) >= carryOverCutoff)
		: cookieEntries;
	const freshEntries = input.verifiedReaderId
		? mergeMeterEntries(fresh(await input.repositories.meter.get(scopeKey, input.verifiedReaderId)), trustedCookieEntries)
		: trustedCookieEntries;
	const seenSet = new Set(freshEntries.map((entry) => entry.contentId));

	async function persist(entries: MeterWindowEntry[]): Promise<void> {
		await input.repositories.meter.save(scopeKey, input.readerId, entries);
		if (input.verifiedReaderId) await input.repositories.meter.save(scopeKey, input.verifiedReaderId, entries);
	}

	if (seenSet.has(input.content.contentId)) {
		await persist(freshEntries);
		return true;
	}

	const freeCount = input.rule.freeCount ?? 3;
	if (seenSet.size < freeCount) {
		freshEntries.push({ contentId: input.content.contentId, seenAt: input.nowIso });
		await persist(freshEntries);
		return true;
	}

	await persist(freshEntries);
	return false;
}

async function createEntitlementFromX402(input: {
	repositories: EmCashRepositories;
	content: AccessContent;
	rule: RuleRecord;
	settlement: Awaited<ReturnType<typeof settleX402Payment>>;
	request: Request;
	secureCookies: boolean;
}): Promise<{ entitlement: EntitlementRecord; cookies: CookieInstruction[] }> {
	const now = new Date();
	const expiresAt = expiryForRule(input.rule, now);
	const paymentRef = input.settlement.paymentRef!;
	const creation = await input.repositories.entitlements.createOnceForPayment({
			subjectType: "wallet",
			subjectId: input.settlement.payerWallet!,
			contentId: input.rule.model === "day-pass" ? DAY_PASS_CONTENT_ID : input.content.contentId,
			ruleScopeType: input.rule.scopeType,
			ruleScopeKey: input.rule.scopeKey,
			ruleModel: input.rule.model,
			accessType: accessTypeForRule(input.rule),
			source: "x402",
			status: "active",
			amountUsd: input.settlement.amountUsd,
			paymentRef,
			createdAt: now.toISOString(),
			expiresAt,
		});
	const entitlement = creation.record;
	await input.repositories.memberEvent({ type: "purchase.completed", resource: entitlement.id, occurrence: entitlement.paymentRef, at: entitlement.createdAt });

	if (creation.created) {
		await input.repositories.analytics.record({
			type: "x402_settled",
			contentId: input.content.contentId,
			method: "x402",
			amountUsd: input.settlement.amountUsd,
			metadata: {
				contentTitle: input.content.title,
				paymentRef: input.settlement.paymentRef,
				ruleScopeType: input.rule.scopeType,
				ruleScopeKey: input.rule.scopeKey,
				ruleModel: input.rule.model,
			},
		});
		await input.repositories.readers.recordPurchase({
			email: null,
			stripeCustomerId: null,
			wallet: input.settlement.payerWallet ?? null,
			amountUsd: input.settlement.amountUsd,
		});
	}

	// The wallet joins whatever this browser already holds, so a card
	// purchase made earlier stays readable.
	const cookie = await grantSessionSubject({
		repositories: input.repositories,
		request: input.request,
		subject: { subjectType: "wallet", subjectId: input.settlement.payerWallet! },
		secureCookies: input.secureCookies,
		now,
	});

	return { entitlement, cookies: [cookie] };
}

/**
 * The entitlement as it appears in an access decision. The public access
 * route returns the decision to the browser, so this is built field by
 * field and holds only what says why the reader got in. The stored record
 * also holds the Stripe customer or email it belongs to, the payment
 * reference, the owner's note on a grant and the date terms were agreed,
 * and none of those may leave the server.
 */
function forDecision(entitlement: EntitlementRecord): DecisionEntitlement {
	return {
		accessType: entitlement.accessType,
		source: entitlement.source,
		status: entitlement.status,
		expiresAt: entitlement.expiresAt,
		ruleScopeType: entitlement.ruleScopeType,
		ruleScopeKey: entitlement.ruleScopeKey,
	};
}

/** Free-signup dates are recorded when the email link is redeemed. */
export async function verifiedSignupDate(repositories: EmCashRepositories, emails: string[]): Promise<string | undefined> {
	const readers = (await Promise.all(emails.map(email => repositories.readers.listByEmailKey(email)))).flat();
	return readers.filter(reader => reader.id.startsWith("free:")).map(reader => reader.createdAt).sort()[0];
}

async function readerRequirement(input: {
	repositories: EmCashRepositories; rule: RuleRecord; viewer: ViewerIdentity | null; now: Date;
	simulatedEntitlements?: readonly EntitlementRecord[]; simulatedMember?: { freeJoinedAt?: string };
}): Promise<"signed_in" | "capability" | "sign_in_required" | "capability_required" | "drip"> {
	const { repositories, rule, now } = input;
	const verified = input.viewer?.session?.subjects.filter(subject =>
		subject.subjectType === "member" && emailKeyFromMemberSubjectId(subject.subjectId)) ?? [];
	if (!verified.length && !input.simulatedMember) return "sign_in_required";
	if (rule.requirement?.kind === "signed_in") return "signed_in";
	if (rule.requirement?.kind !== "capability") return "capability_required";
	const name = rule.requirement.name;
	const defaults = await repositories.rules.freeCapabilities();
	if (!rule.dripDays && defaults.includes(name)) return "capability";
	const subjects = await expandVerifiedSessionSubjects(repositories, verified);
	const held = input.simulatedEntitlements ?? [
		...await repositories.entitlements.listForSubjects(subjects),
		...await teamEntitlements(repositories, subjects, now.toISOString()),
	];
	const names = await capabilitiesFromEntitlements(repositories, held, now, defaults);
	if (!names.includes(name)) return "capability_required";
	if (!rule.dripDays) return "capability";
	const joinedBy = now.getTime() - rule.dripDays * 86_400_000;
	if (defaults.includes(name)) {
		const joined = input.simulatedMember ? input.simulatedMember.freeJoinedAt :
			await verifiedSignupDate(repositories, verified.map(subject => emailKeyFromMemberSubjectId(subject.subjectId)!));
		if (joined && Date.parse(joined) <= joinedBy) return "capability";
	}
	const mature = await capabilitiesFromEntitlements(repositories, held, now, [], joinedBy);
	return mature.includes(name) ? "capability" : "drip";
}

export async function resolveAccess(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	content: AccessContent;
	request: Request;
	requestKind: "browser" | "programmatic";
	readFields?: ReadPublishedAccessFields;
	/** Editor-only fixtures. A simulation never settles payments, meters reads or records views. */
	simulatedEntitlements?: readonly EntitlementRecord[];
	/** Present for an editor/operator simulation of a verified mailbox. Never read from the access route's input. */
	simulatedMember?: { freeJoinedAt?: string };
	now?: Date;
}): Promise<AccessDecision> {
	// The content ID decides which entitlement is created and matched, so it
	// must be the one the collection and slug name. Callers pass content the
	// server loaded; this refuses anything else outright.
	if (input.content.contentId !== contentIdFor(input.content.collection, input.content.slug)) {
		throw new Error("EmDash Memberships refused an access check whose content ID does not match its entry.");
	}
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	await ensureConfiguredRules({ repositories: input.repositories, config: input.config, nowIso, requireReady: true });
	const secureCookies = requestUsesSecureTransport(input.request);

	const viewer = input.simulatedEntitlements ? null : await resolveViewerIdentity(
		input.repositories, input.request, secureCookies, now,
	);
	const cookies = viewer?.newReaderCookie ? [viewer.newReaderCookie] : [];
	// Entry rules take precedence over paths, then terms, collection and site.
	// At the term level every matching plan can open the entry. A direct
	// entry rule with no match on this exact content ID falls back to a
	// sibling translation's direct rule (see `ContentTranslationContext`).
	const rulesOnScope = await input.repositories.rules.resolveScopeForContent(
		input.content.collection,
		input.content.contentId,
		input.content.terms,
		input.content.url,
		{ entryId: input.content.entryId, translationGroup: input.content.translationGroup },
	);
	const open = await publicAccess(rulesOnScope, now, input.readFields);
	if (open) {
		return { allowed: true, reason: open.reason, rule: open.rule, entitlement: null, cookies, headers: {} };
	}
	const rule = rulesOnScope[0] ?? null;
	if (rule && (rule.requirement || rule.model === "reader-access")) {
		const reason = await readerRequirement({ ...input, rule, viewer, now });
		if (reason === "signed_in" || reason === "capability") {
			return { allowed: true, reason, rule, entitlement: null, cookies, headers: {} };
		}
		if (viewer) await recordPaywallView(input.repositories, input.content, rule);
		return { allowed: false, reason, rule, cookies, redirectTo: lockedRedirect(rule, input.content.url),
			stripeEnabled: false, x402Enabled: false, plans: [], currency: input.config.currency };
	}
	const selectedPlans = rule?.requiredPlanId ? await protectionPlans(input.repositories, rulesOnScope) : [];
	// A membership renews, and x402 pays once. Charging a wallet a month's
	// price for one read would be wrong, so membership rules are card-only.
	const x402Availability =
		rule && isSubscriptionRule(rule)
			? {
					enabled: false,
					reason:
						"memberships are sold by card. x402 access to member content is not available yet.",
				}
			: getX402Availability({
					config: input.config,
					request: input.request,
				});

	if (!rule) {
		return {
			allowed: true,
			reason: "unprotected",
			rule: null,
			entitlement: null,
			cookies,
			headers: {},
		};
	}

	if (input.simulatedEntitlements || viewer?.subjects.length) {
		// Everything the session's subjects hold, in one paged query. An exact
		// purchase of this entry wins over a membership or pass that covers it.
		// When this rule is a direct entry rule inherited from a sibling
		// translation, a purchase recorded on the translation that owns the
		// rule (held under the rule's own scope key) also counts as exact here.
		const match = {
			nowIso,
			contentId: input.content.contentId,
			collection: input.content.collection,
			...(rule.scopeType === "content" && rule.scopeKey !== input.content.contentId
				? { alsoContentId: rule.scopeKey }
				: {}),
		};
		const drip = rule.dripDays ?? 0;
		const borrowed = input.simulatedEntitlements ? [] : await teamEntitlements(input.repositories, viewer!.subjects, nowIso);
		const held = input.simulatedEntitlements ?? (drip > 0 || rule.requiredPlanId || borrowed.length
			? [...await input.repositories.entitlements.listForSubjects(viewer!.subjects), ...borrowed] : undefined);
		const eligible = held && drip > 0 ? await eligibleEntitlementsForDrip({
			repositories: input.repositories, held, contentId: match.contentId, days: drip, now,
			verifiedSubjects: viewer?.session?.subjects.filter((subject) => subject.subjectType === "member") ?? [],
			simulated: input.simulatedEntitlements !== undefined,
		}) : held;
		const { exact, wildcard } = rule.requiredPlanId
			? await matchSelectedPlans(input.repositories, selectedPlans, match,
				eligible ?? [])
			: eligible
				? matchActiveEntitlements(eligible, match)
				: await input.repositories.entitlements.findActiveForSubjects({ ...match, subjects: viewer!.subjects });
		if (exact) {
			return {
				allowed: true,
				reason: "entitlement_exact",
				rule,
				entitlement: forDecision(exact),
				cookies,
				headers: {},
			};
		}
		if (wildcard) {
			return {
				allowed: true,
				reason:
					wildcard.accessType === "subscription"
						? "entitlement_subscription"
						: "entitlement_day_pass",
				rule,
				entitlement: forDecision(wildcard),
				cookies,
				headers: {},
			};
		}
	}

	const walletPaymentsAvailable = viewer && !rule.dripDays && x402Availability.enabled;
	const paymentPresented = walletPaymentsAvailable && hasX402PaymentHeader(input.request);
	if (paymentPresented) {
		const settlement = await settleX402Payment({
			request: input.request,
			config: input.config,
			content: input.content,
			rule,
		});
		if (settlement.ok && settlement.payerWallet && settlement.paymentRef) {
			const created = await input.repositories.paymentHistory.whileRetained(settlement.paymentRef, () => createEntitlementFromX402({
				repositories: input.repositories,
				content: input.content,
				rule,
				settlement,
				request: input.request,
				secureCookies,
			}));
			if (created) return {
				allowed: true,
				reason: "x402_payment",
				rule,
				entitlement: forDecision(created.entitlement),
				cookies: [...cookies, ...created.cookies],
				headers: settlement.paymentResponseHeader
					? { "PAYMENT-RESPONSE": settlement.paymentResponseHeader }
					: {},
			};
		}
		if (settlement.paymentRequired && settlement.paymentRequiredHeader) {
			return {
				allowed: false,
				reason: "payment_required",
				rule,
				cookies,
				paymentRequired: settlement.paymentRequired,
				paymentRequiredHeader: settlement.paymentRequiredHeader,
				message: settlement.errorMessage ?? "Payment required",
			};
		}
	}

	if (!rule.dripDays && rule.model === "metered-free") {
		const allowed = viewer ? await hasMeteredAllowance({
			repositories: input.repositories,
			rule,
			readerId: viewer.readerId,
			verifiedReaderId: verifiedMeterKey(rule, viewer),
			content: input.content,
			nowIso,
		}) : (rule.freeCount ?? input.config.defaultFreeCount) > 0;
		if (allowed) {
			return {
				allowed: true,
				reason: "metered_free",
				rule,
				entitlement: null,
				cookies,
				headers: {},
			};
		}
	}

	if (walletPaymentsAvailable && input.requestKind === "programmatic" && !paymentPresented) {
		await input.repositories.analytics.record({
			type: "x402_payment_required",
			contentId: input.content.contentId,
			method: "x402",
			amountUsd: rule.priceUsd,
			metadata: {
				contentTitle: input.content.title,
				ruleScopeType: rule.scopeType,
				ruleScopeKey: rule.scopeKey,
				ruleModel: rule.model,
			},
		});

		const settlement = await settleX402Payment({
			request: input.request,
			config: input.config,
			content: input.content,
			rule,
		});
		if (settlement.paymentRequired && settlement.paymentRequiredHeader) {
			return {
				allowed: false,
				reason: "payment_required",
				rule,
				cookies,
				paymentRequired: settlement.paymentRequired,
				paymentRequiredHeader: settlement.paymentRequiredHeader,
				message: settlement.errorMessage ?? "Payment required",
			};
		}
	}

	if (viewer) await recordPaywallView(input.repositories, input.content, rule);

	const oneTime = acceptsPrice(rule, "one_time") && !rule.dripDays
		? (await oneTimeOfferCatalogue(input.repositories.offers, input.config))(rule.id, "one_time") : null;
	const offers = rule.requiredPlanId ? selectedPlans : isPlanRule(rule) ? rulesOnScope.filter(isPlanRule) : [];
	const plans = await publishedOffers(input.repositories.offers, input.config, offers.map(plan => toMembershipPlan(plan, input.config.currency)));
	return {
		allowed: false,
		reason: "preview",
		rule,
		redirectTo: lockedRedirect(rule, input.content.url),
		cookies,
		x402Enabled: !rule.dripDays && x402Availability.enabled,
		x402DisabledReason: x402Availability.reason,
		// Card checkout would refuse an unsupported currency, so do not offer it.
		stripeEnabled:
			input.config.checkoutEnabled !== false &&
			(!rule.dripDays || isSubscriptionRule(rule)) &&
			!rule.retiredStripeIntervals?.includes("one_time") &&
			(!rule.requiredPlanId || plans.length > 0) &&
			(!isSubscriptionRule(rule) || plans.length > 0 || subscriptionOffers(rule).length > 0) &&
			getStripeSecretKeyConfigurationError(input.config.stripeSecretKey) === null &&
			getCurrencyConfigurationError(input.config) === null,
		currency: input.config.currency,
		...(oneTime?.managed ? { oneTimeOffer: { promotionCodes: oneTime.promotionCodes, availability: oneTime.availability } } : {}),
		plans,
	};
}

function recordPaywallView(repositories: EmCashRepositories, content: AccessContent, rule: RuleRecord) {
	return repositories.analytics.record({
		type: "paywall_viewed", contentId: content.contentId, method: null, amountUsd: rule.priceUsd,
		metadata: { contentTitle: content.title, ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey, ruleModel: rule.model },
	});
}

/** Existing exact purchases keep access. Covering memberships must belong to a
 * verified mailbox and be old enough. Renewals retain the subscription join date. */
async function eligibleEntitlementsForDrip(input: {
	repositories: EmCashRepositories;
	held: readonly EntitlementRecord[];
	contentId: string;
	days: number;
	now: Date;
	verifiedSubjects: SessionRecord["subjects"];
	simulated: boolean;
}): Promise<EntitlementRecord[]> {
	const verified = input.simulated ? [] : await expandVerifiedSessionSubjects(input.repositories, input.verifiedSubjects);
	const keys = new Set(verified.map((subject) => `${subject.subjectType}:\u0000${subject.subjectId}`));
	const memberships = input.held.filter((item) =>
		item.accessType === "subscription" &&
		(input.simulated || keys.has(`${item.subjectType}:\u0000${item.subjectId}`)));
	const subscriptionId = (item: EntitlementRecord) =>
		item.source === "stripe" && item.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX)
			? item.paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length) : null;
	const ids = memberships.flatMap((item) => {
		const id = subscriptionId(item);
		return id ? [id] : [];
	});
	const subscriptions = await input.repositories.subscriptions.getMany(ids);
	const eligible = new Set(memberships.filter((item) => {
		const subscription = subscriptions.get(subscriptionId(item) ?? "");
		return dripEligible(item, input.days, input.now, subscription?.membershipJoinedAt ?? subscription?.createdAt ?? item.gift?.redeemedAt);
	}).map((item) => item.id));
	return input.held.filter((item) => item.contentId === input.contentId || eligible.has(item.id));
}

async function matchSelectedPlans(
	repositories: EmCashRepositories,
	plans: readonly RuleRecord[],
	match: { nowIso: string; contentId: string; collection: string },
	held: readonly EntitlementRecord[],
) {
	const existing = matchActiveEntitlements(held, match);
	if (existing.exact || existing.wildcard || plans.length === 0) return existing;

	const selectedIds = new Set(plans.map((plan) => plan.id));
	const stripeSubscriptions = held.filter((item) =>
		item.contentId === "*" && item.accessType === "subscription" && item.source === "stripe" &&
		(item.ruleScopeType === "site" || item.ruleScopeType === "collection") &&
		isActiveEntitlement(item, match.nowIso) && item.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX),
	);
	const subscriptionId = (item: EntitlementRecord) =>
		item.paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length);
	const subscriptions = await repositories.subscriptions.getMany(stripeSubscriptions.map(subscriptionId));
	return matchActiveEntitlements(held, match, (item) => {
		if (item.source === "grant" || item.gift) return selectedIds.has(item.ruleId ?? "");
		return item.source === "stripe" && item.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX) &&
			selectedIds.has(subscriptions.get(subscriptionId(item))?.ruleId ?? "");
	});
}
