import { blocks } from "@emdash-cms/blocks";
import type { Block } from "@emdash-cms/blocks";

import {
	membershipEmailKinds,
	type MembershipEmailKind,
	type MembershipEmailSettings,
} from "../membership-email-config.js";
import type { MembershipEmailProblem } from "../repositories/membership-emails.js";

export const MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING =
	"Membership emails are on, but this site has no email provider, so none are sent. Install and select an email provider plugin in EmDash.";

export const MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING =
	"EmDash Memberships' member failed-payment email is off. Verify Stripe's failed-payment customer emails in the correct account and mode, or configure another sender. EmDash Memberships cannot verify Stripe's email settings or delivery.";

export const KIND_LABELS: Record<MembershipEmailKind, string> = {
	"member.joined": "Member: welcome",
	"owner.joined": "Owner: new member",
	"member.payment_failed": "Member: payment failed",
	"owner.payment_failed": "Owner: renewal failed",
	"member.cancelled": "Member: cancellation confirmed",
	"owner.cancelled": "Owner: member cancelled",
	"member.ended": "Member: membership ended",
	"owner.ended": "Owner: membership ended",
	"member.renewal_paid": "Member: payment received",
	"owner.renewal_paid": "Owner: renewal paid",
	"member.trial_ending": "Member: trial ending",
	"member.win_back": "Member: invitation to rejoin",
	"member.access_ending": "Member: access ending soon",
	"member.gift_received": "Member: gift received",
	"member.gift_redeemed": "Member: gift redeemed",
	"member.gift_bought": "Member: gift or founding purchase receipt",
	"member.gift_redeem_reminder": "Member: unredeemed gift reminder",
	"member.gift_ending": "Member: gifted access ending",
	"member.founding_launch_soon": "Member: founding launch approaching",
	"member.founding_launch": "Member: paid launch announced",
	"member.founding_reminder": "Member: founding grace ending",
	"member.founding_ended": "Member: founding access ended",
	"member.team_invited": "Member: team invitation",
	"member.team_changed": "Member: team membership changed",
	"member.plan_approved": "Member: plan application approved",
};

/**
 * Labels for the admin's "which locale's wording" picker, in the order
 * shown. English first: it is the fallback, and the locale an existing
 * edited template already applies to.
 */
export const LOCALE_LABELS: Record<string, string> = {
	en: "English",
	fr: "French",
	de: "German",
	es: "Spanish",
	it: "Italian",
};

const REASON_LABELS: Record<string, string> = {
	no_member_address: "The member has no usable email address",
	site_url_not_configured: "PUBLIC_SITE_URL is not set",
	site_url_invalid: "PUBLIC_SITE_URL is not a valid address",
	site_url_insecure: "PUBLIC_SITE_URL must use https",
};

/** Which emails can go out: on, and with someone to send them to. */
export function membershipEmailsOn(settings: MembershipEmailSettings): MembershipEmailKind[] {
	return membershipEmailKinds.filter(
		(kind) =>
			settings.enabled[kind] && (kind.startsWith("member.") || settings.ownerAddresses.length > 0),
	);
}

/** Warnings for the status page's setup list. Never holds an address. */
export function membershipEmailWarnings(input: {
	settings: MembershipEmailSettings;
	emailAvailable: boolean | undefined;
}): string[] {
	const items = [...input.settings.problems];
	if (input.emailAvailable === false && membershipEmailsOn(input.settings).length > 0) {
		items.unshift(MEMBERSHIP_EMAILS_NO_PROVIDER_WARNING);
	}
	if (!input.settings.enabled["member.payment_failed"]) {
		items.push(MEMBERSHIP_EMAILS_FAILED_PAYMENT_WARNING);
	}
	return items;
}

/**
 * The "Membership emails" section of the status page: each notice on or
 * off, how many owner addresses are set (never the addresses), the welcome
 * page, and the most recent sending problems (kind and reason only).
 */
export function buildMembershipEmailBlocks(input: {
	settings: MembershipEmailSettings;
	emailAvailable: boolean | undefined;
	problems: MembershipEmailProblem[];
}): Block[] {
	const { settings } = input;
	const owners = settings.ownerAddresses.length;
	const output: Block[] = [
		blocks.header("Membership emails"),
		blocks.context(
			"EmDash Memberships sends the enabled notices below through the selected email provider. Change which are sent with EM_CASH_EMAILS; owner notices go to the addresses in EM_CASH_OWNER_EMAILS. Verify Stripe's receipt and failed-payment settings separately, and coordinate senders to avoid duplicate notices. Importing and Check against Stripe send no membership emails: follow up failures or cancellations found only by those checks.",
		),
	];
	for (const warning of membershipEmailWarnings(input)) {
		output.push(blocks.banner({ title: "Membership emails", description: warning, variant: "alert" }));
	}
	output.push(
		blocks.fields([
			...membershipEmailKinds.map((kind) => ({
				label: KIND_LABELS[kind],
				value: !settings.enabled[kind]
					? "Off"
					: kind.startsWith("owner.") && owners === 0
						? "On, but no owner address"
						: "On",
			})),
			{
				label: "Owner addresses",
				value: owners === 0 ? "None configured" : `${owners} configured`,
			},
			{ label: "Welcome page", value: settings.welcomePath ?? "None" },
			{
				label: "Email provider",
				value:
					input.emailAvailable === false
						? "None: nothing is sent"
						: input.emailAvailable
							? "Selected"
							: "Unknown",
			},
		]),
	);
	if (input.problems.length > 0) {
		output.push(
			blocks.table({
				blockId: "membership-email-problems",
				pageActionId: "noop_page",
				columns: [
					{ key: "at", label: "When" },
					{ key: "email", label: "Email" },
					{ key: "reason", label: "What went wrong" },
				],
				rows: input.problems.map((problem) => ({
					at: problem.at,
					email: KIND_LABELS[problem.kind as MembershipEmailKind] ?? problem.kind,
					reason: REASON_LABELS[problem.reason] ?? `The email provider refused it (${problem.reason})`,
				})),
				emptyText: "No problems",
			}),
		);
	}
	return output;
}
