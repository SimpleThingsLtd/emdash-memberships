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
	buildCheckoutRequest,
	buildPlanCheckoutRequest,
	coversScope,
	ensureReaderCookie,
	finalizeCheckoutReturn,
	getMembershipStatus,
	listMembershipPlans,
	projectAccessDecision,
	resolveEntryAccess,
	resolveProtectedPostRequest,
	stripCheckoutParams,
} from "./site.js";
import { createTestContent } from "./lib/test-utils.js";
import type { AccessDecision, RuleRecord } from "./lib/types.js";

const membershipRule: RuleRecord = {
	id: "rule-videos",
	scopeType: "collection",
	scopeKey: "videos",
	model: "subscription",
	priceUsd: 9,
	interval: "month",
	yearlyPriceUsd: 90,
	trialDays: 7,
	previewMode: "truncate",
	previewWords: 2,
	ttlHours: null,
	freeCount: null,
	windowDays: null,
	createdAt: "2026-11-01T00:00:00.000Z",
	updatedAt: "2026-11-01T00:00:00.000Z",
};

const previewDecision: AccessDecision = {
	allowed: false,
	reason: "preview",
	rule: membershipRule,
	cookies: [{ name: "em_cash_reader", value: "reader-1" }],
	x402Enabled: false,
	x402DisabledReason: "memberships are sold by card.",
	stripeEnabled: true,
	currency: "gbp",
};

const memberDecision: AccessDecision = {
	allowed: true,
	reason: "entitlement_subscription",
	rule: membershipRule,
	entitlement: null,
	cookies: [],
	headers: {},
};

const browserRequest = (url = "https://example.com/videos/morning-flow") =>
	new Request(url, { headers: { accept: "text/html" } });

function routeReturns(data: unknown) {
	invokeRouteMock.mockResolvedValue({ success: true, data });
}

function sentTo(route: string) {
	const call = invokeRouteMock.mock.calls.find((args) => args[1] === route);
	expect(call).toBeDefined();
	return call![2] as { request: Request; body: unknown };
}

const entry = {
	collection: "videos",
	entryId: "01J00000000000000000000001",
	slug: "morning-flow",
	title: "Morning flow",
	url: "/videos/morning-flow",
};

beforeEach(() => {
	invokeRouteMock.mockReset();
});

describe("resolveEntryAccess", () => {
	it("fails closed without a database entry ID or a resolved caller context", async () => {
		routeReturns({ decision: memberDecision });
		const missingId = await resolveEntryAccess({ ...entry, request: browserRequest(), entryId: "" });
		expect(missingId.hasAccess).toBe(false);
		expect(missingId.response?.status).toBe(503);
		expect(invokeRouteMock).not.toHaveBeenCalled();
		invokeRouteMock.mockResolvedValue({ success: false, error: { code: "NOT_FOUND" } });
		const unresolved = await resolveEntryAccess({ ...entry, request: browserRequest() });
		expect(unresolved.hasAccess).toBe(false);
		expect(unresolved.response?.headers.get("cache-control")).toBe("private, no-store");
	});

	it("returns a private unavailable response when the runtime cannot decide access", async () => {
		invokeRouteMock.mockRejectedValue(new Error("Runtime unavailable"));
		const result = await resolveProtectedPostRequest({ request: browserRequest(), content: createTestContent() });
		expect(result.hasAccess).toBe(false);
		expect(result.previewBlocks).toEqual([]);
		expect(result.response?.status).toBe(503);
		expect(result.response?.headers.get("cache-control")).toBe("private, no-store");
	});

	it("reports a non-member with paywall details and no body", async () => {
		routeReturns({ decision: previewDecision });

		const result = await resolveEntryAccess({ request: browserRequest(), ...entry });

		// Only the locator: the route loads the entry and takes its title and URL itself.
		expect(sentTo("access").body).toEqual({
			locator: {
				collection: "videos",
				entryId: entry.entryId,
				slug: "morning-flow",
			},
			requestKind: "browser",
		});
		expect(result).toEqual({
			cookies: [{ name: "em_cash_reader", value: "reader-1" }],
			headers: {},
			hasAccess: false,
			isMember: false,
			rule: membershipRule,
			paywall: {
				priceUsd: 9,
				currency: "gbp",
				model: "subscription",
				previewWords: 2,
				stripeEnabled: true,
				x402Enabled: false,
				x402DisabledReason: "memberships are sold by card.",
				contentId: "videos/morning-flow",
				offers: [
					{ interval: "month", priceUsd: 9 },
					{ interval: "year", priceUsd: 90 },
				],
				trialDays: 7,
				plans: [],
			},
		});
		expect(result).not.toHaveProperty("previewBlocks");
	});

	it("reports a member", async () => {
		routeReturns({ decision: memberDecision });

		const result = await resolveEntryAccess({ request: browserRequest(), ...entry });

		expect(result).toMatchObject({ hasAccess: true, isMember: true, paywall: null });
	});

	it("never sends the theme's title or URL to the access route", async () => {
		routeReturns({ decision: memberDecision });

		await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			title: "Attacker title",
			url: "https://evil.example/elsewhere",
		});

		const body = JSON.stringify(sentTo("access").body);
		expect(body).not.toContain("Attacker title");
		expect(body).not.toContain("evil.example");
	});

	it("shows the normal gate when a Stripe return is refused or rate limited", async () => {
		invokeRouteMock.mockImplementation(async (_plugin: string, route: string) =>
			route === "checkout"
				? {
						success: false,
						error: {
							code: "RATE_LIMITED",
							message: "Too many checkout return attempts. Try again in 60 seconds.",
						},
					}
				: { success: true, data: { decision: previewDecision } },
		);

		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			stripeSessionId: "cs_test_1",
		});

		expect(result).toMatchObject({
			hasAccess: false,
			paywall: expect.objectContaining({ priceUsd: 9 }),
			checkoutError: "Too many checkout return attempts. Try again in 60 seconds.",
		});
		expect(result.redirectTo).toBeUndefined();
	});

	it("tells the reader nothing about why a return failed, beyond the rate limit", async () => {
		invokeRouteMock.mockImplementation(async (_plugin: string, route: string) =>
			route === "checkout"
				? {
						success: false,
						error: { code: "INTERNAL_ERROR", message: "No such checkout.session: cs_test_1" },
					}
				: { success: true, data: { decision: previewDecision } },
		);

		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			stripeSessionId: "cs_test_1",
		});

		expect(result.hasAccess).toBe(false);
		expect(result.checkoutError).toBe(
			"This checkout could not be confirmed just now. Reload this page to try again.",
		);
	});

	it("shows a verified preview the whole entry without consulting the gate", async () => {
		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			stripeSessionId: "cs_test_1",
			isPreview: true,
		});

		expect(invokeRouteMock).not.toHaveBeenCalled();
		expect(result).toEqual({
			cookies: [],
			headers: { "Cache-Control": "private, no-store" },
			hasAccess: true,
			isMember: false,
			rule: null,
			paywall: null,
		});
	});

	it("gates as usual when the entry is not a preview", async () => {
		invokeRouteMock.mockResolvedValue({ success: true, data: { decision: previewDecision } });

		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			isPreview: false,
		});

		expect(result.hasAccess).toBe(false);
		expect(sentTo("access").body).toBeTruthy();
	});

	it("falls through to the gate with the reason when a return signs nobody in", async () => {
		invokeRouteMock.mockImplementation(async (_plugin: string, route: string) =>
			route === "checkout"
				? {
						success: true,
						data: {
							enabled: true,
							finalized: false,
							error:
								"Your payment was received. Open this link in the browser you paid in to get access.",
						},
					}
				: { success: true, data: { decision: previewDecision } },
		);

		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			stripeSessionId: "cs_test_1",
		});

		expect(result.cookies).toEqual([{ name: "em_cash_reader", value: "reader-1" }]);
		expect(result.checkoutError).toMatch(/browser you paid in/);
		expect(result.hasAccess).toBe(false);
	});

	it("never sends a malformed session ID to the checkout route", async () => {
		routeReturns({ decision: previewDecision });

		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			stripeSessionId: "../../not-a-session",
		});

		expect(invokeRouteMock.mock.calls.some((args) => args[1] === "checkout")).toBe(false);
		expect(result).toMatchObject({ hasAccess: false, checkoutError: "This checkout link is not valid." });
	});

	it("finalises a Stripe return before checking access", async () => {
		invokeRouteMock.mockResolvedValueOnce({
			success: true,
			data: { enabled: true, finalized: true, cookies: [{ name: "em_cash_session", value: "t" }] },
		});

		const result = await resolveEntryAccess({
			request: browserRequest(),
			...entry,
			stripeSessionId: "cs_test_1",
			checkoutMode: "subscription",
		});

		expect(sentTo("checkout").body).toEqual({
			action: "finalize",
			sessionId: "cs_test_1",
			mode: "subscription",
		});
		expect(invokeRouteMock).toHaveBeenCalledOnce();
		expect(result).toMatchObject({
			redirectTo: "/videos/morning-flow",
			cookies: [{ name: "em_cash_session", value: "t" }],
			hasAccess: false,
		});
	});
});

describe("projectAccessDecision", () => {
	it("returns a ready-made 503 for programmatic requests when x402 is off", async () => {
		const result = projectAccessDecision({
			decision: previewDecision,
			requestKind: "programmatic",
			contentId: "videos/morning-flow",
		});

		expect(result.response?.status).toBe(503);
		expect(result).toMatchObject({ hasAccess: false, paywall: null, cookies: [] });
	});

	it("returns a ready-made 402 for an x402 payment requirement", async () => {
		const result = projectAccessDecision({
			decision: {
				allowed: false,
				reason: "payment_required",
				rule: { ...membershipRule, model: "per-article" },
				cookies: [],
				paymentRequired: { x402Version: 2 },
				paymentRequiredHeader: "encoded",
				message: "Payment required",
			},
			requestKind: "programmatic",
			contentId: "videos/morning-flow",
		});

		expect(result.response?.status).toBe(402);
		expect(result.response?.headers.get("payment-required")).toBe("encoded");
	});
});

describe("resolveProtectedPostRequest", () => {
	const sentinel = "AFTER_PREVIEW_SENTINEL";
	const content = createTestContent({
		content: [
			{ _type: "custom-embed", _key: "embed", payload: sentinel },
			{
				_type: "block",
				_key: "a",
				style: "normal",
				markDefs: [{ _type: "link", _key: "link", href: `https://example.com/${sentinel}` }],
				children: [{ _type: "span", _key: "a1", text: `One two three four ${sentinel}`, marks: ["link"] }],
			},
		],
	});

	it("still returns a truncated preview and never sends the body to the access route", async () => {
		routeReturns({ decision: previewDecision });

		const result = await resolveProtectedPostRequest({ request: browserRequest(), content });

		expect(JSON.stringify(sentTo("access").body)).not.toContain(sentinel);
		expect(JSON.stringify(result.previewBlocks)).not.toContain(sentinel);
		expect(result.previewBlocks.length).toBeGreaterThan(0);
		expect(result.paywall?.contentId).toBe("posts/demo-post");
	});

	it("returns the whole body once access is granted", async () => {
		routeReturns({ decision: memberDecision });

		const result = await resolveProtectedPostRequest({ request: browserRequest(), content });

		expect(result.previewBlocks).toEqual(content.content);
		expect(result.hasAccess).toBe(true);
	});

	it("returns no blocks with a programmatic response", async () => {
		routeReturns({ decision: previewDecision });

		const result = await resolveProtectedPostRequest({
			request: new Request("https://example.com/posts/demo-post", {
				headers: { accept: "application/json" },
			}),
			content,
		});

		expect(result.response?.status).toBe(503);
		expect(result.previewBlocks).toEqual([]);
	});
});

describe("finalizeCheckoutReturn", () => {
	it("does nothing without a session_id", async () => {
		const result = await finalizeCheckoutReturn({
			request: browserRequest(),
			url: "https://example.com/membership?em_cash_checkout=cancelled",
		});

		expect(result).toEqual({ finalized: false, cookies: [], redirectTo: null });
		expect(invokeRouteMock).not.toHaveBeenCalled();
	});

	it("finalises a membership return and strips the checkout parameters", async () => {
		routeReturns({
			enabled: true,
			finalized: true,
			cookies: [{ name: "em_cash_session", value: "token" }],
		});

		const result = await finalizeCheckoutReturn({
			request: browserRequest(),
			url: new URL(
				"https://example.com/membership?ref=nav&em_cash_checkout=success&em_cash_mode=subscription&session_id=cs_test_1",
			),
		});

		expect(sentTo("checkout").body).toEqual({
			action: "finalize",
			sessionId: "cs_test_1",
			mode: "subscription",
		});
		expect(result).toEqual({
			finalized: true,
			cookies: [{ name: "em_cash_session", value: "token" }],
			redirectTo: "/membership?ref=nav",
		});
	});

	it("finalises a one-off return without the subscription hint", async () => {
		routeReturns({ enabled: true, finalized: false, error: "Stripe session is not paid" });

		const result = await finalizeCheckoutReturn({
			request: browserRequest(),
			url: "https://example.com/videos/morning-flow?em_cash_checkout=success&session_id=cs_test_2",
		});

		expect(sentTo("checkout").body).toEqual({ action: "finalize", sessionId: "cs_test_2" });
		expect(result).toEqual({
			finalized: false,
			cookies: [],
			redirectTo: "/videos/morning-flow",
			error: "Stripe session is not paid",
		});
	});

	it("reports a failed route as an error instead of throwing", async () => {
		invokeRouteMock.mockResolvedValue({ success: false, error: { message: "No such session" } });

		const result = await finalizeCheckoutReturn({
			request: browserRequest(),
			url: "https://example.com/membership?session_id=cs_test_missing",
		});

		expect(result).toEqual({
			finalized: false,
			cookies: [],
			redirectTo: "/membership",
			error: "This checkout could not be confirmed just now. Reload this page to try again.",
		});
	});
});

describe("ensureReaderCookie", () => {
	it("sets a reader cookie only when the request has none", () => {
		const fresh = ensureReaderCookie(new Request("https://example.com/membership"));
		expect(fresh).toMatchObject({
			name: "em_cash_reader",
			httpOnly: true,
			sameSite: "lax",
			secure: true,
			path: "/",
		});
		expect(fresh?.value).toMatch(/^[0-9a-f-]{36}$/);

		expect(
			ensureReaderCookie(
				new Request("https://example.com/membership", {
					headers: { cookie: "em_cash_reader=reader-1" },
				}),
			),
		).toBeNull();
	});
});

describe("finalizeCheckoutReturn with a malformed session ID", () => {
	it("refuses it without calling the checkout route", async () => {
		const result = await finalizeCheckoutReturn({
			request: browserRequest(),
			url: "https://example.com/membership?em_cash_checkout=success&session_id=%3Cscript%3E",
		});

		expect(invokeRouteMock).not.toHaveBeenCalled();
		expect(result).toEqual({
			finalized: false,
			cookies: [],
			redirectTo: "/membership",
			error: "This checkout link is not valid.",
		});
	});
});

describe("stripCheckoutParams", () => {
	it("never produces a protocol-relative redirect", () => {
		expect(stripCheckoutParams("https://example.com//evil.example?session_id=x")).toBe(
			"/evil.example",
		);
	});
});

describe("membership helpers", () => {
	it("returns the membership route's answer", async () => {
		const status = {
			isMember: true,
			memberships: [
				{
					ruleId: "rule-videos",
					scopeType: "collection",
					scopeKey: "videos",
					status: "active",
					interval: "month",
					price: 9,
					currency: "gbp",
					paidThrough: "2026-12-01T00:00:00.000Z",
					cancelAtPeriodEnd: false,
				},
			],
		};
		routeReturns(status);
		const request = browserRequest();

		await expect(getMembershipStatus(request)).resolves.toEqual(status);
		expect(sentTo("membership").request).toBe(request);
		expect(coversScope(status.memberships as never, { scopeType: "content", scopeKey: "videos/a" })).toBe(
			true,
		);
	});

	it("returns the plans route's list", async () => {
		const plans = [
			{
				ruleId: "rule-site",
				scopeType: "site",
				scopeKey: "default",
				offers: [{ interval: "month", price: 9 }],
				trialDays: null,
				currency: "gbp",
			},
		];
		routeReturns({ plans });

		await expect(listMembershipPlans(browserRequest())).resolves.toEqual(plans);
	});
});

describe("checkout request builders", () => {
	it("keeps the entry payload's keys unless a return path or interval is passed", () => {
		const locator = { collection: "videos", entryId: entry.entryId, slug: "morning-flow" };

		expect(Object.keys(buildCheckoutRequest(locator)).sort()).toEqual([
			"action",
			"collection",
			"entryId",
			"slug",
		]);
		expect(buildCheckoutRequest({ ...locator, returnPath: "/membership", interval: "year" })).toEqual({
			action: "create",
			...locator,
			interval: "year",
			returnPath: "/membership",
		});
	});

	it("builds a plan payload that names only the rule, interval and return path", () => {
		expect(buildPlanCheckoutRequest({ ruleId: "rule-site", returnPath: "/membership" })).toEqual({
			action: "create",
			ruleId: "rule-site",
			returnPath: "/membership",
		});
		expect(
			Object.keys(
				buildPlanCheckoutRequest({ ruleId: "rule-site", returnPath: "/m", interval: "year" }),
			).sort(),
		).toEqual(["action", "interval", "returnPath", "ruleId"]);
	});
});
