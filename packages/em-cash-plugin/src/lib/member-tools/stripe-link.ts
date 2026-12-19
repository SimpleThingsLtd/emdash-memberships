import { getStripeClient } from "../payments/stripe.js";
import { retrieveImportStripeAccount } from "../payments/stripe-subscriptions.js";
import { normalizeEmail } from "../email.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { inspectAdoption, readImportSubscription, reviewedBilling } from "../services/import-runner.js";
import { createImportedEntitlement, subscriptionPaymentRef } from "../services/subscriptions.js";
import { entitlementStateFor } from "../services/subscription-access.js";
import type { EmCashConfig, RuleRecord, SubscriptionRecord } from "../types.js";
import { inputError, type CsvMember } from "./import-csv.js";

async function checkLocalOwners(repositories: EmCashRepositories, row: CsvMember, account: { id: string; mode: "test" | "live" }) {
	const [readers, subscriptions] = await Promise.all([
		repositories.readers.listByStripeCustomerId(row.customer),
		repositories.subscriptions.listByCustomer(row.customer),
	]);
	if (readers.some((r) => r.csvStripeAccount && (r.csvStripeAccount.id !== account.id || r.csvStripeAccount.mode !== account.mode))) {
		inputError("This customer was linked to a different Stripe account or mode.");
	}
	const owners = [...readers.map((r) => r.email), ...subscriptions.flatMap((s) => [s.email, s.verifiedCheckoutEmail])];
	if (owners.some((owner) => owner && normalizeEmail(owner) !== row.email)) {
		inputError("This customer belongs to a different local member.");
	}
	if (row.subscription && await repositories.paymentHistory.isErased(subscriptionPaymentRef(row.subscription))) {
		inputError("This subscription was erased and cannot be relinked.");
	}
}

export async function inspectCsvLink(repositories: EmCashRepositories, config: EmCashConfig, row: CsvMember, rule: RuleRecord | null, now: Date) {
	const stripe = getStripeClient(config);
	const account = await retrieveImportStripeAccount(config);
	if (!stripe || !account) inputError("Configure Stripe with account, customer and subscription read access.");
	const customer = await stripe.customers.retrieve(row.customer);
	if (customer.deleted || customer.id !== row.customer || customer.livemode !== (account.mode === "live") ||
		normalizeEmail(customer.email) !== row.email) inputError("Stripe customer, mode or email does not match.");
	await checkLocalOwners(repositories, row, account);
	let record: SubscriptionRecord | null = null;
	let terms: ReturnType<typeof reviewedBilling> = null;
	if (row.subscription) {
		if (!rule) inputError("Map the existing subscription to a membership plan.");
		const fetched = await readImportSubscription(config, row.subscription);
		if (fetched.kind !== "snapshot" || fetched.snapshot.livemode !== customer.livemode) inputError("Stripe could not verify this subscription in the selected account and mode.");
		terms = reviewedBilling(fetched.snapshot);
		const result = await inspectAdoption({ repositories, config, rule, now, snapshot: fetched.snapshot, includeInactive: true,
			membership: { id: row.line, email: row.email, customerId: row.customer, subscriptionId: row.subscription, expirationDate: null } });
		if (result.kind !== "ready") inputError("Review this subscription before linking: " + result.reason);
		record = result.existing ?? { ...result.record, importSource: "csv", createdAt: row.startsAt ?? now.toISOString(),
			cancelAt: fetched.snapshot.cancelAt ?? null };
	}
	return { account, record, terms };
}

export async function applyCsvLink(repositories: EmCashRepositories, config: EmCashConfig, row: CsvMember,
	proposed: SubscriptionRecord | null, account: { id: string; mode: "test" | "live" }, now: Date, actor: string) {
	await checkLocalOwners(repositories, row, account);
	const reader = await repositories.readers.recordIdentity({ email: row.email, stripeCustomerId: row.customer, csvStripeAccount: account,
		portableId: row.readerRow && /^[a-f0-9]{64}$/.test(row.externalId) ? row.externalId : undefined, now: new Date(row.startsAt ?? now) });
	if (normalizeEmail(reader.email) !== row.email) inputError("This customer was claimed by a different member.");
	if (proposed) {
		const existing = await repositories.subscriptions.get(proposed.id);
		const saved = existing ?? ((await repositories.subscriptions.saveIfUnchanged(proposed, null)) ? proposed : await repositories.subscriptions.get(proposed.id));
		if (!saved || saved.stripeCustomerId !== row.customer || normalizeEmail(saved.email) !== row.email || saved.ruleId !== proposed.ruleId) inputError("Subscription ownership changed. Review again.");
		if (saved.importSource === "csv") {
			await createImportedEntitlement({ repositories, record: saved, nowIso: now.toISOString(),
				state: entitlementStateFor({ record: saved, graceDays: config.subscriptionGraceDays, now }) });
		}
	}
	await repositories.memberEvent({ type: "member.customer_linked", email: row.email, actor, resource: row.customer,
		occurrence: [row.email, row.customer, row.subscription].join("/") });
}
