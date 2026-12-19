import type { CollectionSchemaInfo, ContentItem, SchemaAccess } from "emdash";
import { z } from "zod";
import type { ReadPublishedAccessFields, RuleRecord } from "../types.js";

type Field = { slug: string; label: string; type: "boolean" | "datetime" };
const publicationDate: Field = { slug: "publishedAt", label: "Publication date", type: "datetime" };
const dateValue = z.iso.date().or(z.iso.datetime({ offset: true }));

function customFields(collection: CollectionSchemaInfo | null): Field[] {
	return (collection?.fields ?? []).flatMap(({ slug, label, type }) =>
		type === "boolean" || type === "datetime" ? [{ slug, label, type }] : []);
}

/** A site, path or term may cover several collections with the same field slug. */
export async function selectableAccessFields(schema: SchemaAccess | undefined, rule: RuleRecord): Promise<Field[]> {
	const collection = rule.scopeType === "collection" ? rule.scopeKey
		: rule.scopeType === "content" ? rule.scopeKey.split("/")[0] : null;
	const collections = collection ? [await schema?.getCollection(collection) ?? null] : await schema?.listCollections() ?? [];
	const choices = new Map<string, Field>();
	for (const field of [publicationDate, ...collections.flatMap(customFields)]) {
		choices.set(`${field.type}/${field.slug}`, field);
	}
	return [...choices.values()];
}

/** content.get returns the live row. Pending edits live separately in draft revisions. */
export function publishedFieldReader(
	schema: SchemaAccess | undefined, collection: string, item: Pick<ContentItem, "status" | "data" | "publishedAt">,
): ReadPublishedAccessFields {
	let pending: Promise<ReadonlyMap<string, true | number>> | undefined;
	async function read() {
		const values = new Map<string, true | number>();
		if (item.status !== "published") return values;
		function addDate(slug: string, value: unknown) {
			const date = dateValue.safeParse(value);
			if (date.success) values.set(slug, Date.parse(date.data));
		}
		addDate(publicationDate.slug, item.publishedAt);
		const fields = customFields(await schema?.getCollection(collection) ?? null);
		for (const field of fields) {
			if (!Object.hasOwn(item.data, field.slug)) continue;
			const value = item.data[field.slug];
			if (field.type === "boolean") {
				// SQLite and D1 return an INTEGER for a declared boolean.
				if (value === true || value === 1) values.set(field.slug, true);
			} else addDate(field.slug, value);
		}
		return values;
	}
	return () => pending ??= read();
}
