import type Stripe from "stripe";
import { offerProductId } from "../offers/coupons.js";
import type { OfferRepository } from "../offers/repository.js";
import type { RuleRecord } from "../types.js";
import { membershipStripePrice, StripePriceError, type MembershipStripePrice, type StripePriceInterval } from "./stripe-prices.js";

type Owner = Pick<MembershipStripePrice, "accountId" | "mode">;
export interface StripePriceChange extends Owner {
	id: string;
	action: "publish" | "retire";
	interval: StripePriceInterval;
	unitAmount: number;
	currency: string;
	siteId: string;
	productId: string;
	productName: string;
	productKind: "plan" | "offer" | "external";
	lookupKey: string;
	applying?: boolean;
}

const request = { timeout: 5000, maxNetworkRetries: 0 };
const expanded = { expand: ["product", "currency_options"] };
const changed = () => new StripePriceError("The Stripe price or its ownership changed. Check the connected account and the selected Product and Price.");

function verifyProduct(product: Stripe.Product | Stripe.DeletedProduct, ruleId: string, change: StripePriceChange) {
	if (product.deleted || product.id !== change.productId || product.livemode !== (change.mode === "live") || (!product.active && change.action === "publish")) {
		throw new StripePriceError("The selected Stripe Product is unavailable in this account and mode.");
	}
	if (change.productKind !== "external") {
		const scopeMatches = change.productKind === "plan" ? product.metadata?.emCashCatalogue === "plan" : product.metadata?.interval === change.interval;
		if (product.metadata?.emCashSite !== change.siteId || product.metadata?.ruleId !== ruleId || !scopeMatches) throw changed();
	}
	return product;
}

async function findProduct(stripe: Stripe, ruleId: string, change: StripePriceChange) {
	try {
		return verifyProduct(await stripe.products.retrieve(change.productId, {}, request), ruleId, change);
	} catch (error) {
		if (change.productKind !== "external" && (error as { code?: string })?.code === "resource_missing") return null;
		throw error;
	}
}

function checkPriceOwner(price: Stripe.Price, ruleId: string, change: StripePriceChange, operation: string) {
	if (price.metadata?.emCashSite !== change.siteId || price.metadata?.ruleId !== ruleId ||
		price.metadata?.interval !== change.interval || price.metadata?.emCashPriceChange !== operation) throw changed();
}

async function selectedPrice(stripe: Stripe, rule: RuleRecord, change: StripePriceChange) {
	const saved = rule.stripePrices?.[change.interval];
	if (!saved) return;
	if (saved.mode !== change.mode || saved.accountId !== change.accountId) throw changed();
	const raw = await stripe.prices.retrieve(saved.id, expanded, request);
	const price = membershipStripePrice(raw, saved.id, change.accountId, change.mode, change.currency, true);
	if (price.productId !== saved.productId || price.unitAmount !== saved.unitAmount || price.interval !== change.interval) throw changed();
	if (saved.managed) {
		checkPriceOwner(raw, rule.id, change, saved.managed.operation);
		const retiredKey = change.lookupKey + "_retired_" + saved.managed.operation;
		if (saved.managed.lookupKey !== change.lookupKey || (raw.lookup_key && raw.lookup_key !== change.lookupKey && raw.lookup_key !== retiredKey)) throw changed();
	}
	return raw;
}

export async function reviewPriceChange(input: {
	stripe: Stripe; owner: Owner; rule: RuleRecord; offers: OfferRepository; interval: StripePriceInterval;
	action: StripePriceChange["action"]; currency: string; unitAmount: number; useExistingProduct: boolean;
}): Promise<StripePriceChange> {
	const { rule, interval, owner } = input;
	const siteId = await input.offers.siteId();
	const planProduct = await offerProductId(siteId, rule.id);
	const offerProduct = await offerProductId(siteId, rule.id, interval);
	const saved = rule.stripePrices?.[interval];
	let productId = planProduct;
	if (saved && (input.action === "retire" || input.useExistingProduct)) productId = saved.productId;
	else if (input.action === "publish") {
		// Earlier inline offers issued product-scoped coupons for one interval. Keep
		// that Product when promoting the interval to a named catalogue Price.
		const codes = await input.offers.listCoupons(owner.mode);
		if (codes.some(code => code.active && code.ruleId === rule.id && code.interval === interval && code.productId === offerProduct)) productId = offerProduct;
	}
	const change: StripePriceChange = {
		...owner, id: crypto.randomUUID(), action: input.action, interval, currency: input.currency, unitAmount: input.unitAmount,
		siteId, productId, productName: rule.name || (rule.model === "day-pass" ? "24-hour pass" : rule.scopeKey),
		productKind: productId === planProduct ? "plan" : productId === offerProduct ? "offer" : "external",
		lookupKey: "emdash_" + offerProduct.slice("prod_emcash".length),
	};
	if (Object.values(rule.stripePrices ?? {}).some(p => p.accountId !== owner.accountId || p.mode !== owner.mode)) throw changed();
	await selectedPrice(input.stripe, rule, change);
	const product = await findProduct(input.stripe, rule.id, change);
	if (product) change.productName = product.name;
	return change;
}

export async function checkCouponProduct(offers: OfferRepository, ruleId: string, change: Pick<MembershipStripePrice, "mode" | "accountId" | "productId" | "interval">) {
	const codes = await offers.listCoupons(change.mode);
	if (codes.some(code => code.active && code.ruleId === ruleId && code.interval === change.interval &&
		(code.accountId !== change.accountId || code.productId !== change.productId))) {
		throw new StripePriceError("This offer has a promotion code scoped to another Product. Choose its existing Product to keep that code, or retire the code first.");
	}
}

/** Stripe may have committed a write whose response (or local save) was lost. The lookup key
 * and operation metadata survive Stripe's idempotency window and identify that exact Price. */
async function publishPrice(stripe: Stripe, rule: RuleRecord, change: StripePriceChange, begin: () => Promise<void>, selected?: Stripe.Price) {
	const product = await findProduct(stripe, rule.id, change);
	if (product && product.name !== change.productName && !change.applying) {
		throw new StripePriceError("The Product name changed. Cancel this review and review the current Product.");
	}

	const lookup = { lookup_keys: [change.lookupKey], limit: 2 };
	const active = await stripe.prices.list({ ...lookup, active: true }, request);
	const holders = active.data.length ? active : await stripe.prices.list({ ...lookup, active: false }, request);
	if (holders.has_more || holders.data.length > 1) throw changed();
	const holder = holders.data[0];
	const resumed = holder && holder.metadata?.emCashPriceChange === change.id;
	if (resumed) {
		checkPriceOwner(holder, rule.id, change, change.id);
	} else if (holder && (holder.id !== selected?.id || !rule.stripePrices?.[change.interval]?.managed)) {
		// Transfer only from the site-owned Price the owner actually reviewed.
		throw changed();
	}
	await begin();
	if (!product) {
		const created = await stripe.products.create({
			id: change.productId, name: change.productName,
			metadata: { emCashSite: change.siteId, ruleId: rule.id, ...(change.productKind === "plan" ? { emCashCatalogue: "plan" } : { interval: change.interval }) },
		}, { ...request, idempotencyKey: change.productId });
		verifyProduct(created, rule.id, change);
	}
	let id: string;
	if (resumed) {
		id = holder.id;
	} else {
		const price = await stripe.prices.create({
			currency: change.currency, unit_amount: change.unitAmount, product: change.productId,
			lookup_key: change.lookupKey, ...(holder ? { transfer_lookup_key: true } : {}),
			nickname: change.productName.slice(0, 200) + " (" + (change.interval === "one_time" ? "one-time" : change.interval) + ")",
			...(change.interval === "one_time" ? {} : { recurring: { interval: change.interval } }),
			metadata: { emCashSite: change.siteId, ruleId: rule.id, interval: change.interval, emCashPriceChange: change.id },
		}, { ...request, idempotencyKey: "emdash-price-" + change.id });
		id = price.id;
	}
	const raw = await stripe.prices.retrieve(id, expanded, request);
	checkPriceOwner(raw, rule.id, change, change.id);
	const binding = membershipStripePrice(raw, id, change.accountId, change.mode, change.currency);
	if (binding.unitAmount !== change.unitAmount || binding.interval !== change.interval ||
		binding.productId !== change.productId || raw.lookup_key !== change.lookupKey) throw changed();
	return { ...binding, managed: { lookupKey: change.lookupKey, operation: change.id } };
}

export async function applyPriceChange(stripe: Stripe, rule: RuleRecord, change: StripePriceChange, begin: () => Promise<void>) {
	const selected = await selectedPrice(stripe, rule, change);
	const binding = change.action === "publish" ? await publishPrice(stripe, rule, change, begin, selected) : undefined;
	const managed = rule.stripePrices?.[change.interval]?.managed;
	if (selected && managed && (selected.active || (change.action === "retire" && selected.lookup_key === change.lookupKey))) {
		if (change.action === "retire") await begin();
		// Stripe transfers the public key on replacement. On retirement move it to
		// a unique historical key so this interval can later be published again.
		const retiredKey = change.lookupKey + "_retired_" + managed.operation;
		const retired = await stripe.prices.update(selected.id, { active: false, ...(change.action === "retire" ? { lookup_key: retiredKey } : {}) },
			{ ...request, idempotencyKey: "emdash-retire-" + change.id });
		checkPriceOwner(retired, rule.id, change, managed.operation);
		if (retired.id !== selected.id || retired.active || retired.lookup_key === change.lookupKey || retired.livemode !== selected.livemode) throw changed();
	}
	return binding;
}
