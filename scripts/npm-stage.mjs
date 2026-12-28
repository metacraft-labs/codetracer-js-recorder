#!/usr/bin/env node
/**
 * Submit the packages in <dist-dir> to npm's staging area, in the order
 * <dist-dir>/order.tsv names them, the recorder last:
 *
 *   NODE_AUTH_TOKEN=... node scripts/npm-stage.mjs <dist-dir>
 *
 * Nothing becomes public by it but, for a package new to npm, a placeholder
 * version 0.0.0-stage. A person compares and approves each staged version
 * with a second factor (docs/npm-release.md,
 * https://docs.npmjs.com/staged-publishing).
 *
 * It can be run again after a run that stopped half-way. What a version is
 * already, published or staged, is asked before anything is submitted, and:
 *   published or staged with the same contents: left alone;
 *   published or staged with other contents: the run stops;
 *   no clear answer: the run stops and says what to look at.
 * A public package's published versions are read from the registry itself.
 * Staged ones are not public: only `npm stage list`, with the token, knows them.
 *
 * With GITHUB_STEP_SUMMARY it writes the list to compare with there.
 * NPM_REGISTRY names another registry than npm's.
 */

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

const dist = process.argv[2];
if (!dist || process.argv.length > 3) {
  console.error("usage: node scripts/npm-stage.mjs <dist-dir>");
  process.exit(2);
}
if (!process.env.NODE_AUTH_TOKEN) {
  console.error("NODE_AUTH_TOKEN is not set: npm needs a token to stage");
  process.exit(2);
}
const registry = (
  process.env.NPM_REGISTRY || "https://registry.npmjs.org"
).replace(/\/$/, "");

class Stop extends Error {}

// npm reads the token from the environment; the file holds only its name.
const home = fs.mkdtempSync(path.join(os.tmpdir(), "npm-stage-"));
const npmrc = path.join(home, "npmrc");
fs.writeFileSync(
  npmrc,
  `//${registry.replace(/^\w+:\/\//, "")}/:_authToken=\${NODE_AUTH_TOKEN}\n`,
);

/** Run npm without an input; its status and its output. */
function npm(...args) {
  const run = spawnSync(
    "npm",
    [...args, "--registry", `${registry}/`, "--userconfig", npmrc],
    {
      cwd: home,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  if (run.error) throw new Stop(`cannot run npm: ${run.error.message}`);
  return run;
}

/** The published versions of `name`: their integrity by version. */
async function published(name) {
  let response;
  try {
    response = await fetch(`${registry}/${name.replace("/", "%2f")}`, {
      headers: { accept: "application/json", "cache-control": "no-cache" },
    });
    if (response.status === 404) return undefined;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const { versions } = await response.json();
    if (!versions || typeof versions !== "object") {
      throw new Error("an answer without versions");
    }
    return new Map(
      Object.entries(versions).map(([v, m]) => [v, m?.dist?.integrity]),
    );
  } catch (error) {
    throw new Stop(
      `cannot tell which versions of ${name} are published (${error.message}); look at https://www.npmjs.com/package/${name}`,
    );
  }
}

/** The staged entries of `name` at `version`. */
function staged(name, version) {
  const run = npm("stage", "list", name, "--json");
  const look = `look at the Staged Packages tab on npmjs.com, or run \`npm stage list ${name}\` logged in`;
  if (run.status !== 0) {
    throw new Stop(
      `cannot tell whether ${name}@${version} is staged already; ${look}\n${run.stderr.trim()}`,
    );
  }
  let entries;
  try {
    entries = JSON.parse(run.stdout);
  } catch {
    entries = undefined;
  }
  if (!Array.isArray(entries)) {
    throw new Stop(`npm stage list ${name} gave no list; ${look}`);
  }
  // An entry that does not say what it is may be this very version: passing it
  // over would stage the version a second time.
  for (const entry of entries) {
    for (const field of ["packageName", "version", "shasum"]) {
      if (typeof entry?.[field] !== "string") {
        throw new Stop(
          `npm stage list ${name} gave an entry without a ${field}; ${look}`,
        );
      }
    }
    if (entry.packageName !== name) {
      throw new Stop(
        `npm stage list ${name} answered with an entry of ${entry.packageName}; ${look}`,
      );
    }
  }
  return entries.filter((entry) => entry.version === version);
}

/** Submit one tarball; the id under which it waits for approval. */
function submit(spec, tarball) {
  const run = npm(
    ...["stage", "publish", tarball, "--access", "public"],
    ...["--ignore-scripts", "--json"],
  );
  if (run.status !== 0) {
    throw new Stop(`npm did not stage ${spec}\n${run.stderr.trim()}`);
  }
  const id = /"stageId": *"([^"]+)"/.exec(run.stdout)?.[1];
  if (!id)
    throw new Stop(`npm gave no stage id for ${spec}: look at npmjs.com`);
  return id;
}

const packages = fs
  .readFileSync(path.join(dist, "order.tsv"), "utf-8")
  .split("\n")
  .filter((line) => line !== "")
  .map((line) => {
    const [spec, file] = line.split("\t");
    const at = spec.lastIndexOf("@");
    const tarball = path.resolve(dist, path.basename(file ?? ""));
    const bytes = fs.readFileSync(tarball);
    return {
      ...{
        spec,
        name: spec.slice(0, at),
        version: spec.slice(at + 1),
        tarball,
      },
      integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
      // What npm shows for a staged version.
      shasum: createHash("sha1").update(bytes).digest("hex"),
      state: "not submitted",
    };
  });

let problem;
try {
  if (packages.length === 0) throw new Stop("order.tsv names no package");
  // Ask about all of them first: a run that must stop then stages nothing.
  for (const p of packages) {
    const versions = await published(p.name);
    if (versions?.has(p.version)) {
      if (versions.get(p.version) !== p.integrity) {
        throw new Stop(
          `${p.spec} is published with other contents; raise the version`,
        );
      }
      p.state = "published already";
      continue;
    }
    // Staging a package creates it, so npm has nothing staged for one it does
    // not know.
    const [entry, second] = versions ? staged(p.name, p.version) : [];
    if (second) throw new Stop(`${p.spec} is staged twice; look at npmjs.com`);
    if (!entry) continue;
    if (entry.shasum !== p.shasum) {
      throw new Stop(
        `${p.spec} is staged with other contents (sha1 ${entry.shasum}, ours is ${p.shasum}); reject it first: npm stage reject ${entry.id}`,
      );
    }
    p.state = `staged already, ${entry.id}`;
  }
  for (const p of packages) {
    if (p.state === "not submitted") {
      p.state = `staged, ${submit(p.spec, p.tarball)}`;
    }
    console.log(`npm-stage: ${p.spec}: ${p.state}`);
  }
} catch (error) {
  if (!(error instanceof Stop)) throw error;
  problem = error.message;
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

if (process.env.GITHUB_STEP_SUMMARY) {
  const rows = packages.map(
    (p, i) =>
      `| ${i + 1} | ${p.name} | ${p.version} | \`${p.integrity}\` | \`${p.shasum}\` | ${p.state} |`,
  );
  fs.appendFileSync(
    process.env.GITHUB_STEP_SUMMARY,
    [
      "## Staged on npm, waiting for approval",
      "",
      "Compare and approve in this order (docs/npm-release.md).",
      "",
      "| | Package | Version | sha512 | sha1, as npm shows it | State |",
      "| - | - | - | - | - | - |",
      ...rows,
      "",
      ...(problem ? [`**Stopped:** ${problem.split("\n")[0]}`, ""] : []),
    ].join("\n"),
  );
}
if (problem) {
  console.error(`::error::${problem}`);
  process.exit(1);
}
console.log(
  `npm-stage: all ${packages.length} packages are staged or published`,
);
