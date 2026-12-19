import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";

const require = createRequire(import.meta.url);
const { Miniflare, convertV4MiniflareOptions } = createRequire(require.resolve("wrangler"))("miniflare");
const root = resolve("dist/server");
const config = JSON.parse(await readFile(join(root, "wrangler.json"), "utf8"));
const files = await readdir(root, { recursive: true });
const origin = "http://localhost:8787";
let external = 0;
const options = {
  host: "127.0.0.1",
  modulesRoot: root,
  modules: ["entry.mjs", ...files.filter(f => f !== "entry.mjs" && f.endsWith(".mjs"))]
    .map(file => ({ type: "ESModule", path: join(root, file) })),
  compatibilityDate: config.compatibility_date,
  compatibilityFlags: config.compatibility_flags,
  d1Databases: ["DB"],
  kvNamespaces: ["SESSION"],
  r2Buckets: ["MEDIA"],
  bindings: { PUBLIC_SITE_URL: origin, EM_CASH_CHECKOUT_ENABLED: "false" },
  serviceBindings: { ASSETS: () => new Response(null, { status: 404 }) },
  outboundService() { external++; throw new Error("Unexpected network request"); },
};
const mf = new Miniflare(convertV4MiniflareOptions ? convertV4MiniflareOptions(options) : options);
const api = origin + "/_emdash/api/plugins/em-cash/";
const session = randomUUID();
const subject = "member:learner@example.test";
const check = async (token, verified) => {
  const headers = { accept: "text/html", ...(token && { cookie: "em_cash_session=" + token }) };
  const page = await mf.dispatchFetch(origin + "/", { headers, redirect: "manual" });
  assert.equal(page.status, 200);
  assert.match(page.headers.get("cache-control") ?? "", /private, no-store/);
  const html = await page.text();
  assert.ok(html.includes("Workshop library"));
  assert.equal(html.includes("Signed in for the workshop."), verified);
  assert.equal(html.includes("Sign in for the workshop."), !verified);
  const response = await mf.dispatchFetch(api + "capabilities", { headers });
  assert.equal(response.status, 200);
  const result = await response.json();
  assert.deepEqual(result.data, { verified, capabilities: [] });
  for (const value of [session, subject]) assert.ok(!(html + JSON.stringify(result)).includes(value));
};

try {
  const plans = await mf.dispatchFetch(api + "plans");
  assert.equal(plans.status, 200);
  await plans.arrayBuffer();
  const db = await mf.getD1Database("DB");
  await check(null, false);
  const key = "plugin:em-cash:session:" + session;
  const record = { subjects: [{ subjectType: "member", subjectId: subject }], createdAt: new Date().toISOString(), expiresAt: null };
  await db.prepare("INSERT INTO options (name,value) VALUES (?,?)").bind(key, JSON.stringify(record)).run();
  await check(session, true);
  await check(randomUUID(), false);
  await db.prepare("UPDATE options SET value=? WHERE name=?")
    .bind(JSON.stringify({ ...record, expiresAt: "2001-01-01T00:00:00.000Z" }), key).run();
  await check(session, false);
  const admin = await mf.dispatchFetch(api + "admin", {
    method: "POST", headers: { "content-type": "application/json", "x-emdash-request": "1", origin },
    body: JSON.stringify({ type: "page_load", page: "/" }),
  });
  assert.ok([401, 403].includes(admin.status), "Anonymous access to administration must be refused");
  await admin.arrayBuffer();
  assert.equal(external, 0);
  console.log("Visitor, verified reader, missing and expired sessions, private responses and admin boundary passed.");
} finally {
  await mf.dispose();
}
