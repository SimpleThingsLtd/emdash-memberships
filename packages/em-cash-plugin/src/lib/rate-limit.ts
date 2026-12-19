import type { KVAccess } from "emdash";

const CHECKOUT_RATE_LIMIT_MAX = 10;
const CHECKOUT_RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_RETRIES = 8;

interface RateLimitState {
	count: number;
	windowStartedAt: number;
}

export interface CheckoutRateLimitResult {
	allowed: boolean;
	retryAfterSeconds: number;
}

function isRateLimitState(value: unknown): value is RateLimitState {
	return Boolean(
		value &&
			typeof value === "object" &&
			typeof (value as RateLimitState).count === "number" &&
			Number.isInteger((value as RateLimitState).count) &&
			(value as RateLimitState).count >= 0 &&
			typeof (value as RateLimitState).windowStartedAt === "number" &&
			Number.isFinite((value as RateLimitState).windowStartedAt),
	);
}

/** SHA-256 of a string, as lowercase hex. Keys never hold the raw identity. */
export async function sha256Hex(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Counts one attempt against a fixed window and says whether it is allowed.
 * The counter is keyed by a hash of `identity` under `namespace`, so an IP
 * address or an email address is never stored in the key. Writes use
 * compare-and-set, and contention fails closed so a burst cannot slip past
 * the limit by exhausting retries.
 */
export async function consumeRateLimit(input: {
	kv: KVAccess;
	namespace: string;
	identity: string;
	max: number;
	windowMs: number;
	now?: number;
}): Promise<CheckoutRateLimitResult> {
	const now = input.now ?? Date.now();
	const identityHash = await sha256Hex(input.identity);
	const key = `state:${input.namespace}:${identityHash}`;

	for (let attempt = 0; attempt < RATE_LIMIT_RETRIES; attempt += 1) {
		const current = await input.kv.getVersioned<RateLimitState>(key);
		const state = isRateLimitState(current?.value) ? current.value : null;
		const elapsed = state ? now - state.windowStartedAt : input.windowMs;
		const windowExpired = !state || elapsed < 0 || elapsed >= input.windowMs;

		if (!windowExpired && state.count >= input.max) {
			return {
				allowed: false,
				retryAfterSeconds: Math.max(1, Math.ceil((input.windowMs - elapsed) / 1000)),
			};
		}

		const next: RateLimitState = windowExpired
			? { count: 1, windowStartedAt: now }
			: { count: state.count + 1, windowStartedAt: state.windowStartedAt };
		const write = await input.kv.compareAndSet(key, current?.revision ?? null, next);
		if (write.applied) {
			return {
				allowed: true,
				retryAfterSeconds: Math.ceil(input.windowMs / 1000),
			};
		}
	}

	return { allowed: false, retryAfterSeconds: 1 };
}

/** Ten attempts a minute per identity: the limit on every route that calls Stripe or sends mail. */
export async function consumeCheckoutRateLimit(input: {
	kv: KVAccess;
	identity: string;
	now?: number;
}): Promise<CheckoutRateLimitResult> {
	return consumeRateLimit({
		kv: input.kv,
		namespace: "checkout-rate-limit",
		identity: input.identity,
		max: CHECKOUT_RATE_LIMIT_MAX,
		windowMs: CHECKOUT_RATE_LIMIT_WINDOW_MS,
		now: input.now,
	});
}
