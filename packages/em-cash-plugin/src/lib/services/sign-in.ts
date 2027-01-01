import { verifyHumanChallenge } from "../turnstile.js";
import { parseReaderLocale } from "../config.js";
import { DEFAULT_READER_SIGN_IN } from "../reader-signin-policy.js";

import type { Answers } from "../member-tools/profile.js";
import { memberSubjectId, normalizeEmail } from "../email.js";
import { withEmailSupport } from "../membership-email-templates.js";
import { requestUsesSecureTransport } from "../http-origin.js";
import { sha256Hex } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import { emailErrorName } from "../repositories/membership-emails.js";
import { autoJoinTeams, hasTeamSignInAddress, type TeamNotice } from "./teams.js";
import { isActiveEntitlement } from "../repositories/entitlements.js";
import { returnPathname } from "../return-path.js";
import { resolveSiteBaseUrl, type SiteUrlProblem } from "../site-url.js";
import {
	EM_CASH_SIGNIN_TOKEN_PARAM,
	type EmCashConfig,
	type SessionSubject,
	type SignInRouteOutput,
} from "../types.js";
import {
	clearedSessionCookie,
	readerSessionToken,
	grantSessionSubject,
	SIGNED_OUT,
	SIGNIN_COMPLETED,
	SIGNIN_EMAIL_INVALID,
	SIGNIN_LINK_INVALID,
	SIGNIN_LINK_REQUESTED,
	SIGNIN_UNAVAILABLE,
} from "./reader-session.js";

/*
 * Sign-in by emailed link.
 *
 * Typing an email grants nothing; proving one does. A reader asks for a link,
 * the link goes only to that mailbox, and only completing it adds
 * `member:<emailKey>` to the browser's session, together with every Stripe
 * customer recorded under that address. Those customers are for reading
 * what they already bought. Nothing here ever starts a checkout with them.
 */

/** A link works for this long after it is sent. */
export const SIGNIN_LINK_TTL_MS = DEFAULT_READER_SIGN_IN.linkTtlMinutes * 60_000;
export {
	SIGNIN_ADDRESS_WINDOW_MS,
	SIGNIN_LINKS_PER_ADDRESS,
} from "../repositories/sign-in-tokens.js";

/** 32 random bytes in base64url, without padding. */
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

/** What sends the email. EmDash's `ctx.email` has this shape when a provider is set up. */
export interface SignInEmailSender {
	send(message: { to: string; subject: string; text: string; html?: string }): Promise<void>;
}

/** Where the owner's log lines go. Never given an address or a token. */
interface SignInLog {
	warn(message: string): void;
}

/** Runs work after the response is sent. Without one, it runs before. */
export type DeferTask = (task: () => Promise<void>) => void;

function base64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** A new sign-in token and the hash it is stored under. */
export async function createSignInToken(): Promise<{ token: string; tokenHash: string }> {
	const bytes = new Uint8Array(32);
	crypto.getRandomValues(bytes);
	const token = base64Url(bytes);
	return { token, tokenHash: await sha256Hex(token) };
}

/** Escapes text for HTML element content and double-quoted attributes. */
export function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * The site's name for the email: EmDash's site name when it has one,
 * otherwise the host of the configured site URL. Control characters are
 * removed so a name can never break the subject line.
 */
export function signInSiteName(siteName: string | null | undefined, baseUrl: string): string {
	const cleaned = (siteName ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim();
	if (cleaned) return cleaned.slice(0, 100);
	return new URL(baseUrl).host;
}

/** The link in the email: the configured sign-in page with the token as its only addition. */
export function buildSignInLink(input: {
	baseUrl: string;
	signInPath: string;
	token: string;
}): string {
	const base = new URL(input.baseUrl);
	const link = new URL(input.signInPath, base.origin);
	link.searchParams.set(EM_CASH_SIGNIN_TOKEN_PARAM, input.token);
	return link.toString();
}

/** The message itself: what it is, the link, how long it lasts, and that it can be ignored. */
export function buildSignInEmail(input: { to: string; siteName: string; link: string; purpose?: "signin" | "purchase" | "signup"; linkTtlMinutes?: number; supportEmails?: readonly string[] }) {
	const purchase = input.purpose === "purchase";
	const minutes = input.linkTtlMinutes ?? DEFAULT_READER_SIGN_IN.linkTtlMinutes;
	const lifetime = `It works once and expires in ${minutes} ${minutes === 1 ? "minute" : "minutes"}.`;
	const subject = input.purpose === "signup" ? `Confirm your free account at ${input.siteName}` : purchase ? `Verify your email for ${input.siteName}` : `Your sign-in link for ${input.siteName}`;
	const text = [
		purchase ? `Verify your email before buying a membership at ${input.siteName}:` : `Here is your sign-in link for ${input.siteName}:`,
		"",
		input.link,
		"",
		lifetime,
		...(purchase ? ["Verifying your email does not start a subscription or charge you. Return to the membership offer afterwards to continue."] : []),
		"",
		"If you did not ask to sign in, you can ignore this email. Nobody can sign in without the link.",
	].join("\n");
	const site = escapeHtml(input.siteName);
	const href = escapeHtml(input.link);
	const html = [
		purchase ? `<p>Verify your email before buying a membership at ${site}:</p>` : `<p>Here is your sign-in link for ${site}:</p>`,
		`<p><a href="${href}">Sign in to ${site}</a></p>`,
		`<p>${lifetime}</p>`,
		...(purchase ? ["<p>Verifying your email does not start a subscription or charge you. Return to the membership offer afterwards to continue.</p>"] : []),
		`<p>If you did not ask to sign in, you can ignore this email. Nobody can sign in without the link.</p>`,
	].join("\n");
	return withEmailSupport({ to: input.to, subject, text, html }, input.siteName, input.supportEmails);
}

/**
 * Whether an address belongs to anyone this site knows: a reader record
 * with that email, or a live entitlement held by `member:<emailKey>`. All
 * lookups always run, so the answer takes the same work either way.
 */
async function isKnownAddress(
	repositories: EmCashRepositories,
	emailKey: string,
	nowIso: string,
): Promise<boolean> {
	const subjectId = memberSubjectId(emailKey);
	const [readers, entitlements, teamAddress] = await Promise.all([
		repositories.readers.listByEmailKey(emailKey),
		repositories.entitlements.listForSubject(subjectId),
		hasTeamSignInAddress(repositories, emailKey, nowIso),
	]);
	const holdsAccess = entitlements.some(
		(entitlement) =>
			entitlement.subjectId === subjectId &&
			entitlement.subjectType === "member" &&
			isActiveEntitlement(entitlement, nowIso),
	);
	return readers.length > 0 || holdsAccess || teamAddress;
}

/**
 * Asks for a sign-in link.
 *
 * - No email provider: `ok: false` and a fixed message about the site.
 * - Not an address: `ok: false` and a fixed message, before any lookup.
 * - Anything else: `ok: true` and the same fixed message whether or not the
 *   address is known, whether or not its per-address limit is spent. A link
 *   is created and mailed only when the address is known and under its limit,
 *   after the response, so the response does not wait on the mail provider.
 */
export async function requestSignInLink(input: {
	repositories: EmCashRepositories;
	config: Pick<EmCashConfig, "publicSiteUrl" | "signInPath" | "supportEmails" | "turnstileSiteKey" | "turnstileSecretKey"> & Partial<Pick<EmCashConfig, "readerSignIn">>;
	website?: string;
	humanToken?: string;
	request: Request;
	email: unknown;
	signupAnswers?: Answers;
	/** Selected by the validated request-purchase action; ordinary sign-in stays known-address-only. */
	purpose?: "signin" | "purchase" | "signup";
	/** Derived from a published entry by the route before sending the signup link. */
	signupOrigin?: string;
	returnPath?: unknown;
	emailSender: SignInEmailSender | null | undefined;
	siteName?: string | null;
	defer?: DeferTask;
	log?: SignInLog;
	now?: Date;
}): Promise<SignInRouteOutput> {
	const requested = {
		ok: true,
		message: input.purpose === "purchase" || input.purpose === "signup"
			? "If we can send to that address, an email verification link is on its way. Check your inbox before continuing."
			: SIGNIN_LINK_REQUESTED,
	};
	if (input.website?.trim()) return requested;
	const sender = input.emailSender;
	if (!sender) return { ok: false, message: SIGNIN_UNAVAILABLE };
	const emailKey = normalizeEmail(input.email);
	if (!emailKey) return { ok: false, message: SIGNIN_EMAIL_INVALID };

	const site = resolveSiteBaseUrl({
		publicSiteUrl: input.config.publicSiteUrl,
		request: input.request,
	});
	if (site.problem) {
		input.log?.warn(`EmDash Memberships cannot build sign-in links: ${describeSiteUrlProblem(site.problem)}`);
		return { ok: false, message: SIGNIN_UNAVAILABLE };
	}
	const baseUrl = site.baseUrl;
	if (input.config.turnstileSiteKey || input.config.turnstileSecretKey) {
		if (!input.config.turnstileSiteKey || !input.config.turnstileSecretKey) return { ok: false, message: SIGNIN_UNAVAILABLE };
		if (!await verifyHumanChallenge(input.config.turnstileSecretKey, input.humanToken, new URL(baseUrl).hostname)) {
			return { ok: false, message: "Complete the verification check and try again." };
		}
	}

	const now = input.now ?? new Date();
	const nowIso = now.toISOString();
	// Counted for every address, known or not, so the limit says nothing.
	const policy = input.config.readerSignIn ?? DEFAULT_READER_SIGN_IN;
	const allowed = await input.repositories.signInTokens.consumeAddressAllowance(emailKey, now, policy.maxLinksPerEmailPerHour, policy.maxLinksPerEmailPerMinute);
	const known = await isKnownAddress(input.repositories, emailKey, nowIso);

	if ((known || input.purpose === "purchase" || input.purpose === "signup") && allowed) {
		const returnPath = returnPathname(input.returnPath);
		const signInPath = input.config.signInPath;
		const send = async () => {
			try {
				await input.repositories.signInTokens.deleteExpired(now);
			} catch {
				// Tidying only. A failure here must not stop the link.
			}
			const { token, tokenHash } = await createSignInToken();
			await input.repositories.signInTokens.create(tokenHash, {
				...(input.purpose && input.purpose !== "signin" ? { purpose: input.purpose } : {}),
				...(input.purpose === "signup" && input.signupOrigin ? { signupOrigin: input.signupOrigin } : {}),
				emailKey,
				...(input.purpose === "signup" && input.signupAnswers && Object.keys(input.signupAnswers).length ? { signupAnswers: input.signupAnswers } : {}),
				createdAt: nowIso,
				expiresAt: new Date(now.getTime() + policy.linkTtlMinutes * 60_000).toISOString(),
				returnPath,
				usedAt: null,
			});
			const link = buildSignInLink({ baseUrl, signInPath, token });
			let errorName: string | null = null;
			try {
				await sender.send(
					buildSignInEmail({
						to: emailKey,
						siteName: signInSiteName(input.siteName, baseUrl),
						link,
						purpose: input.purpose,
						linkTtlMinutes: policy.linkTtlMinutes,
						supportEmails: input.config.supportEmails,
					}),
				);
			} catch (error) {
				errorName = emailErrorName(error);
				input.log?.warn(`EmDash Memberships could not send a sign-in link: ${errorName}`);
			}
			try {
				await input.repositories.membershipEmails.recordSignInAttempt({
					at: (input.now ?? new Date()).toISOString(),
					errorName,
				}, await sha256Hex(emailKey));
			} catch {
				// The diagnostic is best effort. It cannot change the sign-in result or trigger another send.
			}
		};
		if (input.defer) input.defer(send);
		else await send();
	}

	return requested;
}

function describeSiteUrlProblem(problem: SiteUrlProblem): string {
	switch (problem) {
		case "invalid":
			return "PUBLIC_SITE_URL is not a valid http(s) URL.";
		case "credentials":
			return "PUBLIC_SITE_URL includes a username or password.";
		case "query_or_hash":
			return "PUBLIC_SITE_URL includes a query string or fragment.";
		case "insecure":
			return "PUBLIC_SITE_URL must use https.";
		case "local_url_for_remote_request":
			return "PUBLIC_SITE_URL points at localhost but the request is not local.";
		case "no_request_origin":
			return "the request origin cannot be read and PUBLIC_SITE_URL is not set.";
		case "not_configured":
			return "PUBLIC_SITE_URL must be set for a site that is not on localhost.";
	}
}

/**
 * Completes sign-in with the token from a link. A valid, unused, unexpired
 * token adds `member:<emailKey>` and `stripe:<customerId>` for every reader
 * record with that address (newest first) to the browser's session. Every
 * other token gets the same fixed message and no cookie.
 */
export async function completeSignIn(input: {
	repositories: EmCashRepositories;
	request: Request;
	token: unknown;
	onSignupConfirmed?: (email: string, answers: Answers) => Promise<void>;
	withVerifiedMailbox?: (email: string, issuedAt: string, finish: () => Promise<SignInRouteOutput>) => Promise<SignInRouteOutput>;
	teamNotice?: (notice: TeamNotice) => Promise<void>;
	teamLog?: { warn(message: string): void };
	accountPath?: string;
	/**
	 * The reader's locale, for membership emails: "the locale the reader
	 * used when they... last signed in". Not read from the browser's request
	 * body; the caller supplies it (the theme's own `Astro.currentLocale` or
	 * similar), so it can only ever be a display preference, never a new
	 * capability a reader's own request could grant itself.
	 */
	locale?: string;
	now?: Date;
}): Promise<SignInRouteOutput> {
	const invalid: SignInRouteOutput = { ok: false, message: SIGNIN_LINK_INVALID };
	if (typeof input.token !== "string" || !TOKEN_PATTERN.test(input.token)) return invalid;
	const now = input.now ?? new Date();
	const tokenHash = await sha256Hex(input.token);
	const binding = await input.repositories.signInTokens.pendingMailbox(tokenHash, now);
	if (!binding) return invalid;
	const emailKey = normalizeEmail(binding.emailKey);
	if (!emailKey) return invalid;

	const finish = async (): Promise<SignInRouteOutput> => {
		const record = await input.repositories.signInTokens.consume(tokenHash, input.now ?? new Date());
		if (!record || record.emailKey !== binding.emailKey || record.createdAt !== binding.createdAt) return invalid;
		if (record.purpose === "signup") {
			const reader = await input.repositories.readers.recordVerifiedFree(emailKey, now, record.signupOrigin);
			if (record.signupAnswers) await input.onSignupConfirmed?.(emailKey, record.signupAnswers);
			await input.repositories.memberEvent({ type: "member.created", email: emailKey, occurrence: emailKey + "/" + reader.createdAt, at: reader.createdAt });
		}

		try {
			await autoJoinTeams(input.repositories, emailKey, now, input.teamNotice, input.accountPath);
		} catch {
			input.teamLog?.warn("Automatic team joining could not complete. The verified reader can join from their account.");
		}

		const subjects: SessionSubject[] = [{ subjectType: "member", subjectId: memberSubjectId(emailKey) }];
		for (const reader of await input.repositories.readers.listByEmailKey(emailKey)) {
			if (reader.stripeCustomerId) {
				subjects.push({ subjectType: "user", subjectId: `stripe:${reader.stripeCustomerId}` });
			}
		}
		const cookie = await grantSessionSubject({
			repositories: input.repositories,
			request: input.request,
			subjects,
			secureCookies: requestUsesSecureTransport(input.request),
			now,
		});
		if (input.locale) {
			// A display preference, not an accounting figure: never retried, and
			// never lets a storage hiccup fail the sign-in that already succeeded.
			await input.repositories.readers.recordLocale(emailKey, parseReaderLocale(input.locale)).catch(() => {});
		}
		return {
			ok: true,
			message: SIGNIN_COMPLETED,
			cookies: [cookie],
			returnPath: returnPathname(record.returnPath),
		};
	};
	return input.withVerifiedMailbox ? input.withVerifiedMailbox(emailKey, binding.createdAt, finish) : finish();
}

/** Deletes the session this browser's cookie points at and clears the cookie. */
export async function signOut(input: {
	repositories: EmCashRepositories;
	request: Request;
}): Promise<SignInRouteOutput> {
	const token = readerSessionToken(input.request);
	if (token) await input.repositories.sessions.delete(token);
	return {
		ok: true,
		message: SIGNED_OUT,
		cookies: [clearedSessionCookie(requestUsesSecureTransport(input.request))],
	};
}
