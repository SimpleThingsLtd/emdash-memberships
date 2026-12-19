import { getEmCashConfig } from "./config.js";
import { resolveSiteBaseUrl } from "./site-url.js";

function forwardedHeaderUsesHttps(value: string | null): boolean {
	if (!value) return false;

	return value
		.split(",")
		.some((entry) => entry.toLowerCase().includes("proto=https"));
}

function forwardedProtoHeaderUsesHttps(value: string | null): boolean {
	if (!value) return false;

	return value
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.some((entry) => entry === "https");
}

function cfVisitorHeaderUsesHttps(value: string | null): boolean {
	if (!value) return false;

	try {
		const parsed = JSON.parse(value) as { scheme?: unknown };
		return typeof parsed.scheme === "string" && parsed.scheme.toLowerCase() === "https";
	} catch {
		return false;
	}
}

export function requestUsesSecureTransport(request: Request): boolean {
	try {
		if (new URL(request.url).protocol === "https:") {
			return true;
		}
	} catch {
		// Fall through to proxy headers.
	}

	return (
		forwardedProtoHeaderUsesHttps(request.headers.get("x-forwarded-proto")) ||
		forwardedHeaderUsesHttps(request.headers.get("forwarded")) ||
		cfVisitorHeaderUsesHttps(request.headers.get("cf-visitor"))
	);
}

/**
 * Whether a form post came from this site. Use it at the top of any theme
 * page that acts on a POST, before reading the body or setting a cookie,
 * and answer 403 when it is false.
 *
 * Astro has its own check for this, but EmDash's integration turns it off
 * for the whole site, so nothing else stands between another site's form
 * and a theme page. A browser sends `Origin` on every form post. The post
 * is accepted when that origin is the one the request arrived on, or the
 * origin of `PUBLIC_SITE_URL`: behind a proxy that does not pass on the
 * public host, the request's own address is an internal one and only the
 * configured origin matches what the browser sent. A missing or `null`
 * origin is refused.
 */
export function isSameSitePost(request: Request): boolean {
	const origin = request.headers.get("origin");
	if (!origin || origin === "null") return false;
	const accepted = new Set<string>();
	try {
		accepted.add(new URL(request.url).origin);
	} catch {
		// No usable request address. Only a configured origin can match.
	}
	const site = resolveSiteBaseUrl({
		publicSiteUrl: getEmCashConfig().publicSiteUrl,
		request,
	});
	if (site.baseUrl && site.fromConfig) accepted.add(new URL(site.baseUrl).origin);
	return accepted.has(origin);
}
