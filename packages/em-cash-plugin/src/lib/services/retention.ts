import { PluginRouteError, type KVAccess, type PluginContext } from "emdash";
import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { isSameSitePost } from "../http-origin.js";
import { formatMoney, isWholeMinorUnitPrice, toMinorUnits } from "../money.js";
import { availability, OfferError } from "../offers/repository.js";
import { billingChangeHold, recoverPlaces } from "../offers/inventory.js";
import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import { BillingChangeError, stripeBillingProvider, type BillingProvider, type ProcessorMembership, type PublishedPromotion } from "../payments/stripe-retention.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { subscriptionOffers } from "../subscription-plans.js";
import type { EmCashConfig, RuleRecord, SubscriptionRecord } from "../types.js";
import { billingMembershipKey, sessionBillingRecords } from "./billing-memberships.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";
import { currentSession } from "./reader-session.js";
import { finalChangeState, retentionPolicy, type BillingChange, type BillingOperation, type ChangePlan, type RetentionInput, type RetentionPolicy, type RetentionReason } from "./retention-policy.js";
import { syncSubscription } from "./subscriptions.js";

export const BILLING_CHANGES_TASK = "membership-billing-changes";
const MINUTE = 60_000;
const AUTOMATIC_RETRY_WINDOW = 23 * 60 * MINUTE;
const LOCK_PREFIX = "retention:applying:";

export interface RetentionRuntime {
	repositories: EmCashRepositories;
	kv: KVAccess;
	config: EmCashConfig;
	cron?: PluginContext["cron"];
	emails?: MembershipEmailRuntime;
	provider?: BillingProvider;
	now?: Date;
}

export async function ensureBillingSchedule(cron: PluginContext["cron"]): Promise<void> {
	if (cron && !(await cron.list()).some((task) => task.name === BILLING_CHANGES_TASK)) {
		await cron.schedule(BILLING_CHANGES_TASK, { schedule: "*/5 * * * *" });
	}
}

function terms(rule: RuleRecord, interval: ChangePlan["interval"], currency: string): ChangePlan | null {
	const offer = subscriptionOffers(rule).find((candidate) => candidate.interval === interval);
	if (!offer || !isWholeMinorUnitPrice(offer.priceUsd) || rule.requiredPlanId) return null;
	return {
		ruleId: rule.id, name: rule.name || "Membership", scopeType: rule.scopeType, scopeKey: rule.scopeKey,
		amount: toMinorUnits(offer.priceUsd), interval, currency,
		...(rule.teamSeatsMax && { teamMax: rule.teamSeatsMax, teamDomain: rule.teamDomain }),
		...(rule.stripePrices?.[interval] && { stripePrice: rule.stripePrices[interval] }),
	};
}

function compatible(record: SubscriptionRecord, target: ChangePlan): boolean {
	if (target.currency !== (record.currency ?? "usd") || (target.scopeType !== "site" && target.scopeType !== "collection" && record.ruleId !== target.ruleId)) return false;
	if (record.team) return Boolean(target.teamMax && target.teamMax >= record.team.seats && (target.teamDomain ?? "") === (record.team.domain ?? ""));
	return !target.teamMax;
}

function viewChange(change: BillingChange) {
	return { id: change.id, title: change.title, state: change.state, message: change.message, requestedAt: change.requestedAt };
}

type QuotedOffer = { operation: "switch"; label: string; target: ChangePlan }
	| { operation: "pause"; label: string }
	| { operation: "discount"; label: string; coupon: PublishedPromotion };

const directTerms = {
	pause: { operation: "pause", label: "Pause billing and membership access" },
	resume: { operation: "resume", label: "Resume membership" },
	cancel_now: { operation: "cancel_now", label: "Cancel billing and access immediately" },
	cancel_at_end: { operation: "cancel_at_end", label: "Cancel at the end of the billing period" },
} as const;

function availableDirectChanges(record: SubscriptionRecord): (keyof typeof directTerms)[] {
	const choices: (keyof typeof directTerms)[] = ["cancel_now"];
	if (record.cancelAtPeriodEnd || record.cancelAt || record.status === "paused") choices.push("resume");
	else if (record.status === "active" || record.status === "trialing") choices.push("pause");
	if (!record.cancelAtPeriodEnd && !record.cancelAt) choices.push("cancel_at_end");
	return choices;
}

export function billingTerms(amount: number, currency: string, interval: ChangePlan["interval"], quantity: number): string {
	const unit = formatMoney(amount / 100, currency);
	return quantity > 1 ? `${formatMoney(amount * quantity / 100, currency)} per ${interval} for ${quantity} seats (${unit} each)` : `${unit} per ${interval}`;
}

function switchOffer(record: SubscriptionRecord, target: ChangePlan): QuotedOffer & { operation: "switch" } {
	return { operation: "switch", target, label: `Switch to ${target.name}, ${billingTerms(target.amount, target.currency, target.interval, record.team?.seats ?? 1)}` };
}

function promotionTerms(coupon: PublishedPromotion) {
	return [coupon.code, coupon.accountId, coupon.mode, coupon.productId, coupon.couponId, coupon.promotionId,
		coupon.ruleId, coupon.interval, coupon.terms, coupon.firstPurchase, coupon.expiresAt];
}

function planTerms(plan: ChangePlan) {
	const p = plan.stripePrice;
	return [plan.ruleId, plan.name, plan.scopeType, plan.scopeKey, plan.amount, plan.interval, plan.currency, plan.teamMax, plan.teamDomain,
		p && [p.id, p.productId, p.accountId, p.interval, p.currency, p.mode, p.unitAmount]];
}

/** Covers everything the reader is about to approve, including team quantity and invoice policy. */
function quoteFor(input: RetentionRuntime, record: SubscriptionRecord, policy: RetentionPolicy, offer: QuotedOffer | (typeof directTerms)[keyof typeof directTerms], reason?: RetentionReason, actor?: string): Promise<string> {
	return sha256Hex(JSON.stringify([
		"billing-confirmation-v1", actor ?? "reader", record.id, record.stripeCustomerId, classifyStripeSecretKeyMode(input.config.stripeSecretKey), input.config.stripeAccountId,
		record.ruleId, record.ruleScopeType, record.ruleScopeKey, record.currency ?? "usd", record.interval, toMinorUnits(record.priceUsd),
		record.team?.seats ?? 1, record.team?.priceId ?? record.managedPriceId, record.team?.itemId ?? record.managedItemId,
		record.status, record.cancelAtPeriodEnd, record.cancelAt, reason?.id, reason?.label, offer.operation, offer.label,
		offer.operation === "switch" ? [planTerms(offer.target), policy.switches, policy.proration] : null,
		offer.operation === "discount" ? promotionTerms(offer.coupon) : null,
	]));
}

function quoteChanged(): never {
	throw new PluginRouteError("CONFLICT", "The membership terms have changed. Review the current price or offer and confirm again.", 409);
}

async function couponFor(input: RetentionRuntime, record: SubscriptionRecord, code: string): Promise<PublishedPromotion | null> {
	const mode = classifyStripeSecretKeyMode(input.config.stripeSecretKey);
	if (mode !== "test" && mode !== "live") return null;
	const [coupon, gifts] = await Promise.all([input.repositories.offers.coupon(mode, code), input.repositories.giftOffers.list()]);
	if (gifts.some(offer => offer.kind === "founding" && offer.earlyMemberCode?.toUpperCase() === code.toUpperCase())) return null;
	return coupon && coupon.mode === mode && coupon.active && !coupon.firstPurchase && coupon.ruleId === record.ruleId && coupon.interval === record.interval &&
		(!coupon.expiresAt || coupon.expiresAt > (input.now ?? new Date()).toISOString()) ? coupon : null;
}

async function stayOffer(input: RetentionRuntime, record: SubscriptionRecord, reason: RetentionReason): Promise<QuotedOffer | null> {
	if (reason.offer.type === "pause" && record.status !== "paused") return { label: "Pause billing and membership access", operation: "pause" as const };
	if (reason.offer.type === "discount") {
		const coupon = await couponFor(input, record, reason.offer.code);
		if (coupon) return { label: coupon.terms, operation: "discount" as const, coupon };
	}
	if (reason.offer.type === "switch") {
		const rule = await input.repositories.rules.get(reason.offer.ruleId);
		const target = rule && terms(rule, reason.offer.interval, input.config.currency);
		if (target && compatible(record, target) && (target.ruleId !== record.ruleId || target.interval !== record.interval)) {
			return switchOffer(record, target);
		}
	}
	return null;
}

async function verifiedBillingRecords(input: RetentionRuntime, request: Request) {
	const session = await currentSession(input.repositories, request, input.now);
	const proved = session?.session.subjects.filter((subject) => subject.subjectType === "member" && emailKeyFromMemberSubjectId(subject.subjectId)) ?? [];
	return proved.length ? sessionBillingRecords(input.repositories, proved) : [];
}

export async function readerBillingChanges(input: RetentionRuntime, request: Request, interaction: RetentionInput) {
	if (interaction.action !== "list" && (request.method !== "POST" || !isSameSitePost(request))) {
		throw new PluginRouteError("FORBIDDEN", "Change a membership from your account on this site.", 403);
	}
	const records = await verifiedBillingRecords(input, request);
	return billingChangesFor(input, records, interaction);
}

export async function staffBillingChanges(input: RetentionRuntime, user: { id: string; role: number } | null | undefined, email: string, interaction: RetentionInput) {
	if (!user?.id || user.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can change a member's billing.", 403);
	const mailbox = normalizeEmail(email);
	if (!mailbox) throw new BillingChangeError("Enter the member's billing mailbox.");
	if (interaction.action === "withdraw" || interaction.action === "change" && interaction.choice === "accept_offer") {
		throw new BillingChangeError("Select an administrator billing action.");
	}
	const records = await sessionBillingRecords(input.repositories, [{ subjectType: "member", subjectId: memberSubjectId(mailbox) }]);
	return billingChangesFor(input, records, interaction, { id: user.id, email: mailbox });
}

async function billingChangesFor(input: RetentionRuntime, records: SubscriptionRecord[], interaction: RetentionInput, actor?: { id: string; email: string }) {
	const memberships = await Promise.all(records.map(async record => ({ record, key: await billingMembershipKey(record.id) })));
	if (interaction.action === "list") {
		const policy = await retentionPolicy(input.kv);
		const rules = memberships.length ? await input.repositories.rules.listByModel("subscription") : [];
		const mode = classifyStripeSecretKeyMode(input.config.stripeSecretKey);
		const prices = memberships.length && (mode === "test" || mode === "live") ? await input.repositories.offers.prices(mode) : [];
		const observed = await Promise.all(prices.map(async price => {
			const now = input.now ?? new Date();
			if (price.limit !== null && Object.values(price.held).some(expiry => expiry * 1000 <= +now)) {
				try {
					await recoverPlaces(input.repositories, input.config, price, now);
					return await input.repositories.offers.price(price.mode, price.ruleId, price.interval) ?? price;
				} catch { return price; }
			}
			return price;
		}));
		const closed = new Set(observed.filter(price => {
			const stock = availability(price, input.now);
			return stock.ended || stock.remaining === 0;
		}).map(price => JSON.stringify([price.ruleId, price.interval])));
		const open = (plan: ChangePlan) => (!plan.stripePrice || plan.stripePrice.mode === mode) && !closed.has(JSON.stringify([plan.ruleId, plan.interval]));
		return { memberships: await Promise.all(memberships.filter(({ record }) => record.status !== "canceled" && record.status !== "incomplete_expired").map(async ({ record, key }) => {
			const cancelling = Boolean(record.cancelAtPeriodEnd || record.cancelAt);
			const plans = rules.flatMap((rule) => subscriptionOffers(rule).flatMap(({ interval }) => {
				const target = terms(rule, interval, input.config.currency);
				return target && open(target) && compatible(record, target) && (target.ruleId !== record.ruleId || target.interval !== record.interval)
					? [switchOffer(record, target)] : [];
			}));
			return {
				membershipKey: key, name: rules.find(rule => rule.id === record.ruleId)?.name ?? "Membership", interval: record.interval,
				currentTerms: billingTerms(toMinorUnits(record.priceUsd), record.currency ?? "usd", record.interval, record.team?.seats ?? 1),
				status: record.status, cancelling, stopAt: record.cancelAt ?? (record.cancelAtPeriodEnd ? record.currentPeriodEnd : null),
				...(cancelling || record.status === "paused" ? { resumeQuote: await quoteFor(input, record, policy, directTerms.resume, undefined, actor?.id) } : {}),
				...(actor && { subscriptionId: record.id, staffActions: await Promise.all(availableDirectChanges(record).map(async choice => ({
					choice, label: directTerms[choice].label, quote: await quoteFor(input, record, policy, directTerms[choice], undefined, actor.id),
				}))) }),
				switches: policy.switches, proration: policy.proration,
				choices: await Promise.all(plans.map(async offer => ({ ruleId: offer.target.ruleId, interval: offer.target.interval, label: offer.label, quote: await quoteFor(input, record, policy, offer, undefined, actor?.id) }))),
				reasons: await Promise.all(policy.reasons.map(async reason => {
					const offer = await stayOffer(input, record, reason);
					return { id: reason.id, label: reason.label, ...(offer && (offer.operation !== "switch" || open(offer.target)) && { offer: offer.label, operation: offer.operation, quote: await quoteFor(input, record, policy, offer, reason) }) };
				})),
				changes: (await input.repositories.retentionChanges.query({ where: { membershipKey: key }, orderBy: { updatedAt: "desc" }, limit: 5 })).items.map(({ data }) => viewChange(data)),
			};
		})) };
	}
	const owned = memberships.find(({ key }) => key === interaction.membershipKey);
	if (!owned || !owned.record.stripeCustomerId) throw new PluginRouteError("NOT_FOUND", "This billing membership is unavailable.", 404);
	if (interaction.action === "withdraw") {
		const change = await input.repositories.retentionChanges.getVersioned(interaction.id);
		if (!change || change.value.membershipKey !== owned.key || change.value.state !== "approval") throw new PluginRouteError("CONFLICT", "This request can no longer be withdrawn.", 409);
		const result = await input.repositories.retentionChanges.compareAndSet(change.value.id, change.revision, { ...change.value, state: "declined", message: "Withdrawn by the member.", updatedAt: (input.now ?? new Date()).toISOString() });
		if (!result.applied) throw new PluginRouteError("CONFLICT", "This request changed in another session.", 409);
		return { message: "Request withdrawn." };
	}
	const { repositories, config } = input;
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if (mode !== "test" && mode !== "live") throw new BillingChangeError("Stripe billing is unavailable.");
	const record = owned.record;
	const id = await sha256Hex(JSON.stringify([owned.key, interaction.requestId]));
	const requestHash = await sha256Hex(JSON.stringify([interaction.choice, interaction.ruleId, interaction.interval, interaction.reasonId, interaction.quote, ...(actor ? [actor.id] : [])]));
	const previous = await repositories.retentionChanges.get(id);
	if (previous && previous.requestHash !== requestHash) throw new PluginRouteError("CONFLICT", "This confirmation was already used for a different action.", 409);
	if (!previous) {
		const policy = await retentionPolicy(input.kv);
		const now = (input.now ?? new Date()).toISOString();
		const command = await makeCommand(input, record, policy, interaction, actor?.id);
		const change: BillingChange = {
			...command, id, requestHash, subscriptionId: record.id, customerId: owned.record.stripeCustomerId, membershipKey: owned.key,
			mode, currency: record.currency ?? "usd", startRule: record.ruleId, startInterval: record.interval, startAmount: toMinorUnits(record.priceUsd),
			startQuantity: record.team?.seats ?? 1, originalItem: record.team?.itemId ?? record.managedItemId, originalPrice: record.team?.priceId ?? record.managedPriceId,
			...(actor && { requestedBy: actor.id }),
			state: !actor && command.operation === "switch" && policy.switches === "approval" ? "approval" : "queued", attempts: 0,
			requestedAt: now, updatedAt: now, dueAt: now, proration: policy.proration,
		};
		await repositories.retentionChanges.compareAndSet(id, null, change);
	}
	const saved = await repositories.retentionChanges.get(id);
	if (!saved || saved.requestHash !== requestHash) throw new PluginRouteError("CONFLICT", "This confirmation changed in another session.", 409);
	if (actor) await repositories.memberEvent({ type: "subscription.change_requested", email: actor.email, actor: actor.id, resource: record.id, occurrence: id, at: saved.requestedAt });
	await ensureBillingSchedule(input.cron);
	const result = await processBillingChange(input, id);
	return { change: viewChange(result), message: result.message ?? (result.state === "approval" ? "Your plan change is awaiting approval." : "Your request is being checked with Stripe.") };
}

async function makeCommand(input: RetentionRuntime, record: SubscriptionRecord, policy: RetentionPolicy, interaction: Extract<RetentionInput, { action: "change" }>, actor?: string) {
	if (record.status === "canceled" || record.status === "incomplete_expired") throw new BillingChangeError("This membership has ended.");
	let operation: BillingOperation = interaction.choice === "accept_offer" ? "pause" : interaction.choice;
	let target: ChangePlan | undefined;
	let couponCode: string | undefined;
	let couponQuote: string | undefined;
	let reason: string | undefined;
	let response: BillingChange["response"];
	let title: string;
	if (actor && interaction.choice !== "switch" && interaction.choice !== "accept_offer") {
		if (!availableDirectChanges(record).includes(interaction.choice) || interaction.quote !== await quoteFor(input, record, policy, directTerms[interaction.choice], undefined, actor)) return quoteChanged();
		return { operation, title: directTerms[interaction.choice].label };
	}
	if (interaction.choice === "switch") {
		const rule = interaction.ruleId ? await input.repositories.rules.get(interaction.ruleId) : null;
		target = (rule && interaction.interval && terms(rule, interaction.interval, input.config.currency)) || undefined;
		if (!target || !compatible(record, target) || (record.ruleId === target.ruleId && record.interval === target.interval) ||
			interaction.quote !== await quoteFor(input, record, policy, switchOffer(record, target), undefined, actor)) return quoteChanged();
		title = `Switch to ${target.name} (${target.interval})`;
	} else if (interaction.choice === "accept_offer" || interaction.choice.startsWith("cancel_")) {
		const selected = policy.reasons.find(item => item.id === interaction.reasonId);
		if (interaction.choice !== "accept_offer" && interaction.reasonId && !selected) throw new BillingChangeError("Choose a current cancellation reason.");
		const offer = selected && await stayOffer(input, record, selected);
		reason = selected?.label;
		if (interaction.choice === "accept_offer") {
			if (!offer || interaction.quote !== await quoteFor(input, record, policy, offer, selected)) return quoteChanged();
			operation = offer.operation;
			if (offer.operation === "switch") target = offer.target;
			if (offer.operation === "discount") {
				couponCode = offer.coupon.code;
				couponQuote = await sha256Hex(JSON.stringify(promotionTerms(offer.coupon)));
			}
			response = "accepted";
			title = offer.label;
		} else {
			response = offer ? "declined" : "no offer";
			title = interaction.choice === "cancel_now" ? "Cancel immediately" : "Cancel at the end of the billing period";
		}
	} else {
		if (interaction.choice === "resume" && (!(record.cancelAtPeriodEnd || record.cancelAt || record.status === "paused") ||
			interaction.quote !== await quoteFor(input, record, policy, directTerms.resume))) return quoteChanged();
		title = interaction.choice === "pause" ? "Pause billing and access" : "Resume membership";
	}
	return { operation, title, target, couponCode, couponQuote, reason, response };
}

function confirmed(change: BillingChange, current: ProcessorMembership): boolean {
	if ((current.status === "canceled" || current.status === "incomplete_expired") && change.operation !== "cancel_now" && change.operation !== "cancel_at_end") return false;
	if (change.response === "accepted" && current.cancelling) return false;
	switch (change.operation) {
		case "cancel_now": return current.status === "canceled";
		case "cancel_at_end": return current.cancelAtPeriodEnd || current.cancelAt !== null && current.cancelAt === current.periodEnd || current.status === "canceled";
		case "pause": return current.paused;
		case "resume": return !current.paused && !current.cancelling && ["active", "trialing"].includes(current.status);
		case "switch": return Boolean(change.priceId && current.priceId === change.priceId && current.itemId === change.originalItem &&
			current.unitAmount === change.target?.amount && current.interval === change.target?.interval && current.quantity === change.originalQuantity);
		case "discount": return Boolean(change.promotionId && current.priceId === change.priceId && current.itemId === change.originalItem &&
			current.unitAmount === change.startAmount && current.interval === change.startInterval && current.quantity === change.originalQuantity &&
			current.discounts.some(discount => discount.promotion === change.promotionId));
	}
}

function billingSignature(current: ProcessorMembership): Promise<string> {
	return sha256Hex(JSON.stringify([current.status, current.paused, current.cancelling, current.cancelAtPeriodEnd, current.cancelAt,
		current.pendingUpdate, current.itemDiscounted, current.discounts.map(discount => [discount.id, discount.promotion])]));
}

async function settleChangeStock(input: RetentionRuntime, change: BillingChange, sold: boolean) {
	if (change.target) await input.repositories.offers.settle(change.mode, change.target.ruleId, change.target.interval, billingChangeHold(change.id), sold);
}

function verifyProcessorOwner(change: BillingChange, raw: ProcessorMembership): ProcessorMembership {
	if (raw.id !== change.subscriptionId || raw.customer !== change.customerId || raw.live !== (change.mode === "live") || raw.currency !== change.currency) {
		throw new BillingChangeError("Stripe returned a different membership, currency or billing owner.");
	}
	return raw;
}

/** Re-read an uncertain operation after its automatic retry window, without submitting another Stripe mutation. */
export async function reviewBillingChange(input: RetentionRuntime, id: string, actor: string, closeUnapplied: boolean) {
	const changes = input.repositories.retentionChanges;
	const stored = await changes.getVersioned(id);
	const now = input.now ?? new Date();
	if (!stored || stored.value.state !== "review" || (stored.value.reviewLeaseUntil && Date.parse(stored.value.reviewLeaseUntil) > +now)) {
		throw new BillingChangeError("This request is no longer waiting for this review.");
	}
	const claim = await changes.compareAndSet(id, stored.revision, { ...stored.value, reviewLeaseUntil: new Date(+now + 5 * MINUTE).toISOString() });
	if (!claim.applied) throw new BillingChangeError("Another administrator is reviewing this request.");
	let change = stored.value;
	try {
		const provider = input.provider ?? stripeBillingProvider(input.config);
		const processor = verifyProcessorOwner(change, await provider.read(change.subscriptionId));
		if (confirmed(change, processor)) {
			await applyTerms(input, change, processor);
			await settleChangeStock(input, change, true);
			change = { ...change, state: "applied", message: "Stripe confirmed the membership change." };
		} else if (closeUnapplied) {
			await settleChangeStock(input, change, false);
			change = { ...change, state: "declined", message: "The administrator checked Stripe and closed the unapplied request." };
		} else change = { ...change, message: "The current Stripe subscription does not confirm this change. Check its billing history before closing." };
	} catch (error) {
		change = { ...change, message: error instanceof BillingChangeError ? error.message : "The Stripe result could not be verified. The change remains under review." };
	}
	change = { ...change, reviewedBy: actor, updatedAt: now.toISOString(), reviewLeaseUntil: undefined };
	const saved = await changes.compareAndSet(id, claim.revision, change);
	return saved.applied ? change : (await changes.get(id))!;
}

async function ownsLock(input: RetentionRuntime, change: BillingChange): Promise<boolean> {
	const key = LOCK_PREFIX + change.membershipKey;
	for (let attempt = 0; attempt < 4; attempt++) {
		const lock = await input.kv.getVersioned<string>(key);
		if (lock?.value === change.id) return true;
		if (lock) {
			const holder = await input.repositories.retentionChanges.get(lock.value);
			if (holder && (!finalChangeState(holder.state) || holder.state === "review")) return false;
		}
		if ((await input.kv.compareAndSet(key, lock?.revision ?? null, change.id)).applied) return true;
	}
	return false;
}

async function applyTerms(input: RetentionRuntime, change: BillingChange, current: ProcessorMembership) {
	const subscriptions = input.repositories.subscriptions;
	for (let attempt = 0; attempt < 5; attempt++) {
		const saved = await subscriptions.getVersioned(change.subscriptionId);
		if (!saved || saved.record.stripeCustomerId !== current.customer) throw new BillingChangeError("This membership's Stripe customer changed.");
		const record = saved.record;
		const target = change.target;
		const updated = {
			...record,
			...(change.priceId && { managedPriceId: change.priceId, managedItemId: current.itemId }),
			...(target ? { ruleId: target.ruleId, ruleScopeType: target.scopeType, ruleScopeKey: target.scopeKey, interval: target.interval, priceUsd: target.amount / 100 } : {}),
			...(record.team && change.priceId ? { team: { ...record.team, priceId: change.priceId, ...(target?.teamMax ? { maxSeats: target.teamMax } : {}) } } : {}),
		};
		if (!target && !change.priceId) break;
		if (await subscriptions.saveIfUnchanged(updated, saved.revision)) break;
		if (attempt === 4) throw new Error("Membership update contention.");
	}
	const sync = await syncSubscription({
		repositories: input.repositories, config: input.config, subscriptionId: change.subscriptionId, source: "return", emails: input.emails, now: input.now,
	});
	if (sync.status !== "synced") throw new Error("Awaiting membership synchronization.");
}

export async function processBillingChange(input: RetentionRuntime, id: string): Promise<BillingChange> {
	const changes = input.repositories.retentionChanges;
	const current = await changes.getVersioned(id);
	if (!current) throw new BillingChangeError("Membership change unavailable.");
	const now = input.now ?? new Date();
	const iso = now.toISOString();
	if (!["queued", "working"].includes(current.value.state) || current.value.dueAt > iso) return current.value;
	if (!await ownsLock(input, current.value)) {
		const waiting = { ...current.value, dueAt: new Date(+now + 5 * MINUTE).toISOString(), message: "Another membership change is being checked first." };
		await changes.compareAndSet(id, current.revision, waiting);
		return waiting;
	}
	let change: BillingChange = { ...current.value, state: "working", updatedAt: iso, attempts: current.value.attempts + 1,
		firstAttemptAt: current.value.firstAttemptAt ?? iso, dueAt: new Date(+now + 5 * MINUTE).toISOString() };
	const claim = await changes.compareAndSet(id, current.revision, change);
	if (!claim.applied) return (await changes.get(id))!;
	let revision = claim.revision;
	let providerConfirmed = false;
	try {
		const provider = input.provider ?? stripeBillingProvider(input.config);
		const existing = await input.repositories.subscriptions.get(change.subscriptionId);
		if (!existing || existing.stripeCustomerId !== change.customerId || (existing.team?.pending && change.operation === "switch")) throw new BillingChangeError("The billing owner or seat configuration has changed.");
		let processor = verifyProcessorOwner(change, await provider.read(change.subscriptionId));
		if (!confirmed(change, processor)) {
			if (+now - Date.parse(change.firstAttemptAt!) >= AUTOMATIC_RETRY_WINDOW) {
				change = { ...change, state: "review", message: "The confirmation window expired. An administrator must review Stripe before a new request." };
			} else {
				const signature = await billingSignature(processor);
				if (processor.status === "canceled" || processor.status === "incomplete_expired" || processor.unitAmount !== change.startAmount || (change.originalBilling && change.originalBilling !== signature) ||
					processor.interval !== change.startInterval || processor.quantity !== change.startQuantity || existing.ruleId !== change.startRule || (change.originalPrice && change.originalPrice !== processor.priceId) ||
					(change.originalItem && change.originalItem !== processor.itemId) || (change.originalQuantity && change.originalQuantity !== processor.quantity)) {
					throw new BillingChangeError("The membership changed after this request. Review its current terms.");
				}
				if ((change.operation === "switch" || change.operation === "discount") && (processor.pendingUpdate || processor.paused || (processor.cancelling && change.response !== "accepted") || !["active", "trialing"].includes(processor.status))) {
					throw new BillingChangeError("Resume the membership or resolve its billing status before changing plans or discounts.");
				}
				if (change.operation === "resume" && !["active", "trialing", "paused"].includes(processor.status)) throw new BillingChangeError("Resolve the membership's payment status before resuming.");
				const rule = change.target && await input.repositories.rules.get(change.target.ruleId);
				if (change.target) {
					const currentTerms = rule && terms(rule, change.target.interval, input.config.currency);
					if (!currentTerms || !compatible(existing, currentTerms) || JSON.stringify(planTerms(currentTerms)) !== JSON.stringify(planTerms(change.target))) throw new BillingChangeError("The publisher changed this plan. Select its current terms.");
					const price = await input.repositories.offers.price(change.mode, change.target.ruleId, change.target.interval);
					if (price) await recoverPlaces(input.repositories, input.config, price, now);
					await input.repositories.offers.reserve(change.mode, change.target.ruleId, change.target.interval, billingChangeHold(id), Math.floor((+now + AUTOMATIC_RETRY_WINDOW) / 1000), now);
				}
				const coupon = change.operation === "discount" && change.couponCode ? await couponFor(input, existing, change.couponCode) : null;
				if (change.operation === "discount") {
					if (!coupon || await sha256Hex(JSON.stringify(promotionTerms(coupon))) !== change.couponQuote) throw new BillingChangeError("This retention discount is unavailable.");
					await provider.validatePromotion(coupon, processor, now);
				}
				const priceId = change.priceId ?? (change.target || coupon ? await provider.price(change, processor, coupon?.productId, rule ?? undefined) : undefined);
				change = { ...change, originalItem: processor.itemId, originalPrice: processor.priceId, originalQuantity: processor.quantity,
					originalBilling: signature, providerSubmittedAt: change.providerSubmittedAt ?? iso, priceId, promotionId: coupon?.promotionId };
				const frozen = await changes.compareAndSet(id, revision, change);
				if (!frozen.applied) return (await changes.get(id))!;
				revision = frozen.revision;
				await provider.change(change, processor);
				processor = verifyProcessorOwner(change, await provider.read(change.subscriptionId));
				if (!confirmed(change, processor)) throw new Error("Awaiting Stripe confirmation.");
			}
		}
		if (change.state !== "review") {
			providerConfirmed = true;
			await applyTerms(input, change, processor);
			await settleChangeStock(input, change, true);
			change = { ...change, state: "applied", message: "Stripe confirmed the membership change." };
		}
	} catch (error) {
		const kind = error && typeof error === "object" && "type" in error ? error.type : null;
		if (!providerConfirmed && (error instanceof BillingChangeError || error instanceof OfferError || kind === "StripeCardError" || kind === "StripeInvalidRequestError")) {
			const uncertain = current.value.providerSubmittedAt || change.providerSubmittedAt && error instanceof BillingChangeError;
			change = { ...change, state: uncertain ? "review" : "failed",
				message: error instanceof BillingChangeError || error instanceof OfferError ? error.message : "Stripe declined the change. Check the payment method and membership settings." };
		} else {
			const expired = +now - Date.parse(change.firstAttemptAt!) >= AUTOMATIC_RETRY_WINDOW;
			change = { ...change, state: expired ? "review" : "queued",
				dueAt: new Date(+now + Math.min(60, 2 ** Math.min(6, change.attempts)) * MINUTE).toISOString(),
				message: expired ? "An administrator must check the outcome in Stripe." : "Waiting for Stripe confirmation. The scheduler will check again." };
		}
	}
	const done = await changes.compareAndSet(id, revision, change);
	if (done.applied && change.state === "failed") await settleChangeStock(input, change, false);
	return done.applied ? change : (await changes.get(id))!;
}

export async function recoverBillingChanges(input: Omit<RetentionRuntime, "config"> & {
	config: EmCashConfig | (() => Promise<EmCashConfig>);
}) {
	const page = await input.repositories.retentionChanges.query({
		where: { state: { in: ["queued", "working"] }, dueAt: { lte: (input.now ?? new Date()).toISOString() } }, orderBy: { dueAt: "asc" }, limit: 8,
	});
	if (!page.items.length) return;
	const runtime = { ...input, config: typeof input.config === "function" ? await input.config() : input.config };
	for (const { id } of page.items) {
		try { await processBillingChange(runtime, id); } catch { /* The same recorded command remains available to the next tick. */ }
	}
}

export async function eraseConfirmedBillingChanges(repositories: EmCashRepositories, kv: KVAccess, subscriptionId: string) {
	const membershipKey = await billingMembershipKey(subscriptionId);
	for (;;) {
		const page = await repositories.retentionChanges.query({ where: { membershipKey }, limit: 50 });
		if (!page.items.length) break;
		for (const { id } of page.items) {
			const current = await repositories.retentionChanges.getVersioned(id);
			if (!current) continue;
			const change = current.value;
			if (["working", "queued", "review"].includes(change.state)) throw new PluginRouteError("CONFLICT", "Resolve this member's pending Stripe changes before erasing the account.", 409);
			if (change.target) await repositories.offers.settle(change.mode, change.target.ruleId, change.target.interval, billingChangeHold(id), change.state === "applied");
			if (!(await repositories.retentionChanges.compareAndDelete(id, current.revision)).applied) throw new PluginRouteError("CONFLICT", "Billing changed during erasure. Check it and retry.", 409);
		}
	}
	await kv.delete(LOCK_PREFIX + membershipKey);
}
