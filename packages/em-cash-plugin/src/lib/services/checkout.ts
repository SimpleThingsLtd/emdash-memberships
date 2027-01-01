import { oneTimeOfferCatalogue } from "../offers/public.js";
import { startOneTimeOffer } from "../offers/one-time-checkout.js";
import { verifyOneTimeSale } from "../offers/one-time-sale.js";
import { toMinorUnits } from "../money.js";
import { SUBSCRIPTION_EVENT_TYPES, INVOICE_EVENT_TYPES, CHECKOUT_EVENT_TYPES } from "../payments/stripe-events.js";
import type {
	CheckoutCreateInput,
	CheckoutPlanCreateInput,
	CheckoutRouteInput,
	CheckoutRouteOutput,
	ContentLocator,
	EntitlementRecord,
	RuleRecord,
	StripeWebhookRouteOutput,
	TrustedCheckoutContent,
} from "../types.js";
import type { OneTimePriceSale } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { EmCashConfig } from "../types.js";
import { publicAccess } from "../access-rules.js";
import {
	classifyStripeSecretKeyMode,
	createStripeCheckoutSession,
	finalizeStripeCheckoutSession,
	getStripeSecretKeyConfigurationError,
	safeStripeMessage,
} from "../payments/stripe.js";
import { subscriptionIdFromInvoice } from "../payments/stripe-subscriptions.js";
import { startVerifiedSubscriptionCheckout } from "./subscription-checkout.js";
import { protectionPlans } from "./protection-plan.js";
import { isCheckoutSessionId, isValidCollectionSlug } from "../content-locator.js";
import { requestUsesSecureTransport } from "../http-origin.js";
import { returnPathname } from "../return-path.js";
import { isSubscriptionRule, subscriptionPriceFor } from "../subscription-plans.js";
import { sessionMemberEmail } from "./membership-requests.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";
import {
	finalizeSubscriptionCheckout,
	subjectFor,
	subscriptionPaymentRef,
	syncSubscription,
	type SubscriptionSyncOutcome,
} from "./subscriptions.js";
import {
	grantSessionSubject,
	returnSignInRefusal,
	RETURN_LINK_INVALID,
	RETURN_REFUNDED,
} from "./reader-session.js";
import { maybeSignOutEndedSubscriptionReader } from "./membership-signout.js";
import type { KVAccess } from "emdash";

function hasValidStripeWebhookSecret(stripeWebhookSecret: string | null): boolean {
	return Boolean(stripeWebhookSecret?.startsWith("whsec_"));
}

export type TrustedCheckoutContentResolver = (
	locator: ContentLocator,
) => Promise<TrustedCheckoutContent | null>;

function sameMoney(left: number, right: number): boolean {
	return Math.round(left * 100) === Math.round(right * 100);
}

function validateFinalizedSessionAgainstCurrentState(input: {
	hasFrozenPrice: boolean;
	finalized: Awaited<ReturnType<typeof finalizeStripeCheckoutSession>>;
	content: TrustedCheckoutContent;
	rule: RuleRecord;
}): string | null {
	const { finalized, content, rule } = input;
	if (
		finalized.collection !== content.collection ||
		finalized.entryId !== content.entryId ||
		finalized.slug !== content.slug ||
		finalized.contentId !== content.contentId
	) {
		return "Stripe session content metadata no longer matches the requested content.";
	}
	if (
		finalized.ruleId !== rule.id ||
		finalized.model !== rule.model ||
		finalized.ruleScopeType !== rule.scopeType ||
		finalized.ruleScopeKey !== rule.scopeKey ||
		(!input.hasFrozenPrice && !sameMoney(finalized.amountUsd, rule.priceUsd))
	) {
		return "Stripe session payment metadata no longer matches the server-side access rule.";
	}
	return null;
}

/**
 * Records a paid one-off Checkout Session and, on a return in the browser
 * that paid, signs that browser in.
 *
 * The purchase is held by the Stripe customer that paid, never by the email
 * typed at checkout: Stripe does not verify that email, so keying access to
 * it would let anyone claim another reader's purchases. Recording is
 * idempotent and happens on every valid return and webhook. Signing in is
 * separate and narrower: see `returnSignInRefusal`.
 */
interface StripeEntitlementInput {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	sessionId: string;
	secureCookies?: boolean;
	finalizationSource?: "return" | "webhook";
	resolveContent: TrustedCheckoutContentResolver;
	/** The returning browser's request. Required to sign a browser in. */
	request?: Request | null;
	now?: Date;
}

export async function finalizeStripeEntitlement(input: StripeEntitlementInput): Promise<CheckoutRouteOutput> {
	if (!isCheckoutSessionId(input.sessionId)) {
		return { enabled: true, finalized: false, error: RETURN_LINK_INVALID };
	}
	if (await input.repositories.paymentHistory.isErased("checkout:" + input.sessionId)) {
		return { enabled: true, finalized: false, ...(input.finalizationSource === "webhook" ? {} : { error: RETURN_LINK_INVALID }) };
	}
	const sale = await input.repositories.checkoutAttempts.getOneTimeSale(input.sessionId);
	const finalized = await finalizeStripeCheckoutSession({
		frozenInlineCurrency: sale && "inline" in sale.price ? sale.price.currency : undefined,
		verifyOffer: async session => {
			const sale = await verifyOneTimeSale(input.repositories, input.config, session);
			if (sale && sale.attempt.oneTime?.interval !== "one_time") throw new Error("This checkout belongs to another kind of offer.");
			return sale;
		},
		config: input.config,
		sessionId: input.sessionId,
	});

	if (!finalized.enabled || !finalized.paid) {
		return {
			enabled: finalized.enabled,
			finalized: false,
			error: finalized.error ?? "Stripe session is not paid",
		};
	}

	if (finalized.error) {
		return {
			enabled: true,
			finalized: false,
			error: finalized.error,
		};
	}

	const result = await input.repositories.paymentHistory.whileRetained(finalized.paymentRef, () => recordOneOffPayment(input, finalized, sale));
	return result ?? { enabled: true, finalized: false, ...(input.finalizationSource === "webhook" ? {} : { error: RETURN_LINK_INVALID }) };
}

async function recordOneOffPayment(input: StripeEntitlementInput, finalized: Awaited<ReturnType<typeof finalizeStripeCheckoutSession>>, sale: OneTimePriceSale | null): Promise<CheckoutRouteOutput> {
	if (!finalized.contentId || !["per-article", "day-pass"].includes(finalized.model)) {
		return {
			enabled: true,
			finalized: false,
			error: "Stripe session metadata is incomplete.",
		};
	}

	if (!isValidCollectionSlug(finalized.collection)) {
		return {
			enabled: true,
			finalized: false,
			error: "Stripe session refers to content that is not published or no longer exists.",
		};
	}
	const content = await input.resolveContent({
		collection: finalized.collection,
		entryId: finalized.entryId,
		slug: finalized.slug,
	});
	if (!content) {
		return {
			enabled: true,
			finalized: false,
			error: "Stripe session refers to content that is not published or no longer exists.",
		};
	}
	if (!finalized.offerVerified) {
		let currentRule = await input.repositories.rules.resolveForContent(
			content.collection,
			content.contentId,
			content.terms,
			content.url,
			{ entryId: content.entryId, translationGroup: content.translationGroup },
		);
		if ((currentRule?.requiredPlanId || currentRule?.requirement) && finalized.ruleId) {
			// A one-off checkout opened before the editor applied protection may
			// still finish against its original, otherwise unchanged scope/price.
			const original = await input.repositories.rules.get(finalized.ruleId);
			if (original && original.model !== "reader-access" && !original.requiredPlanId && !isSubscriptionRule(original) && (
				(original.scopeType === "content" && original.scopeKey === content.contentId) ||
				(original.scopeType === "collection" && original.scopeKey === content.collection) ||
				(original.scopeType === "site" && original.scopeKey === "default")
			)) currentRule = original;
		}
		if (!currentRule) {
			return {
				enabled: true,
				finalized: false,
				error: "Stripe session refers to content that is no longer protected.",
			};
		}
		const price = finalized.stripePrice;
		if (sale || price) {
			const frozen = sale?.price;
			const matchesPrice = frozen && ("inline" in frozen
				? !price && frozen.unitAmount === toMinorUnits(finalized.amountUsd) &&
					frozen.mode === classifyStripeSecretKeyMode(input.config.stripeSecretKey)
				: price && frozen.id === price.id && frozen.productId === price.productId && frozen.accountId === price.accountId &&
					frozen.mode === price.mode && frozen.currency === price.currency && frozen.unitAmount === price.unitAmount);
			if (!matchesPrice || !sale || sale.ruleId !== finalized.ruleId || sale.model !== finalized.model ||
				sale.scopeType !== finalized.ruleScopeType || sale.scopeKey !== finalized.ruleScopeKey ||
				sale.collection !== finalized.collection || sale.slug !== finalized.slug || sale.entryId !== finalized.entryId ||
				sale.clientReferenceId !== finalized.clientReferenceId) {
				return { enabled: true, finalized: false, error: "Stripe Checkout does not match this site's recorded one-time sale." };
			}
		}
		const stateError = validateFinalizedSessionAgainstCurrentState({
			hasFrozenPrice: !!sale,
			finalized,
			content,
			rule: currentRule,
		});
		if (stateError) {
			return { enabled: true, finalized: false, error: stateError };
		}
	} else if (content.contentId !== finalized.contentId || content.entryId !== finalized.entryId) {
		return { enabled: true, finalized: false, error: "The published entry does not match this checkout." };
	}

	const now = input.now ?? new Date();
	const expiresAt =
		finalized.model === "day-pass"
			? new Date(now.getTime() + 24 * 60 * 60 * 1000).toISOString()
			: null;
	// One-off sessions are created with `customer_creation: "always"`. The
	// session ID stands in only if Stripe still returns no customer.
	const subjectType = "user" as const;
	const subjectId = finalized.stripeCustomerId
		? `stripe:${finalized.stripeCustomerId}`
		: `stripe:${input.sessionId}`;

	// Persist the email-to-customer lookup before the entitlement so a retried webhook can always recover it by verified email.
	if (finalized.offerVerified && finalized.email && finalized.stripeCustomerId) {
		await input.repositories.readers.recordIdentity({ email: finalized.email, stripeCustomerId: finalized.stripeCustomerId, now });
	}
	const existing = await input.repositories.entitlements.findByPaymentRef(finalized.paymentRef);
	if (existing && input.finalizationSource === "webhook") {
		const existingWebhookObservation = (await input.repositories.analytics.listAll()).some(
			(event) =>
				event.type === "stripe_webhook_observed" &&
				event.metadata?.paymentRef === finalized.paymentRef,
		);
		if (!existingWebhookObservation) {
			await input.repositories.analytics.record({
				type: "stripe_webhook_observed",
				contentId: finalized.contentId,
				method: "stripe",
				amountUsd: finalized.amountUsd,
				metadata: {
					contentTitle: content.title,
					finalizationSource: "webhook",
					sessionId: input.sessionId,
					paymentRef: finalized.paymentRef,
					ruleScopeType: finalized.ruleScopeType ?? "content",
					ruleScopeKey:
						finalized.ruleScopeKey ??
						(finalized.model === "day-pass"
							? finalized.contentId.split("/")[0] ?? finalized.contentId
							: finalized.contentId),
					ruleModel:
						finalized.model === "per-article" || finalized.model === "day-pass"
							? finalized.model
							: undefined,
				},
			});
		}
	}
	let entitlement = existing;
	let created = false;
	if (!existing) {
		const creation = await input.repositories.entitlements.createOnceForPayment({
			subjectType,
			subjectId,
			contentId: finalized.model === "day-pass" ? "*" : finalized.contentId,
			ruleScopeType: finalized.ruleScopeType ?? "content",
			ruleScopeKey:
				finalized.ruleScopeKey ??
				(finalized.model === "day-pass"
					? finalized.contentId.split("/")[0] ?? finalized.contentId
					: finalized.contentId),
			ruleModel:
				finalized.model === "per-article" || finalized.model === "day-pass"
					? finalized.model
					: undefined,
			accessType: finalized.model === "day-pass" ? "pass_24h" : "single",
			source: "stripe",
			status: "active",
			amountUsd: finalized.amountUsd,
			paymentRef: finalized.paymentRef,
			createdAt: now.toISOString(),
			expiresAt,
			// Stripe cannot complete a session created with the tick box required
			// unless the buyer ticked it, so a paid one with the flag is an agreement.
			...(finalized.termsRequired ? { termsAcceptedAt: now.toISOString() } : {}),
		});
		entitlement = creation.record;
		created = creation.created;
	}
	await input.repositories.memberEvent({ type: "checkout.completed", email: finalized.email?.trim().toLowerCase(),
		resource: entitlement!.id, occurrence: input.sessionId, at: entitlement!.createdAt });
	await input.repositories.memberEvent({ type: "purchase.completed", email: finalized.email?.trim().toLowerCase(),
		resource: entitlement!.id, occurrence: finalized.paymentRef, at: entitlement!.createdAt });
	if (created) {
		await input.repositories.analytics.record({
			type: "stripe_paid",
			contentId: finalized.contentId,
			method: "stripe",
			amountUsd: finalized.amountUsd,
			metadata: {
				contentTitle: content.title,
				finalizationSource: input.finalizationSource ?? "return",
				sessionId: input.sessionId,
				paymentRef: finalized.paymentRef,
				ruleScopeType: finalized.ruleScopeType ?? "content",
				ruleScopeKey:
					finalized.ruleScopeKey ??
					(finalized.model === "day-pass"
						? finalized.contentId.split("/")[0] ?? finalized.contentId
						: finalized.contentId),
				ruleModel:
					finalized.model === "per-article" || finalized.model === "day-pass"
						? finalized.model
						: undefined,
			},
		});
		await input.repositories.readers.recordPurchase({
			email: finalized.email,
			stripeCustomerId: finalized.stripeCustomerId,
			wallet: null,
			amountUsd: finalized.amountUsd,
		});
	}

	// The entitlement exists now, so check for a refund only after creating
	// it. The refund handler writes its marker before looking for the
	// entitlement. With both orders fixed, every interleaving ends revoked:
	// either the refund handler finds this entitlement, or this check finds
	// the refund handler's marker.
	const refunded =
		entitlement?.status === "refunded" ||
		(await input.repositories.refunds.isRefunded(finalized.paymentRef));
	if (refunded) {
		await revokeRefundedEntitlement(input.repositories, finalized.paymentRef);
	}

	if (input.finalizationSource === "webhook") {
		// Processed either way: the purchase is recorded, and revoked if it was
		// refunded. Nothing is left for Stripe to retry.
		return {
			enabled: true,
			finalized: true,
		};
	}
	if (refunded) {
		return { enabled: true, finalized: false, error: RETURN_REFUNDED };
	}

	const refusal = returnSignInRefusal({
		createdAt: finalized.createdAt,
		clientReferenceId: finalized.clientReferenceId,
		request: input.request ?? null,
		now,
	});
	if (refusal) {
		return { enabled: true, finalized: false, error: refusal };
	}

	const cookie = await grantSessionSubject({
		repositories: input.repositories,
		request: input.request ?? null,
		subject: { subjectType, subjectId },
		secureCookies: input.secureCookies ?? false,
		now,
	});
	return {
		enabled: true,
		finalized: true,
		cookies: [cookie],
	};
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? (value as Record<string, unknown>) : null;
}

function webhookOutputForSync(
	outcome: SubscriptionSyncOutcome,
	subscriptionId: string,
): StripeWebhookRouteOutput {
	switch (outcome.status) {
		case "synced":
			return {
				enabled: true,
				status: "processed",
				message: `Stripe webhook synced subscription ${subscriptionId}.`,
				processedSessionId: subscriptionId,
			};
		case "disabled":
			return {
				enabled: false,
				status: "disabled",
				message: outcome.message,
				processedSessionId: subscriptionId,
			};
		// A transient read or write race needs another delivery.
		case "retry":
		case "busy":
			return {
				enabled: true,
				status: "failed",
				message: outcome.message,
				processedSessionId: subscriptionId,
			};
		// Nothing to retry: the subscription is not ours, is not payable yet,
		// or does not match the rule. Stripe would only resend the same event.
		case "ignored":
		case "pending":
		case "rejected":
			return {
				enabled: true,
				status: "ignored",
				message: outcome.message,
				processedSessionId: subscriptionId,
			};
	}
}

/**
 * Marks the entitlement for a refunded payment refunded and records the
 * refund once. Returns null when no entitlement exists yet.
 */
async function revokeRefundedEntitlement(
	repositories: EmCashRepositories,
	paymentRef: string,
): Promise<EntitlementRecord | null> {
	const revoked = await repositories.entitlements.markRefunded(paymentRef);
	if (!revoked) return null;
	await repositories.memberEvent({ type: "purchase.refunded", email: revoked.record.gift?.redeemedAt ? revoked.record.gift.recipient : null, resource: revoked.record.id, occurrence: paymentRef });
	if (revoked.changed) {
		const { record } = revoked;
		await repositories.analytics.record({
			type: "stripe_refunded",
			contentId: record.contentId === "*" ? null : record.contentId,
			method: "stripe",
			amountUsd: record.amountUsd,
			metadata: {
				paymentRef,
				ruleScopeType: record.ruleScopeType,
				ruleScopeKey: record.ruleScopeKey,
				ruleModel: record.ruleModel,
			},
		});
	}
	return revoked.record;
}

/**
 * Marks a one-off purchase refunded once Stripe reports the charge fully
 * refunded. Subscriptions are not handled here: their access follows the
 * subscription's status, so cancel the subscription to end it.
 *
 * The refund can arrive before the purchase is recorded, so the handler
 * first stores a refund marker and only then looks for the entitlement.
 * `finalizeStripeEntitlement` does the reverse (creates the entitlement,
 * then checks the marker), so whichever runs second revokes the purchase.
 * A marker is written for any fully refunded charge with a payment intent,
 * including payments EmDash Memberships did not take. It is never read for those.
 */
async function handleChargeRefunded(input: {
	repositories: EmCashRepositories;
	charge: Record<string, unknown>;
}): Promise<StripeWebhookRouteOutput> {
	const chargeId = typeof input.charge.id === "string" ? input.charge.id : null;
	const paymentIntent =
		typeof input.charge.payment_intent === "string" ? input.charge.payment_intent : null;
	const ignored = (message: string): StripeWebhookRouteOutput => ({
		enabled: true,
		status: "ignored",
		message,
		processedSessionId: chargeId,
	});
	if (input.charge.refunded !== true || !paymentIntent) {
		return ignored("Stripe charge is not fully refunded.");
	}
	const paymentRef = `stripe:${paymentIntent}`;
	// The marker first, then the entitlement. See above for why the order matters.
	await input.repositories.refunds.markRefunded({
		paymentRef,
		chargeId,
		refundedAt: new Date().toISOString(),
	});
	const revoked = await revokeRefundedEntitlement(input.repositories, paymentRef);
	if (!revoked) {
		return ignored(
			"Stripe refund does not match a recorded EmDash Memberships purchase. It was noted in case the purchase is recorded later.",
		);
	}
	return {
		enabled: true,
		status: "processed",
		message: `Stripe webhook revoked access for refunded payment ${paymentIntent}.`,
		processedSessionId: chargeId,
	};
}

export async function handleStripeWebhookEvent(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	eventType?: string;
	eventId?: string;
	eventCreated?: number;
	sessionId?: string;
	/** `data.object` of the event, passed only after its signature was verified. */
	eventObject?: unknown;
	resolveContent: TrustedCheckoutContentResolver;
	/**
	 * Membership emails for the changes a subscription event brings. Sent
	 * after the state is stored; a failure never changes the answer.
	 */
	emails?: MembershipEmailRuntime;
	/**
	 * Lets a subscription that just ended outright sign its reader out, when
	 * `config.signOutEndedSubscriptions` is on. Left out, that sign-out is
	 * skipped; nothing else about the webhook's processing changes.
	 */
	kv?: KVAccess;
}): Promise<StripeWebhookRouteOutput> {
	const stripeSecretKeyError = getStripeSecretKeyConfigurationError(
		input.config.stripeSecretKey,
	);
	if (stripeSecretKeyError) {
		return {
			enabled: false,
			status: "disabled",
			message: stripeSecretKeyError,
			processedSessionId: input.sessionId ?? null,
		};
	}

	if (!input.config.stripeWebhookSecret) {
		return {
			enabled: false,
			status: "disabled",
			message: "Stripe webhook signing secret is not configured.",
			processedSessionId: input.sessionId ?? null,
		};
	}
	if (!hasValidStripeWebhookSecret(input.config.stripeWebhookSecret)) {
		return {
			enabled: false,
			status: "disabled",
			message:
				"Stripe webhook signing secret must use the Stripe whsec_ format before verification can run.",
			processedSessionId: input.sessionId ?? null,
		};
	}

	const eventObject = asRecord(input.eventObject);
	const eventType = input.eventType ?? "";

	// Subscription lifecycle. Each event only tells us which subscription to
	// re-read from Stripe; none of the event's own state is used.
	let subscriptionId: string | null = null;
	if (SUBSCRIPTION_EVENT_TYPES.includes(eventType)) {
		subscriptionId = typeof eventObject?.id === "string" ? eventObject.id : null;
	} else if (INVOICE_EVENT_TYPES.includes(eventType)) {
		subscriptionId = subscriptionIdFromInvoice(eventObject);
	} else if (CHECKOUT_EVENT_TYPES.includes(eventType) && eventObject?.mode === "subscription") {
		subscriptionId =
			typeof eventObject.subscription === "string" ? eventObject.subscription : null;
	}
	if (subscriptionId) {
		try {
			const customerDetails = asRecord(eventObject?.customer_details);
			const outcome = await syncSubscription({
				repositories: input.repositories,
				config: input.config,
				subscriptionId,
				source: "webhook",
				trialEnding: eventType === "customer.subscription.trial_will_end",
				emailHint:
					typeof customerDetails?.email === "string" ? customerDetails.email : null,
				emails: input.emails,
			});
			if (outcome.status === "synced" && typeof eventObject?.id === "string") {
				const email = outcome.subscription.email?.trim().toLowerCase(), resource = subscriptionId;
				const at = input.eventCreated ? new Date(input.eventCreated * 1000).toISOString() : undefined;
				if (CHECKOUT_EVENT_TYPES.includes(eventType) && ["paid", "no_payment_required"].includes(String(eventObject.payment_status))) {
					await input.repositories.memberEvent({ type: "checkout.completed", email, resource, occurrence: eventObject.id, at });
				}
				if (eventType === "invoice.payment_failed") {
					const attempt = typeof eventObject.attempt_count === "number" ? eventObject.attempt_count : (input.eventId ?? "failed");
					await input.repositories.memberEvent({ type: "payment.failed", email, resource, occurrence: eventObject.id + "/" + attempt, at });
				}
				await maybeSignOutEndedSubscriptionReader({
					repositories: input.repositories,
					kv: input.kv,
					enabled: input.config.signOutEndedSubscriptions,
					record: outcome.subscription,
					subject: subjectFor(outcome.subscription),
					paymentRef: subscriptionPaymentRef(outcome.subscription.id),
					now: new Date(),
				});
			}
			return webhookOutputForSync(outcome, subscriptionId);
		} catch (error) {
			return {
				enabled: true,
				status: "failed",
				message:
					safeStripeMessage(error, "Stripe webhook processing failed."),
				processedSessionId: subscriptionId,
			};
		}
	}

	if (eventType === "charge.refunded" && eventObject) {
		try {
			return await handleChargeRefunded({
				repositories: input.repositories,
				charge: eventObject,
			});
		} catch (error) {
			return {
				enabled: true,
				status: "failed",
				message:
					safeStripeMessage(error, "Stripe webhook processing failed."),
				processedSessionId: input.sessionId ?? null,
			};
		}
	}

	if (
		!input.eventType ||
		!input.sessionId ||
		!CHECKOUT_EVENT_TYPES.includes(input.eventType) ||
		eventObject?.mode === "subscription"
	) {
		return {
			enabled: true,
			status: "ignored",
			message: "Stripe webhook event ignored.",
			processedSessionId: input.sessionId ?? null,
		};
	}

	let result: CheckoutRouteOutput;
	try {
		result = await finalizeStripeEntitlement({
			repositories: input.repositories,
			config: input.config,
			sessionId: input.sessionId,
			finalizationSource: "webhook",
			resolveContent: input.resolveContent,
		});
	} catch (error) {
		return {
			enabled: true,
			status: "failed",
			message:
				safeStripeMessage(error, "Stripe webhook processing failed."),
			processedSessionId: input.sessionId,
		};
	}

	return {
		enabled: true,
		status: result.finalized ? "processed" : result.error ? "failed" : "ignored",
		message: result.finalized
			? `Stripe webhook processed ${input.sessionId}.`
			: result.error ?? "Stripe webhook did not create an entitlement.",
		processedSessionId: input.sessionId,
	};
}

/** A plan checkout names a rule; an entry checkout names an entry. */
export function isPlanCheckout(payload: CheckoutCreateInput): payload is CheckoutPlanCreateInput {
	return "ruleId" in payload && typeof payload.ruleId === "string";
}

/** The browser's return path reduced to a pathname on this site, or null when none was sent. */
function optionalReturnPath(value: unknown): string | null {
	return typeof value === "string" && value.length > 0 ? returnPathname(value) : null;
}

const PLAN_UNAVAILABLE = "This plan is not available.";

/**
 * Starts a membership checkout from a page that is not an entry, such as a
 * membership page. The browser sends a rule ID, an interval and a return
 * path. Everything that decides what is charged and what it unlocks is read
 * from the stored rule. Only site and collection memberships can be bought
 * this way: a membership for one entry is bought from that entry.
 */
async function handlePlanCheckout(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	request: Request;
	payload: CheckoutPlanCreateInput;
	resolveContent: TrustedCheckoutContentResolver;
	readerId?: string | null;
}): Promise<CheckoutRouteOutput> {
	const rule = await input.repositories.rules.get(input.payload.ruleId);
	if (
		!rule ||
		rule.requiredPlanId ||
		!isSubscriptionRule(rule) ||
		(rule.scopeType !== "site" && rule.scopeType !== "collection")
	) {
		return { enabled: true, error: PLAN_UNAVAILABLE };
	}
	if (rule.requiresApproval) {
		// Plans on request: approval never bypasses Stripe. It only lets the
		// reader start this checkout; the subscription itself is unaffected.
		const email = await sessionMemberEmail(input.repositories, input.request, new Date());
		const approved = email ? await input.repositories.membershipRequests.findApproved(rule.id, email) : null;
		if (!approved) {
			return {
				enabled: true,
				error: "This plan needs approval before you can join. Apply from the membership page.",
			};
		}
	}
	const interval = input.payload.interval ?? rule.interval ?? "month";
	const priceUsd = subscriptionPriceFor(rule, interval);
	if (priceUsd === null) {
		return { enabled: true, error: "This membership does not offer that billing interval." };
	}
	const source = input.payload.origin ? await input.resolveContent(input.payload.origin) : null;
	const result = await startVerifiedSubscriptionCheckout({
		repositories: input.repositories,
		config: input.config,
		request: input.request,
		rule,
		interval,
		promotionCode: input.payload.promotionCode,
		readerId: input.readerId ?? null,
		returnPath: returnPathname(input.payload.returnPath),
		origin: source?.contentId,
		quantity: input.payload.quantity,
	});
	if (result.enabled && result.redirectUrl) {
		await input.repositories.analytics.record({
			type: "stripe_checkout_started",
			contentId: null,
			method: "stripe",
			amountUsd: priceUsd * (input.payload.quantity ?? 1),
			metadata: {
				sessionId: result.sessionId,
				ruleScopeType: rule.scopeType,
				ruleScopeKey: rule.scopeKey,
				ruleModel: rule.model,
				interval,
			},
		});
	}
	return result;
}

export async function handleCheckout(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	request: Request;
	payload: CheckoutRouteInput;
	resolveContent: TrustedCheckoutContentResolver;
	/**
	 * The anonymous reader cookie. Stored on the Checkout Session so its
	 * return link signs in only the browser that started the checkout.
	 */
	readerId?: string | null;
	/** Membership emails for a subscription the return is first to see. */
	emails?: MembershipEmailRuntime;
}): Promise<CheckoutRouteOutput> {
	if (input.payload.action === "create" && input.config.checkoutEnabled === false) {
		return { enabled: false, error: "New purchases are temporarily unavailable. Existing members can still sign in and manage their membership." };
	}
	if (input.payload.action === "create" && isPlanCheckout(input.payload)) {
		return handlePlanCheckout({
			repositories: input.repositories,
			config: input.config,
			request: input.request,
			payload: input.payload,
			resolveContent: input.resolveContent,
			readerId: input.readerId,
		});
	}
	if (input.payload.action === "create") {
		const returnPath = optionalReturnPath(input.payload.returnPath);
		const content = await input.resolveContent({
			collection: input.payload.collection,
			entryId: input.payload.entryId,
			slug: input.payload.slug,
		});
		if (!content) {
			return {
				enabled: true,
				error: "Checkout is unavailable because the requested content does not exist or is not published.",
			};
		}
		const rules = await input.repositories.rules.resolveScopeForContent(content.collection, content.contentId, content.terms, content.url,
			{ entryId: content.entryId, translationGroup: content.translationGroup });
		const gate = rules[0];
		if (gate?.requirement || gate?.model === "reader-access") {
			return { enabled: false, error: "This entry requires reader access. It cannot be purchased individually." };
		}
		if (!gate || await publicAccess(rules, new Date(), content.readFields) || (gate.dripDays && !isSubscriptionRule(gate))) {
			return {
				enabled: true,
				error: "Checkout is unavailable because the requested content is not protected.",
			};
		}
		const rule = gate.requiredPlanId
			? (await protectionPlans(input.repositories, rules))[0]
			: gate;
		if (!rule) return { enabled: true, error: PLAN_UNAVAILABLE };
		// The browser may only say which of the rule's intervals it wants.
		// The price always comes from the rule.
		const interval = input.payload.interval ?? rule.interval ?? "month";
		const subscription = isSubscriptionRule(rule);
		const entry = input.payload;
		const managed = !subscription && (!!entry.promotionCode || (await oneTimeOfferCatalogue(input.repositories.offers, input.config))(rule.id, "one_time").managed);
		const result = subscription
			? await startVerifiedSubscriptionCheckout({
					repositories: input.repositories,
					config: input.config,
					request: input.request,
					content,
					rule,
					interval,
					promotionCode: input.payload.promotionCode,
					readerId: input.readerId ?? null,
					returnPath,
				})
			: await createStripeCheckoutSession({
					openOffer: managed ? (stripe, params) => startOneTimeOffer({
						repositories: input.repositories, config: input.config, request: input.request, stripe, params, rule,
						offerId: rule.id, interval: "one_time", name: rule.name || content.title, unitAmount: toMinorUnits(rule.priceUsd),
						purchase: content.contentId, promotionCode: entry.promotionCode, returnPath: returnPath ?? new URL(content.url).pathname,
					}) : undefined,
					config: input.config,
					request: input.request,
					content,
					rule,
					returnPath,
					readerId: input.readerId ?? null,
				});
		if (result.enabled && result.redirectUrl) {
			if (!managed && !subscription) {
				const mode = classifyStripeSecretKeyMode(input.config.stripeSecretKey);
				if (mode !== "test" && mode !== "live") return { enabled: false, error: "Stripe is unavailable." };
				const price = rule.stripePrices?.one_time ?? { inline: true as const, unitAmount: toMinorUnits(rule.priceUsd), currency: input.config.currency, mode };
				// Bind the site-owned offer before disclosing the payable URL. Only this
				// immutable sale may outlive a change to the rule's displayed amount.
				if (!result.sessionId) return { enabled: true, error: "Stripe did not return a checkout identifier. Try again." };
				await input.repositories.checkoutAttempts.recordOneTimeSale(result.sessionId, {
					ruleId: rule.id, model: rule.model, scopeType: rule.scopeType, scopeKey: rule.scopeKey,
					collection: content.collection, slug: content.slug, entryId: content.entryId,
					price, clientReferenceId: input.readerId ?? null,
				});
			}
			await input.repositories.analytics.record({
				type: "stripe_checkout_started",
				contentId: content.contentId,
				method: "stripe",
				amountUsd: subscription
					? (subscriptionPriceFor(rule, interval) ?? rule.priceUsd)
					: rule.priceUsd,
				metadata: {
					contentTitle: content.title,
					sessionId: result.sessionId,
					ruleScopeType: rule.scopeType,
					ruleScopeKey: rule.scopeKey,
					ruleModel: rule.model,
					...(subscription ? { interval } : {}),
				},
			});
		}
		return { ...result, redirectUrl: result.redirectUrl, sessionId: result.sessionId, error: result.error };
	}

	if (input.payload.mode === "subscription") {
		return finalizeSubscriptionCheckout({
			repositories: input.repositories,
			config: input.config,
			sessionId: input.payload.sessionId,
			request: input.request,
			secureCookies: requestUsesSecureTransport(input.request),
			emails: input.emails,
		});
	}

	return finalizeStripeEntitlement({
		repositories: input.repositories,
		config: input.config,
		sessionId: input.payload.sessionId,
		secureCookies: requestUsesSecureTransport(input.request),
		finalizationSource: "return",
		resolveContent: input.resolveContent,
		request: input.request,
	});
}
