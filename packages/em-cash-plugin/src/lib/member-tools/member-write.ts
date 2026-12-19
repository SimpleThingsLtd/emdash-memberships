import { PluginRouteError, type KVAccess } from "emdash";
import { sha256Hex } from "../rate-limit.js";
import type { SignInRouteOutput } from "../types.js";

const blocked = (message: string): never => { throw new PluginRouteError("CONFLICT", message, 409); };
export const journalKey = (memberId: string) => "member-tools:erasing:" + memberId;
const activityPrefix = (memberId: string) => "member-tools:granting:" + memberId + "/";

/** Grants and Checkouts can run concurrently. Erasure waits for each active member operation. */
export async function withConcurrentMemberWrite<T>(kv: KVAccess, email: string, operation: () => Promise<T>) {
	const memberId = await sha256Hex(email), key = activityPrefix(memberId) + crypto.randomUUID();
	await kv.set(key, Date.now() + 120_000);
	try {
		if ((await kv.get<number>("member-tools:writing:" + memberId) ?? 0) > Date.now() || await kv.get(journalKey(memberId))) {
			return blocked("This member is being updated. Try again.");
		}
		return await operation();
	} finally { await kv.delete(key); }
}

export async function withMemberWrite<T>(kv: KVAccess, email: string, operation: () => Promise<T>, erasing = false) {
	const memberId = await sha256Hex(email), key = "member-tools:writing:" + memberId;
	const previous = await kv.getVersioned<number>(key);
	if (previous && previous.value > Date.now()) blocked("This member is being updated. Try again.");
	const held = await kv.compareAndSet(key, previous?.revision ?? null, Date.now() + 120_000);
	if (!held.applied) return blocked("This member is being updated. Try again.");
	try {
		if (!erasing && await kv.get(journalKey(memberId))) blocked("Finish this member’s pending erasure first.");
		if (erasing && (await kv.list(activityPrefix(memberId))).some(({ value }) => typeof value === "number" && value > Date.now())) {
			blocked("A membership change is in progress. Retry erasure after it finishes.");
		}
		return await operation();
	} finally {
		await kv.compareAndDelete(key, held.revision);
	}
}

export async function verifiedMailboxSignIn(kv: KVAccess, email: string, issuedAt: string, finish: () => Promise<SignInRouteOutput>) {
	return withMemberWrite(kv, email, async () => {
		const cutoff = await kv.get<string>("member-tools:invalid-before:" + await sha256Hex(email));
		if (cutoff && issuedAt <= cutoff) return { ok: false, message: "Request a new sign-in link." };
		return finish();
	});
}
