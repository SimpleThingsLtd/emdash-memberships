import { de } from "./de.js";
import { en } from "./en.js";
import { es } from "./es.js";
import { fr } from "./fr.js";
import { it } from "./it.js";
import type { ReaderMessages } from "./messages.js";

export type { ReaderMessages } from "./messages.js";

/** The locales shipped with EmDash Memberships. */
export const READER_LOCALES = ["en", "fr", "de", "es", "it"] as const;
export type ReaderLocale = (typeof READER_LOCALES)[number];

/**
 * The shipped message tables, keyed by locale code. A site can override one
 * key, replace a whole locale, or add a locale of its own by assigning into
 * this object from its own code (e.g. `readerLocales.fr.paywall.payByCard =
 * "..."`, or `readerLocales.pt = myPortugueseMessages`) before rendering.
 * English is always the fallback: deleting or breaking another locale here
 * never removes it, because every lookup falls back to `en`.
 */
export const readerLocales: Record<string, ReaderMessages> = { en, fr, de, es, it };

function isKnownLocale(value: string | null | undefined): value is ReaderLocale {
	return typeof value === "string" && Object.prototype.hasOwnProperty.call(readerLocales, value);
}

/** The first two letters, lower-cased: "fr-CA" and "fr_FR" both become "fr". */
function languageOnly(tag: string | null | undefined): string | null {
	if (!tag) return null;
	const match = /^([a-z]{2})/i.exec(tag.trim());
	return match ? match[1]!.toLowerCase() : null;
}

/**
 * Which locale a component renders in.
 *
 * Priority: an explicit component `override` prop first; then the request's
 * own EmDash/Astro i18n locale, when the site has i18n configured
 * (`astroLocale`, Astro's `Astro.currentLocale`, is only ever set when it
 * is); then the site's own default (`siteDefaultLocale`); then English.
 *
 * Each candidate is tried as an exact code and, failing that, by its
 * language alone (`fr-CA` matches a shipped `fr`), so a site need not list
 * every region variant.
 */
export function resolveReaderLocale(input: {
	override?: string | null;
	astroLocale?: string | null;
	siteDefaultLocale?: string | null;
}): ReaderLocale {
	for (const candidate of [input.override, input.astroLocale, input.siteDefaultLocale]) {
		if (isKnownLocale(candidate)) return candidate;
		const language = languageOnly(candidate);
		if (isKnownLocale(language)) return language;
	}
	return "en";
}

/** The message table for a locale, falling back to English for an unknown one. */
export function readerMessages(locale: string | null | undefined): ReaderMessages {
	return (locale && readerLocales[locale]) || readerLocales.en!;
}

export { interpolate, formatReaderDate, formatReaderDateTime, formatReaderMoney } from "./format.js";
