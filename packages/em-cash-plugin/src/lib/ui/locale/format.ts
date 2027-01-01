/** Replaces `{name}` tokens in a message with `vars.name`. Unknown tokens are left as-is. */
export function interpolate(template: string, vars: Record<string, string | number>): string {
	return template.replace(/\{([a-zA-Z0-9_]+)\}/g, (match, key: string) =>
		Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : match,
	);
}

/**
 * The BCP 47 tag `Intl` formats a date in, for each shipped reader locale.
 * `"en"` is `en-GB`, matching the date style already used elsewhere in
 * EmDash Memberships (`formatEmailDate`, "10 December 2026").
 */
const DATE_TAGS: Record<string, string> = {
	en: "en-GB",
	fr: "fr-FR",
	de: "de-DE",
	es: "es-ES",
	it: "it-IT",
};

/**
 * The BCP 47 tag `Intl` formats money in. `"en"` is `en-US`: components
 * showed `$0.50`, not `en-GB`'s `US$0.50`, before locale support existed,
 * and that is the byte-identical fallback the task asks for.
 */
const MONEY_TAGS: Record<string, string> = {
	...DATE_TAGS,
	en: "en-US",
};

/**
 * A price for a reader, in their locale: "$0.50", "2,00 €", "2,00 $US"...
 * Unlike `formatMoney` (always `en-US`, for the owner's admin pages and
 * emails), this is what a paywall or a subscribe button shows a reader.
 */
export function formatReaderMoney(amount: number, currency: string, locale: string): string {
	try {
		return new Intl.NumberFormat(MONEY_TAGS[locale] ?? locale, {
			style: "currency",
			currency: currency.toUpperCase(),
			minimumFractionDigits: 2,
			maximumFractionDigits: 2,
		}).format(amount);
	} catch {
		return `${amount.toFixed(2)} ${currency.toUpperCase()}`;
	}
}

/** A date for a reader, in their locale: "10 December 2026", "10 décembre 2026"... Always UTC, as dates elsewhere in EmDash Memberships are. */
export function formatReaderDate(value: string | Date, locale: string): string {
	const date = typeof value === "string" ? new Date(value) : value;
	if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
	try {
		return new Intl.DateTimeFormat(DATE_TAGS[locale] ?? locale, { dateStyle: "long", timeZone: "UTC" }).format(date);
	} catch {
		return date.toISOString().slice(0, 10);
	}
}

/** A date and time for a reader, in their locale. Used for "checkout closes" and gift availability times. */
export function formatReaderDateTime(value: string | Date, locale: string): string {
	const date = typeof value === "string" ? new Date(value) : value;
	if (Number.isNaN(date.getTime())) return typeof value === "string" ? value : "";
	try {
		return new Intl.DateTimeFormat(DATE_TAGS[locale] ?? locale, { dateStyle: "long", timeStyle: "short", timeZone: "UTC" }).format(date);
	} catch {
		return date.toISOString();
	}
}
