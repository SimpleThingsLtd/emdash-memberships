import { type KVAccess, type StorageCollection } from "emdash";
import { destinations, signingSecret } from "./destinations.js";
import { integrationEnvelope, recoverFanout, type EventStores } from "./outbox.js";
import { sha256Hex } from "../rate-limit.js";
import { eventEnvelope, webhookDestination, type MemberEventType, type StoredEvent } from "./events.js";

export const MEMBER_DELIVERY_TASK = "member-webhook-delivery";
export const MAX_ATTEMPTS = 5;
const SETTING = "member-tools:webhook";
export interface WebhookSelection { enabled: boolean; types: MemberEventType[] }
export async function webhookSettings(kv: KVAccess) {
	const stored = await kv.getVersioned<WebhookSelection>(SETTING);
	return { enabled: stored?.value.enabled ?? true, types: stored?.value.types ?? [], revision: stored?.revision ?? null,
		host: webhookDestination() ? new URL(webhookDestination()!.url).host : null };
}
export function saveWebhookSettings(kv: KVAccess, value: WebhookSelection, revision: string | null) {
	return kv.compareAndSet(SETTING, revision, value);
}

export async function deliverySignature(secret: string, timestamp: string, id: string, body: string) {
	const bytes = new TextEncoder();
	const key = await crypto.subtle.importKey("raw", bytes.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
	const mac = await crypto.subtle.sign("HMAC", key, bytes.encode([timestamp, id, body].join(".")));
	return Array.from(new Uint8Array(mac), (n) => n.toString(16).padStart(2, "0")).join("");
}

export async function deliverMemberEvents(store: StorageCollection<StoredEvent>, kv: KVAccess,
	now = new Date(), send: typeof fetch = fetch) {
	const config = webhookDestination();
	if (!config) return { attempted: 0 };
	const settings = await webhookSettings(kv);
	if (!settings.enabled) return { attempted: 0 };
	const destination = await sha256Hex(config.url);
	return drain(store, now, send, eventEnvelope, async row =>
		row.destination === destination && (!settings.types.length || settings.types.includes(row.type)) ? config : null);
}

type Receiver = { url: string; secret: string };
async function drain<T extends StoredEvent>(store: StorageCollection<T>, now: Date, send: typeof fetch,
	envelope: (row: T) => object, receiver: (row: T) => Promise<Receiver | null>, discardPayload: (row: T) => T = row => row) {
	const at = now.toISOString();
	const page = await store.query({ where: { delivery: "pending", nextAttempt: { lte: at } }, orderBy: { nextAttempt: "asc" }, limit: 5 });
	let attempted = 0;
	for (const { id } of page.items) {
		const current = await store.getVersioned(id);
		if (!current || current.value.delivery !== "pending" || current.value.nextAttempt > at) continue;
		const row = current.value;
		if (row.attempts >= MAX_ATTEMPTS) {
			await store.compareAndSet(id, current.revision, { ...row, delivery: "failed" });
			continue;
		}
		// Count the attempt before sending. A crash or lost response leaves a bounded lease,
		// and every retry carries exactly the same event ID and body.
		const claimed: T = { ...row, attempts: row.attempts + 1, nextAttempt: new Date(+now + 60_000).toISOString() };
		const lease = await store.compareAndSet(id, current.revision, claimed);
		if (!lease.applied) continue;
		let ok = false, status = 0;
		try {
			const config = await receiver(row);
			if (!config) {
				await store.compareAndSet(id, lease.revision, { ...discardPayload(row), delivery: "off" });
				continue;
			}
			const body = JSON.stringify(envelope(row)), timestamp = String(Math.floor(+now / 1000));
			const signature = await deliverySignature(config.secret, timestamp, row.id, body);
			const response = await send(config.url, { method: "POST", redirect: "manual", signal: AbortSignal.timeout(5000), body,
				headers: { "content-type": "application/json", "Memberships-Delivery": row.id, "Memberships-Signature": `t=${timestamp},v1=${signature}` } });
			ok = response.ok;
			status = response.status;
			await response.body?.cancel();
		} catch { /* The lease also covers a transport timeout. Never retain response bodies. */ }
		const delivery = ok ? "delivered" : claimed.attempts >= MAX_ATTEMPTS ? "failed" : "pending";
		await store.compareAndSet(id, lease.revision, { ...(ok ? discardPayload(claimed) : claimed), delivery, lastStatus: status,
			nextAttempt: new Date(+now + 60_000 * 2 ** (claimed.attempts - 1)).toISOString() });
		attempted++;
	}
	return { attempted };
}

export async function deliverAllMemberEvents(storage: EventStores, kv: KVAccess, now = new Date(), send: typeof fetch = fetch) {
	const host = await deliverMemberEvents(storage.member_events, kv, now, send);
	await recoverFanout(storage);
	const publishers = await drain(storage.member_event_deliveries, now, send, integrationEnvelope, async row => {
		// Check current consent and credential after claiming, including on manual replay.
		const item = (await destinations(kv))?.value.find(d => d.id === row.destination && d.generation === row.generation && d.enabled);
		return item?.url ? { url: item.url, secret: await signingSecret(item) } : null;
	}, ({ profile, hasProfile, ...receipt }) => receipt);
	return { attempted: host.attempted + publishers.attempted };
}
