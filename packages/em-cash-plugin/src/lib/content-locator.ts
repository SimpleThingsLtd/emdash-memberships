/**
 * Shapes a browser-supplied content locator must have before the server
 * looks anything up. They only bound the input: whether the entry exists,
 * is published and is protected is always decided from server-side state.
 */

/** An EmDash collection slug, for example `posts` or `videos`. */
export const COLLECTION_SLUG_PATTERN = /^[a-z][a-z0-9_-]{0,62}$/;

/** An EmDash database ID (a ULID). */
export const ENTRY_ID_PATTERN = /^[0-9A-HJKMNP-TV-Z]{26}$/i;

/** A public entry slug. */
export const ENTRY_SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;

/** A rule ID: a ULID for rules made in the admin, or a short token for seeded ones. */
export const RULE_ID_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;

/**
 * A Stripe Checkout Session ID as it arrives in a return URL. Anything else
 * is refused before Stripe is called, so a visitor cannot make the site send
 * arbitrary strings to Stripe.
 */
export const CHECKOUT_SESSION_ID_PATTERN = /^cs_(?:test|live)_[A-Za-z0-9_]{1,240}$/;

export function isCheckoutSessionId(value: unknown): value is string {
	return typeof value === "string" && CHECKOUT_SESSION_ID_PATTERN.test(value);
}

export function isValidCollectionSlug(value: unknown): value is string {
	return typeof value === "string" && COLLECTION_SLUG_PATTERN.test(value);
}

/** Content IDs are `<collection>/<slug>` throughout EmDash Memberships. */
export function contentIdFor(collection: string, slug: string): string {
	return `${collection}/${slug}`;
}
