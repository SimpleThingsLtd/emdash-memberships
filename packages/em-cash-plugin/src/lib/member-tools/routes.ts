import { definePluginRoute, PluginRouteError, type PluginContext } from "emdash";
import { z } from "zod";
import { getEmCashConfig } from "../config.js";
import { effectiveStripeConfig } from "../services/stripe-connection.js";
import { emailKeyFromMemberSubjectId } from "../email.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { grantMembership, resumeGrant, revokeGrant, suspendGrant } from "../services/grants.js";
import { currentSession } from "../services/reader-session.js";
import { bulkGrants, bulkInput } from "./bulk-grants.js";
import { requireAdministrator, type MemberToolsContext } from "./context.js";
import { changeDestination, destinationActions, destinations, destinationSettings } from "./destinations.js";
import { settleMemberPlans } from "./plan-events.js";
import { subscriberFeed } from "./outbox.js";
import { deliverAllMemberEvents, MEMBER_DELIVERY_TASK, saveWebhookSettings, webhookSettings } from "./delivery.js";
import { eraseMember, revokeMemberSessions } from "./erase.js";
import { grantCompTime } from "../services/comp-time.js";
import { withMemberWrite } from "./member-write.js";
import { memberEventTypes, webhookDestination } from "./events.js";
import { csvInput, runCsvImport } from "./import.js";
import { accountHistory, accountRecords, addNote, lookup, lookupSchema, removeNote, runMemberCommand, validMailbox } from "./operator.js";
import { openCursor, sealCursor } from "./pagination.js";
import { questionsSchema, readAnswers, readQuestions, saveAnswers, saveQuestions, validateAnswers } from "./profile.js";

const email = z.string().max(254);
const operation = z.uuid();
const values = z.record(z.string().max(40), z.union([z.string().max(1500), z.boolean(), z.array(z.string().max(100)).max(30)]));
const adminInput = z.discriminatedUnion("action", [
	z.object({ action: z.literal("history"), email }),
	z.object({ action: z.literal("note"), email, body: z.string().trim().min(1).max(2000), operation }),
	z.object({ action: z.literal("remove-note"), email, id: z.string().regex(/^[0-9a-f]{64}$/), operation }),
	z.object({ action: z.literal("comp-time"), email, plan: z.string().min(1).max(128), days: z.number().int().min(1).max(3650), reason: z.string().trim().min(1).max(500), operation: z.string().trim().min(1).max(128) }),
	z.object({ action: z.literal("grant"), email, plan: z.string().min(1).max(128), endsOn: z.string().max(35).optional(), note: z.string().max(500).optional(), operation }),
	z.object({ action: z.literal("revoke"), email, id: z.string().min(1).max(256) }),
	z.object({ action: z.literal("suspend"), email, id: z.string().min(1).max(256) }),
	z.object({ action: z.literal("resume"), email, id: z.string().min(1).max(256) }),
	z.object({ action: z.literal("signout"), email, operation }),
	z.object({ action: z.literal("erase"), email, confirmation: email, operation }),
	z.object({ action: z.literal("settings") }),
	z.object({ action: z.literal("questions"), questions: questionsSchema, revision: z.string().nullable() }),
	z.object({ action: z.literal("webhook"), enabled: z.boolean(), types: z.array(z.enum(memberEventTypes)), revision: z.string().nullable() }),
	...destinationActions,
	z.object({ action: z.literal("destination-history"), id: z.uuid(), cursor: z.string().max(4096).optional() }),
	z.object({ action: z.literal("deliver") }),
	z.object({ action: z.literal("redeliver"), destination: z.uuid().optional(), id: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
const feedInput = z.object({ id: z.uuid(), limit: z.number().int().min(1).max(25).default(10), receipt: z.string().min(1).max(4096).optional() });
const profileInput = z.object({ action: z.enum(["read", "save"]), values: values.optional(), revision: z.string().nullable().optional() });
type Context = MemberToolsContext & { request: Request; cron?: PluginContext["cron"] };
type Repositories = (ctx: Context) => EmCashRepositories;

export async function scheduleDelivery(ctx: Pick<Context, "cron">) {
	if (ctx.cron && !(await ctx.cron.list()).some((t) => t.name === MEMBER_DELIVERY_TASK)) {
		await ctx.cron.schedule(MEMBER_DELIVERY_TASK, { schedule: "*/1 * * * *" });
	}
}

async function operatorAction(ctx: Context, repos: EmCashRepositories, input: z.infer<typeof adminInput>, actor: string) {
	switch (input.action) {
		case "history": return accountHistory(ctx, repos, validMailbox(input.email));
		case "settings": {
			await scheduleDelivery(ctx);
			return { ...await readQuestions(ctx.kv), webhook: await webhookSettings(ctx.kv), destinations: await destinationSettings(ctx.kv), eventTypes: memberEventTypes };
		}
		case "questions":
			await saveQuestions(ctx.kv, input.questions, input.revision);
			await repos.memberEvent({ type: "settings.questions_changed", actor, occurrence: input.revision ?? "initial" });
			return { saved: true };
		case "webhook":
			if (input.enabled && !webhookDestination()) throw new PluginRouteError("CONFIG_REQUIRED", "Configure an HTTPS webhook URL and signing secret on the server first.", 400);
			if (!(await saveWebhookSettings(ctx.kv, { enabled: input.enabled, types: input.types }, input.revision)).applied) {
				throw new PluginRouteError("CONFLICT", "The webhook settings changed. Reload first.", 409);
			}
			await scheduleDelivery(ctx);
			await repos.memberEvent({ type: "settings.webhook_changed", actor, occurrence: input.revision ?? "initial" });
			return { saved: true };
		case "destination-add": case "destination-edit": case "destination-rotate": case "destination-remove": {
			const result = await changeDestination(ctx.kv, input);
			await scheduleDelivery(ctx);
			await repos.memberEvent({ type: "settings.webhook_changed", resource: result.id, actor, occurrence: result.id + "/" + input.revision });
			return result;
		}
		case "destination-history": {
			const purpose = "deliveries/" + input.id;
			const current = (await destinations(ctx.kv))?.value.find(d => d.id === input.id);
			const page = await ctx.storage.member_event_deliveries.query({ where: { destination: input.id }, orderBy: { queuedAt: "desc" }, limit: 20,
				cursor: await openCursor(ctx.kv, purpose, input.cursor) });
			return { rows: page.items.map(({ data }) => ({ id: data.id, type: data.type, occurredAt: data.occurredAt,
				delivery: current?.generation !== data.generation && data.delivery !== "delivered" ? "off" : data.delivery, attempts: data.attempts, lastStatus: data.lastStatus })),
				cursor: await sealCursor(ctx.kv, purpose, page.cursor ?? null) };
		}
		case "deliver":
			await settleMemberPlans(ctx.storage.member_plan_state, repos, ctx.storage.member_events);
			return deliverAllMemberEvents(ctx.storage, ctx.kv);
		case "redeliver": {
			if (input.destination) {
				const key = await sha256Hex(input.destination + "/" + input.id), store = ctx.storage.member_event_deliveries;
				const row = await store.getVersioned(key), target = (await destinations(ctx.kv))?.value.find(d => d.id === input.destination);
				if (!target?.enabled || !target.url || row?.value.delivery !== "failed" || row.value.generation !== target.generation ||
					!(await store.compareAndSet(key, row.revision, { ...row.value, delivery: "pending", attempts: 0, nextAttempt: new Date().toISOString() })).applied) {
					throw new PluginRouteError("CONFLICT", "Only a failed delivery to the same active destination can be replayed.", 409);
				}
				ctx.log.info("Member event replayed by " + actor + " for destination " + target.id + ": " + input.id);
				return { queued: true };
			}
			const row = await ctx.storage.member_events.getVersioned(input.id), dest = webhookDestination();
			if (!row || row.value.delivery !== "failed" || !dest || row.value.destination !== await sha256Hex(dest.url)) {
				throw new PluginRouteError("CONFLICT", "Only failed deliveries to the configured endpoint can be replayed.", 409);
			}
			const saved = await ctx.storage.member_events.compareAndSet(input.id, row.revision, { ...row.value, delivery: "pending", attempts: 0, nextAttempt: new Date().toISOString() });
			if (!saved.applied) throw new PluginRouteError("CONFLICT", "Delivery state changed.", 409);
			ctx.log.info("Member event delivery replayed by " + actor + ": " + input.id);
			return { queued: true };
		}
	}
	const mailbox = validMailbox(input.email);
	if (input.action === "comp-time") return { grant: await grantCompTime({ repositories: repos, kv: ctx.kv, email: mailbox, planId: input.plan, days: input.days, reason: input.reason, key: input.operation, actor }) };
	if (input.action === "erase") {
		if (input.confirmation !== mailbox) throw new PluginRouteError("CONFIRMATION_REQUIRED", "Type the exact normalized email to erase this account.", 400);
		await eraseMember(ctx, repos, await effectiveStripeConfig(ctx.kv, getEmCashConfig()), mailbox, actor, input.operation);
		return { erased: true };
	}
	return withMemberWrite(ctx.kv, mailbox, async () => {
		if (input.action === "revoke") {
			const grant = await repos.entitlements.get(input.id);
			if (!grant || emailKeyFromMemberSubjectId(grant.subjectId) !== mailbox) throw new PluginRouteError("NOT_FOUND", "Grant not found for this member.", 404);
			const result = await revokeGrant({ repositories: repos, id: input.id, actor });
			if (!result.ok && grant.status !== "revoked") throw new PluginRouteError("CONFLICT", result.error, 409);
			return { revoked: true };
		}
		if (input.action === "suspend" || input.action === "resume") {
			const grant = await repos.entitlements.get(input.id);
			if (!grant || emailKeyFromMemberSubjectId(grant.subjectId) !== mailbox) throw new PluginRouteError("NOT_FOUND", "Grant not found for this member.", 404);
			const result = input.action === "suspend"
				? await suspendGrant({ repositories: repos, id: input.id, actor })
				: await resumeGrant({ repositories: repos, id: input.id, actor });
			if (!result.ok) throw new PluginRouteError("CONFLICT", result.error, 409);
			return { [input.action === "suspend" ? "suspended" : "resumed"]: true };
		}
		return runMemberCommand(ctx.kv, mailbox, actor, input, async (startedAt) => {
			if (input.action === "grant") {
				const id = "operator:" + await sha256Hex(mailbox + "/" + input.operation);
				const result = await grantMembership({ repositories: repos, email: mailbox, ruleId: input.plan, endsOn: input.endsOn, note: input.note,
					grantedBy: actor, id, distinct: true, now: new Date(startedAt) });
				if (!result.ok) throw new PluginRouteError("INVALID_GRANT", result.error, 400);
				return { saved: true };
			}
			const records = await accountRecords(repos, mailbox);
			if (!records.readers.length && !records.entitlements.length && !records.subscriptions.length && !records.teams.length && !records.gifts.length) throw new PluginRouteError("NOT_FOUND", "Member not found.", 404);
			if (input.action === "remove-note") {
				await removeNote(ctx, repos, mailbox, input.id, actor, startedAt);
				return { removed: true };
			}
			if (input.action === "note") {
				await addNote(ctx, repos, mailbox, input.body, actor, input.operation);
				return { saved: true };
			}
			const removed = await revokeMemberSessions(ctx.kv, mailbox, records.subjects, startedAt);
			await repos.memberEvent({ type: "member.signed_out", email: mailbox, actor, occurrence: mailbox + "/" + input.operation });
			return { removed };
		});
	});
}

/** Shared operator pagination for HTTP and the native MCP tools. */
export async function operatorLookupPage(ctx: MemberToolsContext, input: z.infer<typeof lookupSchema>) {
	const purpose = input.register ? JSON.stringify(["register", input.register, input.q, input.earlyOnly, input.memberId, input.exactEmail]) : "lookup/" + input.resource;
	const page = await lookup(ctx, { ...input, cursor: await openCursor(ctx.kv, purpose, input.cursor) });
	return { ...page, cursor: await sealCursor(ctx.kv, purpose, page.cursor) };
}

export function memberToolRoutes(repositories: Repositories) {
	return {
		"member-event-feed": definePluginRoute({ methods: ["POST"], public: true, request: { body: "json", maxBytes: 6000 }, input: feedInput,
			handler: async (context) => {
				const ctx = context as unknown as Context, input = feedInput.parse(context.input);
				return subscriberFeed(ctx.storage, ctx.kv, input.id, ctx.request.headers.get("Memberships-Subscriber-Key"), input.limit, input.receipt);
			} }),
		"member-lookup": definePluginRoute({ methods: ["GET"], permission: "plugins:manage", request: { body: "none" },
			handler: async (context) => {
				const ctx = context as unknown as Context;
				requireAdministrator(ctx);
				const input = lookupSchema.safeParse(context.input);
				if (!input.success) throw new PluginRouteError("INVALID_INPUT", "Invalid lookup or cursor.", 400);
				return operatorLookupPage(ctx, input.data);
			} }),
		"member-operations": definePluginRoute({ methods: ["POST"], permission: "plugins:manage", request: { body: "json", maxBytes: 64_000 }, input: adminInput,
			handler: async (context) => {
				const ctx = context as unknown as Context, actor = requireAdministrator(ctx);
				return operatorAction(ctx, repositories(ctx), adminInput.parse(context.input), actor);
			} }),
		"member-bulk-grants": definePluginRoute({ methods: ["POST"], permission: "plugins:manage", request: { body: "json", maxBytes: 240_000 }, input: bulkInput,
			handler: async (context) => {
				const ctx = context as unknown as Context, actor = requireAdministrator(ctx);
				return bulkGrants(ctx, repositories(ctx), bulkInput.parse(context.input), actor);
			} }),
		"member-import": definePluginRoute({ methods: ["POST"], permission: "plugins:manage", request: { body: "json", maxBytes: 900_000 }, input: csvInput,
			handler: async (context) => {
				const ctx = context as unknown as Context, actor = requireAdministrator(ctx);
				return runCsvImport(ctx, repositories(ctx), await effectiveStripeConfig(ctx.kv, getEmCashConfig()), csvInput.parse(context.input), actor);
			} }),
		"member-profile": definePluginRoute({ methods: ["POST"], public: true, request: { body: "json", maxBytes: 48_000 }, input: profileInput,
			handler: async (context) => {
				const ctx = context as unknown as Context, repos = repositories(ctx), input = profileInput.parse(context.input);
				const { questions, revision } = await readQuestions(ctx.kv);
				const session = await currentSession(repos, ctx.request, new Date());
				const mailboxes = new Set(session?.session.subjects.flatMap((s) => s.subjectType === "member" ? [emailKeyFromMemberSubjectId(s.subjectId)] : []));
				const mailbox = mailboxes.size === 1 ? [...mailboxes][0] : null;
				if (!mailbox) {
					if (input.action === "save") throw new PluginRouteError("FORBIDDEN", "Sign in with a verified email first.", 403);
					return { verified: false, questions: questions.filter((q) => q.atSignup), answers: {}, revision };
				}
				if (input.action === "save") {
					if (input.revision !== revision) throw new PluginRouteError("CONFLICT", "The profile questions changed. Reload the form.", 409);
					const answers = validateAnswers(questions, input.values ?? {}, true);
					await withMemberWrite(ctx.kv, mailbox, async () => {
						if (!(await currentSession(repos, ctx.request))) throw new PluginRouteError("FORBIDDEN", "Sign in with a verified email first.", 403);
						await repos.readers.recordVerifiedFree(mailbox, new Date());
						const version = await saveAnswers(ctx.kv, mailbox, answers, { replaceKeys: questions.map((q) => q.key) });
						if (version) {
							await repos.memberEvent({ type: "member.profile_updated", email: mailbox, occurrence: mailbox + "/" + version });
						}
					});
				}
				return { verified: true, questions, answers: await readAnswers(ctx.kv, mailbox), revision };
			} }),
	};
}
