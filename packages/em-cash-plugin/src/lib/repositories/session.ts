import type { KVAccess } from "emdash";
import { randomUUID } from "node:crypto";

import { isMemberSubjectId } from "../email.js";
import type { SessionRecord, SessionSubject } from "../types.js";

const SESSION_PREFIX = "session:";

/**
 * A session never holds more than this many subjects. The newest are kept.
 * Each card checkout creates its own Stripe customer, and signing in by
 * email adds every customer recorded under that address, so a reader with
 * many one-off purchases holds many subjects.
 */
export const MAX_SESSION_SUBJECTS = 25;

export interface SessionRepository {
	/**
	 * The stored session, or null when there is none or it holds no subject
	 * that can grant access. Expiry is left to the caller.
	 */
	get(token: string): Promise<SessionRecord | null>;
	create(input: {
		subjects: SessionSubject[];
		expiresAt: string | null;
		/**
		 * The instant to stamp as `createdAt`, in place of a fresh `new Date()`
		 * read. A caller that revokes sessions up to a cutoff and then
		 * immediately reissues one of its own (`signOutOtherSessions`) must
		 * guarantee the reissued session's `createdAt` is later than that
		 * cutoff; an independent clock read taken a moment later is usually
		 * later, but not guaranteed to be under a near-simultaneous second
		 * call. Passing the same `now` the cutoff was built from removes the
		 * gap instead of relying on it being small.
		 */
		now?: Date;
	}): Promise<{ token: string; session: SessionRecord }>;
	/** Removes the session a token points at. Signing out uses this. */
	delete(token: string): Promise<void>;
}

function toSubject(value: unknown): SessionSubject | null {
	if (!value || typeof value !== "object") return null;
	const { subjectType, subjectId } = value as Record<string, unknown>;
	if (subjectType !== "wallet" && subjectType !== "user" && subjectType !== "member") {
		return null;
	}
	if (typeof subjectId !== "string" || !subjectId) return null;
	// A member subject is always `member:` and a normalised address, so a
	// malformed one can never match an entitlement by accident.
	if (subjectType === "member" && !isMemberSubjectId(subjectId)) return null;
	return { subjectType, subjectId };
}

/**
 * Keeps the subjects in order, drops duplicates and anything that is not a
 * payment identity or a proved address, and caps the list. A typed email is
 * never a session subject: Stripe does not verify the email typed at
 * checkout, so it proves nothing. A `member` subject is different: only a
 * completed emailed link adds one.
 */
export function normalizeSessionSubjects(values: readonly unknown[]): SessionSubject[] {
	const subjects: SessionSubject[] = [];
	const seen = new Set<string>();
	for (const value of values) {
		const subject = toSubject(value);
		if (!subject) continue;
		const key = `${subject.subjectType}\u0000${subject.subjectId}`;
		if (seen.has(key)) continue;
		seen.add(key);
		subjects.push(subject);
		if (subjects.length === MAX_SESSION_SUBJECTS) break;
	}
	return subjects;
}

/**
 * Reads a stored session. A record written before sessions held a list has
 * one `subjectType`/`subjectId` pair and is read as a one-item list.
 */
function toSessionRecord(raw: unknown): SessionRecord | null {
	if (!raw || typeof raw !== "object") return null;
	const record = raw as Record<string, unknown>;
	const subjects = normalizeSessionSubjects(
		Array.isArray(record.subjects) ? record.subjects : [record],
	);
	if (subjects.length === 0) return null;
	return {
		subjects,
		createdAt: typeof record.createdAt === "string" ? record.createdAt : "",
		expiresAt: typeof record.expiresAt === "string" ? record.expiresAt : null,
	};
}

export function createSessionRepository(kv: KVAccess): SessionRepository {
	return {
		async get(token) {
			if (!token) return null;
			return toSessionRecord(await kv.get<unknown>(SESSION_PREFIX + token));
		},

		async create({ subjects, expiresAt, now }) {
			const token = randomUUID();
			const session: SessionRecord = {
				subjects: normalizeSessionSubjects(subjects),
				createdAt: (now ?? new Date()).toISOString(),
				expiresAt,
			};
			await kv.set(SESSION_PREFIX + token, session);
			return { token, session };
		},

		async delete(token) {
			if (!token) return;
			await kv.delete(SESSION_PREFIX + token);
		},
	};
}
