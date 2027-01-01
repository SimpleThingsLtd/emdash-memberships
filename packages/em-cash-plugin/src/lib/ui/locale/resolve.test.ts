import { describe, expect, it } from "vitest";

import { de } from "./de.js";
import { en } from "./en.js";
import { es } from "./es.js";
import { formatReaderDate, formatReaderMoney, interpolate } from "./format.js";
import { it as itLocale } from "./it.js";
import { fr } from "./fr.js";
import { READER_LOCALES, readerLocales, readerMessages, resolveReaderLocale } from "./resolve.js";

const ALL = { en, fr, de, es, it: itLocale };

describe("reader locale resolution", () => {
	it("defaults to English with nothing supplied", () => {
		expect(resolveReaderLocale({})).toBe("en");
	});

	it("prefers an explicit override over everything else", () => {
		expect(resolveReaderLocale({ override: "de", astroLocale: "fr", siteDefaultLocale: "es" })).toBe("de");
	});

	it("uses the request's i18n locale when the site has i18n configured", () => {
		expect(resolveReaderLocale({ astroLocale: "fr", siteDefaultLocale: "es" })).toBe("fr");
	});

	it("falls back to the site default when there is no i18n locale", () => {
		expect(resolveReaderLocale({ siteDefaultLocale: "it" })).toBe("it");
	});

	it("falls back to English when nothing matches a shipped locale", () => {
		expect(resolveReaderLocale({ override: "xx", astroLocale: "zz", siteDefaultLocale: "yy" })).toBe("en");
	});

	it("matches a region variant by its language alone", () => {
		expect(resolveReaderLocale({ astroLocale: "fr-CA" })).toBe("fr");
		expect(resolveReaderLocale({ override: "de_AT" })).toBe("de");
	});

	it("ignores an unknown override and falls through to the next source", () => {
		expect(resolveReaderLocale({ override: "xx", astroLocale: "es" })).toBe("es");
	});
});

describe("readerMessages", () => {
	it("returns the English table for an unknown or missing locale", () => {
		expect(readerMessages(undefined)).toBe(en);
		expect(readerMessages(null)).toBe(en);
		expect(readerMessages("xx")).toBe(en);
	});

	it("returns the matching shipped table", () => {
		expect(readerMessages("fr")).toBe(fr);
		expect(readerMessages("de")).toBe(de);
	});

	it("reflects an override a site makes on the shared registry", () => {
		const original = readerLocales.fr!.shared.signIn;
		readerLocales.fr!.shared.signIn = "Connexion (site)";
		try {
			expect(readerMessages("fr").shared.signIn).toBe("Connexion (site)");
		} finally {
			readerLocales.fr!.shared.signIn = original;
		}
	});
});

describe("shipped locale tables", () => {
	it("ship exactly the five documented locales", () => {
		expect(READER_LOCALES).toEqual(["en", "fr", "de", "es", "it"]);
		expect(Object.keys(readerLocales).sort()).toEqual([...READER_LOCALES].sort());
	});

	it("every non-English locale differs from English in every section (nothing left untranslated)", () => {
		for (const [code, table] of Object.entries(ALL)) {
			if (code === "en") continue;
			for (const section of Object.keys(en) as Array<keyof typeof en>) {
				expect(table[section], `${code}.${section}`).not.toEqual(en[section]);
			}
		}
	});
});

describe("interpolate", () => {
	it("substitutes placeholders and leaves unknown tokens untouched", () => {
		expect(interpolate("Pay {price} a {interval}", { price: "£2.00", interval: "month" })).toBe(
			"Pay £2.00 a month",
		);
		expect(interpolate("Hello {name}", {})).toBe("Hello {name}");
	});
});

describe("formatReaderMoney", () => {
	it("formats in the reader's locale, unlike the fixed en-US admin formatter", () => {
		expect(formatReaderMoney(9, "eur", "fr")).toMatch(/9,00/);
		expect(formatReaderMoney(9, "eur", "en")).toMatch(/€|EUR/);
	});

	it("falls back to a plain code when Intl rejects the currency", () => {
		expect(formatReaderMoney(9, "not-a-currency", "en")).toBe("9.00 NOT-A-CURRENCY");
	});
});

describe("formatReaderDate", () => {
	it("formats the same instant differently per locale", () => {
		const en2 = formatReaderDate("2026-12-10T00:00:00.000Z", "en");
		const fr2 = formatReaderDate("2026-12-10T00:00:00.000Z", "fr");
		expect(en2).not.toBe(fr2);
		expect(en2).toContain("2026");
		expect(fr2).toContain("2026");
	});

	it("returns the input untouched when it cannot be parsed", () => {
		expect(formatReaderDate("not-a-date", "en")).toBe("not-a-date");
	});
});
