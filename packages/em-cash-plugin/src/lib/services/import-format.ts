import { z } from "zod";

/*
 * The Restrict Content Pro export file, as EmDash Memberships reads it.
 *
 * The contract is `tools/rcp-export/FORMAT.md`. The site owner supplies the
 * file, but everything in it is treated as untrusted input: every type,
 * length and pattern is checked, sizes are capped, unknown fields are
 * dropped, and an unknown `format` or `version` is refused. Error messages
 * name a position in the file (such as `memberships[3].email`), never a
 * value from it, so no member's address ends up in a message.
 */

export const RCP_EXPORT_FORMAT = "em-cash.rcp-export";
export const RCP_EXPORT_VERSION = 1;

/**
 * The largest file the importer accepts, in bytes of UTF-8. The file is
 * pasted into a text area and travels inside the admin route's JSON body,
 * where escaping can grow it by a quarter or more. 4 MiB keeps that body
 * well under EmDash's 8 MiB plugin request ceiling.
 */
export const IMPORT_FILE_MAX_BYTES = 4 * 1024 * 1024;
/**
 * Memberships in one file, of every status. A guard on parsing work only:
 * the 4 MiB limit binds first, at roughly 8,000 memberships as the exporter
 * writes them (about 500 bytes each). How many of them may be imported is
 * a separate, lower cap, IMPORT_MAX_IMPORTABLE in `import-jobs.ts`.
 */
export const IMPORT_MAX_MEMBERSHIPS = 20000;
/** Roughly how many memberships, as the exporter writes them, fit in the file limit. */
export const IMPORT_FILE_MEMBERSHIPS_ESTIMATE = 8000;
export const IMPORT_MAX_LEVELS = 500;
const MAX_RESTRICTED_POST_TYPES = 1000;
const MAX_RESTRICTED_ENTRIES = 20000;
const MAX_RESTRICTED_TERMS = 5000;
const MAX_STATUS_KEYS = 20;

/** A Stripe subscription ID: `sub_` and letters or digits. */
export const STRIPE_SUBSCRIPTION_ID_PATTERN = /^sub_[A-Za-z0-9]{3,250}$/;
/** A Stripe customer ID: `cus_` and letters or digits. */
export const STRIPE_CUSTOMER_ID_PATTERN = /^cus_[A-Za-z0-9]{3,250}$/;

/**
 * Gateways whose IDs are Stripe's. Restrict Content Pro's older Stripe
 * Checkout gateway stored the same `cus_`/`sub_` IDs as its Stripe gateway.
 */
export const STRIPE_GATEWAYS: ReadonlySet<string> = new Set(["stripe", "stripe_checkout"]);

/** The exporter writes `YYYY-MM-DDTHH:MM:SSZ`. Fractions of a second are allowed. */
const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?Z$/;
/** An amount as stored: digits, an optional sign and decimals. Never a number. */
const DECIMAL_PATTERN = /^-?\d{1,12}(?:\.\d{1,6})?$/;
/** Printable ASCII with no spaces, for gateway IDs that are not Stripe's. */
const GATEWAY_ID_PATTERN = /^[\x21-\x7e]{1,255}$/;
const CURRENCY_PATTERN = /^[A-Z]{3}$/;
/** WordPress post type, taxonomy and slug characters. */
const SLUG_PATTERN = /^[a-z0-9_%.-]{1,200}$/i;

const id = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

/** `null`, a missing field and (for strings) `""` all mean "unknown". */
function nullable<T extends z.ZodTypeAny>(schema: T) {
	return schema.nullish().transform((value) => (value === undefined ? null : value));
}

const isoDate = z
	.string()
	.max(40)
	.regex(ISO_DATE_PATTERN)
	.refine((value) => Number.isFinite(Date.parse(value)));
const decimal = z.string().max(24).regex(DECIMAL_PATTERN);
const text = (max: number) => z.string().max(max);
/** A gateway ID. Restrict Content Pro stores `""` for none. */
const gatewayId = z
	.string()
	.max(255)
	.nullish()
	.transform((value) => (value === undefined || value === "" ? null : value))
	.refine((value) => value === null || GATEWAY_ID_PATTERN.test(value));

const levelSchema = z.object({
	id,
	name: nullable(text(200)),
	status: nullable(text(32)),
	price: nullable(decimal),
	fee: nullable(decimal),
	duration: nullable(count),
	durationUnit: nullable(text(16)),
	trialDuration: nullable(count),
	trialDurationUnit: nullable(text(16)),
	maximumRenewals: nullable(count),
	accessLevel: nullable(z.number().int().min(-1000).max(1000)),
	role: nullable(text(100)),
});

const restrictionAccess = {
	levels: nullable(
		z.union([z.array(id).max(IMPORT_MAX_LEVELS), z.literal("any"), z.literal("any-paid")]),
	),
	accessLevel: nullable(z.number().int().min(-1000).max(1000)),
	userLevels: nullable(z.array(text(100)).max(100)),
	paidOnly: nullable(z.boolean()),
};

const restrictionsSchema = z.object({
	postTypes: nullable(
		z
			.array(z.object({ postType: z.string().regex(SLUG_PATTERN), ...restrictionAccess }))
			.max(MAX_RESTRICTED_POST_TYPES),
	),
	entries: nullable(
		z
			.array(
				z.object({
					postType: z.string().regex(SLUG_PATTERN),
					postId: nullable(id),
					slug: nullable(z.string().regex(SLUG_PATTERN)),
					...restrictionAccess,
				}),
			)
			.max(MAX_RESTRICTED_ENTRIES),
	),
	terms: nullable(
		z
			.array(
				z.object({
					taxonomy: z.string().regex(SLUG_PATTERN),
					termId: nullable(id),
					slug: nullable(z.string().regex(SLUG_PATTERN)),
					...restrictionAccess,
				}),
			)
			.max(MAX_RESTRICTED_TERMS),
	),
});

const membershipSchema = z
	.object({
		id,
		customerId: nullable(id),
		email: nullable(text(320)),
		levelId: id,
		status: text(32),
		disabled: nullable(z.boolean()),
		currency: nullable(z.string().regex(CURRENCY_PATTERN)),
		initialAmount: nullable(decimal),
		recurringAmount: nullable(decimal),
		autoRenew: nullable(z.boolean()),
		createdDate: nullable(isoDate),
		activatedDate: nullable(isoDate),
		renewedDate: nullable(isoDate),
		cancellationDate: nullable(isoDate),
		expirationDate: nullable(isoDate),
		timesBilled: nullable(count),
		gateway: nullable(text(64)),
		gatewayCustomerId: gatewayId,
		gatewaySubscriptionId: gatewayId,
	})
	.superRefine((membership, context) => {
		// A Stripe ID must look like one: on a Stripe gateway always, and on
		// any gateway when it claims to be one by its prefix.
		const stripeGateway = STRIPE_GATEWAYS.has(membership.gateway ?? "");
		const subscription = membership.gatewaySubscriptionId;
		const customer = membership.gatewayCustomerId;
		if (
			subscription !== null &&
			(stripeGateway || subscription.startsWith("sub_")) &&
			!STRIPE_SUBSCRIPTION_ID_PATTERN.test(subscription)
		) {
			context.addIssue({ code: "custom", path: ["gatewaySubscriptionId"], message: "invalid" });
		}
		if (
			customer !== null &&
			(stripeGateway || customer.startsWith("cus_")) &&
			!STRIPE_CUSTOMER_ID_PATTERN.test(customer)
		) {
			context.addIssue({ code: "custom", path: ["gatewayCustomerId"], message: "invalid" });
		}
	});

const fileSchema = z.object({
	format: z.literal(RCP_EXPORT_FORMAT),
	version: z.literal(RCP_EXPORT_VERSION),
	exportedAt: nullable(isoDate),
	source: z.object({
		plugin: nullable(text(64)),
		pluginVersion: nullable(text(32)),
		wordpressVersion: nullable(text(32)),
		siteUrl: nullable(text(2048)),
		currency: nullable(z.string().regex(CURRENCY_PATTERN)),
	}),
	settings: nullable(
		z.object({
			redirectUrl: nullable(text(2048)),
			registrationUrl: nullable(text(2048)),
			termsUrl: nullable(text(2048)),
			autoRenew: nullable(z.enum(["always", "never", "choice"])),
		}),
	),
	levels: z.array(levelSchema).max(IMPORT_MAX_LEVELS),
	restrictions: nullable(restrictionsSchema),
	memberships: z.array(membershipSchema).max(IMPORT_MAX_MEMBERSHIPS),
	counts: z.object({
		levels: count,
		memberships: count,
		membershipsByStatus: nullable(
			z
				.record(z.string().max(32), count)
				.refine((value) => Object.keys(value).length <= MAX_STATUS_KEYS),
		),
		membershipsWithoutEmail: nullable(count),
		entriesWithRestrictShortcode: nullable(count),
	}),
});

export type RcpExport = z.output<typeof fileSchema>;
export type RcpLevel = RcpExport["levels"][number];
export type RcpMembership = RcpExport["memberships"][number];
export type RcpRestrictions = NonNullable<RcpExport["restrictions"]>;

export type ParseExportResult = { ok: true; file: RcpExport; explicitNoEndRows?: number[] } | { ok: false; error: string };

export const IMPORT_FILE_EMPTY = "Paste the contents of the export file.";
export const IMPORT_FILE_NOT_JSON =
	"That is not the export file. Paste the whole file exactly as it was downloaded.";
export const IMPORT_FILE_WRONG_FORMAT =
	"That file is not an export from the Restrict Content Pro exporter for EmDash Memberships.";
export const IMPORT_FILE_COUNTS_MISMATCH =
	"The file's totals do not match what it contains, so it may have been cut short. Export it again.";
export const IMPORT_FILE_DUPLICATE_IDS =
	"The file lists the same membership or level twice. Export it again.";

function describeBytes(bytes: number): string {
	return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function fileTooLargeMessage(bytes: number): string {
	return `The file is ${describeBytes(bytes)}. The largest file the importer accepts is ${describeBytes(IMPORT_FILE_MAX_BYTES)} (roughly ${IMPORT_FILE_MEMBERSHIPS_ESTIMATE.toLocaleString("en-US")} memberships of any status).`;
}

/** A path into the file such as `memberships[3].email`, with no value from it. */
function describePath(path: ReadonlyArray<PropertyKey>): string {
	let described = "";
	for (const part of path) {
		if (typeof part === "number") described += `[${part}]`;
		else described += described ? `.${String(part)}` : String(part);
	}
	return described || "the file";
}

/**
 * Reads the pasted export file. Returns the file with unknown fields
 * dropped and every missing optional field as `null`, or a message for the
 * owner that names a position in the file and never a value from it.
 */
export function parseRcpExport(input: unknown, options?: { reviewDuplicateMemberships: boolean }): ParseExportResult {
	if (typeof input !== "string" || !input.trim()) {
		return { ok: false, error: IMPORT_FILE_EMPTY };
	}
	// A string's UTF-8 size is at least its length, so a long one is refused
	// before it is encoded.
	if (input.length > IMPORT_FILE_MAX_BYTES) {
		return { ok: false, error: fileTooLargeMessage(input.length) };
	}
	const bytes = new TextEncoder().encode(input).byteLength;
	if (bytes > IMPORT_FILE_MAX_BYTES) {
		return { ok: false, error: fileTooLargeMessage(bytes) };
	}

	let raw: unknown;
	try {
		raw = JSON.parse(input);
	} catch {
		return { ok: false, error: IMPORT_FILE_NOT_JSON };
	}
	return validateRcpExport(raw, options);
}

/** Validates native JSON and records normalized from explicitly mapped CSV columns. */
export function validateRcpExport(raw: unknown, options?: { reviewDuplicateMemberships: boolean }): ParseExportResult {
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
		return { ok: false, error: IMPORT_FILE_NOT_JSON };
	}
	const top = raw as Record<string, unknown>;
	if (top.format !== RCP_EXPORT_FORMAT) {
		return { ok: false, error: IMPORT_FILE_WRONG_FORMAT };
	}
	if (top.version !== RCP_EXPORT_VERSION) {
		const version =
			typeof top.version === "number" && Number.isInteger(top.version) && Math.abs(top.version) < 1e6
				? ` ${top.version}`
				: "";
		return {
			ok: false,
			error: `The file uses export format version${version}, which this version of EmDash Memberships does not know. It reads version ${RCP_EXPORT_VERSION}.`,
		};
	}
	if (Array.isArray(top.memberships) && top.memberships.length > IMPORT_MAX_MEMBERSHIPS) {
		return {
			ok: false,
			error: `The file has ${top.memberships.length.toLocaleString("en-US")} memberships. The importer takes at most ${IMPORT_MAX_MEMBERSHIPS.toLocaleString("en-US")} in one file.`,
		};
	}

	const parsed = fileSchema.safeParse(raw);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		return {
			ok: false,
			error: `The file is not in the expected shape: ${describePath(issue?.path ?? [])} is not valid.`,
		};
	}
	const file = parsed.data;
	if (
		file.counts.levels !== file.levels.length ||
		file.counts.memberships !== file.memberships.length
	) {
		return { ok: false, error: IMPORT_FILE_COUNTS_MISMATCH };
	}
	if (
		new Set(file.levels.map((level) => level.id)).size !== file.levels.length ||
		(!options?.reviewDuplicateMemberships &&
			new Set(file.memberships.map((membership) => membership.id)).size !== file.memberships.length)
	) {
		return { ok: false, error: IMPORT_FILE_DUPLICATE_IDS };
	}
	const explicitNoEndRows = options?.reviewDuplicateMemberships
		? (top.memberships as Array<{ expirationDate?: string | null }>).flatMap((row, index) => row.expirationDate === null ? [index] : [])
		: undefined;
	return { ok: true, file, ...(explicitNoEndRows ? { explicitNoEndRows } : {}) };
}

/** A level's price as a number, or null when the file does not say. */
export function decimalValue(value: string | null): number | null {
	if (value === null) return null;
	const parsed = Number(value);
	return Number.isFinite(parsed) ? parsed : null;
}
