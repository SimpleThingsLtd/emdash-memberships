import { describe, expect, it } from "vitest";
import { createTestConfig, createTestContent, createTestRepositories } from "../test-utils.js";
import type { EntitlementRecord, ProtectionTerm, RuleRecord } from "../types.js";
import { protectionTerms } from "../protection-terms.js";
import { resolveAccess } from "./access.js";
import { editorProtection } from "./editor-protection.js";
import { grantMembership } from "./grants.js";

const content = createTestContent();
const config = createTestConfig({ demoProtectedContentIds: [] });
const now = "2026-11-20T00:00:00.000Z";
const future = "2099-01-01T00:00:00.000Z";

function plan(id: string, scopeType: RuleRecord["scopeType"], scopeKey: string): RuleRecord {
	return {
		id, scopeType, scopeKey, model: "subscription", priceUsd: 5, previewMode: "truncate",
		previewWords: 2, ttlHours: null, freeCount: null, windowDays: null, createdAt: now, updatedAt: now,
	};
}
const site = plan("site", "site", "default");
const sameCollection = plan("journal", "collection", "posts");
const selected = plan("selected", "collection", "pages");
const unrelated = plan("unrelated", "collection", "pages");
const oneArticle = plan("article", "content", content.contentId);
const otherArticle = plan("elsewhere", "content", "posts/elsewhere");

async function accessFixture(entry = content) {
	const repositories = createTestRepositories();
	for (const rule of [site, sameCollection, selected, unrelated, oneArticle, otherArticle]) {
		await repositories.rules.create(rule);
	}
	async function reader(subjectType: "user" | "member", subjectId: string) {
		const { token } = await repositories.sessions.create({ subjects: [{ subjectType, subjectId }], expiresAt: null });
		const request = new Request(entry.url, { headers: { cookie: `em_cash_session=${token}` } });
		return () => resolveAccess({ repositories, config, content: entry, request, requestKind: "browser" });
	}
	async function paid(rule: RuleRecord, expiresAt = future) {
		const id = `sub_${rule.id}_${expiresAt.slice(0, 4)}`;
		const stripeCustomerId = `cus_${id}`;
		const subjectId = `stripe:${stripeCustomerId}`;
		await repositories.subscriptions.upsert({
			id, stripeCustomerId, email: null, ruleId: rule.id, ruleScopeType: rule.scopeType,
			ruleScopeKey: rule.scopeKey, interval: "month", priceUsd: rule.priceUsd, status: "active",
			currentPeriodEnd: expiresAt, paidThrough: expiresAt, endedAt: null, cancelAtPeriodEnd: false,
			createdAt: now, updatedAt: now,
		});
		await repositories.entitlements.create({
			subjectType: "user", subjectId, contentId: "*",
			ruleScopeType: rule.scopeType, ruleScopeKey: rule.scopeKey, ruleModel: "subscription",
			accessType: "subscription", source: "stripe", status: "active", paymentRef: `stripe_sub:${id}`,
			amountUsd: rule.priceUsd, createdAt: now, expiresAt,
		});
		return reader("user", subjectId);
	}
	async function grant(rule: RuleRecord) {
		const email = `${rule.id}@example.test`;
		expect(await grantMembership({ repositories, email, ruleId: rule.id })).toMatchObject({ ok: true });
		return reader("member", `member:${email}`);
	}
	const editor = (protect?: Parameters<typeof editorProtection>[0]["protect"]) =>
		editorProtection({ repositories, config, request: new Request(entry.url), entry, body: [], protect });
	return { repositories, paid, grant, editor, reader };
}

describe.each(["content", "collection"] as const)("editor protection for %s", (scope) => {
	it("adds the selected plan and retains memberships and grants that already cover the entry", async () => {
		const { repositories, paid, grant, editor, reader } = await accessFixture();
		if (scope === "collection") await repositories.rules.delete(oneArticle.id);
		const entitled = [await paid(site), await paid(sameCollection)];
		if (scope === "content") entitled.push(await grant(oneArticle));
		const selectedReader = await paid(selected);
		const selectedGrant = await grant(selected);
		const rejected = [await paid(unrelated), await paid(site, now), await paid(selected, now), await grant(otherArticle)];
		const exactSubject = "member:older-exact@example.test";
		const exact: Omit<EntitlementRecord, "id"> = {
			subjectType: "member", subjectId: exactSubject, contentId: content.contentId,
			ruleScopeType: "content", ruleScopeKey: content.contentId, ruleModel: "subscription", ruleId: oneArticle.id,
			accessType: "subscription", source: "grant", status: "active", paymentRef: "grant:older-exact",
			amountUsd: 0, createdAt: now, expiresAt: null,
		};
		await repositories.entitlements.create(exact);
		entitled.push(await reader("member", exactSubject));

		for (const check of entitled) expect(await check()).toMatchObject({ allowed: true });
		for (const check of [...rejected, selectedReader, selectedGrant]) {
			expect(await check()).toMatchObject({ allowed: false });
		}

		await editor({ scope, planId: selected.id });
		for (const check of [...entitled, selectedReader, selectedGrant]) {
			expect(await check()).toMatchObject({ allowed: true, rule: { requiredPlanId: selected.id } });
		}
		for (const check of rejected) expect(await check()).toMatchObject({ allowed: false });

		await repositories.rules.delete(selected.id);
		expect((await editor()).protections).toContainEqual(expect.objectContaining({ scope, missingPlan: true }));
		expect(await selectedReader()).toMatchObject({ allowed: false });
		for (const check of entitled) expect(await check()).toMatchObject({ allowed: true });

		await editor({ scope, planId: unrelated.id, expectedPlanId: selected.id });
		expect((await editor()).protections).toContainEqual(expect.objectContaining({ scope, planId: unrelated.id, missingPlan: false }));
		await expect(editor({ scope, planId: null, expectedPlanId: selected.id })).rejects.toMatchObject({ code: "PROTECTION_CHANGED" });
		expect((await editor({ scope, planId: null, expectedPlanId: unrelated.id })).protections).toEqual([]);
		expect(await selectedReader()).toMatchObject({ allowed: false });
		for (const check of entitled) expect(await check()).toMatchObject({ allowed: true });
	});
});

it("accepts either matching term’s real plan, preserves covering access and follows entry overrides", async () => {
	const tag: ProtectionTerm = { taxonomy: "tag", id: "tag-original", label: "Journal" };
	const category: ProtectionTerm = { taxonomy: "category", id: "category-original", label: "Journal" };
	const entry = { ...content, terms: [tag, category] };
	const { repositories, reader, editor, grant, paid } = await accessFixture(entry);
	await repositories.rules.delete(oneArticle.id);
	const anonymous = await reader("member", "member:ordinary@example.test");
	const first = await paid(selected);
	const second = await grant(unrelated);
	const expired = await paid(selected, now);
	const covering = await paid(sameCollection);
	const tagChange = { scope: tag.taxonomy, termId: tag.id, planId: selected.id };
	const categoryChange = { scope: category.taxonomy, termId: category.id, planId: unrelated.id };
	await editor(tagChange);
	await editor(categoryChange);
	for (const eligible of [first, second, covering]) expect((await eligible()).allowed).toBe(true);
	expect((await expired()).allowed).toBe(false);
	const paywall = await anonymous();
	expect(paywall).toMatchObject({ allowed: false, reason: "preview" });
	if (paywall.allowed || paywall.reason !== "preview") throw new Error("Missing membership preview");
	expect(paywall.plans?.map((plan) => plan.ruleId).sort()).toEqual([selected.id, unrelated.id].sort());

	await editor({ ...categoryChange, expectedPlanId: unrelated.id, planId: selected.id });
	expect(await anonymous()).toMatchObject({ plans: [{ ruleId: selected.id }] });
	expect((await second()).allowed).toBe(false);
	await editor({ ...categoryChange, expectedPlanId: selected.id });
	await editor({ scope: "content", planId: unrelated.id });
	expect((await first()).allowed).toBe(false);
	expect((await second()).allowed).toBe(true);
	await editor({ scope: "content", planId: null, expectedPlanId: unrelated.id });

	await repositories.rules.delete(selected.id);
	expect((await first()).allowed).toBe(false);
	expect((await second()).allowed).toBe(true);
	expect(await anonymous()).toMatchObject({ plans: [{ ruleId: unrelated.id }] });
	expect((await covering()).allowed).toBe(true);
	const futureEntry = { ...entry, entryId: "new-id", slug: "future", contentId: "posts/future" };
	const gate = (terms: ProtectionTerm[]) => resolveAccess({
		repositories, config, content: { ...futureEntry, terms }, request: new Request(entry.url), requestKind: "browser",
	});
	expect(await gate([category])).toMatchObject({ allowed: false, rule: { scopeType: "category" } });
	expect(await gate([{ ...category, id: "child", label: "Journal child" }]))
		.toMatchObject({ rule: { scopeType: "collection", id: sameCollection.id } });
	expect(await gate([])).toMatchObject({ rule: { scopeType: "collection" } });
});

it("uses the EmDash assignment group across translations and keeps tag and category identities separate", () => {
	const translated = { taxonomy: "tag", id: "fr", translationGroup: "en", label: "Imprimé" };
	const original = { taxonomy: "tag", id: "en", translationGroup: "en", label: "Print" };
	expect(protectionTerms([translated, original, { ...original, taxonomy: "category", id: "c", translationGroup: "c" },
		{ ...original, taxonomy: "series" }])).toEqual([
		{ taxonomy: "category", id: "c", label: "Print" }, { taxonomy: "tag", id: "en", label: "Print" },
	]);
});
