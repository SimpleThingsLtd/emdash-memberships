import { normalizeEmail } from "./email.js";
import { sanitizeReturnPath } from "./return-path.js";

/*
 * Membership emails: which of the ten are on, who the owner's notices go to,
 * and the optional welcome page. Read from three environment variables:
 *
 * - EM_CASH_EMAILS: changes to the defaults, as a comma-separated list of
 *   `<audience>.<event>=on|off`. `*` stands for every audience or every
 *   event (`*.*=off` turns everything off). Items apply in order.
 * - EM_CASH_OWNER_EMAILS: up to five comma-separated addresses for the
 *   owner's notices. Kept in a secret, never in a repository.
 * - EM_CASH_WELCOME_PATH: a path on this site the welcome email links to.
 *
 * A bad value never stops the site starting. It is reported on the status
 * page, in words that never repeat the value. EM_CASH_EMAILS and
 * EM_CASH_OWNER_EMAILS fail closed: an email that went out cannot be
 * recalled, so a value EmDash Memberships cannot read sends nothing rather than a
 * guess.
 */

export const membershipEmailEvents = [
	"joined",
	"payment_failed",
	"cancelled",
	"ended",
	"renewal_paid",
] as const;
export type MembershipEmailEvent = (typeof membershipEmailEvents)[number];

export const membershipEmailAudiences = ["member", "owner"] as const;
export type MembershipEmailAudience = (typeof membershipEmailAudiences)[number];

export const noticeKinds = [
	"member.gift_received", "member.gift_redeemed", "member.gift_bought", "member.gift_redeem_reminder", "member.gift_ending",
	"member.founding_launch_soon", "member.founding_launch", "member.founding_reminder", "member.founding_ended",
	"member.team_invited", "member.team_changed",
	/** Plans on request: a paid plan's application was approved, so the reader can now check out. */
	"member.plan_approved",
] as const;
export type MembershipNoticeKind = (typeof noticeKinds)[number];
export type ScheduledEmailKind = "member.trial_ending" | "member.win_back" | "member.access_ending" | MembershipNoticeKind;
export type MembershipEmailKind = `${MembershipEmailAudience}.${MembershipEmailEvent}` | ScheduledEmailKind;

export const MAX_OWNER_EMAILS = 5;

/**
 * The defaults, as Restrict Content Pro sends them, less the two Stripe
 * can send the member if enabled in that account and mode: its failed-payment
 * (dunning) email and its receipt for a renewal. Verify those settings separately.
 */
export const MEMBERSHIP_EMAIL_DEFAULTS: Readonly<Record<MembershipEmailKind, boolean>> =
	Object.freeze({
		"member.joined": true,
		"owner.joined": true,
		"member.payment_failed": false,
		"owner.payment_failed": true,
		"member.cancelled": true,
		"owner.cancelled": true,
		"member.ended": true,
		"owner.ended": true,
		"member.renewal_paid": false,
		"owner.renewal_paid": false,
		"member.trial_ending": true,
		"member.win_back": true,
		// Off by default: a new reminder email a site upgrading from 0.6.2 has
		// not asked for, the same way member.payment_failed is off (decision 31).
		"member.access_ending": false,
		"member.gift_received": true,
		"member.gift_redeemed": true,
		"member.gift_bought": true,
		"member.gift_redeem_reminder": true,
		"member.gift_ending": true,
		"member.founding_launch_soon": true,
		"member.founding_launch": true,
		"member.founding_reminder": true,
		"member.founding_ended": true,
		"member.team_invited": true,
		"member.team_changed": true,
		// Nothing is sent until a publisher marks a plan as needing approval, so
		// this is safe to default on for sites upgrading from 0.6.2.
		"member.plan_approved": true,
	});

export const membershipEmailKinds = Object.keys(MEMBERSHIP_EMAIL_DEFAULTS) as MembershipEmailKind[];

export interface MembershipEmailSettings {
	/** Each membership email, on or off. */
	enabled: Record<MembershipEmailKind, boolean>;
	/** Normalised owner addresses, at most five, no duplicates. */
	ownerAddresses: string[];
	/** The welcome page's path on this site, or null for none. */
	welcomePath: string | null;
	/** What was wrong with the settings, for the status page. Never holds a value. */
	problems: string[];
}

function allOff(): Record<MembershipEmailKind, boolean> {
	return Object.fromEntries(membershipEmailKinds.map((kind) => [kind, false])) as Record<
		MembershipEmailKind,
		boolean
	>;
}

/** Applies EM_CASH_EMAILS to the defaults. Null and a reason when it cannot be read. */
export function parseMembershipEmailSwitches(
	value: string | undefined,
): { enabled: Record<MembershipEmailKind, boolean>; problem: string | null } {
	const enabled = { ...MEMBERSHIP_EMAIL_DEFAULTS };
	const text = value?.trim() ?? "";
	if (!text) return { enabled, problem: null };
	const items = text
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	if (items.length === 0) {
		// Something was set, and none of it is a switch (",,," for example).
		return {
			enabled: allOff(),
			problem:
				"EM_CASH_EMAILS could not be read (it holds no audience.event=on or off item). No membership emails are sent until it is fixed.",
		};
	}
	for (const [index, item] of items.entries()) {
		const match = /^([a-z*]+)\.([a-z_*]+)\s*=\s*(on|off)$/i.exec(item);
		const audience = match?.[1]?.toLowerCase();
		const event = match?.[2]?.toLowerCase();
		const known =
			match &&
			(audience === "*" || (membershipEmailAudiences as readonly string[]).includes(audience ?? "")) &&
			membershipEmailKinds.some((kind) => {
				const [target, notice] = kind.split(".");
				return (audience === "*" || audience === target) && (event === "*" || event === notice);
			});
		if (!match || !known) {
			return {
				enabled: allOff(),
				problem: `EM_CASH_EMAILS could not be read (item ${index + 1} is not audience.event=on or off, with audience member or owner and a supported membership email event). No membership emails are sent until it is fixed.`,
			};
		}
		const on = match[3]!.toLowerCase() === "on";
		for (const kind of membershipEmailKinds) {
			const [kindAudience, kindEvent] = kind.split(".");
			if ((audience === "*" || audience === kindAudience) && (event === "*" || event === kindEvent)) {
				enabled[kind] = on;
			}
		}
	}
	return { enabled, problem: null };
}

/** Reads EM_CASH_OWNER_EMAILS. An unreadable value gives no addresses and a reason. */
export function parseOwnerEmails(value: string | undefined): {
	addresses: string[];
	problem: string | null;
} {
	const items = (value ?? "")
		.split(",")
		.map((item) => item.trim())
		.filter(Boolean);
	const addresses: string[] = [];
	for (const [index, item] of items.entries()) {
		const address = normalizeEmail(item);
		if (!address) {
			return {
				addresses: [],
				problem: `EM_CASH_OWNER_EMAILS could not be read (item ${index + 1} is not an email address). No owner notices are sent until it is fixed.`,
			};
		}
		if (!addresses.includes(address)) addresses.push(address);
	}
	if (addresses.length > MAX_OWNER_EMAILS) {
		return {
			addresses: [],
			problem: `EM_CASH_OWNER_EMAILS holds ${addresses.length} addresses; at most ${MAX_OWNER_EMAILS} are allowed. No owner notices are sent until it is fixed.`,
		};
	}
	return { addresses, problem: null };
}

/** Reads EM_CASH_WELCOME_PATH: a path on this site, or none. */
export function parseWelcomePath(value: string | undefined): {
	path: string | null;
	problem: string | null;
} {
	const text = value?.trim() ?? "";
	if (!text) return { path: null, problem: null };
	// A path only: a query string or fragment could carry an address or a
	// token, and the status page shows this value.
	if (text.length <= 512 && !/[?#]/.test(text) && sanitizeReturnPath(text) === text) {
		return { path: text, problem: null };
	}
	return {
		path: null,
		problem:
			"EM_CASH_WELCOME_PATH must be a path on this site starting with a single /, with no query string or fragment. The welcome email is sent without the welcome page link until it is fixed.",
	};
}

export function parseMembershipEmailSettings(env: {
	EM_CASH_EMAILS?: string;
	EM_CASH_OWNER_EMAILS?: string;
	EM_CASH_WELCOME_PATH?: string;
}): MembershipEmailSettings {
	const switches = parseMembershipEmailSwitches(env.EM_CASH_EMAILS);
	const owners = parseOwnerEmails(env.EM_CASH_OWNER_EMAILS);
	const welcome = parseWelcomePath(env.EM_CASH_WELCOME_PATH);
	return {
		enabled: switches.enabled,
		ownerAddresses: owners.addresses,
		welcomePath: welcome.path,
		problems: [switches.problem, owners.problem, welcome.problem].filter(
			(problem): problem is string => problem !== null,
		),
	};
}

/** The settings with nothing configured: the defaults, no owner addresses. */
export function defaultMembershipEmailSettings(): MembershipEmailSettings {
	return parseMembershipEmailSettings({});
}
