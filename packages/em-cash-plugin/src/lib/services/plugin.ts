import { HOUR_MS } from "../reader-signin-policy.js";
import { pruneRegisterViews, type RegisterViewRecord } from "../member-tools/register-view.js";
import { releaseAbandonedOffer } from "../offers/one-time-sale.js";
import { isPaymentAlert, recordPaymentAlert, type PaymentAlertHistory } from "./payment-alerts.js";
import { offersPage } from "../offers/admin.js";
import {
	dispatchGifts, giftAdmin, giftAdminSchema, giftInputSchema, giftPublic,
	giftStripeEvent, GIFT_TASK, syncFoundingLaunches,
} from "./gifts.js";
import { turnstileSettings, withTurnstileSettings } from "../turnstile.js";
import type {
	PluginAdminPage,
	PluginAdminConfig,
	PluginContext,
	PluginDefinition,
	PluginDescriptor,
	PortableTextBlock,
	PluginStorageConfig,
	RouteContext,
	StorageCollection,
} from "emdash";
import {
	after,
	createContentAccess,
	getI18nConfig,
	definePlugin,
	definePluginRoute,
	PluginRouteError,
	pluginResponse,
} from "emdash";
import { parse as parseCookie } from "cookie";
import { z } from "zod";

import { getEmCashConfig, type EmCashOptions } from "../config.js";
import { MAX_TEASER_BLOCKS } from "../access-rules.js";
import { assignedTaxonomyTerms } from "../protection-terms.js";
import { taxonomyProtectionPage } from "./taxonomy-protection.js";
import { entryIdsForSlug, protectedTermSlugs } from "./taxonomy-entries.js";
import { createRepositories } from "../repositories/index.js";
import type { ImportChunkRecord } from "../repositories/imports.js";
import type { McpAuditRecord } from "../repositories/mcp-audit.js";
import type {
	AccessRouteInput,
	AccessRouteOutput,
	AdminInteraction,
	AnalyticsEventRecord,
	BlockResponse,
	CheckoutRouteInput,
	CheckoutRouteOutput,
	ContentLocator,
	EditorAccessStatusRouteOutput,
	EntitlementRecord,
	MembershipRequestRecord,
	MembershipRequestOutput,
	MembershipRouteOutput,
	PlansRouteOutput,
	PortalRouteInput,
	PortalRouteOutput,
	ReaderRecord,
	RuleRecord,
	SignInRouteInput,
	SignInRouteOutput,
	StripeWebhookRouteOutput,
	SubscriptionRecord,
	TrustedCheckoutContent,
} from "../types.js";
import {
	EM_CASH_PACKAGE_NAME,
	EM_CASH_PLUGIN_ID,
	EM_CASH_PLUGIN_VERSION,
	EM_CASH_READER_COOKIE,
} from "../types.js";
import {
	CHECKOUT_SESSION_ID_PATTERN,
	COLLECTION_SLUG_PATTERN,
	ENTRY_ID_PATTERN,
	ENTRY_SLUG_PATTERN,
	RULE_ID_PATTERN,
	contentIdFor,
	isValidCollectionSlug,
} from "../content-locator.js";
import { consumeRateLimit, consumeCheckoutRateLimit } from "../rate-limit.js";
import { collapseLeadingSlashes, sanitizeReturnPath } from "../return-path.js";
import { emailKeyFromMemberSubjectId } from "../email.js";
import { currentSession, sessionSubjects } from "./reader-session.js";
import { MAILCHIMP_SYNC_TASK, mailchimpAudience, mailingPreferenceStatus, saveMailingConsent, syncMailchimpAudience, syncMailingConsent } from "./mailchimp.js";
import { readQuestions, saveAnswers, validateAnswers } from "../member-tools/profile.js";
import { verifiedMailboxSignIn, withConcurrentMemberWrite, withMemberWrite } from "../member-tools/member-write.js";
import { memberToolRoutes, operatorLookupPage, scheduleDelivery } from "../member-tools/routes.js";
import { accountHistory } from "../member-tools/operator.js";
import { membershipMcpRoutes, membershipMcpTools } from "./membership-mcp.js";
import { expiringAdminPage } from "./expiring-admin.js";
import { pruneMcpAuditLog } from "./mcp-audit-retention.js";
import { deliverAllMemberEvents, MEMBER_DELIVERY_TASK } from "../member-tools/delivery.js";
import { requireAdministrator } from "../member-tools/context.js";
import type { GrantBatch } from "../member-tools/bulk-grants.js";
import type { MemberNote } from "../member-tools/operator.js";
import { settleMemberPlans, type MemberPlanState } from "../member-tools/plan-events.js";
import type { StoredEvent, IntegrationDelivery } from "../member-tools/events.js";
import { membersExportRoute } from "../member-tools/export.js";
import { buildImportReport } from "./import-report.js";
import { buildAdminResponse } from "./admin.js";
import { resolveAccess } from "./access.js";
import { capabilitiesAdminPage, entitlementOperation, entitlementOperationsSchema } from "./capabilities-admin.js";
import { resolveReaderCapabilities } from "./named-capabilities.js";
import { handleTeamAction, type TeamNotice } from "./teams.js";
import { staffTeamOperation, teamActionSchema, teamStaffSchema, teamsAdminPage } from "./teams-admin.js";
import { queueMembershipNotice } from "./lifecycle-delivery.js";
import { handleCheckout, handleStripeWebhookEvent } from "./checkout.js";
import { effectiveStripeConfig, manageStripeConnection, stripeConnectionInput } from "./stripe-connection.js";
import { getCurrencyConfigurationError } from "../money.js";
import { changePlanStripePrice, isStripePriceAction } from "./plan-stripe-prices.js";
import { buildConnectionsPage, eventObjectId, recordRejectedSignature, recordSchedulerCheck, recordSignedDelivery } from "./connections.js";
import { hourlyWork, scheduledMailLimit } from "./hourly-work.js";
import {
	classifyStripeSecretKeyMode,
	getStripeClient,
	getStripeSecretKeyConfigurationError,
	safeStripeMessage,
} from "../payments/stripe.js";
import { downloadsPage } from "./download-admin.js";
import { accessConditionsPage } from "./access-conditions.js";
import { publishedFieldReader } from "./published-access-fields.js";
import { resolveEditorAccessStatus } from "./editor-access-status.js";
import { editorProtection } from "./editor-protection.js";
import { getMembershipStatus, listMembershipPlans } from "./membership-status.js";
import { ensureConfiguredRules, ensureSeededPlans } from "./plan-seeding.js";
import { retentionAdminPage } from "./retention-admin.js";
import { BillingChangeError } from "../payments/stripe-retention.js";
import { BILLING_CHANGES_TASK, ensureBillingSchedule, readerBillingChanges, staffBillingChanges, recoverBillingChanges } from "./retention.js";
import { retentionInputSchema, type BillingChange, type RetentionInput } from "./retention-policy.js";
import { lifecycleAdminPage } from "./lifecycle-admin.js";
import { ensureLifecycleSchedule, LIFECYCLE_EMAIL_TASK, readerOfferPreference, runLifecycleDeliveries } from "./lifecycle-delivery.js";
import type { LifecycleJob } from "../repositories/lifecycle-delivery.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";
import { openBillingPortal } from "./subscriptions.js";
import { completeSignIn, requestSignInLink, signOut } from "./sign-in.js";
import { freePlansAdminPage, joinFreePlan, leaveFreePlan } from "./free-plans.js";
import { applyForPlan, membershipRequestsAdminPage } from "./membership-requests.js";
import { signOutOtherSessions } from "./signout-others.js";
import { requestUsesSecureTransport } from "../http-origin.js";

export const emCashAdminPages: PluginAdminPage[] = [
	{ path: "/gifts", label: "Gifts and founding memberships", icon: "gift" },
	{ path: "/free-plans", label: "Free plans", icon: "users" },
	{ path: "/status", label: "EmDash Memberships", icon: "credit-card" },
	{ path: "/offers", label: "Coupons and limited offers", icon: "tag" },
	{ path: "/downloads", label: "Private downloads", icon: "download" },
	{ path: "/capabilities", label: "Named entitlements", icon: "key" },
	{ path: "/teams", label: "Teams", icon: "users" },
	{ path: "/access-conditions", label: "Access conditions", icon: "lock" },
	{ path: "/taxonomy-protection", label: "Tags and categories", icon: "tag" },
	{ path: "/business", label: "Business", icon: "chart-line-up" },
	{ path: "/members", label: "Members", icon: "users" },
	{ path: "/members/grants", label: "Individual grants", icon: "users" },
	{ path: "/members/requests", label: "Plan requests", icon: "users" },
	{ path: "/members/expiring", label: "Ending soon", icon: "clock" },
	{ path: "/connections", label: "Connections", icon: "link" },
	{ path: "/emails", label: "Membership emails", icon: "mail" },
	{ path: "/stripe-setup", label: "Stripe setup", icon: "credit-card" },
	{ path: "/retention", label: "Membership changes", icon: "credit-card" },
	{ path: "/import", label: "Import", icon: "upload" },
	{ path: "/member-tools", label: "Member tools", icon: "users" },
	{ path: "/import-report", label: "Reconciliation report", icon: "download" },
];

export const emCashAdminWidgets: NonNullable<PluginAdminConfig["widgets"]> = [
	{ id: "em-cash-status", title: "EmDash Memberships", size: "half" },
	{ id: "em-cash-business", title: "EmDash Memberships business", size: "half" },
];

export const emCashStorage = {
	payment_alerts: { indexes: [] },
	member_register_pages: { indexes: ["expiresAt"] },
	member_grant_batches: { indexes: ["createdAt"] },
	member_notes: { indexes: ["memberId", "createdAt"] },
	member_events: { indexes: ["type", "memberId", "occurredAt", "delivery", "nextAttempt", "fanout", "planPending"] },
	member_plan_state: { indexes: ["nextCheck", "unsettled"] },
	member_event_deliveries: { indexes: ["destination", "generation", "delivery", "nextAttempt", "queuedAt", "memberId", "hasProfile"] },
	lifecycle_jobs: { indexes: ["state", "dueAt"] },
	retention_changes: { indexes: ["state", "dueAt", "updatedAt", "membershipKey", "response"] },
	entitlements: {
		indexes: [
			"subjectId",
			"contentId",
			"status",
			"expiresAt",
			"createdAt",
			"paymentRef",
			"source",
			"giftKind",
			"teamManaged",
			"importBatchId",
		],
	},
	rules: {
		indexes: ["scopeType", "scopeKey", "model", "updatedAt", "requiredPlanId"],
	},
	readers: {
		indexes: ["stripeCustomerId", "email", "emailKey", "updatedAt"],
	},
	analytics_events: {
		indexes: ["type", "contentId", "createdAt", "method"],
	},
	subscriptions: {
		// importSource: "Check against Stripe" pages through the imported records.
		indexes: ["stripeCustomerId", "email", "status", "ruleId", "updatedAt", "importSource", "teamManaged"],
	},
	// The Restrict Content Pro importer: the members to import, up to 200 per
	// row. Rows are read and written by ID; the index lets an operator find a
	// job's rows. They hold members' email addresses and are deleted once the
	// import is done.
	import_chunks: {
		indexes: ["jobId"],
	},
	// Plans on request: one row per reader and plan, found by its
	// deterministic ID. The indexes serve the reader's own pending list, the
	// checkout gate's live-approval lookup, and the admin queue.
	membership_requests: {
		indexes: ["ruleId", "emailKey", "status", "createdAt"],
	},
	// Native MCP tool call audit records. Retention is bounded by `expiresAt`
	// (see MCP_AUDIT_RETENTION_DAYS in membership-mcp.ts); `tool` and
	// `actorId` back the "Recent MCP calls" admin panel.
	mcp_audit_log: {
		indexes: ["at", "tool", "actorId", "expiresAt"],
	},
} satisfies PluginStorageConfig;

type EmCashStorageConfig = typeof emCashStorage;
export type EmCashStorageCollections = {
	payment_alerts: StorageCollection<PaymentAlertHistory>;
	member_events: StorageCollection<StoredEvent>;
	member_plan_state: StorageCollection<MemberPlanState>;
	member_event_deliveries: StorageCollection<IntegrationDelivery>;
	member_notes: StorageCollection<MemberNote>;
	member_register_pages: StorageCollection<RegisterViewRecord>;
	member_grant_batches: StorageCollection<GrantBatch>;
	lifecycle_jobs: StorageCollection<LifecycleJob>;
	retention_changes: StorageCollection<BillingChange>;
	entitlements: StorageCollection<EntitlementRecord>;
	rules: StorageCollection<RuleRecord>;
	readers: StorageCollection<ReaderRecord>;
	analytics_events: StorageCollection<AnalyticsEventRecord>;
	subscriptions: StorageCollection<SubscriptionRecord>;
	import_chunks: StorageCollection<ImportChunkRecord>;
	membership_requests: StorageCollection<MembershipRequestRecord>;
	mcp_audit_log: StorageCollection<McpAuditRecord>;
};
type EmCashPluginContext = PluginContext<EmCashStorageConfig> & {
	storage: EmCashStorageCollections;
};
type EmCashRouteContext<TInput> = Omit<RouteContext<TInput>, "storage"> &
	EmCashPluginContext & {
		input: TInput;
		request: Request;
		requestMeta: RouteContext["requestMeta"];
	};

/*
 * The access route is public. A caller names an entry and nothing about it:
 * the server loads the published entry and derives its content ID, title
 * and URL, so a caller cannot pair one entry's price with another's access.
 */
const contentLocatorSchema = z.object({
	collection: z.string().regex(COLLECTION_SLUG_PATTERN),
	entryId: z.string().regex(ENTRY_ID_PATTERN),
	slug: z.string().regex(ENTRY_SLUG_PATTERN),
});

export const accessInputSchema = z.object({
	locator: contentLocatorSchema,
	requestKind: z.enum(["browser", "programmatic"]),
});

const returnPathSchema = z.string().min(1).max(2048);
const intervalSchema = z.enum(["month", "year"]);

/*
 * "create" has two forms, and a request must be exactly one of them. Each
 * form forbids the other's identifying keys, so a mixed request matches
 * neither and is rejected with a 400. Unknown keys such as a hostile
 * `priceUsd` are stripped: the server never reads a price from the browser.
 */
const entryCheckoutSchema = z.object({
	promotionCode: z.string().trim().regex(/^[A-Za-z0-9]{1,48}$/).optional(),
	action: z.literal("create"),
	collection: z.string().regex(COLLECTION_SLUG_PATTERN),
	entryId: z.string().regex(ENTRY_ID_PATTERN),
	slug: z.string().regex(ENTRY_SLUG_PATTERN),
	interval: intervalSchema.optional(),
	returnPath: returnPathSchema.optional(),
	ruleId: z.never().optional(),
});

const planCheckoutSchema = z.object({
	promotionCode: z.string().trim().regex(/^[A-Za-z0-9]{1,48}$/).optional(),
	quantity: z.number().int().min(1).max(500).optional(),
	origin: contentLocatorSchema.optional(),
	action: z.literal("create"),
	ruleId: z.string().regex(RULE_ID_PATTERN),
	interval: intervalSchema.optional(),
	returnPath: returnPathSchema,
	collection: z.never().optional(),
	entryId: z.never().optional(),
	slug: z.never().optional(),
});

export const checkoutInputSchema = z.union([
	entryCheckoutSchema,
	planCheckoutSchema,
	z.object({
		action: z.literal("finalize"),
		sessionId: z.string().regex(CHECKOUT_SESSION_ID_PATTERN),
		mode: z.literal("subscription").optional(),
	}),
]);

/*
 * Plans on request: a verified reader applies for a plan that needs
 * approval, optionally answering the site's profile questions.
 */
export const membershipRequestInputSchema = z.object({
	action: z.literal("apply"),
	ruleId: z.string().regex(RULE_ID_PATTERN),
	answers: z
		.record(z.string().max(40), z.union([z.string().max(1500), z.boolean(), z.array(z.string().max(100)).max(30)]))
		.optional(),
});

/** Joinable free plans: a verified reader joins in one click, or leaves one they joined. */
export const freePlanInputSchema = z.discriminatedUnion("action", [
	z.object({ action: z.literal("join"), ruleId: z.string().regex(RULE_ID_PATTERN) }),
	z.object({ action: z.literal("leave"), ruleId: z.string().regex(RULE_ID_PATTERN) }),
]);

export const portalInputSchema = z.object({
	returnPath: z.string().max(2048).optional(),
	ruleId: z.string().regex(RULE_ID_PATTERN).optional(),
	membershipKey: z.string().regex(/^[a-f0-9]{64}$/).optional(),
});

/*
 * The public sign-in route. The browser may send an address to mail a link
 * to (and where to go afterwards), the token from a link, or nothing to sign
 * out. Unknown keys are stripped. An address never grants anything: only
 * completing a link does.
 */
const signInReturnPathSchema = z
	.string()
	.min(1)
	.max(2048)
	.refine((value) => sanitizeReturnPath(value) === value, {
		message: "The return path must be a path on this site.",
	});

const signInChallengeFields = {
	website: z.string().max(512).optional(),
	humanToken: z.string().max(2048).optional(),
};

export const signInInputSchema = z.discriminatedUnion("action", [
	z.object({
		answers: z.record(z.string().max(40), z.union([z.string().max(1500), z.boolean(), z.array(z.string().max(100)).max(30)])).optional(),
		...signInChallengeFields,
		action: z.literal("request-signup"),
		email: z.string().max(320),
		returnPath: signInReturnPathSchema.optional(),
		origin: contentLocatorSchema.optional(),
	}),
	z.object({
		...signInChallengeFields,
		action: z.enum(["request", "request-purchase"]),
		email: z.string().max(320),
		returnPath: signInReturnPathSchema.optional(),
	}),
	z.object({
		action: z.literal("complete"),
		token: z.string().max(256),
	}),
	z.object({
		action: z.literal("signout"),
	}),
	z.object({
		action: z.literal("signout-others"),
	}),
]);

const adminInputSchema = z.object({
	type: z.enum(["page_load", "block_action", "form_submit"]),
	page: z.string().optional(),
	action_id: z.string().optional(),
	block_id: z.string().optional(),
	value: z.unknown().optional(),
	values: z.record(z.string(), z.unknown()).optional(),
});

const editorStatusInputSchema = z.object({
	entryId: z.string().regex(ENTRY_ID_PATTERN).optional(),
	collection: z.string().regex(COLLECTION_SLUG_PATTERN),
	slug: z.string().min(1),
	title: z.string().min(1),
});

const editorProtectionInputSchema = z.object({
	collection: z.string().regex(COLLECTION_SLUG_PATTERN),
	entryId: z.string().regex(ENTRY_ID_PATTERN),
	protect: z.object({
		scope: z.enum(["content", "collection", "tag", "category"]),
		termId: z.string().min(1).max(128).optional(),
		planId: z.string().regex(RULE_ID_PATTERN).nullable(),
		expectedPlanId: z.string().min(1).max(128).nullable().optional(),
	}).optional(),
	// The Membership protection field's quick choice: always free, any
	// signed-in reader, or a plan, plus the teaser length in paragraphs.
	quickProtect: z.object({
		access: z.enum(["free", "signed_in", "plan", "none"]),
		planId: z.string().regex(RULE_ID_PATTERN).optional(),
		previewBlocks: z.number().int().min(0).max(MAX_TEASER_BLOCKS).nullable().optional(),
		expectedAccess: z.enum(["free", "signed_in", "plan", "none"]).optional(),
		expectedPlanId: z.string().nullable().optional(),
		expectedPreviewBlocks: z.number().int().nullable().optional(),
	}).optional(),
});

const distributionInputSchema = z.object({
	collection: z.string().regex(COLLECTION_SLUG_PATTERN),
	slugs: z.array(z.string().min(1)).max(100),
});

async function editorProtectionRouteHandler(
	ctx: EmCashRouteContext<z.infer<typeof editorProtectionInputSchema>>,
) {
	// Check the host-attested identity as well as the route's permission.
	// EmDash role levels 40 and 50 can publish any entry.
	if (ctx.user?.role !== 40 && ctx.user?.role !== 50) {
		throw new PluginRouteError("FORBIDDEN", "Only editors or administrators can manage protection.", 403);
	}
	const { collection, entryId, protect, quickProtect } = ctx.input;
	const item = await ctx.content?.get(collection, entryId);
	if (!item || item.status !== "published" || !item.slug) {
		throw new PluginRouteError("NOT_FOUND", "Publish this entry before managing reader access.", 404);
	}
	const slug = item.slug;
	const entry = {
		collection, entryId, slug, contentId: contentIdFor(collection, slug),
		title: typeof item.data.title === "string" ? item.data.title : slug,
		terms: await assignedTerms(ctx, collection, entryId),
		url: await resolveEntryUrl(ctx, { collection, entryId, slug }, ctx.request),
		translationGroup: item.translationGroup,
	};
	return editorProtection({
		repositories: repositoriesFromContext(ctx), config: await effectiveStripeConfig(ctx.kv, getEmCashConfig()),
		request: ctx.request, entry, protect, quickProtect,
		readFields: publishedFieldReader(ctx.schema, collection, item),
		body: Array.isArray(item.data.content) ? item.data.content as PortableTextBlock[] : [],
	});
}

async function distributionRouteHandler(
	ctx: EmCashRouteContext<z.infer<typeof distributionInputSchema>>,
) {
	const repositories = repositoriesFromContext(ctx);
	await ensureConfiguredRules({ repositories, config: getEmCashConfig(), nowIso: new Date().toISOString(), requireReady: true });
	const { collection, slugs } = ctx.input;
	if ((await repositories.rules.listPathRules()).length) {
		const protectedSlugs: string[] = [];
		for (const slug of slugs) {
			const ids = await entryIdsForSlug(collection, slug);
			if (ids.length !== 1) { protectedSlugs.push(slug); continue; }
			const entryId = ids[0];
			const entry = await resolvePublishedCheckoutContent(ctx, { collection, entryId, slug }, ctx.request);
			if (!entry || (await repositories.rules.resolveScopeForContent(collection, entry.contentId, entry.terms, entry.url,
				{ entryId, translationGroup: entry.translationGroup })).length) {
				protectedSlugs.push(slug);
			}
		}
		return { slugs: protectedSlugs };
	}
	const ids = await repositories.rules.protectedContentIds(collection, slugs.map((slug) => contentIdFor(collection, slug)));
	const protectedSlugs = new Set(ids.map((id) => id.slice(collection.length + 1)));
	const remaining = slugs.filter((slug) => !protectedSlugs.has(slug));
	if (remaining.length) {
		const termRules = await repositories.rules.listTermProtections();
		if (termRules.length) {
			for (const slug of await protectedTermSlugs(collection, remaining, termRules)) {
				protectedSlugs.add(slug);
			}
		}
	}
	return { slugs: [...protectedSlugs] };
}

function repositoriesFromContext(ctx: {
	storage: EmCashStorageCollections;
	kv: EmCashPluginContext["kv"];
}) {
	return createRepositories({
		storage: {
			lifecycle_jobs: ctx.storage.lifecycle_jobs,
			retention_changes: ctx.storage.retention_changes,
			entitlements: ctx.storage.entitlements,
			rules: ctx.storage.rules,
			readers: ctx.storage.readers,
			analytics_events: ctx.storage.analytics_events,
			subscriptions: ctx.storage.subscriptions,
			import_chunks: ctx.storage.import_chunks,
			membership_requests: ctx.storage.membership_requests,
			member_events: ctx.storage.member_events,
			member_event_deliveries: ctx.storage.member_event_deliveries,
			member_plan_state: ctx.storage.member_plan_state,
			mcp_audit_log: ctx.storage.mcp_audit_log,
		},
		kv: ctx.kv,
	});
}

/**
 * The entry's public URL on this site. EmDash knows a collection's URL
 * pattern when it is routable; otherwise `/<collection>/<slug>` is assumed.
 * Only the path is kept, so the URL is always on the requesting site.
 */
async function resolveEntryUrl(
	ctx: Pick<EmCashPluginContext, "content"> & Partial<Pick<EmCashPluginContext, "storage" | "kv" | "site">>,
	locator: ContentLocator,
	request: Request,
): Promise<string> {
	const fallback = new URL(`/${locator.collection}/${locator.slug}`, request.url).toString();
	const pathRulesExist = async () => ctx.storage && ctx.kv &&
		(await repositoriesFromContext({ storage: ctx.storage, kv: ctx.kv }).rules.listPathRules()).length > 0;
	try {
		let publicUrl = await ctx.content?.getPublicUrl?.(locator.collection, locator.entryId);
		// The in-process manager can omit the site URL. Use EmDash's route builder
		// for path matches and refusal return links, including localized URLs.
		if (!publicUrl && !ctx.site?.url && ctx.storage && ctx.kv) {
			const { getDb } = await import("emdash/runtime");
			const content = createContentAccess(await getDb(), {
				site: { name: "", url: new URL(request.url).origin, locale: getI18nConfig()?.defaultLocale ?? "en" },
			});
			publicUrl = await content.getPublicUrl?.(locator.collection, locator.entryId);
		}
		if (typeof publicUrl !== "string" || !publicUrl) return fallback;
		const pathname = collapseLeadingSlashes(new URL(publicUrl, request.url).pathname);
		return new URL(pathname, request.url).toString();
	} catch {
		if (await pathRulesExist()) {
			throw new PluginRouteError("PATH_UNAVAILABLE", "EmDash could not determine this entry's canonical path.", 503);
		}
		return fallback;
	}
}

async function assignedTerms(ctx: EmCashPluginContext, collection: string, entryId: string) {
	if (ctx.taxonomies) return assignedTaxonomyTerms(await ctx.taxonomies.getEntryTerms(collection, entryId));
	// Older hosts may omit the capability. Only serve a legacy site without term rules.
	if ((await repositoriesFromContext(ctx).rules.listTermProtections()).length) {
		throw new PluginRouteError("TAXONOMIES_UNAVAILABLE", "EmDash could not check this entry’s taxonomy terms.", 503);
	}
	return [];
}

async function publishedEntryForLocator(
	ctx: EmCashPluginContext,
	locator: ContentLocator,
) {
	if (!ctx.content) {
		throw new Error("EmDash Memberships requires the content:read capability.");
	}
	if (!isValidCollectionSlug(locator.collection)) return null;
	let item: Awaited<ReturnType<NonNullable<EmCashPluginContext["content"]>["get"]>>;
	try {
		item = await ctx.content.get(locator.collection, locator.entryId);
	} catch {
		// An unknown collection has no table to read. Treat it as no entry.
		return null;
	}
	if (!item || item.status !== "published" || item.slug !== locator.slug) return null;
	return item;
}

export async function resolvePublishedCheckoutContent(
	ctx: EmCashPluginContext,
	locator: ContentLocator,
	request: Request,
): Promise<TrustedCheckoutContent | null> {
	const item = await publishedEntryForLocator(ctx, locator);
	if (!item) return null;
	const title = item.data.title;
	return {
		collection: locator.collection,
		entryId: locator.entryId,
		slug: locator.slug,
		contentId: contentIdFor(locator.collection, locator.slug),
		title: typeof title === "string" && title.trim() ? title.trim() : locator.slug,
		readFields: publishedFieldReader(ctx.schema, locator.collection, item),
		terms: await assignedTerms(ctx, locator.collection, locator.entryId),
		url: await resolveEntryUrl(ctx, locator, request),
		translationGroup: item.translationGroup,
	};
}

async function accessRouteHandler(
	ctx: EmCashRouteContext<AccessRouteInput>,
): Promise<AccessRouteOutput> {
	const content = await resolvePublishedCheckoutContent(ctx, ctx.input.locator, ctx.request);
	if (!content) {
		throw new PluginRouteError(
			"NOT_FOUND",
			"No published entry matches this locator.",
			404,
		);
	}
	const repositories = repositoriesFromContext(ctx);
	const decision = await resolveAccess({
		repositories,
		config: await effectiveStripeConfig(ctx.kv, getEmCashConfig()),
		content,
		readFields: content.readFields,
		request: ctx.request,
		requestKind: ctx.input.requestKind,
	});
	if (decision.rule) {
		const { stripePriceChange, lastStripePriceChange, stripePrices, ...publicRule } = decision.rule;
		return { decision: { ...decision, rule: publicRule } };
	}
	return { decision };
}

/**
 * What membership emails need from a request: EmDash's email sender
 * (undefined without a provider, and then nothing is sent), the site's
 * name, the log, and a way to send after the response so a webhook's
 * answer never waits on the mail provider.
 */
function membershipEmailRuntime(
	ctx: Pick<EmCashPluginContext, "email" | "site" | "log" | "cron">,
): MembershipEmailRuntime {
	return {
		sender: ctx.email ?? null,
		siteName: ctx.site?.name ?? null,
		log: ctx.log,
		defer: (task) => after(task),
		ensureLifecycleSchedule: () => ensureLifecycleSchedule(ctx.cron),
	};
}

/**
 * Starting a checkout and opening the billing portal share one bucket.
 * Checkout returns have their own, so neither can use up the other's
 * allowance.
 */
type RateLimitBucket =
	| "gift"
	| "payment"
	| "checkout-return"
	| "signin"
	| "signin-complete"
	| "signout-others"
	| "team"
	| "billing-change"
	| "plan-request"
	| "free-plan";

/**
 * Every route here that calls Stripe for an anonymous visitor allows ten
 * attempts a minute per client and bucket. A client is its IP address when
 * EmDash can determine one, otherwise its reader cookie. Without either, a
 * checkout return is counted against its own session ID rather than one
 * bucket shared by every cookieless visitor.
 */
async function enforcePaymentRateLimit(
	ctx: Pick<EmCashRouteContext<unknown>, "request" | "requestMeta" | "kv">,
	action: string,
	bucket: RateLimitBucket = "payment",
	fallbackIdentity?: string,
): Promise<string | null> {
	const readerId =
		parseCookie(ctx.request.headers.get("cookie") ?? "")[EM_CASH_READER_COOKIE] ?? null;
	const client = ctx.requestMeta.ip
		? `ip:${ctx.requestMeta.ip}`
		: readerId
			? `reader:${readerId}`
			: fallbackIdentity
				? `fallback:${fallbackIdentity}`
				: "anonymous";
	const identity = bucket === "payment" ? client : `${bucket}|${client}`;
	const perHour = bucket === "signin" ? getEmCashConfig().readerSignIn.maxLinksPerIpPerHour : undefined;
	const rateLimit = perHour === undefined
		? await consumeCheckoutRateLimit({ kv: ctx.kv, identity })
		: await consumeRateLimit({ kv: ctx.kv, namespace: "signin-client-hour", identity: client, max: perHour, windowMs: HOUR_MS });
	if (!rateLimit.allowed) {
		throw new PluginRouteError(
			"RATE_LIMITED",
			`Too many ${action} attempts. Try again in ${rateLimit.retryAfterSeconds} seconds.`,
			429,
			{ retryAfterSeconds: rateLimit.retryAfterSeconds },
		);
	}
	return readerId;
}

async function teamRuntime(ctx: EmCashRouteContext<unknown>) {
	const repositories = repositoriesFromContext(ctx);
	const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
	const emails = membershipEmailRuntime(ctx);
	return {
		repositories, config, emails, kv: ctx.kv,
		withMemberWrite: <T>(email: string, write: () => Promise<T>) => withMemberWrite(ctx.kv, email, write),
		notice: async (notice: TeamNotice) => {
			await queueMembershipNotice({ ...notice, repositories, config, runtime: emails,
				planName: (await repositories.rules.get(notice.planId))?.name ?? "Membership" });
		},
	};
}

async function checkoutRouteHandler(
	ctx: EmCashRouteContext<CheckoutRouteInput>,
): Promise<CheckoutRouteOutput> {
	const readerId =
		ctx.input.action === "create"
			? await enforcePaymentRateLimit(ctx, "checkout")
			: await enforcePaymentRateLimit(
					ctx,
					"checkout return",
					"checkout-return",
					ctx.input.sessionId,
				);
	const repositories = repositoriesFromContext(ctx);
	const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
	const checkout = () => handleCheckout({
		repositories,
		config,
		request: ctx.request,
		payload: ctx.input,
		readerId,
		emails: membershipEmailRuntime(ctx),
		resolveContent: (locator) =>
			resolvePublishedCheckoutContent(ctx, locator, ctx.request),
	}).catch((error: unknown) => {
		// In particular, account-side reads during a checkout return can fail after
		// key revocation. Never pass an SDK authentication error to the host logger.
		if (String((error as { type?: string } | null)?.type).startsWith("Stripe")) {
			return { enabled: true, error: safeStripeMessage(error, "Stripe could not verify this checkout.") };
		}
		throw error;
	});
	if (ctx.input.action === "create") {
		const session = await currentSession(repositories, ctx.request);
		const mailboxes = session?.session.subjects.filter(subject => subject.subjectType === "member") ?? [];
		const email = mailboxes.length === 1 ? emailKeyFromMemberSubjectId(mailboxes[0]!.subjectId) : null;
		if (email) return withConcurrentMemberWrite(ctx.kv, email, checkout);
	}
	return checkout();
}

async function portalRouteHandler(
	ctx: EmCashRouteContext<PortalRouteInput>,
): Promise<PortalRouteOutput> {
	await enforcePaymentRateLimit(ctx, "billing portal");
	return openBillingPortal({
		repositories: repositoriesFromContext(ctx),
		config: await effectiveStripeConfig(ctx.kv, getEmCashConfig()),
		request: ctx.request,
		returnPath: ctx.input?.returnPath,
		ruleId: ctx.input?.ruleId,
		membershipKey: ctx.input?.membershipKey,
	});
}

async function membershipRouteHandler(
	ctx: EmCashRouteContext<unknown>,
): Promise<MembershipRouteOutput> {
	const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
	const status = await getMembershipStatus({
		repositories: repositoriesFromContext(ctx),
		request: ctx.request,
		currency: config.currency,
	});
	return {
		...status,
		stripeCheckoutAvailable: config.checkoutEnabled !== false && !getStripeSecretKeyConfigurationError(config.stripeSecretKey) &&
			!getCurrencyConfigurationError(config) && !!config.stripeWebhookSecret?.startsWith("whsec_"),
	};
}

/**
 * Requesting a link and completing one are rate limited per client, each in
 * its own bucket. Requests are also limited per address inside the service,
 * where the limit cannot reveal whether the address is known. The email is
 * sent after the response, so the response takes the same time either way.
 */
async function signInRouteHandler(
	ctx: EmCashRouteContext<SignInRouteInput>,
): Promise<SignInRouteOutput> {
	const repositories = repositoriesFromContext(ctx);
	switch (ctx.input.action) {
		case "request":
		case "request-signup":
		case "request-purchase": {
			await enforcePaymentRateLimit(ctx, "sign-in", "signin");
			const origin = ctx.input.action === "request-signup" && ctx.input.origin;
			const signupOrigin = origin && ctx.content && await publishedEntryForLocator(ctx, origin)
				? contentIdFor(origin.collection, origin.slug) : undefined;
			return requestSignInLink({
				repositories,
				config: await withTurnstileSettings(getEmCashConfig(), ctx.settings),
				request: ctx.request,
				email: ctx.input.email,
				signupAnswers: ctx.input.action === "request-signup" ? validateAnswers((await readQuestions(ctx.kv)).questions.filter((q) => q.atSignup), ctx.input.answers ?? {}, true) : undefined,
				website: ctx.input.website,
				humanToken: ctx.input.humanToken,
				signupOrigin,
				purpose: ctx.input.action === "request-purchase" ? "purchase" : ctx.input.action === "request-signup" ? "signup" : "signin",
				returnPath: ctx.input.returnPath,
				// Undefined unless the plugin declares `email:send` and the site
				// has an email provider selected.
				emailSender: ctx.email ?? null,
				siteName: ctx.site?.name ?? null,
				defer: (task) => after(task),
				log: ctx.log,
			});
		}
		case "complete":
			await enforcePaymentRateLimit(ctx, "sign-in", "signin-complete");
			return completeSignIn({ repositories, request: ctx.request, token: ctx.input.token,
				withVerifiedMailbox: (email, issuedAt, finish) => verifiedMailboxSignIn(ctx.kv, email, issuedAt, finish),
				onSignupConfirmed: async (email, answers) => { await saveAnswers(ctx.kv, email, answers, { fillOnly: true }); },
				teamNotice: (await teamRuntime(ctx)).notice, teamLog: ctx.log, accountPath: getEmCashConfig().signInPath,
			});
		case "signout":
			return signOut({ repositories, request: ctx.request });
		case "signout-others":
			await enforcePaymentRateLimit(ctx, "sign-out-others", "signout-others");
			return signOutOtherSessions({
				repositories,
				kv: ctx.kv,
				request: ctx.request,
				secureCookies: requestUsesSecureTransport(ctx.request),
				now: new Date(),
			});
	}
}

async function plansRouteHandler(ctx: EmCashRouteContext<unknown>): Promise<PlansRouteOutput> {
	const repositories = repositoriesFromContext(ctx);
	const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
	// A membership page can be the first thing a new site serves, so the
	// configured plans must exist before they are listed. Free once seeded.
	await ensureSeededPlans({ repositories, config });
	return {
		plans: await listMembershipPlans({ repositories, config }),
	};
}

/**
 * Plans on request: a verified reader applies for a plan that needs
 * approval. Rate limited like the other reader-facing POST routes; the
 * response never says whether this reader already had an application.
 */
async function membershipRequestRouteHandler(
	ctx: EmCashRouteContext<z.infer<typeof membershipRequestInputSchema>>,
): Promise<MembershipRequestOutput> {
	await enforcePaymentRateLimit(ctx, "plan application", "plan-request");
	const { questions } = await readQuestions(ctx.kv);
	return applyForPlan({
		repositories: repositoriesFromContext(ctx),
		request: ctx.request,
		ruleId: ctx.input.ruleId,
		answers: ctx.input.answers,
		profileQuestions: questions,
	});
}

/** Joinable free plans: one click to join, through the ordinary grant path; one click to leave. */
async function freePlanRouteHandler(
	ctx: EmCashRouteContext<z.infer<typeof freePlanInputSchema>>,
): Promise<{ ok: boolean; message?: string; error?: string }> {
	await enforcePaymentRateLimit(ctx, "free plan", "free-plan");
	const repositories = repositoriesFromContext(ctx);
	return ctx.input.action === "join"
		? joinFreePlan({ repositories, request: ctx.request, ruleId: ctx.input.ruleId })
		: leaveFreePlan({ repositories, request: ctx.request, ruleId: ctx.input.ruleId });
}

async function adminRouteHandler(
	ctx: EmCashRouteContext<AdminInteraction>,
): Promise<BlockResponse> {
	const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
	if (ctx.input.page?.startsWith("/members")) requireAdministrator(ctx);
	if (ctx.input.page === "/members/expiring") return expiringAdminPage({ repositories: repositoriesFromContext(ctx), config, kv: ctx.kv }, ctx.input);
	if (ctx.input.page === "/retention") return retentionAdminPage({ repositories: repositoriesFromContext(ctx), kv: ctx.kv, config, cron: ctx.cron, emails: membershipEmailRuntime(ctx) }, ctx, ctx.input);
	if (ctx.input.page === "/emails") return lifecycleAdminPage(ctx, ctx.input, config, repositoriesFromContext(ctx).membershipEmails);
	if (ctx.input.page === "/connections") return buildConnectionsPage(ctx, await withTurnstileSettings(config, ctx.settings));
	const repositories = repositoriesFromContext(ctx);
	if (ctx.input.page === "/members/requests") {
		const actorId = requireAdministrator(ctx);
		return membershipRequestsAdminPage({ repositories, config, emails: membershipEmailRuntime(ctx), ui: ctx.input, actorId });
	}
	if (ctx.input.page === "/free-plans") {
		if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage free plans.", 403);
		return freePlansAdminPage(repositories, ctx.input);
	}
	if (ctx.input.page === "/offers") {
		if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage coupons and offers.", 403);
		return offersPage(repositories, config, ctx.input);
	}
	if (ctx.input.page === "/teams") {
		if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage teams.", 403);
		return teamsAdminPage({ ...await teamRuntime(ctx), actor: ctx.user.id, interaction: ctx.input });
	}
	if (ctx.input.page === "/capabilities") {
		if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage named entitlements.", 403);
		return capabilitiesAdminPage({ repositories, kv: ctx.kv, actor: ctx.user.id, interaction: ctx.input, currency: config.currency });
	}
	if (ctx.input.page === "/downloads") {
		if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage private downloads.", 403);
		return downloadsPage(repositories, ctx.kv, config, ctx.input);
	}
	if (ctx.input.page === "/access-conditions") {
		if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage access conditions.", 403);
		const render = (interaction: AdminInteraction) => accessConditionsPage(repositories, config, interaction, ctx.schema, ctx.taxonomies);
		try {
			return await render(ctx.input);
		} catch (error) {
			// Block Kit replaces the entire page on an HTTP error. Return the same
			// form for native submissions so the publisher can correct their input.
			if (ctx.input.type !== "form_submit" || !ctx.input.block_id || !(error instanceof PluginRouteError) ||
				!["INVALID_READER_RULE", "INVALID_ACCESS_CONDITIONS"].includes(error.code)) throw error;
			const page = await render({ type: "page_load", values: { ruleId: ctx.input.values?.ruleId } });
			return { ...page, toast: { type: "error", message: error.message } };
		}
	}
	if (ctx.input.page === "/taxonomy-protection") {
		if (ctx.user?.role !== 50) {
			throw new PluginRouteError("FORBIDDEN", "Only administrators can manage site-wide taxonomy settings.", 403);
		}
		if (!ctx.taxonomies) {
			throw new PluginRouteError("TAXONOMIES_UNAVAILABLE", "This EmDash installation does not provide taxonomy access.", 503);
		}
		return taxonomyProtectionPage(repositories, getEmCashConfig(), ctx.taxonomies, ctx.input);
	}
	const priceChange = isStripePriceAction(ctx.input.action_id)
		? await changePlanStripePrice(ctx, ctx.input, repositories.rules, repositories.offers, config) : null;
	const page = await buildAdminResponse({
		repositories,
		config,
		page: ctx.input.page ?? "/status",
		interaction: priceChange ? { type: "block_action", action_id: "edit_rule", value: priceChange.ruleId } : ctx.input,
		emailAvailable: Boolean(ctx.email),
		actorId: ctx.user?.id ?? null,
		canDownloadReport: ctx.user?.role === 50,
		canManageStripePrices: ctx.user?.role === 50,
	});
	return priceChange ? { ...page, toast: priceChange.toast } : page;
}

async function stripeWebhookRouteHandler(
	ctx: EmCashRouteContext<Uint8Array>,
): Promise<ReturnType<typeof pluginResponse>> {
	const repositories = repositoriesFromContext(ctx);
	const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
	const secretKeyError = getStripeSecretKeyConfigurationError(config.stripeSecretKey);
	if (secretKeyError || !config.stripeWebhookSecret?.startsWith("whsec_")) {
		return pluginResponse({
			status: 503,
			headers: { "content-type": "application/json" },
			body: {
				kind: "text",
				value: JSON.stringify({
					error:
						secretKeyError ??
						"Stripe webhook support requires a valid STRIPE_WEBHOOK_SECRET.",
				}),
			},
		});
	}
	const signature = ctx.request.headers.get("stripe-signature");
	if (!signature) {
		return pluginResponse({
			status: 400,
			headers: { "content-type": "application/json" },
			body: { kind: "text", value: JSON.stringify({ error: "Missing Stripe signature." }) },
		});
	}
	const stripe = getStripeClient(config);
	if (!stripe) {
		return pluginResponse({ status: 503 });
	}
	let event: Awaited<ReturnType<typeof stripe.webhooks.constructEventAsync>>;
	try {
		event = await stripe.webhooks.constructEventAsync(
			new TextDecoder().decode(ctx.input),
			signature,
			config.stripeWebhookSecret,
		);
	} catch {
		try {
			await recordRejectedSignature(ctx, config);
		} catch {
			ctx.log.warn("Could not record the rejected webhook signature timestamp.");
		}
		return pluginResponse({
			status: 400,
			headers: { "content-type": "application/json" },
			body: {
				kind: "text",
				value: JSON.stringify({ error: "Unable to verify Stripe webhook." }),
			},
		});
	}
	if (config.stripeAccountId) {
		const wrongAccount = (candidate: typeof event) =>
			(candidate.account && candidate.account !== config.stripeAccountId) ||
			candidate.livemode !== (classifyStripeSecretKeyMode(config.stripeSecretKey) === "live");
		if (wrongAccount(event)) return pluginResponse({ status: 400 });
		if (config.stripeVerifyEventAccount) {
			// Stripe does not return an existing endpoint's secret. Process only the event
			// read in this account, even if the operator pasted a different endpoint's secret.
			try {
				const confirmed = await stripe.events.retrieve(event.id, { timeout: 5_000, maxNetworkRetries: 0 });
				if (confirmed.id !== event.id || confirmed.type !== event.type || wrongAccount(confirmed) ||
					confirmed.created !== event.created || eventObjectId(confirmed) !== eventObjectId(event)) return pluginResponse({ status: 400 });
				event = confirmed;
			} catch (error) {
				return pluginResponse({ status: (error as { statusCode?: number })?.statusCode === 404 ? 400 : 503 });
			}
		}
	}
	// A diagnostics write failure must never prevent normal webhook processing.
	try {
		await recordSignedDelivery(ctx, config, event);
	} catch {
		ctx.log.warn("Could not record Stripe delivery evidence.");
	}
	const sessionId =
		event.data.object && typeof event.data.object === "object" && "id" in event.data.object
			? String(event.data.object.id)
			: undefined;
	if (isPaymentAlert(event)) {
		try {
			const intent = await recordPaymentAlert({ store: ctx.storage.payment_alerts, repositories, stripe, config, event });
			return pluginResponse({
				status: intent ? 200 : 202,
				headers: { "content-type": "application/json" },
				body: { kind: "text", value: JSON.stringify({ data: {
					enabled: true, status: intent ? "processed" : "ignored", processedSessionId: sessionId ?? null,
					message: intent ? "Stripe payment alert recorded." : "No matching Stripe payment.",
				} }) },
			});
		} catch {
			return pluginResponse({ status: 503 });
		}
	}
	const released = await releaseAbandonedOffer(repositories, config, event);
	const result: StripeWebhookRouteOutput = released
		? { enabled: true, status: "processed", message: "Offer checkout reconciled.", processedSessionId: sessionId ?? null }
		: await giftStripeEvent(repositories, event, config)
		? { enabled: true, status: "processed", message: "Gift event processed.", processedSessionId: sessionId ?? null }
		: await handleStripeWebhookEvent({
		repositories,
		config,
		eventType: event.type, eventId: event.id, eventCreated: event.created,
		sessionId,
		// Safe to act on: the signature over the raw body was verified above.
		eventObject: event.data.object,
		resolveContent: (locator) =>
			resolvePublishedCheckoutContent(ctx, locator, ctx.request),
		emails: membershipEmailRuntime(ctx),
		kv: ctx.kv,
	});
	const status =
		result.status === "processed"
			? 200
			: result.status === "failed"
				? 500
				: result.status === "disabled"
					? 503
					: 202;
	return pluginResponse({
		status,
		headers: { "content-type": "application/json" },
		body: { kind: "text", value: JSON.stringify({ data: result }) },
	});
}

async function editorStatusRouteHandler(
	ctx: EmCashRouteContext<z.infer<typeof editorStatusInputSchema>>,
): Promise<EditorAccessStatusRouteOutput> {
	const repositories = repositoriesFromContext(ctx);
	const { collection, slug } = ctx.input;
	let entryId = ctx.input.entryId;
	async function idForSlug() {
		const ids = await entryIdsForSlug(collection, slug);
		if (ids.length > 1) {
			throw new PluginRouteError("ENTRY_ID_REQUIRED", "Several entries share this slug. Reload the editor to select the exact entry.", 409);
		}
		if (!ids.length) throw new PluginRouteError("NOT_FOUND", "No matching entry was found.", 404);
		return ids[0];
	}
	if (!entryId && ((await repositories.rules.listTermProtections()).length || (await repositories.rules.listPathRules()).length)) {
		entryId = await idForSlug();
	}
	const item = entryId ? await ctx.content?.get(collection, entryId) : null;
	if (entryId && item?.slug !== slug) throw new PluginRouteError("NOT_FOUND", "No matching entry was found.", 404);
	return resolveEditorAccessStatus({
		readFields: item ? publishedFieldReader(ctx.schema, collection, item) : async () => {
			// Older editors send only a slug. Resolve it only when a field rule needs it.
			const published = await publishedEntryForLocator(ctx, { collection, slug, entryId: await idForSlug() });
			return published ? publishedFieldReader(ctx.schema, collection, published)() : new Map();
		},
		terms: entryId ? await assignedTerms(ctx, collection, entryId) : [],
		repositories,
		config: getEmCashConfig(),
		collection: ctx.input.collection,
		slug: ctx.input.slug,
		title: ctx.input.title,
		url: entryId ? await resolveEntryUrl(ctx, { collection, entryId, slug }, ctx.request) : undefined,
		entryId,
		translationGroup: item?.translationGroup,
	});
}

async function giftRuntime(ctx: EmCashRouteContext<unknown>) {
	return {
		repositories: repositoriesFromContext(ctx),
		kv: ctx.kv,
		request: ctx.request,
		config: await effectiveStripeConfig(ctx.kv, getEmCashConfig()),
		sender: ctx.email,
		emails: membershipEmailRuntime(ctx),
		schedule: async () => {
			if (!ctx.cron) throw new PluginRouteError("GIFT", "Scheduled gift delivery is unavailable.", 503);
			if (!(await ctx.cron.list()).some((task) => task.name === GIFT_TASK)) {
				await ctx.cron.schedule(GIFT_TASK, { schedule: "*/5 * * * *" });
			}
		},
	};
}

export function createEmCashNativePlugin(): PluginDefinition<EmCashStorageConfig> {
	return definePlugin<EmCashStorageConfig>({
		id: EM_CASH_PLUGIN_ID,
		version: EM_CASH_PLUGIN_VERSION,
		// `email:send` gives `ctx.email` when the site has an email provider,
		// for sign-in links and membership emails. Without a provider it
		// stays undefined, and neither is sent.
		capabilities: ["network:request", "content:read", "schema:read", "taxonomies:read", "email:send"],
		allowedHosts: ["x402.org", "api.stripe.com", "challenges.cloudflare.com"],
		storage: emCashStorage,
		mcp: { tools: membershipMcpTools },
		hooks: {
			"plugin:activate": async (_event, ctx) => {
				await ensureLifecycleSchedule(ctx.cron);
				await scheduleDelivery(ctx);
				await ensureBillingSchedule(ctx.cron);
			},
			cron: async (event, ctx) => {
				const tasks = await hourlyWork(event.name, ctx.cron);
				const config = () => effectiveStripeConfig(ctx.kv, getEmCashConfig());
				if (tasks.includes(MEMBER_DELIVERY_TASK)) {
					const context = ctx as unknown as EmCashPluginContext;
					await settleMemberPlans(context.storage.member_plan_state, repositoriesFromContext(context), context.storage.member_events);
					await deliverAllMemberEvents(context.storage, ctx.kv);
				}
				if (tasks.includes(BILLING_CHANGES_TASK)) {
					await recoverBillingChanges({ repositories: repositoriesFromContext(ctx as unknown as EmCashPluginContext), config, kv: ctx.kv, emails: membershipEmailRuntime(ctx) });
					return;
				}
				if (tasks.includes(LIFECYCLE_EMAIL_TASK)) {
					await runLifecycleDeliveries({
						repositories: repositoriesFromContext(ctx as unknown as EmCashPluginContext),
						config, runtime: membershipEmailRuntime(ctx), limit: scheduledMailLimit(),
					});
					await pruneRegisterViews((ctx.storage as EmCashStorageCollections).member_register_pages);
					await pruneMcpAuditLog(repositoriesFromContext(ctx as unknown as EmCashPluginContext).mcpAudit, ctx.kv);
					return;
				}
				if (tasks.includes(GIFT_TASK)) {
					const repositories = repositoriesFromContext(ctx as unknown as EmCashPluginContext);
					await syncFoundingLaunches(repositories);
					await dispatchGifts(repositories, ctx.email, new Date(), {
						config: getEmCashConfig(), runtime: membershipEmailRuntime(ctx),
					});
				} else if (tasks.includes(MAILCHIMP_SYNC_TASK)) await syncMailchimpAudience(ctx.kv);
				else await recordSchedulerCheck(event, ctx);
			},
		},
		admin: {
			settingsSchema: turnstileSettings,
			entry: `${EM_CASH_PACKAGE_NAME}/admin`,
			pages: emCashAdminPages,
			widgets: emCashAdminWidgets,
			fieldWidgets: [
				{
					name: "post-access-status",
					label: "Post access status",
					fieldTypes: ["string"],
				},
			],
		},
		routes: {
			"stripe-connection": definePluginRoute({
				methods: ["POST"], permission: "plugins:manage", request: { body: "json" },
				input: stripeConnectionInput,
				handler: ctx => manageStripeConnection(ctx, ctx.input as z.infer<typeof stripeConnectionInput>, getEmCashConfig()),
			}),
			gifts: {
				public: true, methods: ["POST"], input: giftInputSchema,
				handler: async (context) => {
					const ctx = context as unknown as EmCashRouteContext<z.infer<typeof giftInputSchema>>;
					if (ctx.input.action !== "list") await enforcePaymentRateLimit(ctx, "gift", "gift");
					return giftPublic(await giftRuntime(ctx), ctx.input);
				},
			},
			"gift-admin": {
				methods: ["POST"], input: giftAdminSchema,
				handler: async (context) => {
					const ctx = context as unknown as EmCashRouteContext<z.infer<typeof giftAdminSchema>>;
					if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Owner access required.", 403);
					return giftAdmin(await giftRuntime(ctx), ctx.input);
				},
			},
			admin: {
				handler: async (ctx) =>
					adminRouteHandler(ctx as unknown as EmCashRouteContext<AdminInteraction>),
				input: adminInputSchema,
			},
			access: {
				public: true,
				handler: async (ctx) =>
					accessRouteHandler(ctx as unknown as EmCashRouteContext<AccessRouteInput>),
				input: accessInputSchema,
			},
			// POST only over HTTP: EmDash answers any other method with 405
			// before the handler runs, and a GET is exempt from its CSRF check
			// and carries the reader's SameSite=Lax cookies on a cross-site
			// navigation. The theme's in-process calls (`site.ts`) go through
			// `invokeRoute`, which does not apply the method list, so a page's
			// GET can still finish a checkout return.
			checkout: {
				public: true,
				methods: ["POST"],
				handler: async (ctx) =>
					checkoutRouteHandler(ctx as unknown as EmCashRouteContext<CheckoutRouteInput>),
				input: checkoutInputSchema,
			},
			// POST only, for the same reason: it opens Stripe's billing portal
			// for the session's customer.
			portal: {
				public: true,
				methods: ["POST"],
				handler: async (ctx) =>
					portalRouteHandler(ctx as unknown as EmCashRouteContext<PortalRouteInput>),
				input: portalInputSchema,
			},
			// Per reader. No `cacheControl` is declared, so EmDash sends every
			// response as `private, no-store` and no shared cache can keep it.
			"billing-changes": {
				public: true, methods: ["POST"], input: retentionInputSchema,
				handler: async (context) => {
					const ctx = context as unknown as EmCashRouteContext<RetentionInput>;
					if (ctx.input.action !== "list") await enforcePaymentRateLimit(ctx, "membership billing", "billing-change");
					return readerBillingChanges({ repositories: repositoriesFromContext(ctx), kv: ctx.kv, config: await effectiveStripeConfig(ctx.kv, getEmCashConfig()), cron: ctx.cron, emails: membershipEmailRuntime(ctx) }, ctx.request, ctx.input).catch((error: unknown) => {
						if (error instanceof BillingChangeError) throw new PluginRouteError("BILLING_CHANGE", error.message, 409);
						throw error;
					});
				},
			},
			"staff-billing-changes": {
				methods: ["POST"], permission: "plugins:manage",
				input: z.object({ email: z.string().email().max(254), interaction: retentionInputSchema }),
				handler: async (context) => {
					const ctx = context as unknown as EmCashRouteContext<{ email: string; interaction: RetentionInput }>;
					requireAdministrator(ctx);
					const config = await effectiveStripeConfig(ctx.kv, getEmCashConfig());
					const runtime = { repositories: repositoriesFromContext(ctx), kv: ctx.kv, config, cron: ctx.cron, emails: membershipEmailRuntime(ctx) };
					const email = ctx.input.email.trim().toLowerCase();
					const execute = () => staffBillingChanges(runtime, ctx.user, email, ctx.input.interaction);
					try { return ctx.input.interaction.action === "list" ? await execute() : await withMemberWrite(ctx.kv, email, execute); }
					catch (error) {
						if (error instanceof BillingChangeError) throw new PluginRouteError("BILLING_CHANGE", error.message, 409);
						throw error;
					}
				},
			},
			"membership-offers-preference": {
				public: true, methods: ["POST"], input: z.object({ enabled: z.boolean().optional() }),
				handler: (context) => {
					const ctx = context as unknown as EmCashRouteContext<{ enabled?: boolean }>;
					return readerOfferPreference(repositoriesFromContext(ctx), ctx.kv, ctx.request, ctx.input.enabled);
				},
			},
			"mailing-preference": {
				public: true,
				methods: ["POST"],
				input: z.object({ enabled: z.boolean().optional() }),
				handler: async (context) => {
					const ctx = context as unknown as EmCashRouteContext<{ enabled?: boolean }>;
					const audience = mailchimpAudience();
					if (!audience) return { available: false, enabled: false };
					const repositories = repositoriesFromContext(ctx);
					const subjects = await sessionSubjects(repositories, ctx.request);
					const emails = subjects.map((subject) => subject.subjectType === "member" ? emailKeyFromMemberSubjectId(subject.subjectId) : null).filter((email) => email !== null);
					const [email] = emails;
					if (!email || new Set(emails).size !== 1) return { available: false, enabled: false };
					let pending = false;
					const enabled = ctx.input.enabled;
					if (typeof enabled === "boolean") {
						await withMemberWrite(ctx.kv, email, async () => {
							if (!(await currentSession(repositories, ctx.request))) throw new PluginRouteError("FORBIDDEN", "Sign in again before changing your email preferences.", 403);
							const key = await saveMailingConsent(ctx.kv, audience, email, enabled);
							await repositories.memberEvent({ type: "member.consent_changed", email,
								occurrence: key + "/" + (await ctx.kv.getVersioned(key))?.revision });
							try {
								const tasks = await ctx.cron?.list();
								if (tasks && !tasks.some((task) => task.name === MAILCHIMP_SYNC_TASK)) {
									await ctx.cron?.schedule(MAILCHIMP_SYNC_TASK, { schedule: "*/5 * * * *" });
								}
								await syncMailingConsent(ctx.kv, audience, key);
							} catch {
								pending = true;
							}
						});
					}
					return { available: true, pending, ...await mailingPreferenceStatus(ctx.kv, audience, email) };
				},
			},
			capabilities: {
				public: true,
				handler: async context => {
					const ctx = context as unknown as EmCashRouteContext<unknown>;
					return resolveReaderCapabilities({ repositories: repositoriesFromContext(ctx), kv: ctx.kv, request: ctx.request });
				},
			},
			"entitlement-operations": {
				methods: ["POST"],
				permission: "plugins:manage",
				input: entitlementOperationsSchema,
				handler: async context => {
					const ctx = context as unknown as EmCashRouteContext<z.infer<typeof entitlementOperationsSchema>>;
					if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage named entitlements.", 403);
					return entitlementOperation({ repositories: repositoriesFromContext(ctx), kv: ctx.kv, actor: ctx.user.id, payload: ctx.input });
				},
			},
			teams: {
				public: true, methods: ["POST"], input: teamActionSchema,
				handler: async context => {
					const ctx = context as unknown as EmCashRouteContext<z.infer<typeof teamActionSchema>>;
					if (ctx.input.action !== "list") await enforcePaymentRateLimit(ctx, "team management", "team");
					return handleTeamAction({ ...await teamRuntime(ctx), request: ctx.request, payload: ctx.input });
				},
			},
			"team-operations": {
				methods: ["POST"], permission: "plugins:manage", input: teamStaffSchema,
				handler: async context => {
					const ctx = context as unknown as EmCashRouteContext<z.infer<typeof teamStaffSchema>>;
					if (ctx.user?.role !== 50) throw new PluginRouteError("FORBIDDEN", "Only administrators can manage teams.", 403);
					return staffTeamOperation({ ...await teamRuntime(ctx), actor: ctx.user.id, payload: ctx.input });
				},
			},
			membership: {
				public: true,
				handler: async (ctx) =>
					membershipRouteHandler(ctx as unknown as EmCashRouteContext<unknown>),
			},
			// Per reader and never cacheable: it sets and clears session cookies.
			// Admin pages (grants) go through `admin`, which is never public.
			// POST only: a GET is exempt from EmDash's CSRF check and carries
			// the session cookie on a cross-site navigation, so another site
			// could otherwise sign a reader out or use up their link. The
			// account page calls it in-process, only from its own POST.
			signin: {
				public: true,
				methods: ["POST"],
				handler: async (ctx) =>
					signInRouteHandler(ctx as unknown as EmCashRouteContext<SignInRouteInput>),
				input: signInInputSchema,
			},
			// Public prices, but rules change, so it is left uncached as well.
			plans: {
				public: true,
				handler: async (ctx) =>
					plansRouteHandler(ctx as unknown as EmCashRouteContext<unknown>),
			},
			// Plans on request. POST only, like `checkout`: a GET is exempt from
			// EmDash's CSRF check and carries the reader's session cookie on a
			// cross-site navigation, and this writes on the reader's behalf.
			"membership-request": {
				public: true,
				methods: ["POST"],
				handler: async (ctx) =>
					membershipRequestRouteHandler(
						ctx as unknown as EmCashRouteContext<z.infer<typeof membershipRequestInputSchema>>,
					),
				input: membershipRequestInputSchema,
			},
			// Joinable free plans. POST only, for the same reason as `membership-request`.
			"free-plan": {
				public: true,
				methods: ["POST"],
				handler: async (ctx) =>
					freePlanRouteHandler(ctx as unknown as EmCashRouteContext<z.infer<typeof freePlanInputSchema>>),
				input: freePlanInputSchema,
			},
			...memberToolRoutes(repositoriesFromContext),
			...membershipMcpRoutes<EmCashRouteContext<unknown>>({
				repositories: repositoriesFromContext,
				config: (ctx) => effectiveStripeConfig(ctx.kv, getEmCashConfig()),
				authorize: requireAdministrator,
				lookup: operatorLookupPage,
				history: accountHistory,
				resolveContent: (ctx, locator) => resolvePublishedCheckoutContent(ctx, locator, ctx.request),
			}),
			"members-export": membersExportRoute,
			"import-report": definePluginRoute({
				methods: ["GET"],
				request: { body: "none" },
				response: "raw",
				handler: async (context) => {
					const ctx = context as unknown as EmCashRouteContext<unknown>;
					const headers = { "cache-control": "private, no-store" };
					if (ctx.user?.role !== 50) return pluginResponse({ status: 403, headers });
					const report = await buildImportReport(repositoriesFromContext(ctx), await effectiveStripeConfig(ctx.kv, getEmCashConfig()));
					if (!report) return pluginResponse({ status: 404, headers });
					return pluginResponse({
						status: 200,
						headers: {
							...headers,
							"content-type": "application/json",
							"content-disposition": 'attachment; filename="rcp-reconciliation.json"',
						},
						body: { kind: "text", value: JSON.stringify(report, null, 2) },
					});
				},
			}),
			"stripe-webhook": definePluginRoute({
				public: true,
				methods: ["POST"],
				request: {
					body: "bytes",
					maxBytes: 1024 * 1024,
					headers: ["stripe-signature"],
				},
				response: "raw",
				handler: async (ctx) =>
					stripeWebhookRouteHandler(
						ctx as unknown as EmCashRouteContext<Uint8Array>,
					),
			}),
			"editor-status": {
				permission: "content:publish_any",
				handler: async (ctx) =>
					editorStatusRouteHandler(
						ctx as unknown as EmCashRouteContext<z.infer<typeof editorStatusInputSchema>>,
					),
				input: editorStatusInputSchema,
			},
			"editor-protection": definePluginRoute({
				methods: ["POST"],
				permission: "content:publish_any",
				request: { body: "json" },
				input: editorProtectionInputSchema,
				handler: (ctx) => editorProtectionRouteHandler(ctx as unknown as EmCashRouteContext<z.infer<typeof editorProtectionInputSchema>>),
			}),
			"protected-distribution": {
				input: distributionInputSchema,
				handler: (ctx) => distributionRouteHandler(ctx as unknown as EmCashRouteContext<z.infer<typeof distributionInputSchema>>),
			},
		},
	});
}

export function createEmCashDescriptor(
	options: EmCashOptions = {},
): PluginDescriptor<EmCashOptions> {
	return {
		id: EM_CASH_PLUGIN_ID,
		version: EM_CASH_PLUGIN_VERSION,
		format: "native",
		entrypoint: EM_CASH_PACKAGE_NAME,
		adminEntry: `${EM_CASH_PACKAGE_NAME}/admin`,
		settingsSchema: turnstileSettings,
		adminPages: emCashAdminPages,
		adminWidgets: emCashAdminWidgets,
		options,
	};
}
