import type { KVAccess } from "emdash";
import { memberSubjectId, normalizeEmail } from "../email.js";
import { isActiveEntitlement } from "../entitlement-match.js";
import { revokeMemberSessions, sessionSubjectsCoResidentWith } from "../member-tools/session-revocation.js";
import type { EmCashRepositories } from "../repositories/index.js";
import type { SessionSubject, SubscriptionRecord } from "../types.js";
import { expandVerifiedSessionSubjects } from "./reader-session.js";
import { teamEntitlements } from "./teams.js";

/*
 * Signing a reader out when their membership truly ends.
 *
 * `record.endedOccurrence` (set in subscriptions.ts the moment a
 * subscription's status becomes terminal: `canceled` or
 * `incomplete_expired`, and was not already) is the same instant the
 * `subscription.ended` member event is recorded. It never fires for a
 * cancellation that is only scheduled (the subscription is still `active`
 * or `trialing` until Stripe actually ends it), for a pause (`paused` is
 * not terminal), or for `past_due` within its grace period (also not
 * terminal; see decision 14 and `entitlementStateFor`). So acting on it here
 * is acting on a true ending, not a scheduled one.
 *
 * Before revoking anything, this checks whether the same reader (by the
 * subscription's own Stripe customer, and every other Stripe customer and
 * entitlement recorded under the same email) still holds other live access:
 * another subscription, a grant, a gift, a team seat, or a one-time
 * purchase. That reuses the exact subject-expansion
 * (`expandVerifiedSessionSubjects`) and team lookup (`teamEntitlements`)
 * decision 14's access checks and `refreshMemberPlans` already use, so it
 * costs the same indexed queries as those and never a full table scan.
 *
 * Before revoking anything, this also looks at what every session actually
 * about to be swept holds, not just what the subscription's own email links
 * to (`sessionSubjectsCoResidentWith`): a session can hold a second Stripe
 * customer created under a *different* typed email at checkout (decisions
 * 13 and 14), which an email-only expansion never finds, and that sibling
 * subject's own live access is checked the same way before anything is
 * revoked.
 *
 * Known gap, and why this defaults off: an x402 wallet purchase is never
 * linked to an email (decision 13) or held in the same KV session record in
 * a way this can distinguish from an expired one, so a browser that holds
 * both this ended subscription's customer subject and an unrelated wallet
 * subject with a live entitlement, in the same session, can still be told
 * apart from one with nothing else only if the wallet subject is itself
 * resolvable to a live entitlement independent of any email — which it is
 * not, by decision 13's own design. Revoking that session would still be
 * correct for every *other* device signed in only as the ended customer,
 * but it would also sign the member out of the one browser holding both,
 * where the wallet purchase is still open. Until that gap is closed, this
 * cannot be shown safe to default on, so `EM_CASH_SIGN_OUT_ENDED_SUBSCRIPTIONS`
 * must be turned on explicitly.
 *
 * Idempotent under repeated and out-of-order webhooks: the claim
 * (`member-tools:signout-claim:<subId>:<occurrence>`) is written only
 * immediately before an actual revoke, never on a no-op "other access is
 * live" decision. Two subscriptions under the same mailbox, each held by a
 * different session, ending close together in an order where the first
 * ending's check still sees the second looking live (an ordinary race
 * between two independent webhook deliveries) therefore is not spent on
 * that no-op: nothing was decided, so there is nothing to be stuck with.
 * When the second ending's own check later finds nothing else live, it
 * revokes every subject the mailbox's expansion found for *it* (not just
 * its own subscription's subject), which sweeps up the first ending's
 * session too, the first time anything in the mailbox is confirmed to have
 * no other live access anywhere.
 */

/** A member-event occurrence a sign-out is claimed and recorded against. */
export interface EndedSubscriptionOccurrence {
	occurrence: string;
	at: string;
}

/**
 * Revokes the ended subscription's own sessions, at most once per ending,
 * unless the same reader still holds other live access. No-ops when the
 * feature is off, there is no KV to revoke with (the caller could not
 * thread one through), or the subscription has not just ended.
 */
export async function maybeSignOutEndedSubscriptionReader(input: {
	repositories: EmCashRepositories;
	kv: KVAccess | null | undefined;
	enabled: boolean;
	record: SubscriptionRecord;
	/** The subject this subscription's entitlement is held by (`subjectFor(record)`). */
	subject: SessionSubject;
	/** This subscription's own payment reference (`subscriptionPaymentRef(record.id)`), excluded from the "other access" check. */
	paymentRef: string;
	now: Date;
}): Promise<{ signedOut: boolean } | null> {
	if (!input.enabled || !input.kv) return null;
	const occurrence = input.record.endedOccurrence;
	if (!occurrence) return null;
	const kv = input.kv;

	const nowIso = input.now.toISOString();
	const email = normalizeEmail(input.record.email);
	const subjects: SessionSubject[] = email
		? await expandVerifiedSessionSubjects(input.repositories, [
				{ subjectType: "member", subjectId: memberSubjectId(email) },
			])
		: [];
	if (!subjects.some((s) => s.subjectType === input.subject.subjectType && s.subjectId === input.subject.subjectId)) {
		subjects.push(input.subject);
	}

	// What the sessions actually about to be revoked hold, beyond what the
	// subscription's own email linked above (a sibling Stripe customer under
	// a different typed email, decisions 13/14). Checked for live access the
	// same way, so a session is never swept while it holds something else
	// still open that this check cannot otherwise see.
	const coResident = await sessionSubjectsCoResidentWith(
		kv,
		subjects.map((s) => s.subjectId),
	);

	const held = [
		// `coResident` comes from stored session records, whose subjects were
		// already validated into `wallet` | `user` | `member` when written
		// (`normalizeSessionSubjects`), so this narrowing cast is safe.
		...(await input.repositories.entitlements.listForSubjects([...subjects, ...(coResident as SessionSubject[])])),
		...(await teamEntitlements(input.repositories, subjects, nowIso)),
	];
	const otherLiveAccess = held.some(
		(item) => item.paymentRef !== input.paymentRef && isActiveEntitlement(item, nowIso),
	);
	if (otherLiveAccess) return { signedOut: false };

	// Claimed only now, immediately before the actual revoke it guards --
	// never on the no-op return above, so a later, unrelated ending for the
	// same mailbox is always free to reconsider this one (see the module
	// doc comment). A repeated or out-of-order webhook for an ending that
	// *did* revoke finds this already set and does nothing further.
	const claimKey = `member-tools:signout-claim:${input.record.id}:${occurrence.occurrence}`;
	const claimed = await kv.compareAndSet(claimKey, null, nowIso);
	if (!claimed.applied) return null;

	await revokeMemberSessions(
		kv,
		email ?? `stripe:${input.record.stripeCustomerId ?? input.record.id}`,
		// Every subject the mailbox's expansion found above, not just this
		// subscription's own: if an earlier ending for the same mailbox found
		// *this* subject still looking live (the race in the module doc
		// comment) and so never revoked it, this successful sign-out sweeps
		// it up too.
		subjects.map((s) => s.subjectId),
		nowIso,
	);
	await input.repositories.memberEvent({
		type: "member.signed_out",
		email,
		resource: input.record.id,
		actor: "system:subscription-ended",
		occurrence: `subscription-ended:${occurrence.occurrence}`,
		at: nowIso,
	});
	return { signedOut: true };
}
