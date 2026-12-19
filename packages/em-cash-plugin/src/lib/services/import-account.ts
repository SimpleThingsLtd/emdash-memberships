import { classifyStripeReadError, retrieveImportStripeAccount } from "../payments/stripe-subscriptions.js";
import type { ImportStripeAccount } from "../repositories/imports.js";
import type { EmCashConfig } from "../types.js";

export async function readImportAccount(config: EmCashConfig): Promise<
	{ kind: "verified"; account: ImportStripeAccount } | { kind: "retry" | "unavailable" }
> {
	try {
		const account = await retrieveImportStripeAccount(config);
		return account ? { kind: "verified", account } : { kind: "unavailable" };
	} catch (error) {
		const failure = classifyStripeReadError(error);
		return { kind: failure === "unauthorized" || failure === "not_found" ? "unavailable" : "retry" };
	}
}

export async function importAccountProblem(config: EmCashConfig, expected: ImportStripeAccount | null): Promise<string | null> {
	const actual = await readImportAccount(config);
	if (actual.kind === "retry") return "Stripe account verification is temporarily unavailable. Try this step again.";
	if (actual.kind !== "verified") return "Stripe account details could not be read. Check the configured key and its account-read permission.";
	if (!expected || actual.account.id !== expected.id || actual.account.mode !== expected.mode) {
		return "The configured Stripe account or mode differs from this rehearsal. Reconnect the reviewed account and mode.";
	}
	return null;
}
