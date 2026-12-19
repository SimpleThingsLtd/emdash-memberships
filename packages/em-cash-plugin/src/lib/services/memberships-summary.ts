import { blocks, elements } from "@emdash-cms/blocks";
import type { Block } from "@emdash-cms/blocks";

import { normalizeEmail } from "../email.js";
import { classifyRegisterMembers, matchesRegisterFilter } from "../member-tools/register.js";
import { businessWindowStart } from "./business-dashboard.js";
import { formatMoney } from "../money.js";
import { storedAnnualRevenue } from "./recurring-revenue.js";
import { COLLECTION_SLUG_PATTERN, ENTRY_SLUG_PATTERN } from "../content-locator.js";
import type { BlockResponse, EntitlementRecord, ReaderRecord, SubscriptionRecord } from "../types.js";

export interface MembershipSummary {
	/** Legacy MCP field for the count of active, trialing or past-due subscription rows. */
	activeMembers: number;
	trialing: number;
	pastDue: number;
	/** Live billing rows with a scheduled Stripe stop, including an explicit cancellation date. */
	cancelling: number;
	/**
	 * Monthly recurring revenue: every paying membership at its monthly
	 * value, with a yearly price spread over twelve months. Trials are left
	 * out until their first charge. In the site's currency despite the name.
	 */
	mrrUsd: number;
	arrUsd: number;
}

export function summarizeMemberships(subscriptions: SubscriptionRecord[], currency?: string): MembershipSummary {
	const summary: MembershipSummary = {
		activeMembers: 0,
		trialing: 0,
		pastDue: 0,
		cancelling: 0,
		mrrUsd: 0,
		arrUsd: 0,
	};

	for (const subscription of subscriptions) {
		const live =
			subscription.status === "active" ||
			subscription.status === "trialing" ||
			subscription.status === "past_due";
		if (!live) continue;

		summary.activeMembers += 1;
		if (subscription.status === "trialing") summary.trialing += 1;
		if (subscription.status === "past_due") summary.pastDue += 1;
		if (subscription.cancelAtPeriodEnd || subscription.cancelAt) summary.cancelling += 1;
		if (!currency || currency === (subscription.currency ?? "usd")) {
			const annual = storedAnnualRevenue(subscription);
			if (annual !== null) {
				summary.arrUsd += annual / 100;
				summary.mrrUsd += annual / 1200;
			}
		}
	}

	summary.mrrUsd = Number(summary.mrrUsd.toFixed(2));
	summary.arrUsd = Number(summary.arrUsd.toFixed(2));
	return summary;
}

/** Population is counted once per mailbox. Billing rows and revenue are reported separately. */
export function membershipPopulation(
	readers: ReaderRecord[], subscriptions: SubscriptionRecord[], entitlements: EntitlementRecord[],
	now: Date, windowDays = 30,
) {
	const accounts = classifyRegisterMembers(readers, subscriptions, entitlements, now);
	const firstDay = businessWindowStart(windowDays, now);
	const days = new Map<string, number>();
	for (let day = firstDay.getTime(); day <= now.getTime(); day += 86_400_000) {
		days.set(new Date(day).toISOString().slice(0, 10), 0);
	}
	const population = {
		accounts: accounts.length, membersWithAccess: 0, paidAccessAccounts: 0, freeOnlyAccounts: 0,
		complimentaryMembers: 0, complimentaryOnlyAccounts: 0, foundingMembers: 0, formerPaidAccounts: 0,
		teamSeatMembers: 0, giftRecipients: 0,
	};
	let missingJoinDate = 0;
	let confirmedInWindow = 0;
	for (const account of accounts) {
		if (matchesRegisterFilter(account, "access")) population.membersWithAccess++;
		if (matchesRegisterFilter(account, "paid")) population.paidAccessAccounts++;
		if (matchesRegisterFilter(account, "free")) population.freeOnlyAccounts++;
		if (matchesRegisterFilter(account, "founder")) population.foundingMembers++;
		if (matchesRegisterFilter(account, "former")) population.formerPaidAccounts++;
		if (matchesRegisterFilter(account, "team")) population.teamSeatMembers++;
		if (matchesRegisterFilter(account, "gift")) population.giftRecipients++;
		if (matchesRegisterFilter(account, "complimentary")) {
			population.complimentaryMembers++;
			if (!account.hasPaidTeamSeat && [...account.access].every(kind => kind === "complimentary" || kind === "team")) {
				population.complimentaryOnlyAccounts++;
			}
		}
		if (!account.confirmedJoinedAt) {
			missingJoinDate++;
			continue;
		}
		const day = account.confirmedJoinedAt.slice(0, 10);
		if (days.has(day)) {
			days.set(day, days.get(day)! + 1);
			confirmedInWindow++;
		}
	}
	return {
		...population,
		growth: {
			timeZone: "UTC", from: firstDay.toISOString(), through: now.toISOString(), confirmedInWindow, missingJoinDate,
			daily: [...days].map(([date, newMembers]) => ({ date, newMembers })),
		},
	};
}

type Population = ReturnType<typeof membershipPopulation>;

export function subscriptionStates(summary: MembershipSummary) {
	return { current: summary.activeMembers, trialing: summary.trialing, pastDue: summary.pastDue, scheduledToCancel: summary.cancelling };
}

function paidIdentity(row: SubscriptionRecord): string {
	return normalizeEmail(row.verifiedCheckoutEmail ?? row.email) ?? row.stripeCustomerId ?? row.id;
}

export function firstPaidSources(subscriptions: SubscriptionRecord[], sinceIso: string, throughIso?: string) {
	const first = new Map<string, { at: string; origin: string | null; id: string }>();
	const imported = new Set(subscriptions.filter((row) => row.importSource &&
		(row.importPaidThrough || (row.paidThrough && row.status !== "trialing"))).map(paidIdentity));
	for (const row of subscriptions) {
		if (row.importSource || imported.has(paidIdentity(row))) continue;
		const historical = row.firstPaidAt === undefined && row.paidThrough && row.status !== "trialing" && row.priceUsd > 0;
		const at = row.firstPaidAt ?? (historical ? row.createdAt : null);
		if (!at) continue;
		const identity = paidIdentity(row);
		const previous = first.get(identity);
		if (previous && (previous.at < at || (previous.at === at && previous.id < row.id))) continue;
		first.set(identity, { at, origin: row.firstPaidAt ? row.checkoutOrigin ?? null : null, id: row.id });
	}
	const counts = new Map<string | null, number>([[null, 0]]);
	for (const { at, origin } of first.values()) {
		if (at >= sinceIso && (!throughIso || at <= throughIso)) counts.set(origin, (counts.get(origin) ?? 0) + 1);
	}
	return [...counts].sort(([left, leftCount], [right, rightCount]) =>
		left === null ? 1 : right === null ? -1 : rightCount - leftCount || left.localeCompare(right),
	);
}

const UNATTRIBUTED = "Unattributed";

export function articleAcquisition(
	readers: ReaderRecord[],
	subscriptions: SubscriptionRecord[],
	sinceIso: string,
	throughIso?: string,
) {
	const bySource = new Map<string, { free: number; paid: number }>();
	for (const [source, paid] of firstPaidSources(subscriptions, sinceIso, throughIso)) {
		bySource.set(source ?? UNATTRIBUTED, { free: 0, paid });
	}
	for (const reader of readers) {
		// The free-signup repository uses one immutable, deterministic record per proved mailbox.
		if (!reader.id.startsWith("free:") || reader.createdAt < sinceIso || (throughIso && reader.createdAt > throughIso)) continue;
		const source = reader.freeSignupOrigin ?? UNATTRIBUTED;
		const counts = bySource.get(source) ?? { free: 0, paid: 0 };
		counts.free++;
		bySource.set(source, counts);
	}
	return bySource;
}

export function withArticleAcquisition(
	response: BlockResponse,
	readers: ReaderRecord[],
	subscriptions: SubscriptionRecord[],
	sinceIso: string,
	selected: string | null,
	throughIso?: string,
): BlockResponse {
	const [collection = "", slug = "", extra] = selected?.split("/") ?? [];
	const source = extra === undefined && COLLECTION_SLUG_PATTERN.test(collection) && ENTRY_SLUG_PATTERN.test(slug)
		? selected : null;
	const bySource = articleAcquisition(readers, subscriptions, sinceIso, throughIso);
	const unknown = bySource.get(UNATTRIBUTED) ?? { free: 0, paid: 0 };
	bySource.delete(UNATTRIBUTED);
	if (!source && !bySource.size && !unknown.free && !unknown.paid) return response;
	const rows = source
		? [{ article: source, ...(bySource.get(source) ?? { free: 0, paid: 0 }) }]
		: [...bySource.entries()]
			.sort(([a, x], [b, y]) => y.paid - x.paid || y.free - x.free || a.localeCompare(b))
			.slice(0, 25).map(([article, counts]) => ({ article, ...counts }));
	if (!source) rows.push({ article: UNATTRIBUTED, ...unknown });
	return {
		...response,
		blocks: [
			response.blocks[0]!,
			blocks.header("Signups by article"),
			blocks.context(source
				? "Confirmed free signups and first paid subscriptions attributed to this entry in the selected period."
				: "Top 25 sources for the selected period. Free signups count after email confirmation. Paid signups count the reader’s first paid subscription. Open an entry in the editor to see its figures."),
			blocks.table({
				blockId: "article-acquisition", pageActionId: "noop_page",
				columns: [
					{ key: "article", label: "Source" },
					{ key: "free", label: "Free signups", format: "number" },
					{ key: "paid", label: "First paid subscriptions", format: "number" },
				],
				rows,
			}),
			...response.blocks.slice(1),
		],
	};
}

export function withMembershipTiles(
	response: BlockResponse, population: Population, summary: MembershipSummary, currency: string, compact = false,
): BlockResponse {
	const heading = response.blocks[0];
	if (!heading) return response;
	const { growth } = population;
	const billing = subscriptionStates(summary);
	const people = [
		{ label: "Member accounts", value: population.accounts },
		{ label: "Members with access", value: population.membersWithAccess },
		{ label: "Paying owners", value: population.paidAccessAccounts },
		{ label: "Free only", value: population.freeOnlyAccounts },
		{ label: "Complimentary only", value: population.complimentaryOnlyAccounts },
		{ label: "Former paying members", value: population.formerPaidAccounts },
		{ label: "Founding members", value: population.foundingMembers },
	];
	const billingStates = [
		{ label: "Scheduled cancellations (subscriptions)", value: billing.scheduledToCancel },
		{ label: "Past-due subscriptions", value: billing.pastDue },
		{ label: "Trialing subscriptions", value: billing.trialing },
	];
	const joins = [
		{ label: "Confirmed joins in period", value: growth.confirmedInWindow },
		{ label: "Accounts with unknown join date", value: growth.missingJoinDate },
	];
	const revenue = blocks.stats([
		{ label: "Monthly recurring revenue", value: formatMoney(summary.mrrUsd, currency) },
		{ label: "Annual recurring revenue", value: formatMoney(summary.arrUsd, currency) },
	]);
	const overview: Block[] = [blocks.header("Member growth and composition")];
	if (compact) {
		overview.push(
			blocks.table({
				blockId: "membership-widget-totals", pageActionId: "noop_page",
				columns: [{ key: "label", label: "Membership" }, { key: "value", label: "Count", format: "number" }],
				rows: [...people, ...billingStates, ...joins],
			}),
			revenue,
			blocks.section(`Confirmed joins from ${growth.from.slice(0, 10)} through ${growth.through.slice(0, 10)} UTC.`, {
				accessory: elements.link("View daily joins and membership composition", { kind: "plugin-page", path: "/business" }),
			}),
		);
	} else {
		overview.push(
			blocks.stats(people.slice(0, 3)),
			blocks.table({
				blockId: "membership-composition", pageActionId: "noop_page",
				columns: [{ key: "label", label: "Membership" }, { key: "value", label: "People", format: "number" }],
				rows: [...people.slice(3), { label: "Members with complimentary access", value: population.complimentaryMembers },
					{ label: "Team seat members", value: population.teamSeatMembers }, { label: "Gift recipients with access", value: population.giftRecipients }],
			}),
			blocks.context("Each mailbox counts once. Free-only accounts have no current plan access or recorded self-funded membership. Complimentary-only members hold publisher grants or complimentary team seats as their only access. Founding badges can outlast access."),
			blocks.stats(billingStates),
			revenue,
			blocks.section("Confirmed joins per day (UTC)"),
			blocks.stats(joins),
			blocks.context("Each account contributes once, on its earliest evidenced join. Accounts with unknown dates appear in the separate count above."),
			blocks.customChart({
				blockId: "membership-daily-joins",
				options: {
					aria: { enabled: true }, tooltip: { trigger: "axis" },
					xAxis: { type: "category", data: growth.daily.map(point => point.date) },
					yAxis: { type: "value", minInterval: 1 },
					series: [{ name: "Confirmed joins", type: "bar", data: growth.daily.map(point => point.newMembers) }],
				},
			}),
		);
	}
	return { ...response, blocks: [heading, ...overview, ...response.blocks.slice(1)] };
}
