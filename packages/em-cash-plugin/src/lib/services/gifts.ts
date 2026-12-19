import { oneTimeOfferCatalogue } from "../offers/public.js";
import { startOneTimeOffer } from "../offers/one-time-checkout.js";
import { ONE_TIME_ATTEMPT, verifyOneTimeSale } from "../offers/one-time-sale.js";
import { OfferError } from "../offers/repository.js";
import { z } from "zod";
import { PluginRouteError, type KVAccess } from "emdash";
import type Stripe from "stripe";
import { normalizeEmail, memberSubjectId, emailKeyFromMemberSubjectId } from "../email.js";
import { getStripeClient, termsCheckoutParams } from "../payments/stripe.js";
import {
	isWholeMinorUnitPrice,
	minimumCardCharge,
	toMinorUnits,
	getCurrencyConfigurationError,
} from "../money.js";
import { resolveSiteBaseUrl } from "../site-url.js";
import { sha256Hex } from "../rate-limit.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { EmCashConfig, EntitlementRecord } from "../types.js";
import { createSignInToken, type SignInEmailSender } from "./sign-in.js";
import { sessionSubjects } from "./reader-session.js";
import { isPlanRule } from "./membership-status.js";
import { founderBadgePaymentStatus, hasFounderBadge, isPaidFounder } from "../gift-access.js";
import { withGiftPurchase } from "../member-tools/gift-records.js";
import { withMemberWrite } from "../member-tools/member-write.js";
import { queueMembershipNotice } from "./lifecycle-delivery.js";
import { effectiveGiftExpiry, hasRecurringGiftCoverage } from "./gift-notice-eligibility.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";
import type { MembershipNoticeKind } from "../membership-email-config.js";
import { cleanEmailValue } from "../membership-email-templates.js";

const DAY = 86_400_000;
export const GIFT_TASK = "gift-delivery";
export const giftOfferSchema = z.object({
	id: z.string().min(1).max(64),
	planId: z.string().min(1).max(128),
	name: z.string().min(1).max(100),
	kind: z.enum(["gift", "founding"]),
	price: z.number().positive(),
	durationDays: z.number().int().min(1).max(3650),
	redeemDays: z.number().int().min(1).max(3650),
	opensAt: z.string().datetime().nullable(),
	closesAt: z.string().datetime().nullable(),
	enabled: z.boolean(),
	launchAt: z.string().datetime().nullable().default(null),
	graceDays: z.number().int().min(0).max(365).default(0),
	earlyMemberCode: z.string().trim().min(1).max(100).optional(),
});
export type GiftOffer = z.infer<typeof giftOfferSchema>;
export interface GiftDetails {
	code: string;
	offerId: string;
	launchAt?: string;
	graceUntil?: string;
	launchReminderAt?: string;
	launchNoticeAt?: string;
	graceReminderAt?: string;
	freeNoticeAt?: string;
	deliverySuppressedAt?: string;
	redemptionNoticeSuppressedAt?: string;
	kind: "gift" | "founding";
	state: "pending" | "ready" | "redeemed" | "revoked";
	name: string;
	buyer: string | null;
	recipient: string | null;
	/** Private display name supplied by the buyer for the assigned recipient. */
	recipientName?: string;
	/** A shareable code starts without an address and is bound by first verified redemption. */
	unassigned?: true;
	message: string;
	deliveryAt: string;
	redeemBy: string;
	durationDays: number;
	currency: string;
	baseUrl: string;
	redeemedAt?: string;
	receiptAt?: string;
	redeemedNoticeAt?: string;
	deliveredAt?: string;
	reminderAt?: string;
	accessReminderAt?: string;
	accessReminderFor?: string;
	dispatchLease?: string;
	disputeState?: "open" | "lost" | "won";
	disputeEventAt?: number;
	managedOffer?: boolean;
	promotionCode?: string;
	checkoutSessionId?: string;
	checkoutUrl?: string;
}
export const giftInputSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	z.object({
		action: z.literal("buy"),
		attemptId: z.string().uuid(),
		promotionCode: z.string().trim().regex(/^[A-Za-z0-9]{1,48}$/).optional(),
		offerId: z.string().max(64),
		recipient: z.string().max(254).optional(),
		recipientName: z.string().trim().max(100).optional(),
		message: z.string().max(500).optional(),
		deliveryAt: z.string().datetime().optional(),
	}),
	z.object({ action: z.literal("redeem"), code: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
]);
export const giftAdminSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	z.object({ action: z.literal("save"), offer: giftOfferSchema }),
	z.object({
		action: z.literal("issue"),
		offerId: z.string().max(64),
		recipient: z.string().max(254).optional(),
		message: z.string().max(500).optional(),
		deliveryAt: z.string().datetime().optional(),
	}),
	z.object({ action: z.literal("revoke"), id: z.string().max(100) }),
	z.object({ action: z.literal("dispatch") }),
	z.object({
		action: z.literal("start-launch"),
		launchAt: z.string().datetime().optional(),
		graceDays: z.number().int().min(0).max(365),
	}),
	z.object({ action: z.literal("export-founders") }),
	z.object({ action: z.literal("code"), id: z.string().max(100) }),
]);
type Runtime = {
	repositories: EmCashRepositories;
	kv: KVAccess;
	config: EmCashConfig;
	request: Request;
	sender?: SignInEmailSender | null;
	emails?: MembershipEmailRuntime;
	schedule: () => Promise<void>;
	now?: Date;
};
function refuse(message: string, status = 400): never {
	throw new PluginRouteError("GIFT", message, status);
}
function open(offer: GiftOffer, now: string) {
	return (
		offer.enabled &&
		(!offer.opensAt || offer.opensAt <= now) &&
		(!offer.closesAt || offer.closesAt > now) &&
		(!offer.launchAt || offer.launchAt > now)
	);
}
function validEmail(value: unknown) {
	return normalizeEmail(value) ?? refuse("Enter a valid email address.");
}
async function makeGift(
	runtime: Runtime,
	input: {
		offerId: string;
		recipient?: string;
		recipientName?: string;
		message?: string;
		deliveryAt?: string;
		attemptId?: string;
		promotionCode?: string;
	},
	buyer: string | null,
	issued: boolean,
) {
	const now = runtime.now ?? new Date();
	const nowIso = now.toISOString();
	let token = await createSignInToken();
	if (buyer && input.attemptId) {
		const attemptKey = `gift-attempt:${await sha256Hex(JSON.stringify([buyer, input.attemptId]))}`;
		const reserved = await runtime.kv.compareAndSet(attemptKey, null, token);
		if (!reserved.applied) {
			const previous = await runtime.kv.get<typeof token | { erased: true }>(attemptKey);
			if (!previous) throw new Error("Gift attempt changed. Retry checkout.");
			if ("erased" in previous) return refuse("This gift purchase was erased. Start a new checkout.", 409);
			token = previous;
		}
	}
	const id = `gift:${token.tokenHash}`;
	const existing = await runtime.repositories.entitlements.get(id);
	// A shareable code has no assigned mailbox to address. Do not retain a
	// display name for somebody who may never be its verified claimant.
	const recipientName = input.recipient?.trim() ? cleanEmailValue(input.recipientName) ?? undefined : undefined;
	if (existing) {
		if (
			existing.gift?.buyer !== buyer ||
			existing.gift.offerId !== input.offerId ||
			existing.gift.recipient !== (existing.gift.kind === "founding" && !issued ? validEmail(buyer) : input.recipient?.trim() ? validEmail(input.recipient) : null) ||
			(existing.gift.recipientName ?? undefined) !== (existing.gift.kind === "gift" ? recipientName : undefined) ||
			existing.gift.promotionCode !== input.promotionCode?.toUpperCase()
		)
			return refuse("Start a new checkout for a changed membership offer.", 409);
		if (existing.gift.state !== "pending")
			return refuse("This membership purchase has already been confirmed.", 409);
		if (existing.gift.managedOffer) return existing;
	}
	const offer = (await runtime.repositories.giftOffers.list()).find(
		(item) => item.id === input.offerId,
	);
	if (!offer || (!issued && !open(offer, nowIso)))
		return refuse("This membership offer is unavailable.");
	const plan = await runtime.repositories.rules.get(offer.planId);
	if (!plan || !isPlanRule(plan)) return refuse("This membership plan is unavailable.");
	if (issued && offer.kind === "founding") return refuse("Choose a gift offer to issue a code.");
	const recipient =
		offer.kind === "founding"
			? validEmail(buyer)
			: input.recipient?.trim()
				? validEmail(input.recipient)
				: null;
	if (
		!issued &&
		(!runtime.sender ||
			(offer.kind === "gift" && !runtime.config.membershipEmails.enabled["member.gift_bought"]) ||
			(offer.kind === "gift" &&
				recipient &&
				!runtime.config.membershipEmails.enabled["member.gift_received"]))
	)
		return refuse("Gift email delivery is unavailable.", 503);
	const site = resolveSiteBaseUrl({
		publicSiteUrl: runtime.config.publicSiteUrl,
		request: runtime.request,
	});
	if (!site.baseUrl) return refuse("Gift delivery needs a configured site URL.", 503);
	const delivery =
		offer.kind === "founding" && !issued
			? now
			: input.deliveryAt
				? new Date(input.deliveryAt)
				: now;
	if (delivery.getTime() < now.getTime() - 60_000 || delivery.getTime() > now.getTime() + 365 * DAY)
		return refuse("Choose a delivery date within the next year.");
	if (existing) return existing;
	if (offer.kind === "founding" && buyer) {
		const held = await runtime.repositories.entitlements.listForSubject(memberSubjectId(buyer));
		if (held.some((record) => isPaidFounder(record) && record.gift?.offerId === offer.id))
			return refuse("You already hold this founding membership.", 409);
		const pending = (await runtime.repositories.entitlements.listForSubject(buyer)).filter(
			(record) =>
				record.gift?.offerId === offer.id &&
				record.gift.state === "pending" &&
				record.status === "active" &&
				record.gift.buyer === buyer,
		);
		for (const candidate of pending) {
			if (candidate.gift?.managedOffer) {
				const attempts = (await runtime.kv.list("checkout:sale:")).map(({value}) => value as CheckoutAttempt)
					.filter(attempt => attempt.params?.metadata?.emdash_gift === candidate.id);
				if (attempts.every(attempt => attempt.oneTimeClosed)) continue;
			} else if (candidate.gift?.checkoutSessionId) {
				const stripe = getStripeClient(runtime.config);
				if (!stripe) return refuse("Card checkout is unavailable.", 503);
				const previous = await stripe.checkout.sessions.retrieve(candidate.gift.checkoutSessionId);
				if (previous.status === "expired") continue;
			}
			if (candidate.gift?.promotionCode !== input.promotionCode?.toUpperCase())
				return refuse("A checkout for this founding offer is already pending.", 409);
			return candidate;
		}
	}
	const managed = !issued && (!!input.promotionCode || (await oneTimeOfferCatalogue(runtime.repositories.offers, runtime.config))(offer.id, offer.kind).managed);
	const gift: GiftDetails = {
		...(managed ? { managedOffer: true } : {}),
		...(input.promotionCode ? { promotionCode: input.promotionCode.toUpperCase() } : {}),
		offerId: offer.id,
		...(offer.kind === "founding" && offer.launchAt
			? {
					launchAt: offer.launchAt,
					graceUntil: new Date(Date.parse(offer.launchAt) + offer.graceDays * DAY).toISOString(),
				}
			: {}),
		code: token.token,
		kind: offer.kind,
		state: issued ? "ready" : "pending",
		name: offer.name,
		buyer,
		recipient,
		...(offer.kind === "gift" && recipientName && recipient ? { recipientName } : {}),
		...(!recipient ? { unassigned: true as const } : {}),
		message: input.message ?? "",
		deliveryAt: delivery.toISOString(),
		redeemBy: new Date(delivery.getTime() + offer.redeemDays * DAY).toISOString(),
		durationDays: offer.durationDays,
		currency: runtime.config.currency,
		baseUrl: site.baseUrl,
	};
	const record: EntitlementRecord = {
		id,
		subjectType: "email",
		subjectId: recipient ?? id,
		contentId: "*",
		ruleId: plan.id,
		ruleScopeType: plan.scopeType,
		ruleScopeKey: plan.scopeKey,
		ruleModel: "subscription",
		accessType: "subscription",
		source: issued ? "grant" : "stripe",
		status: "active",
		amountUsd: issued ? 0 : offer.price,
		paymentRef: id,
		createdAt: nowIso,
		expiresAt: null,
		giftKind: gift.kind,
		gift,
	};
	// Arrange retryable delivery before committing anything that needs sending.
	if (!issued || runtime.sender) await runtime.schedule();
	if (!(await runtime.repositories.entitlements.createIfAbsent(record))) {
		const raced = await runtime.repositories.entitlements.get(id);
		if (
			!raced?.gift ||
			raced.gift.buyer !== buyer ||
			raced.gift.offerId !== offer.id ||
			raced.gift.recipient !== recipient || raced.gift.promotionCode !== gift.promotionCode
		)
			return refuse("Gift checkout changed. Retry checkout.", 409);
		return raced;
	}
	return record;
}

function verifiedMailboxSubjects(subjects: Awaited<ReturnType<typeof sessionSubjects>>) {
	return subjects.flatMap((subject) =>
		subject.subjectType === "member" ? (emailKeyFromMemberSubjectId(subject.subjectId) ?? []) : [],
	);
}

function recipientForCode(gift: GiftDetails, verified: string[]): string {
	if (gift.recipient) {
		if (verified.includes(gift.recipient)) return gift.recipient;
		return refuse(
			"Sign in with the email address that received this gift before redeeming it.",
			403,
		);
	}
	if (verified.length !== 1)
		return refuse("Sign in with one verified email before claiming this gift.", 403);
	return verified[0]!;
}

function verificationRequired(runtime: Runtime) {
	const url = new URL(runtime.config.signInPath, runtime.request.url);
	url.searchParams.set("purchase", "1");
	url.searchParams.set("from", "/membership/gifts");
	return { verificationRequired: true as const, verificationUrl: url.pathname + url.search };
}

export async function giftPublic(runtime: Runtime, input: z.infer<typeof giftInputSchema>) {
	if (input.action === "redeem") {
		const id = "gift:" + (await sha256Hex(input.code));
		const gift = (await runtime.repositories.entitlements.get(id))?.gift;
		if (!gift) return refuse("This gift code is unavailable or expired.", 404);
		const verified = verifiedMailboxSubjects(
			await sessionSubjects(runtime.repositories, runtime.request, runtime.now),
		);
		if (!verified.length) return verificationRequired(runtime);
		const recipient = recipientForCode(gift, verified);
		// Lock the intended verified holder before the payment-retention fence,
		// matching the account-erasure order. Re-check the saved gift and session
		// inside that fence; a competing holder cannot claim the same code.
		return withMemberWrite(
			runtime.kv,
			recipient,
			async () =>
				(await runtime.repositories.paymentHistory.whileRetained(id, () =>
					applyGiftPublic(runtime, input),
				)) ?? refuse("This gift code is unavailable or expired.", 404),
		);
	}
	if (input.action === "buy") {
		const verified = verifiedMailboxSubjects(
			await sessionSubjects(runtime.repositories, runtime.request, runtime.now),
		);
		if (!verified.length) return verificationRequired(runtime);
		if (verified.length !== 1)
			return refuse(
				"Sign out and verify the single email address purchasing this membership.",
				403,
			);
		return withGiftPurchase(runtime.kv, verified[0]!, input.recipient, () =>
			applyGiftPublic(runtime, input),
		);
	}
	return applyGiftPublic(runtime, input);
}

async function applyGiftPublic(runtime: Runtime, input: z.infer<typeof giftInputSchema>) {
	const now = runtime.now ?? new Date();
	if (input.action === "list") {
		const catalogue = await oneTimeOfferCatalogue(runtime.repositories.offers, runtime.config);
		return {
			offers: (await runtime.repositories.giftOffers.list())
				.filter((offer) => open(offer, now.toISOString()))
				.map(({ earlyMemberCode: _private, ...offer }) => {
					const { promotionCodes, availability } = catalogue(offer.id, offer.kind);
					return { ...offer, promotionCodes, availability };
				}),
			currency: runtime.config.currency,
		};
	}
	const subjects = await sessionSubjects(runtime.repositories, runtime.request, now);
	if (input.action === "redeem") {
		const id = `gift:${await sha256Hex(input.code)}`;
		const stored = await runtime.repositories.entitlements.getVersioned(id);
		const record = stored?.record;
		const gift = record?.gift;
		if (
			!stored ||
			!record ||
			!gift ||
			record.status !== "active" ||
			!["ready", "redeemed"].includes(gift.state) ||
			gift.deliveryAt > now.toISOString() ||
			gift.redeemBy <= now.toISOString() ||
			(gift.graceUntil && gift.graceUntil <= now.toISOString())
		)
			return refuse("This gift code is unavailable or expired.", 404);
		const recipient = recipientForCode(gift, verifiedMailboxSubjects(subjects));
		const subject = memberSubjectId(recipient);
		if (gift.state === "redeemed") {
			if (!gift.recipient) return refuse("This gift code is unavailable.", 404);
			await runtime.repositories.readers.recordVerifiedFree(recipient, now);
			await recordGiftRedeemed(runtime.repositories, record);
			return { redeemed: true, alreadyRedeemed: true };
		}
		if (
			(await runtime.repositories.refunds.isRefunded(record.paymentRef)) ||
			(await hasOpenDispute(runtime.repositories, record.paymentRef))
		)
			return refuse("This gift was refunded.");
		await runtime.repositories.refreshMemberPlans(recipient, { baseline: true });
		const updated: EntitlementRecord = {
			...record,
			subjectType: "member",
			subjectId: subject,
			startsAt: now.toISOString(),
			expiresAt: gift.graceUntil ?? new Date(now.getTime() + gift.durationDays * DAY).toISOString(),
			gift: { ...gift, recipient, state: "redeemed", redeemedAt: now.toISOString() },
		};
		if (!(await runtime.repositories.entitlements.saveIfUnchanged(updated, stored.revision)))
			return refuse("The gift changed. Try again.", 409);
		await runtime.repositories.readers.recordVerifiedFree(recipient, now);
		await recordGiftRedeemed(runtime.repositories, updated);
		return { redeemed: true, alreadyRedeemed: false };
	}
	const verified = subjects.filter((subject) => subject.subjectType === "member");
	if (verified.length !== 1)
		return refuse("Sign in with a verified email before purchasing a membership.", 403);
	const buyer = validEmail(verified[0]!.subjectId.slice("member:".length));
	const stripe = getStripeClient(runtime.config);
	if (
		!stripe ||
		runtime.config.checkoutEnabled === false ||
		getCurrencyConfigurationError(runtime.config)
	)
		return refuse("Card checkout is unavailable.", 503);
	const record = await makeGift(runtime, input, buyer, false);
	const gift = record.gift!;
	if (gift.checkoutUrl && !gift.managedOffer) return { checkoutUrl: gift.checkoutUrl };
	const terms = termsCheckoutParams(runtime.config);
	const params: Stripe.Checkout.SessionCreateParams = {
		mode: "payment",
		customer_email: buyer,
		success_url: new URL("/membership/gifts?payment=received", gift.baseUrl).href,
		cancel_url: new URL("/membership/gifts", gift.baseUrl).href,
		line_items: [
			{
				quantity: 1,
				price_data: {
					currency: gift.currency,
					unit_amount: toMinorUnits(record.amountUsd),
					product_data: { name: gift.name },
				},
			},
		],
		...(terms.consentCollection ? { consent_collection: terms.consentCollection } : {}),
		...(terms.customText ? { custom_text: terms.customText } : {}),
		metadata: { ...terms.metadata, emdash_gift: record.id },
		payment_intent_data: { metadata: { emdash_gift: record.id } },
	};
	if (gift.managedOffer) {
		params.customer_creation = "always";
		params.client_reference_id = record.id;
		try {
			const checkout = await startOneTimeOffer({ ...runtime, stripe, params, offerId: gift.offerId, interval: gift.kind, name: gift.name,
				unitAmount: toMinorUnits(record.amountUsd), purchase: record.id, promotionCode: gift.promotionCode, returnPath: "/membership/gifts",
				checkCurrentOffer: async () => {
					const current = (await runtime.repositories.giftOffers.list()).find(offer => offer.id === gift.offerId);
					const plan = current && await runtime.repositories.rules.get(current.planId);
					const redeemDays = (Date.parse(gift.redeemBy) - Date.parse(gift.deliveryAt)) / DAY;
					if (!current || !open(current, (runtime.now ?? new Date()).toISOString()) || !plan || !isPlanRule(plan) ||
						current.kind !== gift.kind || current.durationDays !== gift.durationDays || current.redeemDays !== redeemDays ||
						current.price !== record.amountUsd || runtime.config.currency !== gift.currency || current.planId !== record.ruleId ||
						plan.scopeKey !== record.ruleScopeKey || plan.scopeType !== record.ruleScopeType ||
						(current.launchAt ?? undefined) !== gift.launchAt ||
						(current.launchAt && new Date(Date.parse(current.launchAt) + current.graceDays * DAY).toISOString() !== gift.graceUntil)) {
						throw new PluginRouteError("GIFT_OFFER_CHANGED", "The gift offer has changed. Choose a current offer to start again.", 409);
					}
				},
			});
			if (!checkout.redirectUrl) throw new OfferError(checkout.error ?? "Checkout is unavailable.");
			if (checkout.sessionId) {
				const current = await runtime.repositories.entitlements.getVersioned(record.id);
				if (current?.record.gift?.state === "pending") {
					await runtime.repositories.entitlements.saveIfUnchanged({ ...current.record,
						gift: { ...current.record.gift, checkoutSessionId: checkout.sessionId } }, current.revision);
				}
			}
			return { checkoutUrl: checkout.redirectUrl };
		} catch (error) {
			if (error instanceof OfferError) return refuse(error.message, 409);
			throw error;
		}
	}
	const session = await stripe.checkout.sessions.create(params, { idempotencyKey: record.id });
	if (!session.url) return refuse("Checkout is unavailable.", 503);
	// Persist the Checkout identity. If the response is interrupted, the same
	// attempt resumes this session; signed payment also binds it if it arrives first.
	const current = await runtime.repositories.entitlements.getVersioned(record.id);
	if (current?.record.gift && !current.record.gift.checkoutUrl) {
		await runtime.repositories.entitlements.saveIfUnchanged(
			{
				...current.record,
				gift: { ...current.record.gift, checkoutSessionId: session.id, checkoutUrl: session.url },
			},
			current.revision,
		);
	}
	return { checkoutUrl: session.url };
}

export async function giftAdmin(runtime: Runtime, input: z.infer<typeof giftAdminSchema>) {
	if (input.action === "save") {
		const offer: GiftOffer = {
			...input.offer,
			opensAt: input.offer.opensAt ? new Date(input.offer.opensAt).toISOString() : null,
			closesAt: input.offer.closesAt ? new Date(input.offer.closesAt).toISOString() : null,
			launchAt: input.offer.launchAt ? new Date(input.offer.launchAt).toISOString() : null,
		};
		const plan = await runtime.repositories.rules.get(offer.planId);
		if (
			!plan ||
			!isPlanRule(plan) ||
			(offer.kind === "gift" && (offer.launchAt || offer.earlyMemberCode)) ||
			(offer.launchAt && offer.opensAt && offer.launchAt <= offer.opensAt) ||
			!isWholeMinorUnitPrice(offer.price) ||
			offer.price < minimumCardCharge(runtime.config.currency) ||
			(offer.opensAt && offer.closesAt && offer.opensAt >= offer.closesAt)
		)
			return refuse("Choose a valid plan, price and availability period.");
		const prior = (await runtime.repositories.giftOffers.list()).find(
			(item) => item.id === offer.id,
		);
		if (prior && (prior.kind !== offer.kind || prior.planId !== offer.planId))
			return refuse("Create a new offer to change its plan or kind.");
		if (
			prior?.launchAt &&
			prior.launchAt <= (runtime.now ?? new Date()).toISOString() &&
			(prior.launchAt !== offer.launchAt || prior.graceDays !== offer.graceDays)
		)
			return refuse("The paid launch has already started. Its grace deadline is fixed.");
		if (prior?.launchAt && !offer.launchAt)
			return refuse("A scheduled paid launch cannot be cleared.");
		if (offer.kind === "founding" && offer.launchAt) await runtime.schedule();
		if (!(await runtime.repositories.giftOffers.save(offer, runtime.now)))
			return refuse("Offers changed. Try again.", 409);
		if (offer.kind === "founding" && offer.launchAt)
			await syncFoundingLaunches(runtime.repositories);
	} else if (input.action === "start-launch") {
		const launchAt = (
			input.launchAt ? new Date(input.launchAt) : (runtime.now ?? new Date())
		).toISOString();
		await runtime.schedule();
		if (!(await runtime.repositories.giftOffers.startLaunch(launchAt, input.graceDays)))
			return refuse("Offers changed. Retry the launch.", 409);
		await syncFoundingLaunches(runtime.repositories);
	} else if (input.action === "issue") {
		const recipient = input.recipient?.trim() ? validEmail(input.recipient) : null;
		const issue = () => makeGift(runtime, input, null, true);
		const record = recipient ? await withMemberWrite(runtime.kv, recipient, issue) : await issue();
		return { code: record.gift!.code, id: record.id };
	} else if (input.action === "export-founders") {
		const founders = (await runtime.repositories.entitlements.listGiftRecords()).filter(
			hasFounderBadge,
		);
		return { csv: founderCsv(founders) };
	} else if (input.action === "code") {
		const record = await runtime.repositories.entitlements.get(input.id);
		if (!record?.gift || record.status !== "active" || record.gift.state !== "ready")
			return refuse("This gift code is unavailable.", 404);
		return { id: record.id, code: record.gift.code };
	} else if (input.action === "revoke") {
		const stored = await runtime.repositories.entitlements.getVersioned(input.id);
		if (
			!stored?.record.gift ||
			stored.record.status === "refunded" ||
			stored.record.gift.state === "revoked"
		)
			return refuse("Gift not found or already ended.", 404);
		if (stored.record.gift.redeemedAt && stored.record.gift.recipient) await runtime.repositories.refreshMemberPlans(stored.record.gift.recipient, { baseline: true });
		if (stored.record.gift.state === "pending")
			return refuse("Pending payments cannot be revoked. Wait until payment is confirmed.");
		if (
			!(await runtime.repositories.entitlements.saveIfUnchanged(
				{ ...stored.record, status: "revoked", gift: { ...stored.record.gift, state: "revoked" } },
				stored.revision,
			))
		)
			return refuse("Gift changed. Try again.", 409);
		if (stored.record.gift.redeemedAt && stored.record.gift.recipient) await runtime.repositories.refreshMemberPlans(stored.record.gift.recipient);
	} else if (input.action === "dispatch") {
		await syncFoundingLaunches(runtime.repositories);
		await dispatchGifts(
			runtime.repositories,
			runtime.sender,
			runtime.now,
			runtime.emails ? { config: runtime.config, runtime: runtime.emails } : undefined,
		);
	}
	const records = (await runtime.repositories.entitlements.listGiftRecords()).filter(
		(item) => item.gift,
	);
	return {
		offers: await runtime.repositories.giftOffers.list(),
		plans: (await runtime.repositories.rules.listByModel("subscription"))
			.filter(isPlanRule)
			.map((item) => ({ id: item.id, name: item.name ?? item.scopeKey })),
		gifts: records.map((record) => ({
			id: record.id,
			recipient: record.gift!.recipient,
			name: record.gift!.name,
			state:
				record.status === "refunded" || record.gift!.state === "revoked"
					? record.status
					: record.gift!.disputeState === "open" || record.gift!.disputeState === "lost"
						? `disputed (${record.gift!.disputeState})`
						: record.status === "active"
							? record.gift!.state === "ready" &&
								record.gift!.redeemBy <= (runtime.now ?? new Date()).toISOString()
								? "expired"
								: record.gift!.state
							: record.status,
			deliveredAt: record.gift!.deliveredAt,
			deliverySuppressedAt: record.gift!.deliverySuppressedAt,
			deliveryAt: record.gift!.deliveryAt,
			redeemBy: record.gift!.redeemBy,
			redeemedAt: record.gift!.redeemedAt,
		})),
	};
}

/** Only called after Stripe's raw webhook signature has been verified. */
export async function giftStripeEvent(
	repositories: EmCashRepositories,
	event: Stripe.Event,
	config?: EmCashConfig,
): Promise<boolean> {
	if (event.type === "charge.dispute.created" || event.type === "charge.dispute.closed") {
		const dispute = event.data.object;
		const intent =
			typeof dispute.payment_intent === "string"
				? dispute.payment_intent
				: dispute.payment_intent?.id;
		if (!intent) return false;
		const paymentRef = `stripe:${intent}`;
		const state =
			event.type === "charge.dispute.created" ? "open" : dispute.status === "won" ? "won" : "lost";
		// A dispute can arrive before Checkout. Store its state separately from full refunds.
		await repositories.giftOffers.recordDispute(paymentRef, { state, eventAt: event.created });
		const record = await repositories.entitlements.findByPaymentRef(paymentRef);
		if (!record?.gift) return false;
		await reconcileGiftDispute(repositories, record.id, paymentRef);
		if (record.gift.redeemedAt && record.gift.recipient) await repositories.refreshMemberPlans(record.gift.recipient);
		return true;
	}
	if (
		event.type !== "checkout.session.completed" &&
		event.type !== "checkout.session.async_payment_succeeded"
	)
		return false;
	const session = event.data.object;
	const id = session.metadata?.emdash_gift;
	if (!id) return false;
	return await repositories.paymentHistory.whileRetained(id, () => confirmGiftPayment(repositories, session, id, event.created, config)) ?? true;
}

async function recordGiftPaid(repositories: EmCashRepositories, record: EntitlementRecord, sessionId: string) {
	const gift = record.gift!;
	if (gift.buyer) {
		const identity = { email: gift.buyer, resource: record.id, at: record.createdAt };
		await repositories.memberEvent({ type: "checkout.completed", ...identity, occurrence: sessionId });
		await repositories.memberEvent({ type: "gift.purchased", ...identity, occurrence: record.paymentRef });
	}
	if (isPaidFounder(record)) await recordGiftRedeemed(repositories, record);
}
async function recordGiftRedeemed(repositories: EmCashRepositories, record: EntitlementRecord) {
	const gift = record.gift!;
	if (gift.recipient && gift.redeemedAt) await repositories.memberEvent({ type: "gift.redeemed", email: gift.recipient,
		resource: record.id, occurrence: record.id, at: gift.redeemedAt });
}

async function confirmGiftPayment(
	repositories: EmCashRepositories,
	session: Stripe.Checkout.Session,
	id: string,
	eventCreated: number,
	config?: EmCashConfig,
) {
	const stored = await repositories.entitlements.getVersioned(id);
	const gift = stored?.record.gift;
	const intent =
		typeof session.payment_intent === "string"
			? session.payment_intent
			: session.payment_intent?.id;
	let paymentRef: string;
	let amountUsd: number;
	// A retained named gift may outlive the buyer's personal checkout record.
	// Signed retries of its already-bound payment only reconcile financial status.
	if (gift?.managedOffer && !gift.buyer && gift.state !== "pending" && gift.checkoutSessionId === session.id && stored?.record.paymentRef === `stripe:${intent ?? session.id}`) {
		if (await repositories.refunds.isRefunded(stored.record.paymentRef)) await repositories.entitlements.markRefunded(stored.record.paymentRef);
		await reconcileGiftDispute(repositories, stored.record.id, stored.record.paymentRef);
		return true;
	}
	if (gift?.managedOffer || session.metadata?.[ONE_TIME_ATTEMPT]) {
		if (session.payment_status === "unpaid") return true;
		const stripe = config && getStripeClient(config);
		if (!stripe || !config || !gift?.managedOffer || !stored) throw new Error("Missing recorded gift offer.");
		const canonical = await stripe.checkout.sessions.retrieve(session.id);
		const sale = await verifyOneTimeSale(repositories, config, canonical);
		if (!sale || sale.attempt.params.metadata?.emdash_gift !== id || sale.attempt.params.customer_email !== gift.buyer ||
			sale.attempt.oneTime?.offerId !== gift.offerId || sale.attempt.oneTime.interval !== gift.kind) throw new Error("Gift checkout did not match its stored offer.");
		paymentRef = sale.paymentRef;
		amountUsd = sale.amountUsd;
	} else {
		if (session.payment_status !== "paid") return true;
		if (!stored || !gift || !intent || session.mode !== "payment" ||
			(gift.checkoutSessionId && gift.checkoutSessionId !== session.id) || session.currency !== gift.currency ||
			session.amount_total !== toMinorUnits(stored.record.amountUsd)) throw new Error("Gift checkout did not match its stored offer.");
		paymentRef = `stripe:${intent}`;
		amountUsd = stored.record.amountUsd;
	}
	if (gift.state !== "pending" || stored.record.status !== "active") {
		if (stored.record.paymentRef === paymentRef) await recordGiftPaid(repositories, stored.record, session.id);
		if (
			stored.record.paymentRef === paymentRef &&
			(await repositories.refunds.isRefunded(paymentRef))
		)
			await repositories.entitlements.markRefunded(paymentRef);
		await reconcileGiftDispute(repositories, stored.record.id, paymentRef);
		if (isPaidFounder(stored.record))
			await repositories.readers.recordVerifiedFree(
				validEmail(gift.recipient),
				new Date(stored.record.createdAt),
			);
		return true;
	}
	const paidAt = new Date(eventCreated * 1000).toISOString();
	const founding = gift.kind === "founding";
	const foundingOffer = founding
		? (await repositories.giftOffers.list()).find((offer) => offer.id === gift.offerId)
		: undefined;
	const launch = foundingOffer?.launchAt
		? {
				launchAt: foundingOffer.launchAt,
				graceUntil: new Date(
					Date.parse(foundingOffer.launchAt) + foundingOffer.graceDays * DAY,
				).toISOString(),
			}
		: {};
	if (founding && gift.recipient) await repositories.refreshMemberPlans(gift.recipient, { baseline: true });
	const deliveryAt = gift.deliveryAt < paidAt ? paidAt : gift.deliveryAt;
	const redeemBy = new Date(
		Date.parse(deliveryAt) + Date.parse(gift.redeemBy) - Date.parse(gift.deliveryAt),
	).toISOString();
	const bought: EntitlementRecord = {
		...stored.record,
		createdAt: paidAt,
		amountUsd,
		paymentRef,
		...(founding
			? {
					subjectType: "member" as const,
					subjectId: memberSubjectId(validEmail(gift.recipient)),
					startsAt: paidAt,
					expiresAt: launch.graceUntil ?? gift.graceUntil ?? null,
				}
			: {}),
		gift: {
			...gift,
			...launch,
			checkoutSessionId: session.id,
			state: founding ? "redeemed" : "ready",
			deliveryAt,
			redeemBy,
			...(founding ? { redeemedAt: paidAt } : {}),
		},
	};
	if (!(await repositories.entitlements.saveIfUnchanged(bought, stored.revision)))
		throw new Error("Gift changed during payment. Retry webhook.");
	if (await repositories.refunds.isRefunded(paymentRef))
		await repositories.entitlements.markRefunded(paymentRef);
	await reconcileGiftDispute(repositories, bought.id, paymentRef);
	if (founding)
		await repositories.readers.recordVerifiedFree(validEmail(gift.recipient), new Date(paidAt));
	await recordGiftPaid(repositories, bought, session.id);
	return true;
}

async function hasOpenDispute(
	repositories: EmCashRepositories,
	paymentRef: string,
): Promise<boolean> {
	const dispute = await repositories.giftOffers.getDispute(paymentRef);
	return dispute?.state === "open" || dispute?.state === "lost";
}

async function reconcileGiftDispute(
	repositories: EmCashRepositories,
	id: string,
	paymentRef: string,
) {
	const marker = await repositories.giftOffers.getDispute(paymentRef);
	if (!marker) return;
	for (let attempt = 0; attempt < 5; attempt++) {
		const stored = await repositories.entitlements.getVersioned(id);
		const gift = stored?.record.gift;
		if (
			!stored ||
			!gift ||
			stored.record.paymentRef !== paymentRef ||
			stored.record.status === "refunded" ||
			gift.state === "revoked"
		)
			return;
		if (await repositories.refunds.isRefunded(paymentRef)) {
			await repositories.entitlements.markRefunded(paymentRef);
			return;
		}
		const state = marker.state;
		if (
			(gift.disputeEventAt ?? -1) > marker.eventAt ||
			((gift.disputeEventAt ?? -1) === marker.eventAt &&
				(gift.disputeState === state || (gift.disputeState !== "open" && state === "open")))
		)
			return;
		// A won dispute restores precisely this gift, unless an independent refund or owner revocation occurred.
		const updated: EntitlementRecord = {
			...stored.record,
			status: state === "won" ? "active" : "revoked",
			gift: { ...gift, disputeState: state, disputeEventAt: marker.eventAt },
		};
		if (await repositories.entitlements.saveIfUnchanged(updated, stored.revision)) return;
	}
	throw new Error("Gift dispute access changed. Retry webhook.");
}

type GiftNotice =
	| "accessReminderAt"
	| "receiptAt"
	| "deliveredAt"
	| "redeemedNoticeAt"
	| "reminderAt"
	| "launchReminderAt"
	| "launchNoticeAt"
	| "graceReminderAt"
	| "freeNoticeAt";

const giftNoticeKind: Record<GiftNotice, MembershipNoticeKind> = {
	receiptAt: "member.gift_bought",
	deliveredAt: "member.gift_received",
	redeemedNoticeAt: "member.gift_redeemed",
	reminderAt: "member.gift_redeem_reminder",
	accessReminderAt: "member.gift_ending",
	launchReminderAt: "member.founding_launch_soon",
	launchNoticeAt: "member.founding_launch",
	graceReminderAt: "member.founding_reminder",
	freeNoticeAt: "member.founding_ended",
};

function lifecycleGiftNotice(gift: GiftDetails, key: GiftNotice, link: URL, expiry: string | null) {
	const buyer = key === "receiptAt" || key === "redeemedNoticeAt";
	const codeLink =
		key === "deliveredAt" || key === "reminderAt" || (key === "receiptAt" && gift.kind === "gift");
	const date =
		key === "accessReminderAt"
			? expiry
			: key === "launchReminderAt"
				? gift.launchAt
				: key === "launchNoticeAt" || key === "graceReminderAt" || key === "freeNoticeAt"
					? gift.graceUntil
					: codeLink
						? gift.redeemBy
						: undefined;
	return {
		kind: giftNoticeKind[key],
		recipient: buyer ? gift.buyer! : gift.recipient!,
		planName: gift.name,
		...(codeLink ? { actionPath: link.pathname + link.search, redeemBy: gift.redeemBy } : {}),
		...(key === "deliveredAt" ? { personalMessage: gift.message } : {}),
		...(date ? { noticeDate: date } : {}),
	};
}

function nextGiftNotice(
	record: EntitlementRecord,
	now: Date,
	config?: EmCashConfig,
): GiftNotice | null {
	const gift = record.gift;
	const iso = now.toISOString();
	if (
		!gift ||
		record.status !== "active" ||
		!["ready", "redeemed"].includes(gift.state) ||
		(gift.dispatchLease && gift.dispatchLease > iso)
	)
		return null;
	if (!gift.receiptAt && gift.buyer) return "receiptAt";
	if (isPaidFounder(record) && gift.launchAt && gift.graceUntil) {
		if (iso >= gift.launchAt && !gift.launchNoticeAt) return "launchNoticeAt";
		if (iso >= gift.graceUntil) return gift.freeNoticeAt ? null : "freeNoticeAt";
		if (
			iso < gift.launchAt &&
			Date.parse(gift.launchAt) - now.getTime() <= 7 * DAY &&
			!gift.launchReminderAt
		)
			return "launchReminderAt";
		if (
			iso >= gift.launchAt &&
			Date.parse(gift.graceUntil) - now.getTime() <= 3 * DAY &&
			!gift.graceReminderAt
		)
			return "graceReminderAt";
		return null;
	}
	if (
		gift.kind === "gift" &&
		gift.state === "redeemed" &&
		gift.buyer &&
		!gift.redeemedNoticeAt &&
		(!gift.redemptionNoticeSuppressedAt || config?.membershipEmails.enabled["member.gift_redeemed"])
	)
		return "redeemedNoticeAt";
	if (
		gift.kind === "gift" &&
		gift.state === "redeemed" &&
		gift.recipient &&
		record.expiresAt &&
		record.expiresAt !== gift.accessReminderFor &&
		record.expiresAt > iso &&
		Date.parse(record.expiresAt) - now.getTime() <= 5 * DAY
	)
		return "accessReminderAt";
	if (gift.state !== "ready" || !gift.recipient || gift.deliveryAt > iso || gift.redeemBy <= iso)
		return null;
	if (
		!gift.deliveredAt &&
		(!gift.deliverySuppressedAt || config?.membershipEmails.enabled["member.gift_received"])
	)
		return "deliveredAt";
	if (gift.deliveredAt && !gift.reminderAt && Date.parse(gift.redeemBy) - now.getTime() <= 7 * DAY)
		return "reminderAt";
	return null;
}

function giftNoticeMessage(
	gift: GiftDetails,
	notice: GiftNotice,
	link: URL,
	expiresAt?: string | null,
) {
	const memberships = new URL("/membership", gift.baseUrl).href;
	const recipientName = notice === "deliveredAt" ? cleanEmailValue(gift.recipientName) : null;
	switch (notice) {
		case "receiptAt":
			return {
				to: gift.buyer!,
				subject: "Your membership purchase",
				text:
					gift.kind === "founding"
						? `Thank you for buying ${gift.name}. Sign in with this email address to access your founding membership.`
						: `Thank you for buying ${gift.name}. This is your redemption link to share${gift.recipient ? ` with ${gift.recipient}` : ""}:\n${link.href}\nThe code becomes available on ${gift.deliveryAt}; redeem by ${gift.redeemBy}.`,
			};
		case "accessReminderAt":
			return {
				to: gift.recipient!,
				subject: "Your gifted membership ends soon",
				text: `Your ${gift.name} membership ends on ${expiresAt}. You can see available memberships at ${memberships}.`,
			};
		case "launchReminderAt":
			return {
				to: gift.recipient!,
				subject: "Your founding membership is changing",
				text: `Paid memberships launch on ${gift.launchAt}. Your founding access lasts until ${gift.graceUntil}. See available offers at ${memberships}.`,
			};
		case "launchNoticeAt":
			return {
				to: gift.recipient!,
				subject: "Paid memberships have launched",
				text: `Your founding badge is permanent. Founding access lasts until ${gift.graceUntil}. View the new memberships and any eligible founding offer at ${memberships}.`,
			};
		case "graceReminderAt":
			return {
				to: gift.recipient!,
				subject: "Your founding access ends soon",
				text: `Founding access ends on ${gift.graceUntil}. Your badge stays on your account. View membership options at ${memberships}.`,
			};
		case "freeNoticeAt":
			return {
				to: gift.recipient!,
				subject: "Your founding access has ended",
				text: `Your founding badge remains, and you can continue signing in with your free account. Any other membership you hold continues independently. See available memberships at ${memberships}.`,
			};
		case "redeemedNoticeAt":
			return {
				to: gift.buyer!,
				subject: "Your membership gift was redeemed",
				text: `${gift.name} has been successfully redeemed.`,
			};
		case "reminderAt":
		case "deliveredAt":
			return {
				to: gift.recipient!,
				subject:
					notice === "reminderAt"
						? "Your membership gift expires soon"
						: `Your ${gift.kind === "founding" ? "founding membership" : "gift membership"}`,
				text: `${recipientName ? "Hi " + recipientName + ",\n\n" : ""}${gift.message ? gift.message + "\n\n" : ""}Redeem your membership before ${gift.redeemBy}:\n${link.href}\nSign in with this email address to redeem.`,
			};
	}
}

/** Retry failed or interrupted deliveries with a persisted claim lease. */
export async function dispatchGifts(
	repositories: EmCashRepositories,
	sender?: SignInEmailSender | null,
	now = new Date(),
	lifecycle?: { config: EmCashConfig; runtime: MembershipEmailRuntime },
) {
	if (!sender) return;
	const records = await repositories.entitlements.listGiftRecords();
	const potential = records.filter(
		(record) =>
			record.gift?.kind === "gift" &&
			record.gift.state === "redeemed" &&
			record.gift.recipient &&
			record.status === "active" &&
			record.expiresAt &&
			Date.parse(record.expiresAt) <= now.getTime() + 5 * DAY,
	);
	const projected = await repositories.entitlements.listForSubjects(
		[...new Set(potential.map((record) => record.subjectId))].map((subjectId) => ({
			subjectType: "member",
			subjectId,
		})),
	);
	const ends = new Map(projected.map((record) => [record.id, record.expiresAt]));
	const candidates = records.filter((record) =>
		nextGiftNotice(
			{ ...record, expiresAt: ends.get(record.id) ?? record.expiresAt },
			now,
			lifecycle?.config,
		),
	);
	// Bound the number of sends and storage writes in one Workers invocation.
	for (const candidate of candidates.reverse().slice(0, 10)) {
		const stored = await repositories.entitlements.getVersioned(candidate.id);
		const gift = stored?.record.gift;
		if (!stored || !gift) continue;
		let expiry = ends.get(candidate.id) ?? stored.record.expiresAt;
		const key = nextGiftNotice({ ...stored.record, expiresAt: expiry }, now, lifecycle?.config);
		if (
			!key ||
			(await repositories.refunds.isRefunded(stored.record.paymentRef)) ||
			(await hasOpenDispute(repositories, stored.record.paymentRef))
		)
			continue;
		if (key === "accessReminderAt") {
			expiry = await effectiveGiftExpiry(repositories, stored.record);
			if (nextGiftNotice({ ...stored.record, expiresAt: expiry }, now, lifecycle?.config) !== key)
				continue;
		}
		const iso = now.toISOString();
		const reminder =
			key === "accessReminderAt" || key === "graceReminderAt" || key === "freeNoticeAt";
		if (
			reminder &&
			gift.recipient &&
			(await hasRecurringGiftCoverage(repositories, gift.recipient, stored.record, now))
		) {
			await repositories.entitlements.saveIfUnchanged(
				{
					...stored.record,
					gift: {
						...gift,
						[key]: iso,
						...(key === "accessReminderAt" && expiry ? { accessReminderFor: expiry } : {}),
					},
				},
				stored.revision,
			);
			continue;
		}
		const claimed = {
			...stored.record,
			gift: { ...gift, dispatchLease: new Date(now.getTime() + 5 * 60_000).toISOString() },
		};
		if (!(await repositories.entitlements.saveIfUnchanged(claimed, stored.revision))) continue;
		const link = new URL("/membership/gifts", gift.baseUrl);
		link.searchParams.set("code", gift.code);
		try {
			let progress: GiftNotice | "deliverySuppressedAt" | "redemptionNoticeSuppressedAt" = key;
			if (lifecycle) {
				const notice = lifecycleGiftNotice(gift, key, link, expiry);
				const occurrence =
					key === "accessReminderAt" ||
					key === "launchReminderAt" ||
					key === "launchNoticeAt" ||
					key === "graceReminderAt" ||
					key === "freeNoticeAt"
						? `${candidate.id}:${key}:${notice.noticeDate}`
						: `${candidate.id}:${key}`;
				const queued = await queueMembershipNotice({
					repositories,
					...lifecycle,
					now,
					...notice,
					eventId: occurrence,
					giftId: candidate.id,
				});
				if (!queued && key === "deliveredAt") progress = "deliverySuppressedAt";
				if (!queued && key === "redeemedNoticeAt") progress = "redemptionNoticeSuppressedAt";
			} else {
				await sender.send(giftNoticeMessage(gift, key, link, expiry));
			}
			const current = await repositories.entitlements.getVersioned(candidate.id);
			if (
				current?.record.gift &&
				current.record.gift.dispatchLease === claimed.gift.dispatchLease
			) {
				await repositories.entitlements.saveIfUnchanged(
					{
						...current.record,
						gift: {
							...current.record.gift,
							[progress]: iso,
							...(key === "accessReminderAt" && expiry ? { accessReminderFor: expiry } : {}),
							dispatchLease: undefined,
						},
					},
					current.revision,
				);
			}
		} catch {
			// The persisted lease expires, allowing the scheduler to retry.
		}
	}
}

/** Launch grace is applied only to founding records, including paid purchases awaiting redemption.
 * The offer is stored first, and the scheduled job can resume a partially applied launch. */
export async function syncFoundingLaunches(repositories: EmCashRepositories) {
	const launches = new Map(
		(await repositories.giftOffers.list())
			.filter((offer) => offer.kind === "founding" && offer.launchAt)
			.map((offer) => [offer.id, offer]),
	);
	if (!launches.size) return;
	for (const record of await repositories.entitlements.listGiftRecords()) {
		if (!record.gift || record.gift.kind !== "founding" || record.status !== "active") continue;
		const launch = launches.get(record.gift.offerId);
		if (!launch?.launchAt) continue;
		const graceUntil = new Date(Date.parse(launch.launchAt) + launch.graceDays * DAY).toISOString();
		if (record.gift.launchAt === launch.launchAt && record.gift.graceUntil === graceUntil) continue;
		const current = await repositories.entitlements.getVersioned(record.id);
		if (!current?.record.gift || current.record.status !== "active") continue;
		const gift = {
			...current.record.gift,
			launchAt: launch.launchAt,
			graceUntil,
			launchReminderAt: undefined,
			launchNoticeAt: undefined,
			graceReminderAt: undefined,
			freeNoticeAt: undefined,
		};
		if (
			!(await repositories.entitlements.saveIfUnchanged(
				{
					...current.record,
					gift,
					...(gift.state === "redeemed" ? { expiresAt: graceUntil } : {}),
				},
				current.revision,
			))
		)
			throw new Error("Founding membership changed during launch; retrying is safe.");
	}
}

/** Founder-only coupon selection runs after mailbox proof and before recurring Checkout. */
export async function founderPromotionCode(input: {
	repositories: EmCashRepositories;
	email: string;
	planId: string;
	requestedCode?: string;
	previousSubscription?: boolean;
}): Promise<string | undefined> {
	const offers = (await input.repositories.giftOffers.list()).filter(
		(offer) => offer.kind === "founding" && offer.earlyMemberCode,
	);
	const requested = input.requestedCode;
	if (!offers.length) return requested;
	const restricted = requested
		? offers.filter((offer) => offer.earlyMemberCode?.toLowerCase() === requested.toLowerCase())
		: [];
	if (!offers.length || (requested && !restricted.length)) return requested;
	const email = normalizeEmail(input.email);
	if (!email) return requested;
	const [records, subscriptions, readers] = await Promise.all([
		input.repositories.entitlements.listForSubject(memberSubjectId(email)),
		input.repositories.subscriptions.listByEmail(email),
		input.repositories.readers.listByEmailKey(email),
	]);
	const customers = readers.flatMap((reader) =>
		reader.stripeCustomerId ? [reader.stripeCustomerId] : [],
	);
	const customerRecords = await input.repositories.subscriptions.listByCustomers(customers);
	const eligible = offers.find(
		(offer) =>
			(!restricted.length || restricted.some((item) => item.id === offer.id)) &&
			offer.planId === input.planId &&
			records.some((record) => isPaidFounder(record) && record.gift?.offerId === offer.id),
	);
	if (!eligible || input.previousSubscription || subscriptions.length || customerRecords.length) {
		if (restricted.length)
			return refuse(
				"This founding-member promotion is available only for the founder’s first subscription.",
				403,
			);
		return requested;
	}
	return eligible.earlyMemberCode;
}

function founderCsv(founders: readonly EntitlementRecord[]): string {
	const escape = (value: string) =>
		`"${(/^[=+@\-\t\r]/.test(value) ? "'" + value : value).replace(/"/g, '""')}"`;
	const rows = founders.map((record) => [
		record.gift!.recipient ?? "",
		record.gift!.name,
		record.ruleId ?? "",
		record.gift!.redeemedAt ?? record.createdAt,
		founderBadgePaymentStatus(record),
	]);
	return [["email", "founding_offer", "plan_id", "earned_at", "payment_status"], ...rows]
		.map((row) => row.map(escape).join(","))
		.join("\r\n");
}
