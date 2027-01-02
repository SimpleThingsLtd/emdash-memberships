import { founderPromotionCode } from "./gifts.js";
import { prepareCoupon } from "../offers/coupons.js";
import { expiredAttemptState, recoverPlaces } from "../offers/inventory.js";
import { OfferError } from "../offers/repository.js";
import { hasUntrackedBilling } from "../member-tools/customer-billing.js";
import { emailKeyFromMemberSubjectId, normalizeEmail } from "../email.js";
import {
	classifyStripeSecretKeyMode,
	getStripeSecretKeyConfigurationError,
} from "../payments/stripe.js";
import {
	createStripeSubscriptionCheckoutSession,
	inspectPendingSubscriptionCheckout,
} from "../payments/stripe-subscriptions.js";
import { isActiveEntitlement } from "../repositories/entitlements.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { returnPathname } from "../return-path.js";
import type {
	CheckoutRouteOutput,
	EmCashConfig,
	EntitlementRecord,
	RuleRecord,
	SessionSubject,
	SubscriptionInterval,
	TrustedCheckoutContent,
} from "../types.js";
import { sessionSubjects } from "./reader-session.js";
import { countsAsPriorSubscription, entitlementStateFor } from "./subscription-access.js";
import { readCheckoutReservations, reserveCheckoutIdentities } from "./checkout-reservations.js";
import type { CheckoutAttempt, VersionedCheckoutAttempt } from "../repositories/checkout-attempts.js";

export const CHECKOUT_ATTEMPT_METADATA_KEY = "emCashCheckoutAttempt";

const TERMINAL_STATUSES = new Set(["canceled", "incomplete_expired"]);
// Stripe may prune idempotency keys after 24 hours. Never create again once
// an uncertain attempt approaches that boundary, even if no response arrived.
const SAFE_IDEMPOTENCY_WINDOW_MS = 23 * 60 * 60 * 1000;
const CHECKOUT_LIFETIME_SECONDS = 60 * 60;

function overlaps(rule: RuleRecord, entitlement: Pick<EntitlementRecord, "ruleScopeType" | "ruleScopeKey" | "contentId">): boolean {
	const scope = entitlement.ruleScopeType ?? (entitlement.contentId === "*" ? "site" : "content");
	const key = entitlement.ruleScopeKey ?? entitlement.contentId;
	if (rule.scopeType === "site" || scope === "site") return true;
	if (rule.scopeType === scope) return rule.scopeKey === key;
	return rule.scopeType === "collection"
		? key.startsWith(`${rule.scopeKey}/`)
		: rule.scopeKey.startsWith(`${key}/`);
}

/** All subscription entry points must pass through this guard, including entry paywalls. */
export async function startVerifiedSubscriptionCheckout(input: {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	request: Request;
	rule: RuleRecord;
	interval: SubscriptionInterval;
	promotionCode?: string;
	quantity?: number;
	content?: TrustedCheckoutContent | null;
	origin?: string;
	readerId?: string | null;
	returnPath?: string | null;
	now?: Date;
}): Promise<CheckoutRouteOutput> {
	const configError = getStripeSecretKeyConfigurationError(input.config.stripeSecretKey);
	if (configError) return { enabled: false, error: configError };
	const quantity = input.quantity ?? 1;
	if (!Number.isSafeInteger(quantity) || quantity < 1 || quantity > (input.rule.teamSeatsMax ?? 1)) return { enabled: true, error: "Choose a valid number of seats." };
	const now = input.now ?? new Date();
	const subjects = await sessionSubjects(input.repositories, input.request, now);
	const emails = subjects.flatMap((subject) => {
		const email = subject.subjectType === "member"
			? emailKeyFromMemberSubjectId(subject.subjectId)
			: null;
		return email ? [email] : [];
	});
	const verifiedEmailKey = emails[0];
	const managementUrl = input.config.signInPath;
	if (!verifiedEmailKey) {
		const from = returnPathname(
			input.returnPath ?? (input.content ? new URL(input.content.url, input.request.url).pathname : "/"),
		);
		return {
			enabled: true,
			verificationRequired: true,
			verificationUrl: `${managementUrl}?purchase=1&from=${encodeURIComponent(from)}`,
			error: "Verify your email before starting a membership. If you already have one, sign in to manage it.",
		};
	}

	// Entry paywalls and plan pages must check the same verified billing identity.
	if (input.rule.requiresApproval && (emails.length !== 1 || !(await input.repositories.membershipRequests.findApproved(input.rule.id, verifiedEmailKey)))) {
		return { enabled: true, error: "This plan needs approval before you can join. Apply from the membership page." };
	}

	// A Stripe return subject is useful for finding an existing purchase, but
	// never substitutes for the proved member subject above. Also load EVERY
	// customer recorded for the proved addresses, beyond the session's cap.
	const readers = (
		await Promise.all(emails.map((email) => input.repositories.readers.listByEmailKey(email)))
	).flat();
	const customerIds = new Set([
		...subjects
			.filter((subject) => subject.subjectType === "user" && subject.subjectId.startsWith("stripe:"))
			.map((subject) => subject.subjectId.slice(7)),
		...readers.flatMap((reader) => reader.stripeCustomerId ? [reader.stripeCustomerId] : []),
	]);
	const subscriptions = await input.repositories.subscriptions.listAll();
	// A partial purchase/import write may have persisted the subscription
	// before its reader mapping. Its canonical email still links its access.
	for (const subscription of subscriptions) {
		if (subscription.stripeCustomerId && emails.includes(normalizeEmail(subscription.email) ?? "")) {
			customerIds.add(subscription.stripeCustomerId);
		}
	}
	const allSubjects: SessionSubject[] = [
		...subjects,
		...Array.from(customerIds, (id): SessionSubject => ({
			subjectType: "user",
			subjectId: `stripe:${id}`,
		})),
	];
	const entitlements = await input.repositories.entitlements.listForSubjects(allSubjects);
	const ownedSubscriptions = subscriptions.filter(subscription =>
		customerIds.has(subscription.stripeCustomerId ?? "") || emails.includes(normalizeEmail(subscription.email) ?? ""),
	);
	const existingBilling = ownedSubscriptions.some(subscription => !TERMINAL_STATUSES.has(subscription.status));
	const usedTrialOrSubscription = ownedSubscriptions.some(countsAsPriorSubscription) ||
		(Boolean(input.rule.trialDays) && (await Promise.all(emails.map((email) => input.repositories.paymentHistory.hadPriorSubscription(email)))).some(Boolean));
	const existingAccess = entitlements.some((entitlement) =>
		entitlement.accessType === "subscription" &&
		// Prepaid personal access remains independent when its holder starts recurring billing.
		!(entitlement.gift?.state === "redeemed" && entitlement.subjectType === "member" && entitlement.ruleId === input.rule.id) &&
		isActiveEntitlement(entitlement, now.toISOString()) &&
		overlaps(input.rule, entitlement),
	);
	// Import/sync writes the subscription before its entitlement. A canceled
	// prepaid import still owns access during that partial-write window; its
	// terminal billing status must not let it buy the same access again.
	const existingStoredAccess = subscriptions.some((subscription) => {
		if (!customerIds.has(subscription.stripeCustomerId ?? "") &&
			!emails.includes(normalizeEmail(subscription.email) ?? "")) return false;
		const state = entitlementStateFor({ record: subscription, graceDays: input.config.subscriptionGraceDays, now });
		return state.status === "active" && state.expiresAt > now.toISOString() &&
			overlaps(input.rule, { ruleScopeType: subscription.ruleScopeType, ruleScopeKey: subscription.ruleScopeKey, contentId: "*" });
	});
	if (existingBilling || existingAccess || existingStoredAccess) {
		return {
			enabled: true,
			managementUrl,
			error: "You already have a membership or a subscription that needs attention. Open your account to manage it or recover access before buying again.",
		};
	}

	// A receipt address can belong to someone other than the member. Its only
	// authority is to block a purchase. Never add it to readers or session subjects.
	const receiptHold = subscriptions.some((record) => {
		if (!record.importSource) return false;
		const holds = record.purchaseHoldEmails;
		const owned = customerIds.has(record.stripeCustomerId ?? "") || emails.includes(normalizeEmail(record.email) ?? "");
		if (holds && !owned && !holds.some((email) => emails.includes(email))) return false;
		if (!TERMINAL_STATUSES.has(record.status)) return true;
		if (record.canceledPaymentNeedsReview &&
			(!record.canceledPaymentReviewUntil || record.canceledPaymentReviewUntil > now.toISOString())) return true;
		const access = entitlementStateFor({ record, graceDays: input.config.subscriptionGraceDays, now });
		return access.status === "active" && access.expiresAt > now.toISOString() &&
			overlaps(input.rule, { ruleScopeType: record.ruleScopeType, ruleScopeKey: record.ruleScopeKey, contentId: "*" });
	});
	if (receiptHold) {
		return { enabled: true, error: "Please contact membership support before starting a subscription." };
	}

	if (await hasUntrackedBilling(input.config, readers, subscriptions)) {
		return { enabled: true, managementUrl, error: "Existing customer billing needs review. Contact membership support before starting another subscription." };
	}
	const processorMode = classifyStripeSecretKeyMode(input.config.stripeSecretKey) as "test" | "live";
	const identities = emails.map((email) => `${processorMode}:${email}`);
	let promotionCode: string | undefined;
	try {
		promotionCode = (await founderPromotionCode({
			repositories: input.repositories, email: verifiedEmailKey, planId: input.rule.id,
			requestedCode: input.promotionCode?.trim(), previousSubscription: usedTrialOrSubscription,
		}))?.toUpperCase();
	} catch {
		return { enabled: true, error: "That founding-member promotion cannot be used for this subscription." };
	}
	const purchaseKey = JSON.stringify([input.rule.id, input.interval, ...(input.rule.teamSeatsMax ? [quantity] : []), ...(promotionCode ? [promotionCode] : [])]);
	const processorKeyFingerprint = await sha256Hex(input.config.stripeSecretKey!);
	const attempts = input.repositories.checkoutAttempts;
	const onSuperseded = async (record: CheckoutAttempt) => {
		const metadata = record.params.metadata;
		if (metadata?.emCashLimitedOffer === "true" && typeof metadata.ruleId === "string" &&
			(metadata.interval === "month" || metadata.interval === "year")) {
			await input.repositories.offers.settle(record.processorMode, metadata.ruleId, metadata.interval, record.id, false);
		}
	};
	for (let retry = 0; retry < 8; retry += 1) {
		const reservations = await readCheckoutReservations(attempts, identities);
		const replaceableIds = new Set<string>();
		const pending: Array<{
			attempt: VersionedCheckoutAttempt;
			response?: CheckoutRouteOutput;
		}> = [];
		for (const current of reservations.attempts) {
			if (current.record.state === "price_unavailable") { replaceableIds.add(current.record.id); continue; }
			if (!current.record.sessionId) {
				if (current.record.params.metadata?.emCashLimitedOffer && (current.record.params.expires_at ?? Infinity) * 1000 <= now.getTime()) {
					try {
						if (await expiredAttemptState(current.record, input.config, now) === "expired") {
							replaceableIds.add(current.record.id);
							continue;
						}
					} catch { /* An uncertain payment keeps its reservation. */ }
				}
				pending.push({ attempt: current });
				continue;
			}
			try {
				const session = await inspectPendingSubscriptionCheckout({ config: input.config, sessionId: current.record.sessionId });
				if (session.status === "expired") { replaceableIds.add(current.record.id); continue; }
				if (session.status === "complete") {
					const subscription = session.subscriptionId ? await input.repositories.subscriptions.get(session.subscriptionId) : null;
					if (subscription && TERMINAL_STATUSES.has(subscription.status)) { replaceableIds.add(current.record.id); continue; }
					pending.push({ attempt: current, response: { enabled: true, managementUrl, error: "Your earlier checkout has completed. Open your account or wait for its membership confirmation before trying again." } });
				} else if (session.status === "open" && session.url && current.record.purchaseKey === purchaseKey) {
					pending.push({ attempt: current, response: { enabled: true, sessionId: current.record.sessionId, redirectUrl: session.url } });
				} else {
					pending.push({ attempt: current, response: { enabled: true, error: "A checkout is already open for this email. Finish that checkout or wait for it to expire before choosing another plan." } });
				}
			} catch {
				pending.push({ attempt: current, response: { enabled: true, error: "Your earlier checkout could not be checked. Please try again shortly; another subscription has not been started." } });
			}
		}
		if (pending.length > 1) {
			const preparing = pending.find((item) => item.attempt.record.state === "preparing");
			if (preparing) {
				// Resolve interrupted, overlapping reservations before anybody can
				// create. The losing PREPARING attempt follows its durable winner.
				await reserveCheckoutIdentities({ repository: attempts, attempt: preparing.attempt, identityKeys: reservations.keys, replaceableIds, onSuperseded });
				continue;
			}
			// These may already have reached Stripe before the addresses became
			// related. Remember the relation on both, without creating another.
			for (const item of pending) {
				await reserveCheckoutIdentities({ repository: attempts, attempt: item.attempt, identityKeys: reservations.keys, replaceableIds, onSuperseded });
			}
			return { enabled: true, managementUrl, error: "Your verified addresses have more than one pending checkout. Please contact the site owner before buying again." };
		}
		let selected = pending[0];
		if (!selected) {
			const id = crypto.randomUUID();
			const prepared = await createStripeSubscriptionCheckoutSession({
				...input,
				rule: usedTrialOrSubscription && input.rule.trialDays ? { ...input.rule, trialDays: null } : input.rule,
				verifiedEmailKey,
				expiresAt: Math.floor(now.getTime() / 1000) + CHECKOUT_LIFETIME_SECONDS,
				prepareOnly: true,
			});
			if (!prepared.params) return { enabled: prepared.enabled, error: prepared.error };
			try {
				await prepareCoupon({
					repository: input.repositories.offers, config: input.config, ruleId: input.rule.id, interval: input.interval,
					params: prepared.params, code: promotionCode, previousPurchase: usedTrialOrSubscription || readers.some(reader => reader.totalSpentUsd > 0),
					now,
				});
				const offer = await input.repositories.offers.price(processorMode, input.rule.id, input.interval);
				if (offer) {
					await recoverPlaces(input.repositories, input.config, offer, now);
					const held = await input.repositories.offers.reserve(processorMode, input.rule.id, input.interval, id, prepared.params.expires_at!, now);
					if (held) prepared.params.metadata = { ...prepared.params.metadata, emCashLimitedOffer: "true" };
				}
			} catch (error) {
				return { enabled: true, error: error instanceof OfferError ? error.message : "The offer could not be confirmed. Please check the code or try again." };
			}
			prepared.params.metadata = { ...prepared.params.metadata, [CHECKOUT_ATTEMPT_METADATA_KEY]: id };
			prepared.params.subscription_data = {
				...prepared.params.subscription_data,
				metadata: { ...prepared.params.subscription_data?.metadata, [CHECKOUT_ATTEMPT_METADATA_KEY]: id },
			};
			const record = {
				id,
				createdAt: now.toISOString(),
				purchaseKey,
				processorKeyFingerprint,
				processorMode,
				params: prepared.params,
				...(prepared.stripePrice ? { stripePrice: prepared.stripePrice } : {}),
				sessionId: null,
				identityKeys: reservations.keys,
				state: "preparing" as const,
			};
			const revision = await attempts.saveById(null, record);
			if (!revision) continue;
			selected = { attempt: { record, revision } };
		}
		const reserved = await reserveCheckoutIdentities({ repository: attempts, attempt: selected.attempt, identityKeys: reservations.keys, replaceableIds, onSuperseded });
		if (!reserved) continue;
		if (selected.response) return selected.response;
		const attempt = reserved.record;
		if (attempt.processorKeyFingerprint !== processorKeyFingerprint) {
			return { enabled: true, managementUrl, error: "Your earlier checkout needs checking after a payment configuration change. Please contact the site owner before buying again." };
		}
		if (attempt.purchaseKey !== purchaseKey) return { enabled: true, error: "An earlier checkout for this email needs confirmation before you can choose another plan. Please try the original offer again." };
		if (now.getTime() - Date.parse(attempt.createdAt) >= SAFE_IDEMPOTENCY_WINDOW_MS) {
			return { enabled: true, managementUrl, error: "Your earlier checkout needs checking before another purchase can start. Please contact the site owner." };
		}
		// Concurrent callers send exactly the same persisted parameters and
		// idempotency key. Timeouts retain the claim; a retry cannot double-buy.
		const result = await createStripeSubscriptionCheckoutSession({
			...input,
			verifiedEmailKey,
			preparedParams: attempt.params,
			idempotencyKey: `em-cash-subscription:${attempt.id}`,
		});
		if (result.sessionId) {
			await attempts.recordSession(attempt.id, result.sessionId);
		} else if (result.priceUnavailable && attempt.stripePrice) {
			await attempts.markPriceUnavailable(attempt.id);
		}
		return { enabled: result.enabled, sessionId: result.sessionId, redirectUrl: result.redirectUrl, error: result.error };
	}
	return { enabled: true, error: "Your checkout is being prepared in another request. Please try again shortly." };
}
