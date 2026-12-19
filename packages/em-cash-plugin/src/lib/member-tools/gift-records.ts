import { PluginRouteError, type KVAccess } from "emdash";
import { normalizeEmail } from "../email.js";
import { classifyStripeSecretKeyMode, getStripeClient } from "../payments/stripe.js";
import type { CheckoutAttempt } from "../repositories/checkout-attempts.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { EmCashConfig } from "../types.js";
import type { MemberToolsContext } from "./context.js";
import { withMemberWrite } from "./member-write.js";

const conflict = (message: string): never => { throw new PluginRouteError("CONFLICT", message, 409); };

export function withGiftPurchase<T>(kv: KVAccess, buyer: string, recipient: unknown, buy: () => Promise<T>) {
	const [first, second] = [...new Set([buyer, normalizeEmail(recipient) ?? buyer])].sort();
	return withMemberWrite(kv, first!, () => second ? withMemberWrite(kv, second, buy) : buy());
}

/** Leave a gift purchased for somebody else redeemable, with the sender's details removed. */
export async function eraseGiftRecord(ctx: MemberToolsContext, repos: EmCashRepositories, config: EmCashConfig, id: string, email: string) {
	const stored = await ctx.storage.entitlements.getVersioned(id), gift = stored?.value.gift;
	if (!stored || !gift) return;
	const recipient = normalizeEmail(gift.recipient) === email;
	if (!recipient && normalizeEmail(gift.buyer) !== email) return;
	if (gift.dispatchLease && gift.dispatchLease > new Date().toISOString()) conflict("A gift email is being delivered. Retry erasure after it finishes.");
	const managedAttempts = gift.managedOffer && gift.state === "pending"
		? (await ctx.kv.list("checkout:sale:")).map(({value}) => value as CheckoutAttempt).filter(attempt => attempt.params?.metadata?.emdash_gift === id)
		: null;
	if (gift.state === "pending" && !(managedAttempts && managedAttempts.every(attempt => attempt.oneTimeClosed))) {
		const stripe = getStripeClient(config);
		if (!stripe || !gift.checkoutSessionId) return conflict("Reconcile the unfinished gift Checkout before erasing the account.");
		const session = await stripe.checkout.sessions.retrieve(gift.checkoutSessionId);
		if (session.id !== gift.checkoutSessionId || session.metadata?.emdash_gift !== id || session.mode !== "payment" ||
			session.livemode !== (classifyStripeSecretKeyMode(config.stripeSecretKey) === "live") || session.status !== "expired") {
			return conflict("Wait for the gift Checkout to expire or reconcile its payment before erasure.");
		}
	}
	if (!recipient && gift.recipient && gift.state !== "pending") {
		const clean = { ...gift, buyer: null, recipientName: undefined, message: "", checkoutSessionId: gift.managedOffer ? gift.checkoutSessionId : undefined, checkoutUrl: undefined };
		const saved = await ctx.storage.entitlements.compareAndSet(id, stored.revision, { ...stored.value, gift: clean });
		if (!saved.applied) conflict("The gift changed. Retry erasure.");
		return;
	}
	const remove = async () => {
		if (!(await ctx.storage.entitlements.compareAndDelete(id, stored.revision)).applied) conflict("The gift changed. Retry erasure.");
	};
	await repos.paymentHistory.erase(id, () => stored.value.source === "stripe" && stored.value.paymentRef !== id
		? repos.paymentHistory.erase(stored.value.paymentRef, remove) : remove());
}

/** Keep a replay receipt for the buyer's operation, without retaining its redemption credential. */
export async function retireGiftAttempts(kv: KVAccess, giftIds: Set<string>) {
	if (!giftIds.size) return;
	for (const { key, value } of await kv.list("gift-attempt:")) {
		const binding = value as { tokenHash?: string } | null;
		if (binding?.tokenHash && giftIds.has("gift:" + binding.tokenHash)) await kv.set(key, { erased: true });
	}
}
