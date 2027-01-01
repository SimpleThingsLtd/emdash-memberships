import type { EditorProtection, EmCashConfig } from "../types.js";

type Coverage = EditorProtection["coverage"];
type Profile = EmCashConfig["editorCoverage"];
export type SearchSafetyWarning = EditorProtection["searchWarning"];

// The exact command a site owner runs to keep a gated collection's body out
// of the public search index (decision 17, docs/DECISIONS.md). It is the
// package's own bin, so it always resolves once the package is installed.
const PROTECTED_SEARCH_COMMAND = "npx em-cash-protected-search local";

export type SearchableFieldFlag = { slug: string; type: string };

/**
 * Every field the database currently flags searchable for a collection.
 * Fetched once and shared by `searchSafetyWarning()`/`searchSafetyDetails()`
 * and `searchIndexCoverage()`, which both used to run this same query
 * independently -- an avoidable extra round trip given D1's per-request
 * query ceiling (decision 14, docs/DECISIONS.md). The plugin has no access
 * to the site's em-cash-search.json (a project file, not plugin state, and
 * not readable from a Cloudflare Worker), so it never claims to know what
 * that file says. It only ever reports what the database shows right now.
 *
 * `null` means this could not be measured (no database access from this
 * runtime, or the collection does not exist) -- never treated as "safe" or
 * "nothing configured".
 */
async function searchableFieldFlags(collection: string): Promise<SearchableFieldFlag[] | null> {
	try {
		const { getDb } = await import("emdash/runtime");
		const db = await getDb();
		const rows = await db
			.selectFrom("_emdash_fields as f")
			.innerJoin("_emdash_collections as c", "c.id", "f.collection_id")
			.select(["f.slug", "f.type"])
			.where("c.slug", "=", collection)
			.where("f.searchable", "=", 1)
			.execute();
		return rows as SearchableFieldFlag[];
	} catch {
		return null;
	}
}

function warningFromFields(collection: string, fields: SearchableFieldFlag[] | null): SearchSafetyWarning {
	if (fields === null) return "unknown";
	const bodyFields = fields.filter((field) => field.type === "portableText").map((field) => field.slug).sort();
	if (bodyFields.length === 0) return null;
	const fieldList = bodyFields.join(", ");
	return {
		collection,
		fields: bodyFields,
		command: PROTECTED_SEARCH_COMMAND,
		message: `"${collection}" has a Portable Text field (${fieldList}) still marked searchable in the database, so a reader's search can return its body as a snippet even though this collection can be gated. List "${collection}" in em-cash-search.json (if it is not there yet) and run \`${PROTECTED_SEARCH_COMMAND}\` to remove it from the index.`,
	};
}

/**
 * A blocking-style warning for a collection whose Portable Text body is
 * still searchable while it can be gated. `null` when every body field is
 * already out of the index -- the plugin never claims an unmeasured
 * collection is safe, and it never reads or writes em-cash-search.json
 * itself. `"unknown"` when the database could not be inspected from this
 * runtime; a caller showing this as a banner must render that distinctly
 * from "nothing unsafe found" (see admin.tsx).
 */
export async function searchSafetyWarning(collection: string): Promise<SearchSafetyWarning> {
	return warningFromFields(collection, await searchableFieldFlags(collection));
}

/**
 * `searchSafetyWarning()` plus the field list it had to fetch to compute
 * it, so a caller that also needs `searchIndexCoverage()`'s "configured
 * searchable fields" list (`editorProtection()`) can pass that list along
 * instead of triggering a second, near-identical query.
 */
export async function searchSafetyDetails(collection: string): Promise<{ warning: SearchSafetyWarning; fields: SearchableFieldFlag[] | null }> {
	const fields = await searchableFieldFlags(collection);
	return { warning: warningFromFields(collection, fields), fields };
}

export function protectionPreviewNote(profile: Profile, collection: string): string {
	if (profile === "demo" && collection === "pages") {
		return "Plugin preview only. With legacy pricing, M Pass redirects readers to membership and omits the page body. An explicit locked view uses the configured teaser or destination.";
	}
	if (profile === "demo" && collection === "videos") {
		return "Plugin preview only. The M Pass video detail redirects readers without access and omits the class title, introduction and player. The video listing has its own membership check.";
	}
	return "The preview shows the plugin decision for the saved entry. The theme controls the response, including any public metadata.";
}

export async function protectionCoverage(
	profile: Profile,
	collection: string,
	warning?: SearchSafetyWarning,
	fields?: SearchableFieldFlag[] | null,
): Promise<Coverage> {
	const coverage: Coverage = [];
	const theme = profile === "demo" ? "M Pass demo" : "Field Notes product site";
	const declared = (surface: string, detail: string) =>
		coverage.push({ surface, evidence: "Declared", detail: `${theme} config. ${detail}` });

	if (profile && collection === "posts") {
		declared("/posts/[slug]", "The article template consults the gate before serving a full body or teaser. The title and editor-written excerpt remain public.");
		if (profile === "demo") {
			declared("/search and article listings", "Public titles and editor-written excerpts. These templates use those fields and omit the article body.");
			declared("/rss.xml", "Public titles and links. The feed omits descriptions and bodies for protected posts, including in requests from members.");
		} else {
			declared("Search and RSS routes", "Field Notes declares no separate theme search page or RSS feed. EmDash search has its own index.");
		}
	} else if (profile === "demo" && collection === "pages") {
		declared("/pages/[slug]", "The page template checks entry access, renders the configured locked view and redirects legacy pricing refusals to membership.");
	} else if (profile === "demo" && collection === "videos") {
		declared("/videos and /videos/[slug]", "The list requires a covering membership. The detail template checks entry access before sending the class title, introduction or player.");
	} else if (profile === "field-notes" && (collection === "pages" || collection === "tutorial_steps")) {
		declared(collection === "pages" ? "/" : "/tutorial", "Marketing and tutorial copy deliberately remain public. These routes do not consult entry protection.");
	}
	const resolvedFields = fields === undefined ? await searchableFieldFlags(collection) : fields;
	const resolvedWarning = warning === undefined ? warningFromFields(collection, resolvedFields) : warning;
	coverage.push(await searchIndexCoverage(collection, resolvedWarning, resolvedFields));
	coverage.push({
		surface: "Other routes, feeds and search providers",
		evidence: "Unknown",
		detail: "Theme declarations describe the configured templates. This panel does not request or audit routes, third-party themes, public exports, external indexes or cached copies.",
	});
	return coverage;
}

async function searchIndexCoverage(collection: string, warning: SearchSafetyWarning, fields: SearchableFieldFlag[] | null): Promise<Coverage[number]> {
	const surface = "EmDash search index / _emdash/api/search";
	try {
		// `fields` is null only when the field-flags query already failed for
		// this collection (see `searchableFieldFlags()`), from the same
		// database connection this still needs -- a second attempt would not
		// succeed either, so this is treated the same as the catch below.
		if (fields === null) throw new Error("search field flags are unknown");
		const { getDb } = await import("emdash/runtime");
		const db = await getDb();
		const index = `_emdash_fts_${collection}`;
		const tables = await db.introspection.getTables();
		const indexed = tables.find((table) => table.name === index)?.columns
			.map((field) => field.name).filter((name) => name !== "id" && name !== "locale").sort() ?? [];
		const configured = fields.map((field) => field.slug).sort();
		const base = `Database index fields: ${indexed.join(", ") || "none"}. Searchable field flags: ${configured.join(", ") || "none"}. Public search can return indexed fields. This checks database schema and flags only.`;
		return {
			surface,
			evidence: "Measured",
			detail: warning && warning !== "unknown" ? `${base} ${warning.message}` : `${base} Use em-cash-protected-search with a reviewed allowlist to remove private fields.`,
		};
	} catch {
		return { surface, evidence: "Unknown", detail: "The database index could not be inspected. Check the live index and searchable field settings." };
	}
}
