import { createHash } from "node:crypto";

import {
	decodePaymentSignatureHeader,
	encodePaymentRequiredHeader,
	encodePaymentResponseHeader,
} from "@x402/core/http";
import {
	HTTPFacilitatorClient,
	type ResourceConfig,
	x402ResourceServer,
} from "@x402/core/server";
import type { Network, PaymentRequired } from "@x402/core/types";
import { registerExactEvmScheme } from "@x402/evm/exact/server";

import type {
	AccessContent,
	EmCashConfig,
	RuleRecord,
	X402SettlementResult,
} from "../types.js";
import { classifyCreatorWalletStatus } from "../wallet.js";

const PAYMENT_SIGNATURE_HEADER = "PAYMENT-SIGNATURE";

export interface X402Availability {
	enabled: boolean;
	reason?: string;
}

export function asNetworkId(network: string): Network {
	return network as Network;
}

export function buildX402ResourceConfig(
	config: EmCashConfig,
	rule: RuleRecord,
): ResourceConfig {
	return {
		scheme: "exact",
		payTo: config.creatorWallet ?? "",
		price: rule.priceUsd.toFixed(2),
		network: asNetworkId(config.x402Network),
		maxTimeoutSeconds: 60,
	};
}

export function formatPaymentRequiredResponse(paymentRequired: PaymentRequired): {
	payload: PaymentRequired;
	header: string;
} {
	return {
		payload: paymentRequired,
		header: encodePaymentRequiredHeader(paymentRequired),
	};
}

function hashValue(value: string): string {
	return createHash("sha256").update(value).digest("hex");
}

function toRecord(value: unknown): Record<string, unknown> | null {
	return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : null;
}

function getStringDeep(value: unknown, keys: string[]): string | undefined {
	for (const key of keys) {
		const record = toRecord(value);
		if (!record) return undefined;
		const next = record[key];
		if (typeof next === "string" && next) return next;
		value = next;
	}
	return undefined;
}

function getPaymentHeader(request: Request): string | null {
	return (
		request.headers.get(PAYMENT_SIGNATURE_HEADER) ??
		request.headers.get(PAYMENT_SIGNATURE_HEADER.toLowerCase())
	);
}

function tryParseHttpUrl(value: string): URL | null {
	try {
		const parsed = new URL(value);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
			return null;
		}
		return parsed;
	} catch {
		return null;
	}
}

function isLocalHostname(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1";
}

function hasEmbeddedCredentials(url: URL): boolean {
	return Boolean(url.username || url.password);
}

function hasQueryOrHash(url: URL): boolean {
	return Boolean(url.search || url.hash);
}

function isValidX402Network(network: string): boolean {
	return /^eip155:[1-9]\d*$/.test(network);
}

/**
 * EVM test networks, by chain ID: Base Sepolia, Sepolia, Polygon Amoy,
 * Arbitrum Sepolia, OP Sepolia and Avalanche Fuji.
 */
const X402_TEST_CHAIN_IDS = new Set(["84532", "11155111", "80002", "421614", "11155420", "43113"]);

export function isX402TestNetwork(network: string): boolean {
	return X402_TEST_CHAIN_IDS.has(network.replace(/^eip155:/, ""));
}

/**
 * The public facilitator at x402.org is, in the x402 docs' words, "intended
 * for development and testnet workflows". It does not settle on mainnets.
 */
export function usesPublicTestFacilitator(facilitatorUrl: string): boolean {
	const parsed = tryParseHttpUrl(facilitatorUrl);
	if (!parsed) return false;
	return parsed.hostname === "x402.org" || parsed.hostname.endsWith(".x402.org");
}

export const X402_TEST_FACILITATOR_ON_MAINNET_REASON =
	"X402_FACILITATOR_URL points at the public x402.org facilitator, which only settles on test networks. Set a production facilitator before accepting x402 payments on a live network.";

/**
 * USDC is priced in US dollars and the rule price is sent to the
 * facilitator as a dollar amount, so x402 on a pound or euro site would
 * charge the wrong sum.
 */
export const X402_REQUIRES_USD_REASON =
	"x402 prices are in US dollars. Set EM_CASH_CURRENCY=usd to offer x402.";

export function siteOffersX402(config: Pick<EmCashConfig, "currency">): boolean {
	return config.currency === "usd";
}

export function getX402Availability(input: {
	config: EmCashConfig;
	request: Request;
}): X402Availability {
	// First, because no wallet or facilitator setting can make x402 work on a non-dollar site.
	if (!siteOffersX402(input.config)) {
		return { enabled: false, reason: X402_REQUIRES_USD_REASON };
	}
	const creatorWalletStatus = classifyCreatorWalletStatus(input.config.creatorWallet);
	if (creatorWalletStatus === "missing") {
		return {
			enabled: false,
			reason:
				"EM_CASH_CREATOR_WALLET is missing, so EmDash Memberships cannot expose x402 payment requirements yet.",
		};
	}
	if (creatorWalletStatus === "invalid") {
		return {
			enabled: false,
			reason:
				"EM_CASH_CREATOR_WALLET must be a valid 0x-prefixed EVM address before EmDash Memberships can expose x402 payment requirements.",
		};
	}

	const facilitatorUrl = tryParseHttpUrl(input.config.x402FacilitatorUrl);
	if (!facilitatorUrl) {
		return {
			enabled: false,
			reason:
				"X402_FACILITATOR_URL is invalid, so EmDash Memberships cannot verify x402 payments.",
		};
	}
	if (hasEmbeddedCredentials(facilitatorUrl)) {
		return {
			enabled: false,
			reason:
				"X402_FACILITATOR_URL must not include embedded credentials before EmDash Memberships can verify x402 payments.",
		};
	}
	if (hasQueryOrHash(facilitatorUrl)) {
		return {
			enabled: false,
			reason:
				"X402_FACILITATOR_URL must not include a query string or fragment before EmDash Memberships can verify x402 payments.",
		};
	}
	if (!isValidX402Network(input.config.x402Network)) {
		return {
			enabled: false,
			reason:
				"EM_CASH_X402_NETWORK must use an eip155:<chainId> network id before EmDash Memberships can verify x402 payments.",
		};
	}

	if (
		usesPublicTestFacilitator(input.config.x402FacilitatorUrl) &&
		!isX402TestNetwork(input.config.x402Network)
	) {
		return { enabled: false, reason: X402_TEST_FACILITATOR_ON_MAINNET_REASON };
	}

	const requestOrigin = tryParseHttpUrl(new URL(input.request.url).origin);
	const isProductionFacingRequest =
		requestOrigin !== null && !isLocalHostname(requestOrigin.hostname);

	if (isProductionFacingRequest && isLocalHostname(facilitatorUrl.hostname)) {
		return {
			enabled: false,
			reason:
				"X402_FACILITATOR_URL still points at localhost, so EmDash Memberships cannot accept production-facing x402 payments.",
		};
	}

	if (isProductionFacingRequest && facilitatorUrl.protocol !== "https:") {
		return {
			enabled: false,
			reason:
				"X402_FACILITATOR_URL must use https before EmDash Memberships can accept production-facing x402 payments.",
		};
	}

	return { enabled: true };
}

const serverCache = new Map<string, Promise<InstanceType<typeof x402ResourceServer>>>();

async function getServer(config: EmCashConfig) {
	if (!isValidX402Network(config.x402Network)) {
		throw new Error(
			"EM_CASH_X402_NETWORK must use an eip155:<chainId> network id before EmDash Memberships can initialize x402 verification.",
		);
	}

	const cacheKey = `${config.x402FacilitatorUrl}:${config.x402Network}`;
	const cached = serverCache.get(cacheKey);
	if (cached) return cached;

	const promise = (async () => {
		const facilitator = new HTTPFacilitatorClient({ url: config.x402FacilitatorUrl });
		const server = new x402ResourceServer(facilitator);
		registerExactEvmScheme(server, { networks: [asNetworkId(config.x402Network)] });
		await server.initialize();
		return server;
	})().catch((error) => {
		serverCache.delete(cacheKey);
		throw error;
	});

	serverCache.set(cacheKey, promise);
	return promise;
}

async function buildPaymentRequired(
	config: EmCashConfig,
	content: AccessContent,
	rule: RuleRecord,
	message: string,
): Promise<{ payload: PaymentRequired; header: string }> {
	const server = await getServer(config);
	const payload = await server.createPaymentRequiredResponse(
		await server.buildPaymentRequirements(buildX402ResourceConfig(config, rule)),
		{
			url: new URL(content.url).pathname,
			description: `Unlock ${content.title}`,
			mimeType: "text/html",
		},
		message,
	);

	return formatPaymentRequiredResponse(payload);
}

export async function settleX402Payment(input: {
	request: Request;
	config: EmCashConfig;
	content: AccessContent;
	rule: RuleRecord;
}): Promise<X402SettlementResult> {
	const { request, config, content, rule } = input;
	// Repeated here so no caller can settle a pound price as dollars.
	if (!siteOffersX402(config)) {
		return { ok: false, amountUsd: rule.priceUsd, errorMessage: X402_REQUIRES_USD_REASON };
	}
	const creatorWalletStatus = classifyCreatorWalletStatus(config.creatorWallet);
	if (creatorWalletStatus === "missing") {
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			errorMessage: "EM_CASH_CREATOR_WALLET is not configured",
		};
	}
	if (creatorWalletStatus === "invalid") {
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			errorMessage: "EM_CASH_CREATOR_WALLET must be a valid 0x-prefixed EVM address",
		};
	}
	if (!isValidX402Network(config.x402Network)) {
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			errorMessage:
				"EM_CASH_X402_NETWORK must use an eip155:<chainId> network id",
		};
	}

	const paymentHeader = getPaymentHeader(request);
	if (!paymentHeader) {
		const paymentRequired = await buildPaymentRequired(config, content, rule, "Payment required");
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			paymentRequired: paymentRequired.payload as Record<string, unknown>,
			paymentRequiredHeader: paymentRequired.header,
			errorMessage: "Payment required",
		};
	}

	const server = await getServer(config);
	const requirements = await server.buildPaymentRequirements(buildX402ResourceConfig(config, rule));
	const paymentPayload = decodePaymentSignatureHeader(paymentHeader);
	const matchingRequirements = server.findMatchingRequirements(requirements, paymentPayload);

	if (!matchingRequirements) {
		const paymentRequired = await buildPaymentRequired(
			config,
			content,
			rule,
			"Payment does not match accepted requirements",
		);
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			paymentRequired: paymentRequired.payload as Record<string, unknown>,
			paymentRequiredHeader: paymentRequired.header,
			errorMessage: "Payment does not match accepted requirements",
		};
	}

	const verification = await server.verifyPayment(paymentPayload, matchingRequirements);
	if (!verification.isValid) {
		const paymentRequired = await buildPaymentRequired(
			config,
			content,
			rule,
			verification.invalidReason ?? "Payment verification failed",
		);
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			paymentRequired: paymentRequired.payload as Record<string, unknown>,
			paymentRequiredHeader: paymentRequired.header,
			errorMessage: verification.invalidReason ?? "Payment verification failed",
		};
	}

	const settlement = await server.settlePayment(paymentPayload, matchingRequirements);
	// A verified payment can still fail to settle, for example when the payer's
	// balance moved in between. Only a settlement the facilitator reports as
	// successful counts as paid.
	if (settlement.success !== true) {
		const reason =
			settlement.errorMessage ?? settlement.errorReason ?? "Payment settlement failed";
		const paymentRequired = await buildPaymentRequired(config, content, rule, reason);
		return {
			ok: false,
			amountUsd: rule.priceUsd,
			paymentRequired: paymentRequired.payload as Record<string, unknown>,
			paymentRequiredHeader: paymentRequired.header,
			errorMessage: reason,
		};
	}
	const payerWallet =
		getStringDeep(settlement, ["payer"]) ??
		getStringDeep(verification, ["payer"]) ??
		getStringDeep(paymentPayload, ["payload", "from"]) ??
		getStringDeep(paymentPayload, ["from"]);
	const paymentRef =
		getStringDeep(settlement, ["transaction"]) ??
		getStringDeep(settlement, ["transactionHash"]) ??
		getStringDeep(settlement, ["txHash"]) ??
		getStringDeep(settlement, ["id"]) ??
		getStringDeep(settlement, ["settlementId"]) ??
		`x402:${hashValue(paymentHeader)}`;

	return {
		ok: true,
		payerWallet,
		network: config.x402Network,
		amountUsd: rule.priceUsd,
		paymentRef,
		paymentResponseHeader: encodePaymentResponseHeader(settlement),
	};
}

export function hasX402PaymentHeader(request: Request): boolean {
	return getPaymentHeader(request) !== null;
}
