#!/usr/bin/env node
/**
 * Write the licence notices of everything compiled into the native addon:
 *
 *   node scripts/third-party-notices.mjs <output-file>
 *
 * The crates are the addon's normal (not build or dev) dependencies for this
 * host, as Cargo resolved them from the committed lock file, and the Nim
 * packages are the ones the trace writer is built from. Rust's standard
 * library and Nim's runtime are compiled in too. The notices quote the licence
 * files each one ships; where one ships none, its licence expression and
 * repository stand instead. A dependency that states no licence at all fails
 * the build.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const MANIFEST = path.join(ROOT, "crates", "recorder_native", "Cargo.toml");
const NIM_PACKAGES = ["nim-stew", "nim-results"];
const LICENCE_FILE = /^(licen[cs]e|copying|notice|copyright|unlicense)/i;

const output = process.argv[2];
if (!output) {
  console.error("usage: node scripts/third-party-notices.mjs <output-file>");
  process.exit(2);
}

/** The licence files in `dir`, as one text; empty without any. */
function licenceTexts(dir) {
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENCE_FILE.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .map(
      (name) =>
        `--- ${name}\n${fs.readFileSync(path.join(dir, name), "utf-8").trim()}`,
    )
    .join("\n\n");
}

const rustc = execFileSync("rustc", ["-vV"], { encoding: "utf-8" });
const host = /^host: (.+)$/m.exec(rustc)[1];
const metadata = JSON.parse(
  execFileSync(
    "cargo",
    [
      ...["metadata", "--format-version=1", "--locked"],
      ...["--filter-platform", host, "--manifest-path", MANIFEST],
    ],
    { encoding: "utf-8", maxBuffer: 256 * 1024 * 1024 },
  ),
);
const packages = new Map(metadata.packages.map((p) => [p.id, p]));
const nodes = new Map(metadata.resolve.nodes.map((n) => [n.id, n]));
const reached = new Set();
const queue = [metadata.resolve.root];
while (queue.length > 0) {
  const id = queue.pop();
  if (reached.has(id)) continue;
  reached.add(id);
  for (const dep of nodes.get(id).deps) {
    if (dep.dep_kinds.some((k) => k.kind === null)) queue.push(dep.pkg);
  }
}
reached.delete(metadata.resolve.root);

const entries = [...reached].map((id) => {
  const p = packages.get(id);
  const dir = path.dirname(p.manifest_path);
  // A path dependency is a member of the trace format's workspace, whose
  // licence file is at its root.
  const text =
    licenceTexts(dir) ||
    (p.source === null ? licenceTexts(path.dirname(dir)) : "");
  if (!p.license && !text) {
    throw new Error(`${p.name} ${p.version} states no licence`);
  }
  return {
    title: `${p.name} ${p.version} (${p.license ?? "see below"})`,
    text: text || `Licence: ${p.license}. ${p.repository ?? ""}`,
  };
});
for (const name of NIM_PACKAGES) {
  const text = licenceTexts(path.join(ROOT, "..", name));
  if (!text) throw new Error(`the sibling ${name} holds no licence file`);
  entries.push({ title: name, text });
}

/** The text of an HTML page: rustc ships its licence list as one. */
function htmlText(html) {
  return html
    .replace(/<(style|script|head)[\s\S]*?<\/\1>/g, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#(?:39|x27);/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n\s*\n\s*\n/g, "\n\n")
    .trim();
}
const sysroot = execFileSync("rustc", ["--print", "sysroot"], {
  encoding: "utf-8",
}).trim();
entries.push({
  title: `Rust standard library (${rustc.split("\n")[0]})`,
  text: htmlText(
    fs.readFileSync(
      path.join(sysroot, "share", "doc", "rust", "COPYRIGHT-library.html"),
      "utf-8",
    ),
  ),
});
entries.push({
  title: "Nim runtime and standard library",
  text: fs
    .readFileSync(path.join(ROOT, "scripts", "licences", "nim.txt"), "utf-8")
    .trim(),
});
entries.sort((a, b) => (a.title < b.title ? -1 : a.title > b.title ? 1 : 0));

const rule = "=".repeat(72);
fs.writeFileSync(
  output,
  "The native addon of the CodeTracer JavaScript recorder contains the\n" +
    "following third-party software.\n\n" +
    entries.map((e) => `${rule}\n${e.title}\n\n${e.text}\n`).join("\n"),
);
console.error(`third-party-notices: ${entries.length} entries in ${output}`);
