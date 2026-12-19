import type { KVAccess } from "emdash";
import { emailKeyFromMemberSubjectId, memberSubjectId, normalizeEmail } from "../email.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { getStripeClient } from "../payments/stripe.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { isSubscriptionRule } from "../subscription-plans.js";
import { DAY_PASS_CONTENT_ID, GRANT_PAYMENT_REF_PREFIX, SUBSCRIPTION_PAYMENT_REF_PREFIX, type EmCashConfig, type EntitlementRecord, type SessionSubject, type SubscriptionRecord } from "../types.js";
import { sessionSubjects } from "./reader-session.js";
import { syncSubscription } from "./subscriptions.js";
import { sha256Hex } from "../rate-limit.js";
import { planMemberIds } from "../member-tools/events.js";
import { SEAT_CHANGE_RETRY_WINDOW_MS, type ComplimentaryTeamRoster, type TeamRoster, type TeamState } from "./team-billing.js";
import type { MembershipEmailRuntime } from "./membership-emails.js";

export interface TeamNotice {
	kind: "member.team_invited" | "member.team_changed";
	eventId: string;
	recipient: string;
	planId: string;
	actionPath: string;
}

interface TeamRuntime {
	repositories: EmCashRepositories;
	config: EmCashConfig;
	notice?: (notice: TeamNotice) => Promise<void>;
	emails?: MembershipEmailRuntime;
	withMemberWrite?: <T>(email: string, write: () => Promise<T>) => Promise<T>;
}

type TeamEntry =
	| { kind: "paid"; record: SubscriptionRecord; roster: TeamState; ownerEmail: string; planId: string }
	| { kind: "complimentary"; record: EntitlementRecord; roster: ComplimentaryTeamRoster; ownerEmail: string; planId: string };

interface StoredTeam { entry: TeamEntry; revision: string; }

function paidTeam(record: SubscriptionRecord): TeamEntry | null {
	const ownerEmail = normalizeEmail(record.verifiedCheckoutEmail);
	return record.team && ownerEmail ? { kind: "paid", record, roster: record.team, ownerEmail, planId: record.ruleId } : null;
}
function compTeam(record: EntitlementRecord): TeamEntry | null {
	const ownerEmail = emailKeyFromMemberSubjectId(record.subjectId);
	return record.complimentaryTeam && record.teamManaged && record.ruleId && ownerEmail
		? { kind: "complimentary", record, roster: record.complimentaryTeam, ownerEmail, planId: record.ruleId } : null;
}
export async function listManagedTeams(repositories: EmCashRepositories): Promise<TeamEntry[]> {
	const [paid, complimentary] = await Promise.all([repositories.subscriptions.listTeams(), repositories.entitlements.listComplimentaryTeams()]);
	return [...paid.map(paidTeam), ...complimentary.map(compTeam)].filter((item): item is TeamEntry => item !== null);
}
async function readTeam(repositories: EmCashRepositories, id: string): Promise<StoredTeam | null> {
	if (id.startsWith("comp-team-")) {
		const stored = await repositories.entitlements.getVersioned(id);
		const entry = stored && compTeam(stored.record);
		return entry && stored ? { entry, revision: stored.revision } : null;
	}
	const stored = await repositories.subscriptions.getVersioned(id);
	const entry = stored && paidTeam(stored.record);
	return entry && stored ? { entry, revision: stored.revision } : null;
}
async function recordRosterChange(repositories: EmCashRepositories, teamId: string, roster: TeamRoster) {
	if (roster.lastMemberEvent) await repositories.memberEvent({ ...roster.lastMemberEvent, resource: teamId });
}
function withRoster(entry: TeamEntry, next: TeamRoster): TeamEntry {
	if (entry.kind === "paid") {
		const roster = { ...entry.roster, ...next };
		return { ...entry, roster, record: { ...entry.record, team: roster } };
	}
	const roster = { ...entry.roster, ...next };
	return { ...entry, roster, record: { ...entry.record, complimentaryTeam: roster } };
}
async function saveRoster(repositories: EmCashRepositories, stored: StoredTeam, next: TeamRoster): Promise<boolean> {
	const updated = withRoster(stored.entry, next);
	return updated.kind === "paid"
		? Boolean(await repositories.subscriptions.saveIfUnchanged(updated.record, stored.revision))
		: Boolean(await repositories.entitlements.saveIfUnchanged(updated.record, stored.revision));
}

export function verifiedTeamEmails(subjects: readonly SessionSubject[]): string[] {
	return subjects.flatMap(subject => {
		const email = subject.subjectType === "member" ? emailKeyFromMemberSubjectId(subject.subjectId) : null;
		return email ? [email] : [];
	});
}

export function teamRole(roster: TeamRoster | undefined, email: string) {
	if (!roster) return null;
	const matches = (address: string) => normalizeEmail(address) === email;
	if (roster.members.some(matches)) return roster.admins?.some(matches) ? "admin" as const : "member" as const;
	if (roster.invites.some(matches) || Object.keys(roster.inviteIds ?? {}).some(matches)) return "invited" as const;
	return roster.excludedMembers?.some(matches) ? "removed" as const : null;
}

function hasSeat(entry: TeamEntry, email: string): boolean {
	return entry.roster.members.slice(0, Math.max(0, entry.roster.seats - 1)).some(address => normalizeEmail(address) === email);
}
function isManager(entry: TeamEntry, email: string): boolean {
	return entry.ownerEmail === email || (hasSeat(entry, email) && teamRole(entry.roster, email) === "admin");
}
function seatsUsed(roster: TeamRoster): number { return 1 + roster.members.length + roster.invites.length; }

export async function liveTeamEntitlement(repositories: EmCashRepositories, value: TeamEntry | SubscriptionRecord | EntitlementRecord, nowIso: string) {
	const entry = "kind" in value ? value : "stripeCustomerId" in value ? paidTeam(value) : compTeam(value);
	if (!entry) return null;
	if (entry.kind === "complimentary") return isActiveEntitlement(entry.record, nowIso) ? entry.record : null;
	const entitlement = await repositories.entitlements.findByPaymentRef(SUBSCRIPTION_PAYMENT_REF_PREFIX + entry.record.id);
	return activePaidTeamEntitlement(entry.record, entitlement, nowIso);
}

export function activePaidTeamEntitlement(record: SubscriptionRecord, entitlement: EntitlementRecord | null | undefined, nowIso: string) {
	if (record.billingPaused || !["active", "trialing", "past_due"].includes(record.status)) return null;
	if (!entitlement || !entitlement.expiresAt || !isActiveEntitlement(entitlement, nowIso)) return null;
	if (record.cancelAtPeriodEnd && record.currentPeriodEnd && record.currentPeriodEnd <= nowIso) return null;
	return entitlement;
}

/** A seat borrows access without borrowing the owner's Stripe identity or private roster. */
export async function teamEntitlements(repositories: EmCashRepositories, subjects: readonly SessionSubject[], nowIso: string): Promise<EntitlementRecord[]> {
	const emails = verifiedTeamEmails(subjects);
	if (!emails.length) return [];
	const result: EntitlementRecord[] = [];
	for (const entry of await listManagedTeams(repositories)) {
		const email = emails.find(email => hasSeat(entry, email));
		if (!email) continue;
		const entitlement = await liveTeamEntitlement(repositories, entry, nowIso);
		if (entitlement) {
			const { complimentaryTeam: _roster, ...access } = entitlement;
			result.push({ ...access, subjectType: "member", subjectId: memberSubjectId(email), borrowedTeamSeats: entry.roster.seats });
		}
	}
	return result;
}

function associated(entry: TeamEntry, email: string): boolean {
	return entry.ownerEmail === email || teamRole(entry.roster, email) !== null;
}

/** Used by mailbox erasure and member history without treating a roster as billing ownership. */
export async function hasTeamIdentity(repositories: EmCashRepositories, email: string): Promise<boolean> {
	return (await listManagedTeams(repositories)).some(entry => associated(entry, email));
}

/** Removes roster PII and invalidates the links of affected teams. */
export async function eraseTeamIdentity(repositories: EmCashRepositories, email: string, knownTeams?: readonly string[]): Promise<void> {
	const ids = knownTeams ?? (await listManagedTeams(repositories)).map(entry => entry.record.id);
	const memberId = await sha256Hex(email);
	const keep = (address: string) => normalizeEmail(address) !== email;
	for (const id of ids) {
		for (let retry = 0; retry < 8; retry++) {
			const stored = await readTeam(repositories, id);
			if (!stored || stored.entry.ownerEmail === email || !associated(stored.entry, email)) break;
			const team = stored.entry.roster;
			await recordRosterChange(repositories, id, team);
			const next: TeamRoster = {
				...team, members: team.members.filter(keep), invites: team.invites.filter(keep),
				inviteIds: Object.fromEntries(Object.entries(team.inviteIds ?? {}).filter(([address]) => keep(address))),
				...(team.memberJoinedAt ? { memberJoinedAt: Object.fromEntries(Object.entries(team.memberJoinedAt).filter(([address]) => keep(address))) } : {}),
				admins: team.admins?.filter(keep), excludedMembers: team.excludedMembers?.filter(keep),
				excludedMailboxHashes: [...new Set([...(team.excludedMailboxHashes ?? []), memberId])],
				linkHash: undefined,
				lastMemberEvent: team.lastMemberEvent?.email === email ? undefined : team.lastMemberEvent,
			};
			if (await saveRoster(repositories, stored, next)) break;
			if (retry === 7) throw new Error("A team changed during account erasure. Retry erasure.");
		}
	}
}

export type TeamAction =
	| { action: "list" }
	| { action: "invite" | "remove"; teamId: string; email: string }
	| { action: "rotate"; teamId: string }
	| { action: "join"; teamId: string; token?: string }
	| { action: "resize"; teamId: string; quantity: number }
	| { action: "configure"; teamId: string; name: string; domain?: string | null }
	| { action: "role"; teamId: string; email: string; role: "admin" | "member" };

function teamView(entry: TeamEntry, email: string | null, staff = false) {
	const team = entry.roster;
	const owner = entry.ownerEmail === email;
	const managed = staff || (email !== null && isManager(entry, email));
	return {
		id: entry.record.id, ruleId: entry.planId, name: team.name ?? "Membership team",
		complimentary: entry.kind === "complimentary", managed, owner,
		joined: owner || Boolean(email && hasSeat(entry, email)), seats: team.seats, usedSeats: seatsUsed(team), status: entry.kind === "paid" && entry.record.billingPaused ? "paused" : entry.record.status,
		canResize: owner && entry.kind === "paid",
		...(managed ? {
			ownerEmail: entry.ownerEmail, members: team.members, invites: team.invites, admins: team.admins ?? [],
			domain: team.domain, maxSeats: team.maxSeats, pending: Boolean(team.pending), pendingQuantity: team.pending?.quantity,
		} : {}),
	};
}

function cleanDomain(value: string | null | undefined): string | undefined | null {
	const domain = value?.trim().toLowerCase().replace(/^@/, "");
	if (!domain) return undefined;
	return normalizeEmail("team@" + domain) ? domain : null;
}
function cleanName(value: string): string | null {
	const name = value.trim();
	return name && name.length <= 80 && !/[\u0000-\u001F\u007F]/.test(name) ? name : null;
}
function validSeats(value: number, max = 1000) { return Number.isSafeInteger(value) && value >= 1 && value <= max; }
function removeAddress(roster: TeamRoster, email: string): TeamRoster {
	const inviteIds = { ...roster.inviteIds };
	const memberJoinedAt = { ...roster.memberJoinedAt };
	delete inviteIds[email];
	delete memberJoinedAt[email];
	return {
		...roster, members: roster.members.filter(member => member !== email), memberJoinedAt,
		invites: roster.invites.filter(member => member !== email), inviteIds,
		admins: roster.admins?.filter(member => member !== email),
		excludedMembers: [...new Set([...(roster.excludedMembers ?? []), email])],
	};
}

async function notify(runtime: Pick<TeamRuntime, "notice" | "emails">, notice: TeamNotice) {
	try { await runtime.notice?.(notice); }
	catch { runtime.emails?.log?.warn("A team notice could not be queued."); }
}

interface JoinResult { ok: true; entry: TeamEntry; joined: boolean; } // The durable record was already stored.
type TeamFailure = { error: string };
const fail = (error: string): TeamFailure => ({ error });

async function joinTeam(repositories: EmCashRepositories, teamId: string, email: string, now: Date, token?: string, domainOnly = false): Promise<JoinResult | TeamFailure> {
	const mailboxHash = await sha256Hex(email);
	for (let retry = 0; retry < 8; retry++) {
		const stored = await readTeam(repositories, teamId);
		if (!stored) return fail("Team unavailable.");
		const { entry } = stored;
		const team = entry.roster;
		await recordRosterChange(repositories, teamId, team);
		if (!await liveTeamEntitlement(repositories, entry, now.toISOString())) return fail("Team membership is not active.");
		if (entry.ownerEmail === email) return { ok: true, entry, joined: false };
		if (hasSeat(entry, email)) {
			const joinedAt = team.memberJoinedAt?.[email];
			if (joinedAt) await repositories.readers.recordTeamJoin(email, joinedAt);
			return { ok: true, entry, joined: false };
		}
		if (team.pending) return fail("Seat changes are pending. Try again after billing is confirmed.");
		const invited = team.invites.includes(email);
		const domain = Boolean(team.domain && email.split("@")[1] === team.domain);
		const allowed = domainOnly ? domain : invited || domain || Boolean(token && team.linkHash && await sha256Hex(token) === team.linkHash);
		if (!allowed || team.excludedMembers?.includes(email) || team.excludedMailboxHashes?.includes(mailboxHash)) return fail("Team unavailable.");
		if (team.members.length >= team.seats - 1 || (!invited && seatsUsed(team) >= team.seats)) return fail("The team has no available seats.");
		const inviteIds = { ...team.inviteIds };
		delete inviteIds[email];
		const joinedAt = now.toISOString();
		await repositories.refreshMemberPlans(email, { baseline: true });
		const next: TeamRoster = {
			...team,
			members: [...team.members, email],
			memberJoinedAt: { ...team.memberJoinedAt, [email]: joinedAt },
			invites: team.invites.filter(member => member !== email),
			inviteIds,
			lastMemberEvent: { type: "team.member_joined", email, occurrence: teamId + "/" + stored.revision, at: joinedAt },
		};
		if (!await saveRoster(repositories, stored, next)) continue;
		await repositories.readers.recordTeamJoin(email, joinedAt);
		await recordRosterChange(repositories, teamId, next);
		return { ok: true, entry: withRoster(entry, next), joined: true };
	}
	return fail("The team changed in another request. Please try again.");
}

/** A verified matching domain or invitation makes the standard sign-in link available. */
export async function hasTeamSignInAddress(repositories: EmCashRepositories, email: string, nowIso: string): Promise<boolean> {
	const mailboxHash = await sha256Hex(email);
	for (const entry of await listManagedTeams(repositories)) {
		if (entry.roster.excludedMembers?.includes(email) || entry.roster.excludedMailboxHashes?.includes(mailboxHash)) continue;
		const candidate = entry.ownerEmail === email || hasSeat(entry, email) || entry.roster.invites.includes(email) ||
			(entry.roster.domain && email.split("@")[1] === entry.roster.domain);
		if (candidate && await liveTeamEntitlement(repositories, entry, nowIso)) return true;
	}
	return false;
}

/** Called only after consuming a proved mailbox token. Each team CAS independently enforces capacity. */
export async function autoJoinTeams(repositories: EmCashRepositories, email: string, now: Date, notice?: TeamRuntime["notice"], accountPath = "/account"): Promise<string[]> {
	const joined: string[] = [];
	const mailboxHash = await sha256Hex(email);
	for (const entry of await listManagedTeams(repositories)) {
		if (entry.roster.domain !== email.split("@")[1] || entry.roster.excludedMembers?.includes(email) || entry.roster.excludedMailboxHashes?.includes(mailboxHash)) continue;
		const result = await joinTeam(repositories, entry.record.id, email, now, undefined, true);
		if ("ok" in result && result.joined) {
			joined.push(entry.record.id);
			await notify({ notice }, { kind: "member.team_changed", eventId: crypto.randomUUID(), recipient: entry.ownerEmail, planId: entry.planId, actionPath: accountPath });
		}
	}
	return joined;
}

export interface TeamActionInput extends TeamRuntime { request: Request; payload: TeamAction; now?: Date; }
export async function handleTeamAction(input: TeamActionInput) {
	const { repositories, payload } = input;
	const now = input.now ?? new Date();
	const emails = [...new Set(verifiedTeamEmails(await sessionSubjects(repositories, input.request, now)))];
	if (emails.length !== 1) return fail("Verify a single email address to manage or join a team.");
	const email = emails[0]!;
	if (input.withMemberWrite && payload.action !== "list") {
		const withWrite = input.withMemberWrite;
		return withWrite(email, async () => {
			const proved = verifiedTeamEmails(await sessionSubjects(repositories, input.request, now));
			if (!proved.includes(email)) return fail("Verify your email again to manage or join a team.");
			const act = () => runTeamAction(input, email, now);
			const target = payload.action === "invite" || payload.action === "remove" || payload.action === "role" ? normalizeEmail(payload.email) : null;
			return target && target !== email ? withWrite(target, act) : act();
		});
	}
	return runTeamAction(input, email, now);
}

/** Authenticated staff can manage any roster. Stripe quantity changes remain with the paying owner. */
export async function staffTeamAction(input: TeamRuntime & { payload: Exclude<TeamAction, { action: "join" | "resize" }>; now?: Date }) {
	const payload = input.payload;
	const target = payload.action === "invite" || payload.action === "remove" || payload.action === "role" ? normalizeEmail(payload.email) : null;
	const act = () => runTeamAction(input, null, input.now ?? new Date(), true);
	return target && input.withMemberWrite ? input.withMemberWrite(target, act) : act();
}

async function runTeamAction(input: TeamRuntime & { payload: TeamAction }, email: string | null, now: Date, staff = false) {
	const { repositories, config, payload } = input;
	if (payload.action === "list") {
		const records = await listManagedTeams(repositories);
		const mailboxHash = email ? await sha256Hex(email) : "";
		return { teams: records.filter(entry => staff || (email !== null && (entry.ownerEmail === email || hasSeat(entry, email) || entry.roster.invites.includes(email) || (!entry.roster.excludedMembers?.includes(email) && !entry.roster.excludedMailboxHashes?.includes(mailboxHash) && entry.roster.domain === email.split("@")[1]))))
			.map(entry => teamView(entry, email, staff)) };
	}
	if (payload.action === "join") {
		if (!email) return fail("Verify your email to join.");
		const joined = await joinTeam(repositories, payload.teamId, email, now, payload.token);
		if (!("ok" in joined)) return joined;
		if (joined.joined) await notify(input, { kind: "member.team_changed", eventId: crypto.randomUUID(), recipient: joined.entry.ownerEmail, planId: joined.entry.planId, actionPath: config.signInPath });
		return { team: teamView(joined.entry, email) };
	}
	for (let retry = 0; retry < 8; retry++) {
		const stored = await readTeam(repositories, payload.teamId);
		if (!stored) return fail("Team unavailable.");
		const { entry } = stored;
		const team = entry.roster;
		if (!staff && (!email || !isManager(entry, email))) return fail("Team unavailable.");
		await recordRosterChange(repositories, entry.record.id, team);
		const live = await liveTeamEntitlement(repositories, entry, now.toISOString());
		if (!live && payload.action !== "remove") return fail("Team membership is not active.");
		let next: TeamRoster = { ...team };
		let token: string | undefined;
		let invitation: string | null = null;
		let removal: string | null = null;
		switch (payload.action) {
			case "invite": {
				invitation = normalizeEmail(payload.email);
				if (!invitation || invitation === entry.ownerEmail) return fail("Enter a valid member email.");
				if (team.members.includes(invitation)) return fail("This email already belongs to the team.");
				if (!team.invites.includes(invitation) && seatsUsed(team) >= team.seats) return fail("The team has no available seats.");
				next.invites = [...new Set([...team.invites, invitation])];
				next.inviteIds = { ...team.inviteIds, [invitation]: team.inviteIds?.[invitation] ?? crypto.randomUUID() };
				next.excludedMembers = team.excludedMembers?.filter(member => member !== invitation);
				const invitedHash = await sha256Hex(invitation);
				next.excludedMailboxHashes = team.excludedMailboxHashes?.filter(hash => hash !== invitedHash);
				break;
			}
			case "remove": {
				const removed = normalizeEmail(payload.email);
				if (!removed || removed === entry.ownerEmail) return fail("The team owner cannot be removed.");
				if (!team.members.includes(removed) && !team.invites.includes(removed)) return { team: teamView(entry, email, staff) };
				removal = team.members.includes(removed) ? removed : null;
				next = removeAddress(team, removed);
				if (removal) {
					await repositories.refreshMemberPlans(removal, { baseline: true });
					next.lastMemberEvent = { type: "team.member_removed", email: removal, occurrence: entry.record.id + "/" + stored.revision, at: now.toISOString() };
				}
				break;
			}
			case "rotate":
				token = crypto.randomUUID() + crypto.randomUUID();
				next.linkHash = await sha256Hex(token);
				break;
			case "configure": {
				const name = cleanName(payload.name), domain = cleanDomain(payload.domain);
				if (!name || domain === null) return fail("Enter a team name up to 80 characters and a valid optional email domain.");
				next.name = name;
				next.domain = domain;
				break;
			}
			case "role": {
				const address = normalizeEmail(payload.email);
				if (!address || address === entry.ownerEmail || (!team.members.includes(address) && !team.invites.includes(address))) return fail("Choose a seated or invited member.");
				const admins = (team.admins ?? []).filter(member => member !== address);
				next.admins = payload.role === "admin" ? [...admins, address] : admins;
				break;
			}
			case "resize": {
				if (entry.kind !== "paid" || entry.ownerEmail !== email) return fail("Only the paying team owner can change billed seats.");
				const quantity = payload.quantity;
				if (team.pending && now.getTime() - Date.parse(team.pending.requestedAt) >= SEAT_CHANGE_RETRY_WINDOW_MS) {
					await syncSubscription({ repositories, config, subscriptionId: entry.record.id, source: "reconcile", now, emails: input.emails });
					if (!(await repositories.subscriptions.get(entry.record.id))?.team?.pending) continue;
					return fail("This seat change needs reconciliation by membership support.");
				}
				if (!validSeats(quantity, team.maxSeats) || quantity < seatsUsed(team)) return fail("Choose a seat count that includes all current members and the manager.");
				if (team.pending && team.pending.quantity !== quantity) return fail("A seat change is already pending.");
				if (!team.pending && quantity === team.seats) return { team: teamView(entry, email) };
				next.pending = team.pending ?? { quantity, id: crypto.randomUUID(), requestedAt: now.toISOString() };
				break;
			}
		}
		if (!await saveRoster(repositories, stored, next)) continue;
		const actionPath = config.signInPath;
		if (removal) await recordRosterChange(repositories, entry.record.id, next);
		if (invitation) await notify(input, { kind: "member.team_invited", recipient: invitation, planId: entry.planId, actionPath: `${actionPath}?team=${encodeURIComponent(entry.record.id)}`, eventId: next.inviteIds![invitation]! });
		if (removal) await notify(input, { kind: "member.team_changed", recipient: removal, planId: entry.planId, actionPath, eventId: crypto.randomUUID() });
		if (payload.action === "resize" && entry.kind === "paid") {
			const pending = next.pending!;
			const stripe = getStripeClient(config);
			if (!stripe) return fail("Stripe is unavailable.");
			try {
				const existing = await stripe.subscriptions.retrieve(entry.record.id);
				const item = existing.items.data.find(item => item.id === entry.roster.itemId);
				if (!item || item.price.id !== entry.roster.priceId || existing.livemode !== entry.roster.livemode ||
					(typeof existing.customer === "string" ? existing.customer : existing.customer.id) !== entry.record.stripeCustomerId) return fail("Stripe team billing does not match the original subscription.");
				await stripe.subscriptions.update(entry.record.id, {
					items: [{ id: entry.roster.itemId, quantity: pending.quantity }],
					proration_behavior: "always_invoice", payment_behavior: "pending_if_incomplete",
				}, { idempotencyKey: `em-cash-team:${pending.id}` });
				await syncSubscription({ repositories, config, subscriptionId: entry.record.id, source: "reconcile", now, emails: input.emails });
			} catch {
				return fail("Stripe could not confirm the seat change yet. Retry the same quantity to reconcile.");
			}
			const refreshed = await readTeam(repositories, entry.record.id);
			return { team: teamView(refreshed?.entry ?? entry, email) };
		}
		return { team: teamView(withRoster(entry, next), email, staff), ...(token ? { token } : {}) };
	}
	return fail("The team changed in another request. Please try again.");
}

export async function createComplimentaryTeam(input: TeamRuntime & {
	ownerEmail: string; planId: string; name: string; domain?: string | null; seats: number; actor: string; key: string; kv: KVAccess; now?: Date;
}) {
	const owner = normalizeEmail(input.ownerEmail), name = cleanName(input.name), domain = cleanDomain(input.domain);
	if (!owner || !name || domain === null || !validSeats(input.seats) || !input.key.trim()) return fail("Enter a valid owner email, team name, optional domain and seat count.");
	const { repositories, kv } = input;
	const id = "comp-team-" + await sha256Hex(input.key.trim());
	const digest = await sha256Hex(JSON.stringify([owner, input.planId, name, domain, input.seats, input.actor]));
	const claimKey = "membership:comp-team-create:" + id;
	type Claim = { digest: string; createdAt: string; completed?: true };
	const act = async () => {
		const existing = await repositories.entitlements.get(id);
		let claim = await kv.get<Claim>(claimKey);
		if (existing && existing.complimentaryTeam?.creationDigest !== digest) return fail("This team creation key was already used.");
		if (!claim) {
			const rule = existing ? null : await repositories.rules.get(input.planId);
			if (!existing && (!rule || rule.requiredPlanId || !isSubscriptionRule(rule))) return fail("Choose a membership plan.");
			const next: Claim = { digest, createdAt: existing?.createdAt ?? (input.now ?? new Date()).toISOString() };
			const saved = await kv.compareAndSet(claimKey, null, next);
			claim = saved.applied ? next : await kv.get<Claim>(claimKey);
		}
		if (!claim || claim.digest !== digest) return fail("This team creation key was already used.");
		const confirm = async (record: EntitlementRecord) => {
			await repositories.memberEvent({ type: "team.created", email: owner, actor: input.actor, resource: id, occurrence: id, at: record.createdAt });
			await repositories.memberEvent({ type: "member.granted", email: owner, actor: input.actor, resource: id,
				occurrence: "comp-team/" + id, at: record.createdAt });
			await kv.set(claimKey, { ...claim, completed: true });
			return { team: teamView(compTeam(record)!, null, true) };
		};
		if (existing) return confirm(existing);
		if (claim.completed) return fail("This complimentary team was already created and its record has been removed.");
		const cutoff = await kv.get<string>("member-tools:erased-before:" + await sha256Hex(owner));
		if (cutoff && claim.createdAt <= cutoff) return fail("This team creation predates the owner's account erasure.");
		const rule = await repositories.rules.get(input.planId);
		if (!rule || rule.requiredPlanId || !isSubscriptionRule(rule)) return fail("Choose a membership plan.");
		const roster: ComplimentaryTeamRoster = { name, domain, seats: input.seats, maxSeats: input.seats, members: [], invites: [], creationDigest: digest };
		const grant: EntitlementRecord = {
			id, subjectType: "member", subjectId: memberSubjectId(owner), ruleId: rule.id, contentId: DAY_PASS_CONTENT_ID,
			ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey, ruleModel: "subscription", accessType: "subscription",
			source: "grant", status: "active", amountUsd: 0, paymentRef: GRANT_PAYMENT_REF_PREFIX + id,
			createdAt: claim.createdAt, expiresAt: null, grantedBy: input.actor, note: "Complimentary team",
			teamManaged: true, complimentaryTeam: roster,
		};
		await repositories.refreshMemberPlans(owner, { baseline: true });
		if (await repositories.entitlements.createIfAbsent(grant)) return confirm(grant);
		const raced = await repositories.entitlements.get(id);
		return raced?.complimentaryTeam?.creationDigest === digest ? confirm(raced) : fail("This team creation key was already used.");
	};
	return input.withMemberWrite ? input.withMemberWrite(owner, act) : act();
}

export async function updateComplimentaryTeam(input: TeamRuntime & {
	teamId: string; ownerEmail: string; name: string; domain?: string | null; seats: number; now?: Date;
}) {
	const owner = normalizeEmail(input.ownerEmail), name = cleanName(input.name), domain = cleanDomain(input.domain);
	if (!owner || !name || domain === null || !validSeats(input.seats)) return fail("Enter a valid owner email, team name, optional domain and seat count.");
	const { repositories } = input;
	const original = await readTeam(repositories, input.teamId);
	if (!original || original.entry.kind !== "complimentary") return fail("Choose a complimentary team.");
	const originalOwner = original.entry.ownerEmail;
	const newOwnerHash = await sha256Hex(owner);
	const act = async () => {
		for (let retry = 0; retry < 8; retry++) {
			const stored = await readTeam(repositories, input.teamId);
			if (!stored || stored.entry.kind !== "complimentary") return fail("Choose a complimentary team.");
			const { entry } = stored;
			if (entry.ownerEmail !== originalOwner) return fail("The team owner changed. Refresh and try again.");
			const team = entry.roster;
			let next = { ...team, name, domain, seats: input.seats, maxSeats: input.seats };
			if (owner !== entry.ownerEmail) {
				// The new owner occupies the first seat. They leave any previous
				// invited/member seat; the former owner's independent access is untouched.
				next = { ...next, ...removeAddress(next, owner), name, domain, seats: input.seats, maxSeats: input.seats,
					excludedMembers: [...new Set([...(team.excludedMembers ?? []).filter(member => member !== owner), entry.ownerEmail])],
					excludedMailboxHashes: team.excludedMailboxHashes?.filter(hash => hash !== newOwnerHash),
					linkHash: undefined };
			}
			if (seatsUsed(next) > input.seats) return fail("Remove roster members or invitations before reducing the seat cap.");
			const record = { ...entry.record, subjectId: memberSubjectId(owner), complimentaryTeam: next, updatedAt: (input.now ?? new Date()).toISOString() };
			const owners = owner === originalOwner ? [] : [originalOwner, owner];
			for (const email of owners) await repositories.refreshMemberPlans(email, { baseline: true, checkAfterWrite: true });
			if (await repositories.entitlements.saveIfUnchanged(record, stored.revision)) {
				for (const email of owners) await repositories.refreshMemberPlans(email);
				return { team: teamView(compTeam(record)!, null, true) };
			}
		}
		return fail("The team changed in another request. Please try again.");
	};
	if (!input.withMemberWrite) return act();
	const withWrite = input.withMemberWrite;
	return withWrite(originalOwner, () => owner === originalOwner ? act() : withWrite(owner, act));
}

export async function revokeComplimentaryTeam(repositories: EmCashRepositories, teamId: string, now = new Date()) {
	for (let retry = 0; retry < 8; retry++) {
		const stored = await readTeam(repositories, teamId);
		if (!stored || stored.entry.kind !== "complimentary") return fail("Choose a complimentary team.");
		let record = stored.entry.record;
		if (record.status !== "revoked") {
			await repositories.refreshMemberPlans(stored.entry.ownerEmail, { baseline: true });
			record = { ...record, status: "revoked", updatedAt: now.toISOString() };
			if (!await repositories.entitlements.saveIfUnchanged(record, stored.revision)) continue;
		}
		await repositories.memberEvent({ type: "member.revoked", email: stored.entry.ownerEmail, resource: teamId,
			occurrence: "comp-team/revoke/" + teamId, at: record.updatedAt, planDependents: await planMemberIds(stored.entry.roster.members) });
		return { team: teamView(compTeam(record)!, null, true) };
	}
	return fail("The team changed in another request. Please try again.");
}
