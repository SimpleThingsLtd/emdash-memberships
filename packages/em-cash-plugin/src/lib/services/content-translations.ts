import { isI18nEnabled } from "emdash";

import { contentIdFor } from "../content-locator.js";

// A module-level import promise, not one per call: several access checks can
// resolve this concurrently (an editor's reader-by-reader preview, several
// requests in one Worker isolate), and a module system only has to settle
// one import of the specifier once, however many callers await it together.
const emdashRuntime = import("emdash/runtime");

/**
 * Direct per-entry protection (`scopeType: "content"`) is keyed by
 * `<collection>/<slug>`, and a translated entry has its own slug and its own
 * row. Today a rule set on one translation has no effect on the others.
 *
 * This resolves the *other* content IDs that share an entry's translation
 * group, so a caller (rule resolution, entitlement matching) can fall back
 * to a sibling's direct rule when the entry being read has none of its own.
 * EmDash backfills `translation_group = id` for every row, including on a
 * site with no second locale, so an entry with no real translations always
 * has `translationGroup === entryId` and this does no work and no query.
 */
export async function translationSiblingContentIds(
	collection: string,
	entryId: string,
	translationGroup: string | null | undefined,
): Promise<string[]> {
	if (!translationGroup || translationGroup === entryId) return [];
	const { getDb } = await emdashRuntime;
	type Entry = { id: string; slug: string | null; status: string; translation_group: string | null; deleted_at: string | null };
	const db = (await getDb()).withTables<Record<`ec_${string}`, Entry>>();
	const table = db.dynamic.table(`ec_${collection}` as const).as("entry");
	const rows = await db
		.selectFrom(table)
		.select(["entry.slug as slug"])
		.where("entry.translation_group", "=", translationGroup)
		.where("entry.id", "!=", entryId)
		.where("entry.status", "=", "published")
		.where("entry.deleted_at", "is", null)
		// A translation group spans locales, not thousands of rows: EmDash's
		// own i18n config caps configured locales, so this is one bounded query.
		.limit(50)
		.execute();
	const ids = rows
		.filter((row): row is { slug: string } => typeof row.slug === "string" && row.slug.length > 0)
		.map((row) => contentIdFor(collection, row.slug));
	return [...new Set(ids)].sort();
}

/**
 * Batched counterpart to `translationSiblingContentIds`, for a page of
 * slugs in one collection rather than one entry at a time: the content IDs
 * of each slug's *other* published translations, keyed by that slug's own
 * content ID (a slug with no real translation, or that is not found, is
 * left out of the map rather than mapped to an empty list).
 *
 * Skips both queries entirely, with no DB round trip at all, when
 * `isI18nEnabled()` says this site has no second locale configured — the
 * common case. Otherwise it is at most two bounded queries, chunked at 50
 * like `RulesRepository`'s other batched lookups, however many slugs are
 * passed: one to read each slug's own translation group, and (only when at
 * least one of them is a real, multi-locale group) one more to read every
 * other published entry sharing one of those groups.
 */
export async function translationSiblingContentIdsForSlugs(
	collection: string,
	slugs: readonly string[],
): Promise<Map<string, string[]>> {
	const result = new Map<string, string[]>();
	if (!slugs.length || !isI18nEnabled()) return result;

	const { getDb } = await emdashRuntime;
	type Entry = { id: string; slug: string | null; status: string; translation_group: string | null; deleted_at: string | null };
	const db = (await getDb()).withTables<Record<`ec_${string}`, Entry>>();
	const table = db.dynamic.table(`ec_${collection}` as const).as("entry");

	type OwnRow = { id: string; slug: string; translationGroup: string };
	const own: OwnRow[] = [];
	const uniqueSlugs = [...new Set(slugs)];
	for (let offset = 0; offset < uniqueSlugs.length; offset += 50) {
		const chunk = uniqueSlugs.slice(offset, offset + 50);
		const rows = await db
			.selectFrom(table)
			.select(["entry.id as id", "entry.slug as slug", "entry.translation_group as translation_group"])
			.where("entry.slug", "in", chunk)
			.where("entry.status", "=", "published")
			.where("entry.deleted_at", "is", null)
			.limit(chunk.length)
			.execute();
		for (const row of rows) {
			// EmDash backfills translation_group = id for every row with no real
			// translation, so this is the same "no work to do" check as above.
			if (typeof row.slug === "string" && row.slug.length > 0 && row.translation_group && row.translation_group !== row.id) {
				own.push({ id: row.id, slug: row.slug, translationGroup: row.translation_group });
			}
		}
	}
	if (!own.length) return result;

	const groups = [...new Set(own.map((row) => row.translationGroup))];
	const byGroup = new Map<string, Array<{ id: string; slug: string }>>();
	for (let offset = 0; offset < groups.length; offset += 50) {
		const chunk = groups.slice(offset, offset + 50);
		const rows = await db
			.selectFrom(table)
			.select(["entry.id as id", "entry.slug as slug", "entry.translation_group as translation_group"])
			.where("entry.translation_group", "in", chunk)
			.where("entry.status", "=", "published")
			.where("entry.deleted_at", "is", null)
			// A translation group spans locales, not thousands of rows: EmDash's
			// own i18n config caps configured locales, so this stays bounded.
			.limit(chunk.length * 50)
			.execute();
		for (const row of rows) {
			if (typeof row.slug !== "string" || !row.slug.length || !row.translation_group) continue;
			const list = byGroup.get(row.translation_group) ?? [];
			list.push({ id: row.id, slug: row.slug });
			byGroup.set(row.translation_group, list);
		}
	}

	for (const row of own) {
		const siblingIds = (byGroup.get(row.translationGroup) ?? [])
			.filter((sibling) => sibling.id !== row.id)
			.map((sibling) => contentIdFor(collection, sibling.slug));
		if (siblingIds.length) result.set(contentIdFor(collection, row.slug), [...new Set(siblingIds)].sort());
	}

	return result;
}
