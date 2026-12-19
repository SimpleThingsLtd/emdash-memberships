import type Stripe from "stripe";

export const SUBSCRIPTION_EVENT_TYPES = [
	"customer.subscription.created", "customer.subscription.updated", "customer.subscription.deleted",
	"customer.subscription.paused", "customer.subscription.resumed",
	"customer.subscription.trial_will_end", "customer.subscription.pending_update_applied",
	"customer.subscription.pending_update_expired",
];
export const INVOICE_EVENT_TYPES = ["invoice.paid", "invoice.payment_succeeded", "invoice.payment_failed"];
export const CHECKOUT_EVENT_TYPES = ["checkout.session.completed", "checkout.session.async_payment_succeeded"];
export const MEMBERSHIP_WEBHOOK_EVENTS = [
	...SUBSCRIPTION_EVENT_TYPES, ...INVOICE_EVENT_TYPES, ...CHECKOUT_EVENT_TYPES, "checkout.session.expired", "checkout.session.async_payment_failed", "charge.refunded",
	"charge.dispute.created", "charge.dispute.closed", "radar.early_fraud_warning.created",
] as Stripe.WebhookEndpointCreateParams.EnabledEvent[];
