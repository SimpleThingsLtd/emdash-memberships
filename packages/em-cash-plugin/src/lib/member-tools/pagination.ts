import { PluginRouteError, type KVAccess } from "emdash";
import { Buffer } from "node:buffer";

// EmDash storage cursors include the underlying row ID. A paid entitlement may have a
// Checkout Session ID in that key, so private APIs wrap the cursor before returning it.
const KEY = "member-tools:pagination-key";
export async function privateKey(kv: KVAccess, name: string) {
	let stored = await kv.get<string>(name);
	if (!stored) {
		const candidate = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
		stored = (await kv.compareAndSet(name, null, candidate)).applied ? candidate : await kv.get<string>(name);
	}
	if (!stored) throw new Error("Pagination key unavailable.");
	return crypto.subtle.importKey("raw", Uint8Array.from(Buffer.from(stored, "base64url")), "AES-GCM", false, ["encrypt", "decrypt"]);
}

export async function encryptPrivateValue(key: CryptoKey, purpose: string, value: string) {
	const iv = crypto.getRandomValues(new Uint8Array(12));
	const body = await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: new TextEncoder().encode(purpose) },
		key, new TextEncoder().encode(value));
	return Buffer.concat([iv, new Uint8Array(body)]).toString("base64url");
}

export async function decryptPrivateValue(key: CryptoKey, purpose: string, value: string) {
	const bytes = Uint8Array.from(Buffer.from(value, "base64url"));
	const body = await crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.slice(0, 12), additionalData: new TextEncoder().encode(purpose) },
		key, bytes.slice(12));
	return new TextDecoder().decode(body);
}

export async function sealCursor(kv: KVAccess, purpose: string, cursor: string | null) {
	return cursor ? encryptPrivateValue(await privateKey(kv, KEY), purpose, cursor) : null;
}

export async function openCursor(kv: KVAccess, purpose: string, value?: string) {
	if (!value) return undefined;
	try {
		return await decryptPrivateValue(await privateKey(kv, KEY), purpose, value);
	} catch { throw new PluginRouteError("INVALID_CURSOR", "Start a new lookup or export.", 400); }
}
