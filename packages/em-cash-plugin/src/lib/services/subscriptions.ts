import { matchesTeamBilling, reconcileTeamBilling } from "./team-billing.js";
import { observeRecurringRevenue } from "./recurring-revenue.js";
import {
	createStripeBillingPortalSession,
	inspectStripeSubscriptionCheckout,
	retrieveStripeSubscription,
	type StripeSubscriptionSnapshot,
} from "../payments/stripe-subscriptions.js";
import { carriesTermsFlag, resolveCheckoutBaseUrl } from "../payments/stripe.js";
import { isCheckoutSessionId, RULE_ID_PATTERN } from "../content-locator.js";
import { toMinorUnits } from "../money.js";
import { normalizeEmail } from "../email.js";
import { planMemberIds } from "../member-tools/events.js";
import { billingMembershipKey, sessionBillingRecords } from "./billing-memberships.js";
import { verifyCheckoutPurchase, type VerifiedCheckoutPurchase } from "./verified-checkout-purchase.js";
import { queueMembershipNotice, queueSubscriptionLifecycle } from "./lifecycle-delivery.js";
import { entitlementStateFor } from "./subscription-access.js";
export { entitlementStateFor } from "./subscription-access.js";
import { sanitizeReturnPath } from "../return-path.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { subscriptionPriceFor } from "../subscription-plans.js";
import {
	SUBSCRIPTION_PAYMENT_REF_PREFIX,
	type CheckoutRouteOutput,
	type EmCashConfig,
	type EntitlementRecord,
	type EntitlementStatus,
	type PortalRouteOutput,
	type SessionSubject,
	type SubscriptionRecord,
} from "../types.js";
import {
	membershipEmailOccurrences,
	queueMembershipEmails,
	type MembershipEmailOccurrence,
	type MembershipEmailRuntime,
} from "./membership-emails.js";
import {
	CHECKOUT_RETURN_WINDOW_MS,
	currentSession,
	grantSessionSubject,
	returnSignInRefusal,
	RETURN_LINK_EXPIRED,
	RETURN_LINK_INVALID,
	RETURN_NOT_CONFIRMED,
	RETURN_NOT_GRANTED,
} from "./reader-session.js";

/**
 * A reader coming back from Stripe Checkout proves the purchase with the
 * session ID in the URL. That ID signs a browser in only for a short time,
 * so an old link from browser history cannot hand out access.
 */
export const SUBSCRIPTION_RETURN_WINDOW_MS = CHECKOUT_RETURN_WINDOW_MS;

/**
 * How many times one sync reads, fetches and saves before giving up with
 * `busy`. A pass is repeated only when another request saved the same
 * subscription in the meantime, either before this one's save or before its
 * entitlement write was confirmed. Each repeat therefore means some other
 * request made progress. Stripe sends a handful of events for one change
 * (subscription, invoice and checkout events, plus the reader's return), so
 * five passes covers that burst. A webhook that still ends `busy` fails and
 * Stripe delivers it again.
 */
const MAX_SYNC_ATTEMPTS = 5;

export type SubscriptionSyncOutcome =
	| {
			status: "synced";
			subscription: SubscriptionRecord;
			entitlement: EntitlementRecord;
			hasAccess: boolean;
	  }
	/** An EmDash Memberships subscription that is not payable yet, for example awaiting 3-D Secure. */
	| { status: "pending"; message: string }
	/** A subscription in this Stripe account that EmDash Memberships did not create. */
	| { status: "ignored"; message: string }
	/** A subscription that no longer matches the server-side rule. No access is granted. */
	| { status: "rejected"; message: string }
	/** Another request kept changing the same subscription. Worth retrying. */
	| { status: "busy" | "retry"; message: string }
	| { status: "disabled"; message: string };

/** Preserve old receipt addresses when a processor email changes. Removal needs ownership review. */
export function purchaseHoldEmails(previous: string[] | undefined, processorEmail: string | null): string[] {
	const email = normalizeEmail(processorEmail);
	const holds = previous ?? [];
	return email && !holds.includes(email) ? [...holds, email] : holds;
}

/** A reviewed invoice never grants access. Its decision controls only the purchase hold. */
export function canceledPaymentReview(snapshot: StripeSubscriptionSnapshot, now: Date, previous?: SubscriptionRecord | null) {
	const evidence = snapshot.canceledPayment;
	if (!evidence) return {};
	return {
		canceledPaymentNeedsReview: evidence.requiresReview &&
			(!evidence.reviewUntil || evidence.reviewUntil > now.toISOString()) &&
			!(evidence.reviewKey && previous?.canceledPaymentReviewed?.key === evidence.reviewKey),
		canceledPaymentReviewUntil: evidence.reviewUntil ?? null,
		canceledPaymentReviewKey: evidence.reviewKey ?? null,
	};
}

export function subscriptionPaymentRef(subscriptionId: string): string {
	return `${SUBSCRIPTION_PAYMENT_REF_PREFIX}${subscriptionId}`;
}

/**
 * Who holds a subscription's entitlement: the Stripe customer that pays for
 * it. The email on the record is for the site owner only. Stripe does not
 * verify the email typed at checkout, so it never decides access.
 */
export function subjectFor(
	record: Pick<SubscriptionRecord, "id" | "stripeCustomerId">,
): SessionSubject {
	return {
		subjectType: "user",
		subjectId: `stripe:${record.stripeCustomerId ?? record.id}`,
	};
}

/**
 * Stripe moves the billing period forward as soon as a renewal is due,
 * before the renewal has been paid. So the period only counts as paid when
 * the subscription is in a trial or its latest invoice is paid. Otherwise
 * the earlier paid-through date stands.
 *
 * It never moves back. Stripe can shorten the current period of a member
 * who has paid further ahead, for example when the owner adds a trial to an
 * existing subscription or resets its billing date. The reader paid for the
 * earlier date, and moving back would also take the time already paid for
 * out of a failed renewal's grace.
 */
export function paidThroughFor(
	snapshot: StripeSubscriptionSnapshot,
	previous: string | null,
): string | null {
	if (snapshot.status === "canceled" && snapshot.canceledPayment?.paidThrough) {
		const end = snapshot.canceledPayment.paidThrough;
		return previous && Date.parse(previous) > Date.parse(end) ? previous : end;
	}
	const periodIsCovered =
		snapshot.status === "trialing" ||
		(snapshot.status === "active" && snapshot.latestInvoicePaid);
	if (periodIsCovered && snapshot.currentPeriodEnd) {
		const keepPrevious =
			previous !== null &&
			new Date(previous).getTime() > new Date(snapshot.currentPeriodEnd).getTime();
		return keepPrevious ? previous : snapshot.currentPeriodEnd;
	}
	return previous;
}


/**
 * Creates the entitlement of a subscription the importer adopted, if it has
 * none: one per subscription, held by its Stripe customer, as for any
 * subscription, but at `amountUsd: 0` and marked `importedAt`. An import is
 * not a sale, so the caller records no payment event and no purchase.
 *
 * The importer calls this after writing the subscription record, and the
 * sync calls it whenever it finds an imported record with no entitlement
 * (a webhook that arrived between the two writes, or a retry after the
 * importer stopped between them). `createOnceForPayment` looks for an
 * existing entitlement first and creates under a fixed ID with
 * compare-and-set, so racing callers make one. `created` is false when one
 * already existed; it is returned as found, and the caller decides whether
 * to bring it in line.
 */
export async function createImportedEntitlement(input: {
	repositories: EmCashRepositories;
	record: SubscriptionRecord;
	state: { status: EntitlementStatus; expiresAt: string };
	nowIso: string;
}): Promise<{ record: EntitlementRecord; created: boolean }> {
	const { record, state } = input;
	return input.repositories.entitlements.createOnceForPayment({
		...subjectFor(record),
		contentId: "*",
		ruleScopeType: record.ruleScopeType,
		ruleScopeKey: record.ruleScopeKey,
		ruleModel: "subscription",
		accessType: "subscription",
		source: "stripe",
		status: state.status,
		amountUsd: 0,
		paymentRef: subscriptionPaymentRef(record.id),
		createdAt: input.nowIso,
		expiresAt: state.expiresAt,
		importedAt: record.importedAt ?? input.nowIso,
	});
}

/** Authenticates a first purchase's frozen sale; older Checkouts use their current rule. */
async function buildFirstSeenRecord(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	snapshot: StripeSubscriptionSnapshot;
	emailHint: string | null;
	nowIso: string;
}): Promise<
	| { ok: true; record: SubscriptionRecord }
	| { ok: false; outcome: Exclude<SubscriptionSyncOutcome, { status: "synced" }> }
> {
	const { snapshot } = input;
	const proof = await verifyCheckoutPurchase(input);
	if (proof.status === "rejected" || proof.status === "pending" || proof.status === "retry") {
		return { ok: false, outcome: { status: proof.status, message: proof.message } };
	}
	const ruleId = snapshot.metadata.ruleId?.trim();
	if (proof.status === "legacy" && (!ruleId || snapshot.metadata.ruleModel !== "subscription")) {
		return {
			ok: false,
			outcome: {
				status: "ignored",
				message: "Stripe subscription was not created by EmDash Memberships.",
			},
		};
	}

	const reject = (message: string) =>
		({ ok: false, outcome: { status: "rejected", message } }) as const;

	let sale: Omit<VerifiedCheckoutPurchase, "verifiedEmailKey">;
	if (proof.status === "verified") {
		// Checkout sold these immutable terms. Editing or deleting the plan
		// while its payment is pending must never take away a paid purchase.
			sale = proof.purchase;
	} else {
		const rule = await input.repositories.rules.get(ruleId!);
		if (!rule || rule.model !== "subscription") {
			return reject("Stripe subscription refers to a membership rule that no longer exists.");
		}
		if (
			snapshot.metadata.ruleScopeType !== rule.scopeType ||
			snapshot.metadata.ruleScopeKey !== rule.scopeKey
		) {
			return reject("Stripe subscription metadata no longer matches the server-side access rule.");
		}
		if (!snapshot.interval) {
			return reject("Stripe subscription has no monthly or yearly billing interval.");
		}
		// EmDash Memberships creates every subscription to bill once per interval. Any other
		// count means this is not the subscription the rule sold.
		if (snapshot.intervalCount !== 1) {
			return reject("Stripe subscription bills more than one interval at a time, which the membership rule does not offer.");
		}
		const priceUsd = subscriptionPriceFor(rule, snapshot.interval);
		if (priceUsd === null) {
			return reject("Stripe subscription uses a billing interval the membership rule does not offer.");
		}
		if (
			snapshot.currency !== input.config.currency ||
			snapshot.unitAmount !== toMinorUnits(priceUsd)
		) {
			return reject("Stripe subscription price does not match the server-side access rule.");
		}
		sale = {
			ruleId: rule.id, ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey,
			interval: snapshot.interval, priceUsd, currency: input.config.currency,
			termsRequired: carriesTermsFlag(snapshot.metadata),
		};
	}
	if (proof.status === "legacy" && snapshot.status !== "active" && snapshot.status !== "trialing") {
		return {
			ok: false,
			outcome: {
				status: "pending",
				message: `Stripe subscription ${snapshot.id} is ${snapshot.status}, so no access was granted yet.`,
			},
		};
	}
	const paidThrough = paidThroughFor(snapshot, null);
	if (!paidThrough && proof.status === "legacy") {
		return {
			ok: false,
			outcome: {
				status: "pending",
				message: `Stripe subscription ${snapshot.id} has no paid invoice yet.`,
			},
		};
	}

	return {
		ok: true,
		record: {
			id: snapshot.id,
			stripeCustomerId: snapshot.customerId,
			email: proof.status === "verified" ? proof.purchase.verifiedEmailKey : snapshot.email ?? input.emailHint,
			...(proof.status === "verified" ? {
				verifiedCheckoutEmail: proof.purchase.verifiedEmailKey,
				firstPaidAt: proof.purchase.initialPaidAt ?? snapshot.positiveInvoicePaidAt ?? null,
				...(proof.purchase.initialChargeUsd !== undefined ? { initialChargeUsd: proof.purchase.initialChargeUsd } : {}),
				...(proof.purchase.origin ? { checkoutOrigin: proof.purchase.origin } : {}),
			} : {}),
			...(sale.team ? { team: sale.team, teamManaged: true } : {}),
			ruleId: sale.ruleId,
			ruleScopeType: sale.ruleScopeType,
			ruleScopeKey: sale.ruleScopeKey,
			interval: sale.interval,
			priceUsd: sale.priceUsd,
			currency: sale.currency,
			status: snapshot.status,
			currentPeriodEnd: snapshot.currentPeriodEnd,
			paidThrough,
			cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
			endedAt: snapshot.endedAt,
			createdAt: input.nowIso,
			updatedAt: input.nowIso,
			// Created with the terms tick box required, which Stripe cannot complete
			// without the tick. Set once, when the subscription is first seen.
			...(sale.termsRequired ? { termsAcceptedAt: input.nowIso } : {}),
		},
	};
}

/** Whether a sync would store anything new, leaving aside when it ran. */
function sameStripeState(left: SubscriptionRecord, right: SubscriptionRecord): boolean {
	return (
		left.team?.seats === right.team?.seats &&
		left.team?.pending?.id === right.team?.pending?.id &&
		left.stripeCustomerId === right.stripeCustomerId &&
		left.email === right.email &&
		left.firstPaidAt === right.firstPaidAt &&
		left.membershipJoinedAt === right.membershipJoinedAt &&
		left.canceledPaymentNeedsReview === right.canceledPaymentNeedsReview &&
		left.canceledPaymentReviewKey === right.canceledPaymentReviewKey &&
		left.canceledPaymentReviewUntil === right.canceledPaymentReviewUntil &&
		left.purchaseHoldEmails === right.purchaseHoldEmails &&
		left.revenueHistory === right.revenueHistory &&
		left.trialStartedAt === right.trialStartedAt &&
		left.status === right.status &&
		Boolean(left.billingPaused) === Boolean(right.billingPaused) &&
		left.currentPeriodEnd === right.currentPeriodEnd &&
		left.paidThrough === right.paidThrough &&
		(left.cancelAt ?? null) === (right.cancelAt ?? null) &&
		left.cancelAtPeriodEnd === right.cancelAtPeriodEnd &&
		left.cancellationScheduled === right.cancellationScheduled && left.endedOccurrence === right.endedOccurrence &&
		left.endedAt === right.endedAt
	);
}

/**
 * Brings EmDash Memberships in line with Stripe for one subscription.
 *
 * Every caller (the checkout return, and each webhook event) goes through
 * here. It always reads the subscription from Stripe again, so events that
 * arrive late, twice or out of order all converge on the same state.
 *
 * A first purchase is checked against its authenticated frozen sale (or the
 * current rule for older Checkouts). Afterwards the stored record is the authority, so a
 * subscriber keeps the price and scope they signed up for when the owner
 * edits the rule.
 *
 * Each pass reads the stored record and its revision, then fetches the
 * subscription from Stripe, then saves with compare-and-set against the
 * revision read before the fetch. A save that succeeds proves no other save
 * happened between this request's read and its write, so every snapshot
 * already stored was fetched before this one: an older snapshot can never
 * overwrite a newer one. A failed save repeats the whole pass, fetch
 * included. The common path still fetches from Stripe once.
 *
 * The entitlement is written after the record, outside the compare-and-set.
 * So after writing it the pass reads the record's revision again. If another
 * sync has saved since, this request's entitlement write may have landed
 * after that sync's, so the pass repeats and rewrites the entitlement from
 * fresh state. The sync whose confirmation succeeds wrote last.
 *
 * Side effects (analytics and the readers list) belong to the change a save
 * made, from the stored `previous` record to the new one. Compare-and-set
 * lets exactly one request save each change, and a repeated pass starts from
 * the record already saved, so a renewal is counted once however many
 * passes run.
 */
export async function syncSubscription(input: SyncSubscriptionInput): Promise<SubscriptionSyncOutcome> {
	const result = await input.repositories.paymentHistory.whileRetained(subscriptionPaymentRef(input.subscriptionId), () => syncAndNotify(input));
	return result ?? { status: "ignored", message: "This account was erased." };
}

async function syncAndNotify(input: SyncSubscriptionInput): Promise<SubscriptionSyncOutcome> {
	const occurrences: MembershipEmailOccurrence[] = [];
	try {
		return await runSubscriptionSync(input, occurrences);
	} finally {
		// After the state is stored, and whatever the outcome: a change that
		// was saved has happened, even if a later step of the sync failed.
		// Never throws, so it cannot change the outcome or fail a webhook.
		if (input.emails && occurrences.length > 0) {
			await queueMembershipEmails({
				repositories: input.repositories,
				config: input.config,
				runtime: input.emails,
				occurrences,
				now: input.now,
			});
		}
	}
}

export interface SyncSubscriptionInput {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	subscriptionId: string;
	/** `reconcile` is the owner's "Check against Stripe" after an import. */
	source: "return" | "webhook" | "reconcile";
	emailHint?: string | null;
	/** Stripe sent a signed trial_will_end signal. The event body does not supply the date or recipient. */
	trialEnding?: boolean;
	/**
	 * Sends membership emails for the changes this sync saves. Left out by
	 * the importer and by "Check against Stripe", which send nothing.
	 */
	emails?: MembershipEmailRuntime;
	now?: Date;
}

/**
 * The sync itself. Each change it saves adds the membership emails it calls
 * for to `occurrences`; `syncSubscription` sends them once the sync is done.
 */
async function runSubscriptionSync(
	input: SyncSubscriptionInput,
	occurrences: MembershipEmailOccurrence[],
): Promise<SubscriptionSyncOutcome> {
	const { repositories, config } = input;
	const now = input.now ?? new Date();
	const nowIso = now.toISOString();

	for (let attempt = 0; attempt < MAX_SYNC_ATTEMPTS; attempt += 1) {
		// Read before fetching. The order is what makes the save below safe.
		const stored = await repositories.subscriptions.getVersioned(input.subscriptionId);
		const previous = stored?.record ?? null;

		const fetched = await retrieveStripeSubscription({
			config,
			subscriptionId: input.subscriptionId,
			...(previous?.importSource ? { checkCanceledPayment: true } : {}),
		});
		if (!fetched.enabled) {
			return { status: "disabled", message: fetched.error ?? "Stripe is not configured" };
		}
		const snapshot = fetched.subscription;
		if (!snapshot || snapshot.id !== input.subscriptionId) {
			return {
				status: "rejected",
				message: fetched.error ?? "Stripe subscription could not be read.",
			};
		}

		let record: SubscriptionRecord;
		if (previous) {
			if (previous.stripeCustomerId && snapshot.customerId &&
				previous.stripeCustomerId !== snapshot.customerId) {
				return { status: "rejected", message: "Stripe subscription customer conflicts with its saved identity. Review the member mapping." };
			}
			if (previous.managedPriceId && (snapshot.priceId !== previous.managedPriceId || snapshot.itemId !== previous.managedItemId ||
				snapshot.unitAmount !== toMinorUnits(previous.priceUsd) || snapshot.currency !== (previous.currency ?? "usd") || snapshot.interval !== previous.interval)) {
				return { status: "rejected", message: "Stripe billing no longer matches the confirmed membership change. Review the saved price." };
			}
			if (!matchesTeamBilling(previous, snapshot)) {
				return { status: "rejected", message: "Stripe team price or subscription item conflicts with the saved sale." };
			}
			record = {
				...previous,
				...(previous.team ? { team: reconcileTeamBilling(previous.team, snapshot, now) } : {}),
				...(previous.firstPaidAt === null && snapshot.positiveInvoicePaidAt ? { firstPaidAt: snapshot.positiveInvoicePaidAt } : {}),
				...canceledPaymentReview(snapshot, now, previous),
				...(previous.importSource && snapshot.customerId === previous.stripeCustomerId
					? { purchaseHoldEmails: purchaseHoldEmails(previous.purchaseHoldEmails, snapshot.email) } : {}),
				stripeCustomerId: snapshot.customerId ?? previous.stripeCustomerId,
				email: previous.email ?? snapshot.email ?? input.emailHint ?? null,
				status: snapshot.unsupportedFeatures?.includes("paused_collection") && snapshot.status !== "canceled" ? "paused" : snapshot.status,
				billingPaused: snapshot.unsupportedFeatures?.includes("paused_collection") && snapshot.status !== "canceled",
				currentPeriodEnd: snapshot.currentPeriodEnd,
				paidThrough: paidThroughFor(snapshot, previous.paidThrough),
				cancelAtPeriodEnd: snapshot.cancelAtPeriodEnd,
				...(previous.importBatchId || previous.cancelAt || snapshot.cancelAt ? { cancelAt: snapshot.cancelAt ?? null } : {}),
				endedAt: snapshot.endedAt,
				updatedAt: nowIso,
			};
		} else {
			const built = await buildFirstSeenRecord({
				repositories,
				config,
				snapshot,
				emailHint: input.emailHint ?? null,
				nowIso,
			});
			if (!built.ok) return built.outcome;
			record = built.record;
		}

		if (!record.importSource && record.firstPaidAt === undefined && (record.trialStartedAt || snapshot.trialStartedAt) && snapshot.positiveInvoicePaidAt) {
			record.firstPaidAt = snapshot.positiveInvoicePaidAt;
		}
		// Keep the original Stripe creation instant even when an old membership was adopted later.
		if (!record.membershipJoinedAt && snapshot.createdAt) record.membershipJoinedAt = snapshot.createdAt;
		observeRecurringRevenue(record, previous, snapshot);
		const emailKey = normalizeEmail(record.email);
		const identityConflict = {
			status: "rejected" as const,
			message: "Stripe subscription email conflicts with its saved customer identity. Review the member mapping.",
		};
		let needsReaderIdentity = false;
		if (record.stripeCustomerId && emailKey) {
			const reader = await repositories.readers.findByStripeCustomerId(record.stripeCustomerId);
			if (reader?.email && normalizeEmail(reader.email) !== emailKey) return identityConflict;
			needsReaderIdentity = !reader?.email;
		}

		const terminal = ["canceled", "incomplete_expired"].includes(record.status);
		const scheduled = !terminal && (record.cancelAtPeriodEnd || !!record.cancelAt);
		if (scheduled && !previous?.cancellationScheduled && (!previous || !(previous.cancelAtPeriodEnd || previous.cancelAt))) {
			record.cancellationScheduled = { occurrence: record.id + "/" + (stored?.revision ?? "first"), at: nowIso };
		} else if (!scheduled) delete record.cancellationScheduled;
		if (terminal && previous && !["incomplete", "incomplete_expired", "canceled"].includes(previous.status)) {
			record.endedOccurrence = { occurrence: record.id + "/" + stored!.revision, at: record.endedAt ?? nowIso };
		} else if (!terminal) delete record.endedOccurrence;

		// Stripe sends several events for one change, and all but the first
		// find nothing new. Those leave the record alone. Saving it anyway
		// would give it a new revision each time, and deliveries arriving
		// together would keep failing each other's confirmation below.
		if (emailKey && !(record.importSource && input.source === "reconcile")) await repositories.refreshMemberPlans(emailKey, { baseline: true });
		let savedRevision: string | null;
		// True when this pass stored a change. Only such a pass sends email.
		let savedChange = false;
		if (stored && previous && sameStripeState(previous, record)) {
			record = previous;
			savedRevision = stored.revision;
		} else {
			savedRevision = await repositories.subscriptions.saveIfUnchanged(
				record,
				stored?.revision ?? null,
			);
			if (!savedRevision) continue;
			savedChange = true;
		}

		// Identity is independent of sale accounting. Every sync repairs a
		// missing mapping after an interrupted purchase or import, even when
		// the subscription and its entitlement already exist. recordIdentity
		// preserves existing ownership; check its winner after a concurrent create.
		if (needsReaderIdentity && record.stripeCustomerId && emailKey) {
			const reader = await repositories.readers.recordIdentity({
				email: emailKey,
				stripeCustomerId: record.stripeCustomerId,
				now,
			});
			if (reader.stripeCustomerId !== record.stripeCustomerId ||
				normalizeEmail(reader.email) !== emailKey) return identityConflict;
		}

		const state = entitlementStateFor({
			record,
			graceDays: config.subscriptionGraceDays,
			now,
		});
		const subject = subjectFor(record);
		const paymentRef = subscriptionPaymentRef(record.id);
		const analyticsMetadata = {
			finalizationSource: input.source,
			paymentRef,
			ruleScopeType: record.ruleScopeType,
			ruleScopeKey: record.ruleScopeKey,
			ruleModel: "subscription" as const,
			subscriptionId: record.id,
			interval: record.interval,
		};

		// One entitlement per subscription, updated in place. It is created
		// here whenever it is missing, so a request that stopped between
		// saving the subscription and creating the entitlement heals itself
		// on the next event.
		const entitlementState = {
			ruleScopeType: record.ruleScopeType, ruleScopeKey: record.ruleScopeKey,
			status: state.status,
			expiresAt: state.expiresAt,
			...subject,
		};
		let entitlement = await repositories.entitlements.updateByPaymentRef(
			paymentRef,
			entitlementState,
		);
		// Preserve the actual promotional sale amount if entitlement creation
		// needs a retry, including after the first invoice or discount has gone.
		const chargedUsd = record.initialChargeUsd ?? (record.status === "trialing" ? 0 : record.priceUsd * (record.team?.seats ?? 1));
		// True when this pass created the entitlement of a subscription bought
		// here, which is the sale.
		let recordedSale = false;
		// True when this pass found an imported subscription with no
		// entitlement: it is finishing an interrupted import, which sends no
		// email, whichever request ends up creating the entitlement.
		const importedEntitlementCreated = !entitlement && Boolean(record.importSource);
		if (!entitlement) {
			// An adopted subscription's entitlement is created the importer's
			// way: an import is not a sale, so nothing is recorded for it.
			// A renewal paid since the record was written is still recorded
			// below, as a renewal, as after a trial.
			const creation = record.importSource
				? await createImportedEntitlement({ repositories, record, state, nowIso })
				: await repositories.entitlements.createOnceForPayment({
						...subject,
						contentId: "*",
						ruleScopeType: record.ruleScopeType,
						ruleScopeKey: record.ruleScopeKey,
						ruleModel: "subscription",
						accessType: "subscription",
						source: "stripe",
						status: state.status,
						amountUsd: chargedUsd,
						paymentRef,
						createdAt: nowIso,
						expiresAt: state.expiresAt,
					});
			entitlement = creation.record;
			if (creation.created) {
				recordedSale = !record.importSource;
			} else {
				// Another request created it between this pass's update and its
				// create, from a record that may be older than this one. Bring it
				// in line with the record this pass saved.
				entitlement =
					(await repositories.entitlements.updateByPaymentRef(paymentRef, entitlementState)) ??
					entitlement;
			}
		}

		// Side effects of the change this save made. They run before the
		// confirmation below because the change has happened whether or not
		// another sync saves after it, and a repeated pass will not see it
		// again: its `previous` is the record saved here or a later one.
		if (recordedSale) {
			await repositories.analytics.record({
				type: "stripe_paid",
				contentId: null,
				method: "stripe",
				amountUsd: chargedUsd,
				metadata: analyticsMetadata,
			});
			await repositories.readers.recordPurchase({
				// Identity was established above; accounting must never relink it.
				email: null,
				stripeCustomerId: record.stripeCustomerId,
				wallet: null,
				amountUsd: chargedUsd,
			});
		}

		if (previous && !recordedSale) {
			const renewed =
				record.status === "active" &&
				record.paidThrough !== null &&
				(previous.paidThrough === null
					? Boolean(previous.importSource)
					: record.paidThrough > previous.paidThrough);
			if (renewed) {
			const renewedAmountUsd = record.initialChargeUsd !== undefined && snapshot.currency === record.currency &&
				snapshot.latestInvoiceAmountPaid != null
					? snapshot.latestInvoiceAmountPaid / 100
					: record.priceUsd * (record.team?.seats ?? 1);
				entitlement =
					(await repositories.entitlements.updateByPaymentRef(paymentRef, {
						amountUsd: renewedAmountUsd,
					})) ?? entitlement;
				await repositories.analytics.record({
					type: "subscription_renewed",
					contentId: null,
					method: "stripe",
					amountUsd: renewedAmountUsd,
					metadata: analyticsMetadata,
				});
				await repositories.readers.recordPurchase({
					email: null,
					stripeCustomerId: record.stripeCustomerId,
					wallet: null,
					amountUsd: renewedAmountUsd,
				});
			}
			const wasLive = ["active", "trialing", "past_due"].includes(previous.status);
			if (wasLive && state.status !== "active") {
				await repositories.analytics.record({
					type: "subscription_ended",
					contentId: null,
					method: "stripe",
					amountUsd: null,
					metadata: analyticsMetadata,
				});
			}
		}

		// The emails this change calls for. Collected before the confirmation
		// for the same reason as the side effects above; sent once the sync
		// is done.
		if (savedChange && input.emails) {
			occurrences.push(
				...membershipEmailOccurrences({
					previous,
					record,
					snapshot,
					source: input.source,
					importedEntitlementCreated,
					accessUntil: state.expiresAt,
					now,
				}),
			);
		}

		// Confirm the entitlement was written from the latest record. If
		// another sync saved after this one, go round again.
		if ((await repositories.subscriptions.getRevision(record.id)) !== savedRevision) continue;

		const identity = { email: normalizeEmail(record.email), resource: record.id };
		if (record.cancellationScheduled) await repositories.memberEvent({ type: "subscription.cancel_scheduled", ...identity, ...record.cancellationScheduled });
		if (record.endedOccurrence) await repositories.memberEvent({ type: "subscription.ended", ...identity, ...record.endedOccurrence });
		if (record.team && !record.importSource) await repositories.memberEvent({ type: "team.created", email: record.verifiedCheckoutEmail,
			resource: record.id, occurrence: record.id, at: record.createdAt });
		await repositories.memberEvent({ type: "subscription.updated", ...(record.importSource && input.source === "reconcile" && { deferPlan: { kind: "subscription" as const, id: record.id } }), email: normalizeEmail(record.email), resource: record.id,
			...(record.team?.members.length && { planDependents: await planMemberIds(record.team.members) }),
			occurrence: record.id + "/" + savedRevision, at: record.updatedAt });
		if (input.emails && record.team?.lastSeatChange && record.verifiedCheckoutEmail) {
			try {
				await queueMembershipNotice({
					repositories, config, runtime: input.emails, kind: "member.team_changed",
					eventId: `team:${record.id}:seats:${record.team.lastSeatChange.id}`,
					recipient: record.verifiedCheckoutEmail,
					planName: (await repositories.rules.get(record.ruleId))?.name ?? "Membership",
					actionPath: config.signInPath, now,
				});
			} catch { input.emails.log?.warn("A team seat-change notice could not be queued."); }
		}

		if (input.emails && input.source === "webhook" && !importedEntitlementCreated &&
			(input.trialEnding || record.status === "canceled" || record.cancelAtPeriodEnd)) {
			await queueSubscriptionLifecycle({
				repositories, config, runtime: input.emails, record, snapshot, now,
				trialEnding: input.trialEnding === true,
			});
		}

		return {
			status: "synced",
			subscription: record,
			entitlement,
			hasAccess: state.status === "active" && state.expiresAt > nowIso,
		};
	}

	return {
		status: "busy",
		message: `Stripe subscription ${input.subscriptionId} is being updated by another request. Try again.`,
	};
}

/**
 * Finishes a subscription checkout when the reader returns from Stripe, and
 * signs the browser that paid in as the subscriber.
 *
 * A fresh link brings the subscription in line with Stripe whichever
 * browser opens it. The original browser, or another browser that has proved
 * the authenticated sale's unchanged canonical mailbox, can sign in.
 * An expired link does nothing: the webhook keeps the
 * subscription itself up to date.
 */
export async function finalizeSubscriptionCheckout(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	sessionId: string;
	/** The returning browser's request. Required to sign a browser in. */
	request?: Request | null;
	secureCookies?: boolean;
	/** Sends the welcome emails when the return is the first to see the subscription. */
	emails?: MembershipEmailRuntime;
	now?: Date;
}): Promise<CheckoutRouteOutput> {
	const now = input.now ?? new Date();
	if (!isCheckoutSessionId(input.sessionId)) {
		return { enabled: true, finalized: false, error: RETURN_LINK_INVALID };
	}
	const inspected = await inspectStripeSubscriptionCheckout({
		config: input.config,
		sessionId: input.sessionId,
	});
	if (!inspected.enabled || !inspected.subscriptionId) {
		return {
			enabled: inspected.enabled,
			finalized: false,
			error: inspected.error ?? "Stripe session has no subscription.",
		};
	}
	const createdMs = inspected.createdAt ? new Date(inspected.createdAt).getTime() : Number.NaN;
	if (!Number.isFinite(createdMs) || now.getTime() - createdMs > SUBSCRIPTION_RETURN_WINDOW_MS) {
		return { enabled: true, finalized: false, error: RETURN_LINK_EXPIRED };
	}

	const outcome = await syncSubscription({
		repositories: input.repositories,
		config: input.config,
		subscriptionId: inspected.subscriptionId,
		source: "return",
		emailHint: inspected.email,
		emails: input.emails,
		now,
	});
	if (outcome.status === "disabled") {
		return { enabled: false, finalized: false, error: outcome.message };
	}
	if (outcome.status !== "synced") {
		// The outcome's own message names the Stripe subscription, for the
		// webhook log. This one goes to the browser, so it names nothing.
		return {
			enabled: true,
			finalized: false,
			error:
				outcome.status === "pending" || outcome.status === "busy" || outcome.status === "retry"
					? RETURN_NOT_CONFIRMED
					: RETURN_NOT_GRANTED,
		};
	}
	if (!outcome.hasAccess) {
		return {
			enabled: true,
			finalized: false,
			error: "Stripe subscription is not active.",
		};
	}

	await input.repositories.memberEvent({ type: "checkout.completed", email: normalizeEmail(outcome.subscription.email), resource: outcome.subscription.id,
		occurrence: input.sessionId, at: inspected.createdAt ?? now.toISOString() });
	let refusal = returnSignInRefusal({
		createdAt: inspected.createdAt,
		clientReferenceId: inspected.clientReferenceId,
		request: input.request ?? null,
		now,
	});
	// An idempotent pending Checkout may have started in another browser.
	// Only persisted, processor-bound sale proof plus this browser's verified
	// mailbox can replace its original cookie. Editable Stripe metadata or
	// customer email alone cannot transfer an adopted member's account.
	const verifiedEmail = normalizeEmail(outcome.subscription.verifiedCheckoutEmail);
	if (refusal && refusal !== RETURN_LINK_EXPIRED && input.request && verifiedEmail &&
		normalizeEmail(outcome.subscription.email) === verifiedEmail) {
		const current = await currentSession(input.repositories, input.request, now);
		if (current?.session.subjects.some((subject) =>
			subject.subjectType === "member" && subject.subjectId === `member:${verifiedEmail}`)) {
			refusal = null;
		}
	}
	if (refusal) {
		return { enabled: true, finalized: false, error: refusal };
	}

	const cookie = await input.repositories.paymentHistory.whileRetained(subscriptionPaymentRef(outcome.subscription.id), () => grantSessionSubject({
		repositories: input.repositories,
		request: input.request ?? null,
		subject: subjectFor(outcome.subscription),
		secureCookies: input.secureCookies ?? false,
		now,
	}));
	return cookie ? { enabled: true, finalized: true, cookies: [cookie] } : { enabled: true, finalized: false, error: RETURN_NOT_GRANTED };
}

// Kept as an export here so existing imports keep working.
export { sanitizeReturnPath };

const LIVE_SUBSCRIPTION_STATUSES = new Set(["active", "trialing", "past_due", "unpaid", "paused", "incomplete"]);

const NO_MEMBERSHIP = "No membership is linked to this browser.";

/**
 * Opens Stripe's billing portal for a membership held by this browser's
 * session, where the reader can change their card or cancel.
 *
 * The customer is found from owned Stripe subjects and the canonical
 * readers of this session's proved mailboxes, never a typed email.
 * An opaque membership key selects the
 * intended customer; old rule-only requests must be unambiguous. Content
 * entitlement expiry never prevents managing an owned billing record.
 */
export async function openBillingPortal(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	request: Request;
	returnPath?: unknown;
	ruleId?: unknown;
	membershipKey?: unknown;
	now?: Date;
}): Promise<PortalRouteOutput> {
	if (
		input.ruleId !== undefined &&
		(typeof input.ruleId !== "string" || !RULE_ID_PATTERN.test(input.ruleId))
	) {
		return { enabled: true, error: NO_MEMBERSHIP };
	}
	const ruleId = input.ruleId as string | undefined;
	if (input.membershipKey !== undefined &&
		(typeof input.membershipKey !== "string" || !/^[a-f0-9]{64}$/.test(input.membershipKey))) {
		return { enabled: true, error: NO_MEMBERSHIP };
	}
	const current = await currentSession(input.repositories, input.request, input.now);
	if (!current) {
		return { enabled: true, error: NO_MEMBERSHIP };
	}

	const subscriptions = await sessionBillingRecords(input.repositories, current.session.subjects);
	let chosen: SubscriptionRecord | undefined;
	if (input.membershipKey) {
		for (const record of subscriptions) {
			if ((!ruleId || record.ruleId === ruleId) &&
				await billingMembershipKey(record.id) === input.membershipKey) {
				chosen = record;
				break;
			}
		}
	} else {
		const candidates = subscriptions.filter((record) =>
			ruleId ? record.ruleId === ruleId : LIVE_SUBSCRIPTION_STATUSES.has(record.status));
		if (new Set(candidates.map((record) => record.stripeCustomerId)).size > 1) {
			return { enabled: true, error: "Choose the membership you want to manage on your account page." };
		}
		chosen = candidates[0];
	}
	const customerId = chosen?.stripeCustomerId;
	if (!customerId) {
		return { enabled: true, error: NO_MEMBERSHIP };
	}

	const { baseUrl, error } = resolveCheckoutBaseUrl({
		config: input.config,
		request: input.request,
	});
	if (!baseUrl) {
		return {
			enabled: true,
			error: error ?? "Unable to determine the billing portal return URL.",
		};
	}
	const base = new URL(baseUrl);
	const returnUrl = new URL(sanitizeReturnPath(input.returnPath), base);
	if (returnUrl.origin !== base.origin) {
		return { enabled: true, error: "The return path must stay on this site." };
	}

	return createStripeBillingPortalSession({
		config: input.config,
		customerId,
		returnUrl: returnUrl.toString(),
	});
}
