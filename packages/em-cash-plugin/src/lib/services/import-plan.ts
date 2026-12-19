import { normalizeEmail } from "../email.js";
import { getCurrencyConfigurationError } from "../money.js";
import type {
	ImportAction,
	ImportItem,
	ImportJobRecord,
	ImportLevelSummary,
	ImportReason,
	ImportRowReview,
	ImportRestrictionSummary,
	StoredImportAction,
} from "../repositories/imports.js";
import type { EmCashConfig, RuleRecord } from "../types.js";
import {
	decimalValue,
	STRIPE_CUSTOMER_ID_PATTERN,
	STRIPE_GATEWAYS,
	STRIPE_SUBSCRIPTION_ID_PATTERN,
	type RcpExport,
	type RcpLevel,
	type RcpMembership,
} from "./import-format.js";
import { isPlanRule } from "./membership-status.js";
import { importAccessExpiry, scheduledImportStop } from "./subscription-access.js";

/*
 * The importer's planner. Pure: no storage and no Stripe. It decides what
 * each membership in the file would become, and what the preview shows the
 * owner before anything changes.
 */

/** The mapping value for a level the owner chose not to import. */
export const DO_NOT_IMPORT = "skip";
/** Block Kit returns this ID with the form that the publisher actually saw. */
export const IMPORT_APPROVAL_FORM = "import-approval-v2";

export function isAdoptionReview(review: ImportRowReview | undefined): boolean {
	return review?.access === "paid" || review?.access === "trial" || review?.access === "prepaid" || review?.access === "tracked";
}

export function needsAdoptionResolution(review: ImportRowReview | undefined): boolean {
	return !!review?.reasons.some((reason) => reason === "multiple_subscriptions" || reason === "source_access_gap" ||
		reason === "expiry_unverified" || reason === "payment_review");
}

export function hasPendingStripeRead(item: ImportItem): boolean {
	// Older reviews stored the failed read without recording a retry decision.
	return item.row?.retryStripeRead ?? item.row?.review?.reasons.includes("stripe_unavailable") ?? false;
}

/** An older candidate saved only the shortened expiry. A fresh read recovers the reviewed terms. */
export function needsRenewalRecheck(review: ImportRowReview | undefined): boolean {
	if (!review?.billing || review.renewalGraceDays !== undefined || !isAdoptionReview(review)) return false;
	const billing = review.billing;
	if (!["active", "trialing", "past_due"].includes(billing.status)) return false;
	const paidEnd = review.verifiedStripeThrough ?? billing.periodEnd;
	const stop = scheduledImportStop(billing, billing.periodEnd, paidEnd);
	return !!(paidEnd && stop && stop > paidEnd && (!review.expiresAt || review.expiresAt <= paidEnd));
}

/** Compare the source promise to the access the member would actually receive, including applicable grace. */
export function reviewSourceExpiry(item: ImportItem, review: ImportRowReview, now: Date): ImportRowReview {
	if (!isAdoptionReview(review)) return review;
	// Re-evaluate stored, unapproved reviews as well as a fresh Stripe read.
	const reasons: ImportReason[] = review.reasons.filter((reason) => reason !== "expiry_unverified" && reason !== "source_access_gap");
	const sourceEnd = Date.parse(item.expirationDate ?? "");
	const projected = importAccessExpiry(review.expiresAt, review.verifiedStripeThrough, review.billing, review.billing?.periodEnd);
	const expiresAt = projected && projected !== review.expiresAt && projected <= now.toISOString() ? null : projected;
	const targetEnd = Date.parse(expiresAt ?? "");
	if (item.row?.explicitNoEnd) reasons.push("source_access_gap");
	else if (!Number.isFinite(sourceEnd)) reasons.push("expiry_unverified");
	else if (sourceEnd > now.getTime() && (!Number.isFinite(targetEnd) ||
		Math.floor(sourceEnd / 1000) > Math.floor(targetEnd / 1000))) {
		// Stripe timestamps have second precision. RCP date-only cells end at 23:59:59.999 UTC.
		reasons.push("source_access_gap");
	}
	return { ...review, access: expiresAt ? review.access : "tracked", expiresAt, reasons };
}

export function changedExpiryException(previous: ImportRowReview, current: ImportRowReview) {
	if (previous.expiresAt === current.expiresAt) return undefined;
	return current.reasons.find((reason) => reason === "expiry_unverified" || reason === "source_access_gap");
}

export function rehearsalBatchSize(configured: number, stage: "review" | "apply"): number {
	if (globalThis.navigator?.userAgent === "Cloudflare-Workers") return Math.min(configured, 2);
	return Math.min(configured, stage === "review" ? 5 : 3);
}

/** What each reason means, in words the owner reads on the results page. */
export const IMPORT_REASON_TEXT: Record<ImportReason, string> = {
	expired: "The membership had expired.",
	pending: "The membership was never activated (pending).",
	disabled: "The membership was switched off on the old site.",
	no_email: "The member's WordPress user no longer exists, so there is no email address.",
	ended: "The membership's expiry date has passed.",
	level_not_mapped: "You chose not to import this level.",
	invalid: "The membership's details are incomplete or not usable (level, email or Stripe IDs).",
	free_level: "The level is free, so there is nothing to bring across.",
	unsupported_gateway:
		"The membership renews through a payment gateway other than Stripe, which EmDash Memberships cannot take over.",
	stripe_not_found: "Stripe has no such subscription for the configured key.",
	stripe_id_mismatch: "Stripe returned a different subscription than the one asked for.",
	customer_mismatch: "In Stripe the subscription belongs to a different customer than the file says.",
	currency_mismatch: "In Stripe the subscription is in a different currency than this site.",
	unsupported_price:
		"The subscription does not bill a positive amount every month or every year.",
	unsupported_interval:
		"Stripe bills the subscription every few months or years (for example every 3 months), which EmDash Memberships does not support yet.",
	unsupported_billing:
		"Stripe shows unsupported billing settings (items, quantity, paused collection, schedule or discounts). Review this subscription before importing it.",
	identity_conflict:
		"This subscription is already linked to a different member or membership rule. Its existing identity was kept; review the mapping.",
	not_live: "In Stripe the subscription has ended and the file gives no remaining paid time to preserve.",
	no_paid_period: "No current paid period was verified. Check the invoice or separate first payment before granting access.",
	stripe_error: "Stripe refused the request for this subscription.",
	stripe_unavailable: "Stripe was temporarily unavailable. This row has no verified result from that read.",
	rule_missing: "The membership rule this level was mapped to no longer exists.",
	grant_refused: "EmDash Memberships could not give access by hand (the email address or end date was refused).",
	row_invalid: "Correct the malformed or missing values in this row and upload the file again.",
	billing_unverified: "Check whether this membership renews. Supply both Stripe IDs for adoption or verify its nonrenewing access in the source.",
	expiry_unverified: "Verify the source expiry. Supply a date or an explicit no-end value, or resolve a held Stripe adoption after checking the source.",
	duplicate_row: "Reconcile repeated source IDs, subscriptions or conflicting rows for this customer or plan before importing them.",
	grant_approval_required: "Verify the member’s nonrenewing access and expiry, then explicitly approve this row for a complimentary grant.",
	access_unapproved: "This row was not selected for apply.",
	existing_grant: "This member already has a live grant for the plan. Review it on the Members page.",
	already_linked: "This Stripe subscription is already linked to this member and plan. Use Check against Stripe to reconcile it.",
	payment_review: "Review the canceled subscription’s invoice, refunds and disputes to confirm any remaining paid access.",
	stripe_account_unavailable: "Configure a key that can read the source Stripe account, then run a new rehearsal.",
	stripe_changed: "The Stripe match, billing, access or mapped rule changed after review. Run a new rehearsal before applying this row.",
	multiple_subscriptions: "Several Stripe subscriptions map to this member and plan. Verify the intended subscription and explicitly select at most one row.",
	existing_paid_access: "Existing access covers this member and plan. Verify its end date in Members before making changes.",
	existing_billing: "Another subscription already bills or is tracked for future billing for this member and plan. Resolve it in Stripe and reconcile before applying this row.",
	billing_ambiguous: "Review the existing customer, entitlement and plan before approving additional access or billing.",
	source_access_gap: "RCP access extends beyond the proposed access expiry. Verify the source payment and arrange any missing access before approving.",
	abandoned: "An administrator abandoned the remaining rows. This row was left unapproved.",
};

export interface MembershipPlan {
	action: ImportAction;
	reason: ImportReason | null;
}

/** A level is free when the file says its price is zero. */
export function isFreeLevel(level: Pick<RcpLevel, "price">): boolean {
	return decimalValue(level.price) === 0;
}

function hasStripeSubscription(membership: RcpMembership): boolean {
	return (
		STRIPE_GATEWAYS.has(membership.gateway ?? "") &&
		membership.gatewaySubscriptionId !== null &&
		STRIPE_SUBSCRIPTION_ID_PATTERN.test(membership.gatewaySubscriptionId) &&
		membership.gatewayCustomerId !== null &&
		STRIPE_CUSTOMER_ID_PATTERN.test(membership.gatewayCustomerId)
	);
}

/**
 * Decides what one membership becomes, from the file alone.
 *
 * - `adopt`: a Stripe subscription and customer ID, `active` or `cancelled`
 *   (Restrict Content Pro keeps a cancelled membership's access until its
 *   expiry, and Stripe says whether the subscription is really still live),
 *   and an email.
 * - `grant`: no subscription, `active` or `cancelled`, an expiry in the
 *   future or none, a level that is not free, and an email.
 * - `skip` with a reason for everything else.
 */
export function planMembership(
	membership: RcpMembership,
	levels: ReadonlyMap<number, Pick<RcpLevel, "price">>,
	now: Date,
	disabled: boolean | null = null,
): MembershipPlan {
	const skip = (reason: ImportReason): MembershipPlan => ({ action: "skip", reason });
	if (disabled === true) return skip("disabled");
	if (membership.status === "expired") return skip("expired");
	if (membership.status === "pending") return skip("pending");
	if (membership.status !== "active" && membership.status !== "cancelled") return skip("invalid");
	const level = levels.get(membership.levelId);
	if (!level) return skip("invalid");
	if (membership.email === null) return skip("no_email");
	if (!normalizeEmail(membership.email)) return skip("invalid");

	if (hasStripeSubscription(membership)) return { action: "adopt", reason: null };
	if (membership.gatewaySubscriptionId !== null) {
		// A Stripe gateway without both IDs cannot be checked with Stripe.
		return skip(STRIPE_GATEWAYS.has(membership.gateway ?? "") ? "invalid" : "unsupported_gateway");
	}

	if (membership.expirationDate !== null && Date.parse(membership.expirationDate) <= now.getTime()) {
		return skip("ended");
	}
	if (isFreeLevel(level)) return skip("free_level");
	return { action: "grant", reason: null };
}

/**
 * What a chunk stores for a membership planned `adopt` or `grant`: only what
 * the runner needs, with the email normalised. Planning has already checked
 * the email normalises, so the fallback to "" is never used.
 */
export function toImportItem(membership: RcpMembership, action: StoredImportAction): ImportItem {
	return {
		id: membership.id,
		action,
		email: normalizeEmail(membership.email) ?? "",
		levelId: membership.levelId,
		customerId: action === "adopt" ? membership.gatewayCustomerId : null,
		subscriptionId: action === "adopt" ? membership.gatewaySubscriptionId : null,
		expirationDate: membership.expirationDate,
		state: "pending",
		reason: null,
		attempts: 0,
	};
}

/** Control characters out, length capped: a level name is shown as plain text. */
function cleanText(value: string | null, fallback: string): string {
	const cleaned = (value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
	return cleaned ? cleaned.slice(0, 120) : fallback;
}

const RESTRICTION_LIST_CAP = 200;

export interface FilePlan {
	/** Every membership with its plan. Only `adopt` and `grant` are stored. */
	plans: Array<{ membership: RcpMembership; plan: MembershipPlan }>;
	levels: ImportLevelSummary[];
	plannedSkips: Partial<Record<ImportReason, number>>;
	restrictions: ImportRestrictionSummary;
}

/** Plans every membership and builds the summary the preview shows. No emails in it. */
export function planFile(file: RcpExport, now: Date, rehearsal = false): FilePlan {
	const levelsById = new Map(file.levels.map((level) => [level.id, level] as const));
	const plans = file.memberships.map((membership) => {
		// Stripe-shaped IDs can survive a change of gateway on the source.
		const hasStripeIds = STRIPE_SUBSCRIPTION_ID_PATTERN.test(membership.gatewaySubscriptionId ?? "") &&
			STRIPE_CUSTOMER_ID_PATTERN.test(membership.gatewayCustomerId ?? "");
		const candidate = rehearsal && hasStripeIds ? { ...membership, gateway: "stripe" } : membership;
		let plan = planMembership(candidate, levelsById, now, membership.disabled);
		if (rehearsal && plan.action === "grant" && (membership.autoRenew === true ||
			membership.gatewayCustomerId !== null || STRIPE_GATEWAYS.has(membership.gateway ?? ""))) {
			plan = { action: "skip", reason: "billing_unverified" };
		}
		if (rehearsal && plan.action === "grant" && membership.gateway && membership.gateway !== "manual") {
			plan = { action: "skip", reason: "unsupported_gateway" };
		}
		return { membership, plan };
	});

	const plannedSkips: Partial<Record<ImportReason, number>> = {};
	const byLevel = new Map<number, ImportLevelSummary>();
	for (const { membership, plan } of plans) {
		if (plan.action === "skip") {
			const reason = plan.reason ?? "invalid";
			plannedSkips[reason] = (plannedSkips[reason] ?? 0) + 1;
			if (!rehearsal) continue;
		}
		const level = levelsById.get(membership.levelId);
		if (rehearsal && !level) continue;
		let summary = byLevel.get(membership.levelId);
		if (!summary) {
			summary = {
				levelId: membership.levelId,
				name: cleanText(level?.name ?? null, `Level ${membership.levelId}`),
				price: level?.price ?? null,
				adopt: 0,
				grant: 0,
				prices: [],
			};
			byLevel.set(membership.levelId, summary);
		}
		if (plan.action === "skip") continue;
		if (plan.action === "grant") {
			summary.grant += 1;
			continue;
		}
		summary.adopt += 1;
		const amount = membership.recurringAmount ?? "unknown";
		const price = summary.prices.find((entry) => entry.amount === amount);
		if (price) price.count += 1;
		else summary.prices.push({ amount, count: 1 });
	}
	const levels = [...byLevel.values()].sort((left, right) => left.levelId - right.levelId);
	for (const level of levels) {
		level.prices.sort((left, right) => right.count - left.count || left.amount.localeCompare(right.amount));
	}

	const restrictions = file.restrictions;
	const entries = restrictions?.entries ?? [];
	const terms = restrictions?.terms ?? [];
	return {
		plans,
		levels,
		plannedSkips,
		restrictions: {
			postTypes: [...new Set((restrictions?.postTypes ?? []).map((entry) => entry.postType))].slice(
				0,
				RESTRICTION_LIST_CAP,
			),
			entries: entries
				.slice(0, RESTRICTION_LIST_CAP)
				.map((entry) => ({ postType: entry.postType, slug: entry.slug })),
			entryCount: entries.length,
			terms: terms
				.slice(0, RESTRICTION_LIST_CAP)
				.map((entry) => ({ taxonomy: entry.taxonomy, slug: entry.slug })),
			termCount: terms.length,
		},
	};
}

/** Membership rules an imported level can map to: site or collection memberships. */
export function mappableRules(rules: readonly RuleRecord[]): RuleRecord[] {
	return rules.filter(isPlanRule);
}

/** EmDash collections are plural where WordPress post types are not. */
function collectionNamesFor(postType: string): string[] {
	const lower = postType.toLowerCase();
	return [lower, `${lower}s`];
}

/**
 * Restrictions in the file that no membership rule appears to cover. A
 * site membership covers everything. Otherwise a post type needs a
 * collection membership of the same name (or its plural), and an entry
 * needs that or a rule for the entry itself. EmDash Memberships does not restrict by
 * category or tag, so restricted terms are always reported. It is a
 * warning only: the owner may have named things differently.
 */
export function uncoveredRestrictions(
	restrictions: ImportRestrictionSummary,
	rules: readonly RuleRecord[],
): string[] {
	const memberships = rules.filter((rule) => rule.model === "subscription");
	// A site membership gates everything, whatever it was restricted by.
	if (memberships.some((rule) => rule.scopeType === "site")) return [];
	const collections = new Set(
		memberships.filter((rule) => rule.scopeType === "collection").map((rule) => rule.scopeKey),
	);
	const entryRules = new Set(
		rules.filter((rule) => rule.scopeType === "content").map((rule) => rule.scopeKey),
	);
	const covered = (postType: string) =>
		collectionNamesFor(postType).some((name) => collections.has(name));

	const warnings: string[] = [];
	const postTypes = restrictions.postTypes.filter((postType) => !covered(postType));
	if (postTypes.length > 0) {
		warnings.push(
			`Restricted post types with no membership rule for a collection of the same name: ${postTypes.slice(0, 10).join(", ")}${postTypes.length > 10 ? ` and ${postTypes.length - 10} more` : ""}.`,
		);
	}
	const entries = restrictions.entries.filter(
		(entry) =>
			!covered(entry.postType) &&
			!collectionNamesFor(entry.postType).some((name) =>
				entry.slug ? entryRules.has(`${name}/${entry.slug}`) : false,
			),
	);
	if (entries.length > 0) {
		const listed = entries
			.slice(0, 10)
			.map((entry) => `${entry.postType} "${entry.slug ?? "(no slug)"}"`)
			.join(", ");
		const more = entries.length > 10 ? ` and ${entries.length - 10} more` : "";
		const unchecked =
			restrictions.entryCount > restrictions.entries.length
				? ` Only the first ${restrictions.entries.length} of ${restrictions.entryCount} restricted entries were checked.`
				: "";
		warnings.push(
			`Restricted entries with no rule that appears to cover them: ${listed}${more}.${unchecked}`,
		);
	}
	if (restrictions.termCount > 0) warnings.push(describeTerms(restrictions));
	return warnings;
}

function describeTerms(restrictions: ImportRestrictionSummary): string {
	const listed = restrictions.terms
		.slice(0, 10)
		.map((term) => `${term.taxonomy} "${term.slug ?? "(no slug)"}"`)
		.join(", ");
	const more = restrictions.termCount - Math.min(10, restrictions.terms.length);
	return `Restricted categories or tags: ${listed}${more > 0 ? ` and ${more} more` : ""}. EmDash Memberships restricts by collection or entry, not by category, so check these are covered.`;
}

export interface ImportPreview {
	/** Levels with members to import, with the rule currently chosen for each. */
	levels: Array<ImportLevelSummary & { selected: string | null }>;
	rules: RuleRecord[];
	/** Reasons the import cannot start. */
	blockers: string[];
	/** Plain warnings that do not stop the import. */
	warnings: string[];
	canStart: boolean;
}

export const NO_MEMBERSHIP_RULE =
	"Create a membership rule first. Open the EmDash Memberships page and use the \"Site membership\" or \"Collection membership\" preset, with the price new members will pay. Then come back here.";

/** The file's currency and the site's, or why they cannot be compared. */
export function currencyProblem(
	job: Pick<ImportJobRecord, "source">,
	config: Pick<EmCashConfig, "currency">,
): { blocker: string | null; warning: string | null } {
	const siteError = getCurrencyConfigurationError(config);
	if (siteError) return { blocker: siteError, warning: null };
	const fileCurrency = job.source.currency;
	if (!fileCurrency) {
		return {
			blocker: null,
			warning:
				"The file does not say which currency the old site used. Each subscription's currency is still checked with Stripe.",
		};
	}
	if (fileCurrency.toLowerCase() !== config.currency) {
		return {
			blocker: `The file is in ${fileCurrency} but this site charges in ${config.currency.toUpperCase()} (EM_CASH_CURRENCY). A subscription can only be adopted in the site's currency. Set EM_CASH_CURRENCY to ${fileCurrency.toLowerCase()} first.`,
			warning: null,
		};
	}
	return { blocker: null, warning: null };
}

/**
 * What the preview shows, and whether the import can start. Pure: it reads
 * the stored job, the site's rules and its configuration.
 */
export function buildImportPreview(input: {
	job: ImportJobRecord;
	rules: readonly RuleRecord[];
	config: Pick<EmCashConfig, "currency" | "stripeSecretKey">;
	stripeConfigured: boolean;
}): ImportPreview {
	const rules = mappableRules(input.rules);
	const blockers: string[] = [];
	const warnings: string[] = [];

	const currency = currencyProblem(input.job, input.config);
	if (currency.blocker) blockers.push(currency.blocker);
	if (currency.warning) warnings.push(currency.warning);
	if (rules.length === 0) blockers.push(NO_MEMBERSHIP_RULE);
	const adoptions = input.job.levels.reduce((total, level) => total + level.adopt, 0);
	if (!input.job.rehearsal && adoptions > 0 && !input.stripeConfigured) {
		blockers.push(
			"Stripe is not set up on this site. Set STRIPE_SECRET_KEY to a key for the Stripe account the old site used, so each subscription can be checked.",
		);
	}
	if (input.job.levels.length === 0) {
		blockers.push("Nothing in this file can be imported. Every membership is skipped.");
	}

	warnings.push(...uncoveredRestrictions(input.job.restrictions, input.rules));
	const shortcodes = input.job.counts.entriesWithRestrictShortcode ?? 0;
	if (shortcodes > 0) {
		warnings.push(
			`${shortcodes} published ${shortcodes === 1 ? "entry uses" : "entries use"} a [restrict] shortcode inside the text. EmDash Memberships does not read shortcodes, so check those entries by hand.`,
		);
	}

	const saved = input.job.mapping;
	const levels = input.job.levels.map((level) => {
		const savedChoice = saved?.[String(level.levelId)] ?? null;
		const selected =
			savedChoice && (savedChoice === DO_NOT_IMPORT || rules.some((rule) => rule.id === savedChoice))
				? savedChoice
				: rules.length === 1 && !input.job.rehearsal
					? rules[0]!.id
					: null;
		return { ...level, selected };
	});

	return { levels, rules, blockers, warnings, canStart: blockers.length === 0 };
}

export type MappingResult =
	| { ok: true; mapping: Record<string, string> }
	| { ok: false; error: string };

export const MAPPING_INCOMPLETE =
	"Choose a membership rule, or \"Do not import\", for every level.";

/**
 * Reads the owner's choice for each level from the submitted form. Every
 * level with members to import needs a membership rule that exists, or
 * "Do not import". Anything else in the form is ignored.
 */
export function readMapping(input: {
	levels: readonly Pick<ImportLevelSummary, "levelId">[];
	rules: readonly RuleRecord[];
	values: Record<string, unknown> | undefined;
	allowAllSkipped?: boolean;
}): MappingResult {
	const ruleIds = new Set(mappableRules(input.rules).map((rule) => rule.id));
	const mapping: Record<string, string> = {};
	for (const level of input.levels) {
		const value = input.values?.[`level_${level.levelId}`];
		if (typeof value !== "string" || (value !== DO_NOT_IMPORT && !ruleIds.has(value))) {
			return { ok: false, error: MAPPING_INCOMPLETE };
		}
		mapping[String(level.levelId)] = value;
	}
	if (!input.allowAllSkipped && Object.values(mapping).every((value) => value === DO_NOT_IMPORT)) {
		return { ok: false, error: "Every level is set to \"Do not import\", so there is nothing to import." };
	}
	return { ok: true, mapping };
}
