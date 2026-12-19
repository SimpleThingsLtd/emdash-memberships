import { definePluginRoute, PluginRouteError, type KVAccess } from "emdash";
import { z } from "zod";
import {
	COLLECTION_SLUG_PATTERN,
	ENTRY_ID_PATTERN,
	ENTRY_SLUG_PATTERN,
} from "../content-locator.js";
import { memberSubjectId, normalizeEmail } from "../email.js";
import { founderBadgePaymentStatus, hasFounderBadge } from "../gift-access.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type {
	ContentLocator,
	EmCashConfig,
	EntitlementRecord,
	TrustedCheckoutContent,
} from "../types.js";
import { resolveAccess, verifiedSignupDate } from "./access.js";
import type { RegisterFilter, RegisterMember } from "../member-tools/register.js";
import { grantCompTime } from "./comp-time.js";
import { compTimeSchema } from "./capabilities-admin.js";
import { toMembershipPlan } from "./membership-status.js";
import { publishedOffers } from "../offers/public.js";
import { freeCapabilities, isCapabilityPlan } from "./named-capabilities.js";
import { membershipPopulation, subscriptionStates, summarizeMemberships } from "./memberships-summary.js";
import { expandVerifiedSessionSubjects } from "./reader-session.js";
import { conversionCohorts, recurringRevenueReport } from "./recurring-revenue.js";
import { teamEntitlements } from "./teams.js";

const page = z
	.object({
		cursor: z.string().max(4096).optional(),
		limit: z.number().int().min(1).max(100).default(25),
	})
	.strict();
const empty = z.object({}).strict();
const emailInput = z.string().max(254).email();
const findInput = page.extend({
	query: z.string().max(254).default(""),
	plan: z.enum(["free", "pro"]).optional(),
	earlyOnly: z.boolean().optional(),
});
const memberInput = z
	.object({
		email: emailInput,
		memberId: z
			.string()
			.regex(/^[a-f0-9]{64}$/)
			.optional(),
	})
	.strict();
const accessInput = z
	.object({
		email: emailInput.optional(),
		collection: z.string().regex(COLLECTION_SLUG_PATTERN),
		entryId: z.string().regex(ENTRY_ID_PATTERN),
		slug: z.string().regex(ENTRY_SLUG_PATTERN),
	})
	.strict();
const eventInput = page.extend({
	memberId: z
		.string()
		.regex(/^[a-f0-9]{64}$/)
		.optional(),
	type: z.string().max(80).optional(),
});
const grantInput = compTimeSchema.strict();

export const membershipMcpTools = {
	members_stats: {
		description:
			"Distinct membership accounts, paying and complimentary-only members, subscription states, 30 days of confirmed UTC joins, unknown join dates and currency-separated recurring revenue.",
		route: "mcp/stats",
		input: empty,
	},
	members_plans: {
		description:
			"List saved membership plans, recurring and one-time offer prices, trials and named capabilities.",
		route: "mcp/plans",
		input: empty,
	},
	members_find: {
		description:
			"Find membership accounts by email, membership access or founding badge. Continue using the returned cursor, even when a filtered page is empty.",
		route: "mcp/find",
		input: findInput,
	},
	members_get: {
		description:
			"Review the member's account history, access, billing, founding badges and recorded notes using their exact email from members_find.",
		route: "mcp/member",
		input: memberInput,
	},
	members_rules: {
		description:
			"List saved entry, collection, term and path access rules, including free windows and drip. Follow the cursor for subsequent pages.",
		route: "mcp/rules",
		input: page,
	},
	members_check_access: {
		description:
			"Check a member's entitlement to a published entry using its collection, ID and slug. Omit the email for an anonymous visitor. This simulation never spends a metered read, creates a session or settles a payment.",
		route: "mcp/check-access",
		input: accessInput,
	},
	members_events: {
		description:
			"Read the membership event log, newest first, optionally filtered to a member or event type.",
		route: "mcp/events",
		input: eventInput,
	},
	members_grant_pro: {
		description:
			"Grant complimentary time for an email address on a specified membership plan. Requires a unique operation key and reason. Retries of the same operation do not grant additional time.",
		route: "mcp/grant",
		input: grantInput,
		destructive: true,
	},
};

interface MembershipMcpContext {
	kv: KVAccess;
	request: Request;
	user?: { id: string; role: number };
}
export interface MembershipMcpLookup {
	register?: RegisterFilter;
	earlyOnly?: boolean;
	resource: "members" | "plans" | "events";
	q: string;
	limit: number;
	cursor?: string;
	memberId?: string;
	type?: string;
}
interface LookupPage {
	rows: unknown[];
	cursor: string | null;
}
interface Dependencies<C extends MembershipMcpContext> {
	repositories(ctx: C): EmCashRepositories;
	config(ctx: C): EmCashConfig | Promise<EmCashConfig>;
	authorize(ctx: C): string;
	lookup(ctx: C, input: MembershipMcpLookup): Promise<LookupPage>;
	history(ctx: C, repositories: EmCashRepositories, email: string): Promise<unknown>;
	resolveContent(ctx: C, locator: ContentLocator): Promise<TrustedCheckoutContent | null>;
}

function mailbox(input: string): string {
	const email = normalizeEmail(input);
	if (!email)
		throw new PluginRouteError("INVALID_EMAIL", "Enter a valid member email address.", 400);
	return email;
}

function privateRoute<C extends MembershipMcpContext, T>(
	input: z.ZodType<T>,
	authorize: Dependencies<C>["authorize"],
	handler: (context: C, input: T, actor: string) => Promise<unknown>,
) {
	return definePluginRoute({
		methods: ["POST"],
		permission: "plugins:manage",
		request: { body: "json", maxBytes: 16_384 },
		input,
		handler: async (context) => {
			const ctx = context as unknown as C;
			const actor = authorize(ctx);
			return handler(ctx, input.parse(context.input), actor);
		},
	});
}

async function memberStats(
	repositories: EmCashRepositories,
	config: EmCashConfig,
	now = new Date(),
) {
	const [readers, subscriptions, entitlements] = await Promise.all([
		repositories.readers.listAll(),
		repositories.subscriptions.listAll(),
		repositories.entitlements.listAll(),
	]);
	const nowIso = now.toISOString();
	const population = membershipPopulation(readers, subscriptions, entitlements, now);
	const since = population.growth.from;
	const recurring = summarizeMemberships(subscriptions, config.currency);
	return {
		...population,
		subscriptionStates: subscriptionStates(recurring),
		recurring,
		currency: config.currency,
		revenue: recurringRevenueReport(subscriptions, since, nowIso).map(
			({ series: _history, ...summary }) => summary,
		),
		conversion: conversionCohorts(readers, subscriptions, since, nowIso),
		window: { from: since, through: nowIso },
	};
}

async function planCatalog(repositories: EmCashRepositories, config: EmCashConfig, kv: KVAccess) {
	const [savedRules, offers, free] = await Promise.all([
		repositories.rules.listByModel("subscription"),
		repositories.giftOffers.list(),
		freeCapabilities(kv),
	]);
	const eligible = savedRules.filter(isCapabilityPlan);
	const rules = new Map(eligible.map((rule) => [rule.id, rule]));
	const plans = await publishedOffers(
		repositories.offers,
		config,
		eligible.map((rule) => toMembershipPlan(rule, config.currency)),
	);
	return {
		plans: plans.map((plan) => ({
			...plan,
			names: rules.get(plan.ruleId)?.namedCapabilities ?? [],
			oneTimeOffers: offers
				.filter((offer) => offer.planId === plan.ruleId)
				.map(({ id, name, kind, price, durationDays, opensAt, closesAt, enabled }) => ({
					id,
					name,
					kind,
					price,
					durationDays,
					opensAt,
					closesAt,
					enabled,
				})),
		})),
		free: { names: free },
		currency: config.currency,
	};
}

function badgeRows(records: readonly EntitlementRecord[]) {
	return records.filter(hasFounderBadge).map((record) => ({
		offerId: record.gift!.offerId,
		name: record.gift!.name,
		earnedAt: record.gift!.redeemedAt ?? record.createdAt,
		paymentStatus: founderBadgePaymentStatus(record),
	}));
}

/** MCP's historical "pro" filter means current access, including gifts and complimentary time. */
async function findMembers<C extends MembershipMcpContext>(
	deps: Dependencies<C>, context: C, input: z.infer<typeof findInput>,
) {
	const page = await deps.lookup(context, {
		resource: "members", q: input.query, cursor: input.cursor, limit: input.limit, earlyOnly: input.earlyOnly,
		register: input.plan === "pro" ? "access" : input.plan === "free" ? "no_access" : "all",
	});
	const items = (page.rows as RegisterMember[]).map(row => ({
		id: row.member_id, email: row.email, paid: row.access.length > 0, earlyMember: row.founder,
		status: row.access[0] ?? (row.former ? "former" : "free"), joined: row.joined, plan: row.plans[0],
	}));
	return { items, cursor: page.cursor };
}

async function simulatedAccess<C extends MembershipMcpContext>(
	deps: Dependencies<C>,
	ctx: C,
	input: z.infer<typeof accessInput>,
) {
	const locator = { collection: input.collection, entryId: input.entryId, slug: input.slug };
	const content = await deps.resolveContent(ctx, locator);
	if (!content) throw new PluginRouteError("NOT_FOUND", "Published entry not found.", 404);
	const repositories = deps.repositories(ctx);
	const email = input.email ? mailbox(input.email) : undefined;
	const subjects = email
		? await expandVerifiedSessionSubjects(repositories, [
				{ subjectType: "member", subjectId: memberSubjectId(email) },
			])
		: [];
	const now = new Date();
	const held = [
		...(await repositories.entitlements.listForSubjects(subjects)),
		...(await teamEntitlements(repositories, subjects, now.toISOString())),
	];
	const knownMailbox = email && (held.length > 0 || (await repositories.readers.listByEmailKey(email)).length > 0);
	const decision = await resolveAccess({
		repositories,
		config: await deps.config(ctx),
		content,
		readFields: content.readFields,
		request: new Request(content.url),
		requestKind: "browser",
		now,
		simulatedEntitlements: held,
		simulatedMember: knownMailbox ? { freeJoinedAt: await verifiedSignupDate(repositories, [email!]) } : undefined,
	});
	return {
		allowed: decision.allowed,
		reason: decision.reason,
		rule: decision.rule
			? {
					id: decision.rule.id,
					model: decision.rule.model,
					scopeType: decision.rule.scopeType,
					scopeKey: decision.rule.scopeKey,
					priority: decision.rule.priority ?? 0,
					requirement: decision.rule.requirement,
					lockedView: decision.rule.lockedView,
				}
			: null,
		...(!decision.allowed && decision.reason !== "payment_required" ? {
			view: decision.redirectTo ? "redirect" : "teaser", redirectTo: decision.redirectTo,
			...(decision.rule.lockedView?.kind === "teaser" ? { teaserBlocks: decision.rule.lockedView.blocks } : {}),
		} : {}),
		...(decision.rule?.model === "metered-free" && !decision.rule.requirement
			? {
					meter:
						"Live metered allowance depends on the visitor's browser; this check does not use or consume it.",
				}
			: {}),
	};
}

/** Register these private JSON POST routes through the host's consent and token-scoped MCP tools. */
export function membershipMcpRoutes<C extends MembershipMcpContext>(deps: Dependencies<C>) {
	const route = <T>(
		input: z.ZodType<T>,
		handler: (ctx: C, input: T, actor: string) => Promise<unknown>,
	) => privateRoute(input, deps.authorize, handler);
	return {
		"mcp/stats": route(empty, async (ctx) =>
			memberStats(deps.repositories(ctx), await deps.config(ctx)),
		),
		"mcp/plans": route(empty, async (ctx) =>
			planCatalog(deps.repositories(ctx), await deps.config(ctx), ctx.kv),
		),
		"mcp/find": route(findInput, (ctx, input) => findMembers(deps, ctx, input)),
		"mcp/member": route(memberInput, async (ctx, input) => {
			const email = mailbox(input.email);
			if (input.memberId && input.memberId !== (await sha256Hex(email)))
				throw new PluginRouteError("NOT_FOUND", "Member ID does not match this address.", 404);
			const repositories = deps.repositories(ctx);
			const [history, records] = await Promise.all([
				deps.history(ctx, repositories, email),
				repositories.entitlements.listForSubject(memberSubjectId(email)),
			]);
			return { history, foundingBadges: badgeRows(records) };
		}),
		"mcp/rules": route(page, (ctx, input) =>
			deps.lookup(ctx, { resource: "plans", q: "", ...input }),
		),
		"mcp/check-access": route(accessInput, (ctx, input) => simulatedAccess(deps, ctx, input)),
		"mcp/events": route(eventInput, (ctx, input) =>
			deps.lookup(ctx, { resource: "events", q: "", ...input }),
		),
		"mcp/grant": route(grantInput, async (ctx, input, actor) => {
			const grant = await grantCompTime({
				repositories: deps.repositories(ctx),
				kv: ctx.kv,
				actor,
				...input,
			});
			return {
				grantId: grant.id,
				planId: grant.ruleId,
				startsAt: grant.startsAt,
				expiresAt: grant.expiresAt,
				status: grant.status,
			};
		}),
	};
}
