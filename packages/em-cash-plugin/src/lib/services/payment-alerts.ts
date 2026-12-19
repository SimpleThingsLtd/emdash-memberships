import type { StorageCollection } from "emdash";
import type Stripe from "stripe";
import type { EmCashRepositories } from "../repositories/index.js";
import { giftStripeEvent } from "./gifts.js";
import { normalizeEmail } from "../email.js";
import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import { subscriptionIdFromInvoice } from "../payments/stripe-subscriptions.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashConfig, EntitlementRecord, SubscriptionRecord } from "../types.js";

export type PaymentAlertEvent = Extract<Stripe.Event, { type:
	"charge.dispute.created" | "charge.dispute.closed" | "radar.early_fraud_warning.created" }>;
export function isPaymentAlert(event: Stripe.Event): event is PaymentAlertEvent {
	return event.type === "charge.dispute.created" || event.type === "charge.dispute.closed" ||
		event.type === "radar.early_fraud_warning.created";
}
type PaymentAlert = {
	eventId: string;
	caseId: string;
	chargeId: string;
	kind: "Dispute opened" | "Dispute won" | "Dispute closed" | "Early fraud warning";
	at: string;
};
export interface PaymentAlertHistory { recent: PaymentAlert[] }
const MAX_RECENT = 30;
const requestOptions = { timeout: 5000, maxNetworkRetries: 0 };
const idOf = (value: string | { id: string } | null | undefined) => typeof value === "string" ? value : value?.id;
const billingRef = (subscription: string, customer: string) => "subscription:" + subscription + "/" + customer;
const recentFirst = (a: PaymentAlert, b: PaymentAlert) => b.at.localeCompare(a.at) || b.eventId.localeCompare(a.eventId);

async function remember(store: StorageCollection<PaymentAlertHistory>, ref: string, alert: PaymentAlert) {
	const key = await sha256Hex(ref);
	for (let attempt = 0; attempt < 8; attempt++) {
		const previous = await store.getVersioned(key);
		if (previous?.value.recent.some(row => row.eventId === alert.eventId)) return;
		const next = [...(previous?.value.recent ?? []), alert].sort(recentFirst).slice(0, MAX_RECENT);
		if (!next.includes(alert) || (await store.compareAndSet(key, previous?.revision ?? null, { recent: next })).applied) return;
	}
	throw new Error("The payment history changed. Retry the Stripe delivery.");
}

/** Verify the charge in this site's Stripe account before recording its case or changing gift access.
 * The payment keys carry no mailbox. A webhook that arrives before Checkout becomes visible
 * only when a local purchase or billing record establishes who paid for that charge. */
export async function recordPaymentAlert(input: {
	store: StorageCollection<PaymentAlertHistory>; repositories: EmCashRepositories;
	stripe: Stripe; config: EmCashConfig; event: PaymentAlertEvent;
}): Promise<string | null> {
	const { store, repositories, stripe, config, event } = input;
	const object = event.data.object;
	const live = classifyStripeSecretKeyMode(config.stripeSecretKey) === "live";
	const chargeId = idOf(object.charge);
	if (event.livemode !== live || object.livemode !== live || !chargeId) return null;
	if (event.account) {
		const owner = config.stripeAccountId ?? (await stripe.accounts.retrieve({}, requestOptions)).id;
		if (event.account !== owner) return null;
	}
	let charge: Stripe.Charge;
	try {
		charge = await stripe.charges.retrieve(chargeId, {}, requestOptions);
	} catch (error) {
		if ((error as { statusCode?: number }).statusCode === 404) return null;
		throw error;
	}
	const intent = idOf(charge.payment_intent);
	if (charge.id !== chargeId || charge.livemode !== live || !intent ||
		(object.payment_intent && idOf(object.payment_intent) !== intent)) return null;
	const alert: PaymentAlert = {
		eventId: event.id, caseId: object.id, chargeId, at: new Date(event.created * 1000).toISOString(),
		kind: event.type === "radar.early_fraud_warning.created" ? "Early fraud warning" :
			event.type === "charge.dispute.created" ? "Dispute opened" :
				event.data.object.status === "won" ? "Dispute won" : "Dispute closed",
	};
	const paymentRef = "stripe:" + intent;
	await remember(store, paymentRef, alert);
	if (event.type !== "radar.early_fraud_warning.created") {
		await giftStripeEvent(repositories, { ...event, data: { ...event.data, object: { ...event.data.object, payment_intent: intent } } });
	}
	const customer = idOf(charge.customer);
	if (!customer || await repositories.entitlements.findByPaymentRef(paymentRef)) return intent;
	// A customer can pay for unrelated services in the same Stripe account. Only the exact
	// invoice payment can associate this alert with a local recurring subscription.
	const payments = stripe.invoicePayments.list({
		payment: { type: "payment_intent", payment_intent: intent }, status: "paid",
		expand: ["data.invoice"], limit: 100,
	}, requestOptions);
	for await (const payment of payments) {
		if (payment.status !== "paid" || payment.livemode !== live || payment.payment.type !== "payment_intent" ||
			idOf(payment.payment.payment_intent) !== intent) continue;
		const invoice = typeof payment.invoice === "string" ? await stripe.invoices.retrieve(payment.invoice, {}, requestOptions) : payment.invoice;
		if (invoice.deleted || invoice.livemode !== live || idOf(invoice.customer) !== customer) continue;
		const subscription = subscriptionIdFromInvoice(invoice);
		if (subscription) await remember(store, billingRef(subscription, customer), alert);
	}
	return intent;
}

/** Load staff history only through the payer's locally owned payment references. */
export async function memberPaymentAlerts(store: StorageCollection<PaymentAlertHistory>, email: string, entitlements: EntitlementRecord[], subscriptions: SubscriptionRecord[]) {
	const refs = new Set(entitlements.filter(record => record.source === "stripe" && record.paymentRef.startsWith("stripe:pi_") &&
		(!record.gift || normalizeEmail(record.gift.buyer) === email)).map(record => record.paymentRef));
	for (const sub of subscriptions) if (sub.stripeCustomerId) refs.add(billingRef(sub.id, sub.stripeCustomerId));
	const alerts = new Map<string, PaymentAlert>();
	if (!refs.size) return [];
	const histories = await store.getMany(await Promise.all([...refs].map(sha256Hex)));
	for (const { recent } of histories.values()) for (const row of recent) alerts.set(row.eventId, row);
	return [...alerts.values()].sort(recentFirst).slice(0, MAX_RECENT);
}
