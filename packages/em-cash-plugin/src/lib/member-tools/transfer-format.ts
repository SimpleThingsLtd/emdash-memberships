export const memberColumns = [
	"record_type", "record_id", "member_id", "email", "plan", "status", "source", "starts_at", "ends_at",
	"stripe_customer_id", "stripe_subscription_id", "price", "currency", "interval",
	"content_id", "scope_type", "scope_key", "wallet", "access_type", "profile", "newsletter", "membership_offers",
	"team_id", "team_seats", "team_kind", "team_role", "gift_kind", "gift_state", "gift_buyer_email", "gift_recipient_mode", "grant_kind", "grant_reason", "grant_actor", "confirmed_joined_at",
] as const;
export type MemberColumn = typeof memberColumns[number];
export type MemberRow = Partial<Record<MemberColumn, string | number | null>>;
export type TransferRow = Record<string, unknown>;

// Quotes delimit CSV fields but do not stop spreadsheet applications evaluating them.
function needsPrefix(text: string) {
	return /^[\s\uFEFF]*[=+@\-＝＋＠－]|^[\t\r\n']/.test(text);
}

export function csvCell(value: unknown): string {
	const text = value == null ? "" : typeof value === "object" ? JSON.stringify(value) : String(value);
	const safe = needsPrefix(text) ? "'" + text : text;
	return '"' + safe.replaceAll('"', '""') + '"';
}

export function memberCsvRow(row: MemberRow) {
	return memberColumns.map((key) => csvCell(row[key])).join(",") + "\r\n";
}

export const paidMemberColumns = ["email", "created_at", "paid", "plans", "entitlements", "early_member",
	"subscription_status", "stripe_customer_id", "access", "profile"] as const;
export type PaidMemberRow = Record<typeof paidMemberColumns[number], string | boolean | null>;

export function paidMemberCsvRow(row: PaidMemberRow) {
	return paidMemberColumns.map(key => csvCell(row[key])).join(",") + "\r\n";
}
