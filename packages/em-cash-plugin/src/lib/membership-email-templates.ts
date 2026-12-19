import type {
	MembershipEmailAudience,
	MembershipEmailEvent,
} from "./membership-email-config.js";
import { normalizeEmail } from "./email.js";

/*
 * The wording of the ten membership emails. Fixed text in plain British
 * English, a plain-text part and a simple HTML part. Every value that came
 * from Stripe or from a plan (names, addresses, prices) is escaped in the
 * HTML, and every value is stripped of line breaks and control characters
 * before it goes in a subject line.
 */

/** Everything an email can say. Built by the sender; nothing here reads storage. */
export interface MembershipEmailFacts {
	siteName: string;
	planName: string;
	/** "£0.30 a month". */
	price: string;
	/** The member's name as Stripe holds it, or null. */
	memberName: string | null;
	/** The member's canonical sign-in address, or null. */
	memberEmail: string | null;
	/** The account page, on PUBLIC_SITE_URL. */
	accountUrl: string;
	/** The welcome page, on PUBLIC_SITE_URL, or null. Welcome email only. */
	welcomeUrl: string | null;
	/** The date the email is about, already formatted ("10 December 2026"). */
	date: string;
	/** Today, formatted the same way. */
	today: string;
	/** True when `date` is in the past or today: access has already stopped. */
	dateHasPassed: boolean;
	/** A fully cancelled subscription cannot be resumed in Stripe's portal. */
	canResume?: boolean;
	/** Joined: the membership started with a free trial. */
	trial: boolean;
	/** Ended: why. */
	endReason: "cancelled" | "unpaid" | "paused" | null;
}

export interface MembershipEmailMessage {
	subject: string;
	text: string;
	html: string;
}

/** Escapes text for HTML element content and double-quoted attributes. */
export function escapeEmailHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Add only configured, valid support contacts; never invent a reply destination. */
export function withEmailSupport<T extends { text: string; html: string }>(
	message: T,
	siteName: string,
	addresses: readonly string[] | undefined,
): T {
	if (!addresses?.length || addresses.length > 5) return message;
	const normalized = addresses.map(normalizeEmail);
	if (normalized.some((address) => address === null)) return message;
	const contacts = [...new Set(normalized)] as string[];
	const introduction = `For help with ${siteName}, contact `;
	return {
		...message,
		text: `${message.text}\n\n${introduction}${contacts.join(" or ")}.`,
		html: `${message.html}\n<p>${escapeEmailHtml(introduction)}${contacts.map((address) => `<a href="mailto:${encodeURIComponent(address)}">${escapeEmailHtml(address)}</a>`).join(" or ")}.</p>`,
	};
}

const CONTROL_CHARACTERS = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

/** One line: line breaks and other control characters become spaces, runs of spaces one. */
export function singleLine(value: string): string {
	return value.replace(CONTROL_CHARACTERS, " ").replace(/\s+/g, " ").trim();
}

/** A value from Stripe or a plan, made safe for any part of an email and capped in length. */
export function cleanEmailValue(value: string | null | undefined, max = 100): string | null {
	if (typeof value !== "string") return null;
	const cleaned = singleLine(value).slice(0, max).trim();
	return cleaned || null;
}

/*
 * A message is written as a list of parts. Plain text and HTML are made
 * from the same parts, so they always say the same thing.
 */
type Part =
	| { kind: "p"; text: Array<string | { value: string }> }
	| { kind: "facts"; rows: Array<[string, string]> }
	| { kind: "link"; label: string; url: string };

/** A value in a sentence. In HTML it is escaped; literal text is not (it is ours). */
const v = (value: string) => ({ value });

function renderText(parts: Part[]): string {
	return parts
		.map((part) => {
			if (part.kind === "p") {
				return part.text.map((piece) => (typeof piece === "string" ? piece : piece.value)).join("");
			}
			if (part.kind === "facts") {
				return part.rows.map(([label, value]) => `${label}: ${value}`).join("\n");
			}
			return `${part.label}: ${part.url}`;
		})
		.join("\n\n");
}

function renderHtml(parts: Part[]): string {
	return parts
		.map((part) => {
			if (part.kind === "p") {
				const inner = part.text
					.map((piece) =>
						typeof piece === "string" ? escapeEmailHtml(piece) : escapeEmailHtml(piece.value),
					)
					.join("");
				return `<p>${inner}</p>`;
			}
			if (part.kind === "facts") {
				const rows = part.rows
					.map(
						([label, value]) =>
							`<tr><td style="padding:2px 12px 2px 0;color:#555">${escapeEmailHtml(label)}</td><td style="padding:2px 0">${escapeEmailHtml(value)}</td></tr>`,
					)
					.join("");
				return `<table role="presentation" style="border-collapse:collapse">${rows}</table>`;
			}
			return `<p><a href="${escapeEmailHtml(part.url)}">${escapeEmailHtml(part.label)}</a></p>`;
		})
		.join("\n");
}

function message(subject: string, parts: Part[]): MembershipEmailMessage {
	return {
		subject: singleLine(subject).slice(0, 200),
		text: renderText(parts),
		html: renderHtml(parts),
	};
}

/*
 * The member's name comes from Stripe Checkout, where anyone can type
 * anything next to anyone's address, so a member's email never repeats it:
 * a "name" such as "Verify your card at https://..." would otherwise arrive
 * in a message this site vouches for.
 */
function greeting(_facts: MembershipEmailFacts): Part {
	return { kind: "p", text: ["Hello,"] };
}

function accountLink(facts: MembershipEmailFacts, label = "Your account"): Part {
	return { kind: "link", label, url: facts.accountUrl };
}

/**
 * How the owner's notices refer to the member in a sentence: by address.
 * The name typed at checkout appears only in the labelled "Name" row.
 */
function who(facts: MembershipEmailFacts): string {
	return facts.memberEmail ?? "A member";
}

/**
 * In an owner's subject: the address only, which Stripe has checked is shaped
 * like one. The typed name stays in the body, in a labelled row.
 */
function subjectWho(facts: MembershipEmailFacts): string {
	return facts.memberEmail ?? "a member";
}

function memberRows(facts: MembershipEmailFacts): Array<[string, string]> {
	return [
		["Name", facts.memberName ?? "Not given in Stripe"],
		["Email", facts.memberEmail ?? "Not given in Stripe"],
		["Plan", facts.planName],
		["Price", facts.price],
	];
}

const OWNER_FOOTER: Part = {
	kind: "p",
	text: [
		"EmDash Memberships sends this notice to the addresses in EM_CASH_OWNER_EMAILS. Choose which notices are sent with EM_CASH_EMAILS.",
	],
};

function memberEmail(event: MembershipEmailEvent, facts: MembershipEmailFacts): MembershipEmailMessage {
	const site = facts.siteName;
	switch (event) {
		case "joined":
			return message(`Welcome to ${site}`, [
				greeting(facts),
				{
					kind: "p",
					text: facts.trial
						? ["Thank you for joining ", v(site), ". Your free trial has started."]
						: ["Thank you for joining ", v(site), ". Your membership is now active."],
				},
				{
					kind: "facts",
					rows: [
						["Plan", facts.planName],
						["Price", facts.price],
						facts.trial ? ["Free trial ends", facts.date] : ["Next payment", facts.date],
					],
				},
				...(facts.trial
					? [
							{
								kind: "p",
								text: [
									"Your first payment is taken when the trial ends, unless you cancel before then.",
								],
							} satisfies Part,
						]
					: []),
				...(facts.welcomeUrl
					? [{ kind: "link", label: "Start here", url: facts.welcomeUrl } satisfies Part]
					: []),
				accountLink(facts),
				{
					kind: "p",
					text: [
						"On your account page you can change your card or cancel at any time. To sign in on another device, ask for a sign-in link there with this email address.",
					],
				},
			]);
		case "payment_failed":
			return message(`Your payment to ${site} did not go through`, [
				greeting(facts),
				{
					kind: "p",
					text: [
						"We could not take the payment for your ",
						v(facts.planName),
						" membership of ",
						v(site),
						". Stripe will try your card again.",
					],
				},
				{
					kind: "facts",
					rows: [
						["Plan", facts.planName],
						["Price", facts.price],
						["Access until", facts.date],
					],
				},
				{
					kind: "p",
					text: [
						"To keep your access after that date, update your card from your account page.",
					],
				},
				accountLink(facts),
			]);
		case "cancelled":
			return message(`Your ${site} membership is cancelled`, [
				greeting(facts),
				{
					kind: "p",
					text: facts.dateHasPassed
						? ["Your ", v(facts.planName), " membership of ", v(site), " has been cancelled, and your access has ended."]
						: [
								"Your ",
								v(facts.planName),
								" membership of ",
								v(site),
								" has been cancelled. You keep your access until ",
								v(facts.date),
								", and nothing more will be charged.",
							],
				},
				{
					kind: "facts",
					rows: [
						["Plan", facts.planName],
						["Price", facts.price],
						[facts.dateHasPassed ? "Access ended" : "Access ends", facts.date],
					],
				},
				...(facts.dateHasPassed || facts.canResume === false
					? []
					: [
							{
								kind: "p",
								text: [
									"If you change your mind before then, you can keep your membership from your account page.",
								],
							} satisfies Part,
						]),
				accountLink(facts),
			]);
		case "ended":
			return message(`Your ${site} membership has ended`, [
				greeting(facts),
				{
					kind: "p",
					text: [
						"Your ",
						v(facts.planName),
						" membership of ",
						v(site),
						facts.endReason === "unpaid"
							? " has ended because the payment for it did not go through."
							: facts.endReason === "paused"
								? " has been paused."
								: " has ended.",
						" Your access stopped on ",
						v(facts.date),
						".",
					],
				},
				{
					kind: "facts",
					rows: [
						["Plan", facts.planName],
						["Price", facts.price],
						["Access ended", facts.date],
					],
				},
				{
					kind: "p",
					text: ["Thank you for being a member. You are welcome back at any time."],
				},
				accountLink(facts),
			]);
		case "renewal_paid":
			return message(`Payment received for your ${site} membership`, [
				greeting(facts),
				{
					kind: "p",
					text: [
						"Thank you. We have received your payment for your ",
						v(facts.planName),
						" membership of ",
						v(site),
						".",
					],
				},
				{
					kind: "facts",
					rows: [
						["Plan", facts.planName],
						["Price", facts.price],
						["Next payment", facts.date],
					],
				},
				accountLink(facts),
			]);
	}
}

function ownerEmail(event: MembershipEmailEvent, facts: MembershipEmailFacts): MembershipEmailMessage {
	const site = facts.siteName;
	const name = who(facts);
	const subjectName = subjectWho(facts);
	const accountsPage = accountLink(facts, "Members' account page");
	switch (event) {
		case "joined":
			return message(`New member on ${site}: ${subjectName}`, [
				{
					kind: "p",
					text: facts.trial
						? [v(name), " has joined ", v(site), " on a free trial."]
						: [v(name), " has joined ", v(site), "."],
				},
				{
					kind: "facts",
					rows: [
						...memberRows(facts),
						["Joined on", facts.today],
						facts.trial ? ["Free trial ends", facts.date] : ["Next payment", facts.date],
					],
				},
				accountsPage,
				OWNER_FOOTER,
			]);
		case "payment_failed":
			return message(`Renewal failed on ${site}: ${subjectName}`, [
				{
					kind: "p",
					text: [
						"Stripe could not take the renewal payment from ",
						v(name),
						". Stripe will try again. They keep access until ",
						v(facts.date),
						" unless the payment goes through.",
					],
				},
				{
					kind: "facts",
					rows: [...memberRows(facts), ["Access until", facts.date]],
				},
				accountsPage,
				OWNER_FOOTER,
			]);
		case "cancelled":
			return message(`Member cancelled on ${site}: ${subjectName}`, [
				{
					kind: "p",
					text: facts.dateHasPassed
						? [v(name), " has cancelled their membership. Their access has ended."]
						: [
								v(name),
								" has cancelled their membership. They keep access until ",
								v(facts.date),
								".",
							],
				},
				{
					kind: "facts",
					rows: [
						...memberRows(facts),
						[facts.dateHasPassed ? "Access ended" : "Access ends", facts.date],
					],
				},
				accountsPage,
				OWNER_FOOTER,
			]);
		case "ended":
			return message(`Membership ended on ${site}: ${subjectName}`, [
				{
					kind: "p",
					text: [
						"The membership of ",
						v(name),
						facts.endReason === "unpaid"
							? " has ended because the renewal was not paid."
							: facts.endReason === "paused"
								? " has been paused."
								: " has ended.",
						" Their access stopped on ",
						v(facts.date),
						".",
					],
				},
				{
					kind: "facts",
					rows: [...memberRows(facts), ["Access ended", facts.date]],
				},
				accountsPage,
				OWNER_FOOTER,
			]);
		case "renewal_paid":
			return message(`Renewal paid on ${site}: ${subjectName}`, [
				{
					kind: "p",
					text: [v(name), " has paid their renewal."],
				},
				{
					kind: "facts",
					rows: [...memberRows(facts), ["Next payment", facts.date]],
				},
				accountsPage,
				OWNER_FOOTER,
			]);
	}
}

export function buildMembershipEmail(
	audience: MembershipEmailAudience,
	event: MembershipEmailEvent,
	facts: MembershipEmailFacts,
): MembershipEmailMessage {
	return audience === "member" ? memberEmail(event, facts) : ownerEmail(event, facts);
}
