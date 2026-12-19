function object(value: unknown): Record<string, unknown> | null {
	return value && typeof value === "object" ? value as Record<string, unknown> : null;
}

/** Amount per service period before tax, excluding once-only coupons and proration. */
export function stripeRecurringAmount(value: unknown): number | null {
	const sub = object(value);
	if (!sub) return null;
	if (sub.pause_collection != null) return 0;
	const items = object(sub.items);
	if (!Array.isArray(items?.data) || items.data.length !== 1 || items.has_more === true) return null;
	const item = object(items.data[0]);
	const price = object(item?.price);
	const recurring = object(price?.recurring);
	const unitAmount = price?.unit_amount;
	const quantity = item?.quantity ?? 1;
	if (typeof unitAmount !== "number" || !Number.isSafeInteger(unitAmount) || unitAmount < 0 ||
		typeof quantity !== "number" || !Number.isSafeInteger(quantity) || quantity <= 0 ||
		price?.billing_scheme === "tiered" || price?.transform_quantity != null || recurring?.usage_type === "metered" ||
		(recurring?.interval !== "month" && recurring?.interval !== "year") || (recurring.interval_count ?? 1) !== 1) return null;
	let amount = unitAmount * quantity;
	if (!Number.isSafeInteger(amount)) return null;
	const itemDiscounts = item?.discounts ?? [];
	const discounts = sub.discounts ?? (sub.discount ? [sub.discount] : []);
	if (!Array.isArray(itemDiscounts) || !Array.isArray(discounts)) return null;
	const product = typeof price?.product === "string" ? price.product : object(price?.product)?.id;
	for (const entry of [...itemDiscounts, ...discounts]) {
		const discount = object(entry);
		const coupon = object(object(discount?.source)?.coupon ?? discount?.coupon);
		if (!coupon) return null;
		if (coupon.duration === "once") continue;
		if (coupon.duration !== "forever" && coupon.duration !== "repeating") return null;
		const eligibleProducts = object(coupon.applies_to)?.products;
		if (Array.isArray(eligibleProducts) && eligibleProducts.length) {
			if (!product) return null;
			if (!eligibleProducts.includes(product)) continue;
		}
		if (typeof coupon.percent_off === "number" && coupon.percent_off > 0 && coupon.percent_off <= 100) {
			amount -= Math.round(amount * coupon.percent_off / 100);
			continue;
		}
		const currencyOption = typeof price?.currency === "string" ? object(object(coupon.currency_options)?.[price.currency]) : null;
		const fixed = currencyOption?.amount_off ?? (coupon.currency === price?.currency ? coupon.amount_off : null);
		if (typeof fixed !== "number" || !Number.isSafeInteger(fixed) || fixed < 0) return null;
		amount = Math.max(0, amount - fixed);
	}
	return amount;
}
