import { z } from "zod";
import type { KVAccess } from "emdash";
import type { RuleScopeType, SubscriptionInterval } from "../types.js";
import type { MembershipStripePrice } from "../payments/stripe-prices.js";

export const retentionReasonSchema = z.object({
	id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,39}$/),
	label: z.string().trim().min(1).max(100),
	offer: z.discriminatedUnion("type", [
		z.object({ type: z.literal("none") }),
		z.object({ type: z.literal("pause") }),
		z.object({ type: z.literal("switch"), ruleId: z.string().min(1).max(128), interval: z.enum(["month", "year"]) }),
		z.object({ type: z.literal("discount"), code: z.string().trim().regex(/^[A-Za-z0-9_-]{1,64}$/).transform((value) => value.toUpperCase()) }),
	]),
});
export type RetentionReason = z.infer<typeof retentionReasonSchema>;
export interface RetentionPolicy {
	switches: "self_service" | "approval";
	proration: "always_invoice" | "none";
	reasons: RetentionReason[];
}

const DEFAULT_POLICY: RetentionPolicy = {
	switches: "self_service", proration: "always_invoice",
	reasons: [
		{ id: "cost", label: "It costs too much", offer: { type: "none" } },
		{ id: "break", label: "I am taking a break", offer: { type: "pause" } },
		{ id: "other", label: "Another reason", offer: { type: "none" } },
	],
};

export const RETENTION_POLICY_KEY = "retention:policy";
export async function retentionPolicy(kv: KVAccess): Promise<RetentionPolicy> {
	return (await kv.get<RetentionPolicy>(RETENTION_POLICY_KEY)) ?? structuredClone(DEFAULT_POLICY);
}

export async function editRetentionPolicy(kv: KVAccess, edit: (policy: RetentionPolicy) => RetentionPolicy): Promise<void> {
	for (let attempt = 0; attempt < 6; attempt++) {
		const stored = await kv.getVersioned<RetentionPolicy>(RETENTION_POLICY_KEY);
		const next = edit(structuredClone(stored?.value ?? DEFAULT_POLICY));
		if (next.reasons.length > 12) throw new Error("Use up to twelve cancellation reasons.");
		if ((await kv.compareAndSet(RETENTION_POLICY_KEY, stored?.revision ?? null, next)).applied) return;
	}
	throw new Error("Another administrator changed the settings. Try again.");
}

export interface ChangePlan {
	ruleId: string;
	name: string;
	scopeType: RuleScopeType;
	scopeKey: string;
	currency: string;
	amount: number;
	interval: SubscriptionInterval;
	teamMax?: number;
	teamDomain?: string;
	stripePrice?: MembershipStripePrice;
}

export type BillingOperation = "switch" | "discount" | "pause" | "resume" | "cancel_now" | "cancel_at_end";
export type ChangeState = "approval" | "queued" | "working" | "applied" | "declined" | "failed" | "review";

export interface BillingChange {
	id: string;
	subscriptionId: string;
	customerId: string;
	membershipKey: string;
	requestHash: string;
	requestedAt: string;
	updatedAt: string;
	dueAt: string;
	state: ChangeState;
	operation: BillingOperation;
	title: string;
	startRule: string;
	startInterval: SubscriptionInterval;
	startAmount: number;
	startQuantity: number;
	currency: string;
	mode: "test" | "live";
	proration: RetentionPolicy["proration"];
	target?: ChangePlan;
	couponCode?: string;
	couponQuote?: string;
	/** Frozen processor identifiers are persisted before editing the subscription. */
	priceId?: string;
	promotionId?: string;
	originalItem?: string;
	originalPrice?: string;
	originalQuantity?: number;
	originalBilling?: string;
	providerSubmittedAt?: string;
	reason?: string;
	response?: "accepted" | "declined" | "no offer";
	requestedBy?: string;
	approvedBy?: string;
	reviewedBy?: string;
	reviewLeaseUntil?: string;
	firstAttemptAt?: string;
	attempts: number;
	message?: string;
}

export const finalChangeState = (state: ChangeState) => ["applied", "declined", "failed", "review"].includes(state);
export const retentionInputSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("list") }),
	z.object({ action: z.literal("withdraw"), membershipKey: z.string().regex(/^[a-f0-9]{64}$/), id: z.string().regex(/^[a-f0-9]{64}$/) }),
	z.object({
		action: z.literal("change"), membershipKey: z.string().regex(/^[a-f0-9]{64}$/), requestId: z.string().uuid(),
		choice: z.enum(["switch", "pause", "resume", "cancel_now", "cancel_at_end", "accept_offer"]),
		ruleId: z.string().min(1).max(128).optional(), interval: z.enum(["month", "year"]).optional(),
		reasonId: z.string().min(1).max(40).optional(),
		quote: z.string().regex(/^[a-f0-9]{64}$/).optional(),
	}),
]);
export type RetentionInput = z.infer<typeof retentionInputSchema>;

export interface ReaderBillingMembership {
	membershipKey: string; name: string; currentTerms: string; interval: SubscriptionInterval; status: string; cancelling: boolean; stopAt: string | null; resumeQuote?: string;
	switches: RetentionPolicy["switches"]; proration: RetentionPolicy["proration"];
	choices: { ruleId: string; interval: SubscriptionInterval; label: string; quote: string }[];
	reasons: { id: string; label: string; offer?: string; operation?: BillingOperation; quote?: string }[];
	changes: { id: string; title: string; state: ChangeState; message?: string; requestedAt: string }[];
}

export type StaffBillingMembership = ReaderBillingMembership & {
	subscriptionId: string;
	staffActions: { choice: "pause" | "resume" | "cancel_now" | "cancel_at_end"; label: string; quote: string }[];
};
