import type { KVAccess } from "emdash";
import { normalizeEmail } from "../email.js";
import { sha256Hex } from "../rate-limit.js";

/**
 * Revokes every session holding any of `subjects`, and marks a sign-in link
 * issued for `email` before `through` unusable. Kept dependency-light (just
 * `KVAccess`, `sha256Hex` and `normalizeEmail`) so it can be called from
 * code that must not pull in the rest of member-tools, such as the
 * subscription sync's own sign-out decision.
 *
 * `email` is only ever used as an opaque KV key here: callers that have no
 * real mailbox for the subjects being revoked may pass another stable
 * string instead (for example a Stripe customer ID), and the sign-in token
 * sweep below simply never matches it.
 */
export async function revokeMemberSessions(kv: KVAccess, email: string, subjects: string[], through?: string) {
	const key = "member-tools:invalid-before:" + await sha256Hex(email), at = through ?? new Date().toISOString();
	if ((await kv.get<string>(key) ?? "") < at) await kv.set(key, at);
	const ids = new Set(subjects);
	let count = 0;
	for (const { key, value } of await kv.list("session:")) {
		const session = value as { subjects?: { subjectId: string }[]; subjectId?: string; createdAt?: string } | null;
		if (through && session?.createdAt && session.createdAt > through) continue;
		if (session && (session.subjects ?? [session]).some((s) => s.subjectId && ids.has(s.subjectId))) {
			if (await kv.delete(key)) count++;
		}
	}
	for (const { key, value } of await kv.list("signin:token:")) {
		const token = value as { emailKey?: string; createdAt?: string } | null;
		if (through && token?.createdAt && token.createdAt > through) continue;
		if (normalizeEmail(token?.emailKey) === email) await kv.delete(key);
	}
	return count;
}

/**
 * Every subject actually held by a session that also holds any of
 * `subjectIds`, excluding `subjectIds` themselves. Read-only.
 *
 * A session can hold several independent payment identities at once
 * (decision 14): each card checkout creates its own Stripe customer, so a
 * browser can hold, say, a one-off purchase's customer under one typed
 * email and a membership's customer under a different one. A caller
 * deciding whether it is safe to revoke every session holding one of
 * `subjectIds` by following that subject's own linked email
 * (`expandVerifiedSessionSubjects`) never sees such a sibling subject: it
 * was never linked by email to begin with. This looks at what the matching
 * sessions themselves actually hold, so the caller can also check *those*
 * subjects for live access before deciding anything is safe to sweep away.
 */
export async function sessionSubjectsCoResidentWith(
	kv: KVAccess,
	subjectIds: readonly string[],
): Promise<{ subjectType: string; subjectId: string }[]> {
	const ids = new Set(subjectIds);
	const found = new Map<string, { subjectType: string; subjectId: string }>();
	for (const { value } of await kv.list("session:")) {
		const session = value as
			| { subjects?: { subjectType?: string; subjectId: string }[]; subjectType?: string; subjectId?: string }
			| null;
		const sessionSubjects = session?.subjects ?? (session?.subjectId ? [session as { subjectType?: string; subjectId: string }] : []);
		if (!sessionSubjects.some((s) => s.subjectId && ids.has(s.subjectId))) continue;
		for (const subject of sessionSubjects) {
			if (!subject.subjectId || ids.has(subject.subjectId) || found.has(subject.subjectId)) continue;
			found.set(subject.subjectId, { subjectType: subject.subjectType ?? "user", subjectId: subject.subjectId });
		}
	}
	return [...found.values()];
}
