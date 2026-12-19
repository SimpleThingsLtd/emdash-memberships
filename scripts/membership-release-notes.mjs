import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse } from "yaml";

const root = fileURLToPath(new URL("../", import.meta.url));
const plugin = "packages/em-cash-plugin";
const site = "sites/emdashmemberships";
const read = path => readFileSync(resolve(root, path), "utf8");
// The standalone source bundle includes the published post without the product site.
const standalone = JSON.parse(read("package.json")).name === "emdash-memberships-source";
const posts = standalone ? "releases" : `${site}/src/releases`;
const manifest = JSON.parse(read(`${plugin}/package.json`));
export const packageName = manifest.name;
export const packageVersion = manifest.version;
export const publicRepository = "SimpleThingsLtd/emdash-memberships";
const notePath = version => `${posts}/${version}.md`;

export function readReleasePost(version) {
  if (!/^\d+\.\d+\.\d+(?:[-+][\w.+-]+)?$/.test(version)) throw new Error(`Invalid release version: ${version}`);
  return parseReleasePost(version, read(notePath(version)));
}

export function parseReleasePost(version, source) {
  const file = notePath(version);
  const header = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(source);
  const fields = header && parse(header[1]);
  if (!fields || typeof fields.title !== "string" || !fields.title.trim() ||
      typeof fields.description !== "string" || !fields.description.trim() ||
      !/^\d{4}-\d{2}-\d{2}$/.test(fields.date) || !Number.isFinite(Date.parse(fields.date)) ||
      new Date(fields.date).toISOString().slice(0, 10) !== fields.date || fields.draft) {
    throw new Error(`Set a title, description and valid release date and finish the draft in ${file}.`);
  }
  const body = source.slice(header[0].length).trim();
  const command = `npm install --save-exact ${packageName}@${version}`;
  if (!body.split(/\r?\n/).some(line => line.trim() === command)) {
    throw new Error(`Include the exact npm install command for ${version} in ${file}.`);
  }
  return {
    title: fields.title,
    body: `${body}\n\n[Release on npm](https://www.npmjs.com/package/${packageName}/v/${version}) · [Website changelog](https://emdashmemberships.com/changelog/${version})\n`,
  };
}

function checkChanges(base) {
  if (!base || /^0+$/.test(base)) return;
  const changed = execFileSync("git", ["diff", "--name-only", "-z", `${base}...HEAD`, "--", plugin, posts], { cwd: root, encoding: "utf8" }).split("\0");
  const packageChanged = changed.some(path =>
    /^packages\/em-cash-plugin\/(?:src\/|bin\/|components\/|styles\/|package\.json$|README\.md$|LICENSE$)/.test(path)
    && !/(?:\/__tests__\/|\/test\/|\.(?:test|spec)\.[^/]+$)/.test(path));
  if (packageChanged && !changed.includes(notePath(packageVersion))) {
    const pending = `${plugin}/UNRELEASED.md`;
    if (!changed.includes(pending) || !existsSync(resolve(root, pending)) || !read(pending).replace(/^#.*$/gm, "").trim()) {
      throw new Error(`Describe the package change in ${pending} or ${notePath(packageVersion)}.`);
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [command = "check", requestedVersion] = process.argv.slice(2);
  if (command === "check" && standalone) {
    readReleasePost(packageVersion);
    checkChanges(process.env.MEMBERSHIPS_NOTES_BASE);
    console.log(`Verified release notes for Memberships ${packageVersion}.`);
  } else if (command === "render") {
    process.stdout.write(readReleasePost(requestedVersion ?? packageVersion).body);
  } else if (command === "pack") {
    writeFileSync(resolve(root, plugin, "dist/RELEASE-NOTES.md"), readReleasePost(packageVersion).body);
  } else if (command === "check") {
    readReleasePost(packageVersion);
    const pinned = JSON.parse(read(`${site}/package.json`)).dependencies[packageName];
    readReleasePost(pinned);
    checkChanges(process.env.MEMBERSHIPS_NOTES_BASE);
    console.log(`Verified release notes for Memberships ${packageVersion} and product-site pin ${pinned}.`);
  } else {
    throw new Error("Usage: node scripts/membership-release-notes.mjs check | pack | render [version]");
  }
}
