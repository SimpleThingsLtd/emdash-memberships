import type { PluginContext } from "emdash";
import type { EmCashConfig } from "./types.js";

export const turnstileSettings = {
	turnstileSiteKey: { type: "string", label: "Turnstile site key", description: "Public widget key for the reader sign-in form." },
	turnstileSecretKey: { type: "secret", label: "Turnstile secret key", description: "Private key used to verify a sign-in challenge." },
} as const;

export async function withTurnstileSettings(config: EmCashConfig, settings?: PluginContext["settings"]): Promise<EmCashConfig> {
	if (!settings) return config;
	const [site, secret] = await Promise.all([settings.get<string>("turnstileSiteKey"), settings.get<string>("turnstileSecretKey")]);
	if (!site && !secret) return config;
	return { ...config, turnstileSiteKey: site || undefined, turnstileSecretKey: secret || undefined };
}

/** Cloudflare rejects spent tokens. Require the site and action for this sign-in form as well. */
export async function verifyHumanChallenge(secret: string, token: string | undefined, hostname: string): Promise<boolean> {
	if (!token || token.length > 2048) return false;
	try {
		const response = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
			method: "POST",
			body: new URLSearchParams({ secret, response: token }),
			signal: AbortSignal.timeout(6000),
			// Workerd supports manual redirects. Reject all redirects below so the verifier secret never leaves Siteverify.
			redirect: "manual",
		});
		if (!response.ok) return false;
		const result = await response.json() as { success?: boolean; hostname?: string; action?: string };
		return result.success === true && result.hostname === hostname && result.action === "membership-signin";
	} catch {
		return false;
	}
}
