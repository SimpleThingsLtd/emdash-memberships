import { definePluginRoute, PluginRouteError } from "emdash";
import { z } from "zod";
import { isActiveEntitlement } from "../entitlement-match.js";
import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import { readOfferConsent } from "../repositories/lifecycle-delivery.js";
import { SUBSCRIPTION_PAYMENT_REF_PREFIX, type EntitlementRecord, type ReaderRecord, type RuleRecord, type SubscriptionRecord } from "../types.js";
import { openCursor, sealCursor } from "./pagination.js";
import { readAnswers, readQuestions } from "./profile.js";
import { memberWithdrawal } from "../services/mailchimp.js";
import { publishMemberEvent } from "./outbox.js";
import { requireAdministrator, type MemberToolsContext } from "./context.js";
import type { MemberRow, PaidMemberRow } from "./transfer-format.js";
import { activeSeatEmails, teamSeatPage } from "./team-records.js";
import { createRepositories } from "../repositories/index.js";
import { registerPage } from "./register.js";
import { freeCapabilities, isCapabilityPlan } from "../services/named-capabilities.js";
import { stackGiftEntitlements } from "../gift-access.js";

export const exportQuery = z.object({
	section: z.enum(["readers", "entitlements", "subscriptions", "team_seats", "rules", "paid_members"]),
	cursor: z.string().max(4096).optional(),
	limit: z.coerce.number().int().min(1).max(100).default(10),
});

async function memberDetails(ctx: MemberToolsContext, address: unknown) {
	const email = normalizeEmail(address);
	if (!email) return {};
	const [profile, withdrawn, offers, member_id] = await Promise.all([
		readAnswers(ctx.kv, email), memberWithdrawal(ctx.kv, email), readOfferConsent(ctx.kv, email), sha256Hex(email),
	]);
	return { member_id, profile: Object.keys(profile).length ? JSON.stringify(profile) : null, newsletter: withdrawn ? "withdrawn" : null,
		membership_offers: offers?.enabled === false ? "withdrawn" : null };
}

export function portableRule(rule: RuleRecord) {
	const { id, name, description, requiredPlanId, requirement, priority, lockedView, scopeType, scopeKey, free, freeFrom, freeUntil, freeFlagField, freeWindow, dripDays, model, priceUsd, interval,
		yearlyPriceUsd, trialDays, teamSeatsMax, teamDomain, namedCapabilities, previewMode, previewWords, ttlHours, freeCount, windowDays, createdAt, updatedAt } = rule;
	return { id, name, description, requiredPlanId, requirement, priority, lockedView, scopeType, scopeKey, free, freeFrom, freeUntil, freeFlagField, freeWindow, dripDays, model, priceUsd, interval,
		yearlyPriceUsd, trialDays, teamSeatsMax, teamDomain, namedCapabilities, previewMode, previewWords, ttlHours, freeCount, windowDays, createdAt, updatedAt };
}

async function planSettings(ctx: MemberToolsContext) {
	const [profile, free, offers] = await Promise.all([readQuestions(ctx.kv), freeCapabilities(ctx.kv), createRepositories(ctx).giftOffers.list()]);
	return { questions: profile.questions, freeCapabilities: free, giftOffers: offers.map(offer => {
		const { id, planId, name, kind, price, durationDays, redeemDays, opensAt, closesAt, enabled, launchAt, graceDays } = offer;
		return { id, planId, name, kind, price, durationDays, redeemDays, opensAt, closesAt, enabled, launchAt, graceDays };
	}) };
}

// Some legacy storage IDs contain an entire Checkout Session identifier.
export function portableId(kind: string, id: string) {
	return sha256Hex(kind + "/" + id);
}

const subscriptionId = (row: EntitlementRecord) => row.paymentRef.startsWith(SUBSCRIPTION_PAYMENT_REF_PREFIX)
	? row.paymentRef.slice(SUBSCRIPTION_PAYMENT_REF_PREFIX.length) : null;
const customerId = (row: EntitlementRecord) => row.subjectType === "user" && row.subjectId.startsWith("stripe:cus_")
	? row.subjectId.slice(7) : null;

async function accessRows(ctx: MemberToolsContext, records: EntitlementRecord[]): Promise<MemberRow[]> {
	const giftMembers = records.filter(record => record.subjectType === "member" && record.gift?.kind === "gift" && record.gift.state === "redeemed");
	const stacked = giftMembers.length ? await createRepositories(ctx).entitlements.listForSubjects(
		giftMembers.map(record => ({ subjectType: "member", subjectId: record.subjectId }))) : [];
	const giftEnds = new Map(stacked.filter(record => record.gift).map(record => [record.id, record.expiresAt]));
	const customers = [...new Set(records.map(customerId).filter((id) => id !== null))];
	const subscriptions = await ctx.storage.subscriptions.getMany(records.map(subscriptionId).filter((id) => id !== null));
	const emails = new Map<string, string>();
	if (customers.length) {
		let cursor: string | undefined;
		do {
			const batch = await ctx.storage.readers.query({ where: { stripeCustomerId: { in: customers } }, cursor, limit: 100 });
			for (const { data } of batch.items) if (data.stripeCustomerId && data.email) emails.set(data.stripeCustomerId, data.email);
			cursor = batch.cursor;
		} while (cursor);
	}
	return Promise.all(records.map(async (record) => {
		const subId = subscriptionId(record);
		const subscription = subId ? subscriptions.get(subId) : undefined;
		const customer = subscription?.stripeCustomerId ?? customerId(record);
		const email = emailKeyFromMemberSubjectId(record.subjectId) ?? subscription?.verifiedCheckoutEmail ?? subscription?.email ??
			(customer ? emails.get(customer) : record.subjectType === "email" ? normalizeEmail(record.subjectId.replace(/^email:/, "")) : null);
		return {
			...await memberDetails(ctx, email),
			record_type: "entitlement", record_id: record.portableId ?? await portableId("entitlement", record.id), email,
			plan: record.ruleId ?? subscription?.ruleId, status: record.status,
			source: record.complimentaryTeam ? "team" : record.importedAt || record.importBatchId ? "import" : record.source === "grant" ? "manual" : record.source,
			starts_at: record.gift?.redeemedAt ?? record.startsAt ?? record.createdAt, ends_at: giftEnds.get(record.id) ?? record.expiresAt, stripe_customer_id: customer,
			stripe_subscription_id: subId, content_id: record.contentId, access_type: record.accessType,
			scope_type: record.ruleScopeType, scope_key: record.ruleScopeKey,
			gift_kind: record.gift?.kind, gift_state: record.gift?.state,
			...(record.complimentaryTeam ? {
				team_id: await portableId("entitlement", record.id), team_seats: record.complimentaryTeam.seats,
				team_kind: "complimentary", team_role: "owner",
			} : {}),
			...(record.compTime ? { grant_kind: "comp_time", grant_reason: record.note, grant_actor: record.grantedBy } : {}),
			gift_buyer_email: record.gift?.buyer, gift_recipient_mode: record.gift ? (record.gift.unassigned ? "open" : "named") : null,
			wallet: record.subjectType === "wallet" ? record.subjectId : null,
		};
	}));
}

async function readerStanding(ctx: MemberToolsContext, readers: ReaderRecord[]) {
	const byReader = new Map<string, string[]>();
	const customers = new Set<string>();
	for (const r of readers) {
		const email = normalizeEmail(r.email);
		if (r.stripeCustomerId) customers.add(r.stripeCustomerId);
		byReader.set(r.id, [...(r.wallets ?? []), ...(email ? [memberSubjectId(email)] : []), ...(r.stripeCustomerId ? ["stripe:" + r.stripeCustomerId] : [])]);
	}
	const subjects = [...new Set([...byReader.values()].flat())];
	const entitlements: EntitlementRecord[] = [], subscriptions: SubscriptionRecord[] = [];
	for (let i = 0; i < subjects.length; i += 50) {
		let cursor: string | undefined;
		do {
			const batch = await ctx.storage.entitlements.query({ where: { subjectId: { in: subjects.slice(i, i + 50) } }, limit: 100, cursor });
			entitlements.push(...batch.items.map((r) => r.data));
			cursor = batch.cursor;
		} while (cursor);
	}
	if (customers.size) {
		let cursor: string | undefined;
		do {
			const batch = await ctx.storage.subscriptions.query({ where: { stripeCustomerId: { in: [...customers] } }, limit: 100, cursor });
			subscriptions.push(...batch.items.map((r) => r.data));
			cursor = batch.cursor;
		} while (cursor);
	}
	const now = new Date().toISOString();
	const seats = await activeSeatEmails(ctx, new Set(readers.flatMap((reader) => normalizeEmail(reader.email) ?? [])), now);
	const effective = stackGiftEntitlements(entitlements);
	return new Map(readers.map((r) => {
		const held = effective.filter((e) => byReader.get(r.id)!.includes(e.subjectId) && isActiveEntitlement(e, now));
		const billed = subscriptions.some((s) => s.stripeCustomerId === r.stripeCustomerId && s.status === "active" && s.paidThrough && s.paidThrough > now);
		const paid = billed || held.some((e) => e.source !== "grant");
		return [r.id, paid ? "paid" : seats.has(normalizeEmail(r.email) ?? "") ? "team" : held.length ? "complimentary" : "free"];
	}));
}

export async function exportPage(ctx: MemberToolsContext, input: z.infer<typeof exportQuery>) {
	const { section, cursor, limit } = input;
	const options = { cursor, limit };
	switch (section) {
		case "paid_members": {
			const repos = createRepositories(ctx);
			const page = await registerPage(ctx, { ...options, q: "", register: "paid" });
			const [rules, free] = await Promise.all([repos.rules.getMany([...new Set(page.rows.flatMap(row => row.plans))]), freeCapabilities(ctx.kv)]);
			const rows = await Promise.all(page.rows.map(async (row): Promise<PaidMemberRow> => {
				const names = new Set(free);
				for (const planId of row.plans) {
					const rule = rules.get(planId);
					if (rule && isCapabilityPlan(rule)) for (const name of rule.namedCapabilities ?? []) names.add(name);
				}
				const profile = await readAnswers(ctx.kv, row.email);
				return { email: row.email, created_at: row.joined, paid: true, plans: row.plans.join("; "), entitlements: [...names].sort().join("; "),
					early_member: row.founder, subscription_status: row.billing.join("; "), stripe_customer_id: row.customers.join("; "),
					access: row.access.join("; "), profile: Object.keys(profile).length ? JSON.stringify(profile) : null };
			}));
			return { rows, cursor: page.cursor };
		}
		case "team_seats": return teamSeatPage(ctx, cursor, limit);
		case "rules": {
			const page = await ctx.storage.rules.query(options);
			return { rows: page.items.map(({ data }) => portableRule(data)), cursor: page.cursor ?? null };
		}
		case "readers": {
			const page = await ctx.storage.readers.query(options);
			const standing = await readerStanding(ctx, page.items.map((item) => item.data));
			const rows = await Promise.all(page.items.map(async ({ data }) => ({
				...await memberDetails(ctx, data.email),
				record_type: "reader", record_id: data.portableId ?? await portableId("reader", data.id), email: data.email,
				source: data.id.startsWith("team:") ? "team" : data.importedAt || data.csvStripeAccount ? "import" : data.stripeCustomerId ? "stripe" : data.wallets?.length ? "x402" : "signup",
				status: standing.get(data.id), starts_at: data.createdAt,
				confirmed_joined_at: data.membershipJoinedAt ?? (data.id.startsWith("free:") && !data.importedAt ? data.createdAt : null),
				stripe_customer_id: data.stripeCustomerId, wallet: data.wallets?.join(" ") || null,
			} satisfies MemberRow)));
			return { rows, cursor: page.cursor ?? null };
		}
		case "subscriptions": {
			const page = await ctx.storage.subscriptions.query(options);
			const rows = await Promise.all(page.items.map(async ({ data }) => {
				const email = data.verifiedCheckoutEmail ?? data.email;
				return {
					...await memberDetails(ctx, email),
					record_type: "subscription", record_id: await portableId("subscription", data.id), email,
					plan: data.ruleId, status: data.status, source: data.importSource ? "import" : "stripe",
					starts_at: data.membershipJoinedAt ?? data.createdAt, ends_at: data.endedAt ?? data.paidThrough, stripe_customer_id: data.stripeCustomerId,
					stripe_subscription_id: data.id, price: data.priceUsd, currency: data.currency ?? "usd",
					interval: data.interval, scope_type: data.ruleScopeType, scope_key: data.ruleScopeKey,
					team_seats: data.team?.seats,
				} satisfies MemberRow;
			}));
			return { rows, cursor: page.cursor ?? null };
		}
		case "entitlements": {
			const page = await ctx.storage.entitlements.query(options);
			return { rows: await accessRows(ctx, page.items.map(({ data }) => data)), cursor: page.cursor ?? null };
		}
	}
}

export const membersExportRoute = definePluginRoute({
	methods: ["GET"], permission: "plugins:manage", request: { body: "none" },
	handler: async (context) => {
		const ctx = context as unknown as MemberToolsContext;
		const actor = requireAdministrator(ctx);
		const parsed = exportQuery.safeParse(context.input);
		if (!parsed.success) throw new PluginRouteError("INVALID_INPUT", "Invalid export section, cursor or page size.", 400);
		const input = parsed.data, purpose = "export/" + input.section;
		const page = await exportPage(ctx, { ...input, cursor: await openCursor(ctx.kv, purpose, input.cursor) });
		await publishMemberEvent(ctx.storage, ctx.kv, { type: "members.exported", actor, occurrence: crypto.randomUUID(), resource: input.section });
		ctx.log.info(`Members export by ${actor}: ${input.section}, ${page.rows.length} rows.`);
		return { version: 1, ...page, cursor: await sealCursor(ctx.kv, purpose, page.cursor),
			...(input.section === "rules" && !input.cursor ? await planSettings(ctx) : {}) };
	},
});
