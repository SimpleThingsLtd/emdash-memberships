import type { EditorProtection, EmCashConfig } from "../types.js";

type Coverage = EditorProtection["coverage"];
type Profile = EmCashConfig["editorCoverage"];

export function protectionPreviewNote(profile: Profile, collection: string): string {
	if (profile === "demo" && collection === "pages") {
		return "Plugin preview only. With legacy pricing, M Pass redirects readers to membership and omits the page body. An explicit locked view uses the configured teaser or destination.";
	}
	if (profile === "demo" && collection === "videos") {
		return "Plugin preview only. The M Pass video detail redirects readers without access and omits the class title, introduction and player. The video listing has its own membership check.";
	}
	return "The preview shows the plugin decision for the saved entry. The theme controls the response, including any public metadata.";
}

export async function protectionCoverage(profile: Profile, collection: string): Promise<Coverage> {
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
	coverage.push(await searchIndexCoverage(collection));
	coverage.push({
		surface: "Other routes, feeds and search providers",
		evidence: "Unknown",
		detail: "Theme declarations describe the configured templates. This panel does not request or audit routes, third-party themes, public exports, external indexes or cached copies.",
	});
	return coverage;
}

async function searchIndexCoverage(collection: string): Promise<Coverage[number]> {
	const surface = "EmDash search index / _emdash/api/search";
	try {
		const { getDb } = await import("emdash/runtime");
		const db = await getDb();
		const index = `_emdash_fts_${collection}`;
		const [flags, tables] = await Promise.all([
			db.selectFrom("_emdash_fields as f")
				.innerJoin("_emdash_collections as c", "c.id", "f.collection_id")
				.select("f.slug").where("c.slug", "=", collection).where("f.searchable", "=", 1)
				.execute(),
			db.introspection.getTables(),
		]);
		const indexed = tables.find((table) => table.name === index)?.columns
			.map((field) => field.name).filter((name) => name !== "id" && name !== "locale").sort() ?? [];
		const configured = flags.map((field) => field.slug).sort();
		return {
			surface,
			evidence: "Measured",
			detail: `Database index fields: ${indexed.join(", ") || "none"}. Searchable field flags: ${configured.join(", ") || "none"}. Public search can return indexed fields. This checks database schema and flags only. Use em-cash-protected-search with a reviewed allowlist to remove private fields.`,
		};
	} catch {
		return { surface, evidence: "Unknown", detail: "The database index could not be inspected. Check the live index and searchable field settings." };
	}
}
