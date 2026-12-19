import {
	decodePaymentRequiredHeader,
	encodePaymentRequiredHeader,
} from "@x402/core/http";
import { describe, expect, it } from "vitest";

import {
	buildPaymentRequiredHttpResponse,
	buildServiceUnavailableResponse,
} from "./http.js";

describe("http response helpers", () => {
	it("builds a 402 response with PAYMENT-REQUIRED and cookies", async () => {
		const paymentRequired = {
			x402Version: 2,
			resource: { url: "/posts/demo-post" },
			accepts: [],
		};
		const response = buildPaymentRequiredHttpResponse({
			payload: paymentRequired,
			header: encodePaymentRequiredHeader(paymentRequired),
			cookies: [{ name: "em_cash_session", value: "token-1" }],
		});

		expect(response.status).toBe(402);
		expect(response.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
		expect(response.headers.get("Set-Cookie")).toContain("em_cash_session=token-1");
		expect(decodePaymentRequiredHeader(response.headers.get("PAYMENT-REQUIRED")!)).toEqual(
			paymentRequired,
		);
	});

	it("builds a 503 response for disabled payment paths", async () => {
		const response = buildServiceUnavailableResponse("Missing wallet");

		expect(response.status).toBe(503);
		await expect(response.json()).resolves.toEqual({ error: "Missing wallet" });
	});
});
