import { getStripeClient } from "../payments/stripe.js";
import { toSubscriptionSnapshot } from "../payments/stripe-subscriptions.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { ImportRowReview } from "../repositories/imports.js";
import type { EmCashConfig } from "../types.js";
import { importAccountProblem } from "./import-account.js";
import { IMPORT_REASON_TEXT, needsRenewalRecheck, reviewSourceExpiry } from "./import-plan.js";
import { reviewedBilling } from "./import-runner.js";

function nextRenewal(billing: ImportRowReview["billing"]) {
	if (!billing) return { kind: "unknown" };
	if (billing.cancelAtPeriodEnd || ["canceled", "incomplete_expired"].includes(billing.status)) {
		return { kind: "none" };
	}
	return ["active", "trialing"].includes(billing.status) && billing.periodEnd
		? { kind: "projected", date: billing.periodEnd }
		: { kind: "unknown" };
}

export async function buildImportReport(repositories: EmCashRepositories, config: EmCashConfig) {
	const job = await repositories.imports.getJob();
	const rehearsal = job?.rehearsal;
	if (!job || !rehearsal?.completedAt || job.itemsDeletedAt || job.removing || job.state === "running") return null;

	const sourceSubscriptions = new Set<string>();
	const rows = [];
	for (let index = 0; index < job.chunkCount; index++) {
		const stored = await repositories.imports.getChunk(job.id, index);
		if (!stored) return null;
		for (const item of stored.chunk.items) {
			const row = item.row;
			if (!row?.review) return null;
			if (item.subscriptionId) sourceSubscriptions.add(item.subscriptionId);
			const review = reviewSourceExpiry(item, row.review, new Date(rehearsal.completedAt));
			const reasons = [...new Set([...review.reasons, ...(item.reason ? [item.reason] : [])])];
			const stale = needsRenewalRecheck(review);
			const accessEnd = stale ? { kind: "unknown" } : review.expiresAt ? { kind: "dated", date: review.expiresAt }
				: { kind: review.access === "complimentary" || reasons.includes("existing_grant") ? "indefinite" : "unknown" };
			rows.push({
				email: item.email || null,
				source: {
					row: row.number, id: row.sourceId, level: item.levelId, status: row.status,
					accessEnd: item.expirationDate ? { kind: "dated", date: item.expirationDate }
						: { kind: row.explicitNoEnd ? "indefinite" : "unknown" },
					billing: row.sourceBilling ?? null,
				},
				stripe: {
					customer: review.matchedCustomerId, subscription: review.matchedSubscriptionId,
					billing: review.billing, verifiedPaidThrough: review.verifiedStripeThrough ?? null,
					nextRenewal: stale ? { kind: "unknown" } : nextRenewal(review.billing),
				},
				proposed: {
					access: review.access, accessEnd, rule: review.rule,
					billing: review.billing?.status === "canceled" ? "Billing has ended. Preserve only verified remaining access."
						: review.matchedSubscriptionId ? "Retain the original Stripe agreement. Resolve any holds before adoption."
						: review.access === "complimentary" ? "Nonrenewing grant after approval." : "No billing change proposed.",
					applyResult: item.state,
				},
				evidence: { customerReference: item.customerId, subscriptionReference: item.subscriptionId },
				exceptions: reasons.map((reason) => ({ reason, explanation: reason === "unsupported_gateway"
					? `${IMPORT_REASON_TEXT[reason]} Agree who handles renewals and cancellations with that provider, then verify any access to grant.`
					: IMPORT_REASON_TEXT[reason] })),
			});
		}
	}
	const stripeOnly = [];
	let stripeInventoryReadAt: string | null = null;
	let reverseCheck = "No Stripe account verified. Compare the processor inventory before cutover.";
	const stripe = getStripeClient(config);
	if (stripe && rehearsal.account) {
		const problem = await importAccountProblem(config, rehearsal.account);
		if (problem) reverseCheck = problem;
		else {
			try {
				// Bound requests on Workers Free. An incomplete inventory is visible in the report.
				const limit = 1000;
				const subscriptions = await stripe.subscriptions.list({
					status: "all", limit: 100, expand: ["data.customer"],
				}).autoPagingToArray({ limit });
				for (const subscription of subscriptions) {
					if (sourceSubscriptions.has(subscription.id)) continue;
					const snapshot = toSubscriptionSnapshot(subscription);
					if (!snapshot) continue;
					const billing = reviewedBilling(snapshot);
					stripeOnly.push({
						subscription: snapshot.id, customer: snapshot.customerId, email: snapshot.email,
						billing, nextRenewal: nextRenewal(billing),
						action: "Verify the payer and service period against source and off-site records before adopting or excluding this agreement.",
					});
				}
				stripeInventoryReadAt = new Date().toISOString();
				reverseCheck = subscriptions.length === limit
					? "Inventory reached 1,000 agreements. Compare the remaining account data from a private Stripe export."
					: "Compared all Stripe subscription IDs to the uploaded file. Check whether any account agreements belong to other sites.";
			} catch {
				reverseCheck = "Stripe inventory is unavailable. Retry or compare a private Stripe export.";
			}
		}
	}
	const current = await repositories.imports.getJob();
	if (current?.id !== job.id || current.state !== job.state || current.removing || current.itemsDeletedAt ||
		current.rehearsal?.completedAt !== rehearsal.completedAt) return null;
	return {
		batch: job.id, sourceExportedAt: job.exportedAt, reviewedAt: rehearsal.completedAt,
		account: rehearsal.account, stripeInventoryReadAt, reverseCheck, rows, stripeOnly,
		restrictions: {
			...job.restrictions,
			shortcodeEntries: job.counts.entriesWithRestrictShortcode,
			action: "Review shortcode-only content manually. Recreate its access rules and verify as a visitor and an entitled reader before publishing.",
		},
	};
}
