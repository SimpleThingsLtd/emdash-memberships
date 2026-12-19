import { emailKeyFromMemberSubjectId, normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import { createRepositories } from "../repositories/index.js";
import { liveTeamEntitlement, listManagedTeams, teamRole } from "../services/teams.js";
import type { TeamRoster } from "../services/team-billing.js";
import type { EntitlementRecord, SubscriptionRecord } from "../types.js";
import type { MemberToolsContext } from "./context.js";
import type { MemberRow } from "./transfer-format.js";

export async function activeSeatEmails(ctx: MemberToolsContext, addresses: Set<string>, now: string) {
	const active = new Set<string>();
	if (!addresses.size) return active;
	const repositories = createRepositories(ctx);
	for (const entry of await listManagedTeams(repositories)) {
		const matches = [entry.ownerEmail, ...entry.roster.members.slice(0, Math.max(0, entry.roster.seats - 1))]
			.flatMap(address => normalizeEmail(address) ?? []).filter(email => addresses.has(email));
		if (matches.length && await liveTeamEntitlement(repositories, entry, now)) {
			for (const email of matches) active.add(email);
		}
	}
	return active;
}

type TeamCursor = ["paid" | "complimentary", string | null, number];

/** Page the paid and complimentary rosters independently without loading all their seats at once. */
export async function teamSeatPage(ctx: MemberToolsContext, cursor: string | undefined, limit: number) {
	const decoded = cursor ? JSON.parse(cursor) : ["paid", null, 0];
	const [kind, storageCursor, offset]: TeamCursor = decoded.length === 2 ? ["paid", decoded[0], decoded[1]] : decoded;
	const query = { where: { teamManaged: true }, cursor: storageCursor ?? undefined, limit: 1 };
	let record: SubscriptionRecord | EntitlementRecord | undefined;
	let team: TeamRoster | undefined;
	let owner: string | null = null;
	let continuation: string | undefined;
	if (kind === "paid") {
		const page = await ctx.storage.subscriptions.query(query);
		record = page.items[0]?.data;
		team = record?.team;
		continuation = page.cursor;
	} else {
		const page = await ctx.storage.entitlements.query(query);
		record = page.items[0]?.data;
		team = record?.complimentaryTeam;
		owner = record ? emailKeyFromMemberSubjectId(record.subjectId) : null;
		continuation = page.cursor;
	}
	let nextTeam = continuation ? JSON.stringify([kind, continuation, 0]) : null;
	if (!nextTeam && kind === "paid" && (await ctx.storage.entitlements.query({ where: { teamManaged: true }, limit: 1 })).items.length) {
		nextTeam = JSON.stringify(["complimentary", null, 0]);
	}
	if (!record && nextTeam) return teamSeatPage(ctx, nextTeam, limit);
	if (!team || !record) return { rows: [] as MemberRow[], cursor: nextTeam };
	const entitlement = await liveTeamEntitlement(createRepositories(ctx), record, new Date().toISOString());
	const teamId = await sha256Hex((kind === "paid" ? "subscription/" : "entitlement/") + record.id);
	const members = owner ? [owner, ...team.members] : team.members;
	const capacity = owner ? team.seats : team.seats - 1;
	const rows = await Promise.all(members.slice(offset, offset + limit).map(async (address, index): Promise<MemberRow> => {
		const email = normalizeEmail(address);
		return {
			record_type: "team_seat", record_id: await sha256Hex(JSON.stringify([teamId, email])),
			member_id: email ? await sha256Hex(email) : null, email, plan: record.ruleId, source: "team", team_id: teamId,
			team_kind: kind, team_role: email === owner ? "owner" : email ? teamRole(team, email) : null,
			status: entitlement && offset + index < capacity ? "active" : "inactive", ends_at: entitlement?.expiresAt,
		};
	}));
	return { rows, cursor: offset + limit < members.length ? JSON.stringify([kind, storageCursor, offset + limit]) : nextTeam };
}
