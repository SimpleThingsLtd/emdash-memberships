import { afterEach, describe, expect, it, vi } from "vitest";

import { createTestConfig, createTestRepositories } from "../test-utils.js";
import { MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING } from "../ui/membership-emails.js";
import { buildAdminResponse } from "./admin.js";

afterEach(() => {
	vi.useRealTimers();
});

function getFieldEntries(
	response: Awaited<ReturnType<typeof buildAdminResponse>>,
) {
	return response.blocks
		.filter((block): block is Extract<(typeof response.blocks)[number], { type: "fields" }> => block.type === "fields")
		.flatMap((block) => block.fields);
}

function expectFieldsToContain(
	response: Awaited<ReturnType<typeof buildAdminResponse>>,
	entries: Array<{ label: string; value: string }>,
) {
	expect(getFieldEntries(response)).toEqual(
		expect.arrayContaining(entries.map((entry) => expect.objectContaining(entry))),
	);
}

function getFieldValuesByLabel(
	response: Awaited<ReturnType<typeof buildAdminResponse>>,
	label: string,
) {
	return getFieldEntries(response)
		.filter((entry) => entry.label === label)
		.map((entry) => entry.value);
}

describe("admin rule validation", () => {
	it("rejects duplicate rules for the same scope", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig({ demoProtectedContentIds: [] });

		await repositories.rules.create({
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

		const response = await buildAdminResponse({
			repositories,
			config,
			page: "/status",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: "0.05",
					previewWords: "200",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message: "A rule already exists for content:posts/demo-post. Edit the existing rule instead.",
		});
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Duplicate scope",
					description:
						"A saved content:posts/demo-post rule already exists (per-article at $0.01 (updated 2026-04-06T00:00:00.000Z)). Edit that rule instead of creating another one for the same scope.",
					variant: "alert",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Save status",
							value:
								"Cannot save yet. content:posts/demo-post already exists as per-article at $0.01 (updated 2026-04-06T00:00:00.000Z).",
						}),
					]),
				}),
			]),
		);
		await expect(repositories.rules.list()).resolves.toHaveLength(1);
	});

	it("rejects content-scoped day passes", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "day-pass",
					priceUsd: "0.05",
					previewWords: "200",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message:
				"Day passes must be site-wide or collection-wide so the entitlement scope stays consistent.",
		});
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Save status",
							value: "Cannot save yet. Change the day-pass scope to site or collection.",
						}),
					]),
				}),
			]),
		);
	});

	it("normalizes site rule scope keys before create validation", async () => {
		const repositories = createTestRepositories();

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "site",
					scopeKey: "posts/demo-post",
					model: "day-pass",
					priceUsd: "0.05",
					previewWords: "200",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "success",
			message: "Rule created.",
		});
		await expect(repositories.rules.list()).resolves.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					scopeType: "site",
					scopeKey: "default",
					model: "day-pass",
				}),
			]),
		);
	});

	it("rejects prices that are more precise than whole USD cents", async () => {
		const repositories = createTestRepositories();

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article",
					priceUsd: "0.009",
					previewWords: "200",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message: "Price must be in whole USD cents, for example 0.05.",
		});
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Save status",
							value: "Cannot save yet. Use whole USD cents for pricing, for example 0.05.",
						}),
					]),
				}),
			]),
		);
		await expect(repositories.rules.list()).resolves.toHaveLength(0);
	});

	it("requires metered rule window settings", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "collection",
					scopeKey: "posts",
					model: "metered-free",
					priceUsd: "0.05",
					previewWords: "200",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message: "Free count is required for metered rules.",
		});
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Save status",
							value: "Cannot save yet. Add free count and window days for the meter.",
						}),
					]),
				}),
			]),
		);
	});

	it("clears edit mode when the clear-form action is triggered", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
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

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "new_rule",
				value: created.id,
			},
		});

		expect(response.toast).toMatchObject({
			type: "info",
			message: "Rule form cleared.",
		});
		expect(
			response.blocks.some(
				(block) =>
					block.type === "banner" &&
					"title" in block &&
					block.title === "Editing rule",
			),
		).toBe(false);
	});

	it("loads a saved rule into edit mode from an admin deep link", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.03,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: `/status?edit_rule=${encodeURIComponent(created.id)}`,
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "section",
					text: "Draft access update",
				}),
				expect.objectContaining({
					type: "banner",
					title: "Editing rule",
					description: expect.stringContaining("posts/demo-post"),
				}),
				expect.objectContaining({
					type: "form",
					fields: expect.arrayContaining([
						expect.objectContaining({
							action_id: "scopeType",
							initial_value: "content",
						}),
						expect.objectContaining({
							action_id: "scopeKey",
							initial_value: "posts/demo-post",
						}),
						expect.objectContaining({
							action_id: "priceUsd",
							initial_value: "0.03",
						}),
					]),
				}),
			]),
		);
	});

	it("prefills a draft rule from admin deep-link query params", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?draft_scopeType=content&draft_scopeKey=posts%2Flaunch-notes&draft_model=day-pass&draft_priceUsd=0.09&draft_previewWords=220",
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Invalid rule shape",
					description:
						"Invalid combination. Day passes must target the site or a collection, not a single article.",
				}),
				expect.objectContaining({
					type: "form",
					fields: expect.arrayContaining([
						expect.objectContaining({
							action_id: "scopeType",
							initial_value: "content",
						}),
						expect.objectContaining({
							action_id: "scopeKey",
							initial_value: "posts/launch-notes",
						}),
						expect.objectContaining({
							action_id: "model",
							initial_value: "day-pass",
						}),
						expect.objectContaining({
							action_id: "priceUsd",
							initial_value: "0.09",
						}),
					]),
				}),
			]),
		);
	});

	it("loads a collection metered template into the rule form", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				demoProtectedContentIds: ["stories/launch-notes"],
				defaultPriceUsd: 0.07,
				defaultPreviewWords: 220,
				defaultFreeCount: 5,
				defaultWindowDays: 14,
				creatorWallet: null,
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "collection-metered",
			},
		});

		expect(response.toast).toMatchObject({
			type: "info",
			message: "Loaded the metered collection preset.",
		});
		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "collection",
				}),
				expect.objectContaining({
					action_id: "scopeKey",
					initial_value: "stories",
					placeholder: "stories",
				}),
				expect.objectContaining({
					action_id: "model",
					initial_value: "metered-free",
				}),
				expect.objectContaining({
					action_id: "priceUsd",
					initial_value: "0.07",
				}),
				expect.objectContaining({
					action_id: "previewWords",
					initial_value: 220,
				}),
				expect.objectContaining({
					action_id: "freeCount",
					initial_value: 5,
				}),
				expect.objectContaining({
					action_id: "windowDays",
					initial_value: 14,
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "Access plan",
				value: "Metered collection",
			},
			{
				label: "Applies to",
				value:
					"Collection-wide. Start with stories to cover that collection unless an entry, tag or category rule overrides it.",
			},
			{
				label: "Reader outcome",
				value: "Free 5 reads every 14 days before payment is required.",
			},
			{
				label: "Card checkout",
				value: "Unavailable until STRIPE_SECRET_KEY is configured.",
			},
			{
				label: "x402 replay",
				value: "Unavailable until EM_CASH_CREATOR_WALLET is configured.",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: missing · X402_FACILITATOR_URL: ready · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
			},
			{
				label: "Verification sequence",
				value:
					"1. Save the rule. 2. Add EM_CASH_CREATOR_WALLET. 3. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY and confirm entitlement persistence. If localhost is unavailable, rerun the x402 smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.",
			},
			{
				label: "Next runnable command",
				value:
					"Blocked on runtime x402 setup. Add EM_CASH_CREATOR_WALLET, then run EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402 locally or with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.",
			},
		]);
	});

	it("loads a site day-pass template into the rule form", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				demoProtectedContentIds: ["stories/launch-notes"],
				defaultPriceUsd: 0.09,
				defaultPreviewWords: 180,
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				creatorWallet: "0x2222222222222222222222222222222222222222",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "site-day-pass",
			},
		});

		expect(response.toast).toMatchObject({
			type: "info",
			message: "Loaded the site pass preset.",
		});
		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "site",
				}),
				expect.objectContaining({
					action_id: "scopeKey",
					initial_value: "default",
					placeholder: "default",
				}),
				expect.objectContaining({
					action_id: "model",
					initial_value: "day-pass",
				}),
				expect.objectContaining({
					action_id: "priceUsd",
					initial_value: "0.09",
				}),
				expect.objectContaining({
					action_id: "previewWords",
					initial_value: 180,
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "Access plan",
				value: "Site pass",
			},
			{
				label: "Applies to",
				value:
					'Site-wide fallback. Readers use this only when no collection or article rule overrides the "default" scope.',
			},
			{
				label: "Custom target",
				value:
					'The site-wide shortcut is the common case. If you edit manually, keep Target name as "default".',
			},
			{
				label: "Reader outcome",
				value: "Unlocks the matched site or collection for 24 hours after payment.",
			},
			{
				label: "Card checkout",
				value: "Supported, with verified webhook completion enabled.",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: set · X402_FACILITATOR_URL: ready · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
			},
			{
				label: "Launch readiness",
				value:
					"Needs a live STRIPE_SECRET_KEY for production card checkout, a live https PUBLIC_SITE_URL instead of localhost for Stripe verification, a production x402 settlement network instead of Base Sepolia.",
			},
			{
				label: "Next verification step",
				value:
					"Replace PUBLIC_SITE_URL localhost with the live https domain before verifying Stripe Checkout.",
			},
			{
				label: "Verification sequence",
				value:
					"1. Save the rule. 2. Fix PUBLIC_SITE_URL for a live https origin. 3. Run pnpm smoke:stripe to create a Checkout Session, complete the hosted payment, then rerun it with the paid session id. If localhost is unavailable, rerun the same Stripe smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL. 4. Deliver a signed checkout.session.completed webhook and confirm /_emdash/api/plugins/em-cash/stripe-webhook returns 200. 5. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY and confirm entitlement persistence. If localhost is unavailable, rerun the x402 smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.",
			},
			{
				label: "Next runnable command",
				value:
					"Next: EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402. If localhost is unavailable, set EM_CASH_SMOKE_URL to a reachable deployed post URL before rerunning pnpm smoke:x402.",
			},
		]);
	});

	it("shows scope shortcut actions for the active draft scope", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				demoProtectedContentIds: ["stories/launch-notes", "posts/demo-post"],
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "collection-metered",
			},
		});

	expect(response.blocks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: "actions",
				elements: expect.arrayContaining([
					expect.objectContaining({
						action_id: "apply_rule_scope_shortcut",
						label: "Apply to article: stories/launch-notes",
					}),
					expect.objectContaining({
						action_id: "apply_rule_scope_shortcut",
						label: "Apply to collection: stories",
					}),
					expect.objectContaining({
						action_id: "apply_rule_scope_shortcut",
						label: "Apply site-wide",
					}),
				]),
			}),
		]),
	);
	});

	it("loads a scope shortcut while preserving the rest of the draft", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				demoProtectedContentIds: ["stories/launch-notes", "posts/demo-post"],
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "apply_rule_scope_shortcut",
				value: JSON.stringify({
					scopeType: "content",
					scopeKey: "stories/launch-notes",
					model: "per-article-expiring",
					priceUsd: 0.07,
					previewWords: 220,
					ttlHours: 12,
				}),
			},
		});

		expect(response.toast).toMatchObject({
			type: "info",
			message: "Draft now applies to stories/launch-notes.",
		});

		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "content",
				}),
				expect.objectContaining({
					action_id: "scopeKey",
					initial_value: "stories/launch-notes",
				}),
				expect.objectContaining({
					action_id: "model",
					initial_value: "per-article-expiring",
				}),
				expect.objectContaining({
					action_id: "priceUsd",
					initial_value: "0.07",
				}),
				expect.objectContaining({
					action_id: "previewWords",
					initial_value: 220,
				}),
				expect.objectContaining({
					action_id: "ttlHours",
					initial_value: 12,
				}),
			]),
		);
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Access plan",
							value: "Timed article unlock",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Applies to",
							value:
								"One article. Start with stories/launch-notes to target that protected entry directly.",
						}),
					]),
				}),
			]),
		);
	});

	it("shows a fallback content scope shortcut on a blank draft with no saved suggestions", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
		});

	expect(response.blocks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: "actions",
				elements: expect.arrayContaining([
					expect.objectContaining({
						action_id: "apply_rule_scope_shortcut",
						label: "Apply to article: posts/building-for-the-long-term",
					}),
				]),
			}),
		]),
	);
	});

	it("shows a fallback collection scope shortcut when no demo or saved collections exist", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "collection-metered",
			},
		});

	expect(response.blocks).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				type: "actions",
				elements: expect.arrayContaining([
					expect.objectContaining({
						action_id: "apply_rule_scope_shortcut",
						label: "Apply to collection: posts",
					}),
				]),
			}),
		]),
	);
	});

	it("shows the exact next smoke commands when both rails are live-ready", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "https://facilitator.example.com",
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
				expect.objectContaining({
					label: "Next runnable command",
					value:
						"Priority 1: EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:x402. Priority 2: pnpm smoke:stripe, then EM_CASH_STRIPE_SESSION_ID=<paid-session-id> pnpm smoke:stripe after Checkout payment. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:stripe.",
					}),
				]),
			}),
			]),
		);
	});

	it("keeps Stripe as the next runnable command when checkout is ready but x402 is not configured", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: null,
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Next runnable command",
							value:
								"Next: pnpm smoke:stripe, then EM_CASH_STRIPE_SESSION_ID=<paid-session-id> pnpm smoke:stripe after completing the hosted Checkout payment. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:stripe.",
						}),
						expect.objectContaining({
							label: "Next verification step",
							value:
								"Complete a live Stripe Checkout and confirm the webhook returns 200, then add EM_CASH_CREATOR_WALLET if you also want x402 replay coverage.",
						}),
					]),
				}),
			]),
		);
	});

	it("hides day-pass from content-scoped model choices on a fresh draft", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
		});

		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "content",
				}),
				expect.objectContaining({
					action_id: "model",
					initial_value: "per-article",
					options: [
						{ label: "Per article", value: "per-article" },
						{ label: "Expiring article", value: "per-article-expiring" },
						{ label: "Metered free", value: "metered-free" },
						{ label: "Membership", value: "subscription" },
					],
				}),
			]),
		);
	});

	it("shows actionable scope guidance on a fresh blank content draft", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Current draft",
					description: expect.stringContaining("posts/demo-post"),
				}),
			]),
		);
		expect(getFieldValuesByLabel(response, "Applies to")).toEqual(
			expect.arrayContaining([
				expect.stringContaining("posts/building-for-the-long-term"),
			]),
		);
		expect(getFieldValuesByLabel(response, "Custom target")).toEqual(
			expect.arrayContaining([
				expect.stringContaining("Change Target name only when you need a different article"),
			]),
		);
		expect(getFieldValuesByLabel(response, "Save status")).toEqual(
			expect.arrayContaining([
				"Cannot save yet. Add collection/slug, for example posts/demo-post.",
			]),
		);
	});

	it("shows expiring rule settings directly in the draft summary before save", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?draft_scopeType=content&draft_scopeKey=posts%2Flaunch-notes&draft_model=per-article-expiring&draft_priceUsd=0.09&draft_previewWords=220&draft_ttlHours=48",
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Current draft",
					description:
						"Timed article unlock at $0.09 for posts/launch-notes. Unlocks a single article for 48 hours after payment. Save to create this plan.",
				}),
			]),
		);
		expectFieldsToContain(response, [{ label: "TTL", value: "48h" }]);
	});

	it("shows metered rule settings directly in the draft summary before save", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?draft_scopeType=collection&draft_scopeKey=posts&draft_model=metered-free&draft_priceUsd=0.09&draft_previewWords=220&draft_freeCount=3&draft_windowDays=14",
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Current draft",
					description:
						"Metered collection at $0.09 for the posts collection. Free 3 reads every 14 days before payment is required. Save to create this plan.",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{ label: "Free count", value: "3" },
			{ label: "Window", value: "14 days" },
		]);
	});

	it("filters the saved rules list from query params while keeping count-aware filter options", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 200,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T01:00:00.000Z",
			updatedAt: "2026-04-06T01:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?rule_scope=collection&rule_model=day-pass",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: expect.stringContaining("Showing 1"),
				}),
				expect.objectContaining({
					type: "section",
					text: "Collection pass · posts",
				}),
			]),
		);
		expect(response.blocks).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "section",
					text: "Article unlock · posts/demo-post",
				}),
			]),
		);

		const filterForm = response.blocks.find(
			(block) =>
				block.type === "form" && "block_id" in block && block.block_id === "rule-filter-form",
		);
		expect(filterForm && "fields" in filterForm ? filterForm.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "collection",
					options: [
						{ label: "All scopes", value: "all" },
						{ label: "Content (1 rule)", value: "content" },
						{ label: "Collection (1 rule)", value: "collection" },
					],
				}),
				expect.objectContaining({
					action_id: "model",
					initial_value: "day-pass",
					options: [
						{ label: "All models", value: "all" },
						{ label: "Per article (1 rule)", value: "per-article" },
						{ label: "Day pass (1 rule)", value: "day-pass" },
					],
				}),
			]),
		);
	});

	it("applies submitted rule filters and preserves zero-result selections", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "site",
			scopeKey: "default",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T01:00:00.000Z",
			updatedAt: "2026-04-06T01:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: "rule_filters",
				values: {
					scopeType: "content",
					model: "metered-free",
				},
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: "Showing 0 rules matching content scope + metered free filters out of 1 rule total.",
				}),
				expect.objectContaining({
					type: "context",
					text: "No saved rules match the current scope/model filters. Adjust the filters or clear them to review the full precedence stack.",
				}),
			]),
		);

		const filterForm = response.blocks.find(
			(block) =>
				block.type === "form" && "block_id" in block && block.block_id === "rule-filter-form",
		);
		expect(filterForm && "fields" in filterForm ? filterForm.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "content",
					options: expect.arrayContaining([
						{ label: "Content (0 rules)", value: "content" },
					]),
				}),
				expect.objectContaining({
					action_id: "model",
					initial_value: "metered-free",
					options: expect.arrayContaining([
						{ label: "Metered free (0 rules)", value: "metered-free" },
					]),
				}),
			]),
		);
		expect(response.toast).toBeUndefined();
	});

	it("shows quick rule-filter presets when filters are active", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 200,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T01:00:00.000Z",
			updatedAt: "2026-04-06T01:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?rule_scope=collection&rule_model=day-pass",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							label: "Show all scopes",
							action_id: "rule_filter_preset",
						}),
						expect.objectContaining({
							label: "Show all models",
							action_id: "rule_filter_preset",
						}),
						expect.objectContaining({
							label: "Try Content",
							action_id: "rule_filter_preset",
						}),
						expect.objectContaining({
							label: "Try Per article",
							action_id: "rule_filter_preset",
						}),
						expect.objectContaining({
							label: "Reset filters",
							action_id: "rule_filter_preset",
							style: "primary",
						}),
					]),
				}),
			]),
		);
	});

	it("resets rule filters from preset actions", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "site",
			scopeKey: "default",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T01:00:00.000Z",
			updatedAt: "2026-04-06T01:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?rule_scope=content&rule_model=metered-free",
			interaction: {
				type: "block_action",
				action_id: "rule_filter_preset",
				value: JSON.stringify({
					scopeType: "all",
					model: "all",
				}),
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: expect.stringContaining("Showing all 1 rule"),
				}),
				expect.objectContaining({
					type: "section",
					text: "Site pass · site-wide",
				}),
			]),
		);
		expect(response.blocks).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text: "No saved rules match the current scope/model filters. Adjust the filters or clear them to review the full precedence stack.",
				}),
			]),
		);
	});

	it("shows reusable plan groups for repeated saved pricing plans", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/second-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "stories",
			model: "metered-free",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 220,
			ttlHours: null,
			freeCount: 3,
			windowDays: 30,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "section",
					text: "Reusable plan groups",
				}),
				expect.objectContaining({
					type: "section",
					text: "Article unlock",
					accessory: expect.objectContaining({
						action_id: "load_saved_plan",
						label: "Copy into draft",
					}),
				}),
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							action_id: "apply_rule_scope_shortcut",
							label: "Apply to article: posts/demo-post",
						}),
						expect.objectContaining({
							action_id: "apply_rule_scope_shortcut",
							label: "Apply to collection: posts",
						}),
						expect.objectContaining({
							action_id: "apply_rule_scope_shortcut",
							label: "Apply site-wide",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Used in",
							value:
								"Used in 2 places: article posts/demo-post, article posts/second-post.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "section",
					text: "Metered collection",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Used in",
							value: "Used once: collection stories.",
						}),
					]),
				}),
			]),
		);
		const titledBlocks = response.blocks
			.filter(
				(
					block,
				): block is Extract<
					(typeof response.blocks)[number],
					{ type: "header" | "section"; text: string }
				> =>
					(block.type === "header" || block.type === "section") &&
					"text" in block &&
					typeof block.text === "string",
			)
			.map((block) => block.text);
		expect(titledBlocks.indexOf("Reusable plan groups")).toBeGreaterThan(-1);
		expect(titledBlocks.indexOf("Draft access plan")).toBeGreaterThan(-1);
		expect(titledBlocks.indexOf("Reusable plan groups")).toBeLessThan(
			titledBlocks.indexOf("Draft access plan"),
		);
	});

	it("filters reusable plan groups to the active scope and model filters", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "metered-free",
			priceUsd: 0.08,
			previewMode: "truncate",
			previewWords: 240,
			ttlHours: null,
			freeCount: 4,
			windowDays: 14,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?rule_scope=collection&rule_model=metered-free",
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "section",
					text: "Reusable plan groups",
				}),
				expect.objectContaining({
					type: "context",
					text:
						"These plan starters match the current scope/model filters. Copy a plan into the draft, then point it at the article, collection, or site you want to monetise.",
				}),
				expect.objectContaining({
					type: "section",
					text: "Metered collection",
				}),
			]),
		);
		expect(response.blocks).not.toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "section",
					text: "Article unlock",
				}),
			]),
		);
	});

	it("keeps day-pass shortcuts focused on collection and site targets", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: ["stories/launch-notes"] }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "site-day-pass",
			},
		});

		const draftShortcutBlock = response.blocks.find(
			(block, index) =>
				block.type === "actions" &&
				response.blocks[index - 1]?.type === "context" &&
				response.blocks[index - 1]?.text ===
					"Then choose where this draft should apply. These shortcuts update the target without changing the rest of the draft.",
		);

		expect(draftShortcutBlock).toMatchObject({
			type: "actions",
			elements: expect.arrayContaining([
				expect.objectContaining({
					action_id: "apply_rule_scope_shortcut",
					label: "Apply to collection: stories",
				}),
				expect.objectContaining({
					action_id: "apply_rule_scope_shortcut",
					label: "Apply site-wide",
				}),
			]),
		});
		expect(
			(draftShortcutBlock && "elements" in draftShortcutBlock ? draftShortcutBlock.elements : []).some(
				(element) =>
					element.action_id === "apply_rule_scope_shortcut" &&
					element.label === "Apply to article: stories/launch-notes",
			),
		).toBe(false);
	});

	it("copies a saved plan into the draft without entering edit mode", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "metered-free",
			priceUsd: 0.08,
			previewMode: "truncate",
			previewWords: 240,
			ttlHours: null,
			freeCount: 4,
			windowDays: 14,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_saved_plan",
				value: created.id,
			},
		});

		expect(response.toast).toMatchObject({
			type: "info",
			message:
				"Saved plan copied into the draft. Change the target or use Edit if you meant to update the existing rule.",
		});
		expect(
			response.blocks.some(
				(block) =>
					block.type === "banner" &&
					"title" in block &&
					block.title === "Editing rule",
			),
		).toBe(false);
		expectFieldsToContain(response, [
			{
				label: "Access plan",
				value: "Metered collection",
			},
			{
				label: "Reader outcome",
				value: "Free 4 reads every 14 days before payment is required.",
			},
			{
				label: "Save status",
				value:
					"Cannot save yet. collection:posts already exists as metered-free at $0.08 (updated 2026-04-06T00:00:00.000Z).",
			},
		]);
		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "scopeType",
					initial_value: "collection",
				}),
				expect.objectContaining({
					action_id: "scopeKey",
					initial_value: "posts",
				}),
				expect.objectContaining({
					action_id: "priceUsd",
					initial_value: "0.08",
				}),
				expect.objectContaining({
					action_id: "previewWords",
					initial_value: 240,
				}),
				expect.objectContaining({
					action_id: "freeCount",
					initial_value: 4,
				}),
				expect.objectContaining({
					action_id: "windowDays",
					initial_value: 14,
				}),
			]),
		);
	});

	it("gives each saved access plan a direct copy-into-draft action while keeping edit available", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status",
			interaction: {
				type: "page_load",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text:
						"Saved access plans stay in precedence order. Copy one into the draft when you want to reuse it somewhere else, or use Edit to change the existing saved rule.",
				}),
				expect.objectContaining({
					type: "section",
					text: "Article unlock · posts/demo-post",
					accessory: expect.objectContaining({
						action_id: "load_saved_plan",
						label: "Copy into draft",
						value: created.id,
					}),
				}),
				expect.objectContaining({
					type: "actions",
					elements: expect.arrayContaining([
						expect.objectContaining({
							action_id: "edit_rule",
							label: "Edit",
							value: created.id,
						}),
						expect.objectContaining({
							action_id: "delete_rule",
							label: "Delete",
							value: created.id,
						}),
					]),
				}),
			]),
		);
	});

	it("keeps a legacy content day-pass visible while marking it invalid during edit", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "day-pass",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 200,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "edit_rule",
				value: created.id,
			},
		});

		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "model",
					initial_value: "day-pass",
					options: [
						{ label: "Per article", value: "per-article" },
						{ label: "Expiring article", value: "per-article-expiring" },
						{ label: "Metered free", value: "metered-free" },
						{ label: "Membership", value: "subscription" },
						{
							label: "Day pass (invalid for content scope)",
							value: "day-pass",
						},
					],
				}),
			]),
		);
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Invalid rule shape",
					description:
						"Invalid combination. Day passes must target the site or a collection, not a single article.",
				}),
			]),
		);
	});

	it("rejects unknown rule templates", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "unknown-template",
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message: "That rule template could not be loaded.",
		});
	});

	it("preserves submitted values while showing validation errors", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "metered-free",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: 3,
			windowDays: 30,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: `save_rule:${created.id}`,
				values: {
					scopeType: "collection",
					scopeKey: "posts",
					model: "metered-free",
					priceUsd: "0.07",
					previewWords: "275",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message: "Free count is required for metered rules.",
		});
		expect(
			response.blocks.some(
				(block) =>
					block.type === "banner" &&
					"title" in block &&
					block.title === "Editing rule",
			),
		).toBe(true);
		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					action_id: "priceUsd",
					initial_value: "0.07",
				}),
				expect.objectContaining({
					action_id: "previewWords",
					initial_value: 275,
				}),
			]),
		);
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Reader outcome",
							value:
								"Requires free count and window days before the metered reader experience is complete.",
						}),
						expect.objectContaining({
							label: "Save status",
							value: "Cannot save yet. Add free count and window days for the meter.",
						}),
					]),
				}),
			]),
		);
	});

	it("normalizes site rule scope keys when switching an existing rule to site scope", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 200,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: `save_rule:${created.id}`,
				values: {
					scopeType: "site",
					scopeKey: "posts/demo-post",
					model: "day-pass",
					priceUsd: "0.07",
					previewWords: "275",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "success",
			message: "Rule updated.",
		});
		await expect(repositories.rules.get(created.id)).resolves.toMatchObject({
			scopeType: "site",
			scopeKey: "default",
			model: "day-pass",
			priceUsd: 0.07,
			previewWords: 275,
		});
	});

	it("shows missing TTL guidance instead of falling back to the saved expiring value", async () => {
		const repositories = createTestRepositories();
		const created = await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article-expiring",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 200,
			ttlHours: 24,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({ demoProtectedContentIds: [] }),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: `save_rule:${created.id}`,
				values: {
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "per-article-expiring",
					priceUsd: "0.07",
					previewWords: "275",
					ttlHours: "",
				},
			},
		});

		expect(response.toast).toMatchObject({
			type: "error",
			message: "TTL hours is required for expiring article rules.",
		});
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Reader outcome",
							value: "Requires TTL hours before the expiring unlock window can be saved.",
						}),
						expect.objectContaining({
							label: "Save status",
							value: "Cannot save yet. Add TTL hours for the expiring unlock window.",
						}),
					]),
				}),
			]),
		);
	});

	it("shows verified webhook guidance when Stripe is configured", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				demoProtectedContentIds: ["posts/demo-post"],
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expectFieldsToContain(response, [
			{
				label: "Card checkout",
				value: "Supported, with verified webhook completion enabled.",
			},
			{
				label: "Stripe prerequisites",
				value:
					"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: ready · STRIPE_WEBHOOK_SECRET: set",
			},
			{
				label: "x402 replay",
				value: "Enabled for programmatic x402 payment-required replays.",
			},
			{
				label: "Launch readiness",
				value:
					"Needs a live STRIPE_SECRET_KEY for production card checkout, a production x402 settlement network instead of Base Sepolia.",
			},
			{
				label: "Next verification step",
				value:
					"Verify both rails: complete a live Stripe Checkout, confirm the webhook returns 200, then run pnpm smoke:x402 with a payer key.",
			},
			{
				label: "Verification sequence",
				value:
					"1. Save the rule. 2. Run pnpm smoke:stripe to create a Checkout Session, complete the hosted payment, then rerun it with the paid session id. If localhost is unavailable, rerun the same Stripe smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL. 3. Deliver a signed checkout.session.completed webhook and confirm /_emdash/api/plugins/em-cash/stripe-webhook returns 200. 4. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY and confirm entitlement persistence. If localhost is unavailable, rerun the x402 smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.",
			},
		]);
	});

	it("guides operators away from content-scoped day passes before submit", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				creatorWallet: "0x2222222222222222222222222222222222222222",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "content",
					scopeKey: "posts/demo-post",
					model: "day-pass",
					priceUsd: "0.05",
					previewWords: "200",
				},
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Invalid rule shape",
					description:
						"Invalid combination. Day passes must target the site or a collection, not a single article.",
					variant: "alert",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "Save status",
				value: "Cannot save yet. Change the day-pass scope to site or collection.",
			},
			{
				label: "Next verification step",
				value:
					"Change the scope to site or collection, then reload the draft before verifying a payment flow.",
			},
		]);
	});

	it("surfaces launch blockers as a draft banner when live rails are not configured", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: null,
				publicSiteUrl: null,
				creatorWallet: null,
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Live verification blocked",
					description:
						"Needs a live STRIPE_SECRET_KEY for production card checkout, PUBLIC_SITE_URL for canonical Stripe redirects, STRIPE_WEBHOOK_SECRET for verified webhook completion, EM_CASH_CREATOR_WALLET for x402 replay. Set PUBLIC_SITE_URL before verifying Stripe so success and cancel redirects stay on the intended domain.",
					variant: "default",
				}),
			]),
		);
	});

	it("surfaces a runnable smoke command banner when the active draft can be verified", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Smoke verification ready",
					description:
						"Priority 1: EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:x402. Priority 2: pnpm smoke:stripe, then EM_CASH_STRIPE_SESSION_ID=<paid-session-id> pnpm smoke:stripe after Checkout payment. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:stripe.",
					variant: "default",
				}),
			]),
		);
	});

	it("shows x402-only guidance for metered rules when no wallet is configured", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				creatorWallet: null,
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "collection-metered",
			},
		});

		expectFieldsToContain(response, [
			{
				label: "Launch readiness",
				value:
					"Not launch-ready. Needs EM_CASH_CREATOR_WALLET for x402 replay; Stripe Checkout does not support this rule model in v1.",
			},
			{
				label: "Next verification step",
				value:
					"Add EM_CASH_CREATOR_WALLET and a local payer key, then run pnpm smoke:x402 because this rule model has no Stripe Checkout path in v1.",
			},
		]);
	});

	it("shows a top-level rail readiness checklist when secrets are missing", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: null,
				stripeWebhookSecret: null,
				publicSiteUrl: null,
				creatorWallet: null,
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "section",
					text: "Rail readiness",
				}),
				expect.objectContaining({
					type: "section",
					text: "Verification queue",
				}),
				expect.objectContaining({
					type: "section",
					text: "Secret checklist",
				}),
				expect.objectContaining({
					type: "section",
					text: "Production hardening",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "x402 paid replay",
							value:
								"Blocked. Add EM_CASH_CREATOR_WALLET to expose x402 payment requirements, then supply EM_CASH_X402_PAYER_PRIVATE_KEY locally for paid replay.",
						}),
						expect.objectContaining({
							label: "Stripe Checkout",
							value:
								"Blocked. Add STRIPE_SECRET_KEY to enable card checkout for per-article and day-pass rules.",
						}),
						expect.objectContaining({
							label: "Stripe webhook",
							value:
								"Blocked. Stripe webhooks stay disabled until STRIPE_SECRET_KEY is configured.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "1. x402 paid replay",
							value:
								"Blocked on EM_CASH_CREATOR_WALLET. After that, set EM_CASH_X402_PAYER_PRIVATE_KEY locally and run pnpm smoke:x402 to confirm the paid replay settles an entitlement.",
						}),
						expect.objectContaining({
							label: "2. Stripe Checkout",
							value:
								"Blocked on STRIPE_SECRET_KEY. Add it before attempting any live card checkout.",
						}),
						expect.objectContaining({
							label: "3. Stripe webhook",
							value:
								"Blocked on STRIPE_SECRET_KEY. Stripe webhooks stay disabled until card checkout is configured.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "EM_CASH_CREATOR_WALLET",
							value:
								"Missing. Add it as a runtime secret before any live x402 paid replay.",
						}),
						expect.objectContaining({
							label: "EM_CASH_X402_PAYER_PRIVATE_KEY",
							value:
								"Missing locally. Keep it out of deployed runtime secrets and add it only when you need pnpm smoke:x402 paid replay verification.",
						}),
						expect.objectContaining({
							label: "STRIPE_SECRET_KEY",
							value:
								"Missing. Add it as a runtime secret before any live card checkout.",
						}),
						expect.objectContaining({
							label: "STRIPE_WEBHOOK_SECRET",
							value:
								"Missing. Add it as a runtime secret before relying on Stripe-Signature verification.",
						}),
						expect.objectContaining({
							label: "PUBLIC_SITE_URL",
							value:
								"Missing. Set the canonical https origin before production Stripe verification.",
						}),
						expect.objectContaining({
							label: "X402_FACILITATOR_URL",
							value:
								"Ready. x402 verification points at a production-safe https facilitator.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Runtime secrets",
							value:
								"Missing EM_CASH_CREATOR_WALLET, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET.",
						}),
						expect.objectContaining({
							label: "Local verification",
							value:
								"Stripe blocked on STRIPE_SECRET_KEY. x402 blocked on EM_CASH_CREATOR_WALLET.",
						}),
						expect.objectContaining({
							label: "Stripe mode",
							value: "Missing. Add a Stripe secret key before any card checkout.",
						}),
						expect.objectContaining({
							label: "Settlement network",
							value:
								"Base Sepolia test network. Good for smoke coverage, not production x402 settlement.",
						}),
						expect.objectContaining({
							label: "Canonical URLs",
							value: "Needs PUBLIC_SITE_URL missing.",
						}),
						expect.objectContaining({
							label: "Live blockers",
							value:
								"EM_CASH_CREATOR_WALLET missing · x402 settlement still on Base Sepolia · STRIPE_SECRET_KEY missing · STRIPE_WEBHOOK_SECRET missing · PUBLIC_SITE_URL missing",
						}),
						expect.objectContaining({
							label: "Immediate priority",
							value:
								"Blocked on EM_CASH_CREATOR_WALLET. After that, set EM_CASH_X402_PAYER_PRIVATE_KEY locally and run pnpm smoke:x402 to confirm the paid replay settles an entitlement.",
						}),
					]),
				}),
			]),
		);
	});

	it("warns when Stripe is enabled without a canonical public site URL", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: null,
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL is missing. Stripe Checkout stays blocked for non-local requests until you set a canonical https site URL for success and cancel redirects.",
					variant: "alert",
				}),
			]),
		);
	});

	it("warns when Stripe is enabled with a localhost public site URL", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "http://localhost:4321",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL still points at localhost. Set it to your live https domain before production Stripe verification so Checkout redirects and cookies return to the deploy readers actually use.",
					variant: "alert",
				}),
			]),
		);
	});

	it("warns when payment rails are configured against non-production targets", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				creatorWallet: "0x2222222222222222222222222222222222222222",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"STRIPE_SECRET_KEY is using Stripe test mode. Keep it for local verification, but switch to a live key (sk_live_ or rk_live_) before claiming production card readiness.",
					variant: "alert",
				}),
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"EmDash Memberships is still targeting Base Sepolia (eip155:84532). Keep it for smoke coverage, but move x402 settlement to a production network before launch.",
					variant: "alert",
				}),
			]),
		);
	});

	it("treats an invalid x402 network id as blocked across operator surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402Network: "base-sepolia",
				publicSiteUrl: "https://pay.example.com",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"EM_CASH_X402_NETWORK is invalid (base-sepolia). Use eip155:<chainId> before running x402 verification.",
					variant: "alert",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Settlement network",
							value:
								"Invalid network id (base-sepolia). Use eip155:<chainId> before attempting x402 verification.",
						}),
						expect.objectContaining({
							label: "Live blockers",
							value:
								"EM_CASH_X402_NETWORK invalid · STRIPE_SECRET_KEY missing · STRIPE_WEBHOOK_SECRET missing",
						}),
						expect.objectContaining({
							label: "Immediate priority",
							value:
								"Blocked on a valid EM_CASH_X402_NETWORK. Use eip155:<chainId> before claiming x402 readiness.",
						}),
					]),
				}),
			]),
		);
	});

	it("warns when STRIPE_WEBHOOK_SECRET does not look like a Stripe signing secret", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "not-a-whsec-secret",
				publicSiteUrl: "https://pay.example.com",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"STRIPE_WEBHOOK_SECRET does not look like a Stripe signing secret. Use the exact `whsec_...` value from the Stripe Dashboard before relying on webhook verification.",
					variant: "alert",
				}),
			]),
		);
	});

	it("treats an invalid STRIPE_SECRET_KEY prefix as disabled across operator surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "pk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
				x402Network: "eip155:8453",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"STRIPE_SECRET_KEY does not use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix. Stripe Checkout and webhook verification stay disabled until it is replaced with a valid key.",
					variant: "alert",
				}),
			]),
		);
		expect(getFieldValuesByLabel(response, "Card checkout")).toContain(
			"Unavailable until STRIPE_SECRET_KEY uses an sk_test_, sk_live_, rk_test_ or rk_live_ prefix.",
		);
		expect(getFieldValuesByLabel(response, "Stripe Checkout")).toContain(
			"Blocked. STRIPE_SECRET_KEY must use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix before Stripe Checkout can run.",
		);
		expect(getFieldValuesByLabel(response, "Stripe webhook")).toContain(
			"Blocked. STRIPE_SECRET_KEY must use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix before Stripe webhook verification can run.",
		);
		expect(getFieldValuesByLabel(response, "2. Stripe Checkout")).toContain(
			"Blocked on a valid STRIPE_SECRET_KEY. Replace it with an sk_test_, sk_live_, rk_test_ or rk_live_ key before attempting Stripe Checkout.",
		);
		expect(getFieldValuesByLabel(response, "Runtime secrets")).toContain(
			"Invalid STRIPE_SECRET_KEY format.",
		);
		expect(getFieldValuesByLabel(response, "Local verification")).toContain(
			"Stripe blocked on a valid STRIPE_SECRET_KEY. x402 ready for local paid replay.",
		);
		expect(getFieldValuesByLabel(response, "Live blockers")).toContain(
			"STRIPE_SECRET_KEY invalid",
		);
	});

	it("warns when x402 verification still points at a localhost facilitator", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "http://localhost:4021/facilitator",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"X402_FACILITATOR_URL still points at localhost. Set it to the live https facilitator before production x402 verification so paid replays hit the real settlement service.",
					variant: "alert",
				}),
			]),
		);
	});

	it("shows a top-level rail readiness checklist when both rails are ready", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "x402 paid replay",
							value:
								"Runtime-ready, but local replay is blocked. Set EM_CASH_X402_PAYER_PRIVATE_KEY in this process before running pnpm smoke:x402.",
						}),
						expect.objectContaining({
							label: "Stripe Checkout",
							value:
								"Ready. Run pnpm smoke:stripe to create a Checkout Session, then rerun it with the paid session id to confirm the verified webhook returns 200.",
						}),
						expect.objectContaining({
							label: "Stripe webhook",
							value:
								"Ready. Webhook signature verification is enabled at /_emdash/api/plugins/em-cash/stripe-webhook.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "1. x402 paid replay",
							value:
								"Blocked on a local EM_CASH_X402_PAYER_PRIVATE_KEY. Add it to this process before running pnpm smoke:x402.",
						}),
						expect.objectContaining({
							label: "2. Stripe Checkout",
							value:
								"Ready to verify locally. Run pnpm smoke:stripe on a per-article or day-pass rule, complete the hosted Checkout, then swap to a live STRIPE_SECRET_KEY before claiming live Checkout redirects.",
						}),
						expect.objectContaining({
							label: "3. Stripe webhook",
							value:
								"Ready to verify locally. Deliver a signed checkout.session.completed test event, then replace STRIPE_SECRET_KEY with a live key before claiming live webhook coverage.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Stripe mode",
							value:
								"Test mode (sk_test_ or rk_test_). Good for local Checkout and webhook verification, not production card traffic.",
						}),
						expect.objectContaining({
							label: "Settlement network",
							value:
								"Base Sepolia test network. Good for smoke coverage, not production x402 settlement.",
						}),
						expect.objectContaining({
							label: "Live blockers",
							value:
								"x402 settlement still on Base Sepolia · STRIPE_SECRET_KEY not live",
						}),
					]),
				}),
			]),
		);
	});

	it("treats an invalid Stripe webhook secret as blocked across readiness surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "not-a-whsec-secret",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
				x402Network: "eip155:8453",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expectFieldsToContain(response, [
			{
				label: "Stripe Checkout",
				value:
					"Ready for return-flow testing, but replace STRIPE_WEBHOOK_SECRET with the exact Stripe whsec signing secret before relying on webhook delivery.",
			},
			{
				label: "Stripe webhook",
				value:
					"Blocked. STRIPE_WEBHOOK_SECRET does not look like a Stripe whsec signing secret, so webhook verification cannot succeed yet.",
			},
			{
				label: "3. Stripe webhook",
				value:
					"Blocked on a valid STRIPE_WEBHOOK_SECRET. Replace it with the exact Stripe whsec signing secret before relying on /_emdash/api/plugins/em-cash/stripe-webhook.",
			},
			{
				label: "STRIPE_WEBHOOK_SECRET",
				value:
					"Invalid format. Replace it with the exact Stripe whsec signing secret before relying on Stripe-Signature verification.",
			},
			{
				label: "Runtime secrets",
				value: "Invalid STRIPE_WEBHOOK_SECRET format.",
			},
			{
				label: "Verification stage",
				value:
					"Local rehearsal ready. Both rails can be smoke-tested here, but production promotion is still blocked by the live blockers below.",
			},
			{
				label: "Local verification",
				value:
					"Stripe ready for local Checkout smoke; fix STRIPE_WEBHOOK_SECRET format before signed webhook verification. x402 ready for local paid replay.",
			},
			{
				label: "Live blockers",
				value: "STRIPE_WEBHOOK_SECRET invalid",
			},
			{
				label: "Immediate priority",
				value:
					"Blocked on a valid STRIPE_WEBHOOK_SECRET. Replace it with the exact Stripe whsec signing secret before relying on /_emdash/api/plugins/em-cash/stripe-webhook.",
			},
			{
				label: "Stripe prerequisites",
				value:
					"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: ready · STRIPE_WEBHOOK_SECRET: invalid-format",
			},
			{
				label: "Launch readiness",
				value:
					"Needs a valid STRIPE_WEBHOOK_SECRET for verified webhook completion.",
			},
			{
				label: "Next verification step",
				value:
					"Run a Stripe Checkout return-flow test now, then replace STRIPE_WEBHOOK_SECRET with the exact Stripe whsec signing secret before relying on webhook delivery.",
			},
		]);
	});

	it("treats an unrecognized Stripe secret key prefix as blocked across readiness surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "pk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
				x402Network: "eip155:8453",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expectFieldsToContain(response, [
			{
				label: "Card checkout",
				value:
					"Unavailable until STRIPE_SECRET_KEY uses an sk_test_, sk_live_, rk_test_ or rk_live_ prefix.",
			},
			{
				label: "Stripe Checkout",
				value:
					"Blocked. STRIPE_SECRET_KEY must use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix before Stripe Checkout can run.",
			},
			{
				label: "Stripe webhook",
				value:
					"Blocked. STRIPE_SECRET_KEY must use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix before Stripe webhook verification can run.",
			},
			{
				label: "STRIPE_SECRET_KEY",
				value:
					"Invalid format. Replace it with a Stripe secret key that starts with sk_test_, sk_live_, rk_test_ or rk_live_ before relying on Checkout or webhook verification.",
			},
			{
				label: "Runtime secrets",
				value: "Invalid STRIPE_SECRET_KEY format.",
			},
			{
				label: "Verification stage",
				value:
					"Partial local rehearsal. x402 can be verified here now; Stripe still needs production-safe redirect config or a stronger key state before promotion.",
			},
			{
				label: "Local verification",
				value:
					"Stripe blocked on a valid STRIPE_SECRET_KEY. x402 ready for local paid replay.",
			},
			{
				label: "Live blockers",
				value: "STRIPE_SECRET_KEY invalid",
			},
			{
				label: "Immediate priority",
				value:
					"Blocked on a valid STRIPE_SECRET_KEY. Replace it with an sk_test_, sk_live_, rk_test_ or rk_live_ key before attempting Stripe Checkout.",
			},
		]);

		const statsBlock = response.blocks.find((block) => block.type === "stats");
		const stripeKeyWarning = response.blocks.find(
			(block) =>
				block.type === "banner" &&
				"title" in block &&
				block.title === "Setup warning" &&
				"description" in block &&
				block.description ===
					"STRIPE_SECRET_KEY does not use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix. Stripe Checkout and webhook verification stay disabled until it is replaced with a valid key.",
		);

		expect(statsBlock).toMatchObject({
			type: "stats",
			items: expect.arrayContaining([
				expect.objectContaining({ label: "Stripe", value: "Needs valid key" }),
			]),
		});
		expect(stripeKeyWarning).toMatchObject({
			type: "banner",
			title: "Setup warning",
			description:
				"STRIPE_SECRET_KEY does not use an sk_test_, sk_live_, rk_test_ or rk_live_ prefix. Stripe Checkout and webhook verification stay disabled until it is replaced with a valid key.",
			variant: "alert",
		});
	});

	it("keeps production priority blocked when verification rails are still in test mode", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Immediate priority",
							value:
								"Blocked on a production x402 settlement network. Replace Base Sepolia before claiming live x402 readiness.",
						}),
					]),
				}),
			]),
		);
	});

	it("shows a local-rehearsal stage when both rails are testable but not promotable", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "Verification stage",
				value:
					"Local rehearsal ready. Both rails can be smoke-tested here, but production promotion is still blocked by the live blockers below.",
			},
			{
				label: "Local verification",
				value:
					"Stripe ready for local Checkout and signed webhook smoke. x402 ready for local paid replay.",
			},
			{
				label: "Live blockers",
				value:
					"x402 settlement still on Base Sepolia · STRIPE_SECRET_KEY not live · PUBLIC_SITE_URL localhost-only",
			},
		]);
	});

	it("shows a live-ready stage when both rails are unblocked for production", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				x402PayerPrivateKeyAvailable: true,
				x402Network: "eip155:8453",
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "Verification stage",
				value:
					"Live-ready. Complete x402 paid replay first, then verify Stripe Checkout and the signed webhook against production config.",
			},
			{
				label: "Live blockers",
				value:
					"None. Live x402 replay, Stripe Checkout, and verified webhook testing are all unblocked.",
			},
			{
				label: "Immediate priority",
				value:
					"Ready. Complete x402 paid replay first, then run pnpm smoke:stripe through Checkout and signed webhook verification.",
			},
		]);
	});

	it("shows actual payment capability status on saved rules when secrets are missing", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({
				stripeSecretKey: null,
				stripeWebhookSecret: null,
				creatorWallet: null,
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "Scope coverage",
				value:
					"Covers every protected entry in the posts collection unless an entry, tag or category rule overrides it.",
			},
			{
				label: "Card checkout",
				value: "Unavailable until STRIPE_SECRET_KEY is configured.",
			},
			{
				label: "Stripe prerequisites",
				value:
					"STRIPE_SECRET_KEY: missing · PUBLIC_SITE_URL: localhost-only · STRIPE_WEBHOOK_SECRET: missing",
			},
			{
				label: "x402 replay",
				value: "Unavailable until EM_CASH_CREATOR_WALLET is configured.",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: missing · X402_FACILITATOR_URL: ready · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
			},
			{
				label: "Next verification step",
				value:
					"Choose a rail to verify first: add Stripe credentials for card checkout, or add EM_CASH_CREATOR_WALLET plus a payer key for x402 replay.",
			},
		]);
	});

	it("shows collection-rule precedence against site and content overrides", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "site",
			scopeKey: "default",
			model: "day-pass",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.03,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig(),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Access plan",
							value: "Collection pass",
						}),
						expect.objectContaining({
							label: "Applies to",
							value:
								"Collection-wide. Start with posts to cover that collection unless an entry, tag or category rule overrides it.",
						}),
					]),
				}),
			]),
		);
	});

	it("lists saved rules in effective precedence order and shows their priority tiers", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "site",
			scopeKey: "default",
			model: "day-pass",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.03,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig(),
			page: "/status",
		});

		const ruleSections = response.blocks.filter(
			(block) => block.type === "section" && "text" in block && block.text.includes(" · "),
		);
		expect(ruleSections.slice(0, 3).map((block) => ("text" in block ? block.text : ""))).toEqual([
			"Article unlock · posts/demo-post",
			"Collection pass · posts",
			"Site pass · site-wide",
		]);
		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "context",
					text:
						"Saved access plans stay in precedence order. Copy one into the draft when you want to reuse it somewhere else, or use Edit to change the existing saved rule.",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "Access plan",
				value: "Article unlock",
			},
			{
				label: "Access plan",
				value: "Collection pass",
			},
			{
				label: "Access plan",
				value: "Site pass",
			},
		]);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "section" &&
					"text" in block &&
					block.text === "Operator diagnostics",
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "actions" &&
					"elements" in block &&
					Array.isArray(block.elements) &&
					block.elements.some(
						(element) =>
							element.type === "button" &&
							element.action_id === "show_ops" &&
							element.label === "Open diagnostics",
					),
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "context" &&
					"text" in block &&
					typeof block.text === "string" &&
					block.text.startsWith("Hidden by default."),
			),
		).toBe(true);
		expect(getFieldValuesByLabel(response, "Stripe prerequisites")).toHaveLength(0);

		const titledBlocks = response.blocks
			.filter(
				(
					block,
				): block is Extract<
					(typeof response.blocks)[number],
					{ type: "header" | "section"; text: string }
				> =>
					(block.type === "header" || block.type === "section") &&
					"text" in block &&
					typeof block.text === "string",
			)
			.map((block) => block.text);
		expect(titledBlocks.indexOf("Saved access plans")).toBeGreaterThan(-1);
		expect(titledBlocks.indexOf("Operator diagnostics")).toBeGreaterThan(-1);
		expect(titledBlocks.indexOf("Saved access plans")).toBeLessThan(
			titledBlocks.indexOf("Operator diagnostics"),
		);
	});

	it("shows operator diagnostics only after the explicit toggle is used", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.03,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig(),
			page: "/status",
			interaction: {
				type: "block_action",
				action_id: "show_ops",
			},
		});

		expect(
			response.blocks.some(
				(block) =>
					block.type === "context" &&
					"text" in block &&
					typeof block.text === "string" &&
					block.text.startsWith(
						"Advanced payment verification and launch-readiness details are open below for operators",
					),
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "actions" &&
					"elements" in block &&
					block.elements.some(
						(element) => element.action_id === "hide_ops" && element.label === "Hide diagnostics",
					),
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) => block.type === "section" && "text" in block && block.text === "Draft payment ops",
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "section" && "text" in block && block.text === "Rail ops and diagnostics",
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) => block.type === "section" && "text" in block && block.text === "Rail readiness",
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) => block.type === "section" && "text" in block && block.text === "Secret checklist",
			),
		).toBe(true);
		expect(getFieldValuesByLabel(response, "Immediate priority")).toContain(
			"Blocked on a local EM_CASH_X402_PAYER_PRIVATE_KEY. Add it to this process before running pnpm smoke:x402.",
		);
		expect(getFieldValuesByLabel(response, "Secret-backed blockers")).toContain(
			"Needs EM_CASH_X402_PAYER_PRIVATE_KEY missing locally, STRIPE_SECRET_KEY missing, STRIPE_WEBHOOK_SECRET missing.",
		);
		expect(getFieldValuesByLabel(response, "Config cleanup blockers")).toContain(
			"Needs PUBLIC_SITE_URL localhost-only, x402 settlement still on Base Sepolia.",
		);
		expect(getFieldValuesByLabel(response, "Live blockers")).toContain(
			"x402 settlement still on Base Sepolia · STRIPE_SECRET_KEY missing · STRIPE_WEBHOOK_SECRET missing · PUBLIC_SITE_URL localhost-only",
		);
		expect(
			response.blocks.filter(
				(block) =>
					block.type === "banner" &&
					"title" in block &&
					block.title === "Setup warning",
			),
		).toHaveLength(3);
		expect(JSON.stringify(response)).toContain(MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING);
		expect(getFieldValuesByLabel(response, "Stripe prerequisites").length).toBeGreaterThan(0);
	});

	it("keeps operator diagnostics hidden when the page explicitly requests ops=0", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig(),
			page: "/status?ops=0",
			interaction: {
				type: "page_load",
			},
		});

		expect(
			response.blocks.some(
				(block) =>
					block.type === "context" &&
					"text" in block &&
					typeof block.text === "string" &&
					block.text.startsWith("Hidden by default."),
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "actions" &&
					"elements" in block &&
					block.elements.some(
						(element) =>
							element.type === "button" &&
							element.action_id === "show_ops" &&
							element.label === "Open diagnostics",
					),
			),
		).toBe(true);
		expect(
			response.blocks.some(
				(block) =>
					block.type === "section" &&
					"text" in block &&
					(block.text === "Draft payment ops" ||
						block.text === "Rail ops and diagnostics" ||
						block.text === "Rail readiness" ||
						block.text === "Secret checklist"),
			),
		).toBe(false);
		expect(getFieldValuesByLabel(response, "Immediate priority")).toEqual([
			"Blocked on a local EM_CASH_X402_PAYER_PRIVATE_KEY. Add it to this process before running pnpm smoke:x402.",
		]);
		expect(getFieldValuesByLabel(response, "Secret-backed blockers")).toEqual([
			"Needs EM_CASH_X402_PAYER_PRIVATE_KEY missing locally, STRIPE_SECRET_KEY missing, STRIPE_WEBHOOK_SECRET missing.",
		]);
		expect(getFieldValuesByLabel(response, "Config cleanup blockers")).toEqual([
			"Needs PUBLIC_SITE_URL localhost-only, x402 settlement still on Base Sepolia.",
		]);
		expect(getFieldValuesByLabel(response, "Live blockers")).toEqual([
			"x402 settlement still on Base Sepolia · STRIPE_SECRET_KEY missing · STRIPE_WEBHOOK_SECRET missing · PUBLIC_SITE_URL localhost-only",
		]);
		expect(getFieldValuesByLabel(response, "Stripe prerequisites")).toHaveLength(0);
	});

	it("shows content-rule precedence in the draft summary when broader rules exist", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "site",
			scopeKey: "default",
			model: "day-pass",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.rules.create({
			scopeType: "collection",
			scopeKey: "posts",
			model: "day-pass",
			priceUsd: 0.09,
			previewMode: "truncate",
			previewWords: 180,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig(),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expectFieldsToContain(response, [
			{
				label: "Applies to",
				value:
					"One article. Start with posts/demo-post to target that protected entry directly.",
			},
			{
				label: "Scope coverage",
				value: "Covers only posts/demo-post.",
			},
		]);
	});

	it("shows verified Stripe status on saved rules when webhook signing is configured", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 200,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});

		const response = await buildAdminResponse({
			repositories,
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "Scope coverage",
				value: "Covers only posts/demo-post.",
			},
			{
				label: "Card checkout",
				value: "Supported, with verified webhook completion enabled.",
			},
			{
				label: "Stripe prerequisites",
				value:
					"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: ready · STRIPE_WEBHOOK_SECRET: set",
			},
			{
				label: "x402 replay",
				value: "Enabled for programmatic x402 payment-required replays.",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: set · X402_FACILITATOR_URL: ready · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
			},
			{
				label: "Launch readiness",
				value:
					"Needs a live STRIPE_SECRET_KEY for production card checkout, a production x402 settlement network instead of Base Sepolia.",
			},
			{
				label: "Next verification step",
				value:
					"Verify both rails: complete a live Stripe Checkout, confirm the webhook returns 200, then run pnpm smoke:x402 with a payer key.",
			},
			{
				label: "Verification sequence",
				value:
					"1. Save the rule. 2. Run pnpm smoke:stripe to create a Checkout Session, complete the hosted payment, then rerun it with the paid session id. If localhost is unavailable, rerun the same Stripe smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL. 3. Deliver a signed checkout.session.completed webhook and confirm /_emdash/api/plugins/em-cash/stripe-webhook returns 200. 4. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY and confirm entitlement persistence. If localhost is unavailable, rerun the x402 smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.",
			},
			{
				label: "Next runnable command",
				value:
					"Priority 1: EM_CASH_X402_PAYER_PRIVATE_KEY=... pnpm smoke:x402. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:x402. Priority 2: pnpm smoke:stripe, then EM_CASH_STRIPE_SESSION_ID=<paid-session-id> pnpm smoke:stripe after Checkout payment. If localhost is unavailable, run EM_CASH_SMOKE_URL=https://pay.example.com/posts/building-for-the-long-term pnpm smoke:stripe.",
			},
		]);
	});

	it("shows x402 replay ready when a local payer key is available", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "x402 paid replay",
				value:
					"Ready. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY to verify paid replay.",
			},
			{
				label: "1. x402 paid replay",
				value:
					"Ready to verify locally. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY set, then replace Base Sepolia before claiming live x402 replay.",
			},
			{
				label: "EM_CASH_X402_PAYER_PRIVATE_KEY",
				value:
					"Available in this process for pnpm smoke:x402. Keep it local and out of deployed runtime secrets.",
			},
		]);
	});

	it("treats local Stripe smoke as runnable without a canonical deploy URL when runtime secrets are present", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: null,
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: false,
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "Local verification",
				value:
					"Stripe ready for local Checkout and signed webhook smoke. x402 blocked on a local EM_CASH_X402_PAYER_PRIVATE_KEY.",
			},
		]);
	});

	it("marks rail readiness blocked when canonical Stripe and x402 URLs are not production-safe", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "http://localhost:4321",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "http://facilitator.example.com",
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "x402 paid replay",
				value:
					"Needs https. Move X402_FACILITATOR_URL to https before live x402 paid replay verification.",
			},
			{
				label: "Stripe Checkout",
				value:
					"Blocked for production verification. Replace localhost PUBLIC_SITE_URL with the live https domain before testing Checkout.",
			},
			{
				label: "Stripe webhook",
				value:
					"Ready for signed event verification, but replace localhost PUBLIC_SITE_URL before end-to-end Stripe testing.",
			},
			{
				label: "1. x402 paid replay",
				value:
					"Blocked on https X402_FACILITATOR_URL. Move the facilitator URL to https before live verification.",
			},
			{
				label: "2. Stripe Checkout",
				value:
					"Blocked on a live https PUBLIC_SITE_URL. Replace localhost before verifying live Checkout redirects.",
			},
			{
				label: "Runtime secrets",
				value: "Ready. All runtime payment secrets are configured.",
			},
			{
				label: "Secret-backed blockers",
				value:
					"Needs EM_CASH_X402_PAYER_PRIVATE_KEY missing locally.",
			},
			{
				label: "Canonical URLs",
				value:
					"Needs PUBLIC_SITE_URL localhost-only, X402_FACILITATOR_URL http-only.",
			},
			{
				label: "Config cleanup blockers",
				value:
					"Needs PUBLIC_SITE_URL localhost-only, X402_FACILITATOR_URL http-only, x402 settlement still on Base Sepolia.",
			},
			{
				label: "Live blockers",
				value:
					"X402_FACILITATOR_URL http-only · x402 settlement still on Base Sepolia · PUBLIC_SITE_URL localhost-only",
			},
			{
				label: "Immediate priority",
				value:
					"Blocked on https X402_FACILITATOR_URL. Move the facilitator URL to https before live verification.",
			},
		]);
	});

	it("blocks local Stripe smoke when PUBLIC_SITE_URL is an invalid or unsafe non-local value", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "http://pay.example.com/app",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
		});

		expectFieldsToContain(response, [
			{
				label: "Local verification",
				value:
					"Stripe blocked on an https PUBLIC_SITE_URL. x402 ready for local paid replay.",
			},
		]);
	});

	it("shows exact prerequisite URL states on unsafe draft rails", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "http://localhost:4321",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "http://facilitator.example.com",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Stripe prerequisites",
							value:
								"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: localhost-only · STRIPE_WEBHOOK_SECRET: set",
						}),
						expect.objectContaining({
							label: "x402 prerequisites",
							value:
								"EM_CASH_CREATOR_WALLET: set · X402_FACILITATOR_URL: http-only · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
						}),
					]),
				}),
			]),
		);
	});

	it("shows rule launch blockers when Stripe and x402 URLs are invalid", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "not-a-url",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "still-not-a-url",
			}),
			page: "/status",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Launch readiness",
							value:
								"Needs a live STRIPE_SECRET_KEY for production card checkout, a valid PUBLIC_SITE_URL for canonical Stripe redirects, a valid X402_FACILITATOR_URL for x402 verification, a production x402 settlement network instead of Base Sepolia.",
						}),
						expect.objectContaining({
							label: "Next verification step",
							value:
								"Fix PUBLIC_SITE_URL before verifying Stripe so success and cancel redirects use a valid canonical origin.",
						}),
					]),
				}),
			]),
		);
	});

	it("shows exact launch blockers for supported Stripe rules when secrets are missing", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_test_123",
				stripeWebhookSecret: null,
				publicSiteUrl: null,
				creatorWallet: null,
			}),
			page: "/status",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Launch readiness",
							value:
								"Needs a live STRIPE_SECRET_KEY for production card checkout, PUBLIC_SITE_URL for canonical Stripe redirects, STRIPE_WEBHOOK_SECRET for verified webhook completion, EM_CASH_CREATOR_WALLET for x402 replay.",
						}),
						expect.objectContaining({
							label: "Stripe prerequisites",
							value:
								"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: missing · STRIPE_WEBHOOK_SECRET: missing",
						}),
						expect.objectContaining({
							label: "x402 prerequisites",
							value:
								"EM_CASH_CREATOR_WALLET: missing · X402_FACILITATOR_URL: ready · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
						}),
					]),
				}),
			]),
		);
	});

	it("applies dashboard quick-filter presets from block actions", async () => {
		const repositories = createTestRepositories();
		const config = createTestConfig({ demoProtectedContentIds: [] });

		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.05,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-04-06T00:00:00.000Z",
			updatedAt: "2026-04-06T00:00:00.000Z",
		});
		await repositories.analytics.record({
			type: "stripe_checkout_started",
			contentId: "posts/demo-post",
			method: "stripe",
			amountUsd: 0.05,
			metadata: {
				ruleModel: "per-article",
			},
		});
		await repositories.entitlements.create({
			subjectType: "email",
			subjectId: "reader@example.com",
			contentId: "posts/demo-post",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 0.05,
			paymentRef: "pi_123",
			ruleModel: "per-article",
			createdAt: new Date().toISOString(),
			expiresAt: null,
		});

		const response = await buildAdminResponse({
			repositories,
			config,
			page: "/business",
			interaction: {
				type: "block_action",
				action_id: "business_filter_preset",
				value: JSON.stringify({
					windowDays: 7,
					paymentMethod: "stripe",
					accessModel: "per-article",
					collection: "posts",
				}),
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{ label: "Window", value: "Last 7 days" },
						{ label: "Channel focus", value: "Stripe only" },
						{ label: "Access model", value: "Per article" },
						{ label: "Collection", value: "Posts" },
					]),
				}),
			]),
		);
	});

	it("keeps previous-window business comparisons live when the admin page loads from repository rollups", async () => {
		vi.useFakeTimers();
		const repositories = createTestRepositories();
		const config = createTestConfig({ demoProtectedContentIds: [] });

		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-03-20T00:00:00.000Z",
			updatedAt: "2026-03-20T00:00:00.000Z",
		});

		vi.setSystemTime(new Date("2026-03-29T10:00:00.000Z"));
		await repositories.analytics.record({
			type: "paywall_viewed",
			contentId: "posts/demo-post",
			method: null,
			amountUsd: 0.01,
			metadata: {
				contentTitle: "Demo Post",
				ruleModel: "per-article",
			},
		});
		await repositories.entitlements.create({
			subjectType: "email",
			subjectId: "reader-a@example.com",
			contentId: "posts/demo-post",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "pi_previous",
			ruleModel: "per-article",
			createdAt: new Date().toISOString(),
			expiresAt: null,
		});

		vi.setSystemTime(new Date("2026-04-06T10:00:00.000Z"));
		await repositories.analytics.record({
			type: "paywall_viewed",
			contentId: "posts/demo-post",
			method: null,
			amountUsd: 0.01,
			metadata: {
				contentTitle: "Demo Post",
				ruleModel: "per-article",
			},
		});
		await repositories.entitlements.create({
			subjectType: "email",
			subjectId: "reader-b@example.com",
			contentId: "posts/demo-post",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "pi_current_1",
			ruleModel: "per-article",
			createdAt: new Date().toISOString(),
			expiresAt: null,
		});

		vi.setSystemTime(new Date("2026-04-07T10:00:00.000Z"));
		await repositories.entitlements.create({
			subjectType: "email",
			subjectId: "reader-c@example.com",
			contentId: "posts/demo-post",
			accessType: "single",
			source: "stripe",
			status: "active",
			amountUsd: 0.01,
			paymentRef: "pi_current_2",
			ruleModel: "per-article",
			createdAt: new Date().toISOString(),
			expiresAt: null,
		});

		vi.setSystemTime(new Date("2026-04-08T12:00:00.000Z"));
		const response = await buildAdminResponse({
			repositories,
			config,
			page: "/business?window=7",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						{
							label: "Benchmark window",
							value: "Previous 7 days",
						},
						{
							label: "Revenue vs previous",
							value: "+$0.01 from $0.01",
						},
						{
							label: "Unlocks vs previous",
							value: "+1 from 1",
						},
						{
							label: "Conversion vs previous",
							value: "+100.0 pts from 100.0%",
						},
					]),
				}),
			]),
		);
	});

	it("keeps 30 and 90 day window options live when the current business view is narrowed to 7 days", async () => {
		vi.useFakeTimers();
		const repositories = createTestRepositories();
		const config = createTestConfig({ demoProtectedContentIds: [] });

		await repositories.rules.create({
			scopeType: "content",
			scopeKey: "posts/demo-post",
			model: "per-article",
			priceUsd: 0.01,
			previewMode: "truncate",
			previewWords: 150,
			ttlHours: null,
			freeCount: null,
			windowDays: null,
			createdAt: "2026-01-01T00:00:00.000Z",
			updatedAt: "2026-01-01T00:00:00.000Z",
		});

		vi.setSystemTime(new Date("2026-01-20T10:00:00.000Z"));
		await repositories.analytics.record({
			type: "paywall_viewed",
			contentId: "posts/demo-post",
			method: null,
			amountUsd: 0.01,
			metadata: {
				contentTitle: "Demo Post",
				ruleModel: "per-article",
			},
		});

		vi.setSystemTime(new Date("2026-03-20T10:00:00.000Z"));
		await repositories.analytics.record({
			type: "paywall_viewed",
			contentId: "posts/demo-post",
			method: null,
			amountUsd: 0.01,
			metadata: {
				contentTitle: "Demo Post",
				ruleModel: "per-article",
			},
		});

		vi.setSystemTime(new Date("2026-04-08T12:00:00.000Z"));
		const response = await buildAdminResponse({
			repositories,
			config,
			page: "/business?window=7",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "form",
					fields: expect.arrayContaining([
						expect.objectContaining({
							action_id: "windowDays",
							options: [
								{ label: "7 days (0 live signals)", value: "7" },
								{ label: "30 days (1 live signal)", value: "30" },
								{ label: "90 days (2 live signals)", value: "90" },
							],
						}),
					]),
				}),
			]),
		);
	});

	it("warns when production-facing URLs use http", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "http://pay.example.com/app",
				x402FacilitatorUrl: "http://facilitator.example.com",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL should use https in production so Stripe redirects and EmDash Memberships cookies stay on a secure origin.",
				}),
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"X402_FACILITATOR_URL should use https in production so payment verification is not exposed over plain http.",
				}),
			]),
		);
	});

	it("treats PUBLIC_SITE_URL query strings as cleanup blockers across hardening surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com?preview=1#return",
				x402PayerPrivateKeyAvailable: true,
				x402Network: "eip155:8453",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL should not include a query string or fragment. Stripe Checkout strips them from return URLs, so keep the canonical origin stable in config.",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "Stripe Checkout",
				value:
					"Needs a clean canonical origin. Remove any PUBLIC_SITE_URL query string or fragment before testing Checkout.",
			},
			{
				label: "Stripe webhook",
				value:
					"Ready for signed event verification, but remove any PUBLIC_SITE_URL query string or fragment before end-to-end Stripe testing.",
			},
			{
				label: "2. Stripe Checkout",
				value:
					"Blocked on a clean PUBLIC_SITE_URL. Remove any query string or fragment before verifying live Checkout redirects.",
			},
			{
				label: "PUBLIC_SITE_URL",
				value:
					"Needs cleanup. Remove any query string or fragment so Checkout redirects use a stable canonical origin.",
			},
			{
				label: "Local verification",
				value:
					"Stripe blocked on a clean PUBLIC_SITE_URL without query strings or fragments. x402 ready for local paid replay.",
			},
			{
				label: "Canonical URLs",
				value: "Needs PUBLIC_SITE_URL query-or-fragment.",
			},
			{
				label: "Live blockers",
				value: "PUBLIC_SITE_URL query-or-fragment",
			},
			{
				label: "Immediate priority",
				value:
					"Blocked on a clean PUBLIC_SITE_URL. Remove any query string or fragment before verifying live Checkout redirects.",
			},
			{
				label: "Verification sequence",
				value:
					"1. Save the rule. 2. Remove any PUBLIC_SITE_URL query string or fragment so Checkout uses a stable canonical origin. 3. Run pnpm smoke:stripe to create a Checkout Session, complete the hosted payment, then rerun it with the paid session id. If localhost is unavailable, rerun the same Stripe smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL. 4. Deliver a signed checkout.session.completed webhook and confirm /_emdash/api/plugins/em-cash/stripe-webhook returns 200. 5. Run pnpm smoke:x402 with EM_CASH_X402_PAYER_PRIVATE_KEY and confirm entitlement persistence. If localhost is unavailable, rerun the x402 smoke command with EM_CASH_SMOKE_URL pointed at a reachable deployed post URL.",
			},
		]);
	});

	it("treats X402_FACILITATOR_URL query strings as cleanup blockers across hardening surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "https://facilitator.example.com/facilitator?preview=1#replay",
				x402PayerPrivateKeyAvailable: true,
				x402Network: "eip155:8453",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"X402_FACILITATOR_URL should not include a query string or fragment. Keep the facilitator endpoint canonical so x402 verification replays against the expected URL.",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "x402 paid replay",
				value:
					"Needs a clean facilitator URL. Remove any X402_FACILITATOR_URL query string or fragment before live x402 paid replay verification.",
			},
			{
				label: "1. x402 paid replay",
				value:
					"Blocked on a clean X402_FACILITATOR_URL. Remove any query string or fragment before live verification.",
			},
			{
				label: "X402_FACILITATOR_URL",
				value:
					"Needs cleanup. Remove any query string or fragment so x402 verification uses a stable facilitator endpoint.",
			},
			{
				label: "Local verification",
				value:
					"Stripe ready for local Checkout and signed webhook smoke. x402 blocked on a clean X402_FACILITATOR_URL without query strings or fragments.",
			},
			{
				label: "Canonical URLs",
				value: "Needs X402_FACILITATOR_URL query-or-fragment.",
			},
			{
				label: "Live blockers",
				value: "X402_FACILITATOR_URL query-or-fragment",
			},
			{
				label: "Immediate priority",
				value:
					"Blocked on a clean X402_FACILITATOR_URL. Remove any query string or fragment before live verification.",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: set · X402_FACILITATOR_URL: query-or-fragment · EM_CASH_X402_PAYER_PRIVATE_KEY: available locally for pnpm smoke:x402",
			},
		]);
	});

	it("warns when the local x402 payer key is present in runtime config", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				x402PayerPrivateKeyAvailable: true,
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"EM_CASH_X402_PAYER_PRIVATE_KEY is loaded in the current runtime. Keep that payer key local-only for pnpm smoke:x402 and remove it from deployed environments.",
					variant: "alert",
				}),
			]),
		);
	});

	it("surfaces invalid URL configuration as setup warnings instead of crashing the admin page", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				publicSiteUrl: "not-a-url",
				x402FacilitatorUrl: "still-not-a-url",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL is invalid. Use a full http(s) URL so Stripe redirects and EmDash Memberships cookies resolve against the intended origin.",
				}),
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"X402_FACILITATOR_URL is invalid. Use a full http(s) URL so x402 payment verification points at a real facilitator.",
				}),
			]),
		);
	});

	it("treats an invalid creator wallet as blocked across admin hardening surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				creatorWallet: "0xwallet",
				x402PayerPrivateKeyAvailable: true,
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://pay.example.com",
				x402FacilitatorUrl: "https://facilitator.example.com",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"EM_CASH_CREATOR_WALLET must be a valid 0x-prefixed EVM address before EmDash Memberships can expose the x402 crypto paywall flow.",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "x402 paid replay",
				value:
					"Blocked. Replace EM_CASH_CREATOR_WALLET with a valid 0x-prefixed EVM address before exposing x402 payment requirements.",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: invalid-format · X402_FACILITATOR_URL: ready · EM_CASH_X402_PAYER_PRIVATE_KEY: available locally for pnpm smoke:x402",
			},
			{
				label: "EM_CASH_CREATOR_WALLET",
				value:
					"Invalid format. Replace it with a 0x-prefixed EVM address before any live x402 paid replay.",
			},
			{
				label: "Runtime secrets",
				value: "Invalid EM_CASH_CREATOR_WALLET format.",
			},
			{
				label: "Local verification",
				value:
					"Stripe ready for local Checkout and signed webhook smoke. x402 blocked on a valid EM_CASH_CREATOR_WALLET.",
			},
			{
				label: "Live blockers",
				value:
					"EM_CASH_CREATOR_WALLET invalid · x402 settlement still on Base Sepolia",
			},
			{
				label: "Launch readiness",
				value: "Needs a valid EM_CASH_CREATOR_WALLET for x402 replay.",
			},
			{
				label: "1. x402 paid replay",
				value:
					"Blocked on a valid EM_CASH_CREATOR_WALLET. Replace it with a 0x-prefixed EVM address before running pnpm smoke:x402.",
			},
		]);
	});

	it("warns when configured URLs include embedded credentials", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "https://reader:secret@pay.example.com",
				x402FacilitatorUrl: "https://settler:secret@facilitator.example.com",
			}),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL should not include embedded credentials. Remove any username or password before using it for Stripe redirects.",
				}),
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"X402_FACILITATOR_URL should not include embedded credentials. Remove any username or password before using it for x402 verification.",
				}),
			]),
		);
		expectFieldsToContain(response, [
			{
				label: "Public site URL",
				value: "https://reader:secret@pay.example.com",
			},
			{
				label: "Facilitator",
				value: "https://settler:secret@facilitator.example.com",
			},
			{
				label: "Stripe prerequisites",
				value:
					"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: embedded-credentials · STRIPE_WEBHOOK_SECRET: set",
			},
			{
				label: "x402 prerequisites",
				value:
					"EM_CASH_CREATOR_WALLET: set · X402_FACILITATOR_URL: embedded-credentials · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
			},
			{
				label: "Canonical URLs",
				value:
					"Needs PUBLIC_SITE_URL embedded-credentials, X402_FACILITATOR_URL embedded-credentials.",
			},
			{
				label: "Live blockers",
				value:
					"X402_FACILITATOR_URL embedded-credentials · x402 settlement still on Base Sepolia · PUBLIC_SITE_URL embedded-credentials",
			},
			{
				label: "2. Stripe Checkout",
				value:
					"Blocked on a clean PUBLIC_SITE_URL. Remove embedded credentials before verifying live Checkout redirects.",
			},
			{
				label: "1. x402 paid replay",
				value:
					"Blocked on a clean X402_FACILITATOR_URL. Remove embedded credentials before running pnpm smoke:x402.",
			},
		]);
	});

	it("treats non-http URL schemes as invalid across admin hardening surfaces", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "sk_live_123",
				stripeWebhookSecret: "whsec_123",
				publicSiteUrl: "ftp://pay.example.com/app",
				creatorWallet: "0x2222222222222222222222222222222222222222",
				x402FacilitatorUrl: "ftp://facilitator.example.com",
			}),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"PUBLIC_SITE_URL is invalid. Use a full http(s) URL so Stripe redirects and EmDash Memberships cookies resolve against the intended origin.",
				}),
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						"X402_FACILITATOR_URL is invalid. Use a full http(s) URL so x402 payment verification points at a real facilitator.",
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Stripe Checkout",
							value:
								"Blocked. PUBLIC_SITE_URL is invalid, so Stripe Checkout cannot be verified against a canonical origin.",
						}),
						expect.objectContaining({
							label: "x402 paid replay",
							value:
								"Blocked. X402_FACILITATOR_URL is invalid, so x402 payment verification cannot reach a real facilitator.",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Canonical URLs",
							value:
								"Needs PUBLIC_SITE_URL invalid, X402_FACILITATOR_URL invalid.",
						}),
						expect.objectContaining({
							label: "Live blockers",
							value:
								"X402_FACILITATOR_URL invalid · x402 settlement still on Base Sepolia · PUBLIC_SITE_URL invalid",
						}),
					]),
				}),
				expect.objectContaining({
					type: "fields",
					fields: expect.arrayContaining([
						expect.objectContaining({
							label: "Stripe prerequisites",
							value:
								"STRIPE_SECRET_KEY: set · PUBLIC_SITE_URL: invalid · STRIPE_WEBHOOK_SECRET: set",
						}),
						expect.objectContaining({
							label: "x402 prerequisites",
							value:
								"EM_CASH_CREATOR_WALLET: set · X402_FACILITATOR_URL: invalid · EM_CASH_X402_PAYER_PRIVATE_KEY: missing locally for pnpm smoke:x402",
						}),
						expect.objectContaining({
							label: "Launch readiness",
							value:
								"Needs a valid PUBLIC_SITE_URL for canonical Stripe redirects, a valid X402_FACILITATOR_URL for x402 verification, a production x402 settlement network instead of Base Sepolia.",
						}),
					]),
				}),
			]),
		);
	});
});
describe("admin membership rules", () => {
	const config = createTestConfig({
		demoProtectedContentIds: [],
		stripeSecretKey: "sk_test_123",
		stripeWebhookSecret: "whsec_123",
	});

	function saveRule(
		repositories: ReturnType<typeof createTestRepositories>,
		values: Record<string, unknown>,
	) {
		return buildAdminResponse({
			repositories,
			config,
			page: "/status",
			interaction: {
				type: "form_submit",
				action_id: "save_rule",
				values: {
					scopeType: "site",
					scopeKey: "default",
					model: "subscription",
					priceUsd: 9,
					previewWords: 150,
					interval: "month",
					...values,
				},
			},
		});
	}

	it("loads the site membership preset with monthly and yearly prices", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config,
			page: "/status",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "site-membership",
			},
		});

		expect(response.toast).toMatchObject({
			type: "info",
			message: "Loaded the site membership preset.",
		});
		const form = response.blocks.find((block) => block.type === "form");
		expect(form && "fields" in form ? form.fields : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ action_id: "scopeType", initial_value: "site" }),
				expect.objectContaining({ action_id: "model", initial_value: "subscription" }),
				expect.objectContaining({ action_id: "priceUsd", initial_value: "9" }),
				expect.objectContaining({
					action_id: "interval",
					initial_value: "month",
					condition: { field: "model", eq: "subscription" },
				}),
				expect.objectContaining({ action_id: "yearlyPriceUsd", initial_value: "99" }),
				expect.objectContaining({ action_id: "trialDays" }),
			]),
		);
		expectFieldsToContain(response, [
			{ label: "Access plan", value: "Site membership" },
			{ label: "Billing", value: "Monthly" },
			{ label: "Yearly price", value: "$99.00" },
		]);
	});

	it("saves a membership rule with its billing settings", async () => {
		const repositories = createTestRepositories();

		const response = await saveRule(repositories, { yearlyPriceUsd: "99", trialDays: "7" });

		expect(response.toast).toMatchObject({ type: "success", message: "Rule created." });
		expect(await repositories.rules.findByScope("site", "default")).toMatchObject({
			model: "subscription",
			priceUsd: 9,
			interval: "month",
			yearlyPriceUsd: 99,
			trialDays: 7,
			ttlHours: null,
			freeCount: null,
		});
	});

	it("saves a monthly-only membership when the optional fields are blank", async () => {
		const repositories = createTestRepositories();

		await saveRule(repositories, { yearlyPriceUsd: "", trialDays: "" });

		expect(await repositories.rules.findByScope("site", "default")).toMatchObject({
			interval: "month",
			yearlyPriceUsd: null,
			trialDays: null,
		});
	});

	it.each([
		[
			"an empty required price",
			{ priceUsd: " " },
			"Price must be in whole USD cents, for example 0.05.",
		],
		[
			"a malformed required price",
			{ priceUsd: "0x10" },
			"Price must be in whole USD cents, for example 0.05.",
		],
		[
			"a malformed optional yearly price",
			{ yearlyPriceUsd: "5oops" },
			"Yearly price must be in whole USD cents, for example 99.00.",
		],
		[
			"a yearly price below the currency's card minimum",
			{ yearlyPriceUsd: "0.49" },
			"Membership prices must be at least $0.50, the smallest amount Stripe will charge a card.",
		],
		[
			"a second yearly price on a yearly membership",
			{ interval: "year", priceUsd: 99, yearlyPriceUsd: 80 },
			"A yearly membership already charges its price once a year. Clear the extra yearly price.",
		],
		[
			"a price below Stripe's card minimum",
			{ priceUsd: 0.25 },
			"Membership prices must be at least $0.50, the smallest amount Stripe will charge a card.",
		],
		[
			"a trial longer than a year",
			{ trialDays: 400 },
			"Free trials can run for at most 365 days.",
		],
		[
			"a yearly price with fractions of a cent",
			{ yearlyPriceUsd: 99.999 },
			"Yearly price must be in whole USD cents, for example 99.00.",
		],
	])("rejects %s", async (_label, values, message) => {
		const repositories = createTestRepositories();

		const response = await saveRule(repositories, values);

		expect(response.toast).toMatchObject({ type: "error", message });
		expect(await repositories.rules.findByScope("site", "default")).toBeNull();
	});

	it("clears membership settings when a rule changes to another model", async () => {
		const repositories = createTestRepositories();
		await saveRule(repositories, { yearlyPriceUsd: 99, trialDays: 7 });
		const saved = await repositories.rules.findByScope("site", "default");

		await buildAdminResponse({
			repositories,
			config,
			page: "/status",
			interaction: {
				type: "form_submit",
				action_id: `save_rule:${saved!.id}`,
				values: {
					scopeType: "site",
					scopeKey: "default",
					model: "day-pass",
					priceUsd: 2,
					previewWords: 150,
				},
			},
		});

		expect(await repositories.rules.findByScope("site", "default")).toMatchObject({
			model: "day-pass",
			interval: null,
			yearlyPriceUsd: null,
			trialDays: null,
		});
	});

	it("explains that memberships are sold by card only", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config,
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "collection-membership",
			},
		});

		expectFieldsToContain(response, [
			{ label: "Access plan", value: "Collection membership" },
			{
				label: "x402 replay",
				value: "Not offered on membership rules. Memberships are sold by card through Stripe Billing.",
			},
			{ label: "x402 prerequisites", value: "Not applicable to membership rules." },
			{
				label: "Card checkout",
				value: "Supported, with verified webhook completion enabled.",
			},
		]);
		expect(getFieldValuesByLabel(response, "Next runnable command").join(" ")).not.toContain(
			"smoke:x402",
		);
	});

	it("lists memberships with their status and paid-through date", async () => {
		const repositories = createTestRepositories();
		await repositories.subscriptions.upsert({
			id: "sub_123",
			stripeCustomerId: "cus_123",
			email: "reader@example.com",
			ruleId: "rule-membership",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			interval: "year",
			priceUsd: 99,
			status: "active",
			currentPeriodEnd: "2027-11-10T00:00:00.000Z",
			paidThrough: "2027-11-10T00:00:00.000Z",
			cancelAtPeriodEnd: true,
			endedAt: null,
			createdAt: "2026-11-10T00:00:00.000Z",
			updatedAt: "2026-11-10T00:00:00.000Z",
		});

		const response = await buildAdminResponse({ repositories, config, page: "/status" });

		const table = response.blocks.find(
			(block) => block.type === "table" && JSON.stringify(block).includes("subscriptions-table"),
		);
		expect(table && "rows" in table ? table.rows : []).toEqual([
			{
				reader: "reader@example.com",
				plan: "Site membership · site-wide",
				price: "$99.00 a year",
				status: "active (cancels at period end)",
				renews: "2027-11-10T00:00:00.000Z",
				terms: "—",
			},
		]);
	});

	it("warns when a live x402 network still uses the public test facilitator", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				demoProtectedContentIds: [],
				x402Network: "eip155:8453",
				x402FacilitatorUrl: "https://x402.org/facilitator",
			}),
			page: "/status?ops=1",
		});

		expect(JSON.stringify(response.blocks)).toContain("only settles on test networks");
	});
});

describe("admin restricted keys and Checkout gate", () => {
	it.each([
		["rk_test_admin_secret", "Test mode (sk_test_ or rk_test_)."],
		["rk_live_admin_secret", "Live mode (sk_live_ or rk_live_)."],
	])("recognizes %s without disclosing the credential", async (stripeSecretKey, mode) => {
		const config = createTestConfig({
			stripeSecretKey,
			stripeWebhookSecret: "whsec_admin_secret",
			publicSiteUrl: "https://pay.example.com",
			checkoutEnabled: true,
		});
		const response = await buildAdminResponse({
			repositories: createTestRepositories(), config, page: "/status?ops=1",
		});
		expect(getFieldValuesByLabel(response, "Stripe mode").some((value) => value.startsWith(mode))).toBe(true);
		expectFieldsToContain(response, [{
			label: "Stripe webhook",
			value: "Ready. Webhook signature verification is enabled at /_emdash/api/plugins/em-cash/stripe-webhook.",
		}]);
		const serialized = JSON.stringify(response);
		expect(serialized).not.toContain(stripeSecretKey);
		expect(serialized).not.toContain("whsec_admin_secret");
		expect(serialized).not.toContain("invalid-prefix");
		expect(serialized).not.toContain("STRIPE_SECRET_KEY does not use");
		const widget = await buildAdminResponse({
			repositories: createTestRepositories(), config, page: "widget:em-cash-status",
		});
		expect(widget.blocks).toEqual(expect.arrayContaining([expect.objectContaining({
			type: "stats", items: expect.arrayContaining([expect.objectContaining({ label: "Card", value: "On" })]),
		})]));
	});

	it.each(["sk_test_admin_secret", "sk_live_admin_secret", "rk_test_admin_secret", "rk_live_admin_secret"])(
		"shows closed Checkout with %s while retaining separately configured webhooks",
		async (stripeSecretKey) => {
			const config = createTestConfig({
				stripeSecretKey, stripeWebhookSecret: "whsec_admin_secret",
				publicSiteUrl: "https://pay.example.com", checkoutEnabled: false,
				x402Network: "eip155:8453", x402PayerPrivateKeyAvailable: true,
			});
			const response = await buildAdminResponse({
				repositories: createTestRepositories(), config, page: "/status?ops=1",
				interaction: { type: "block_action", action_id: "load_rule_template", value: "site-membership" },
			});
			for (const label of ["Stripe Checkout", "2. Stripe Checkout", "Launch readiness", "Next verification step", "Next runnable command", "Verification stage"]) {
				const values = getFieldValuesByLabel(response, label);
				expect(values, label).not.toHaveLength(0);
				expect(values.every((value) => value.includes("EM_CASH_CHECKOUT_ENABLED=false")), label).toBe(true);
			}
			expectFieldsToContain(response, [{
				label: "Stripe webhook",
				value: "Ready. Webhook signature verification is enabled at /_emdash/api/plugins/em-cash/stripe-webhook.",
			}]);
			const serialized = JSON.stringify(response);
			expect(serialized).toContain("does not disable existing-session finalization, webhooks, imports or billing portals");
			expect(serialized).not.toContain("Stripe Checkout is production-ready");
			expect(serialized).not.toContain("Live-ready.");
			expect(serialized).not.toContain(stripeSecretKey);
			const widget = await buildAdminResponse({
				repositories: createTestRepositories(), config, page: "widget:em-cash-status",
			});
			expect(widget.blocks).toEqual(expect.arrayContaining([expect.objectContaining({
				type: "stats", items: expect.arrayContaining([expect.objectContaining({ label: "Card", value: "Checkout closed" })]),
			})]));
		},
	);

	it("leaves legacy direct configs enabled when the Checkout gate is undefined", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({
				stripeSecretKey: "rk_live_admin_secret", stripeWebhookSecret: "whsec_admin_secret",
				publicSiteUrl: "https://pay.example.com", checkoutEnabled: undefined,
			}), page: "/status?ops=1",
		});
		expect(getFieldValuesByLabel(response, "Stripe Checkout").every((value) => value.startsWith("Ready."))).toBe(true);
		expect(JSON.stringify(response)).not.toContain("EM_CASH_CHECKOUT_ENABLED=false");
	});
});

describe("admin site currency", () => {
	const gbpConfig = createTestConfig({
		demoProtectedContentIds: [],
		stripeSecretKey: "sk_test_123",
		stripeWebhookSecret: "whsec_123",
		currency: "gbp",
	});

	it("warns that card checkout is off for an unsupported currency", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ demoProtectedContentIds: [], currency: "jpy" }),
			page: "/status?ops=1",
		});

		expect(response.blocks).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					type: "banner",
					title: "Setup warning",
					description:
						'EM_CASH_CURRENCY "jpy" is not supported. Use one of usd, gbp, eur, aud, cad, nzd, chf, sek, nok, dkk, sgd. Card checkout stays off until it is fixed.',
				}),
			]),
		);
	});

	it("shows pound prices in the rule summary on a pound site", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: gbpConfig,
			page: "/status",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "site-membership",
			},
		});

		expectFieldsToContain(response, [
			{ label: "Price", value: "£9.00" },
			{ label: "Yearly price", value: "£99.00" },
		]);
		expect(getFieldValuesByLabel(response, "Reader outcome").join(" ")).toContain(
			"£9.00 a month, or £99.00 a year",
		);
		const serialized = JSON.stringify(response.blocks);
		expect(serialized).toContain("Price (GBP)");
		expect(serialized).not.toContain("$9.00");
	});

	it("accepts whole and fractional pounds in the editor and clears a saved yearly price", async () => {
		const repositories = createTestRepositories();
		const site = { repositories, config: gbpConfig, page: "/status" };
		const values = {
			scopeType: "site", scopeKey: "default", model: "subscription", interval: "month",
			priceUsd: "5.00", yearlyPriceUsd: "50.75", previewWords: 150,
		};
		const creation = await buildAdminResponse({
			...site, interaction: { type: "form_submit", action_id: "save_rule", values },
		});
		expect(creation.toast?.type).toBe("success");
		const saved = await repositories.rules.findByScope("site", "default");
		expect(saved).toMatchObject({ priceUsd: 5, yearlyPriceUsd: 50.75 });

		const editing = await buildAdminResponse({
			...site, interaction: { type: "block_action", action_id: "edit_rule", value: saved!.id },
		});
		const form = editing.blocks.find((block) => block.type === "form" && block.block_id === "rule-form");
		// Block Kit gives number_input an HTML step of 1, so a minimum of
		// 0.01 rejects £5.00 in the browser before the save action fires.
		expect(form && "fields" in form && form.fields).toEqual(expect.arrayContaining([
			expect.objectContaining({ type: "text_input", action_id: "priceUsd", initial_value: "5" }),
			expect.objectContaining({ type: "text_input", action_id: "yearlyPriceUsd", initial_value: "50.75" }),
		]));

		const action = { type: "form_submit" as const, action_id: `save_rule:${saved!.id}` };
		const invalid = await buildAdminResponse({
			...site, interaction: { ...action, values: { ...values, yearlyPriceUsd: "oops" } },
		});
		expect(invalid.toast?.type).toBe("error");
		expect(await repositories.rules.get(saved!.id)).toMatchObject({ priceUsd: 5, yearlyPriceUsd: 50.75 });
		expect(invalid.blocks).toContainEqual(expect.objectContaining({
			type: "form", fields: expect.arrayContaining([
				expect.objectContaining({ action_id: "yearlyPriceUsd", initial_value: "oops" }),
			]),
		}));

		const update = await buildAdminResponse({
			...site, interaction: { ...action, values: { ...values, priceUsd: "5.25", yearlyPriceUsd: "" } },
		});
		expect(update.toast?.type).toBe("success");
		expect(await repositories.rules.get(saved!.id)).toMatchObject({ priceUsd: 5.25, yearlyPriceUsd: null });
	});

	it("shows each membership in the currency it bills in", async () => {
		const repositories = createTestRepositories();
		await repositories.subscriptions.upsert({
			id: "sub_gbp",
			stripeCustomerId: "cus_123",
			email: "reader@example.com",
			ruleId: "rule-membership",
			ruleScopeType: "site",
			ruleScopeKey: "default",
			interval: "month",
			priceUsd: 25,
			currency: "gbp",
			status: "active",
			currentPeriodEnd: "2026-12-10T00:00:00.000Z",
			paidThrough: "2026-12-10T00:00:00.000Z",
			cancelAtPeriodEnd: false,
			endedAt: null,
			createdAt: "2026-11-10T00:00:00.000Z",
			updatedAt: "2026-11-10T00:00:00.000Z",
		});

		const response = await buildAdminResponse({ repositories, config: gbpConfig, page: "/status" });

		const table = response.blocks.find(
			(block) => block.type === "table" && JSON.stringify(block).includes("subscriptions-table"),
		);
		expect(table && "rows" in table ? table.rows : []).toEqual([
			expect.objectContaining({ price: "£25.00 a month" }),
		]);
	});

	it("does not suggest x402 on a pound site", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: createTestConfig({ ...gbpConfig, creatorWallet: null }),
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "content-unlock",
			},
		});

		expectFieldsToContain(response, [
			{
				label: "x402 replay",
				value: "Not offered. x402 prices are in US dollars. Set EM_CASH_CURRENCY=usd to offer x402.",
			},
			{
				label: "x402 prerequisites",
				value: "Not applicable while this site does not charge in US dollars.",
			},
		]);
		expect(JSON.stringify(response.blocks)).not.toContain(
			"Set EM_CASH_CREATOR_WALLET to enable the x402 crypto paywall flow.",
		);
		for (const label of ["Launch readiness", "Next verification step", "Next runnable command"]) {
			const values = getFieldValuesByLabel(response, label);
			expect(values.length).toBeGreaterThan(0);
			expect(values.join(" ")).not.toContain("EM_CASH_CREATOR_WALLET");
		}
		expect(getFieldValuesByLabel(response, "Launch readiness").join(" ")).toContain(
			"Not launch-ready. Card checkout still needs a live STRIPE_SECRET_KEY",
		);
	});

	it("blocks x402-only rule models on a pound site", async () => {
		const response = await buildAdminResponse({
			repositories: createTestRepositories(),
			config: gbpConfig,
			page: "/status?ops=1",
			interaction: {
				type: "block_action",
				action_id: "load_rule_template",
				value: "collection-metered",
			},
		});

		expect(getFieldValuesByLabel(response, "Launch readiness").join(" ")).toContain(
			"This rule model is sold through x402 only.",
		);
	});
});

it("reports confirmed article signups inside the selected UTC period", async () => {
	const repositories = createTestRepositories();
	const config = createTestConfig();
	const now = new Date("2026-12-10T12:00:00Z");
	const dates = ["2026-12-03T23:59:59Z", "2026-12-04T00:00:00Z", "2026-12-10T12:00:00Z", "2026-12-11T00:00:00Z"];
	for (const [index, date] of dates.entries()) {
		await repositories.readers.recordVerifiedFree(`reader-${index}@example.invalid`, new Date(date), "posts/first");
	}
	for (const [days, count] of [[7, 2], [30, 3]]) {
		const response = await buildAdminResponse({ repositories, config, now, page: `/business/article/posts/first?window=${days}` });
		const table = response.blocks.find(block => block.type === "table" && block.block_id === "article-acquisition");
		expect(table).toMatchObject({ rows: [{ article: "posts/first", free: count, paid: 0 }] });
	}
});
