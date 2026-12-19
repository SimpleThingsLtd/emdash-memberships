import type { RuleRecord } from "../types.js";

/** The CMS creates one content table per collection. Callers validate its slug before this lookup. */
async function collectionEntries(collection: string) {
	const { getDb } = await import("emdash/runtime");
	type Entry = { id: string; slug: string; translation_group: string; deleted_at: string | null };
	const db = (await getDb()).withTables<Record<`ec_${string}`, Entry>>();
	return { db, table: db.dynamic.table(`ec_${collection}` as const).as("entry") };
}

/** Existing editor integrations send only the slug. Multiple distinct entries can share it across locales. */
export async function entryIdsForSlug(collection: string, slug: string): Promise<string[]> {
	const { db, table } = await collectionEntries(collection);
	const rows = await db.selectFrom(table).select("entry.id").where("entry.slug", "=", slug)
		.where("entry.deleted_at", "is", null).limit(2).execute();
	return rows.map((row) => row.id);
}

/** Check a feed in batches, including assignments shared across translations with different public slugs. */
export async function protectedTermSlugs(collection: string, slugs: string[], rules: RuleRecord[]): Promise<Set<string>> {
	const { db, table } = await collectionEntries(collection);
	const protectedTerms = new Set(rules.map((rule) => rule.scopeType === "term" ? rule.scopeKey : `${rule.scopeType}/${rule.scopeKey}`));
	const protectedSlugs = new Set<string>();
	for (let offset = 0; offset < slugs.length; offset += 50) {
		const rows = await db.selectFrom(table)
			.innerJoin("content_taxonomies as a", "a.entry_id", "entry.translation_group")
			.innerJoin("taxonomies as t", "t.translation_group", "a.taxonomy_id")
			.select(["entry.slug as slug", "a.taxonomy_id as termId", "t.name as taxonomy"])
			.distinct().where("a.collection", "=", collection)
			.where("entry.slug", "in", slugs.slice(offset, offset + 50))
			.where("entry.deleted_at", "is", null).execute();
		for (const row of rows) {
			if (protectedTerms.has(`${row.taxonomy}/${row.termId}`)) protectedSlugs.add(row.slug);
		}
	}
	return protectedSlugs;
}
