import { describe, expect, it, vi } from "vitest";
import { createCountedTestRepositories } from "../test-utils.js";
import { createEmCashNativePlugin } from "../services/plugin.js";
import { makeDownload } from "./download.js";
import { exportQuery } from "./export.js";

function fixture() {
	const { storage, kv } = createCountedTestRepositories();
	const ctx = { storage, kv, log: { info: vi.fn() }, user: { id: "operator", role: 50 } };
	const route = createEmCashNativePlugin().routes!["members-export"]!;
	const read = async (path: string) => {
		const input = exportQuery.parse(Object.fromEntries(new URL(path, "https://example.org").searchParams));
		return route.handler({ ...ctx, input } as never);
	};
	return { ctx, route, read };
}

describe("Members download", () => {
	it("requires an administrator even at the in-process entry point", async () => {
		const { route, ctx } = fixture();
		expect(route.public).toBeFalsy();
		expect(route.permission).toBe("plugins:manage");
		expect(route.methods).toEqual(["GET"]);
		for (const role of [undefined, 10, 30, 40]) {
			await expect(route.handler({ ...ctx, input: { section: "readers" },
				user: role ? { id: "other", role } : undefined } as never)).rejects.toMatchObject({ status: 403 });
		}
		expect(ctx.log.info).not.toHaveBeenCalled();
	});

	it("downloads every page, retains distinct grants and legacy prices, and excludes private fields", async () => {
		const { ctx, read } = fixture();
		for (let i = 0; i < 107; i++) await ctx.storage.readers.put(String(i), {
			id: String(i), wallets: [], stripeCustomerId: i === 0 ? "cus_test" : null, email: i === 0 ? "=test@example.org" : `member${i}@example.org`,
			grantsCount: 0, totalSpentUsd: 0, createdAt: "2020-01-01", updatedAt: "2020-01-01",
		});
		await ctx.storage.subscriptions.put("sub_test", {
			id: "sub_test", stripeCustomerId: "cus_test", email: "=test@example.org", priceUsd: 6,
			ruleId: "supporter", createdAt: "2020-01-01", status: "active", paidThrough: "2030-01-01",
			interval: "month", privateField: "secret-sentinel",
		} as never);
		for (const id of ["grant-a", "grant-b", "payment:cs_secret-sentinel"]) await ctx.storage.entitlements.put(id, {
			id, subjectId: "member:=test@example.org", subjectType: "member", paymentRef: "cs_secret-sentinel",
			ruleId: "supporter", createdAt: "2020-01-01", status: "active", source: "grant", contentId: "*",
		} as never);
		await ctx.storage.rules.put("supporter", { id: "supporter", priceUsd: 15, dripDays: 3, freeUntil: "2030-01-01",
			namedCapabilities: ["archive"], privateField: "secret-sentinel" } as never);
		await ctx.kv.set("membership:free-capabilities", ["comments"]);
		await ctx.kv.set("state:gift-offers", [{ id: "founder", kind: "founding", planId: "supporter", earlyMemberCode: "secret-sentinel" }]);
		await ctx.kv.set("session:secret-sentinel", { token: "secret-sentinel" });
		const json = await (await makeDownload("json", read as never)).text();
		expect(JSON.parse(json).members).toHaveLength(111);
		expect(json).not.toContain("secret-sentinel");
		expect(JSON.parse(json).members).toContainEqual(expect.objectContaining({ stripe_subscription_id: "sub_test", price: 6, currency: "usd" }));
		const csv = await (await makeDownload("csv", read as never)).text();
		expect(csv).toContain("\"'=test@example.org\"");
		expect(csv.trimEnd().split("\r\n")).toHaveLength(112);
		const rules = await (await makeDownload("rules", read as never)).text();
		expect(JSON.parse(rules)).toMatchObject({ rules: [{ id: "supporter", priceUsd: 15, dripDays: 3, freeUntil: "2030-01-01", namedCapabilities: ["archive"] }],
			freeCapabilities: ["comments"], giftOffers: [{ id: "founder", kind: "founding", planId: "supporter" }] });
		expect(rules).not.toContain("secret-sentinel");
		expect(ctx.log.info).toHaveBeenCalledWith(expect.stringContaining("operator"));
	});
});
