import type { MembershipEmailAudience, MembershipEmailEvent, MembershipEmailKind, ScheduledEmailKind } from "./membership-email-config.js";
import { escapeEmailHtml, singleLine, type MembershipEmailFacts, type MembershipEmailMessage } from "./membership-email-templates.js";
import { buildLocalizedCoreEmail, scheduledLocaleDefault } from "./email-locale/index.js";

export interface EmailTemplate {
	subject: string;
	body: string;
}

export const TEMPLATE_FIELDS = ["site", "plan", "price", "date", "account_url"] as const;

const DEFAULTS: Record<ScheduledEmailKind, EmailTemplate> = {
	"member.trial_ending": {
		subject: "Your {{site}} trial ends on {{date}}",
		body: "Your free trial of {{plan}} ends on {{date}}. The membership price is {{price}}. Visit your account to review your billing details or cancel before the trial ends.",
	},
	"member.win_back": {
		subject: "Would you like to rejoin {{site}}?",
		body: "You previously had a {{plan}} membership at {{site}}. If you would like to become a member again, visit your account to see the membership options.",
	},
	"member.access_ending": {
		subject: "Your access to {{site}} ends on {{date}}",
		body: "Your {{plan}} membership is set to end on {{date}}, and your access ends with it. If you would like to keep it, visit your account to resume before then.",
	},
	"member.gift_received": {
		subject: "You received a gift membership to {{site}}",
		body: "Someone has given you a {{plan}} membership. Open the link below to view your gift.",
	},
	"member.gift_redeemed": {
		subject: "Your gift membership at {{site}} was redeemed",
		body: "The recipient has redeemed the {{plan}} membership you gave them.",
	},
	"member.gift_bought": {
		subject: "Your {{site}} membership purchase is confirmed",
		body: "Thank you for purchasing {{plan}} for {{price}}. Save the link below, or share it with the appropriate recipient if you purchased a gift.",
	},
	"member.gift_redeem_reminder": {
		subject: "Your gift membership to {{site}} expires soon",
		body: "Your {{plan}} gift code is waiting to be redeemed. Open the link before the redemption deadline.",
	},
	"member.gift_ending": {
		subject: "Your gifted membership ends on {{date}}",
		body: "Your gifted {{plan}} membership at {{site}} ends on {{date}}. Visit your account to review your membership options.",
	},
	"member.founding_launch_soon": {
		subject: "Paid memberships at {{site}} launch on {{date}}",
		body: "The paid launch is approaching. Your founding badge remains in your account, and you will have a grace period if one has been configured.",
	},
	"member.founding_launch": {
		subject: "Paid memberships have launched at {{site}}",
		body: "Your founding badge is permanent. Your founding access to {{plan}} lasts until {{date}}. Visit your account to review your access.",
	},
	"member.founding_reminder": {
		subject: "Your founding access ends on {{date}}",
		body: "Your founding access to {{plan}} ends on {{date}}. Your founding badge remains. Visit your account to review your membership options.",
	},
	"member.founding_ended": {
		subject: "Your founding access at {{site}} has ended",
		body: "Your founding access has ended, and your badge remains. You can continue using your account, including any other independent membership you hold.",
	},
	"member.team_invited": {
		subject: "Your invitation to join a team on {{site}}",
		body: "You have been invited to join a team with a {{plan}} membership. Open the link below to review your invitation.",
	},
	"member.team_changed": {
		subject: "Your team membership at {{site}} has changed",
		body: "Your team's {{plan}} membership has changed. Visit your account to see your current access.",
	},
	"member.plan_approved": {
		subject: "Your application for {{plan}} at {{site}} was approved",
		body: "Your application for {{plan}} has been approved. You can now join from the membership page.",
	},
};

const placeholder = /\{\{([a-z_]+)\}\}/g;

export function parseEmailTemplate(subject: unknown, body: unknown): EmailTemplate {
	if (typeof subject !== "string" || typeof body !== "string") throw new Error("Enter a subject and body as plain text.");
	if (subject.length > 180 || /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(subject)) {
		throw new Error("Use one subject line of up to 180 characters.");
	}
	const normalizedBody = body.replace(/\r\n?/g, "\n");
	if (normalizedBody.length > 4000 || /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(normalizedBody)) {
		throw new Error("Use up to 4,000 characters of plain text in the body.");
	}
	for (const value of [subject, normalizedBody]) {
		const remainder = value.replace(placeholder, (match, key: string) =>
			(TEMPLATE_FIELDS as readonly string[]).includes(key) ? "" : match);
		if (remainder.includes("{{") || remainder.includes("}}")) throw new Error("Use only the template fields listed on this page.");
	}
	return { subject: subject.trim(), body: normalizedBody.trim() };
}

function substitute(template: string, facts: MembershipEmailFacts): string {
	const values: Record<(typeof TEMPLATE_FIELDS)[number], string> = {
		site: facts.siteName, plan: facts.planName, price: facts.price, date: facts.date, account_url: facts.accountUrl,
	};
	return template.replace(placeholder, (_match, field: keyof typeof values) => values[field]);
}

function escapedParagraphs(text: string): string {
	return text.split(/\n\s*\n/).map((part) => `<p>${escapeEmailHtml(part).replace(/\n/g, "<br>")}</p>`).join("\n");
}

/**
 * Publisher overrides are plain text. Checkout names and member addresses
 * are never template fields.
 *
 * `locale` picks the default wording only: the ten core events render with
 * `buildLocalizedCoreEmail`, and `member.trial_ending` / `member.win_back`
 * pick up their translated `{{site}}`/`{{plan}}`/... template when one
 * exists for `locale` (see `email-locale/scheduled-defaults.ts`); every
 * other scheduled kind (gifts, teams, founding) stays English. A publisher
 * override (`template`) always wins over any default, in any locale.
 */
export function renderLifecycleEmail(
	kind: MembershipEmailKind,
	facts: MembershipEmailFacts,
	template?: EmailTemplate | null,
	actionUrl?: string,
	locale?: string | null,
): MembershipEmailMessage {
	const localeExtra =
		kind === "member.trial_ending" ||
		kind === "member.win_back" ||
		kind === "member.access_ending" ||
		kind === "member.plan_approved"
			? scheduledLocaleDefault(kind, locale)
			: undefined;
	const extra = localeExtra ?? (DEFAULTS as Partial<Record<MembershipEmailKind, EmailTemplate>>)[kind];
	const [audience, event] = kind.split(".") as [MembershipEmailAudience, MembershipEmailEvent];
	const original = extra ? null : buildLocalizedCoreEmail(locale, audience, event, facts);
	const subject = template?.subject || extra?.subject;
	const body = template?.body || extra?.body;
	const result = {
		subject: subject ? singleLine(substitute(subject, facts)).slice(0, 200) : original!.subject,
		text: body ? substitute(body, facts) : original!.text,
		html: body ? escapedParagraphs(substitute(body, facts)) : original!.html,
	};
	if (body) {
		const url = actionUrl ?? facts.accountUrl;
		const label = kind === "member.win_back" ? "View your account or change your membership offer email preference"
			: actionUrl ? "View membership details" : "Your account";
		result.text += `\n\n${label}: ${url}`;
		result.html += `\n<p><a href="${escapeEmailHtml(url)}">${label}</a></p>`;
	}
	return result;
}
