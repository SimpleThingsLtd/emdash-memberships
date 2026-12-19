/**
 * The site's own base URL, for links EmDash Memberships builds that leave the request:
 * Stripe return URLs, billing portal return URLs and emailed sign-in links.
 *
 * When PUBLIC_SITE_URL is configured it is used, and the request's Host
 * header is ignored, so a caller cannot point a link at another site. Only
 * without one does the request's own origin stand in, and then only for a
 * local request (localhost or 127.0.0.1) in development.
 *
 * Callers turn a refusal into their own wording: the reasons are codes, not
 * messages, so Stripe's language does not leak into sign-in and back.
 */

export type SiteUrlProblem =
	/** PUBLIC_SITE_URL is not a valid http(s) URL. */
	| "invalid"
	/** PUBLIC_SITE_URL has a username or password in it. */
	| "credentials"
	/** PUBLIC_SITE_URL has a query string or fragment. */
	| "query_or_hash"
	/** PUBLIC_SITE_URL uses http for a host that is not local. */
	| "insecure"
	/** PUBLIC_SITE_URL is local but the request came from elsewhere. */
	| "local_url_for_remote_request"
	/** No PUBLIC_SITE_URL and the request origin cannot be read. */
	| "no_request_origin"
	/** No PUBLIC_SITE_URL and the request is not local. */
	| "not_configured";

export type SiteBaseUrl =
	| { baseUrl: string; fromConfig: boolean; problem?: never }
	| { problem: SiteUrlProblem; baseUrl?: never; fromConfig?: never };

export function tryParseHttpUrl(value: string): URL | null {
	try {
		const parsed = new URL(value);
		return parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed : null;
	} catch {
		return null;
	}
}

export function isLocalHostname(hostname: string): boolean {
	return hostname === "localhost" || hostname === "127.0.0.1";
}

export function resolveSiteBaseUrl(input: {
	publicSiteUrl: string | null;
	request: Request;
}): SiteBaseUrl {
	const requestOrigin = (() => {
		try {
			return tryParseHttpUrl(new URL(input.request.url).origin);
		} catch {
			return null;
		}
	})();
	if (input.publicSiteUrl) {
		const parsed = tryParseHttpUrl(input.publicSiteUrl);
		if (!parsed) return { problem: "invalid" };
		if (parsed.username || parsed.password) return { problem: "credentials" };
		if (parsed.search || parsed.hash) return { problem: "query_or_hash" };
		if (parsed.protocol !== "https:" && !isLocalHostname(parsed.hostname)) {
			return { problem: "insecure" };
		}
		if (
			isLocalHostname(parsed.hostname) &&
			requestOrigin &&
			!isLocalHostname(requestOrigin.hostname)
		) {
			return { problem: "local_url_for_remote_request" };
		}
		return { baseUrl: parsed.toString(), fromConfig: true };
	}
	if (!requestOrigin) return { problem: "no_request_origin" };
	if (!isLocalHostname(requestOrigin.hostname)) return { problem: "not_configured" };
	return { baseUrl: requestOrigin.toString(), fromConfig: false };
}
