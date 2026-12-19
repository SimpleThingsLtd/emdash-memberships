import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { privateNodeStorage } from "../../node-downloads.js";
import { privateR2Storage } from "../../site.js";
import { createTestRepositories, InMemoryKv } from "../test-utils.js";
import { saveFreeCapabilities, savePlanCapabilities } from "./named-capabilities.js";
import { EM_CASH_SESSION_COOKIE } from "../types.js";
import { readerDownloads, saveDownload, serveDownload, type DownloadDefinition } from "./downloads.js";

const NOW = new Date("2026-10-03T12:00:00Z");
const member = { subjectType: "member" as const, subjectId: "member:reader@example.test" };
const origin = "https://example.test";
const download = {
	id: "workshop-notes", objectKey: "workshops/notes.pdf", filename: "notes.pdf",
	access: { kind: "plan", ruleId: "workshop" }, limit: 1,
} satisfies DownloadDefinition;
const contents = "Private workshop notes";

async function setup(definition: DownloadDefinition = download) {
	const kv = new InMemoryKv();
	const repositories = createTestRepositories({ kv });
	await repositories.rules.create({
		id: "workshop", scopeType: "collection", scopeKey: "workshops", model: "subscription", priceUsd: 5,
		previewMode: "truncate", previewWords: 2, ttlHours: null, freeCount: null, windowDays: null,
		createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(),
	});
	const entitlement = await repositories.entitlements.create({
		...member, ruleId: "workshop", contentId: definition.access.kind === "entitlement" ? definition.access.contentId : "*",
		ruleScopeType: "collection", ruleScopeKey: "workshops", accessType: definition.access.kind === "plan" ? "subscription" : "single",
		source: "grant", status: "active", amountUsd: 0, paymentRef: "grant:member",
		createdAt: NOW.toISOString(), expiresAt: null,
	});
	const session = await repositories.sessions.create({ subjects: [member], expiresAt: null });
	await saveDownload(kv, repositories, definition);
	const cookie = `${EM_CASH_SESSION_COOKIE}=${session.token}`;
	const storage = privateR2Storage({ async get(key) {
		expect(key).toBe(definition.objectKey);
		const blob = new Blob([contents]);
		return { body: blob.stream(), size: blob.size };
	} });
	const send = (requestId: string, request = new Request(origin + "/downloads/" + definition.id, { method: "POST", headers: { origin, cookie } })) =>
		serveDownload({ repositories, kv, storage, request, requestId, id: definition.id, now: NOW });
	return { repositories, kv, entitlement, send, cookie };
}

it("authorizes the canonical team plan and revokes its download grant with the seat", async () => {
	const { repositories, entitlement, send } = await setup();
	await repositories.entitlements.put({ ...entitlement, status: "revoked" });
	const expiry = "2099-01-01T00:00:00.000Z";
	const team = {
		id: "sub_team_download", stripeCustomerId: "cus_team_download", email: "owner@example.test",
		verifiedCheckoutEmail: "owner@example.test", ruleId: "workshop", ruleScopeType: "collection" as const,
		ruleScopeKey: "workshops", interval: "month" as const, priceUsd: 5, currency: "usd", status: "active" as const,
		currentPeriodEnd: expiry, paidThrough: expiry, endedAt: null, cancelAtPeriodEnd: false,
		createdAt: NOW.toISOString(), updatedAt: NOW.toISOString(), teamManaged: true as const,
		team: { seats: 2, maxSeats: 10, priceId: "price_team", itemId: "si_team", livemode: false, members: ["reader@example.test"], invites: [] },
	};
	await repositories.subscriptions.upsert(team);
	await repositories.entitlements.create({
		subjectType: "user", subjectId: "stripe:cus_team_download", contentId: "*", ruleScopeType: "collection", ruleScopeKey: "workshops",
		accessType: "subscription", source: "stripe", status: "active", amountUsd: 10, paymentRef: "stripe_sub:sub_team_download",
		createdAt: NOW.toISOString(), expiresAt: expiry,
	});
	const requestId = crypto.randomUUID();
	expect((await send(requestId)).status).toBe(200);
	await repositories.subscriptions.upsert({ ...team, team: { ...team.team, members: [] } });
	expect((await send(requestId)).status).toBe(403);
});

it("lists and serves a named file while either qualifying plan remains active", async () => {
	const { repositories, kv, entitlement, send, cookie } = await setup();
	const request = new Request(origin + "/account", { headers: { cookie } });
	const original = (await repositories.rules.get("workshop"))!;
	await repositories.rules.create({ ...original, id: "archive-plan" });
	await savePlanCapabilities(repositories, "workshop", ["files.archive"]);
	await savePlanCapabilities(repositories, "archive-plan", ["files.archive"]);
	const second = { ...entitlement, id: "second-plan", paymentRef: "grant:second-plan", ruleId: "archive-plan" };
	await repositories.entitlements.put(second);
	await saveDownload(kv, repositories, { ...download, access: { kind: "capability", name: "files.archive" } });
	const catalog = () => readerDownloads(repositories, kv, request, NOW);
	const metadata = { id: download.id, filename: download.filename, remaining: 1 };
	expect(await catalog()).toEqual([metadata]);
	await repositories.entitlements.put({ ...entitlement, status: "revoked" });
	expect(await catalog()).toEqual([metadata]);
	const retry = crypto.randomUUID();
	expect(await (await send(retry)).text()).toBe(contents);
	expect(await catalog()).toEqual([{ ...metadata, remaining: 0 }]);
	expect((await send(retry)).status).toBe(200);
	await repositories.entitlements.put({ ...second, expiresAt: NOW.toISOString() });
	expect(await catalog()).toEqual([]);
	expect((await send(retry)).status).toBe(403);
	await saveFreeCapabilities(kv, ["files.archive"]);
	expect(await catalog()).toEqual([{ ...metadata, remaining: 0 }]);
	expect((await send(retry)).status).toBe(200);
});

it("allows a verified free reader to see their own allowance", async () => {
	const { kv, repositories, entitlement, cookie, send } = await setup({ ...download, access: { kind: "verified" } });
	await repositories.entitlements.put({ ...entitlement, status: "revoked" });
	expect(await readerDownloads(repositories, kv, new Request(origin))).toEqual([]);
	const request = new Request(origin + "/account", { headers: { cookie } });
	expect(await readerDownloads(repositories, kv, request, NOW)).toEqual([
		{ id: download.id, filename: download.filename, remaining: 1 },
	]);
	expect((await send(crypto.randomUUID())).status).toBe(200);
});

describe("private downloads", () => {
	it("permits one concurrent last use and rechecks an idempotent retry and revocation", async () => {
		const { repositories, entitlement, send } = await setup();
		const ids = [crypto.randomUUID(), crypto.randomUUID()];
		const results = await Promise.all(ids.map((id) => send(id)));
		expect(results.map((response) => response.status).sort()).toEqual([200, 429]);
		const success = results.findIndex((response) => response.status === 200);
		expect(await results[success].text()).toBe(contents);
		expect(results[success].headers.get("cache-control")).toContain("no-store");
		expect(results[success].headers.get("content-disposition")).toBe('attachment; filename="notes.pdf"');
		expect(results[success].headers.get("content-type")).toBe("application/octet-stream");
		expect(await (await send(ids[success])).text()).toBe(contents);
		await repositories.entitlements.put({ ...entitlement, status: "revoked" });
		expect((await send(ids[success])).status).toBe(403);
		const events = (await repositories.analytics.listAll()).map((event) => event.type);
		expect(events.sort()).toEqual(["download_denied", "download_granted", "download_limit", "download_retry"]);
	});

	it("requires verified ownership on every attempt and stops after an exact entitlement refund", async () => {
		const { repositories, entitlement, send, cookie } = await setup({ ...download, access: { kind: "entitlement", contentId: "workshops/notes" }, limit: undefined });
		const id = crypto.randomUUID();
		expect((await send(id, new Request(origin + "/downloads/notes", { method: "POST", headers: { origin } }))).status).toBe(403);
		expect((await send(id, new Request(origin + "/downloads/notes", { method: "POST", headers: { origin: "https://other.test", cookie } }))).status).toBe(403);
		expect((await send(id, new Request(origin + "/downloads/notes", { headers: { cookie } }))).status).toBe(405);
		expect((await send(id)).status).toBe(200);
		await repositories.entitlements.put({ ...entitlement, status: "refunded" });
		const response = await send(id);
		expect(response.status).toBe(403);
		expect(response.headers.get("cache-control")).toContain("private, no-store");
		expect(await response.text()).not.toContain(contents);
	});

	it("does not spend a use when the object is missing", async () => {
		const { repositories, kv, send, cookie } = await setup();
		const request = new Request(origin + "/downloads/notes", { method: "POST", headers: { origin, cookie } });
		const missing = await serveDownload({ repositories, kv, storage: { get: async () => null }, request, requestId: crypto.randomUUID(), id: download.id });
		expect(missing.status).toBe(404);
		expect((await send(crypto.randomUUID())).status).toBe(200);
	});

	it("streams a real private Node file and keeps the adapter outside the public directory", async () => {
		const directory = await mkdtemp(join(tmpdir(), "memberships-download-"));
		try {
			const root = join(directory, "private");
			await mkdir(join(root, "workshops"), { recursive: true });
			await writeFile(join(root, download.objectKey), contents);
			const { repositories, kv, cookie } = await setup();
			const storage = privateNodeStorage(root);
			const response = await serveDownload({
				repositories, kv, storage, request: new Request(origin + "/downloads/notes", { method: "POST", headers: { origin, cookie } }),
				requestId: crypto.randomUUID(), id: download.id, now: NOW,
			});
			expect(response.status).toBe(200);
			expect(await response.text()).toBe(contents);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	});
});
