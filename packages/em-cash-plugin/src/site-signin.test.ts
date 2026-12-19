import { beforeEach, describe, expect, it, vi } from "vitest";

// Use the configured runtime route and preserve the request passed by the theme.
const invokeRouteMock = vi.hoisted(() => vi.fn());
const handleRouteMock = vi.hoisted(() => vi.fn(async (id: string, method: string, path: string, request: Request) =>
	invokeRouteMock(id, path.slice(1), { request, body: method === "POST" ? await request.json() : undefined }),
));
vi.mock("emdash/middleware", () => ({
	withEmDashRuntime: async (run: (runtime: { handlePluginApiRoute: typeof handleRouteMock }) => unknown) =>
		run({ handlePluginApiRoute: handleRouteMock }),
}));

import {
	completeSignIn,
	EM_CASH_SIGNIN_TOKEN_PARAM,
	requestSignInLink,
	signOut,
} from "./site.js";

const request = () => new Request("https://example.com/account", { method: "POST" });

describe("theme sign-in helpers", () => {
	beforeEach(() => {
		invokeRouteMock.mockReset();
	});

	it("exports the link's query parameter name", () => {
		expect(EM_CASH_SIGNIN_TOKEN_PARAM).toBe("em_cash_token");
	});

	it("uses the configured runtime sign-in route", async () => {
		invokeRouteMock.mockResolvedValue({ success: true, data: { ok: true, message: "m" } });
		await requestSignInLink({ request: request(), email: "reader@example.com" });
		expect(handleRouteMock).toHaveBeenCalledWith("em-cash", "POST", "/signin", expect.any(Request));
	});

	it("requests a link with the address and a return path reduced to a path on this site", async () => {
		invokeRouteMock.mockResolvedValue({
			success: true,
			data: { ok: true, message: "If that address has a membership or a purchase, a sign-in link is on its way." },
		});

		const result = await requestSignInLink({
			request: request(),
			email: "reader@example.com",
			returnPath: "/membership?x=1",
		});

		expect(invokeRouteMock).toHaveBeenCalledWith("em-cash", "signin", {
			request: expect.any(Request),
			body: { action: "request", email: "reader@example.com", returnPath: "/membership" },
		});
		expect(result).toEqual({
			ok: true,
			message: "If that address has a membership or a purchase, a sign-in link is on its way.",
		});
	});

	it("turns a refused address into the plain invalid-address message", async () => {
		invokeRouteMock.mockResolvedValue({
			success: false,
			error: { code: "VALIDATION_ERROR", message: "Invalid request body" },
		});
		expect(await requestSignInLink({ request: request(), email: "x".repeat(400) })).toEqual({
			ok: false,
			message: "Enter a valid email address.",
		});
	});

	it("passes the rate limit's own wording on", async () => {
		invokeRouteMock.mockResolvedValue({
			success: false,
			error: { code: "RATE_LIMITED", message: "Too many sign-in attempts. Try again in 30 seconds." },
		});
		expect(await requestSignInLink({ request: request(), email: "reader@example.com" })).toEqual({
			ok: false,
			message: "Too many sign-in attempts. Try again in 30 seconds.",
		});
	});

	it("completes sign-in and returns the cookies and where to go", async () => {
		const cookie = { name: "em_cash_session", value: "new-token", path: "/", httpOnly: true };
		invokeRouteMock.mockResolvedValue({
			success: true,
			data: { ok: true, message: "You are signed in.", cookies: [cookie], returnPath: "/membership" },
		});

		const result = await completeSignIn({ request: request(), token: "a".repeat(43) });

		expect(invokeRouteMock).toHaveBeenCalledWith("em-cash", "signin", {
			request: expect.any(Request),
			body: { action: "complete", token: "a".repeat(43) },
		});
		expect(result).toEqual({
			ok: true,
			message: "You are signed in.",
			cookies: [cookie],
			returnPath: "/membership",
		});
	});

	it("never passes on cookies from a failed completion", async () => {
		invokeRouteMock.mockResolvedValue({
			success: true,
			data: {
				ok: false,
				message: "This sign-in link is not valid or has expired. Ask for a new one.",
				cookies: [{ name: "em_cash_session", value: "x" }],
			},
		});
		expect(await completeSignIn({ request: request(), token: "bad" })).toEqual({
			ok: false,
			message: "This sign-in link is not valid or has expired. Ask for a new one.",
			cookies: [],
			returnPath: null,
		});
	});

	it("answers a route failure with the invalid-link message and no cookie", async () => {
		invokeRouteMock.mockResolvedValue({
			success: false,
			error: { code: "VALIDATION_ERROR", message: "Invalid request body" },
		});
		expect(await completeSignIn({ request: request(), token: "x".repeat(300) })).toMatchObject({
			ok: false,
			message: "This sign-in link is not valid or has expired. Ask for a new one.",
			cookies: [],
		});
	});

	it("signs out and returns the clearing cookie", async () => {
		const cleared = { name: "em_cash_session", value: "", maxAge: 0 };
		invokeRouteMock.mockResolvedValue({
			success: true,
			data: { ok: true, message: "You are signed out.", cookies: [cleared] },
		});
		expect(await signOut(request())).toEqual({
			ok: true,
			message: "You are signed out.",
			cookies: [cleared],
		});
	});

	it("still clears the cookie when the route fails", async () => {
		invokeRouteMock.mockResolvedValue({ success: false, error: { code: "INTERNAL_ERROR", message: "boom" } });
		const result = await signOut(request());
		expect(result.ok).toBe(false);
		expect(result.cookies[0]).toMatchObject({ name: "em_cash_session", value: "", maxAge: 0 });
	});
});
