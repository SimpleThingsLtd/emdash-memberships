import type Stripe from "stripe";
import { emailKeyFromMemberSubjectId, normalizeEmail } from "../email.js";
import { checkoutStripePrice } from "../payments/stripe-prices.js";
import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import { sha256Hex } from "../rate-limit.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { returnPathname } from "../return-path.js";
import { sessionSubjects } from "../services/reader-session.js";
import type { CheckoutRouteOutput, EmCashConfig, RuleRecord, SessionSubject } from "../types.js";
import { ensureProduct, prepareCoupon } from "./coupons.js";
import { recoverPlaces } from "./inventory.js";
import { closeOneTimeAttempt, createOfferSession, locateOfferSession, ONE_TIME_ATTEMPT, oneTimeDiscount, verifyOneTimeSale } from "./one-time-sale.js";
import { OfferError, type OneTimeInterval } from "./repository.js";

interface OfferCheckout {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	request: Request;
	stripe: Stripe;
	params: Stripe.Checkout.SessionCreateParams;
	offerId: string;
	name: string;
	interval: OneTimeInterval;
	unitAmount: number;
	rule?: RuleRecord;
	/** Article locator or gift record, always resolved on the server. */
	purchase: string;
	promotionCode?: string;
	returnPath: string;
	/** Recheck the underlying gift when starting a fresh sale after abandonment. Open sessions retain their frozen terms. */
	checkCurrentOffer?: () => Promise<void>;
	now?: Date;
}

async function hasPurchased(repositories: EmCashRepositories, email: string, subjects: SessionSubject[]) {
	const [readers, subscriptions, gifts] = await Promise.all([
		repositories.readers.listByEmailKey(email), repositories.subscriptions.listAll(), repositories.entitlements.listGiftRecords(),
	]);
	const purchases = await repositories.entitlements.listForSubjects(subjects.filter(subject => subject.subjectType === "user"));
	return purchases.some(record => record.source === "stripe" && record.paymentRef.startsWith("stripe:")) ||
		readers.some(reader => reader.grantsCount > 0 || reader.totalSpentUsd > 0) ||
		subscriptions.some(sub => (normalizeEmail(sub.verifiedCheckoutEmail ?? sub.email) === email || readers.some(reader => reader.stripeCustomerId && reader.stripeCustomerId === sub.stripeCustomerId)) &&
			(sub.status === "active" || sub.status === "trialing" || !!sub.paidThrough || !!sub.firstPaidAt || !!sub.trialStartedAt)) ||
		gifts.some(record => record.source === "stripe" && record.gift?.buyer === email && record.paymentRef.startsWith("stripe:"));
}

/** A single durable claim serializes retries for this browser purchase, or all first-purchase offers for the verified mailbox. */
export async function startOneTimeOffer(input: OfferCheckout): Promise<CheckoutRouteOutput> {
	const { repositories, config, stripe, params } = input;
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if (mode !== "test" && mode !== "live") return { enabled: false, error: "Stripe is unavailable." };
	const code = input.promotionCode?.trim().toUpperCase();
	const coupon = code ? await repositories.offers.coupon(mode, code) : null;
	if (code && (!coupon || coupon.ruleId !== input.offerId || coupon.interval !== input.interval)) throw new OfferError("That promotion code cannot be used for this offer.");
	const now = input.now ?? new Date();
	const subjects = await sessionSubjects(repositories, input.request, now);
	const emails = subjects.flatMap(subject => subject.subjectType === "member" ? emailKeyFromMemberSubjectId(subject.subjectId) ?? [] : []);
	const email = emails.length === 1 ? emails[0] : null;
	if (coupon?.firstPurchase && !email) {
		return { enabled: true, verificationRequired: true, verificationUrl: `${config.signInPath}?purchase=1&from=${encodeURIComponent(returnPathname(input.returnPath))}`,
			error: "Verify your email to use this first-purchase code. Then return to this offer and enter the code again." };
	}
	if (!params.client_reference_id) throw new OfferError("Open this offer on the site to start a checkout bound to your browser.");
	if (email) params.customer_email = email;
	const account = await stripe.accounts.retrieve();
	const identity = coupon?.firstPurchase ? ["first", email] : [input.interval, input.offerId, input.purchase, params.client_reference_id];
	const attempts = repositories.checkoutAttempts;
	const identityKey = await attempts.identityKey(JSON.stringify(["one-time", account.id, mode, ...identity]));
	const purchaseKey = JSON.stringify([input.interval, input.offerId, input.purchase, params.client_reference_id, email, code ?? null]);
	for (let retry = 0; retry < 10; retry++) {
		const claim = await attempts.getClaim(identityKey);
		let stored = claim && await attempts.getById(claim.attemptId);
		if (claim && !stored?.record.oneTime) throw new OfferError("The earlier checkout could not be confirmed.");
		if (stored && !stored.record.oneTimeClosed) {
			const record = stored.record;
			const expired = record.params.expires_at! * 1000 <= now.getTime();
			if (record.sessionId || expired) {
				const session = await locateOfferSession(stripe, record, now);
				if (!session || session.status === "expired") {
					await closeOneTimeAttempt(repositories, record);
					continue;
				}
				if (session.status === "complete") {
					const sale = await verifyOneTimeSale(repositories, config, session);
					if (!sale) throw new OfferError("Your previous checkout is awaiting confirmation.");
					if (coupon?.firstPurchase) throw new OfferError("This first-purchase code has already been used for your account.");
					// An expired day pass or refunded article can be bought again.
					const entitlement = await repositories.entitlements.findByPaymentRef(sale.paymentRef);
					if (input.interval === "one_time" && entitlement && (entitlement.status === "refunded" || (entitlement.expiresAt && entitlement.expiresAt <= now.toISOString()))) {
						stored = null;
					} else if (record.purchaseKey === purchaseKey) {
						return { enabled: true, sessionId: session.id, redirectUrl: record.params.success_url!.replace("{CHECKOUT_SESSION_ID}", session.id) };
					}
				} else if (session.status === "open" && session.url && record.purchaseKey === purchaseKey) {
					return { enabled: true, sessionId: session.id, redirectUrl: session.url };
				}
			}
			if (stored && record.purchaseKey !== purchaseKey) throw new OfferError("Finish the earlier checkout or wait for it to expire before choosing another offer or code.");
		}
		if (!stored || stored.record.oneTimeClosed) {
			await input.checkCurrentOffer?.();
			if (coupon?.firstPurchase && await hasPurchased(repositories, email!, subjects)) throw new OfferError("This offer is for first-time buyers.");
			if (coupon && (!coupon.value || oneTimeDiscount(input.unitAmount, coupon.value) < 1)) {
				throw new OfferError("This promotion code does not reduce the price of this offer.");
			}
			const imported = input.rule && await checkoutStripePrice(stripe, input.rule, "one_time", mode, config.currency);
			const product = imported?.productId ?? await ensureProduct(stripe, await repositories.offers.siteId(), { id: input.offerId, name: input.name }, input.interval, input.rule && coupon ? coupon.productId : undefined);
			const line = params.line_items![0];
			if (line.price_data) {
				delete line.price_data.product_data;
				line.price_data.product = product;
			}
			await prepareCoupon({ repository: repositories.offers, config, ruleId: input.offerId, interval: input.interval, params,
				code, now, previousPurchase: false, verifiedBuyer: !!email, oneTimeProduct: product });
			const id = crypto.randomUUID();
			params.metadata = { ...params.metadata, [ONE_TIME_ATTEMPT]: id };
			params.expires_at = Math.floor(now.getTime() / 1000) + 3600;
			const currency = imported?.currency ?? line.price_data!.currency;
			if (coupon?.value && "amountOff" in coupon.value && coupon.value.currency !== currency) throw new OfferError("This code is for another currency.");
			params.currency = currency;
			params.adaptive_pricing = { enabled: false };
			const record: CheckoutAttempt = {
				id, purchaseKey, createdAt: now.toISOString(), processorKeyFingerprint: await sha256Hex(config.stripeSecretKey!), processorMode: mode,
				identityKeys: [identityKey], sessionId: null, state: "preparing", params,
				oneTime: { offerId: input.offerId, interval: input.interval, accountId: account.id, productId: product, currency,
					...(coupon?.value ? { discount: coupon.value } : {}),
					unitAmount: input.unitAmount, firstPurchase: coupon?.firstPurchase === true },
			};
			const revision = await attempts.saveById(null, record);
			if (!revision || !await attempts.claim(identityKey, claim?.revision ?? null, id)) continue;
			stored = { record, revision };
		}
		const record = stored.record;
		if (record.state === "preparing") {
			const offer = await repositories.offers.price(mode, input.offerId, input.interval);
			if (offer) await recoverPlaces(repositories, config, offer, now);
			try {
				const revision = stored.revision;
				await repositories.offers.reserve(mode, input.offerId, input.interval, record.id, record.params.expires_at!, input.now ?? new Date(),
					async () => (await attempts.getById(record.id))?.revision === revision);
			} catch (error) {
				// A refused reservation never reached Stripe. A different code may be selected immediately.
				if (await attempts.saveById(stored.revision, { ...record, oneTimeClosed: true })) await closeOneTimeAttempt(repositories, record);
				throw error;
			}
			if (!await attempts.saveById(stored.revision, { ...record, state: "ready" })) continue;
		}
		let session: Stripe.Checkout.Session;
		try {
			session = await createOfferSession(stripe, record);
		} catch (error) {
			// A definite invalid price/code creates no session. A timeout retains the claim and exact idempotency key.
			const failure = error as { statusCode?: number; type?: string };
			if (failure.statusCode === 400 && failure.type === "StripeInvalidRequestError") await closeOneTimeAttempt(repositories, record);
			throw new OfferError("Stripe could not open this offer. Check the code or retry the same checkout.");
		}
		if (!session.url) throw new OfferError("Stripe has not confirmed the checkout URL. Try again.");
		await attempts.recordSession(record.id, session.id);
		return { enabled: true, sessionId: session.id, redirectUrl: session.url };
	}
	throw new OfferError("Your checkout is being prepared. Try again shortly.");
}
