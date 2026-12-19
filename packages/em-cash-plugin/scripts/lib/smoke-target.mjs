const DEFAULT_SMOKE_PATH = "/posts/building-for-the-long-term";

function isLocalHost(hostname) {
	return hostname === "127.0.0.1" || hostname === "localhost";
}

function normalizePublicSiteSmokeUrl(publicSiteUrl, pathname = DEFAULT_SMOKE_PATH) {
	if (!publicSiteUrl) return null;

	let parsed;
	try {
		parsed = new URL(publicSiteUrl);
	} catch {
		return null;
	}

	if (isLocalHost(parsed.hostname)) {
		return null;
	}

	parsed.pathname = pathname;
	parsed.search = "";
	parsed.hash = "";
	return parsed.toString();
}

export function resolveSmokeTargetUrl(input = {}) {
	const {
		explicitTargetUrl,
		publicSiteUrl,
		pathname = DEFAULT_SMOKE_PATH,
		localFallbackOrigin = "http://127.0.0.1:4321",
	} = input;

	if (explicitTargetUrl) {
		return explicitTargetUrl;
	}

	const publicSiteTarget = normalizePublicSiteSmokeUrl(publicSiteUrl, pathname);
	if (publicSiteTarget) {
		return publicSiteTarget;
	}

	return new URL(pathname, localFallbackOrigin).toString();
}
