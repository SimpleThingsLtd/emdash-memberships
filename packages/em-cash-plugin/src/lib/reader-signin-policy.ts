import { z } from "zod";
import { EM_CASH_READER_COOKIE, EM_CASH_SESSION_COOKIE } from "./types.js";

export const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;
const reservedCookies = new Set([
	EM_CASH_READER_COOKIE, "astro-session", "emdash_session", "emdash_setup_nonce", "emdash_wp_auth_state",
]);

// Stored expiries are sortable four-digit-year ISO timestamps. Check the duration before issuing a link or cookie.
const lifetime = (unitMs: number) => z.number().int().positive().refine(value => {
	const year = new Date(Date.now() + value * unitMs).getUTCFullYear();
	return Number.isFinite(year) && year <= 9999;
}, "The expiry must fit a four-digit calendar year.");

export const readerSignInOptions = z.object({
	// Leave room for the UUID and cookie attributes below the browser's 4096-byte limit.
	cookieName: z.string().min(1).max(3800)
		.regex(/^[!#$%&'*+.^_`|~0-9a-zA-Z-]+$/, "Use a valid HTTP cookie name.")
		.refine(name => !reservedCookies.has(name), "Choose a name distinct from EmDash and the anonymous reader cookie.")
		.default(EM_CASH_SESSION_COOKIE),
	linkTtlMinutes: lifetime(60_000).default(15),
	sessionTtlDays: lifetime(DAY_MS).default(365),
	// Omission retains the original separate 15-minute address and one-minute client windows.
	maxLinksPerEmailPerHour: z.number().int().positive().optional(),
	maxLinksPerIpPerHour: z.number().int().positive().optional(),
	/**
	 * A third, independent bucket alongside the 15-minute and hourly address
	 * limits: at most this many link requests per normalised address per
	 * minute. Omission keeps the default of 1. 0 turns this bucket off,
	 * leaving the other two in place.
	 */
	maxLinksPerEmailPerMinute: z.number().int().nonnegative().optional(),
}).strict();

export type ReaderSignInPolicy = z.output<typeof readerSignInOptions>;
export const DEFAULT_READER_SIGN_IN = Object.freeze(readerSignInOptions.parse({}));
