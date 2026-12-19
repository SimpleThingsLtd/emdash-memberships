import { blocks, elements } from "@emdash-cms/blocks";
import { z } from "zod";
import { acceptsPrice } from "../payments/stripe-prices.js";
import type { OfferInterval } from "./repository.js";
import { classifyStripeSecretKeyMode } from "../payments/stripe.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { ensureConfiguredRules } from "../services/plan-seeding.js";
import { isPlanRule } from "../services/membership-status.js";
import { subscriptionOffers } from "../subscription-plans.js";
import type { AdminInteraction, BlockResponse, EmCashConfig, RuleRecord } from "../types.js";
import { editCoupon, publishCoupon } from "./coupons.js";
import { recoverPlaces } from "./inventory.js";
import { OfferError, availability } from "./repository.js";

function optionalNumber(value: unknown): number | undefined {
	return value == null || value === "" ? undefined : Number(value);
}

export async function offersPage(repositories: EmCashRepositories, config: EmCashConfig, interaction: AdminInteraction): Promise<BlockResponse> {
	const result: BlockResponse = { blocks: [blocks.header("Coupons and limited offers")] };
	const mode = classifyStripeSecretKeyMode(config.stripeSecretKey);
	if (mode !== "test" && mode !== "live") {
		result.blocks.push(blocks.context("Configure Stripe in Connections to manage membership offers."));
		return result;
	}
	await ensureConfiguredRules({ repositories, config, nowIso: new Date().toISOString() });
	const [plans, articles, passes, gifts] = await Promise.all([
		repositories.rules.listByModel("subscription"), repositories.rules.listByModel("per-article"),
		repositories.rules.listByModel("day-pass"), repositories.giftOffers.list(),
	]);
	type Choice = { id: string; name: string; interval: OfferInterval; amount: number; rule?: RuleRecord; importedId?: string; product?: string };
	const prices: Choice[] = plans.filter(isPlanRule).flatMap(rule => subscriptionOffers(rule).map(({ interval, priceUsd }) => ({
		id: rule.id, name: rule.name || rule.scopeKey, interval, amount: priceUsd, rule, importedId: rule.stripePrices?.[interval]?.id, product: rule.stripePrices?.[interval]?.productId,
	})));
	for (const rule of [...articles, ...passes].filter(rule => acceptsPrice(rule, "one_time") && !rule.retiredStripeIntervals?.includes("one_time") && !rule.free && !rule.dripDays)) {
		prices.push({ id: rule.id, name: `${rule.name || rule.scopeKey} · ${rule.model === "day-pass" ? "24-hour pass" : "Article"} (${rule.scopeType})`,
			interval: "one_time", amount: rule.priceUsd, rule, importedId: rule.stripePrices?.one_time?.id, product: rule.stripePrices?.one_time?.productId });
	}
	for (const gift of gifts) prices.push({ id: gift.id, name: gift.name, interval: gift.kind, amount: gift.price });
	const choices = prices.map(price => ({ ...price, value: `${price.id}:${price.interval}`,
		label: `${price.name} · ${price.amount} ${config.currency.toUpperCase()} / ${price.interval === "one_time" ? "one-time" : price.interval}${price.importedId ? " · " + price.importedId : ""}` }));
	const values = interaction.values ?? {};
	const selected = choices.find(choice => choice.value === values.price) ?? choices[0];
	if (!selected) {
		result.blocks.push(blocks.context("Create an article price, pass, subscription, gift or founding offer first."));
		return result;
	}
	const priceField = () => elements.select("price", "Membership price", choices.map(({ value, label }) => ({ value, label })), { initialValue: selected.value });
	const mutating = interaction.type === "form_submit";
	try {
		if (mutating && (interaction.action_id === "offer_limits" || interaction.action_id === "offer_coupon") && selected.value !== values.price) {
			throw new OfferError("Choose an available membership price.");
		}
		if (mutating && interaction.action_id === "offer_limits") {
			const deadline = values.endsAt ? z.string().datetime({ offset: true }).parse(values.endsAt) : null;
			const current = await repositories.offers.price(mode, selected.id, selected.interval);
			if (current) await recoverPlaces(repositories, config, current, new Date());
			await repositories.offers.configure(mode, selected.id, selected.interval, optionalNumber(values.limit) ?? null, deadline ? new Date(deadline).toISOString() : null);
			result.toast = { type: "success", message: "Offer limits saved." };
		}
		if (mutating && interaction.action_id === "offer_coupon") {
			const publish = () => publishCoupon({
				repository: repositories.offers, config, rule: selected.rule ?? { id: selected.id, name: selected.name }, interval: selected.interval, importedProduct: selected.product,
				definition: {
					code: String(values.code ?? ""), name: String(values.name ?? ""), amount: Number(values.amount),
					kind: z.enum(["percent", "amount"]).parse(values.kind), duration: z.enum(["once", "repeating", "forever"]).parse(values.duration),
					months: optionalNumber(values.months), expiresAt: values.expiresAt ? String(values.expiresAt) : undefined,
					maxRedemptions: optionalNumber(values.maximum), firstPurchase: values.first === "yes",
				},
			});
			const interval = selected.interval;
			if (interval === "gift" || interval === "founding") await publish();
			else await repositories.rules.withMutation(async () => {
				const current = await repositories.rules.get(selected.id);
				if (!current || current.stripePriceChange?.applying || !acceptsPrice(current, interval) ||
					current.retiredStripeIntervals?.includes(interval) || current.stripePrices?.[interval]?.id !== selected.importedId) {
					throw new OfferError("This price changed. Review the current offer before publishing its promotion code.");
				}
				await publish();
			});
			result.toast = { type: "success", message: "Promotion code created in Stripe." };
		}
		if (mutating && interaction.action_id === "offer_rename") {
			await editCoupon(repositories.offers, config, String(values.code), { name: String(values.name ?? "") });
			result.toast = { type: "success", message: "Coupon name updated." };
		}
		if (interaction.type === "block_action" && interaction.action_id === "offer_retire") {
			await editCoupon(repositories.offers, config, String(interaction.value), { archive: true });
			result.toast = { type: "success", message: "Code retired for future purchases." };
		}
	} catch (error) {
		result.toast = { type: "error", message: error instanceof OfferError ? error.message :
			error instanceof z.ZodError ? error.issues[0]?.message || "Check the offer fields." :
			"Stripe could not confirm the change. Check the connection and coupon, product and promotion-code permissions, then retry." };
	}
	const offer = await repositories.offers.price(mode, selected.id, selected.interval);
	const codes = await repositories.offers.listCoupons(mode);
	result.blocks.push(
		blocks.form({ blockId: "offer-select", fields: [priceField()], submit: { actionId: "offer_select", label: "Review price" } }),
		blocks.section("Limited availability"),
		blocks.context(`Limits apply to new checkouts in Stripe ${mode} mode. A completed purchase uses one place. An abandoned checkout releases its place after Stripe confirms expiry.`),
		blocks.form({ blockId: "offer-limit", fields: [priceField(),
			elements.numberInput("limit", "Total places (optional)", { min: 1, initialValue: offer?.limit ?? undefined }),
			elements.textInput("endsAt", "Last time to open Checkout (optional, ISO date and time with zone)", { initialValue: offer?.endsAt ?? "" }),
		], submit: { actionId: "offer_limits", label: "Save limits" } }),
	);
	if (offer) {
		const state = availability(offer);
		result.blocks.push(blocks.context(`${offer.sold} purchased · ${Object.keys(offer.held).length} reserved · ${state.ended ? "ended" : state.remaining === null ? "no place limit" : state.remaining + " available"}`));
	}
	result.blocks.push(blocks.section("Create a promotion code"), blocks.form({ blockId: "offer-coupon", fields: [
		priceField(), elements.textInput("name", "Coupon name on receipts"), elements.textInput("code", "Reader code (letters and numbers)"),
		elements.select("kind", "Discount", [{ value: "percent", label: "Percentage" }, { value: "amount", label: config.currency.toUpperCase() }], { initialValue: "percent" }),
		elements.numberInput("amount", "Amount off"), elements.select("duration", "Applies", [
			{ value: "once", label: "One payment" }, ...(selected.interval === "month" || selected.interval === "year" ? [{ value: "repeating", label: "For a number of months" }, { value: "forever", label: "Every invoice" }] : []),
		], { initialValue: "once" }),
		{ ...elements.numberInput("months", "Number of months", { min: 1 }), condition: { field: "duration", eq: "repeating" } },
		elements.numberInput("maximum", "Maximum redemptions (optional)", { min: 1 }),
		elements.textInput("expiresAt", "Code expiry (optional, ISO date and time with zone)"),
		elements.select("first", "Who can redeem", [{ value: "any", label: "Any eligible reader" }, { value: "yes", label: "First-time buyers" }], { initialValue: "any" }),
	], submit: { actionId: "offer_coupon", label: "Create code" } }));
	for (const coupon of codes.filter(item => item.ruleId === selected.id && item.interval === selected.interval)) {
		result.blocks.push(blocks.section(`${coupon.code} · ${coupon.name} · ${coupon.terms}${coupon.active ? "" : " · retired"}`));
		if (coupon.active) result.blocks.push(blocks.actions([elements.button("offer_retire", "Retire code", { value: coupon.code, style: "danger",
			confirm: { title: "Retire this code?", text: "Existing subscriptions keep their agreed discount.", confirm: "Retire", deny: "Keep code" } })]));
	}
	if (codes.some(code => code.active)) result.blocks.push(blocks.form({ blockId: "offer-rename", fields: [
		elements.select("code", "Code", codes.filter(code => code.active).map(item => ({ value: item.code, label: item.code }))),
		elements.textInput("name", "New receipt name"),
	], submit: { actionId: "offer_rename", label: "Rename coupon" } }));
	return result;
}
