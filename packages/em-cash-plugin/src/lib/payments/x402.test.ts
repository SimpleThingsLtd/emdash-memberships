import { beforeEach, describe, expect, it, vi } from "vitest";

const {
	initializeMock,
	buildPaymentRequirementsMock,
	createPaymentRequiredResponseMock,
	registerExactEvmSchemeMock,
	decodePaymentSignatureHeaderMock,
	encodePaymentRequiredHeaderMock,
	encodePaymentResponseHeaderMock,
	httpFacilitatorClientMock,
	x402ResourceServerMock,
	findMatchingRequirementsMock,
	verifyPaymentMock,
	settlePaymentMock,
} = vi.hoisted(() => ({
	initializeMock: vi.fn(),
	buildPaymentRequirementsMock: vi.fn(),
	createPaymentRequiredResponseMock: vi.fn(),
	registerExactEvmSchemeMock: vi.fn(),
	decodePaymentSignatureHeaderMock: vi.fn(),
	encodePaymentRequiredHeaderMock: vi.fn(),
	encodePaymentResponseHeaderMock: vi.fn(),
	httpFacilitatorClientMock: vi.fn(),
	x402ResourceServerMock: vi.fn(),
	findMatchingRequirementsMock: vi.fn(),
	verifyPaymentMock: vi.fn(),
	settlePaymentMock: vi.fn(),
}));

vi.mock("@x402/core/http", () => ({
	decodePaymentRequiredHeader: (header: unknown) =>
		typeof header === "string" ? JSON.parse(header) : header,
	decodePaymentSignatureHeader: decodePaymentSignatureHeaderMock,
	encodePaymentRequiredHeader: encodePaymentRequiredHeaderMock,
	encodePaymentResponseHeader: encodePaymentResponseHeaderMock,
}));

vi.mock("@x402/core/server", () => {
	class HTTPFacilitatorClient {
		constructor(options: unknown) {
			httpFacilitatorClientMock(options);
		}
	}

	class x402ResourceServer {
		facilitator: unknown;

		constructor(facilitator: unknown) {
			this.facilitator = facilitator;
			x402ResourceServerMock(facilitator);
		}

		initialize = initializeMock;
		buildPaymentRequirements = buildPaymentRequirementsMock;
		createPaymentRequiredResponse = createPaymentRequiredResponseMock;
		findMatchingRequirements = findMatchingRequirementsMock;
		verifyPayment = verifyPaymentMock;
		settlePayment = settlePaymentMock;
	}

	return {
		HTTPFacilitatorClient,
		x402ResourceServer,
	};
});

vi.mock("@x402/evm/exact/server", () => ({
	registerExactEvmScheme: registerExactEvmSchemeMock,
}));

import { decodePaymentRequiredHeader } from "@x402/core/http";

import {
	buildX402ResourceConfig,
	formatPaymentRequiredResponse,
	getX402Availability,
	settleX402Payment,
} from "./x402.js";
import { createTestConfig, createTestContent } from "../test-utils.js";

describe("x402 helpers", () => {
	beforeEach(() => {
		initializeMock.mockReset();
		buildPaymentRequirementsMock.mockReset();
		createPaymentRequiredResponseMock.mockReset();
		registerExactEvmSchemeMock.mockReset();
		decodePaymentSignatureHeaderMock.mockReset();
		encodePaymentRequiredHeaderMock.mockReset();
		encodePaymentResponseHeaderMock.mockReset();
		httpFacilitatorClientMock.mockReset();
		x402ResourceServerMock.mockReset();

		encodePaymentRequiredHeaderMock.mockImplementation((payload) =>
			JSON.stringify(payload),
		);
		encodePaymentResponseHeaderMock.mockReturnValue("payment-response");
	});

	it("builds a resource config for exact EVM payments", () => {
		const config = createTestConfig({
			creatorWallet: "0x1111111111111111111111111111111111111111",
			x402Network: "eip155:84532",
		});

		const resourceConfig = buildX402ResourceConfig(config, {
			id: "rule-1",
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		expect(resourceConfig).toEqual({
			scheme: "exact",
			payTo: "0x1111111111111111111111111111111111111111",
			price: "0.01",
			network: "eip155:84532",
			maxTimeoutSeconds: 60,
		});
	});

	it("encodes payment-required payloads into x402 headers", () => {
		const paymentRequired = {
			x402Version: 2,
			resource: {
				url: "/posts/demo-post",
				description: "Unlock Demo Post",
				mimeType: "text/html",
			},
			accepts: [
				{
					scheme: "exact",
					network: "eip155:84532",
					asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
					amount: "10000",
					payTo: "0x1111111111111111111111111111111111111111",
					maxTimeoutSeconds: 60,
					extra: {},
				},
			],
		};

		const formatted = formatPaymentRequiredResponse(paymentRequired);

		expect(decodePaymentRequiredHeader(formatted.header)).toEqual(paymentRequired);
		expect(formatted.payload).toEqual(paymentRequired);
	});

	it("retries server initialization after a transient facilitator startup failure", async () => {
		initializeMock
			.mockRejectedValueOnce(new Error("facilitator temporarily unavailable"))
			.mockResolvedValueOnce(undefined);
		buildPaymentRequirementsMock.mockResolvedValue({ accepts: [] });
		createPaymentRequiredResponseMock.mockResolvedValue({
			x402Version: 2,
			resource: {
				url: "/posts/demo-post",
				description: "Unlock Demo Post",
				mimeType: "text/html",
			},
			accepts: [],
		});

		const config = createTestConfig({
			creatorWallet: "0x1111111111111111111111111111111111111111",
			x402FacilitatorUrl: "https://x402.example/facilitator",
			x402Network: "eip155:84532",
		});
		const content = createTestContent({
			url: "https://example.com/posts/demo-post",
		});
		const rule = {
			id: "rule-1",
			scopeType: "content" as const,
			scopeKey: "posts/demo-post",
			model: "per-article" as const,
			priceUsd: 0.01,
			previewMode: "truncate" as const,
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		};
		const request = new Request(content.url);

		await expect(
			settleX402Payment({
				request,
				config,
				content,
				rule,
			}),
		).rejects.toThrow("facilitator temporarily unavailable");

		const retried = await settleX402Payment({
			request,
			config,
			content,
			rule,
		});

		expect(retried).toMatchObject({
			ok: false,
			amountUsd: 0.01,
			errorMessage: "Payment required",
		});
		expect(httpFacilitatorClientMock).toHaveBeenCalledTimes(2);
		expect(x402ResourceServerMock).toHaveBeenCalledTimes(2);
		expect(registerExactEvmSchemeMock).toHaveBeenCalledTimes(2);
		expect(initializeMock).toHaveBeenCalledTimes(2);
	});

	it("disables x402 for production-facing requests when the facilitator still points at localhost", () => {
		const availability = getX402Availability({
			config: createTestConfig({
				creatorWallet: "0x1111111111111111111111111111111111111111",
				x402FacilitatorUrl: "http://localhost:8545/facilitator",
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
		});

		expect(availability).toEqual({
			enabled: false,
			reason:
				"X402_FACILITATOR_URL still points at localhost, so EmDash Memberships cannot accept production-facing x402 payments.",
		});
	});

	it("disables x402 when the creator wallet is malformed", async () => {
		const config = createTestConfig({
			creatorWallet: "0xwallet",
		});
		const request = new Request("https://pay.example.com/posts/demo-post");
		const content = createTestContent({
			url: "https://pay.example.com/posts/demo-post",
		});
		const rule = {
			id: "rule-1",
			scopeType: "content" as const,
			scopeKey: "posts/demo-post",
			model: "per-article" as const,
			priceUsd: 0.01,
			previewMode: "truncate" as const,
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		};

		expect(
			getX402Availability({
				config,
				request,
			}),
		).toEqual({
			enabled: false,
			reason:
				"EM_CASH_CREATOR_WALLET must be a valid 0x-prefixed EVM address before EmDash Memberships can expose x402 payment requirements.",
		});

		await expect(
			settleX402Payment({
				request,
				config,
				content,
				rule,
			}),
		).resolves.toMatchObject({
			ok: false,
			amountUsd: 0.01,
			errorMessage:
				"EM_CASH_CREATOR_WALLET must be a valid 0x-prefixed EVM address",
		});
	});

	it("disables x402 for production-facing requests when the facilitator uses http", () => {
		const availability = getX402Availability({
			config: createTestConfig({
				creatorWallet: "0x1111111111111111111111111111111111111111",
				x402FacilitatorUrl: "http://facilitator.example.com",
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
		});

		expect(availability).toEqual({
			enabled: false,
			reason:
				"X402_FACILITATOR_URL must use https before EmDash Memberships can accept production-facing x402 payments.",
		});
	});

	it("disables x402 when the facilitator URL includes embedded credentials", () => {
		const availability = getX402Availability({
			config: createTestConfig({
				creatorWallet: "0x1111111111111111111111111111111111111111",
				x402FacilitatorUrl: "https://reader:secret@facilitator.example.com",
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
		});

		expect(availability).toEqual({
			enabled: false,
			reason:
				"X402_FACILITATOR_URL must not include embedded credentials before EmDash Memberships can verify x402 payments.",
		});
	});

	it("disables x402 when the facilitator URL includes a query string or fragment", () => {
		const availability = getX402Availability({
			config: createTestConfig({
				creatorWallet: "0x1111111111111111111111111111111111111111",
				x402FacilitatorUrl: "https://facilitator.example.com/facilitator?preview=1#replay",
			}),
			request: new Request("https://pay.example.com/posts/demo-post"),
		});

		expect(availability).toEqual({
			enabled: false,
			reason:
				"X402_FACILITATOR_URL must not include a query string or fragment before EmDash Memberships can verify x402 payments.",
		});
	});

	it("fails closed when EM_CASH_X402_NETWORK is malformed", async () => {
		const config = createTestConfig({
			creatorWallet: "0x1111111111111111111111111111111111111111",
			x402Network: "base-sepolia",
		});
		const request = new Request("https://pay.example.com/posts/demo-post");
		const content = createTestContent({
			url: "https://pay.example.com/posts/demo-post",
		});
		const rule = {
			id: "rule-1",
			scopeType: "content" as const,
			scopeKey: "posts/demo-post",
			model: "per-article" as const,
			priceUsd: 0.01,
			previewMode: "truncate" as const,
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		};

		expect(
			getX402Availability({
				config,
				request,
			}),
		).toEqual({
			enabled: false,
			reason:
				"EM_CASH_X402_NETWORK must use an eip155:<chainId> network id before EmDash Memberships can verify x402 payments.",
		});

		await expect(
			settleX402Payment({
				request,
				config,
				content,
				rule,
			}),
		).resolves.toMatchObject({
			ok: false,
			amountUsd: 0.01,
			errorMessage:
				"EM_CASH_X402_NETWORK must use an eip155:<chainId> network id",
		});
		expect(httpFacilitatorClientMock).not.toHaveBeenCalled();
		expect(x402ResourceServerMock).not.toHaveBeenCalled();
	});

	it("keeps x402 available for localhost development requests", () => {
		const availability = getX402Availability({
			config: createTestConfig({
				creatorWallet: "0x1111111111111111111111111111111111111111",
				x402FacilitatorUrl: "http://localhost:8545/facilitator",
			}),
			request: new Request("http://localhost:4321/posts/demo-post"),
		});

		expect(availability).toEqual({ enabled: true });
	});
});
describe("public test facilitator guard", () => {
	const request = new Request("https://example.com/posts/demo-post");

	it("refuses a live network on the public x402.org facilitator", () => {
		const availability = getX402Availability({
			config: createTestConfig({
				x402Network: "eip155:8453",
				x402FacilitatorUrl: "https://x402.org/facilitator",
			}),
			request,
		});

		expect(availability.enabled).toBe(false);
		expect(availability.reason).toContain("only settles on test networks");
	});

	it("keeps test networks working on the public facilitator", () => {
		expect(
			getX402Availability({
				config: createTestConfig({
					x402Network: "eip155:84532",
					x402FacilitatorUrl: "https://x402.org/facilitator",
				}),
				request,
			}),
		).toEqual({ enabled: true });
	});

	it("allows a live network on a production facilitator", () => {
		expect(
			getX402Availability({
				config: createTestConfig({
					x402Network: "eip155:8453",
					x402FacilitatorUrl: "https://facilitator.example.com",
				}),
				request,
			}),
		).toEqual({ enabled: true });
	});
});

describe("x402 and the site currency", () => {
	const request = new Request("https://example.com/posts/demo-post");

	it("is off on a pound site, however complete the x402 setup", () => {
		expect(
			getX402Availability({
				config: createTestConfig({
					currency: "gbp",
					x402FacilitatorUrl: "https://facilitator.example.com",
				}),
				request,
			}),
		).toEqual({
			enabled: false,
			reason: "x402 prices are in US dollars. Set EM_CASH_CURRENCY=usd to offer x402.",
		});
	});

	it("is unchanged on a dollar site", () => {
		expect(
			getX402Availability({
				config: createTestConfig({ currency: "usd" }),
				request,
			}),
		).toEqual({ enabled: true });
	});

	it("refuses to settle on a pound site even if called directly", async () => {
		const result = await settleX402Payment({
			request: new Request("https://example.com/posts/demo-post", {
				headers: { "PAYMENT-SIGNATURE": "signed" },
			}),
			config: createTestConfig({ currency: "gbp" }),
			content: createTestContent(),
			rule: {
				id: "rule-1",
				scopeType: "content",
				scopeKey: "posts/demo-post",
				model: "per-article",
				priceUsd: 2,
				previewMode: "truncate",
				previewWords: 150,
				ttlHours: null,
				freeCount: null,
				windowDays: null,
				createdAt: "2026-04-06T00:00:00.000Z",
				updatedAt: "2026-04-06T00:00:00.000Z",
			},
		});

		expect(result).toEqual({
			ok: false,
			amountUsd: 2,
			errorMessage: "x402 prices are in US dollars. Set EM_CASH_CURRENCY=usd to offer x402.",
		});
	});
});

describe("x402 settlement outcome", () => {
	const payer = "0x2222222222222222222222222222222222222222";
	const requirements = { scheme: "exact", network: "eip155:84532" };
	const rule = {
		id: "rule-1",
		scopeType: "content" as const,
		scopeKey: "posts/demo-post",
		model: "per-article" as const,
		priceUsd: 0.01,
		previewMode: "truncate" as const,
		previewWords: 150,
		ttlHours: null,
		freeCount: null,
		windowDays: null,
		createdAt: "2026-04-06T00:00:00.000Z",
		updatedAt: "2026-04-06T00:00:00.000Z",
	};

	function settle(facilitatorPath: string) {
		const content = createTestContent({ url: "https://example.com/posts/demo-post" });
		return settleX402Payment({
			request: new Request(content.url, { headers: { "PAYMENT-SIGNATURE": "signed" } }),
			config: createTestConfig({
				currency: "usd",
				creatorWallet: "0x1111111111111111111111111111111111111111",
				// A facilitator of its own, so no server cached by another test is reused.
				x402FacilitatorUrl: `https://x402.example/${facilitatorPath}`,
				x402Network: "eip155:84532",
			}),
			content,
			rule,
		});
	}

	beforeEach(() => {
		initializeMock.mockReset().mockResolvedValue(undefined);
		buildPaymentRequirementsMock.mockReset().mockResolvedValue([requirements]);
		createPaymentRequiredResponseMock.mockReset().mockResolvedValue({
			x402Version: 2,
			accepts: [requirements],
		});
		encodePaymentRequiredHeaderMock
			.mockReset()
			.mockImplementation((payload) => JSON.stringify(payload));
		encodePaymentResponseHeaderMock.mockReset().mockReturnValue("payment-response");
		decodePaymentSignatureHeaderMock.mockReset().mockReturnValue({ payload: { from: payer } });
		findMatchingRequirementsMock.mockReset().mockReturnValue(requirements);
		verifyPaymentMock.mockReset().mockResolvedValue({ isValid: true, payer });
		settlePaymentMock.mockReset();
	});

	it("grants nothing when a verified payment fails to settle", async () => {
		settlePaymentMock.mockResolvedValue({
			success: false,
			errorReason: "insufficient_funds",
			payer,
			transaction: "",
			network: "eip155:84532",
		});

		const result = await settle("settle-fails");

		expect(result.ok).toBe(false);
		expect(result.errorMessage).toBe("insufficient_funds");
		expect(result.paymentRequiredHeader).toBeTruthy();
		expect(result.payerWallet).toBeUndefined();
		expect(result.paymentRef).toBeUndefined();
		expect(result.paymentResponseHeader).toBeUndefined();
	});

	it("grants nothing when the settlement response does not say it succeeded", async () => {
		settlePaymentMock.mockResolvedValue({
			payer,
			transaction: "0xabc",
			network: "eip155:84532",
		});

		const result = await settle("settle-silent");

		expect(result.ok).toBe(false);
		expect(result.errorMessage).toBe("Payment settlement failed");
	});

	it("reports the payer and transaction when settlement succeeds", async () => {
		settlePaymentMock.mockResolvedValue({
			success: true,
			payer,
			transaction: "0xabc",
			network: "eip155:84532",
		});

		const result = await settle("settle-succeeds");

		expect(result).toMatchObject({
			ok: true,
			payerWallet: payer,
			paymentRef: "0xabc",
			amountUsd: 0.01,
			paymentResponseHeader: "payment-response",
		});
	});
});
