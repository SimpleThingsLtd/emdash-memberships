import type { MembershipEmailAudience, MembershipEmailEvent } from "../membership-email-config.js";
import {
	buildMembershipEmail,
	cleanEmailValue,
	escapeEmailHtml,
	singleLine,
	type MembershipEmailFacts,
	type MembershipEmailMessage,
} from "../membership-email-templates.js";
import { interpolate } from "../ui/locale/format.js";
import { de } from "./de.js";
import { en } from "./en.js";
import { es } from "./es.js";
import { it } from "./it.js";
import { fr } from "./fr.js";
import type { CoreEmailMessages } from "./messages.js";

export type { CoreEmailMessages } from "./messages.js";

/** The locales EmDash Memberships ships member emails in. */
export const CORE_EMAIL_LOCALES = ["en", "fr", "de", "es", "it"] as const;
export type CoreEmailLocale = (typeof CORE_EMAIL_LOCALES)[number];

/**
 * The shipped message tables, keyed by locale. A site can override one key
 * or replace a whole locale (`coreEmailLocales.fr.member.joinedSubject =
 * "..."`), the same way `readerLocales` works for reader-facing copy.
 * `"en"` is never actually read: `buildLocalizedCoreEmail` renders it with
 * `buildMembershipEmail` directly, so overriding `coreEmailLocales.en` has
 * no effect on the sent email (edit the English wording through the
 * admin's editable templates instead).
 */
export const coreEmailLocales: Record<string, CoreEmailMessages> = { en, fr, de, es, it };

function isKnownLocale(value: string | null | undefined): value is CoreEmailLocale {
	return typeof value === "string" && Object.prototype.hasOwnProperty.call(coreEmailLocales, value);
}

function paragraph(text: string): { text: string; html: string } {
	return { text, html: `<p>${escapeEmailHtml(text)}</p>` };
}

function factsTable(rows: Array<[string, string]>): { text: string; html: string } {
	return {
		text: rows.map(([label, value]) => `${label}: ${value}`).join("\n"),
		html: `<table role="presentation" style="border-collapse:collapse">${rows
			.map(
				([label, value]) =>
					`<tr><td style="padding:2px 12px 2px 0;color:#555">${escapeEmailHtml(label)}</td><td style="padding:2px 0">${escapeEmailHtml(value)}</td></tr>`,
			)
			.join("")}</table>`,
	};
}

function link(label: string, url: string): { text: string; html: string } {
	return { text: `${label}: ${url}`, html: `<p><a href="${escapeEmailHtml(url)}">${escapeEmailHtml(label)}</a></p>` };
}

function compose(subject: string, parts: Array<{ text: string; html: string }>): MembershipEmailMessage {
	return {
		subject: singleLine(subject).slice(0, 200),
		text: parts.map((part) => part.text).join("\n\n"),
		html: parts.map((part) => part.html).join("\n"),
	};
}

function who(t: CoreEmailMessages, facts: MembershipEmailFacts): string {
	return facts.memberEmail ?? t.owner.anonymousMember;
}

function subjectWho(t: CoreEmailMessages, facts: MembershipEmailFacts): string {
	return facts.memberEmail ?? t.owner.anonymousMemberSubject;
}

function memberFactsRows(t: CoreEmailMessages, facts: MembershipEmailFacts): Array<[string, string]> {
	return [
		[t.labels.name, facts.memberName ?? t.notGivenInStripe],
		[t.labels.email, facts.memberEmail ?? t.notGivenInStripe],
		[t.labels.plan, facts.planName],
		[t.labels.price, facts.price],
	];
}

function memberEmail(t: CoreEmailMessages, event: MembershipEmailEvent, facts: MembershipEmailFacts): MembershipEmailMessage {
	const vars = { site: facts.siteName, plan: facts.planName, price: facts.price, date: facts.date };
	switch (event) {
		case "joined": {
			const parts = [
				paragraph(t.greeting),
				paragraph(interpolate(facts.trial ? t.member.joinedTrialIntro : t.member.joinedIntro, vars)),
				factsTable([
					[t.labels.plan, facts.planName],
					[t.labels.price, facts.price],
					[facts.trial ? t.labels.freeTrialEnds : t.labels.nextPayment, facts.date],
				]),
				...(facts.trial ? [paragraph(t.member.joinedTrialNote)] : []),
				...(facts.welcomeUrl ? [link(t.startHereLabel, facts.welcomeUrl)] : []),
				link(t.accountLinkLabel, facts.accountUrl),
				paragraph(t.member.joinedClosing),
			];
			return compose(interpolate(t.member.joinedSubject, vars), parts);
		}
		case "payment_failed": {
			const parts = [
				paragraph(t.greeting),
				paragraph(interpolate(t.member.paymentFailedIntro, vars)),
				factsTable([
					[t.labels.plan, facts.planName],
					[t.labels.price, facts.price],
					[t.labels.accessUntil, facts.date],
				]),
				paragraph(t.member.paymentFailedClosing),
				link(t.accountLinkLabel, facts.accountUrl),
			];
			return compose(interpolate(t.member.paymentFailedSubject, vars), parts);
		}
		case "cancelled": {
			const parts = [
				paragraph(t.greeting),
				paragraph(interpolate(facts.dateHasPassed ? t.member.cancelledPast : t.member.cancelledFuture, vars)),
				factsTable([
					[t.labels.plan, facts.planName],
					[t.labels.price, facts.price],
					[facts.dateHasPassed ? t.labels.accessEnded : t.labels.accessEnds, facts.date],
				]),
				...(facts.dateHasPassed || facts.canResume === false ? [] : [paragraph(t.member.cancelledResumeNote)]),
				link(t.accountLinkLabel, facts.accountUrl),
			];
			return compose(interpolate(t.member.cancelledSubject, vars), parts);
		}
		case "ended": {
			const reasonTemplate = facts.endReason === "unpaid" ? t.member.endedUnpaid : facts.endReason === "paused" ? t.member.endedPaused : t.member.endedDefault;
			const parts = [
				paragraph(t.greeting),
				paragraph(interpolate(reasonTemplate, vars)),
				factsTable([
					[t.labels.plan, facts.planName],
					[t.labels.price, facts.price],
					[t.labels.accessEnded, facts.date],
				]),
				paragraph(t.member.endedClosing),
				link(t.accountLinkLabel, facts.accountUrl),
			];
			return compose(interpolate(t.member.endedSubject, vars), parts);
		}
		case "renewal_paid": {
			const parts = [
				paragraph(t.greeting),
				paragraph(interpolate(t.member.renewalPaidIntro, vars)),
				factsTable([
					[t.labels.plan, facts.planName],
					[t.labels.price, facts.price],
					[t.labels.nextPayment, facts.date],
				]),
				link(t.accountLinkLabel, facts.accountUrl),
			];
			return compose(interpolate(t.member.renewalPaidSubject, vars), parts);
		}
	}
}

function ownerEmail(t: CoreEmailMessages, event: MembershipEmailEvent, facts: MembershipEmailFacts): MembershipEmailMessage {
	const name = who(t, facts);
	const vars = { site: facts.siteName, plan: facts.planName, price: facts.price, date: facts.date, who: name };
	const accountsPage = link(t.ownerAccountLinkLabel, facts.accountUrl);
	const footer = paragraph(t.ownerFooter);
	switch (event) {
		case "joined": {
			const parts = [
				paragraph(interpolate(facts.trial ? t.owner.joinedTrial : t.owner.joined, vars)),
				factsTable([
					...memberFactsRows(t, facts),
					[t.labels.joinedOn, facts.today],
					[facts.trial ? t.labels.freeTrialEnds : t.labels.nextPayment, facts.date],
				]),
				accountsPage,
				footer,
			];
			return compose(interpolate(t.owner.joinedSubject, { site: facts.siteName, who: subjectWho(t, facts) }), parts);
		}
		case "payment_failed": {
			const parts = [
				paragraph(interpolate(t.owner.paymentFailed, vars)),
				factsTable([...memberFactsRows(t, facts), [t.labels.accessUntil, facts.date]]),
				accountsPage,
				footer,
			];
			return compose(interpolate(t.owner.paymentFailedSubject, { site: facts.siteName, who: subjectWho(t, facts) }), parts);
		}
		case "cancelled": {
			const parts = [
				paragraph(interpolate(facts.dateHasPassed ? t.owner.cancelledPast : t.owner.cancelledFuture, vars)),
				factsTable([...memberFactsRows(t, facts), [facts.dateHasPassed ? t.labels.accessEnded : t.labels.accessEnds, facts.date]]),
				accountsPage,
				footer,
			];
			return compose(interpolate(t.owner.cancelledSubject, { site: facts.siteName, who: subjectWho(t, facts) }), parts);
		}
		case "ended": {
			const reasonTemplate = facts.endReason === "unpaid" ? t.owner.endedUnpaid : facts.endReason === "paused" ? t.owner.endedPaused : t.owner.endedDefault;
			const parts = [
				paragraph(interpolate(reasonTemplate, vars)),
				factsTable([...memberFactsRows(t, facts), [t.labels.accessEnded, facts.date]]),
				accountsPage,
				footer,
			];
			return compose(interpolate(t.owner.endedSubject, { site: facts.siteName, who: subjectWho(t, facts) }), parts);
		}
		case "renewal_paid": {
			const parts = [
				paragraph(interpolate(t.owner.renewalPaid, vars)),
				factsTable([...memberFactsRows(t, facts), [t.labels.nextPayment, facts.date]]),
				accountsPage,
				footer,
			];
			return compose(interpolate(t.owner.renewalPaidSubject, { site: facts.siteName, who: subjectWho(t, facts) }), parts);
		}
	}
}

/**
 * One of the ten core membership emails, in `locale`. `"en"` (the default,
 * and the fallback for an unrecognised locale) renders with
 * `buildMembershipEmail`, so the wording a site already sends is unchanged,
 * byte for byte. Every other locale renders from `coreEmailLocales`.
 */
export function buildLocalizedCoreEmail(
	locale: string | null | undefined,
	audience: MembershipEmailAudience,
	event: MembershipEmailEvent,
	facts: MembershipEmailFacts,
): MembershipEmailMessage {
	if (!isKnownLocale(locale) || locale === "en") return buildMembershipEmail(audience, event, facts);
	const t = coreEmailLocales[locale] ?? coreEmailLocales.en!;
	return audience === "member" ? memberEmail(t, event, facts) : ownerEmail(t, event, facts);
}

/** Used by the admin's "which locale's wording" picker. */
export function isSupportedCoreEmailLocale(value: string): value is CoreEmailLocale {
	return isKnownLocale(value);
}

// Re-exported so callers that only need the plain-value helpers do not have
// to import both this module and `membership-email-templates.js`.
export { cleanEmailValue };
