import type { Block } from "@emdash-cms/blocks";
import type { PortableTextBlock } from "emdash";

import type { StripePriceChange } from "./payments/managed-prices.js";
import type { MembershipStripePrice, StripePriceInterval } from "./payments/stripe-prices.js";
import type { MembershipEmailSettings } from "./membership-email-config.js";

/*
 * The plugin ID keys everything EmDash Memberships stores (plugin storage, KV, routes
 * under /_emdash/api/plugins/em-cash/), so it never changes with the
 * package name. EmDash records the version only when it first installs the
 * plugin; stored data is keyed by the ID.
 */
export const EM_CASH_PLUGIN_ID = "em-cash";
export const EM_CASH_PLUGIN_VERSION = "0.7.1";
/** The npm package EmDash imports the plugin and its admin entry from. */
export const EM_CASH_PACKAGE_NAME = "@simplethingsltd/emdash-memberships";
export const EM_CASH_SESSION_COOKIE = "em_cash_session";
export const EM_CASH_READER_COOKIE = "em_cash_reader";
export const DAY_PASS_CONTENT_ID = "*";

/*
 * Who holds an entitlement or a session:
 * - `user`: a Stripe customer that paid (`stripe:<customerId>`).
 * - `wallet`: an x402 wallet that paid.
 * - `member`: an email address the reader proved by completing an emailed
 *   sign-in link (`member:<emailKey>`). Only owner grants and the importer
 *   create entitlements for it; checkout and x402 never do.
 * - `email`: an address typed at Stripe Checkout, which nobody verified. Kept
 *   only so old records can be read. It never decides access and is never a
 *   session subject.
 */
export const subjectTypes = ["wallet", "user", "member", "email"] as const;
export const accessTypes = ["single", "pass_24h", "pass_7d", "subscription"] as const;
/** `grant`: access the site owner gave by hand. It is never revenue. */
export const entitlementSources = ["x402", "stripe", "grant"] as const;
/** `revoked`: a grant the owner took back. Paid access is refunded or cancelled in Stripe instead. */
export const entitlementStatuses = ["active", "expired", "refunded", "revoked"] as const;
export const ruleScopeTypes = ["site", "collection", "content", "tag", "category", "term", "path"] as const;
export const ruleModels = [
	"per-article",
	"per-article-expiring",
	"day-pass",
	"metered-free",
	"subscription",
	/**
	 * A first-class free plan (decision: 0.7 "Plans on request, joinable free
	 * plans"). Deliberately its own model rather than a `subscription` rule
	 * with `priceUsd: 0`: the admin rule form refuses a zero price and
	 * enforces Stripe minimums, and a free plan is never billed through
	 * Stripe at all. It is created and edited on its own admin page
	 * (`/free-plans`), not the general rule form, and joined and left
	 * through the ordinary owner-grant entitlement shape so the member
	 * register, MCP tools and erasure see it exactly as they see any grant.
	 */
	"free",
] as const;
export const subscriptionIntervals = ["month", "year"] as const;
export const accessRuleModels = [...ruleModels, "reader-access"] as const;
export const subscriptionStatuses = [
	"trialing",
	"active",
	"past_due",
	"unpaid",
	"canceled",
	"incomplete",
	"incomplete_expired",
	"paused",
] as const;
export const SUBSCRIPTION_PAYMENT_REF_PREFIX = "stripe_sub:";
/** Payment reference of an owner grant: `grant:<id>`. */
export const GRANT_PAYMENT_REF_PREFIX = "grant:";
/** The query parameter that carries a sign-in token in an emailed link. */
export const EM_CASH_SIGNIN_TOKEN_PARAM = "em_cash_token";
export const previewModes = ["truncate"] as const;

export type SubjectType = (typeof subjectTypes)[number];
export type AccessType = (typeof accessTypes)[number];
export type EntitlementSource = (typeof entitlementSources)[number];
export type EntitlementStatus = (typeof entitlementStatuses)[number];
export type RuleScopeType = (typeof ruleScopeTypes)[number];
export type TermScope = "tag" | "category";
export type PricingScope = "site" | "collection" | "content";
export interface ProtectionTerm<T extends string = TermScope> {
	taxonomy: T;
	/** EmDash shares assignments across translations via this stable group ID. */
	id: string;
	label: string;
}
export type RuleModel = (typeof accessRuleModels)[number];
export type ReaderRequirement = { kind: "signed_in" } | { kind: "capability"; name: string };
export type LockedView = { kind: "teaser"; blocks: number } | { kind: "redirect"; to: string };
export type SubscriptionInterval = (typeof subscriptionIntervals)[number];
export type SubscriptionStatus = (typeof subscriptionStatuses)[number];
export type PreviewMode = (typeof previewModes)[number];

export interface EmCashConfig {
	readerSignIn: import("./reader-signin-policy.js").ReaderSignInPolicy;
	turnstileSiteKey?: string;
	turnstileSecretKey?: string;
	editorCoverage?: "demo" | "field-notes";
	creatorWallet: string | null;
	x402PayerPrivateKeyAvailable: boolean;
	x402FacilitatorUrl: string;
	x402Network: string;
	asset: string;
	defaultPreviewMode: PreviewMode;
	defaultPreviewWords: number;
	/** Default rule price, in the site's currency despite the name. */
	defaultPriceUsd: number;
	defaultModel: RuleModel;
	defaultTtlHours: number;
	defaultFreeCount: number;
	defaultWindowDays: number;
	publicSiteUrl: string | null;
	stripeSecretKey: string | null;
	stripeWebhookSecret: string | null;
	/** Account checked when the site-managed credentials were registered. */
	stripeAccountId?: string;
	/** Existing endpoint secrets entered by the operator need account-side event corroboration. */
	stripeVerifyEventAccount?: boolean;
	checkoutEnabledOverride?: boolean;
	/** False stops new Checkout creation; finalization, webhooks and billing management still work. */
	checkoutEnabled?: boolean;
	/** Let readers enter Stripe promotion codes at Checkout. Off unless enabled. */
	stripeAllowPromotionCodes: boolean;
	/** Days a subscriber keeps access after a paid period ends without renewal. */
	subscriptionGraceDays: number;
	demoProtectedContentIds: string[];
	/**
	 * Lowercase ISO 4217 code every price on this site is charged in, from
	 * EM_CASH_CURRENCY (default "usd"). An unsupported value is kept as is so
	 * card checkout can refuse it with a clear error instead of charging dollars.
	 */
	currency: string;
	/**
	 * The page an emailed sign-in link opens, as a path on this site, from
	 * EM_CASH_SIGNIN_PATH (default "/account"). The theme renders that page
	 * and completes sign-in when the reader presses its button.
	 */
	signInPath: string;
	/** Public support contacts shown in member emails, from EM_CASH_SUPPORT_EMAILS. */
	supportEmails?: string[];
	/**
	 * Members one press of "Continue import" (or "Check against Stripe")
	 * works through, from EM_CASH_IMPORT_BATCH_SIZE: 1 to 50, default 20.
	 * Each adoption is a Stripe call and several database queries, and
	 * Cloudflare caps both per request, so a site on the Workers Free plan
	 * sets it to 4. See IMPORT_BATCH_SIZE_DEFAULT in config.ts for the arithmetic.
	 */
	importBatchSize: number;
	/**
	 * Whether buyers must tick a box agreeing to the owner's terms in Stripe
	 * Checkout before paying, from EM_CASH_REQUIRE_TERMS. Only `true` turns it
	 * on; any other value leaves it off. Stripe shows the box only when the
	 * Stripe account has a terms of service URL in its public details.
	 */
	requireTerms: boolean;
	/**
	 * Optional wording for that tick box, from EM_CASH_TERMS_MESSAGE. Null when
	 * unset, empty, or longer than TERMS_MESSAGE_MAX_LENGTH, so Stripe's own
	 * wording is used.
	 */
	termsMessage: string | null;
	/**
	 * Membership plans to create from EM_CASH_SEED_PLANS, so a test or staging
	 * site has its plans without anyone using the admin. Each is created once,
	 * only when no rule with its ID exists, and never touched again: after
	 * that the admin owns it. Empty when the variable is unset or invalid.
	 */
	seedPlans: SeedPlan[];
	/**
	 * Why EM_CASH_SEED_PLANS was refused, for the admin status page. Never
	 * holds the raw value. Null when it is unset or valid.
	 */
	seedPlansError: string | null;
	/**
	 * Membership lifecycle emails, from EM_CASH_EMAILS, EM_CASH_OWNER_EMAILS
	 * and EM_CASH_WELCOME_PATH: which of the ten are on, the owner's
	 * addresses, and the welcome page. See membership-email-config.ts.
	 */
	membershipEmails: MembershipEmailSettings;
	/**
	 * Revoke a reader's sessions when their subscription ends outright in
	 * Stripe, from EM_CASH_SIGN_OUT_ENDED_SUBSCRIPTIONS. Only `true` turns it
	 * on. Off by default: see `maybeSignOutEndedSubscriptionReader` in
	 * services/membership-signout.ts for why this cannot yet be shown safe
	 * for every reader.
	 */
	signOutEndedSubscriptions: boolean;
	/**
	 * The site's default reader locale, from EM_CASH_READER_LOCALE (default
	 * "en"). Used by `buildPaywallCopy()` and the theme components when the
	 * request carries no EmDash/Astro i18n locale (`Astro.currentLocale`) and
	 * no component `locale` prop overrides it. Not validated against the
	 * locales EmDash Memberships ships: an unrecognised code simply falls
	 * back to English at render time, so a site can set this ahead of adding
	 * its own locale table.
	 */
	readerLocale: string;
	/**
	 * Days before a membership set to cancel at period end reaches its last
	 * day that the "access ending" reminder email is sent, from
	 * EM_CASH_ACCESS_ENDING_DAYS (0 to 90, default 3). Only read when
	 * `member.access_ending` is enabled in `membershipEmails` (off by
	 * default).
	 */
	accessEndingDays: number;
}

/**
 * One membership plan from EM_CASH_SEED_PLANS, after validation. Prices are
 * in the site's currency.
 */
export interface SeedPlan {
	id: string;
	name: string;
	description: string | null;
	scopeType: "site" | "collection";
	scopeKey: string;
	price: number;
	interval: SubscriptionInterval;
	yearlyPrice: number | null;
	trialDays: number | null;
}

/** The longest tick-box message Stripe accepts. */
export const TERMS_MESSAGE_MAX_LENGTH = 1200;

/**
 * Stored in the metadata of a Checkout Session (and of its subscription)
 * that was created with the terms tick box required, as `emCashTerms`.
 */
export const TERMS_METADATA_KEY = "emCashTerms";
export const TERMS_METADATA_REQUIRED = "required";

/*
 * Money fields named `...Usd` (priceUsd, yearlyPriceUsd, amountUsd,
 * totalSpentUsd, mrrUsd) hold amounts in the site's currency, set by
 * EM_CASH_CURRENCY. The names date from when every price was in US dollars.
 * Renaming them needs a migration of stored records, so it is deferred.
 */

export interface EntitlementRecord {
	/** Stable external CSV identifier for an imported grant. */
	portableId?: string;
	/** Complimentary team root grant; it creates no Stripe subscription. */
	complimentaryTeam?: import("./services/team-billing.js").ComplimentaryTeamRoster;
	teamManaged?: true;
	/** Populated only when resolving a seat on another reader's team. */
	borrowedTeamSeats?: number;
	/** A scheduled complimentary grant may begin after its creation date. */
	startsAt?: string;
	compTime?: true;
	/** Gift/founding purchase or staff-issued redemption state. */
	gift?: import("./services/gifts.js").GiftDetails;
	/** Indexed discriminator for scheduled gift dispatch. */
	giftKind?: "gift" | "founding";
	id: string;
	subjectType: SubjectType;
	subjectId: string;
	contentId: string;
	ruleScopeType?: RuleScopeType;
	ruleScopeKey?: string;
	ruleModel?: RuleModel;
	accessType: AccessType;
	source: EntitlementSource;
	status: EntitlementStatus;
	/** Amount paid, in the site's currency despite the name. */
	amountUsd: number;
	paymentRef: string;
	createdAt: string;
	expiresAt: string | null;
	/** Owner grants only: the membership rule the scope was copied from. */
	ruleId?: string;
	/** Owner grants only: why access was given, as the owner wrote it. */
	note?: string | null;
	/** Owner grants only: the EmDash user ID of the admin who granted it, when known. */
	grantedBy?: string | null;
	/** Batch that created this complimentary grant, retained for the audit trail. */
	importBatchId?: string;
	/** A later manual edit takes this grant out of batch reversal. */
	importGrantEdited?: boolean;
	importGrantOriginal?: string;
	importGrantRevokedBy?: string;
	importAppliedBy?: string;
	/** Owner grants only: when the grant was last changed or revoked. */
	updatedAt?: string;
	/**
	 * Imported memberships only: when the importer created this entitlement
	 * for a subscription EmDash Memberships adopted. It starts at `amountUsd: 0`, because
	 * an import is not a sale. The next paid renewal sets the amount.
	 */
	importedAt?: string;
	/**
	 * Set when the purchase was made through a Checkout that required the
	 * buyer to agree to the owner's terms: the time EmDash Memberships recorded the
	 * purchase. Stripe will not complete such a Checkout without the tick, so
	 * a completed one is an agreement. Never sent to the browser.
	 */
	termsAcceptedAt?: string;
	/**
	 * Owner grants only: this grant currently gives no access, without being
	 * revoked. Its note, end date and history stay untouched, and resuming
	 * clears this (and `suspendedBy`) so the grant reads exactly as it did
	 * before. `isActiveEntitlement` treats any entitlement with this set as
	 * inactive, so it is checked wherever access already is.
	 */
	suspendedAt?: string | null;
	/** The EmDash user ID of the admin who suspended it, when known. */
	suspendedBy?: string | null;
}

export interface RuleRecord {
	/** Missing on existing rules, which use their billing model and word preview. */
	requirement?: ReaderRequirement;
	lockedView?: LockedView;
	priority?: number;
	/** Reusable named capabilities granted by this specific plan. */
	namedCapabilities?: string[];
	/** Maximum seats purchasable on this per-seat recurring plan. */
	teamSeatsMax?: number;
	teamDomain?: string;
	/** Imported or site-published Prices. Unbound, open intervals use inline pricing. */
	retiredStripeIntervals?: StripePriceInterval[];
	stripePriceChange?: StripePriceChange;
	lastStripePriceChange?: string;
	stripePrices?: Partial<Record<StripePriceInterval, MembershipStripePrice>>;
	id: string;
	/** Editor protection uses the original plan for checkout and entitlement matching. */
	requiredPlanId?: string;
	scopeType: RuleScopeType;
	scopeKey: string;
	/** Explicit public access, independent of the pricing model. */
	free?: boolean;
	/** UTC instants defining a half-open public window. */
	freeFrom?: string;
	freeUntil?: string;
	/** Optional exceptions evaluated against each published entry in the winning scope. */
	freeFlagField?: string;
	freeWindow?: { dateField: string; hours: number };
	/** Full 24-hour days since the verified covering membership was created. */
	dripDays?: number;
	model: RuleModel;
	/** Price in the site's currency despite the name. */
	priceUsd: number;
	previewMode: PreviewMode;
	previewWords: number;
	ttlHours: number | null;
	freeCount: number | null;
	windowDays: number | null;
	/**
	 * Metered-free rules only, opt-in. When on, a signed-in reader's free
	 * reads are counted against their proved email key instead of their
	 * cookie, so clearing cookies does not reset their allowance. Reads
	 * counted shortly before sign-in carry over rather than being reset;
	 * older cookie reads are left out of that carry-over, so an old or
	 * shared/borrowed browser's reads cannot attach themselves to whoever
	 * next signs in on it. See `hasMeteredAllowance` and
	 * `VERIFIED_READER_CARRYOVER_WINDOW_MS`. Off by default: an anonymous
	 * reader, and a signed-in one under a rule that leaves this unset, keep
	 * the existing cookie-only behaviour exactly.
	 */
	meterByVerifiedReader?: boolean;
	/**
	 * Subscription rules only. `priceUsd` is charged once per `interval`.
	 * Optional on stored records so rules saved before subscriptions stay valid.
	 */
	interval?: SubscriptionInterval | null;
	/** Optional yearly price offered beside a monthly `priceUsd`, in the site's currency. */
	yearlyPriceUsd?: number | null;
	/** Free trial length in days before the first charge. */
	trialDays?: number | null;
	/**
	 * Membership rules only: the plan's name as readers see it, such as
	 * "Supporter". Plain text the owner wrote, at most PLAN_NAME_MAX_LENGTH
	 * characters. Absent when not set.
	 */
	name?: string;
	/**
	 * Membership rules only: a line or two about the plan, shown under its
	 * name. Plain text, at most PLAN_DESCRIPTION_MAX_LENGTH characters.
	 * Absent when not set.
	 */
	description?: string;
	/**
	 * Membership rules only (`subscription` or `free`): the publisher
	 * requires a signed-in reader's application to be approved before they
	 * may join. For a free plan, approval is required before the self-join
	 * grant is written. For a paid plan, approval only lets the reader start
	 * Stripe Checkout for it; it never grants anything by itself. Absent
	 * means false.
	 */
	requiresApproval?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface RecurringRevenuePoint {
	at: string;
	/** Annualised minor units in the subscription currency. Null means the price could not be determined. */
	annualMinor: number | null;
	/** A balance first observed on upgrade or adoption. */
	opening?: true;
}

export interface SubscriptionRecord {
	/** Stable business occurrence across Stripe retries, including a second scheduled cancellation after resumption. */
	cancellationScheduled?: { occurrence: string; at: string };
	endedOccurrence?: { occurrence: string; at: string };
	/** Bound only after Stripe confirms a member-authorised switch or retention offer. */
	managedPriceId?: string;
	managedItemId?: string;
	/** Stripe is temporarily voiding invoices while access to this subscription is suspended. */
	billingPaused?: boolean;
	/** Frozen team sale and last paid seat capacity. */
	team?: import("./services/team-billing.js").TeamState;
	teamManaged?: true;
	revenueHistory?: RecurringRevenuePoint[];
	trialStartedAt?: string;
	/** Stripe subscription ID. */
	id: string;
	stripeCustomerId: string | null;
	email: string | null;
	/** Canonical mailbox authenticated against an immutable Checkout sale and its Stripe binding. */
	verifiedCheckoutEmail?: string;
	/** Null marks a new subscription awaiting its first invoice with a positive payment. */
	firstPaidAt?: string | null;
	/** Actual initial invoice payment for a verified promotional Checkout, retained across fulfillment retries. */
	initialChargeUsd?: number;
	checkoutOrigin?: string;
	ruleId: string;
	ruleScopeType: RuleScopeType;
	ruleScopeKey: string;
	interval: SubscriptionInterval;
	/** Price per `interval`, in `currency` despite the field name. */
	priceUsd: number;
	/**
	 * Lowercase ISO 4217 code the subscription bills in, recorded when EmDash Memberships
	 * first sees it. Records written before currencies existed omit it and
	 * are in US dollars.
	 */
	currency?: string;
	status: SubscriptionStatus;
	/** End of Stripe's current billing period, as an ISO date. */
	currentPeriodEnd: string | null;
	/**
	 * End of the last period known to be paid for (or the end of a trial).
	 * Stripe moves `currentPeriodEnd` forward before a renewal is paid, so
	 * access is granted against this field, never against that one.
	 */
	paidThrough: string | null;
	cancelAtPeriodEnd: boolean;
	/** Scheduled Stripe cancellation for rehearsed imports. Older records may only carry the period-end flag. */
	cancelAt?: string | null;
	endedAt: string | null;
	createdAt: string;
	updatedAt: string;
	/** The original subscription join instant verified with Stripe, distinct from local creation or adoption. */
	membershipJoinedAt?: string;
	/**
	 * Set only on a subscription EmDash Memberships adopted from another membership
	 * system rather than created through its own checkout. The record was
	 * written after Stripe confirmed the subscription, at the price Stripe
	 * reported. After that it syncs like any other.
	 */
	importSource?: "restrict-content-pro" | "csv";
	importBatchId?: string;
	importAppliedBy?: string;
	/** Verified WordPress access expiry at adoption. Immutable; never inferred from a new billing period. */
	importPaidThrough?: string | null;
	/** Normalized processor addresses used only to prevent repurchase, never for account ownership. */
	purchaseHoldEmails?: string[];
	/** Paid invoice evidence for a canceled import requires operator review before repurchase. */
	canceledPaymentNeedsReview?: boolean;
	canceledPaymentReviewUntil?: string | null;
	canceledPaymentReviewKey?: string | null;
	canceledPaymentReviewed?: { key: string; at: string; by: string };
	/** When the importer adopted it. Set together with `importSource`. */
	importedAt?: string;
	/**
	 * Set when the membership was bought through a Checkout that required the
	 * buyer to agree to the owner's terms: the time EmDash Memberships first saw the
	 * subscription. Never sent to the browser.
	 */
	termsAcceptedAt?: string;
}

export interface ReaderRecord {
	/** Evidenced membership join supplied by a reader import or confirmed team seat acceptance. */
	membershipJoinedAt?: string;
	importedAt?: string;
	portableId?: string;
	csvStripeAccount?: { id: string; mode: "test" | "live" };
	id: string;
	/** Published content that led to the reader's first confirmed free signup. */
	freeSignupOrigin?: string;
	wallets: string[];
	stripeCustomerId: string | null;
	email: string | null;
	/**
	 * `email` trimmed and lower-cased, so sign-in can find this record. An
	 * attribute like the email itself: it never merges records. Missing on
	 * records written before sign-in existed.
	 */
	emailKey?: string | null;
	grantsCount: number;
	/** Lifetime spend, in the site's currency despite the name. */
	totalSpentUsd: number;
	createdAt: string;
	updatedAt: string;
	/**
	 * The locale the reader used the last time they completed an emailed
	 * sign-in link, as a plain language tag ("fr", "pt-BR"). Absent on every
	 * record written before locale support existed, and on one that has
	 * never signed in: both mean the site's default locale. Member emails
	 * read this; it is never sent to the browser.
	 */
	locale?: string;
}

export interface AnalyticsEventRecord {
	id: string;
	type: string;
	contentId: string | null;
	method: string | null;
	/** In the site's currency despite the name. */
	amountUsd: number | null;
	metadata?: {
		/** `reconcile`: the owner's "Check against Stripe" after an import. */
		finalizationSource?: "return" | "webhook" | "reconcile";
		sessionId?: string;
		paymentRef?: string;
		contentTitle?: string;
		downloadMemberHash?: string;
		ruleScopeType?: RuleScopeType;
		ruleScopeKey?: string;
		ruleModel?: RuleModel;
		subscriptionId?: string;
		interval?: SubscriptionInterval;
	};
	createdAt: string;
}

/**
 * Who a browser session holds: what was paid with, or an address proved by
 * an emailed link, never a typed email. A card purchase is held by its
 * Stripe customer (`user`, `stripe:<id>`); an x402 purchase by its wallet; a
 * completed sign-in link adds `member:<emailKey>`.
 */
export type SessionSubjectType = Exclude<SubjectType, "email">;

export interface SessionSubject {
	subjectType: SessionSubjectType;
	subjectId: string;
}

/**
 * A browser session. It can hold several subjects, because each card
 * checkout creates its own Stripe customer and a reader may also pay with a
 * wallet. Newest first.
 */
export interface SessionRecord {
	subjects: SessionSubject[];
	createdAt: string;
	expiresAt: string | null;
}

export interface MeterWindowEntry {
	contentId: string;
	seenAt: string;
}

export interface CookieInstruction {
	name: string;
	value: string;
	path?: string;
	httpOnly?: boolean;
	secure?: boolean;
	sameSite?: "lax" | "strict" | "none";
	maxAge?: number;
	expires?: Date;
}

/**
 * What the access decision needs to know about an entry. The body is
 * optional: a gate that only reports access never has to load it.
 */
export interface AccessContent {
	terms?: ProtectionTerm<string>[];
	collection: string;
	entryId: string;
	slug: string;
	contentId: string;
	title: string;
	url: string;
	content?: PortableTextBlock[];
	excerpt?: string | null;
	/**
	 * EmDash's translation group for this entry, from `ContentItem.translationGroup`.
	 * Every row has one, backfilled to its own ID where there is no second
	 * locale, so this is undefined only when a caller has not loaded it.
	 * Lets direct per-entry protection fall back to a sibling translation's
	 * rule; see `ContentTranslationContext` in `repositories/rules.ts`.
	 */
	translationGroup?: string | null;
}

export interface ContentReference extends AccessContent {
	content: PortableTextBlock[];
}

/** A non-authoritative pointer to an entry in any collection. */
export interface ContentLocator {
	collection: string;
	entryId: string;
	slug: string;
}

export interface TrustedCheckoutContent extends ContentLocator {
	readFields?: ReadPublishedAccessFields;
	terms?: ProtectionTerm<string>[];
	contentId: string;
	title: string;
	url: string;
	/** See `AccessContent.translationGroup`. */
	translationGroup?: string | null;
}

/** Server-only, request-local lookup. True flags and date instants are keyed by CMS field slug. */
export type ReadPublishedAccessFields = () => Promise<ReadonlyMap<string, true | number>>;

export interface ViewerIdentity {
	readerId: string;
	session: SessionRecord | null;
	subjects: SessionSubject[];
	newReaderCookie: CookieInstruction | null;
}

/**
 * What an access decision says about the entitlement that let the reader
 * in. Never the stored record: see `forDecision` in `services/access.ts`.
 */
export type DecisionEntitlement = Pick<
	EntitlementRecord,
	"accessType" | "source" | "status" | "expiresAt" | "ruleScopeType" | "ruleScopeKey"
>;

export interface AccessGrant {
	allowed: true;
	reason:
		| "unprotected"
		| "public_override"
		| "free_window"
		| "signed_in"
		| "capability"
		| "entitlement_exact"
		| "entitlement_day_pass"
		| "entitlement_subscription"
		| "metered_free"
		| "x402_payment"
		| "stripe_session";
	rule: RuleRecord | null;
	entitlement: DecisionEntitlement | null;
	cookies: CookieInstruction[];
	headers: Record<string, string>;
}

export interface PreviewGate {
	oneTimeOffer?: { promotionCodes: boolean; availability?: import("./offers/repository.js").OfferAvailability };
	allowed: false;
	reason: "preview" | "sign_in_required" | "capability_required" | "drip";
	rule: RuleRecord;
	/** Same-site refusal destination including a return to the canonical entry. */
	redirectTo?: string;
	cookies: CookieInstruction[];
	x402Enabled: boolean;
	x402DisabledReason?: string;
	stripeEnabled: boolean;
	/** The site's currency from server config, so the paywall shows the price as charged. */
	currency: string;
	/**
	 * Every membership plan on the scope of the rule that gates this entry,
	 * oldest first, when that rule is a site or collection membership. Any of
	 * them opens the entry, and each is bought by its rule ID. Empty for
	 * every other rule.
	 */
	plans: MembershipPlan[];
}

export interface PaymentRequiredGate {
	allowed: false;
	reason: "payment_required";
	rule: RuleRecord;
	cookies: CookieInstruction[];
	paymentRequired: Record<string, unknown>;
	paymentRequiredHeader: string;
	message: string;
}

export type AccessDecision = AccessGrant | PreviewGate | PaymentRequiredGate;

/**
 * The public access route takes only a locator. The server loads the
 * published entry itself and takes its content ID, title and URL from there.
 */
export interface AccessRouteInput {
	locator: ContentLocator;
	requestKind: "browser" | "programmatic";
}

export interface AccessRouteOutput {
	decision: AccessDecision;
}

/** Checkout started from an entry: the server resolves the entry and its rule. */
export interface CheckoutEntryCreateInput {
	promotionCode?: string;
	action: "create";
	collection: string;
	entryId: string;
	slug: string;
	/**
	 * Which price of a subscription rule the reader chose. The server only
	 * accepts an interval the rule offers and takes the amount from the rule.
	 */
	interval?: SubscriptionInterval;
	/**
	 * Where Stripe sends the reader back to. Reduced to a pathname on this
	 * site. It never changes what the payment unlocks.
	 */
	returnPath?: string;
}

/**
 * Checkout for a membership plan from a page that is not an entry, such as
 * a membership page. The browser names the rule only; everything about the
 * price and scope is read from the rule on the server.
 */
export interface CheckoutPlanCreateInput {
	promotionCode?: string;
	quantity?: number;
	origin?: { collection: string; entryId: string; slug: string };
	action: "create";
	ruleId: string;
	interval?: SubscriptionInterval;
	returnPath: string;
}

export type CheckoutCreateInput = CheckoutEntryCreateInput | CheckoutPlanCreateInput;

export interface CheckoutFinalizeInput {
	action: "finalize";
	sessionId: string;
	/**
	 * Routing hint from the return URL. It is not trusted: each finalizer
	 * checks the mode of the Stripe session it retrieves.
	 */
	mode?: "subscription";
}

/** A membership plan that can be bought from any page, as listed by the `plans` route. */
export interface MembershipPlan {
	teamSeatsMax?: number;
	ruleId: string;
	/** The plan's name, or null when the owner gave it none. Plain text. */
	name: string | null;
	/** A line or two about the plan, or null. Plain text. */
	description: string | null;
	scopeType: RuleScopeType;
	scopeKey: string;
	/** `price` is in `currency`. */
	offers: Array<{ interval: SubscriptionInterval; price: number; availability?: import("./offers/repository.js").OfferAvailability }>;
	promotionCodes?: boolean;
	trialDays: number | null;
	currency: string;
	/** "free" plans have no `offers` and are joined, not bought. */
	kind: "paid" | "free";
	/** The publisher requires an approved application before a reader may join or check out. */
	requiresApproval: boolean;
}

export interface PlansRouteOutput {
	plans: MembershipPlan[];
}

export const membershipRequestStatuses = ["pending", "approved", "rejected"] as const;
export type MembershipRequestStatus = (typeof membershipRequestStatuses)[number];

/**
 * One reader's application for a plan that needs approval (decision: 0.7
 * "Plans on request"). It is stored pending and grants nothing by itself;
 * approving a free plan writes an ordinary owner-grant entitlement, and
 * approving a paid plan only lets the reader start Stripe Checkout for it.
 */
export interface MembershipRequestRecord {
	id: string;
	ruleId: string;
	ruleScopeType: RuleScopeType;
	ruleScopeKey: string;
	/** Normalized, lower-cased address of the reader who applied. Never sent back to the browser. */
	emailKey: string;
	/** The plan's profile-question answers the reader gave, if any. */
	answers: Record<string, string | boolean | string[]>;
	status: MembershipRequestStatus;
	/** Durable decision claim while a free grant is being issued. Approve again to resume. */
	freeApproval?: { actor: string; note: string | null };
	createdAt: string;
	updatedAt: string;
	decidedAt?: string | null;
	/** The EmDash user ID of the admin who approved or rejected it. */
	decidedBy?: string | null;
	/** The admin's optional note recorded with the decision. Never sent to the reader. */
	note?: string | null;
}

/** The `membership-request` route: a verified reader applies for a plan that needs approval. */
export interface MembershipRequestInput {
	action: "apply";
	ruleId: string;
	answers?: Record<string, unknown>;
}

export interface MembershipRequestOutput {
	ok: boolean;
	/** A fixed message. It never says whether this reader already had an application for this plan. */
	message: string;
}

/**
 * One live membership of the reader making the request. It deliberately
 * carries no email address and no Stripe customer or subscription ID.
 *
 * A membership the site owner granted has `granted: true`, no `interval` or
 * `price` (nothing is billed), `status: "active"`, and `paidThrough` set to
 * the grant's end date, or null when it has none.
 */
export interface MembershipSummary {
	/** Access supplied by another reader's team, without billing ownership. */
	teamSeat?: boolean;
	teamSeats?: number;
	/** Fixed-term one-time membership purchased or gifted, where applicable. */
	oneTimeKind?: "gift" | "founding";
	ruleId: string;
	/**
	 * The name of the plan as it is now, or null when it has none or the rule
	 * was deleted. Plain text.
	 */
	name: string | null;
	scopeType: RuleScopeType;
	scopeKey: string;
	status: SubscriptionStatus;
	/** Null for a granted membership. */
	interval: SubscriptionInterval | null;
	/** Price per `interval`, in `currency`. Null for a granted membership. */
	price: number | null;
	currency: string;
	/** The end of the paid period, or a grant's end date (null for no end date). */
	paidThrough: string | null;
	cancelAtPeriodEnd: boolean;
	/** True when the site owner gave this membership by hand. */
	granted: boolean;
	/** True only for a free plan the reader joined themselves; absent otherwise. They may leave it from the account page. */
	canLeave?: boolean;
}

export interface MembershipRouteOutput {
	/** Whether the site's Stripe credentials and purchase settings allow a membership checkout. */
	stripeCheckoutAvailable?: boolean;
	/** Permanent proof of a paid founding membership, separate from current access. */
	foundingBadges?: { offerId: string; name: string; earnedAt: string; paymentStatus: "paid" | "refunded" | "disputed" | "revoked" }[];
	isMember: boolean;
	/**
	 * True when the session cookie points at a live session that holds at
	 * least one subject. A signed-in reader may hold no membership (for
	 * example one who bought single articles). Tells a theme which of
	 * "sign in" and "sign out" to offer; it carries no identity.
	 */
	signedIn: boolean;
	memberships: MembershipSummary[];
	/** Billing records, including subscriptions with no current content access. Never use these to authorize content. */
	billingMemberships: BillingMembershipSummary[];
	/** Rule IDs this reader has a pending (undecided) application for. */
	pendingRequests: string[];
	/** Approved plans for the verified checkout address. Never a substitute for the server check. */
	approvedRuleIds?: string[];
}

export interface BillingMembershipSummary extends MembershipSummary {
	/** Opaque selector for this subscription's billing portal. It grants no authority by itself. */
	membershipKey: string;
	/** Whether the subscription currently grants content access. */
	hasAccess: boolean;
}

/**
 * The billing portal opens for one of the session's own Stripe customers.
 * `membershipKey` selects one owned subscription. Legacy rule-only requests
 * are accepted only when they unambiguously identify one Stripe customer.
 */
export interface PortalRouteInput {
	returnPath?: string;
	ruleId?: string;
	membershipKey?: string;
}

/*
 * The public `signin` route. The browser may send an address to mail a link
 * to, the token from a link, or nothing (to sign out). Nothing it sends is
 * trusted to grant anything: only completing a link adds a `member` subject.
 */
export interface SignInRequestInput {
	website?: string;
	humanToken?: string;
	action: "request";
	email: string;
	/** Where to send the reader after sign-in. Reduced to a pathname on this site. */
	returnPath?: string;
}

export interface SignInCompleteInput {
	action: "complete";
	token: string;
}

/** Prove a mailbox before a subscription purchase, including a prospective new member. */
export interface PurchaseVerificationRequestInput {
	website?: string;
	humanToken?: string;
	action: "request-purchase" | "request-signup";
	answers?: Record<string, unknown>;
	email: string;
	returnPath?: string;
	origin?: ContentLocator;
}

export interface SignOutInput {
	action: "signout";
}

/** "Sign out of my other devices": keeps the calling browser signed in. */
export interface SignOutOthersInput {
	action: "signout-others";
}

export type SignInRouteInput =
	| SignInRequestInput
	| PurchaseVerificationRequestInput
	| SignInCompleteInput
	| SignOutInput
	| SignOutOthersInput;

/**
 * What the `signin` route answers. `message` comes from a fixed set and
 * never says whether an address is known. `cookies` and `returnPath` are set
 * only by a completed sign-in or a sign-out.
 */
export interface SignInRouteOutput {
	ok: boolean;
	message: string;
	cookies?: CookieInstruction[];
	returnPath?: string;
}

export interface PortalRouteOutput {
	enabled: boolean;
	url?: string;
	error?: string;
}

export type CheckoutRouteInput = CheckoutCreateInput | CheckoutFinalizeInput;

export interface CheckoutRouteOutput {
	enabled: boolean;
	/** Subscription purchases need mailbox proof, never merely a Stripe return session. */
	verificationRequired?: boolean;
	verificationUrl?: string;
	managementUrl?: string;
	redirectUrl?: string;
	sessionId?: string;
	finalized?: boolean;
	cookies?: CookieInstruction[];
	error?: string;
}

export interface StripeWebhookRouteOutput {
	enabled: boolean;
	status: "disabled" | "ignored" | "processed" | "failed";
	message: string;
	processedSessionId?: string | null;
}

export interface EditorAccessStatusAction {
	label: string;
	description: string;
	rulesHref: string;
	tone?: "primary" | "secondary";
}

export interface EditorAccessStatusRouteOutput {
	contentId: string;
	collection: string;
	slug: string;
	title: string;
	state: "free" | "direct" | "inherited_collection" | "inherited_site" | "inherited_term" | "inherited_path" | "inherited_translation";
	effectiveScopeType: RuleScopeType | null;
	effectiveRule: RuleRecord | null;
	directRule: RuleRecord | null;
	collectionRule: RuleRecord | null;
	siteRule: RuleRecord | null;
	statusLabel: string;
	sourceLabel: string;
	priceLabel: string;
	modelLabel: string;
	summary: string;
	detail: string;
	actions: EditorAccessStatusAction[];
}

export interface EditorProtectionChange {
	scope: "content" | "collection" | TermScope;
	termId?: string;
	planId: string | null;
	expectedPlanId?: string | null;
}

/**
 * The entry editor's quick choice for this entry's own direct rule, without
 * visiting Access conditions: always free, any signed-in reader, or a plan.
 * `"none"` clears this entry's own rule, which falls back to whatever
 * broader rule (collection, site, term or a sibling translation) applies
 * next. Always one of these four; there is no partial or unknown state.
 */
export type QuickAccessChoice = "free" | "signed_in" | "plan" | "none";

export interface QuickProtectionChange {
	access: QuickAccessChoice;
	/** Required when `access` is `"plan"`. */
	planId?: string;
	/**
	 * Teaser length in paragraphs (Portable Text blocks), 0 to
	 * `MAX_TEASER_BLOCKS`. `null` clears a locked-view teaser back to the
	 * rule's plain word preview; `undefined` leaves it exactly as it was.
	 */
	previewBlocks?: number | null;
	/** Optimistic concurrency: the choice this edit was made from. */
	expectedAccess?: QuickAccessChoice;
	expectedPlanId?: string | null;
	expectedPreviewBlocks?: number | null;
}

/** The entry's own direct rule, summarised for the quick-settings field. */
export interface QuickProtectionState {
	access: QuickAccessChoice;
	planId: string | null;
	previewBlocks: number | null;
	maxPreviewBlocks: number;
	/**
	 * Set when this state was inherited from a sibling translation's direct
	 * rule rather than this entry's own (see `ContentTranslationContext`).
	 * Saving a quick change always writes this entry's own rule, which then
	 * wins over the translation's from then on.
	 */
	inheritedFromContentId: string | null;
}

export interface EditorProtection {
	rule: { scope: RuleScopeType; planId: string | null; planName: string | null; planNames?: string[]; requirement?: ReaderRequirement } | null;
	conflict?: string;
	/** This entry's own quick-settings state, for the Membership protection field. */
	quick: QuickProtectionState;
	terms: ProtectionTerm[];
	protections: Array<{
		scope: EditorProtectionChange["scope"];
		termId?: string;
		planId: string;
		planName: string | null;
		missingPlan: boolean;
	}>;
	plans: Array<{ id: string; label: string }>;
	previews: Array<{
		reader: string;
		body: "full" | "teaser" | "hidden" | "redirect";
		redirectTo?: string;
		teaser: string;
	}>;
	previewNote: string;
	coverage: Array<{ surface: string; evidence: "Measured" | "Declared" | "Unknown"; detail: string }>;
	/**
	 * Set when this entry's collection has a Portable Text field the
	 * database still shows as searchable. `null` when every body field is
	 * out of the index. `"unknown"` when the plugin's runtime could not
	 * inspect the database -- never claimed safe in that case, and a caller
	 * must show it distinctly from "nothing unsafe found". See
	 * protection-coverage.ts.
	 */
	searchWarning: { collection: string; fields: string[]; command: string; message: string } | "unknown" | null;
}

export interface AdminInteraction {
	type: "page_load" | "block_action" | "form_submit";
	page?: string;
	action_id?: string;
	block_id?: string;
	value?: unknown;
	values?: Record<string, unknown>;
}

export interface BlockResponse {
	blocks: Block[];
	toast?: {
		message: string;
		type: "success" | "error" | "info";
	};
}

export interface X402SettlementResult {
	ok: boolean;
	payerWallet?: string;
	network?: string;
	amountUsd: number;
	paymentRef?: string;
	paymentResponseHeader?: string;
	paymentRequired?: Record<string, unknown>;
	paymentRequiredHeader?: string;
	errorMessage?: string;
}
