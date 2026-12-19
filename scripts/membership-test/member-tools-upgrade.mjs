import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import Database from "better-sqlite3";

/** Called by check-package-install --upgrade in its disposable consumer installation. */
export async function checkMemberUpgrade({ site, tarball, run, projectRoot, workspaceVersion, name, version }) {
	const database = path.join(site, "upgrade.db");
	const add = (...dependencies) => run("pnpm", ["add", "--prefer-offline", "--ignore-scripts", ...dependencies], { cwd: site });
	const baseline = "0.5.2", plan = "upgrade-plan", email = "upgrade-member@example.org";
	add(name + "@" + baseline, "@astrojs/react@" + workspaceVersion("@astrojs/react"), "@astrojs/node@" + workspaceVersion("@astrojs/node"));
	await mkdir(path.join(site, "src/pages"), { recursive: true });
	await writeFile(path.join(site, "src/pages/index.astro"), "<main>Membership upgrade fixture</main>");
	await copyFile(path.join(projectRoot, "src/live.config.ts"), path.join(site, "src/live.config.ts"));
	await writeFile(path.join(site, "astro.config.mjs"), `
import { defineConfig } from "astro/config";
import node from "@astrojs/node";
import react from "@astrojs/react";
import emdash, { local } from "emdash/astro";
import { sqlite } from "emdash/db";
import { emCashPlugin } from "@simplethingsltd/emdash-memberships";
export default defineConfig({ output: "server", adapter: node({ mode: "standalone" }),
	integrations: [react(), emdash({ database: sqlite({ url: "file:./upgrade.db" }),
		storage: local({ directory: "./uploads", baseUrl: "/uploads" }), plugins: [emCashPlugin()] })] });
`);
	run("pnpm", ["exec", "emdash", "seed", path.join(projectRoot, "seed/seed.json"), "--database", database, "--uploads-dir", path.join(site, "uploads")], { cwd: site });
	const token = "ec_pat_" + randomBytes(32).toString("base64url");
	const db = new Database(database);
	const slug = "the-case-for-static";
	let entryId;
	try {
		entryId = db.prepare("SELECT id FROM ec_posts WHERE slug = ? AND status = 'published'").get(slug).id;
		db.prepare("INSERT INTO users (id,email,role) VALUES ('upgrade-operator','operator@example.org',50)").run();
		db.prepare("INSERT INTO _emdash_api_tokens (id,name,token_hash,prefix,user_id,scopes) VALUES ('upgrade','fixture',?,?,'upgrade-operator','[\"admin\"]')")
			.run(createHash("sha256").update(token).digest("base64url"), token.slice(0, 11));
	} finally { db.close(); }

	async function withVersion(expected, verify) {
		const manifest = JSON.parse(await readFile(path.join(site, "node_modules", name, "package.json"), "utf8"));
		assert.equal(manifest.version, expected);
		const socket = net.createServer();
		socket.listen(0, "127.0.0.1");
		await once(socket, "listening");
		const port = socket.address().port;
		await new Promise((resolve) => socket.close(resolve));
		const base = "http://127.0.0.1:" + port + "/_emdash/api/plugins/em-cash/";
		async function api(route, input) {
			const response = await fetch(base + route, { method: input ? "POST" : "GET",
				headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: input ? JSON.stringify(input) : undefined });
			const body = await response.json();
			assert.equal(response.status, 200, route + ": " + (body.error?.message ?? response.status));
			return body.data;
		}
		const server = spawn(path.join(site, "node_modules/.bin/astro"), ["dev", "--host", "127.0.0.1", "--port", String(port)], {
			cwd: site, stdio: ["ignore", "pipe", "pipe"], env: {
				PATH: process.env.PATH, CI: "1", ASTRO_TELEMETRY_DISABLED: "1", PUBLIC_SITE_URL: "http://127.0.0.1:" + port,
				EM_CASH_SEED_PLANS: JSON.stringify([{ id: plan, name: "Upgrade plan", scopeType: "site", scopeKey: "default", price: 30, interval: "month" }]),
			},
		});
		const exited = once(server, "exit");
		let logs = "";
		for (const out of [server.stdout, server.stderr]) out.on("data", (chunk) => { logs = (logs + String(chunk)).slice(-3000); });
		try {
			let ready = false;
			for (let i = 0; i < 160 && server.exitCode === null; i++) {
				try {
					if ((await api("plans")).plans.some((p) => p.ruleId === plan)) { ready = true; break; }
				} catch { /* Wait for the first compiled route. */ }
				await delay(250);
			}
			assert(ready, "Could not load the plan from " + expected + ". " + logs);
			await verify(api);
		} finally {
			if (server.exitCode === null && server.signalCode === null) server.kill("SIGTERM");
			await exited;
		}
	}

	const locator = { collection: "posts", entryId, slug };
	const decision = async api => (await api("access", { locator, requestKind: "browser" })).decision;
	let publishedRule;
	await withVersion(baseline, async (api) => {
		const priced = await api("admin", { page: "/status", type: "form_submit", action_id: "save_rule",
			values: { scopeType: "content", scopeKey: "posts/" + locator.slug, model: "per-article", priceUsd: "9", previewWords: "2" } });
		assert.equal(priced.toast.type, "success", priced.toast.message);
		const before = await decision(api);
		assert.equal(before.allowed, false);
		assert.equal(before.rule.priceUsd, 9);
		assert.equal(before.rule.previewWords, 2);
		publishedRule = before.rule;
		const grant = await api("admin", { page: "/members", type: "form_submit", action_id: "grant_access",
			values: { email, ruleId: plan, endsOn: "2099-12-01", note: "Original private note" } });
		assert.equal(grant.toast.type, "success");
	});
	add(tarball);
	await withVersion(version, async (api) => {
		const upgraded = await decision(api);
		assert.equal(upgraded.allowed, false);
		assert.deepEqual(upgraded.rule, publishedRule, "Preserve the 0.5.2 article rule, including its price and word preview");
		const exported = await api("members-export?section=entitlements");
		const old = exported.rows.find((row) => row.email === email);
		assert.equal(old?.plan, plan);
		assert.equal(old?.source, "manual");
		assert.equal(old?.ends_at, "2099-12-01T23:59:59.999Z");
		assert(!JSON.stringify(exported).includes("Original private note"));
		const register = await api("member-lookup?" + new URLSearchParams({ resource: "members", register: "complimentary", q: email }));
		assert.deepEqual(register.rows.map(row => [row.email, row.access, row.plans]), [[email, ["complimentary"], [plan]]]);
		assert(!(await api("members-export?section=paid_members")).rows.some(row => row.email === email));
		const ops = (input) => api("member-operations", { email, ...input });
		const settings = await ops({ action: "settings" });
		assert.deepEqual(settings.destinations, { items: [], revision: null });
		assert.equal(settings.webhook.host, null);
		assert.equal((await ops({ action: "deliver" })).attempted, 0);
		const before = await ops({ action: "history" });
		assert.equal(before.access.length, 1);
		await ops({ action: "grant", plan, operation: crypto.randomUUID() });
		await ops({ action: "revoke", id: before.access[0].id });
		const after = await ops({ action: "history" });
		assert.deepEqual(after.access.map((g) => g.status).sort(), ["active", "revoked"]);
		const changes = () => api("member-lookup?resource=events&type=member.plans_changed");
		assert.deepEqual((await changes()).rows, [], "Overlapping grants preserve the upgraded member’s standing");
		await ops({ action: "revoke", id: after.access.find(g => g.status === "active").id });
		const events = await changes();
		assert.equal(events.rows.length, 1);
		assert.deepEqual(events.rows[0].planChange, { before: [plan], after: [] });
		assert.equal(events.rows[0].delivery, "off");
		assert.equal((await ops({ action: "deliver" })).attempted, 0);
	});
	console.log("pass  Packed Memberships " + version + " read the article rule written by " + baseline +
		" with its original price and word preview. It exported, extended and revoked the old grant in the same SQLite database.");
}
