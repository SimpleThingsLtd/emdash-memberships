import { PluginRouteError, type KVAccess, type StorageCollection } from "emdash";
import { sha256Hex } from "../rate-limit.js";
import { destinations } from "./destinations.js";
import { eventEnvelope, recordMemberEvent, type EventInput, type StoredEvent, type IntegrationDelivery } from "./events.js";
import { openCursor, sealCursor } from "./pagination.js";
import { readAnswers } from "./profile.js";

export interface EventStores {
	member_events: StorageCollection<StoredEvent>;
	member_event_deliveries: StorageCollection<IntegrationDelivery>;
}
// Freeze the audience and its explicitly selected answers in the same CAS as the event.
// A crash between the event and any destination row is recoverable by the next drain.
export async function publishMemberEvent(storage: EventStores, kv: KVAccess, input: EventInput) {
	const selected = ((await destinations(kv))?.value ?? []).filter(d => d.enabled && (!d.types.length || d.types.includes(input.type)));
	const includeProfile = input.type === "member.profile_updated" || input.type === "member.created";
	const answers = includeProfile && input.email && selected.some(d => d.profileFields.length) ? await readAnswers(kv, input.email) : {};
	const targets = selected.map(d => {
		const profile = Object.fromEntries(d.profileFields.filter(k => Object.hasOwn(answers, k)).map(k => [k, answers[k]!]));
		return { id: d.id, generation: d.generation, pull: d.url === null, ...(Object.keys(profile).length && { profile }) };
	});
	const id = await recordMemberEvent(storage.member_events, input, targets);
	if (targets.length) await queueEvent(storage, id);
	return id;
}
async function queueEvent(storage: EventStores, id: string) {
	const stored = await storage.member_events.getVersioned(id);
	if (!stored?.value.targets) return;
	const { targets, fanout, ...event } = stored.value;
	const queuedAt = event.queuedAt ?? new Date().toISOString();
	for (const target of targets) {
		const key = await sha256Hex(target.id + "/" + id);
		await storage.member_event_deliveries.compareAndSet(key, null, { ...eventEnvelope(event), destination: target.id, generation: target.generation,
			delivery: target.pull ? "waiting" : "pending", attempts: 0, queuedAt, nextAttempt: queuedAt,
			...(target.profile && { profile: target.profile, hasProfile: true }) });
	}
	await storage.member_events.compareAndSet(id, stored.revision, event);
}
export async function recoverFanout(storage: EventStores) {
	const page = await storage.member_events.query({ where: { fanout: "pending" }, limit: 5 });
	for (const { id } of page.items) await queueEvent(storage, id);
}
export function integrationEnvelope(row: IntegrationDelivery) {
	return { ...eventEnvelope(row), ...(row.profile && { profile: row.profile }) };
}

/** A receipt names only rows actually returned to this subscriber. Late inserts cannot be skipped by an acknowledgement. */
export async function subscriberFeed(storage: EventStores, kv: KVAccess, id: string, token: string | null, limit: number, receipt?: string) {
	const config = (await destinations(kv))?.value.find(d => d.id === id && d.enabled && d.url === null);
	if (!token || token.length !== 43 || !config || await sha256Hex(token) !== config.credential) throw new PluginRouteError("FORBIDDEN", "Invalid subscriber credential.", 403);
	const purpose = "member-events/" + config.id + "/" + config.generation;
	const store = storage.member_event_deliveries;
	if (receipt) {
		const ids = JSON.parse((await openCursor(kv, purpose, receipt))!) as string[];
		for (const key of ids) {
			const row = await store.getVersioned(key);
			if (row?.value.delivery === "waiting") {
				const { profile, hasProfile, ...rest } = row.value;
				const saved = await store.compareAndSet(key, row.revision, { ...rest, delivery: "delivered" });
				if (!saved.applied && (await store.get(key))?.delivery === "waiting") throw new PluginRouteError("CONFLICT", "Retry this acknowledgement.", 409);
			}
		}
		return { acknowledged: true };
	}
	await recoverFanout(storage);
	const page = await store.query({ where: { destination: id, generation: config.generation, delivery: "waiting" }, orderBy: { queuedAt: "asc" }, limit });
	return { events: page.items.map(({ data }) => integrationEnvelope(data)), receipt: page.items.length ? await sealCursor(kv, purpose, JSON.stringify(page.items.map(row => row.id))) : null };
}

export async function eraseEventProfiles(storage: EventStores, memberId: string) {
	for (;;) {
		const page = await storage.member_events.query({ where: { memberId, fanout: "pending" }, limit: 30 });
		if (!page.items.length) break;
		for (const { id } of page.items) await queueEvent(storage, id);
	}
	for (;;) {
		const rows = await storage.member_event_deliveries.query({ where: { memberId, hasProfile: true }, limit: 30 });
		if (!rows.items.length) return;
		for (const { id } of rows.items) {
			const row = await storage.member_event_deliveries.getVersioned(id);
			if (!row?.value.hasProfile) continue;
			const { profile, hasProfile, ...rest } = row.value;
			await storage.member_event_deliveries.compareAndSet(id, row.revision, { ...rest, delivery: rest.delivery === "delivered" ? "delivered" : "off" });
		}
	}
}
