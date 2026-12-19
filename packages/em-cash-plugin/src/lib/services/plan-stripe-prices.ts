import { blocks, elements } from "@emdash-cms/blocks";
import { PluginRouteError, type RouteContext } from "emdash";
import { formatMoney, isSupportedCurrency, isWholeMinorUnitPrice, minimumCardCharge, toMinorUnits } from "../money.js";
import type { OfferRepository } from "../offers/repository.js";
import { applyPriceChange, checkCouponProduct, reviewPriceChange } from "../payments/managed-prices.js";
import { classifyStripeSecretKeyMode, getStripeClient } from "../payments/stripe.js";
import { acceptsPrice, readMembershipStripePrice, StripePriceError, type MembershipStripePrice, type StripePriceInterval } from "../payments/stripe-prices.js";
import type { RulesRepository } from "../repositories/rules.js";
import { subscriptionPriceFor } from "../subscription-plans.js";
import type { AdminInteraction, BlockResponse, EmCashConfig, RuleRecord } from "../types.js";
import { verifiedStripeOwner } from "./stripe-connection.js";

const actions = ["import_stripe_price", "inline_stripe_price", "review_stripe_price", "retire_stripe_price", "confirm_stripe_price", "cancel_stripe_price"];
const intervals: StripePriceInterval[] = ["month", "year", "one_time"];
const labels = { month: "Monthly", year: "Yearly", one_time: "One-time" };
const stale = () => new StripePriceError("This price changed. Refresh the plan and try again.");

export function isStripePriceAction(action?: string) {
	return !!action && actions.includes(action.split(":")[0]);
}

function amountFor(rule: RuleRecord, interval: StripePriceInterval) {
	return interval === "one_time" ? rule.priceUsd : subscriptionPriceFor(rule, interval);
}

function reviewBlocks(rule: RuleRecord): BlockResponse["blocks"] {
	const change = rule.stripePriceChange!;
	const { interval, currency } = change;
	const old = rule.stripePrices?.[interval];
	const oldAmount = amountFor(rule, interval);
	const publishing = change.action === "publish";
	const label = publishing ? "Publish price" : "Retire price";
	const original = old ? old.id : "inline pricing";
	const ownership = change.productKind === "external" ? "Externally managed Product" : "Site-owned Product";
	const detail = publishing
		? ownership + " · " + change.productName + " · " + change.productId + ". New purchases will use lookup key " + change.lookupKey + "."
		: old ? ownership + " · " + change.productName + " · " + old.productId + ". This interval will close to new card purchases." : "This inline offer will close to new card purchases.";
	const result: BlockResponse["blocks"] = [
		blocks.section(label + " · " + labels[interval] + " · " + formatMoney(change.unitAmount / 100, currency) + " " + currency.toUpperCase()),
		blocks.context("Stripe " + change.mode + " mode · " + change.accountId + ". " + detail),
	];
	if (publishing && change.productKind === "external") result.push(blocks.context("Confirm only with the Product owner's permission to add a site-managed Price to this Product."));
	if (old) result.push(blocks.context(old.managed ? "Stripe will archive this site's previous Price " + old.id + ". Payment Links using it can stop accepting new payments." : "The imported Price " + old.id + " stays under its provider owner's control. It stays available in Stripe."));
	if (interval !== "one_time" && oldAmount != null) {
		result.push(blocks.context("Existing subscribers keep their agreed Stripe Price. The current offer is " + formatMoney(oldAmount, currency) + " per " + interval + " (" + original + ")."));
	}
	result.push(blocks.context("Open Checkout sessions retain their sale terms. Previous payments can still be refunded and their history stays available."));
	result.push(blocks.actions([
		elements.button("confirm_stripe_price:" + rule.id, change.applying ? "Retry confirmed change" : label,
			{ value: change.id, style: "primary" }),
		...(change.applying ? [] : [elements.button("cancel_stripe_price:" + rule.id, "Cancel review", { value: change.id })]),
	]));
	return result;
}

export function stripePriceBlocks(rule: RuleRecord, currency: string, canManage: boolean): BlockResponse["blocks"] {
	const available = intervals.filter(interval => acceptsPrice(rule, interval));
	if (!available.length) return [];
	const result: BlockResponse["blocks"] = [blocks.section("Stripe prices")];
	if (!canManage) return [...result, blocks.context("An administrator can import, publish and retire this plan's Stripe prices.")];
	if (rule.stripePriceChange) return [...result, ...reviewBlocks(rule)];
	for (const interval of available) {
		const price = rule.stripePrices?.[interval];
		const retired = rule.retiredStripeIntervals?.includes(interval);
		const amount = amountFor(rule, interval);
		const source = price ? (price.managed ? "Site-managed" : "Imported") : "Inline";
		result.push(blocks.section([labels[interval], retired ? "Retired" : source, amount != null ? formatMoney(amount, currency) : "No price"].join(" · ")));
		if (price) result.push(blocks.context([price.id, price.productId, price.accountId, price.mode, price.managed?.lookupKey].filter(Boolean).join(" · ")));
		result.push(blocks.form({
			blockId: "publish_stripe_" + interval,
			fields: [
				elements.textInput("amount", "New price (" + currency.toUpperCase() + ")", { initialValue: amount?.toString() ?? "" }),
				...(price && !price.managed ? [elements.select("product", "Product for the new Price", [
					{ value: "site", label: "Site-owned Product" }, { value: "existing", label: "Add to imported Product with its owner's permission" },
				], { initialValue: "site" })] : []),
			], submit: { actionId: "review_stripe_price:" + interval + ":" + rule.id, label: "Review " + labels[interval].toLowerCase() + " price" },
		}));
		const value = interval + "/" + (price?.id ?? "inline");
		const buttons = [];
		if ((price || retired) && (!price?.managed || retired)) buttons.push(elements.button("inline_stripe_price:" + rule.id, "Use inline pricing", {
			value, confirm: { title: "Use inline pricing?", text: "Open this interval to new purchases at its saved amount. Existing subscriptions keep their Stripe Price.", confirm: "Use inline pricing", deny: "Cancel" },
		}));
		if (!retired && amount != null) buttons.push(elements.button("retire_stripe_price:" + rule.id, "Review retirement", { value }));
		if (buttons.length) result.push(blocks.actions(buttons));
	}
	result.push(blocks.context("Import an active fixed " + currency.toUpperCase() + " price from the connected Stripe account. The Stripe amount becomes the displayed price for its billing interval."),
		blocks.form({
			blockId: "existing_stripe_price",
			fields: [elements.textInput("priceId", "Existing Stripe price ID", { placeholder: "price_…" })],
			submit: { actionId: "import_stripe_price:" + rule.id, label: "Import Stripe price" },
		}));
	return result;
}

function bindPrice(rule: RuleRecord, price: MembershipStripePrice) {
	const field = price.interval === "year" && (rule.interval ?? "month") === "month" ? "yearlyPriceUsd" : "priceUsd";
	return { [field]: price.unitAmount / 100, stripePrices: { ...rule.stripePrices, [price.interval]: price },
		retiredStripeIntervals: rule.retiredStripeIntervals?.filter(slot => slot !== price.interval) };
}

function selectedInterval(rule: RuleRecord, value: unknown) {
	const [slot, id] = String(value).split("/");
	const interval = intervals.find(item => item === slot);
	if (!interval || !acceptsPrice(rule, interval) || (rule.stripePrices?.[interval]?.id ?? "inline") !== id) throw stale();
	return interval;
}

async function changePrice(
	action: string, input: AdminInteraction, reviewInterval: string, rule: RuleRecord, rules: RulesRepository, offers: OfferRepository, config: EmCashConfig,
): Promise<string> {
	const save = (fields: Partial<RuleRecord>) => rules.update(rule.id, { ...fields, updatedAt: new Date().toISOString() });
	const pending = rule.stripePriceChange;
	if (action === "confirm_stripe_price" && input.value === rule.lastStripePriceChange && typeof input.value === "string") return "This price change was already applied.";
	if (action === "cancel_stripe_price") {
		if (!pending || pending.applying || pending.id !== input.value) throw stale();
		await save({ stripePriceChange: undefined });
		return "Price review cancelled.";
	}
	if (pending && action !== "confirm_stripe_price") throw new StripePriceError("Finish the price review in this plan before changing another price.");
	if (action === "inline_stripe_price") {
		const interval = selectedInterval(rule, input.value);
		const saved = { ...rule.stripePrices };
		const retired = rule.retiredStripeIntervals?.includes(interval);
		if (!saved[interval] && !retired) throw stale();
		if (saved[interval]?.managed && !retired) throw new StripePriceError("Retire the site-managed Price before switching to inline pricing.");
		delete saved[interval];
		await save({ stripePrices: Object.keys(saved).length ? saved : undefined, retiredStripeIntervals: rule.retiredStripeIntervals?.filter(slot => slot !== interval) });
		return "This offer uses inline pricing.";
	}

	const stripe = getStripeClient(config);
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if (!stripe || (mode !== "test" && mode !== "live")) throw new StripePriceError("Set up Stripe in Connections before managing a price.");
	if (action === "import_stripe_price") {
		const price = await readMembershipStripePrice(stripe, String(input.values?.priceId ?? "").trim(), mode, config.currency, config.stripeAccountId, await offers.siteId());
		if (Object.values(rule.stripePrices ?? {}).some(p => p.accountId !== price.accountId || p.mode !== price.mode)) {
			throw new StripePriceError("This plan has prices from a different Stripe account or mode. Restore its original connection, or explicitly return those offers to inline pricing first.");
		}
		if (!acceptsPrice(rule, price.interval)) throw new StripePriceError("The Stripe price interval does not match this rule. Use a subscription rule for recurring prices and an article or day-pass rule for a one-time price.");
		if (rule.stripePrices?.[price.interval]?.managed && !rule.retiredStripeIntervals?.includes(price.interval)) throw new StripePriceError("Retire the site-managed Price before importing another price.");
		await checkCouponProduct(offers, rule.id, price);
		await save(bindPrice(rule, price));
		return "Stripe price imported.";
	}

	const owner = await verifiedStripeOwner(stripe, mode);
	if (config.stripeAccountId && config.stripeAccountId !== owner.accountId) throw new StripePriceError("Reconnect the reviewed Stripe account and mode.");
	if (action === "confirm_stripe_price") {
		if (!pending || input.value !== pending.id) throw stale();
		if (owner.accountId !== pending.accountId || mode !== pending.mode || config.currency !== pending.currency) {
			throw new StripePriceError("Reconnect the reviewed Stripe account, mode and currency before confirming.");
		}
		if (pending.action === "publish") await checkCouponProduct(offers, rule.id, pending);
		const price = await applyPriceChange(stripe, rule, pending, async () => {
			if (!pending.applying) await save({ stripePriceChange: { ...pending, applying: true } });
		});
		const retired = [...new Set([...(rule.retiredStripeIntervals ?? []), pending.interval])];
		await save({ ...(price ? bindPrice(rule, price) : { retiredStripeIntervals: retired }), stripePriceChange: undefined, lastStripePriceChange: pending.id });
		return price ? "Stripe price published." : "Price retired for new card purchases.";
	}

	const retire = action === "retire_stripe_price";
	const interval = retire ? selectedInterval(rule, input.value) : intervals.find(item => reviewInterval === item);
	if (!interval || !acceptsPrice(rule, interval)) throw new StripePriceError("Choose a billing interval supported by this plan.");
	if (retire && rule.retiredStripeIntervals?.includes(interval)) throw stale();
	const entered = input.values?.amount;
	const amount = retire ? amountFor(rule, interval) : (typeof entered === "string" || typeof entered === "number") ? Number(entered) : null;
	if (amount == null || !isSupportedCurrency(config.currency) || !isWholeMinorUnitPrice(amount) || amount < minimumCardCharge(config.currency) || toMinorUnits(amount) > 99999999) {
		throw new StripePriceError("Enter a supported card amount in whole minor units, between the currency minimum and 999999.99.");
	}
	const change = await reviewPriceChange({ stripe, owner, rule, offers, interval, currency: config.currency, unitAmount: toMinorUnits(amount),
		action: retire ? "retire" : "publish", useExistingProduct: !!rule.stripePrices?.[interval]?.managed || input.values?.product === "existing" });
	if (change.action === "publish") await checkCouponProduct(offers, rule.id, change);
	await save({ stripePriceChange: change });
	return "Review the proposed price change.";
}

export async function changePlanStripePrice(
	ctx: Pick<RouteContext, "user" | "request">, input: AdminInteraction, rules: RulesRepository, offers: OfferRepository, config: EmCashConfig,
): Promise<{ ruleId: string; toast: NonNullable<BlockResponse["toast"]> }> {
	if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can change Stripe prices.", 403);
	if (ctx.request.method !== "POST") throw new PluginRouteError("METHOD_NOT_ALLOWED", "Use POST to change prices.", 405);
	const action = input.action_id!.split(":")[0];
	const fields = input.action_id!.split(":").slice(1);
	const interval = action === "review_stripe_price" ? fields.shift() ?? "" : "";
	const ruleId = fields.join(":");
	try {
		const form = action === "import_stripe_price" || action === "review_stripe_price";
		if (input.type !== (form ? "form_submit" : "block_action")) throw new StripePriceError("Use the saved plan's Stripe price controls.");
		const message = await rules.withMutation(async () => {
			const rule = await rules.get(ruleId);
			if (!rule) throw new StripePriceError("The saved plan could not be found. Refresh the catalogue.");
			return changePrice(action, input, interval, rule, rules, offers, config);
		});
		return { ruleId, toast: { type: action === "review_stripe_price" || action === "retire_stripe_price" ? "info" : "success", message } };
	} catch (error) {
		if (error instanceof PluginRouteError) throw error;
		return { ruleId, toast: { type: "error", message: error instanceof StripePriceError ? error.message :
			"Could not confirm the change. Check the Stripe connection and Product and Price permissions, then reopen the plan and retry." } };
	}
}
