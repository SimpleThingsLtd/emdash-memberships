import type { KVAccess } from "emdash";

import { consumeRateLimit } from "../rate-limit.js";
import { HOUR_MS } from "../reader-signin-policy.js";

/*
 * Sign-in tokens from emailed links.
 *
 * Only the SHA-256 hash of a token is stored, as the key. Anyone who can read
 * the plugin's storage sees which address a link was for, but cannot rebuild
 * the link. A token works once: consuming it is a compare-and-set on the
 * stored revision, so two requests racing with the same token cannot both
 * succeed. An expired record is treated as absent.
 */

const TOKEN_PREFIX = "signin:token:";
const CONSUME_RETRIES = 3;

/** At most this many links per address per window, so nobody can fill a member's inbox. */
export const SIGNIN_LINKS_PER_ADDRESS = 3;
export const SIGNIN_ADDRESS_WINDOW_MS = 15 * 60 * 1000;
/** The default third bucket: one link per address per minute. 0 turns it off. */
export const SIGNIN_LINKS_PER_ADDRESS_PER_MINUTE = 1;
export const SIGNIN_ADDRESS_MINUTE_WINDOW_MS = 60 * 1000;

export interface SignInTokenRecord {
	signupAnswers?: import("../member-tools/profile.js").Answers;
	/** Missing on older ordinary sign-in tokens. Both purposes require mailbox proof. */
	purpose?: "signin" | "purchase" | "signup";
	signupOrigin?: string;
	emailKey: string;
	createdAt: string;
	expiresAt: string;
	/** Where to send the reader after sign-in, already reduced to a pathname. */
	returnPath: string;
	usedAt: string | null;
}

export interface SignInTokenRepository {
	/** Stores a new token record under its hash. Refuses to overwrite one. */
	create(tokenHash: string, record: SignInTokenRecord): Promise<void>;
	/** Read the mailbox binding before acquiring its write lock. Only consume can authorize a session. */
	pendingMailbox(tokenHash: string, now: Date): Promise<Pick<SignInTokenRecord, "emailKey" | "createdAt"> | null>;
	/**
	 * Marks the token used and returns its record, or null when it is
	 * unknown, already used or expired. Exactly one caller gets the record.
	 */
	consume(tokenHash: string, now: Date): Promise<SignInTokenRecord | null>;
	/** Deletes records whose links have expired. Returns how many went. */
	deleteExpired(now: Date): Promise<number>;
	/**
	 * Counts one link request for an address against the 15-minute (or
	 * hourly, with `perHour`) bucket and, unless `perMinute` is 0, a separate
	 * one-per-minute bucket, and says whether another link may be sent under
	 * both. The counters are keyed by a hash of the address. Callers count
	 * every request, known address or not, so the limit reveals nothing.
	 */
	consumeAddressAllowance(emailKey: string, now: Date, perHour?: number, perMinute?: number): Promise<boolean>;
}

function isTokenRecord(value: unknown): value is SignInTokenRecord {
	if (!value || typeof value !== "object") return false;
	const record = value as Record<string, unknown>;
	return (
		typeof record.emailKey === "string" &&
		typeof record.createdAt === "string" &&
		typeof record.expiresAt === "string" &&
		typeof record.returnPath === "string" &&
		(record.usedAt === null || typeof record.usedAt === "string")
	);
}

export function createSignInTokenRepository(kv: KVAccess): SignInTokenRepository {
	return {
		async pendingMailbox(tokenHash, now) {
			const record = await kv.get<unknown>(TOKEN_PREFIX + tokenHash);
			return isTokenRecord(record) && record.usedAt === null && record.expiresAt > now.toISOString()
				? { emailKey: record.emailKey, createdAt: record.createdAt } : null;
		},

		async create(tokenHash, record) {
			const result = await kv.compareAndSet(TOKEN_PREFIX + tokenHash, null, record);
			if (!result.applied) {
				// 256 random bits never collide in practice; refuse rather than overwrite.
				throw new Error("A sign-in token with this hash already exists.");
			}
		},

		async consume(tokenHash, now) {
			const key = TOKEN_PREFIX + tokenHash;
			const nowIso = now.toISOString();
			for (let attempt = 0; attempt < CONSUME_RETRIES; attempt += 1) {
				const current = await kv.getVersioned<unknown>(key);
				if (!current || !isTokenRecord(current.value)) return null;
				const record = current.value;
				if (record.usedAt !== null) return null;
				if (record.expiresAt <= nowIso) {
					await kv.compareAndDelete(key, current.revision);
					return null;
				}
				const used: SignInTokenRecord = { ...record, usedAt: nowIso };
				const write = await kv.compareAndSet(key, current.revision, used);
				if (write.applied) {
					// The mark above is what makes the link single-use. Removing the
					// record afterwards only keeps storage tidy; if it fails, the
					// record stays marked used and still grants nothing.
					try {
						await kv.compareAndDelete(key, write.revision);
					} catch {
						// Left marked used.
					}
					return used;
				}
				// Someone else changed it first. Read again: it is now used.
			}
			return null;
		},

		async deleteExpired(now) {
			const nowIso = now.toISOString();
			let removed = 0;
			for (const entry of await kv.list(TOKEN_PREFIX)) {
				const value = entry.value;
				const stale =
					!isTokenRecord(value) || value.usedAt !== null || value.expiresAt <= nowIso;
				if (stale && (await kv.delete(entry.key))) removed += 1;
			}
			return removed;
		},

		async consumeAddressAllowance(emailKey, now, perHour, perMinute) {
			// Both buckets are counted every time, known address or not, so
			// neither the result nor the timing says anything about the address.
			const result = await consumeRateLimit({
				kv,
				namespace: perHour === undefined ? "signin-address" : "signin-address-hour",
				identity: emailKey,
				max: perHour ?? SIGNIN_LINKS_PER_ADDRESS,
				windowMs: perHour === undefined ? SIGNIN_ADDRESS_WINDOW_MS : HOUR_MS,
				now: now.getTime(),
			});
			if (perMinute === 0) return result.allowed;
			const minute = await consumeRateLimit({
				kv,
				namespace: "signin-address-minute",
				identity: emailKey,
				max: perMinute ?? SIGNIN_LINKS_PER_ADDRESS_PER_MINUTE,
				windowMs: SIGNIN_ADDRESS_MINUTE_WINDOW_MS,
				now: now.getTime(),
			});
			return result.allowed && minute.allowed;
		},
	};
}
