import { PluginRouteError, type KVAccess } from "emdash";
import { emailKeyFromMemberSubjectId } from "../email.js";
import { getEmCashConfig } from "../config.js";
import { revokeMemberSessions } from "../member-tools/session-revocation.js";
import { consumeRateLimit } from "../rate-limit.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { CookieInstruction, SignInRouteOutput } from "../types.js";
import { currentSession, NOT_SIGNED_IN, sessionCookie, SIGNED_OUT_OTHERS } from "./reader-session.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * A full scan of the site's `session:` and `signin:token:` KV namespace
 * costs the same whichever account asks for it, scaling with the site's
 * total session and sign-in-token count rather than the caller's own data
 * (see docs/MEMBERSHIPS_0_7_SESSIONS.md, "Running cost"). The route's
 * generic 10-per-minute-per-IP bucket bounds how *fast* one client can
 * call this, but not how much it costs over a day, and a reader controls
 * both the IP and the session it is calling from. This bucket is keyed to
 * the account's own identity instead (the same `identityKey` the revoke
 * below uses), so the cost is bounded per account regardless of how many
 * IPs or devices it is driven from.
 */
const ACCOUNT_DAILY_MAX = 5;

/*
 * "Sign out of my other devices", on the account page.
 *
 * `revokeMemberSessions` (member-tools/session-revocation.js) deletes every
 * session holding any of the given subjects, including the caller's own,
 * and marks a sign-in link issued for the mailbox before now unusable. Both
 * are wanted here: an old or stolen cookie for this reader, anywhere, stops
 * working, and so does a sign-in link mailed before the reader asked for
 * this. What must *not* happen is the caller's own browser being signed out
 * too, so immediately after revoking, this reissues a brand new session for
 * the same subjects and returns its cookie. The new session's `createdAt`
 * is built to be later than the cutoff just used (see below), so it is
 * never itself touched by the revoke that just ran, or by a near-
 * simultaneous second one using the same cutoff.
 *
 * Bounded twice over: the route's existing per-client bucket, shared with
 * its neighbours, and (below) a stricter one keyed to the account itself,
 * because this is the one action on that route whose cost is a full KV
 * namespace scan rather than a handful of point reads.
 */
export async function signOutOtherSessions(input: {
	repositories: EmCashRepositories;
	kv: KVAccess;
	request: Request;
	secureCookies: boolean;
	now?: Date;
}): Promise<SignInRouteOutput> {
	const now = input.now ?? new Date();
	const current = await currentSession(input.repositories, input.request, now);
	if (!current) return { ok: false, message: NOT_SIGNED_IN };

	const subjects = current.session.subjects;
	const memberSubject = subjects.find((subject) => subject.subjectType === "member");
	// Only used as an opaque key for the invalid-before marker and to match
	// outstanding sign-in tokens for this mailbox; a session with no `member`
	// subject (bought anonymously, never signed in by link) has no mailbox to
	// match, so nothing there is touched.
	const identityKey = memberSubject
		? (emailKeyFromMemberSubjectId(memberSubject.subjectId) ?? memberSubject.subjectId)
		: subjects[0]!.subjectId;

	const accountLimit = await consumeRateLimit({
		kv: input.kv,
		namespace: "signout-others-account",
		identity: identityKey,
		max: ACCOUNT_DAILY_MAX,
		windowMs: DAY_MS,
		now: now.getTime(),
	});
	if (!accountLimit.allowed) {
		throw new PluginRouteError(
			"RATE_LIMITED",
			`This account has used "sign out of my other devices" too often today. Try again in ${accountLimit.retryAfterSeconds} seconds.`,
			429,
			{ retryAfterSeconds: accountLimit.retryAfterSeconds },
		);
	}

	await revokeMemberSessions(
		input.kv,
		identityKey,
		subjects.map((subject) => subject.subjectId),
		now.toISOString(),
	);

	const policy = getEmCashConfig().readerSignIn;
	// A reissued `createdAt` strictly later than the revoke's own cutoff,
	// not a fresh, independent clock read: `sessions.create`'s internal
	// `new Date()` is not guaranteed to land after `now` (the same instant,
	// under a coarsened or frozen clock, compares equal rather than later),
	// and a near-simultaneous second submission against the same original
	// cookie -- a double-click, or a client retry on a dropped response --
	// revokes with its own cutoff a moment later. Without a guaranteed gap,
	// that second sweep could delete the session just reissued here.
	const reissuedAt = new Date(now.getTime() + 1);
	const { token } = await input.repositories.sessions.create({
		subjects,
		expiresAt: new Date(reissuedAt.getTime() + policy.sessionTtlDays * DAY_MS).toISOString(),
		now: reissuedAt,
	});
	const cookie: CookieInstruction = sessionCookie(token, input.secureCookies, policy);
	return { ok: true, message: SIGNED_OUT_OTHERS, cookies: [cookie] };
}
