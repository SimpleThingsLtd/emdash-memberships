import { parse as parseCookie } from "cookie";

import { getEmCashConfig } from "../config.js";
import { emailKeyFromMemberSubjectId, normalizeEmail } from "../email.js";
import { DEFAULT_READER_SIGN_IN } from "../reader-signin-policy.js";
import type { EmCashRepositories } from "../repositories/index.js";
import {
	EM_CASH_READER_COOKIE,
	type CookieInstruction,
	type SessionRecord,
	type SessionSubject,
} from "../types.js";

const DAY_IN_MS = 24 * 60 * 60 * 1000;

/**
 * Default length of a new browser session after its latest grant. Each
 * entitlement keeps its own expiry, which is what decides access, so a long
 * session on a 24-hour pass grants nothing once the pass ends.
 */
export const SUBSCRIBER_SESSION_DAYS = DEFAULT_READER_SIGN_IN.sessionTtlDays;

/** How long the anonymous reader cookie lives. */
const READER_COOKIE_DAYS = 30;

/**
 * A Stripe return link signs a browser in only within this time of the
 * Checkout Session being created. Recording the purchase is not limited.
 */
export const CHECKOUT_RETURN_WINDOW_MS = 2 * 60 * 60 * 1000;

export const RETURN_IN_OTHER_BROWSER =
	"Your payment was received. Open this link in the browser you paid in to get access.";
export const RETURN_LINK_EXPIRED =
	"Your payment was received. This checkout link has expired, so it cannot sign this browser in.";
export const RETURN_LINK_INVALID = "This checkout link is not valid.";
/** The payment may be fine; Stripe has not confirmed it to this site yet. */
export const RETURN_NOT_CONFIRMED =
	"Your payment is still being confirmed. Reload this page in a moment.";
export const RETURN_NOT_GRANTED =
	"This purchase could not be confirmed. If you were charged, contact the site owner.";
/** The purchase was refunded, so the return grants nothing. */
export const RETURN_REFUNDED = "This payment was refunded.";
export const RETURN_UNAVAILABLE =
	"This checkout could not be confirmed just now. Reload this page to try again.";

/*
 * What a reader sees from the `signin` route. None of these says whether an
 * address is known, and none distinguishes a used, expired or unknown link.
 */
/** The answer to every well-formed request for a link, known address or not. */
export const SIGNIN_LINK_REQUESTED =
	"If that address has a membership or a purchase, a sign-in link is on its way.";
/** The site has no email provider, so no link can be sent to anyone. */
export const SIGNIN_UNAVAILABLE = "Email sign-in is not set up on this site.";
/** The address typed is not shaped like one. Says nothing about any account. */
export const SIGNIN_EMAIL_INVALID = "Enter a valid email address.";
/** Used, expired, unknown or malformed: all the same to the reader. */
export const SIGNIN_LINK_INVALID =
	"This sign-in link is not valid or has expired. Ask for a new one.";
export const SIGNIN_COMPLETED = "You are signed in.";
/** The route could not answer (for example it was down). Says nothing about any address. */
export const SIGNIN_FAILED = "Sign-in is not available just now. Try again in a moment.";
export const SIGNED_OUT = "You are signed out.";
/** Answered by "sign out of other devices" to a browser with no session. */
export const NOT_SIGNED_IN = "You are not signed in.";
/** Answered by "sign out of other devices" on success. Says nothing about how many, so it never reveals device count. */
export const SIGNED_OUT_OTHERS = "Every other device signed in as you has been signed out. This device stays signed in.";

export function sessionCookie(token: string, secure: boolean, policy = getEmCashConfig().readerSignIn): CookieInstruction {
	return {
		name: policy.cookieName,
		value: token,
		httpOnly: true,
		path: "/",
		sameSite: "lax",
		secure: secure || /^__(Host|Secure|Http)-/i.test(policy.cookieName),
		maxAge: policy.sessionTtlDays * 24 * 60 * 60,
	};
}

/** Tells the browser to drop its session cookie. */
export function clearedSessionCookie(secure: boolean): CookieInstruction {
	return {
		...sessionCookie("", secure),
		maxAge: 0,
		expires: new Date(0),
	};
}

export function readerCookie(readerId: string, secure: boolean): CookieInstruction {
	return {
		name: EM_CASH_READER_COOKIE,
		value: readerId,
		httpOnly: true,
		path: "/",
		sameSite: "lax",
		secure,
		maxAge: READER_COOKIE_DAYS * 24 * 60 * 60,
	};
}

function cookiesOf(request: Request): Record<string, string | undefined> {
	return parseCookie(request.headers.get("cookie") ?? "");
}

/** Read only the site's configured membership session cookie. */
export function readerSessionToken(request: Request): string | undefined {
	return cookiesOf(request)[getEmCashConfig().readerSignIn.cookieName];
}

/** The browser's anonymous reader ID, if it has one. */
export function readerIdFrom(request: Request): string | null {
	return cookiesOf(request)[EM_CASH_READER_COOKIE] || null;
}

/**
 * The unexpired session this request's cookie points at. A session that
 * holds no payment identity (for example one keyed by an email) counts as
 * no session.
 */
export async function currentSession(
	repositories: EmCashRepositories,
	request: Request,
	now: Date = new Date(),
): Promise<{ token: string; session: SessionRecord } | null> {
	const token = readerSessionToken(request);
	if (!token) return null;
	const session = await repositories.sessions.get(token);
	if (!session) return null;
	if (session.expiresAt && session.expiresAt <= now.toISOString()) return null;
	return { token, session };
}

/**
 * A proved mailbox owns every customer already recorded for that address.
 * Expand those subjects for this request, without enlarging the stored session.
 * A customer subject or an unverified email never proves another identity.
 */
export async function expandVerifiedSessionSubjects(
	repositories: EmCashRepositories,
	subjects: readonly SessionSubject[],
): Promise<SessionSubject[]> {
	const emails = new Set(subjects.flatMap((subject) => {
		const email = subject.subjectType === "member"
			? emailKeyFromMemberSubjectId(subject.subjectId)
			: null;
		return email ? [email] : [];
	}));
	const expanded = [...subjects];
	const seen = new Set(subjects.map((subject) => `${subject.subjectType}\u0000${subject.subjectId}`));
	for (const email of emails) {
		for (const reader of await repositories.readers.listByEmailKey(email)) {
			if (!reader.stripeCustomerId || normalizeEmail(reader.email) !== email) continue;
			const subjectId = `stripe:${reader.stripeCustomerId}`;
			const key = `user\u0000${subjectId}`;
			if (seen.has(key)) continue;
			seen.add(key);
			expanded.push({ subjectType: "user", subjectId });
		}
	}
	return expanded;
}

/** The session's subjects and all customers of its proved mailboxes. Empty without a session. */
export async function sessionSubjects(
	repositories: EmCashRepositories,
	request: Request,
	now: Date = new Date(),
): Promise<SessionSubject[]> {
	const subjects = (await currentSession(repositories, request, now))?.session.subjects ?? [];
	return expandVerifiedSessionSubjects(repositories, subjects);
}

/**
 * Signs the browser in as `subject` (or every one of `subjects`, in order),
 * keeping every subject its current session already holds. Each card
 * checkout creates its own Stripe customer, so without this a second
 * purchase would lock the reader out of the first. The new subjects come
 * first, so when the session is full the oldest are the ones dropped.
 *
 * A new token is issued every time, and only the new token holds the new
 * subjects. The old token stays valid for what it already held: a return
 * page loaded twice, or a response the browser never received, must not
 * sign the reader out of purchases they have no other way back into.
 */
export async function grantSessionSubject(
	input: {
		repositories: EmCashRepositories;
		request: Request | null;
		secureCookies: boolean;
		now?: Date;
	} & (
		| { subject: SessionSubject; subjects?: never }
		| { subjects: readonly SessionSubject[]; subject?: never }
	),
): Promise<CookieInstruction> {
	const now = input.now ?? new Date();
	const current = input.request
		? await currentSession(input.repositories, input.request, now)
		: null;
	const granted = input.subject ? [input.subject] : [...(input.subjects ?? [])];
	const policy = getEmCashConfig().readerSignIn;
	const { token } = await input.repositories.sessions.create({
		subjects: [...granted, ...(current?.session.subjects ?? [])],
		expiresAt: new Date(now.getTime() + policy.sessionTtlDays * DAY_IN_MS).toISOString(),
	});
	return sessionCookie(token, input.secureCookies, policy);
}

/** Compares two strings without returning early on the first difference. */
export function sameValue(left: string, right: string): boolean {
	const length = Math.max(left.length, right.length);
	let difference = left.length ^ right.length;
	for (let index = 0; index < length; index += 1) {
		difference |= (left.charCodeAt(index) || 0) ^ (right.charCodeAt(index) || 0);
	}
	return difference === 0;
}

/**
 * Whether a Stripe return may sign this browser in. Anyone holding the
 * return link can open it, so it signs in only the browser that started the
 * checkout (its reader cookie is stored on the Checkout Session as
 * `client_reference_id`), and only for a short time. A session created
 * without a reader cookie is held to the time window alone.
 */
export function returnSignInRefusal(input: {
	createdAt: string | null;
	clientReferenceId: string | null;
	request: Request | null;
	now: Date;
}): string | null {
	const createdMs = input.createdAt ? new Date(input.createdAt).getTime() : Number.NaN;
	if (!Number.isFinite(createdMs) || input.now.getTime() - createdMs > CHECKOUT_RETURN_WINDOW_MS) {
		return RETURN_LINK_EXPIRED;
	}
	if (input.clientReferenceId) {
		const readerId = input.request ? readerIdFrom(input.request) : null;
		if (!readerId || !sameValue(readerId, input.clientReferenceId)) {
			return RETURN_IN_OTHER_BROWSER;
		}
	}
	return null;
}
