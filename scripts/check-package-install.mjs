/**
 * Proves the EmDash Memberships package installs into a site outside this workspace.
 *
 *   pnpm check:install            (add --keep to leave the temp directory)
 *   pnpm check:install --upgrade (also upgrade a disposable 0.5.2 site with its existing data)
 *   CHECK_INSTALL_PEERS="emdash@1.6.0 astro@7.4.13" pnpm check:install
 *                                 (install against other peer versions)
 *   pnpm check:install /absolute/path/to/the-release.tgz
 *
 * 1. Uses the supplied release artifact, or builds and packs `packages/em-cash-plugin`.
 * 2. Checks the tarball holds only dist, the components, the stylesheet, the
 *    bin, LICENSE, README.md and package.json, and nothing that looks like a key.
 * 3. Creates a throwaway project in the OS temp directory, installs the
 *    tarball there together with the peers a site already has (emdash,
 *    astro, react, at the versions this repo uses), and checks that:
 *    - the main entry, /site, /admin, every component, the stylesheet and
 *      the bin resolve to files that exist;
 *    - every import inside the components resolves;
 *    - the main entry imports and builds a descriptor with the unchanged
 *      plugin ID;
 *    - the bin runs;
 *    - there is exactly one copy of emdash, astro and react, and one version
 *      of @emdash-cms/admin and @emdash-cms/blocks.
 * 4. Deletes the temp directory, also when a check fails.
 */
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readReleasePost } from "./membership-release-notes.mjs";

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const packageDir = path.join(projectRoot, "packages", "em-cash-plugin");
const manifest = JSON.parse(readFileSync(path.join(packageDir, "package.json"), "utf8"));
const name = manifest.name;
const keep = process.argv.includes("--keep");
const artifacts = process.argv.slice(2).filter(arg => !arg.startsWith("--"));
if (artifacts.length > 1) throw new Error("Pass at most one release tarball.");

const ALLOWED_TOP = new Set(["dist", "components", "styles", "bin", "LICENSE", "README.md", "package.json"]);
const REQUIRED_FILES = [
	"package.json",
	"LICENSE",
	"README.md",
	"dist/index.js",
	"dist/index.d.ts",
	"dist/site.js",
	"dist/site.d.ts",
	"dist/admin.js",
	"dist/admin.d.ts",
	"dist/node-downloads.js",
	"dist/node-downloads.d.ts",
	"components/DownloadButton.astro",
	"components/EmCashBillingChanges.astro",
	"components/EmCashGifts.astro",
	"components/EmCashPurchaseVerification.astro",
	"components/EmCashSignInCheck.astro",
	"components/EmCashTeams.astro",
	"dist/event-receiver.js",
	"dist/event-receiver.d.ts",
	"components/EmCashSubscribe.astro",
	"components/EmCashMembership.astro",
	"components/EmCashBillingChanges.astro",
	"components/EmCashPaywall.astro",
	"components/EmCashProfileFields.astro",
	"styles/em-cash.css",
	"bin/em-cash-protected-search.mjs",
	"bin/em-cash-members.mjs",
	"bin/lib/protected-search.mjs",
	"bin/emdash-memberships.mjs",
	"bin/lib/init.mjs",
	"bin/lib/doctor.mjs",
	"bin/templates/membership.astro",
	"bin/templates/membership-checkout.ts",
	"bin/templates/account.astro",
	"bin/templates/article-slug.astro",
];
// Names a stray file might have. Matched against the whole path.
const FORBIDDEN = [/\.test\./, /\.spec\./, /\.map$/, /(^|\/)\.env/, /(^|\/)test-utils\./, /\.tsbuildinfo$/];
// Real keys, not the prefixes the code checks for.
const SECRET = /\b(sk|rk)_(test|live)_[A-Za-z0-9]{16,}|\bwhsec_[A-Za-z0-9]{16,}/;

let failures = 0;
function check(ok, message) {
	console.log(`${ok ? "pass" : "FAIL"}  ${message}`);
	if (!ok) failures += 1;
	return ok;
}

function run(command, args, options = {}) {
	const result = spawnSync(command, args, {
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
		...options,
	});
	if (result.status !== 0) {
		throw new Error(
			`${command} ${args.join(" ")} failed (${result.status}):\n${[result.stderr, result.stdout].filter(Boolean).join("\n").trim()}`,
		);
	}
	return result.stdout;
}

// "name@version" pairs that replace the workspace's versions, so the
// package can be checked against a newer EmDash or Astro than this repo runs.
const peerOverrides = new Map(
	(process.env.CHECK_INSTALL_PEERS ?? "")
		.split(/[\s,]+/)
		.filter(Boolean)
		.map((pair) => {
			const at = pair.lastIndexOf("@");
			if (at <= 0) throw new Error(`CHECK_INSTALL_PEERS: "${pair}" is not name@version.`);
			return [pair.slice(0, at), pair.slice(at + 1)];
		}),
);

/** The version of a package as installed in this repo, so the temp install stays offline-friendly. */
function workspaceVersion(dependency) {
	if (peerOverrides.has(dependency)) return peerOverrides.get(dependency);
	// Read by path: not every package exports its package.json.
	const file = path.join(projectRoot, "node_modules", dependency, "package.json");
	return JSON.parse(readFileSync(file, "utf8")).version;
}

// The real path: on macOS the temp directory is behind a /var -> /private/var link,
// which pnpm's relative symlinks trip over.
const tempRoot = mkdtempSync(path.join(realpathSync(os.tmpdir()), "em-cash-install-check-"));
const cleanUp = () => {
	if (!keep) rmSync(tempRoot, { recursive: true, force: true });
};
process.once("SIGINT", () => {
	cleanUp();
	process.exit(130);
});

try {
	if (tempRoot.startsWith(projectRoot)) throw new Error("The temp directory must be outside the workspace.");

	const packDir = path.join(tempRoot, "pack");
	if (artifacts.length) {
		const supplied = realpathSync(artifacts[0]);
		mkdirSync(packDir);
		copyFileSync(supplied, path.join(packDir, path.basename(supplied)));
	} else {
		run("pnpm", ["pack", "--pack-destination", packDir], { cwd: packageDir });
	}
	const tarballs = readdirSync(packDir).filter((file) => file.endsWith(".tgz"));
	if (tarballs.length !== 1) throw new Error(`Expected one tarball, found ${tarballs.length}.`);
	const tarball = path.join(packDir, tarballs[0]);
	const sizeKb = (readFileSync(tarball).length / 1024).toFixed(1);
	console.log(`Checking ${tarballs[0]} (${sizeKb} KiB)`);

	// 2. What is in it.
	const entries = run("tar", ["-tzf", tarball])
		.split("\n")
		.filter(Boolean)
		.map((entry) => entry.replace(/^package\//, ""));
	const files = entries.filter((entry) => !entry.endsWith("/"));
	const strays = files.filter((file) => !ALLOWED_TOP.has(file.split("/")[0]));
	check(strays.length === 0, `only dist, components, styles, bin, LICENSE, README.md and package.json${strays.length ? ` (also: ${strays.join(", ")})` : ""}`);
	const forbidden = files.filter((file) => FORBIDDEN.some((pattern) => pattern.test(file)));
	check(forbidden.length === 0, `no tests, source maps, test helpers or .env files${forbidden.length ? ` (found: ${forbidden.join(", ")})` : ""}`);
	const missing = REQUIRED_FILES.filter((file) => !files.includes(file));
	check(missing.length === 0, `every entry point is packed${missing.length ? ` (missing: ${missing.join(", ")})` : ""}`);

	const unpacked = path.join(tempRoot, "unpacked");
	run("mkdir", ["-p", unpacked]);
	run("tar", ["-xzf", tarball, "-C", unpacked]);
	// The file names only, never the match: it could be a real key.
	const withSecrets = files.filter((file) => SECRET.test(readFileSync(path.join(unpacked, "package", file), "utf8")));
	check(withSecrets.length === 0, `nothing that looks like a Stripe key or webhook secret${withSecrets.length ? ` (in: ${withSecrets.join(", ")})` : ""}`);
	const packedManifest = JSON.parse(readFileSync(path.join(unpacked, "package", "package.json"), "utf8"));
	// Older registry artifacts predate bundled notes. Check every new pack and
	// any supplied artifact whose manifest includes the release-note pack step.
	if (!artifacts.length || packedManifest.scripts?.prepack?.includes("membership-release-notes.mjs pack")) {
		const notes = path.join(unpacked, "package", "dist", "RELEASE-NOTES.md");
		check(existsSync(notes) && readFileSync(notes, "utf8") === readReleasePost(packedManifest.version).body, "the npm tarball contains the versioned release post");
	}
	check(packedManifest.name === "@simplethingsltd/emdash-memberships" && packedManifest.version === manifest.version, `packed as ${packedManifest.name}@${packedManifest.version}`);
	check(packedManifest.license === "MIT", `license is ${packedManifest.license}`);
	check(!JSON.stringify(packedManifest).includes("workspace:"), "no workspace: ranges left in the packed manifest");
	for (const peer of ["emdash", "astro", "react", "@emdash-cms/admin", "@emdash-cms/blocks"]) {
		check(Boolean(packedManifest.peerDependencies?.[peer]) && !packedManifest.dependencies?.[peer], `${peer} is a peer dependency, not a dependency`);
	}

	// 3. A site outside the workspace.
	const site = path.join(tempRoot, "site");
	run("mkdir", ["-p", site]);
	writeFileSync(
		path.join(site, "package.json"),
		`${JSON.stringify({ name: "em-cash-install-check-site", private: true, type: "module" }, null, 2)}\n`,
	);
	const peerNames = ["emdash", "astro", "react", "react-dom", ...[...peerOverrides.keys()].filter((peer) => !["emdash", "astro", "react", "react-dom"].includes(peer))];
	const peers = peerNames.map((peer) => `${peer}@${workspaceVersion(peer)}`);
	console.log(`Installing the tarball with ${peers.join(", ")} into ${site}`);
	run(
		"pnpm",
		[
			"add",
			tarball,
			...peers,
			// pnpm's defaults otherwise, as a site would install it. Install
			// scripts are skipped: nothing here needs a native build.
			"--prefer-offline",
			"--ignore-scripts",
		],
		{ cwd: site },
	);

	const probe = path.join(site, "probe.mjs");
	writeFileSync(
		probe,
		`import { existsSync, readFileSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import path from "node:path";
const name = ${JSON.stringify(name)};
const specifiers = ["", "/site", "/admin", "/events", "/components/EmCashSubscribe.astro", "/components/EmCashMembership.astro", "/components/EmCashBillingChanges.astro", "/components/EmCashPaywall.astro", "/components/EmCashProfileFields.astro", "/styles.css", "/package.json"];
const resolved = {};
const packedComponents = ${JSON.stringify(files.filter(file => file.startsWith("components/") && file.endsWith(".astro")).map(file => "/" + file))};
specifiers.push("/node-downloads", ...packedComponents.filter(component => !specifiers.includes(component)));
for (const suffix of specifiers) {
	try {
		const file = fileURLToPath(import.meta.resolve(name + suffix));
		resolved[suffix || "."] = existsSync(file) ? file : "missing:" + file;
	} catch (error) {
		resolved[suffix || "."] = "error:" + error.message;
	}
}
// Every import a component makes, resolved from where the component sits.
const componentImports = {};
for (const suffix of specifiers.filter((s) => s.endsWith(".astro"))) {
	const file = fileURLToPath(import.meta.resolve(name + suffix));
	const source = readFileSync(file, "utf8");
	const frontmatter = source.split("---")[1] ?? "";
	for (const [, spec] of frontmatter.matchAll(/from\\s+"([^"]+)"/g)) {
		const ok = spec.startsWith(".") ? existsSync(path.resolve(path.dirname(file), spec)) : null;
		componentImports[suffix + " -> " + spec] = ok;
	}
}
// Which copy of a package a module in \${from} would load: the nearest
// node_modules entry above its real path, as Node and Vite resolve it.
function copyFrom(from, dependency) {
	let dir = realpathSync(from);
	for (;;) {
		const candidate = path.join(dir, "node_modules", dependency);
		if (existsSync(path.join(candidate, "package.json"))) return realpathSync(candidate);
		const parent = path.dirname(dir);
		if (parent === dir) return null;
		dir = parent;
	}
}
const pluginDir = path.dirname(fileURLToPath(import.meta.resolve(name + "/package.json")));
const emdashDir = copyFrom(process.cwd(), "emdash");
const shared = {};
for (const dependency of ["@emdash-cms/admin", "@emdash-cms/blocks"]) {
	shared[dependency] = { plugin: copyFrom(pluginDir, dependency), emdash: emdashDir && copyFrom(emdashDir, dependency) };
}
const mod = await import(name);
const { verifyMembershipDelivery } = await import(name + "/events");
const descriptor = mod.emCashPlugin({ defaultPriceUsd: 2 });
const plugin = mod.createPlugin(JSON.parse(JSON.stringify(descriptor.options)));
let refused = false;
try { mod.emCashPlugin({ currency: "gbp" }); } catch { refused = true; }
console.log(JSON.stringify({ shared, resolved, componentImports, verifier: typeof verifyMembershipDelivery, descriptor: { id: descriptor.id, entrypoint: descriptor.entrypoint, adminEntry: descriptor.adminEntry, options: descriptor.options }, plugin: { id: plugin.id, version: plugin.version }, refused }));
`,
	);
	const report = JSON.parse(run(process.execPath, [probe], { cwd: site }).trim().split("\n").pop());
	check(report.verifier === "function", "the packed events entry point exports the delivery verifier");
	for (const [specifier, file] of Object.entries(report.resolved)) {
		check(!file.startsWith("missing:") && !file.startsWith("error:"), `${name}${specifier === "." ? "" : specifier} resolves${file.startsWith("error:") || file.startsWith("missing:") ? ` (${file})` : ""}`);
	}
	for (const [edge, ok] of Object.entries(report.componentImports)) {
		if (ok !== null) check(ok, `component import ${edge}`);
	}
	check(
		report.descriptor.id === "em-cash" &&
			report.descriptor.entrypoint === name &&
			report.descriptor.adminEntry === `${name}/admin` &&
			report.descriptor.options?.defaultPriceUsd === 2,
		"the main entry imports and emCashPlugin() gives the em-cash descriptor with its options",
	);
	check(report.plugin.id === "em-cash" && report.plugin.version === manifest.version, "createPlugin() builds the plugin from serialised options");
	check(report.refused, "emCashPlugin() refuses an option it does not know (currency)");
	for (const [dependency, { plugin, emdash }] of Object.entries(report.shared)) {
		check(Boolean(plugin) && plugin === emdash, `the plugin and emdash load the same ${dependency}${plugin === emdash ? "" : ` (plugin: ${plugin}, emdash: ${emdash})`}`);
	}

	const membersBin = path.join(site, "node_modules", ".bin", "em-cash-members");
	if (check(existsSync(membersBin), "the em-cash-members bin is linked")) {
		const help = spawnSync(membersBin, ["--help"], { cwd: site, encoding: "utf8" });
		check(help.status === 0 && help.stdout.includes("em-cash-members members|plans|entitlements|subscriptions|events"), "the installed member CLI lists its commands");
	}
	const binPath = path.join(site, "node_modules", ".bin", "em-cash-protected-search");
	if (check(existsSync(binPath), "the em-cash-protected-search bin is linked")) {
		const help = spawnSync(binPath, ["--help"], { cwd: site, encoding: "utf8" });
		check(help.status === 0 && /Usage: em-cash-protected-search/.test(help.stdout), "the bin runs (--help)");
		const noConfig = spawnSync(binPath, ["local"], { cwd: site, encoding: "utf8" });
		check(noConfig.status === 1 && /No search config/.test(noConfig.stderr), "the bin refuses to run without the site's search config");
	}
	const setupBinPath = path.join(site, "node_modules", ".bin", "emdash-memberships");
	if (check(existsSync(setupBinPath), "the emdash-memberships bin is linked")) {
		const help = spawnSync(setupBinPath, ["--help"], { cwd: site, encoding: "utf8" });
		check(help.status === 0 && /Usage: emdash-memberships <command>/.test(help.stdout), "the bin runs (--help)");
		const dryRun = spawnSync(setupBinPath, ["init", "--dry-run"], { cwd: site, encoding: "utf8" });
		check(dryRun.status === 0 && dryRun.stdout.includes("src/pages/membership.astro"), "init --dry-run lists the scaffolded pages from the packed templates");
		check(!existsSync(path.join(site, "src", "pages", "membership.astro")), "init --dry-run wrote nothing");
		const doctorHelp = spawnSync(setupBinPath, ["doctor", "--help"], { cwd: site, encoding: "utf8" });
		check(doctorHelp.status === 0 && /Usage: emdash-memberships doctor/.test(doctorHelp.stdout), "doctor --help runs from the packed, installed bin");
	}

	const store = readdirSync(path.join(site, "node_modules", ".pnpm"));
	for (const dependency of ["emdash", "astro", "react"]) {
		const copies = store.filter((dir) => dir.startsWith(`${dependency}@`));
		check(copies.length === 1, `one copy of ${dependency} (${copies.length})`);
	}
	// Reported, not failed. @emdash-cms/admin and /blocks are pinned to the
	// emdash release, but each takes zod as a peer, and emdash pins its zod
	// while EmDash Memberships' resolves to the newest 4.x, so pnpm keeps a second
	// variant of the same version. This repo's own lockfile had the same
	// before EmDash Memberships was packaged (decision 30).
	for (const dependency of ["@emdash-cms/admin", "@emdash-cms/blocks"]) {
		const copies = store.filter((dir) => dir.startsWith(`${dependency.replace("/", "+")}@`));
		const versions = new Set(copies.map((dir) => dir.split("@")[2]?.split("_")[0]));
		check(versions.size === 1, `one version of ${dependency} (${[...versions].join(", ")})`);
		// The plugin takes these as peers, so it must share the copy the site's emdash brings.
		check([...versions][0] === workspaceVersion("emdash"), `${dependency} matches emdash ${workspaceVersion("emdash")}`);
		console.log(`note  ${dependency}: ${copies.length} peer variant(s) of that version`);
	}
	if (process.argv.includes("--upgrade")) {
		const { checkMemberUpgrade } = await import("./membership-test/member-tools-upgrade.mjs");
		await checkMemberUpgrade({ site, tarball, run, projectRoot, workspaceVersion, name, version: manifest.version });
	}
	console.log(`\nTarball: ${tarballs[0]}, ${sizeKb} KiB, ${files.length} files`);
} catch (error) {
	failures += 1;
	console.error(`FAIL  ${error instanceof Error ? error.message : String(error)}`);
} finally {
	cleanUp();
	console.log(keep ? `Kept ${tempRoot}` : `Removed ${tempRoot}`);
}

if (failures > 0) {
	console.error(`\n${failures} check(s) failed.`);
	process.exit(1);
}
console.log("\nThe package installs outside the workspace.");
