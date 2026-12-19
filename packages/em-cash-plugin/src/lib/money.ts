import type { EmCashConfig } from "./types.js";

/**
 * Currencies a site may charge in. Every one has two decimal places, so
 * "amount × 100" is always the Stripe minor unit and the existing
 * whole-cents validation holds. Zero-decimal (JPY) and three-decimal (KWD)
 * currencies would need different arithmetic and are left out on purpose.
 */
export const supportedCurrencies = [
	"usd",
	"gbp",
	"eur",
	"aud",
	"cad",
	"nzd",
	"chf",
	"sek",
	"nok",
	"dkk",
	"sgd",
] as const;

export type SupportedCurrency = (typeof supportedCurrencies)[number];

/**
 * The smallest amount Stripe will charge a card, in each supported currency
 * (https://docs.stripe.com/currencies#minimum-and-maximum-charge-amounts,
 * read on 10 November 2026). A membership priced below it could never be
 * paid for: Stripe refuses the checkout.
 */
const minimumCardCharges: Record<SupportedCurrency, number> = {
	usd: 0.5,
	gbp: 0.3,
	eur: 0.5,
	aud: 0.5,
	cad: 0.5,
	nzd: 0.5,
	chf: 0.5,
	sek: 3,
	nok: 3,
	dkk: 2.5,
	sgd: 0.5,
};

/**
 * The smallest price a card can be charged in `currency`. An unsupported
 * currency gets the dollar figure: card checkout is off for it anyway.
 */
export function minimumCardCharge(currency: string): number {
	return isSupportedCurrency(currency) ? minimumCardCharges[currency] : minimumCardCharges.usd;
}

export const DEFAULT_CURRENCY: SupportedCurrency = "usd";

export function isSupportedCurrency(value: string): value is SupportedCurrency {
	return (supportedCurrencies as readonly string[]).includes(value);
}

/**
 * Explains why card checkout is off when EM_CASH_CURRENCY is not supported.
 * Callers refuse to charge rather than fall back to dollars, because a
 * silent fallback would bill readers in a currency the owner never chose.
 */
export function getCurrencyConfigurationError(
	config: Pick<EmCashConfig, "currency">,
): string | null {
	if (isSupportedCurrency(config.currency)) return null;
	return `EM_CASH_CURRENCY "${config.currency}" is not supported. Use one of ${supportedCurrencies.join(", ")}. Card checkout stays off until it is fixed.`;
}

/** Converts a two-decimal amount to the integer Stripe charges in. */
export function toMinorUnits(amount: number): number {
	return Math.round(amount * 100);
}

/** True when a positive price can be charged in whole minor units. */
export function isWholeMinorUnitPrice(amount: number): boolean {
	const units = toMinorUnits(amount);
	return units > 0 && Number.isSafeInteger(units) &&
		(amount === units / 100 || Math.abs(amount * 100 - units) < 1e-9);
}

/**
 * Formats an amount for display, for example "$9.00" or "£25.00".
 * The en-US locale keeps the symbol placement and separators stable across
 * runtimes. An unsupported code (which Intl may reject) falls back to the
 * code itself, so an admin page can still render the configuration error.
 */
export function formatMoney(amount: number, currency: string): string {
	try {
		return new Intl.NumberFormat("en-US", {
			style: "currency",
			currency: currency.toUpperCase(),
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
		}).format(amount);
	} catch {
		return `${amount.toFixed(2)} ${currency.toUpperCase()}`;
	}
}

/** The smallest unit's name for validation messages: "whole USD cents", "whole GBP pence". */
export function describeWholeMinorUnits(currency: string): string {
	const unit = currency === "gbp" ? "pence" : "cents";
	return `whole ${currency.toUpperCase()} ${unit}`;
}
