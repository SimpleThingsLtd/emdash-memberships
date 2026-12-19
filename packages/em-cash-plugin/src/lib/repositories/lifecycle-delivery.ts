import type { KVAccess } from "emdash";
import { normalizeEmail } from "../email.js";
import type { ScheduledEmailKind } from "../membership-email-config.js";
import { sha256Hex } from "../rate-limit.js";

interface MembershipOfferConsent {
	enabled: boolean;
	changedAt: string;
	/** Ties a queued invitation to the opt-in that allowed it. */
	generation: string;
}

async function consentKey(email: string): Promise<string> {
	const canonical = normalizeEmail(email);
	if (!canonical) throw new Error("A verified reader email is required.");
	return "emails:offer-consent:" + await sha256Hex(canonical);
}

export async function readOfferConsent(kv: KVAccess, email: string): Promise<MembershipOfferConsent | null> {
	return kv.get<MembershipOfferConsent>(await consentKey(email));
}

export async function membershipOfferPreference(kv: KVAccess, email: string): Promise<{ enabled: boolean }> {
	return { enabled: (await readOfferConsent(kv, email))?.enabled === true };
}

export async function saveMembershipOfferPreference(kv: KVAccess, email: string, enabled: boolean): Promise<void> {
	const key = await consentKey(email);
	for (let attempt = 0; attempt < 5; attempt++) {
		const current = await kv.getVersioned<MembershipOfferConsent>(key);
		if (current?.value.enabled === enabled) return;
		const write = await kv.compareAndSet(key, current?.revision ?? null, { enabled, generation: crypto.randomUUID(), changedAt: new Date().toISOString() });
		if (write.applied) return;
	}
	throw new Error("Your email preference changed in another request. Try again.");
}

export type LifecycleJobSource =
	| { type: "subscription"; id: string; emailHash: string; date: string; consentGeneration?: string }
	| { type: "notice"; recipient: string; planName: string; actionPath?: string; personalMessage?: string; redeemBy?: string; giftId?: string; noticeDate?: string };

export interface LifecycleJob {
	kind: ScheduledEmailKind;
	state: "pending" | "sending" | "finished";
	dueAt: string;
	attempts: number;
	/** Removed after processing. A finished row prevents replays even after history rotates. */
	source?: LifecycleJobSource;
}
