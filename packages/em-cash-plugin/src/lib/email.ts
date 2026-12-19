/**
 * One place that decides what an email address is to EmDash Memberships.
 *
 * An address is only ever an attribute or a destination for a sign-in link.
 * Typing one grants nothing. The normalised form (`emailKey`) is what reader
 * records are found by and what a proved address becomes in a session:
 * `member:<emailKey>`.
 */

/** RFC 5321 caps a forward path at 254 characters. */
export const MAX_EMAIL_LENGTH = 254;

// Anything at or below a space, DEL, and the C1 controls. Whitespace inside
// an address is refused rather than trimmed away, so " a b@c.d" never
// becomes a different address than the one typed.
const UNSAFE_CHARACTERS = /[\u0000- \u007f-\u009f]/;

/**
 * `local@domain.tld`: one `@`, a non-empty local part, and a domain made of
 * dot-separated labels whose last label is at least two letters. This is a
 * shape check, not full RFC 5322: it refuses what is plainly not an address
 * and leaves the rest to the mailbox.
 */
const EMAIL_SHAPE =
	/^[^@\s]+@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;

/** The prefix of a session subject that holds a proved email address. */
export const MEMBER_SUBJECT_PREFIX = "member:";

/**
 * The address trimmed and lower-cased, or null when it is not an address.
 * Over 254 characters, any whitespace or control character inside it, or
 * not shaped like `local@domain.tld` is refused.
 */
export function normalizeEmail(value: unknown): string | null {
	if (typeof value !== "string") return null;
	const trimmed = value.trim();
	if (!trimmed || trimmed.length > MAX_EMAIL_LENGTH) return null;
	if (UNSAFE_CHARACTERS.test(trimmed)) return null;
	const key = trimmed.toLowerCase();
	if (!EMAIL_SHAPE.test(key)) return null;
	return key;
}

/** The session subject ID for a proved address. */
export function memberSubjectId(emailKey: string): string {
	return `${MEMBER_SUBJECT_PREFIX}${emailKey}`;
}

/** Whether a subject ID is `member:` followed by a normalised address. */
export function isMemberSubjectId(value: string): boolean {
	if (!value.startsWith(MEMBER_SUBJECT_PREFIX)) return false;
	const key = value.slice(MEMBER_SUBJECT_PREFIX.length);
	return normalizeEmail(key) === key;
}

/** The normalised address inside a `member:` subject ID, or null. */
export function emailKeyFromMemberSubjectId(value: string): string | null {
	return isMemberSubjectId(value) ? value.slice(MEMBER_SUBJECT_PREFIX.length) : null;
}
