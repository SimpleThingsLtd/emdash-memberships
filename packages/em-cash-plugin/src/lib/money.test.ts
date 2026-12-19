import { describe, expect, it } from "vitest";

import {
	describeWholeMinorUnits,
	formatMoney,
	getCurrencyConfigurationError,
	isSupportedCurrency,
	minimumCardCharge,
	supportedCurrencies,
	toMinorUnits,
} from "./money.js";

describe("supported currencies", () => {
	it("accepts the two-decimal currencies on the list", () => {
		for (const code of ["usd", "gbp", "eur", "aud", "cad", "nzd", "chf", "sek", "nok", "dkk", "sgd"]) {
			expect(isSupportedCurrency(code)).toBe(true);
		}
		expect(supportedCurrencies).toHaveLength(11);
	});

	it("rejects zero-decimal, crypto, uppercase and unknown codes", () => {
		for (const code of ["jpy", "krw", "kwd", "usdc", "USD", "", "dollars"]) {
			expect(isSupportedCurrency(code)).toBe(false);
		}
	});
});

describe("getCurrencyConfigurationError", () => {
	it("returns null for a supported currency", () => {
		expect(getCurrencyConfigurationError({ currency: "usd" })).toBeNull();
		expect(getCurrencyConfigurationError({ currency: "gbp" })).toBeNull();
	});

	it("names the bad value, the allowed list and the consequence", () => {
		expect(getCurrencyConfigurationError({ currency: "jpy" })).toBe(
			'EM_CASH_CURRENCY "jpy" is not supported. Use one of usd, gbp, eur, aud, cad, nzd, chf, sek, nok, dkk, sgd. Card checkout stays off until it is fixed.',
		);
	});
});

describe("formatMoney", () => {
	it("keeps the existing dollar format", () => {
		expect(formatMoney(9, "usd")).toBe("$9.00");
		expect(formatMoney(0.5, "usd")).toBe("$0.50");
		expect(formatMoney(1234.5, "usd")).toBe("$1,234.50");
	});

	it("formats pounds with the pound sign", () => {
		expect(formatMoney(25, "gbp")).toBe("£25.00");
	});

	it("always shows two decimals", () => {
		expect(formatMoney(25.999, "eur")).toBe("€26.00");
	});

	it("still renders something for a malformed code", () => {
		expect(formatMoney(3, "us")).toBe("3.00 US");
	});
});

describe("toMinorUnits", () => {
	it("converts to whole cents", () => {
		expect(toMinorUnits(9)).toBe(900);
		expect(toMinorUnits(0.5)).toBe(50);
	});

	it("rounds away floating point error", () => {
		expect(toMinorUnits(0.29)).toBe(29);
		expect(toMinorUnits(1.005)).toBe(100);
		expect(toMinorUnits(19.99)).toBe(1999);
	});
});

describe("describeWholeMinorUnits", () => {
	it("keeps the dollar wording and names pence for pounds", () => {
		expect(describeWholeMinorUnits("usd")).toBe("whole USD cents");
		expect(describeWholeMinorUnits("gbp")).toBe("whole GBP pence");
		expect(describeWholeMinorUnits("eur")).toBe("whole EUR cents");
	});
});

describe("minimumCardCharge", () => {
	it("is 30p in pounds and 50 cents in dollars", () => {
		expect(minimumCardCharge("gbp")).toBe(0.3);
		expect(minimumCardCharge("usd")).toBe(0.5);
		expect(minimumCardCharge("eur")).toBe(0.5);
	});

	it("is higher in the Scandinavian currencies", () => {
		expect(minimumCardCharge("sek")).toBe(3);
		expect(minimumCardCharge("nok")).toBe(3);
		expect(minimumCardCharge("dkk")).toBe(2.5);
	});

	it("has a figure for every supported currency", () => {
		for (const currency of supportedCurrencies) {
			expect(minimumCardCharge(currency)).toBeGreaterThan(0);
		}
	});

	it("falls back to the dollar figure for a currency that is not supported", () => {
		expect(minimumCardCharge("jpy")).toBe(0.5);
	});
});
