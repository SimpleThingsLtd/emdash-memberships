import { Buffer } from "node:buffer";
import { decodePluginSettingValue, encryptPluginSetting, PluginRouteError, resolvePluginEncryptionKeys, type EncryptedPluginSetting, type KVAccess } from "emdash";
import { z } from "zod";
import { EM_CASH_PLUGIN_ID } from "../types.js";
import { sha256Hex } from "../rate-limit.js";
import { memberEventTypes, httpsDestination, type MemberEventType } from "./events.js";
import { readQuestions } from "./profile.js";

const KEY = "member-tools:destinations";
export interface Destination {
	id: string;
	name: string;
	url: string | null; // A null URL identifies an acknowledged pull subscription.
	types: MemberEventType[];
	profileFields: string[];
	enabled: boolean;
	generation: string;
	credential: EncryptedPluginSetting | string;
}
const revision = z.string().nullable();
const selection = {
	name: z.string().trim().min(1).max(100), types: z.array(z.enum(memberEventTypes)).max(memberEventTypes.length),
	profileFields: z.array(z.string().max(40)).max(24).default([]), enabled: z.boolean(),
};
export const destinationActions = [
	z.object({ action: z.literal("destination-add"), url: z.string().max(2048).nullable(), ...selection, revision }),
	z.object({ action: z.literal("destination-edit"), id: z.uuid(), ...selection, revision }),
	z.object({ action: z.literal("destination-rotate"), id: z.uuid(), revision }),
	z.object({ action: z.literal("destination-remove"), id: z.uuid(), revision }),
] as const;
export type DestinationAction = z.infer<(typeof destinationActions)[number]>;
export const destinations = (kv: KVAccess) => kv.getVersioned<Destination[]>(KEY);
export async function destinationSettings(kv: KVAccess) {
	const stored = await destinations(kv);
	return { items: (stored?.value ?? []).map(({ credential, generation, ...publicSettings }) => publicSettings), revision: stored?.revision ?? null };
}
const field = (item: Pick<Destination, "id" | "url">) => JSON.stringify(["member-webhook", item.id, item.url]);
export async function signingSecret(item: Destination) {
	return decodePluginSettingValue<string>(EM_CASH_PLUGIN_ID, field(item), item.credential, { [field(item)]: { type: "secret", label: "Member webhook" } });
}
const conflict = () => new PluginRouteError("CONFLICT", "Destination settings changed. Reload first.", 409);
export async function changeDestination(kv: KVAccess, input: DestinationAction) {
	const stored = await destinations(kv);
	if ((stored?.revision ?? null) !== input.revision) throw conflict();
	let items = stored?.value ?? [];
	const id = input.action === "destination-add" ? crypto.randomUUID() : input.id;
	const old = items.find(d => d.id === id);
	if (!old && input.action !== "destination-add") throw conflict();
	let secret: string | undefined;
	if (input.action === "destination-remove") {
		items = items.filter(d => d.id !== id);
	} else {
		const url = input.action === "destination-add" ? httpsDestination(input.url) : old!.url;
		if (input.action === "destination-add" && input.url !== null && !url) throw new PluginRouteError("INVALID_URL", "Enter an HTTPS URL without user credentials, query or fragment.", 400);
		const selection = input.action === "destination-rotate" ? old! : input;
		const types = [...new Set(selection.types)].sort(), profileFields = [...new Set(selection.profileFields)].sort();
		if (input.action !== "destination-rotate" && profileFields.length) {
			const { questions } = await readQuestions(kv);
			if (profileFields.some(k => !questions.some(q => q.key === k))) throw new PluginRouteError("INVALID_FIELD", "Choose a current profile question.", 400);
		}
		let credential = old?.credential;
		if (!credential || input.action === "destination-rotate") {
			secret = Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
			if (url) {
				const keys = await resolvePluginEncryptionKeys();
				if (!keys?.length) throw new PluginRouteError("CONFIG_REQUIRED", "Set the host EMDASH_ENCRYPTION_KEY to store a webhook signing key.", 400);
				credential = await encryptPluginSetting(EM_CASH_PLUGIN_ID, field({ id, url }), secret, keys);
			} else credential = await sha256Hex(secret);
		}
		const policyChanged = !old || old.enabled !== selection.enabled || JSON.stringify([old.types, old.profileFields]) !== JSON.stringify([types, profileFields]);
		const next = { id, url, name: selection.name, enabled: selection.enabled, types, profileFields, credential,
			generation: policyChanged ? crypto.randomUUID() : old.generation };
		items = old ? items.map(d => d.id === id ? next : d) : [...items, next];
	}
	if (!(await kv.compareAndSet(KEY, input.revision, items)).applied) throw conflict();
	return { id, ...(secret && { secret }) };
}
