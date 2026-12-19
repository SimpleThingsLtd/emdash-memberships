#!/usr/bin/env node
import { text } from "node:stream/consumers";

const help = `em-cash-members members|plans|entitlements|subscriptions|events [search]
em-cash-members history|grant|revoke|note|remove-note|signout|erase < request.json

Set EMDASH_URL and EMDASH_API_TOKEN to your site and an administrator's admin-scoped token.
Lookups follow every page and print one JSON record per line. Mutations use the member-operations
request fields described in the README. Pass the same operation UUID when retrying a change.`;

async function main() {
	const [command, query = ""] = process.argv.slice(2);
	if (!command || command === "--help") { console.log(help); return; }
	const token = process.env.EMDASH_API_TOKEN;
	if (!token || !process.env.EMDASH_URL) throw new Error("Set EMDASH_URL and EMDASH_API_TOKEN.");
	const base = new URL(process.env.EMDASH_URL);
	if (base.username || base.password || base.search || base.hash || (base.protocol !== "https:" &&
		!(base.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(base.hostname)))) throw new Error("Use an HTTPS site URL or a local test server.");
	const api = new URL("/_emdash/api/plugins/em-cash/", base);
	async function request(path, input) {
		const response = await fetch(new URL(path, api), { method: input ? "POST" : "GET", redirect: "error", signal: AbortSignal.timeout(30_000),
			headers: { authorization: "Bearer " + token, "content-type": "application/json" }, body: input ? JSON.stringify(input) : undefined });
		const data = await response.json();
		if (!response.ok) throw new Error(data.error?.message ?? "Request failed (" + response.status + ").");
		return data.data;
	}
	if (["members", "plans", "entitlements", "subscriptions", "events"].includes(command)) {
		let cursor = null;
		do {
			const params = new URLSearchParams({ resource: command, q: query, ...(cursor ? { cursor } : {}) });
			const page = await request("member-lookup?" + params);
			for (const item of page.rows) console.log(JSON.stringify(item));
			cursor = page.cursor;
		} while (cursor);
	} else if (["history", "grant", "revoke", "note", "remove-note", "signout", "erase"].includes(command)) {
		const input = JSON.parse(await text(process.stdin));
		console.log(JSON.stringify(await request("member-operations", { ...input, action: command })));
	} else throw new Error(help);
}

main().catch((error) => { console.error(error.message); process.exitCode = 1; });
