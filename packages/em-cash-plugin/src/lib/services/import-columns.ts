import {
	IMPORT_FILE_EMPTY,
	IMPORT_FILE_MAX_BYTES,
	IMPORT_MAX_LEVELS,
	fileTooLargeMessage,
	parseRcpExport,
	RCP_EXPORT_FORMAT,
	RCP_EXPORT_VERSION,
	STRIPE_CUSTOMER_ID_PATTERN,
	STRIPE_SUBSCRIPTION_ID_PATTERN,
	validateRcpExport,
	type RcpExport,
} from "./import-format.js";

export const CSV_IMPORT_COLUMNS = [
	{ key: "id", label: "Source membership ID", required: true },
	{ key: "email", label: "Sign-in email", required: true },
	{ key: "levelId", label: "Source plan", required: true },
	{ key: "status", label: "Membership status", required: true },
	{ key: "expirationDate", label: "Access expiry", required: false },
	{ key: "gateway", label: "Billing gateway", required: false },
	{ key: "gatewayCustomerId", label: "Stripe customer ID", required: false },
	{ key: "gatewaySubscriptionId", label: "Stripe subscription ID", required: false },
	{ key: "currency", label: "Currency", required: false },
	{ key: "autoRenew", label: "Auto-renew flag", required: false },
	{ key: "disabled", label: "Disabled flag", required: false },
] as const;

interface SourceRow {
	sourceId: string;
	invalid: boolean;
	expiryKnown: boolean;
}

type RehearsalSource =
	| { ok: true; file: RcpExport; rows: SourceRow[]; columns: Record<string, string> | null }
	| { ok: false; error: string };

/** CSV records, in order. Quoted commas, doubled quotes and multiline values are accepted. */
export function readCsv(input: string, maxRows: number): string[][] | null {
	const plainField = /[^",\r\n]*/y;
	const records: string[][] = [];
	let row: string[] = [];
	let position = 0;
	while (position < input.length) {
		if (input[position] === '"') {
			const start = position + 1;
			let end = input.indexOf('"', start);
			while (end >= 0 && input[end + 1] === '"') end = input.indexOf('"', end + 2);
			if (end < 0) return null;
			row.push(input.slice(start, end).replace(/""/g, '"').trim());
			position = end + 1;
		} else {
			plainField.lastIndex = position;
			row.push(plainField.exec(input)![0].trim());
			position = plainField.lastIndex;
		}
		const delimiter = input[position++];
		if (delimiter === ",") {
			if (position < input.length) continue;
			row.push("");
		} else if (delimiter === "\r") {
			if (input[position] === "\n") position += 1;
		} else if (delimiter !== "\n" && delimiter !== undefined) return null;
		if (row.length !== 1 || row[0] !== "") records.push(row);
		if (records.length > maxRows + 1) break;
		row = [];
	}
	return records;
}

function expiryFromCell(value: string): string | null {
	const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(value);
	if (!dateOnly && !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/.test(value)) return null;
	const date = new Date(dateOnly ? `${value}T23:59:59.999Z` : value);
	if (!Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== value.slice(0, 10)) return null;
	return date.toISOString();
}

function flag(value: string): boolean | null {
	if (["yes", "true", "1"].includes(value)) return true;
	if (["no", "false", "0"].includes(value)) return false;
	return null;
}

export function readRehearsalSource(input: {
	text: unknown;
	format?: unknown;
	values?: Record<string, unknown>;
	maxRows: number;
}): RehearsalSource {
	if (input.format !== "csv") {
		const parsed = parseRcpExport(input.text, { reviewDuplicateMemberships: true });
		if (!parsed.ok) return parsed;
		const noEndRows = new Set(parsed.explicitNoEndRows);
		return {
			...parsed,
			columns: null,
			rows: parsed.file.memberships.map((row, index) => ({
				sourceId: String(row.id), invalid: false, expiryKnown: row.expirationDate !== null || noEndRows.has(index),
			})),
		};
	}

	const { text, maxRows } = input;
	if (typeof text !== "string" || !text.trim()) return { ok: false, error: IMPORT_FILE_EMPTY };
	const bytes = text.length > IMPORT_FILE_MAX_BYTES ? text.length : new TextEncoder().encode(text).byteLength;
	if (bytes > IMPORT_FILE_MAX_BYTES) return { ok: false, error: fileTooLargeMessage(bytes) };
	const [header, ...records] = readCsv(text.replace(/^\uFEFF/, ""), maxRows) ?? [];
	if (!header?.length || !records.length || header.some((name) => !name || name.length > 120) ||
		new Set(header).size !== header.length) {
		return { ok: false, error: "Use a comma-separated CSV with unique, nonblank header names and at least one data row. Check the file’s quoting." };
	}
	if (records.length > maxRows) {
		return { ok: false, error: `The rehearsal takes up to ${maxRows.toLocaleString("en-US")} rows per file. Split the export and upload each part separately.` };
	}

	const columns: Record<string, string> = {};
	const indexes: Record<string, number> = {};
	const used = new Set<number>();
	for (const { key, label, required } of CSV_IMPORT_COLUMNS) {
		const selected = input.values?.[`column_${key}`];
		if ((selected == null || selected === "") && !required) continue;
		const index = typeof selected === "string" ? header.indexOf(selected.trim()) : -1;
		if (index < 0 || used.has(index)) {
			return { ok: false, error: `Map “${label}” to its own exact CSV header.` };
		}
		columns[key] = header[index]!;
		indexes[key] = index;
		used.add(index);
	}

	const levels = new Map<string, number>();
	const rows: SourceRow[] = [];
	const memberships = records.map((cells, index) => {
		const cell = (key: string) => cells[indexes[key] ?? -1] ?? "";
		const sourceId = cell("id");
		const plan = cell("levelId");
		if (plan && plan.length <= 120 && !levels.has(plan)) levels.set(plan, levels.size + 1);
		const status = cell("status").toLowerCase().replace(/^canceled$/, "cancelled");
		const expiry = cell("expirationDate");
		const expirationDate = expiryFromCell(expiry);
		const customerId = cell("gatewayCustomerId");
		const subscriptionId = cell("gatewaySubscriptionId");
		const validCustomer = STRIPE_CUSTOMER_ID_PATTERN.test(customerId);
		const validSubscription = STRIPE_SUBSCRIPTION_ID_PATTERN.test(subscriptionId);
		const currency = cell("currency").toUpperCase();
		const validCurrency = /^[A-Z]{3}$/.test(currency);
		const autoRenew = flag(cell("autoRenew").toLowerCase());
		const disabled = flag(cell("disabled").toLowerCase());
		const noEnd = expiry.toLowerCase() === "none";
		const invalid = cells.length !== header.length || !sourceId || sourceId.length > 120 || !levels.has(plan) ||
			!status || status.length > 32 || Boolean(expiry && !noEnd && !expirationDate) ||
			Boolean(customerId && !validCustomer) || Boolean(subscriptionId && !validSubscription) ||
			Boolean(currency && !validCurrency) || Boolean(cell("disabled") && disabled === null) ||
			Boolean(cell("autoRenew") && autoRenew === null) || cell("gateway").length > 64 ||
			cell("email").length > 320;
		rows.push({ sourceId: sourceId.slice(0, 120), invalid, expiryKnown: noEnd || expirationDate !== null });
		return {
			id: index + 1,
			levelId: levels.get(plan) ?? 0,
			status: status.slice(0, 32),
			email: cell("email").slice(0, 320) || null,
			currency: validCurrency ? currency : null,
			expirationDate,
			disabled,
			autoRenew,
			gateway: cell("gateway").slice(0, 64).toLowerCase() || null,
			gatewayCustomerId: validCustomer ? customerId : null,
			gatewaySubscriptionId: validSubscription ? subscriptionId : null,
		};
	});
	if (levels.size > IMPORT_MAX_LEVELS) {
		return { ok: false, error: `The CSV contains more than ${IMPORT_MAX_LEVELS} different plans. Split it by plan and upload each part separately.` };
	}
	const file = validateRcpExport({
		format: RCP_EXPORT_FORMAT,
		version: RCP_EXPORT_VERSION,
		source: {},
		levels: [...levels].map(([name, id]) => ({ name, id })),
		memberships,
		counts: { levels: levels.size, memberships: memberships.length },
	});
	if (!file.ok) return file;
	return { ...file, rows, columns };
}
