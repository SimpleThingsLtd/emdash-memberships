import { getStripeClient } from "../payments/stripe.js";
import { retrieveImportStripeAccount } from "../payments/stripe-subscriptions.js";
import type { EmCashConfig, ReaderRecord, SubscriptionRecord } from "../types.js";

/** A customer-only CSV link can predate our local subscription records. Never start a second
 * checkout if the linked Stripe account is unavailable or still bills an untracked subscription. */
export async function hasUntrackedBilling(config: EmCashConfig, readers: ReaderRecord[], tracked: SubscriptionRecord[]) {
	const linked = readers.filter((r) => r.csvStripeAccount && r.stripeCustomerId);
	if (!linked.length) return false;
	try {
		const account = await retrieveImportStripeAccount(config), stripe = getStripeClient(config);
		if (!account || !stripe) return true;
		for (const r of linked) {
			if (account.id !== r.csvStripeAccount!.id || account.mode !== r.csvStripeAccount!.mode) return true;
			for await (const sub of stripe.subscriptions.list({ customer: r.stripeCustomerId!, status: "all", limit: 100 })) {
				if (!["canceled", "incomplete_expired"].includes(sub.status) &&
					!tracked.some((s) => s.id === sub.id && s.status === sub.status)) return true;
			}
		}
		return false;
	} catch { return true; }
}
