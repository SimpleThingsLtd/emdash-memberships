import { PluginRouteError, type StorageCollection } from "emdash";
import { sha256Hex } from "../rate-limit.js";
import { decryptPrivateValue, encryptPrivateValue, privateKey } from "./pagination.js";
import type { MemberToolsContext } from "./context.js";
import type { RegisterFilter, RegisterMember, RegisterQuery } from "./register.js";

const BLOCK = 64;
const MAX_BLOCKS_PER_PAGE = 12;
const LIFETIME = 30 * 60_000;
// Erasure drops this key after removing the member's records, including for views still being built.
export const registerViewKey = "member-tools:register-view-key";
export type RegisterViewRecord = { expiresAt: number; count: number; browse?: boolean; ciphertext?: string };
export type RegisterEntry = { member: Omit<RegisterMember, "member_id">; filters: RegisterFilter[] };
type Context = Pick<MemberToolsContext, "storage" | "kv">;

function expired(): never {
	throw new PluginRouteError("REGISTER_VIEW_EXPIRED", "Refresh the register or start the export again.", 409);
}

export async function pruneRegisterViews(store: StorageCollection<RegisterViewRecord>, now = Date.now()) {
	const stale = await store.query({ where: { expiresAt: { lte: now } }, limit: 100 });
	if (stale.items.length) await store.deleteMany(stale.items.map(item => item.id));
}

function matches(entry: RegisterEntry, input: RegisterQuery, q: string) {
	const row = entry.member;
	if (!entry.filters.includes(input.register) || (input.earlyOnly && !row.founder)) return false;
	if (input.exactEmail) return row.email === q;
	return !q || [row.email, ...row.customers, ...row.plans].some(value => value.toLowerCase().includes(q));
}

async function select(entries: RegisterEntry[], input: RegisterQuery, q: string) {
	const matching = entries.filter(entry => matches(entry, input, q));
	if (!input.memberId) return matching;
	for (const entry of matching) if (await sha256Hex(entry.member.email) === input.memberId) return [entry];
	return [];
}

async function saveView(store: StorageCollection<RegisterViewRecord>, key: CryptoKey, entries: RegisterEntry[], browse: boolean) {
	const id = crypto.randomUUID();
	const expiresAt = Date.now() + LIFETIME;
	for (let offset = 0; offset < entries.length; offset += BLOCK) {
		const block = id + "/" + Math.floor(offset / BLOCK);
		const ciphertext = await encryptPrivateValue(key, block, JSON.stringify(entries.slice(offset, offset + BLOCK)));
		await store.put(block, { expiresAt, count: entries.length, ciphertext });
	}
	// Publish only complete views. Every block can be collected even after an interrupted build.
	await store.put(id, { expiresAt, count: entries.length, browse });
	return id;
}

async function readBlock(store: StorageCollection<RegisterViewRecord>, key: CryptoKey, view: string, index: number) {
	const id = view + "/" + index;
	const block = await store.get(id);
	if (!block?.ciphertext) return expired();
	try {
		return JSON.parse(await decryptPrivateValue(key, id, block.ciphertext)) as RegisterEntry[];
	} catch { return expired(); }
}

async function result(entries: RegisterEntry[], view: string | null, offset: number | null, browse = false) {
	const rows = await Promise.all(entries.map(async ({ member }) => ({ ...member, member_id: await sha256Hex(member.email) })));
	return { rows, ...(browse ? { view } : {}), cursor: offset === null ? null : view + "/" + offset };
}

/** A browse view serves new filters and searches. Standalone exports retain only matching rows. */
export async function pageRegister(ctx: Context, input: RegisterQuery, load: () => Promise<RegisterEntry[]>) {
	const store = ctx.storage.member_register_pages;
	const q = input.q.trim().toLowerCase();
	const key = await privateKey(ctx.kv, registerViewKey);
	const cursor = input.cursor?.split("/");
	const id = cursor?.[0] ?? input.view;
	if (!id || id === "new") {
		const all = await load();
		const matching = await select(all, input, q);
		if (id !== "new" && matching.length <= input.limit) return result(matching, null, null);
		const reusable = id === "new";
		const entries = reusable ? all : matching;
		await pruneRegisterViews(store);
		const view = await saveView(store, key, entries, reusable);
		const next = matching[input.limit];
		return result(matching.slice(0, input.limit), view, next ? entries.indexOf(next) : null, reusable);
	}
	const offset = Number(cursor?.[1] ?? 0);
	if ((cursor && cursor.length !== 2) || !Number.isSafeInteger(offset) || offset < 0 ||
		(input.view && input.view !== "new" && input.view !== id)) return expired();
	const header = await store.get(id);
	if (!header || header.expiresAt <= Date.now() || offset > header.count || (input.view && !header.browse)) return expired();
	const lastBlock = Math.ceil(header.count / BLOCK);
	if (input.exactEmail) {
		let low = 0, high = lastBlock;
		while (low < high) {
			const mid = Math.floor((low + high) / 2);
			const entries = await readBlock(store, key, id, mid);
			if (q < entries[0]!.member.email) high = mid;
			else if (q > entries[entries.length - 1]!.member.email) low = mid + 1;
			else return result(await select(entries, input, q), id, null, header.browse);
		}
		return result([], id, null, header.browse);
	}
	const rows: RegisterEntry[] = [];
	const first = Math.floor(offset / BLOCK), end = Math.min(lastBlock, first + MAX_BLOCKS_PER_PAGE);
	for (let index = first; index < end; index++) {
		const entries = await readBlock(store, key, id, index);
		for (const entry of await select(entries.slice(Math.max(0, offset - index * BLOCK)), input, q)) {
			if (rows.length === input.limit) return result(rows, id, index * BLOCK + entries.indexOf(entry), header.browse);
			rows.push(entry);
		}
	}
	return result(rows, id, end < lastBlock ? end * BLOCK : null, header.browse);
}
