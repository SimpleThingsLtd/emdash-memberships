import { describe, expect, it, vi } from "vitest";
import { createTestConfig, createTestContent, createTestRepositories, InMemoryKv } from "../test-utils.js";
import { EM_CASH_READER_COOKIE, EM_CASH_SESSION_COOKIE, type RuleRecord } from "../types.js";
import { matchesPathPattern, publicAccess, validPathPattern } from "../access-rules.js";
import { protectionRuleId } from "../repositories/rules.js";
import { resolveAccess } from "./access.js";
import { accessConditionsPage, parseConditions } from "./access-conditions.js";
import { editorProtection } from "./editor-protection.js";
import { resolveEditorAccessStatus } from "./editor-access-status.js";
import { publishedFieldReader } from "./published-access-fields.js";

const joined = "2026-10-01T12:00:00.000Z";
const config = createTestConfig({ demoProtectedContentIds: [] });
const entry = createTestContent({ url: "https://example.test/news/demo-post", terms: [{ taxonomy: "tag", id: "tools", label: "Tools" }] });
const rule = (changes: Partial<RuleRecord> = {}): RuleRecord => ({
	id: "site-plan", scopeType: "site", scopeKey: "default", model: "subscription",
	priceUsd: 5, interval: "month", previewMode: "truncate", previewWords: 2,
	ttlHours: null, freeCount: null, windowDays: null, createdAt: joined, updatedAt: joined, ...changes,
});

describe("advanced access conditions", () => {
	const schema = {
		getCollection: vi.fn().mockResolvedValue({ fields: [
			{ slug: "release_time", type: "datetime" }, { slug: "reader_free", type: "boolean" },
			{ slug: "count", type: "integer" }, { slug: "description", type: "text" },
		] }),
		listCollections: vi.fn(),
	};
	const readFields = (data: Record<string, unknown>, status = "published") =>
		publishedFieldReader(schema, "posts", { data, status, publishedAt: null });
	const relative = rule({ freeFlagField: "reader_free", freeWindow: { dateField: "release_time", hours: 2 } });

	it.each([
		["2028-02-29", "2028-02-28T23:59:59.999Z", false],
		["2028-02-29", "2028-02-29T00:00:00.000Z", true],
		["2028-02-29", "2028-02-29T01:59:59.999Z", true],
		["2028-02-29", "2028-02-29T02:00:00.000Z", false],
		["2026-10-25T01:15:00+01:00", "2026-10-25T02:14:59.999Z", true],
		["2026-10-25T01:15:00+01:00", "2026-10-25T02:15:00.000Z", false],
	] as const)("checks %s at the UTC instant %s", async (start, now, allowed) => {
		const open = await publicAccess([relative], new Date(now), readFields({ release_time: start }));
		expect(Boolean(open)).toBe(allowed);
		if (allowed) expect(open).toMatchObject({ reason: "free_window", field: "release_time" });
	});

	it("requires the published field type and value, including SQLite and D1 booleans", async () => {
		const now = new Date(joined);
		for (const value of [false, 0, 2, "1", "true", {}, [], null, undefined]) {
			expect(await publicAccess([relative], now, readFields({ reader_free: value }))).toBeUndefined();
		}
		for (const value of [true, 1]) {
			expect(await publicAccess([relative], now, readFields({ reader_free: value }))).toMatchObject({ reason: "public_override", field: "reader_free" });
		}
		for (const value of [null, 1, {}, "2026-02-30", "2026-10-01T12:00", "yesterday"]) {
			expect(await publicAccess([relative], now, readFields({ release_time: value }))).toBeUndefined();
		}
		const wrongTypes = rule({ freeFlagField: "count", freeWindow: { dateField: "description", hours: 3 } });
		expect(await publicAccess([wrongTypes], now, readFields({ count: 1, description: joined }))).toBeUndefined();
		expect(await publicAccess([relative], now, readFields({ reader_free: 1, release_time: joined }, "draft"))).toBeUndefined();
	});

	it("checks field exceptions before drip and metering and only on the winning scope", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create({ ...relative, model: "metered-free", freeCount: 1 });
		const read = () => resolveAccess({
			repositories, request: new Request(entry.url, { headers: { cookie: `${EM_CASH_READER_COOKIE}=reader` } }),
			config, content: entry, requestKind: "browser", now: new Date(joined), readFields: readFields({ release_time: joined }),
		});
		expect(await read()).toMatchObject({ allowed: true, reason: "free_window" });
		expect(await repositories.meter.get("site:default", "reader")).toEqual([]);
		await repositories.rules.update(relative.id, { model: "subscription", dripDays: 2 });
		expect(await read()).toMatchObject({ allowed: true, reason: "free_window" });
		await repositories.rules.create(rule({ id: "direct", scopeType: "content", scopeKey: entry.contentId }));
		expect(await read()).toMatchObject({ allowed: false });
	});

	it("keeps a published flag effective when an overlapping absolute window ends", async () => {
		const both = { ...relative, freeFrom: joined, freeUntil: "2026-10-01T13:00:00.000Z" };
		const fields = readFields({ reader_free: true });
		expect(await publicAccess([both], new Date(joined), fields)).toMatchObject({ reason: "free_window", until: both.freeUntil });
		expect(await publicAccess([both], new Date(both.freeUntil), fields)).toMatchObject({ reason: "public_override", field: "reader_free" });
	});

	it("validates the field and duration pair", () => {
		for (const hours of [0, -1, "invalid", Infinity, NaN, true, " "]) {
			expect(() => parseConditions({ freeDateField: "release_time", freeHours: hours })).toThrow();
		}
		expect(() => parseConditions({ freeHours: 72 })).toThrow();
		expect(() => parseConditions({ freeDateField: "release_time" })).toThrow();
		expect(parseConditions({ freeDateField: "release_time", freeHours: "1.5" }).freeWindow).toEqual({ dateField: "release_time", hours: 1.5 });
	});

	it("matches whole path segments and chooses exact paths, then longest prefixes, ahead of terms", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(rule());
		const term = rule({ id: await protectionRuleId("tag", "tools"), scopeType: "tag", scopeKey: "tools", requiredPlanId: "site-plan" });
		await repositories.rules.create(term);
		const scoped = (id: string, scopeKey: string) => rule({ id, scopeType: "path", scopeKey, requiredPlanId: "site-plan" });
		await repositories.rules.create(scoped("all", "/**"));
		await repositories.rules.create(scoped("news", "/news/**"));
		await repositories.rules.create(scoped("exact", "/news/demo-post"));
		const resolve = () => repositories.rules.resolveForContent(entry.collection, entry.contentId, entry.terms, entry.url);
		expect((await resolve())?.id).toBe("exact");
		await repositories.rules.delete("exact");
		expect((await resolve())?.id).toBe("news");
		await repositories.rules.delete("news");
		expect((await resolve())?.id).toBe("all");
		await repositories.rules.delete("all");
		expect((await resolve())?.id).toBe(term.id);
		await repositories.rules.create(scoped("news", "/news/**"));
		const direct = await repositories.rules.create(rule({ id: "public", scopeType: "content", scopeKey: entry.contentId, free: true }));
		expect(await resolve()).toEqual(direct);
		expect(matchesPathPattern("/news/**", "https://example.test/newsletter")).toBe(false);
		expect(matchesPathPattern("/news/**", "https://example.test/news/?q=other")).toBe(true);
		expect(validPathPattern("//**")).toBe(false);
		expect(validPathPattern("/news/../secret")).toBe(false);
	});

	it("uses inclusive start and exclusive end, and public access does not consume a meter", async () => {
		const kv = new InMemoryKv();
		const repositories = createTestRepositories({ kv });
		const conditions = parseConditions({ free: "false", freeFrom: "2026-10-01T13:00:00+01:00", freeUntil: "2026-10-01T14:00:00+01:00" });
		await repositories.rules.create(rule({ ...conditions, model: "metered-free", freeCount: 1, windowDays: 1 }));
		const request = new Request(entry.url, { headers: { cookie: `${EM_CASH_READER_COOKIE}=reader` } });
		const read = (date: string) => resolveAccess({ repositories, request, config, content: entry, requestKind: "browser", now: new Date(date) });
		expect(await read("2026-10-01T12:00:00.000Z")).toMatchObject({ allowed: true, reason: "free_window" });
		expect(await read("2026-10-01T12:59:59.999Z")).toMatchObject({ allowed: true, reason: "free_window" });
		expect(await repositories.meter.get("site:default", "reader")).toEqual([]);
		expect(await read("2026-10-01T13:00:00.000Z")).toMatchObject({ allowed: true, reason: "metered_free" });
		const other = createTestContent({ slug: "other", contentId: "posts/other" });
		expect(await resolveAccess({ repositories, request, config, content: other, requestKind: "browser", now: new Date("2026-10-01T13:00:00Z") })).toMatchObject({ allowed: false });
		await repositories.rules.update("site-plan", { free: true, updatedAt: joined });
		expect(await read("2026-11-01T12:00:00Z")).toMatchObject({ allowed: true, reason: "public_override" });
		expect(() => parseConditions({ freeFrom: "2026-10-01", freeUntil: "2026-10-02" })).toThrow();
		expect(() => parseConditions({ freeFrom: "2026-02-31T00:00:00Z", freeUntil: "2026-03-05T00:00:00Z" })).toThrow();
	});

	it("checks verified membership age at the boundary, lapsed membership and existing exact grants", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(rule({ dripDays: 2 }));
		const member = { subjectType: "member" as const, subjectId: "member:reader@example.test" };
		const { token } = await repositories.sessions.create({ subjects: [member], expiresAt: null });
		const request = new Request(entry.url, { headers: { cookie: `${EM_CASH_SESSION_COOKIE}=${token}` } });
		const membership = await repositories.entitlements.create({
			...member, contentId: "*", ruleId: "site-plan", ruleScopeType: "site", ruleScopeKey: "default",
			accessType: "subscription", source: "grant", status: "active", amountUsd: 0,
			paymentRef: "grant:member", createdAt: joined, expiresAt: "2026-10-04T12:00:00.000Z",
		});
		const read = (date: string, browser = request) => resolveAccess({ repositories, request: browser, config, content: entry, requestKind: "browser", now: new Date(date) });
		expect(await read("2026-10-03T11:59:59.999Z")).toMatchObject({ allowed: false });
		expect(await read("2026-10-03T12:00:00.000Z")).toMatchObject({ allowed: true, reason: "entitlement_subscription" });
		expect(await read("2026-10-03T12:00:00.000Z", new Request(entry.url))).toMatchObject({ allowed: false });
		expect(await read("2026-10-04T12:00:00.000Z")).toMatchObject({ allowed: false });
		await repositories.entitlements.put({ ...membership, expiresAt: null, status: "revoked" });
		expect(await read("2026-10-03T12:00:00.000Z")).toMatchObject({ allowed: false });
		await repositories.entitlements.create({
			...member, contentId: entry.contentId, accessType: "single", source: "grant", status: "active",
			amountUsd: 0, paymentRef: "grant:article", createdAt: joined, expiresAt: null,
		});
		expect(await read("2026-10-01T12:00:00.000Z")).toMatchObject({ allowed: true, reason: "entitlement_exact" });
	});

	it("uses the same path and condition rules in administration and editor previews", async () => {
		const repositories = createTestRepositories();
		await repositories.rules.create(rule());
		await accessConditionsPage(repositories, config, { type: "form_submit", action_id: "create_path", values: { pattern: "/news/**", plan: "site-plan" } });
		const [path] = await repositories.rules.listPathRules();
		await accessConditionsPage(repositories, config, { type: "form_submit", action_id: "save_conditions", values: { ruleId: path.id, free: "false", dripDays: 2 } });
		const preview = await editorProtection({ repositories, config, request: new Request(entry.url), entry, body: entry.content });
		expect(preview.rule?.scope).toBe("path");
		expect(preview.previews.map((item) => item.body)).toEqual(["teaser", "teaser", "teaser", "full"]);
		const status = await resolveEditorAccessStatus({ repositories, config, ...entry });
		expect(status.state).toBe("inherited_path");
		await accessConditionsPage(repositories, config, { type: "form_submit", action_id: "create_public_entry", values: { content: entry.contentId } });
		expect((await resolveEditorAccessStatus({ repositories, config, ...entry }))).toMatchObject({ state: "free", effectiveScopeType: "content" });
		expect((await editorProtection({ repositories, config, request: new Request(entry.url), entry, body: entry.content })).previews.every((item) => item.body === "full")).toBe(true);
	});
});
