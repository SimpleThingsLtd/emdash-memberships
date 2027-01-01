import { describe, expect, it } from "vitest";

import { parseAccessEndingDays, parseReaderLocale, resolveEmCashConfig } from "./config.js";

describe("parseReaderLocale", () => {
	it("defaults to English when unset or not shaped like a language tag", () => {
		for (const value of [undefined, "", "english", "123", "e"]) {
			expect(parseReaderLocale(value)).toBe("en");
		}
	});

	it("lower-cases a well-formed tag and keeps a region or script subtag", () => {
		expect(parseReaderLocale("FR")).toBe("fr");
		expect(parseReaderLocale(" Pt-BR ")).toBe("pt-br");
	});
});

describe("parseAccessEndingDays", () => {
	it("defaults to 3 when unset, empty or out of range", () => {
		for (const value of [undefined, "", "-1", "91", "abc", "1.5"]) {
			expect(parseAccessEndingDays(value)).toBe(3);
		}
	});

	it("accepts whole days from 0 to 90", () => {
		expect(parseAccessEndingDays("0")).toBe(0);
		expect(parseAccessEndingDays("7")).toBe(7);
		expect(parseAccessEndingDays("90")).toBe(90);
	});
});

describe("resolveEmCashConfig", () => {
	it("defaults the reader locale to English and the access-ending reminder to 3 days", () => {
		expect(resolveEmCashConfig({})).toMatchObject({ readerLocale: "en", accessEndingDays: 3 });
		expect(
			resolveEmCashConfig({ EM_CASH_READER_LOCALE: "fr", EM_CASH_ACCESS_ENDING_DAYS: "5" }),
		).toMatchObject({ readerLocale: "fr", accessEndingDays: 5 });
	});

	it("normalizes ordered public support contacts and refuses malformed lists", () => {
		expect(resolveEmCashConfig({}).supportEmails).toEqual([]);
		expect(resolveEmCashConfig({ EM_CASH_SUPPORT_EMAILS: " Studio@Example.org , team@example.com,STUDIO@EXAMPLE.ORG " }).supportEmails)
			.toEqual(["studio@example.org", "team@example.com"]);
		for (const value of ["not-an-email", "ok@example.com,bad", "ok@example.com\r\nBcc: stolen@example.com", Array.from({ length: 6 }, (_, i) => `help${i}@example.com`).join(",")]) {
			expect(resolveEmCashConfig({ EM_CASH_SUPPORT_EMAILS: value }).supportEmails).toEqual([]);
		}
	});

	it("keeps live checkout closed until explicitly enabled, including restricted keys", () => {
		for (const key of ["sk_live_review", "rk_live_review"]) {
			expect(resolveEmCashConfig({ STRIPE_SECRET_KEY: key }).checkoutEnabled).toBe(false);
			expect(resolveEmCashConfig({ STRIPE_SECRET_KEY: key, EM_CASH_CHECKOUT_ENABLED: "true" }).checkoutEnabled).toBe(true);
			expect(resolveEmCashConfig({ STRIPE_SECRET_KEY: key, EM_CASH_CHECKOUT_ENABLED: "typo" }).checkoutEnabled).toBe(false);
		}
		for (const key of ["sk_test_review", "rk_test_review"]) {
			expect(resolveEmCashConfig({ STRIPE_SECRET_KEY: key }).checkoutEnabled).toBe(true);
			expect(resolveEmCashConfig({ STRIPE_SECRET_KEY: key, EM_CASH_CHECKOUT_ENABLED: "false" }).checkoutEnabled).toBe(false);
		}
	});

	it("accepts http and https site URLs", () => {
		expect(() =>
			resolveEmCashConfig({
				PUBLIC_SITE_URL: "https://example.com",
				X402_FACILITATOR_URL: "http://localhost:4021/facilitator",
			}),
		).not.toThrow();
	});

	it("keeps invalid URL-like env values for downstream hardening checks", () => {
		expect(
			resolveEmCashConfig({
				PUBLIC_SITE_URL: "ftp://example.com",
				X402_FACILITATOR_URL: "mailto:ops@example.com",
			}),
		).toMatchObject({
			publicSiteUrl: "ftp://example.com",
			x402FacilitatorUrl: "mailto:ops@example.com",
		});
	});

	it("reads a blank secret or address as not set, as a copied .env.example leaves them", () => {
		const config = resolveEmCashConfig({
			STRIPE_SECRET_KEY: "",
			STRIPE_WEBHOOK_SECRET: "  ",
			PUBLIC_SITE_URL: "",
			EM_CASH_CREATOR_WALLET: "",
			X402_FACILITATOR_URL: "",
			EM_CASH_X402_NETWORK: "",
			EM_CASH_X402_PAYER_PRIVATE_KEY: "",
		});

		expect(config.stripeSecretKey).toBeNull();
		expect(config.stripeWebhookSecret).toBeNull();
		expect(config.publicSiteUrl).toBeNull();
		expect(config.creatorWallet).toBeNull();
		expect(config.x402PayerPrivateKeyAvailable).toBe(false);
	});

	it("tracks local x402 payer key availability without exposing the key", () => {
		expect(
			resolveEmCashConfig({
				EM_CASH_X402_PAYER_PRIVATE_KEY: "0xlocalpayer",
			}).x402PayerPrivateKeyAvailable,
		).toBe(true);
		expect(resolveEmCashConfig({}).x402PayerPrivateKeyAvailable).toBe(false);
	});

	it("allows the x402 settlement network to be overridden at runtime", () => {
		expect(
			resolveEmCashConfig({
				EM_CASH_X402_NETWORK: "eip155:8453",
			}).x402Network,
		).toBe("eip155:8453");
		expect(resolveEmCashConfig({}).x402Network).toBe("eip155:84532");
	});
});
describe("membership settings", () => {
	it("keeps promotion codes off and the grace period at three days by default", () => {
		expect(resolveEmCashConfig({})).toMatchObject({
			stripeAllowPromotionCodes: false,
			subscriptionGraceDays: 3,
		});
	});

	it("reads both settings from the environment", () => {
		expect(
			resolveEmCashConfig({
				EM_CASH_STRIPE_PROMOTION_CODES: "true",
				EM_CASH_SUBSCRIPTION_GRACE_DAYS: "0",
			}),
		).toMatchObject({ stripeAllowPromotionCodes: true, subscriptionGraceDays: 0 });
	});

	it.each(["-1", "31", "2.5", "soon"])("falls back to three days for a grace period of %s", (value) => {
		expect(
			resolveEmCashConfig({ EM_CASH_SUBSCRIPTION_GRACE_DAYS: value }).subscriptionGraceDays,
		).toBe(3);
	});
});

describe("site currency", () => {
	it("defaults to US dollars", () => {
		expect(resolveEmCashConfig({}).currency).toBe("usd");
		expect(resolveEmCashConfig({ EM_CASH_CURRENCY: "" }).currency).toBe("usd");
	});

	it("reads EM_CASH_CURRENCY and lowercases it", () => {
		expect(resolveEmCashConfig({ EM_CASH_CURRENCY: "gbp" }).currency).toBe("gbp");
		expect(resolveEmCashConfig({ EM_CASH_CURRENCY: " GBP " }).currency).toBe("gbp");
	});

	it("keeps an unsupported value so checkout can refuse it", () => {
		expect(resolveEmCashConfig({ EM_CASH_CURRENCY: "JPY" }).currency).toBe("jpy");
	});

	it("reads the sign-in page path and refuses one that leaves the site", () => {
		expect(resolveEmCashConfig({}).signInPath).toBe("/account");
		expect(resolveEmCashConfig({ EM_CASH_SIGNIN_PATH: "/members/sign-in" }).signInPath).toBe(
			"/members/sign-in",
		);
		for (const value of ["//evil.example", "https://evil.example/x", "account", "/\\evil", "/a b"]) {
			expect(resolveEmCashConfig({ EM_CASH_SIGNIN_PATH: value }).signInPath).toBe("/account");
		}
	});

	it("reads the import batch size, 1 to 50, and falls back to 20 for anything else", () => {
		expect(resolveEmCashConfig({}).importBatchSize).toBe(20);
		for (const [value, expected] of [
			["1", 1],
			["5", 5],
			["50", 50],
			[" 7 ", 7],
		] as const) {
			expect(resolveEmCashConfig({ EM_CASH_IMPORT_BATCH_SIZE: value }).importBatchSize).toBe(expected);
		}
		for (const value of ["", "0", "51", "-3", "2.5", "1e1", "0x10", "twenty", "20 members"]) {
			expect(resolveEmCashConfig({ EM_CASH_IMPORT_BATCH_SIZE: value }).importBatchSize).toBe(20);
		}
	});
});
