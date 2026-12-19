import { createHash } from "node:crypto";
import type { KVAccess } from "emdash";
import { sha256Hex } from "../rate-limit.js";

const PREFIX = "mailchimp:consent:";
export const MAILCHIMP_SYNC_TASK = "mailchimp-consent-sync";

interface Consent {
	email: string;
	audience: string;
	enabled: boolean;
	changedAt: string;
	source: "reader" | "mailchimp" | "import";
	reconfirm?: boolean;
	confirming?: boolean;
}

export function mailchimpAudience(env = process.env) {
	const key = env.EM_CASH_MAILCHIMP_API_KEY?.trim();
	const server = key?.match(/-(us[0-9]{1,3})$/)?.[1];
	const audience = env.EM_CASH_MAILCHIMP_AUDIENCE_ID?.trim();
	if (!key || !server || !audience || !/^[a-zA-Z0-9]{1,64}$/.test(audience)) return null;
	return { key, id: `${server}/${audience}`, endpoint: `https://${server}.api.mailchimp.com/3.0/lists/${audience}/members` };
}

type Audience = NonNullable<ReturnType<typeof mailchimpAudience>>;

export async function saveMailingConsent(kv: KVAccess, audience: Audience, email: string, enabled: boolean) {
	const key = PREFIX + await sha256Hex(email);
	for (let attempt = 0; attempt < 5; attempt++) {
		const current = await kv.getVersioned<Consent>(key);
		const consent: Consent = {
			email, audience: audience.id, enabled, changedAt: new Date().toISOString(), source: "reader",
			...(enabled && (current?.value.audience === audience.id || current?.value.audience === "*") &&
				(!current.value.enabled || current.value.reconfirm) ? { reconfirm: true } : {}),
		};
		if ((await kv.compareAndSet(key, current?.revision ?? null, consent)).applied) return key;
	}
	throw new Error("Mailing preference changed in another request. Try again.");
}

export async function readMailingConsent(kv: KVAccess, audience: Audience, email: string) {
	const consent = await kv.get<Consent>(PREFIX + await sha256Hex(email));
	return consent && (consent.audience === audience.id || consent.audience === "*") ? consent : null;
}

async function memberRequest(audience: Audience, email: string, method: string, body?: object) {
	const member = createHash("md5").update(email).digest("hex");
	return fetch(`${audience.endpoint}/${member}`, {
		method, redirect: "error", signal: AbortSignal.timeout(5000),
		headers: { authorization: `Basic ${btoa(`emdash:${audience.key}`)}`, "content-type": "application/json" },
		body: body ? JSON.stringify(body) : undefined,
	});
}

async function readMemberStatus(audience: Audience, email: string): Promise<string | null> {
	const response = await memberRequest(audience, email, "GET");
	if (response.status === 404) return null;
	if (!response.ok) throw new Error("Mailchimp member lookup failed");
	return (await response.json() as { status?: string }).status ?? "unknown";
}

export async function mailingPreferenceStatus(kv: KVAccess, audience: Audience, email: string) {
	const consent = await readMailingConsent(kv, audience, email);
	if (consent) return { enabled: consent.enabled, confirming: consent.confirming ?? false, withdrawnAtProvider: consent.source === "mailchimp" };
	try {
		const status = await readMemberStatus(audience, email);
		return { enabled: status === "subscribed" || status === "pending", confirming: status === "pending", withdrawnAtProvider: status === "unsubscribed" || status === "cleaned" };
	} catch {
		return { enabled: false, confirming: false, withdrawnAtProvider: false };
	}
}

export async function syncMailingConsent(kv: KVAccess, audience: Audience, key: string) {
	for (let attempt = 0; attempt < 3; attempt++) {
		const current = await kv.getVersioned<Consent>(key);
		if (!current || !current.value.email || (current.value.audience !== audience.id && current.value.audience !== "*")) return;
		const { email, enabled } = current.value;
		const status = await readMemberStatus(audience, email);
		const absent = status === null;
		if ((await kv.getVersioned<Consent>(key))?.revision !== current.revision) continue;
		if (enabled && current.value.reconfirm && status === "unsubscribed") {
			const result = await memberRequest(audience, email, "PATCH", { status: "pending" });
			if (!result.ok) throw new Error("Mailchimp confirmation request failed");
			continue;
		}
		if (enabled && (status === "pending" || status === "subscribed") &&
			(current.value.reconfirm || Boolean(current.value.confirming) !== (status === "pending"))) {
			const result = await kv.compareAndSet(key, current.revision, {
				...current.value, reconfirm: false, confirming: status === "pending",
			});
			if (result.applied) return;
			continue;
		}
		if (enabled && absent) {
			// A repeat after a timeout will read the remote contact. An existing
			// or concurrently created contact never receives a status override.
			const result = await memberRequest(audience, email, "PUT", { email_address: email, status_if_new: "subscribed" });
			if (!result.ok) throw new Error("Mailchimp subscription sync failed");
		} else if (!enabled && (status === "subscribed" || status === "pending")) {
			const result = await memberRequest(audience, email, "PATCH", { status: "unsubscribed" });
			if (!result.ok) throw new Error("Mailchimp withdrawal sync failed");
		} else if (enabled && ["unsubscribed", "cleaned", "archived"].includes(status ?? "")) {
			const result = await kv.compareAndSet(key, current.revision, {
				...current.value, enabled: false, reconfirm: false, confirming: false, source: "mailchimp", changedAt: new Date().toISOString(),
			});
			if (!result.applied) continue;
			return;
		}
		if ((await kv.getVersioned<Consent>(key))?.revision === current.revision) return;
	}
	throw new Error("Mailing preference changed during synchronization");
}

export async function syncMailchimpAudience(kv: KVAccess) {
	const audience = mailchimpAudience();
	if (!audience) return;
	const entries = (await kv.list(PREFIX)).sort((a, b) => a.key.localeCompare(b.key));
	const cursorKey = "mailchimp:cursor";
	const cursor = await kv.get<string>(cursorKey);
	const start = cursor ? entries.findIndex((entry) => entry.key > cursor) : 0;
	for (const entry of entries.slice(Math.max(0, start), Math.max(0, start) + 5)) {
		try {
			await syncMailingConsent(kv, audience, entry.key);
		} catch {
			// Leave the preference in place and retry on the next pass.
		}
		await kv.set(cursorKey, entry.key);
	}
}

/** A CSV can carry a withdrawal. Only the reader can give fresh consent. */
export async function memberWithdrawal(kv: KVAccess, email: string) {
	const row = await kv.get<Consent>(PREFIX + await sha256Hex(email));
	return row?.enabled === false;
}

export async function importWithdrawal(kv: KVAccess, email: string, erase = false) {
	const key = PREFIX + await sha256Hex(email);
	for (let attempt = 0; attempt < 5; attempt++) {
		const current = await kv.getVersioned<Consent>(key);
		if (current?.value.enabled === false && (!erase || !current.value.email)) return;
		const next: Consent = { email: erase ? "" : email, enabled: false, audience: current?.value.audience ?? "*",
			source: "import", changedAt: new Date().toISOString() };
		if ((await kv.compareAndSet(key, current?.revision ?? null, next)).applied) return;
	}
	throw new Error("Mailing consent changed. Try again.");
}
