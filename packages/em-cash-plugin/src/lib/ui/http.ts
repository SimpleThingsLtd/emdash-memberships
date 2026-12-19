import { serialize } from "cookie";

import type { CookieInstruction } from "../types.js";

export function applyCookies(headers: Headers, cookies: CookieInstruction[]) {
	for (const cookie of cookies) {
		headers.append(
			"Set-Cookie",
			serialize(cookie.name, cookie.value, {
				path: cookie.path ?? "/",
				httpOnly: cookie.httpOnly ?? true,
				secure: cookie.secure ?? false,
				sameSite: cookie.sameSite ?? "lax",
				maxAge: cookie.maxAge,
				expires: cookie.expires,
			}),
		);
	}
}

export function buildPaymentRequiredHttpResponse(input: {
	payload: Record<string, unknown>;
	header: string;
	cookies: CookieInstruction[];
}): Response {
	const headers = new Headers({
		"Content-Type": "application/json",
		"Cache-Control": "no-store",
		"PAYMENT-REQUIRED": input.header,
	});
	applyCookies(headers, input.cookies);
	return new Response(JSON.stringify(input.payload), {
		status: 402,
		headers,
	});
}

export function buildServiceUnavailableResponse(message: string): Response {
	return new Response(JSON.stringify({ error: message }), {
		status: 503,
		headers: {
			"Content-Type": "application/json",
			"Cache-Control": "no-store",
		},
	});
}
