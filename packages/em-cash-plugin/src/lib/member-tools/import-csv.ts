import { PluginRouteError } from "emdash";
import { normalizeEmail } from "../email.js";
import { readCsv } from "../services/import-columns.js";
import { STRIPE_CUSTOMER_ID_PATTERN, STRIPE_SUBSCRIPTION_ID_PATTERN } from "../services/import-format.js";
import type { Question } from "./profile.js";

const aliases = {
	email: ["email", "email_address", "e_mail", "subscriber_email", "member_email"],
	plan: ["plan", "plan_id", "membership", "membership_level", "level"],
	id: ["record_id", "external_id", "membership_id", "id"],
	start: ["starts_at", "start_date", "created_at", "joined_at", "created"],
	confirmedJoin: ["confirmed_joined_at"],
	end: ["ends_at", "end_date", "expires_at", "expiry", "expires", "expiration_date"],
	customer: ["stripe_customer_id", "customer_id", "stripe_customer"],
	subscription: ["stripe_subscription_id", "subscription_id"],
	status: ["status", "subscription_status", "member_status"],
	source: ["source"], kind: ["record_type"], tier: ["tier", "paid", "complimentary", "comp"],
	newsletter: ["newsletter", "subscribed_to_emails", "email_subscribed", "newsletter_status"],
	offers: ["membership_offers"],
	teamSeats: ["team_seats"],
	giftKind: ["gift_kind"],
	grantKind: ["grant_kind"],
	grantReason: ["grant_reason"],
	profile: ["profile"],
};
export function inputError(message: string): never { throw new PluginRouteError("INVALID_INPUT", message, 400); }

function dateCell(value: string, end: boolean) {
	if (!value) return null;
	if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z)?$/.test(value)) inputError("Use a UTC date or ISO timestamp.");
	const date = new Date(value.length === 10 ? value + (end ? "T23:59:59.999Z" : "T00:00:00Z") : value);
	if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) inputError("Invalid calendar date.");
	return date.toISOString();
}

export function parseMemberCsv(csv: string, questions: Question[]) {
	const [head, ...rows] = readCsv(csv.replace(/^\uFEFF/, ""), 2000) ?? [];
	if (!head || !rows.length || rows.length > 2000) inputError("Use a quoted CSV with a header and 1–2,000 data rows.");
	const headers = head.map((s) => s.trim().toLowerCase().replace(/[ -]+/g, "_"));
	if (new Set(headers).size !== headers.length || headers.some((h) => !h || h.length > 120)) inputError("Use unique, nonempty headers.");
	const indices = Object.fromEntries(Object.entries(aliases).map(([field, names]) => {
		const matches = headers.flatMap((h, i) => names.includes(h) ? [i] : []);
		if (matches.length > 1) inputError("Multiple headers identify " + field + ".");
		return [field, matches[0] ?? -1];
	}));
	if (indices.email === -1) inputError("An email column is required.");
	const portable = headers.includes("record_type") && headers.includes("record_id");
	const fieldColumns = questions.map((field) => ({ field, index: headers.indexOf("profile_" + field.key) >= 0
		? headers.indexOf("profile_" + field.key) : !Object.hasOwn(aliases, field.key) ? headers.indexOf(field.key) : -1 }));
	const parsed = rows.map((raw, index) => {
		const line = index + 2;
		try {
			if (raw.length !== headers.length) inputError("The row has a different number of cells from the header.");
			const cells = raw.map((v) => portable && /^'['\s=+@\-＝＋＠－]/.test(v) ? v.slice(1) : v);
			const cell = (name: keyof typeof aliases) => cells[indices[name]!] ?? "";
			const kind = cell("kind");
			if (kind === "entitlement" && cell("giftKind")) {
				return { line, ignored: "Restore gift or founding entitlement and redemption state from the original database backup." };
			}
			if (kind === "team_seat" || ((kind === "subscription" || kind === "entitlement") && cell("teamSeats"))) {
				return { line, ignored: "Restore team billing and its seat roster together from the original database backup." };
			}
			const source = cell("source").toLowerCase(), status = cell("status").toLowerCase();
			const email = normalizeEmail(cell("email")), customer = cell("customer"), subscription = cell("subscription");
			const exportedPayment = kind === "entitlement" && (subscription || source === "stripe" || source === "x402");
			if (exportedPayment || (!email && portable && source === "x402")) {
				return { line, ignored: "Payment history is retained in the export. Stripe or the original payment database verifies access." };
			}
			if (!email) inputError("Invalid member email.");
			if (customer && !STRIPE_CUSTOMER_ID_PATTERN.test(customer)) inputError("Invalid Stripe customer ID.");
			if (subscription && (!customer || !STRIPE_SUBSCRIPTION_ID_PATTERN.test(subscription))) inputError("A subscription needs valid Stripe subscription and customer IDs.");
			if (kind && !["reader", "entitlement", "subscription"].includes(kind)) inputError("Unknown record type.");
			const startsAt = dateCell(cell("start"), false), endsAt = dateCell(cell("end"), true);
			if (startsAt && endsAt && endsAt < startsAt) inputError("The end precedes the start.");
			const plan = cell("plan");
			const grant = !subscription && kind !== "reader" && !!plan && !["free", "none"].includes(plan.toLowerCase());
			const tier = cell("tier").toLowerCase();
			if (!subscription && (["paid", "pro", "comp", "complimentary", "true", "1"].includes(tier) || ["paid", "pro", "comp", "complimentary"].includes(status)) && !grant && kind !== "reader") inputError("Map paid or complimentary access to a membership plan.");
			if (grant && (source === "stripe" || source === "x402")) inputError("Paid access needs a verified subscription or an explicit complimentary grant.");
			const grantStatus: "revoked" | "active" | "expired" = ["withdrawn", "revoked", "cancelled", "canceled"].includes(status) ? "revoked" :
				["inactive", "expired", "ended"].includes(status) ? "expired" : "active";
			if (grant && !["", "active", "paid", "complimentary", "comp", "manual", "withdrawn", "revoked", "cancelled", "canceled", "inactive", "expired", "ended"].includes(status)) inputError("Unknown grant status.");
			const answers: Record<string, unknown> = cell("profile") ? JSON.parse(cell("profile")) : {};
			if (!answers || typeof answers !== "object" || Array.isArray(answers)) inputError("Invalid profile object.");
			for (const { field, index: i } of fieldColumns) if (i >= 0 && cells[i] !== "") answers[field.key] = cells[i];
			const externalId = cell("id");
			if (externalId.length > 255) inputError("External ID is too long.");
			const withdrawn = (value: string) => ["false", "0", "no", "withdrawn", "unsubscribed"].includes(value.toLowerCase());
			const compTime = grant && cell("grantKind") === "comp_time";
			const grantReason = compTime ? cell("grantReason").trim() : "";
			if (grantReason.length > 500) inputError("The grant reason is longer than 500 characters.");
			// Older portable files use starts_at for first-seen dates, including the original import.
			const confirmedJoin = dateCell(cell("confirmedJoin"), false) ?? (!portable && !grant && !subscription ? startsAt : null);
			const row = { line, email, plan, grant, grantStatus, customer, subscription, startsAt, endsAt, confirmedJoin, externalId, portable, compTime, grantReason,
				readerRow: kind === "reader", answers, withdraw: withdrawn(cell("newsletter")), withdrawOffers: withdrawn(cell("offers")) };
			const identity = externalId ? [kind, externalId] : [email, subscription || (grant ? plan : customer), startsAt];
			return { line, row, identity: JSON.stringify(identity) };
		} catch (error) {
			return { line, error: error instanceof SyntaxError ? "Invalid profile JSON." : error instanceof Error ? error.message : "Invalid row." };
		}
	});
	const counts = new Map<string, number>();
	for (const item of parsed) if (item.identity) counts.set(item.identity, 1 + (counts.get(item.identity) ?? 0));
	return parsed.map((item) => item.identity && counts.get(item.identity)! > 1
		? { line: item.line, error: "Duplicate row identity. Give distinct grants their own external IDs." } : item);
}

export type CsvMember = NonNullable<ReturnType<typeof parseMemberCsv>[number]["row"]>;
