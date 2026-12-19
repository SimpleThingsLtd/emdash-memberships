/**
 * Return paths come from the browser, so they are reduced to a path on this
 * site before they are joined to the configured site URL.
 */

// URL parsers silently drop tabs and newlines, so "/\t/evil.example" would
// turn into the protocol-relative "//evil.example". Any control character or
// whitespace is therefore refused outright.
const UNSAFE_CHARACTERS = /[\u0000- \u007f-\u009f]/;

const PLACEHOLDER_ORIGIN = "https://return-path.invalid";

/** Keeps a return path on this site: one leading slash and nothing that can change the host. */
export function sanitizeReturnPath(value: unknown): string {
	if (typeof value !== "string") return "/";
	if (!value.startsWith("/") || value.startsWith("//") || value.includes("\\")) return "/";
	if (UNSAFE_CHARACTERS.test(value)) return "/";
	return value;
}

/**
 * Collapses leading slashes so a path can never be read as protocol-relative
 * ("//evil.example") when it is later used as a redirect target.
 */
export function collapseLeadingSlashes(pathname: string): string {
	return pathname.replace(/^\/+/, "/");
}

/**
 * The pathname of a sanitised return path, with any query string and
 * fragment dropped. Checkout uses this so a caller cannot add parameters
 * such as `session_id` to the URL Stripe sends the reader back to.
 */
export function returnPathname(value: unknown): string {
	const parsed = new URL(sanitizeReturnPath(value), PLACEHOLDER_ORIGIN);
	if (parsed.origin !== PLACEHOLDER_ORIGIN) return "/";
	return collapseLeadingSlashes(parsed.pathname) || "/";
}
