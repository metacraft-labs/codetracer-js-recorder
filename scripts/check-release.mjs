#!/usr/bin/env node
/**
 * Check the packages in <dist-dir> right before they are uploaded:
 *
 *   node scripts/check-release.mjs <dist-dir> <version>
 *
 * They were built in another job. What is uploaded is decided by each
 * tarball's own package.json, not by its file name or by order.tsv, so this
 * reads that: the directory must hold the packages below and nothing else, all
 * at <version>, and order.tsv must name them in an order in which every
 * package comes after those it needs, the recorder last.
 *
 * Needs only node and tar; installs nothing and runs nothing from the packages.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

/** The recorder: uploaded last, so it never lacks what it needs. */
const RECORDER = "@codetracer/cli";

/** Every package of a release; the build host's native addon is Linux x64. */
const EXPECTED = [
  "@codetracer/recorder-native-linux-x64",
  "@codetracer/boundary-format",
  "@codetracer/instrumenter",
  "@codetracer/runtime-browser",
  "@codetracer/boundary-shim",
  "@codetracer/runtime",
  RECORDER,
];

const [dist, version] = process.argv.slice(2);
if (!dist || !/^\d+\.\d+\.\d+$/.test(version ?? "")) {
  console.error("usage: node scripts/check-release.mjs <dist-dir> <version>");
  process.exit(2);
}

const problems = [];
const lines = fs
  .readFileSync(path.join(dist, "order.tsv"), "utf-8")
  .split("\n");
if (lines.pop() !== "") problems.push("order.tsv does not end with a newline");

const uploaded = [];
const files = new Set();
for (const line of lines) {
  const match =
    /^((@codetracer\/[a-z0-9-]+)@([0-9.]+))\t([a-z0-9.-]+\.tgz)$/.exec(line);
  if (!match) {
    problems.push(`order.tsv has an unexpected line: ${JSON.stringify(line)}`);
    continue;
  }
  const [, , name, listed, file] = match;
  if (files.has(file)) problems.push(`order.tsv names ${file} twice`);
  files.add(file);
  let manifest;
  try {
    manifest = JSON.parse(
      execFileSync(
        "tar",
        ["-xzOf", path.join(dist, file), "package/package.json"],
        { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
      ),
    );
  } catch (error) {
    problems.push(`${file} holds no readable package.json: ${error.message}`);
    continue;
  }
  if (manifest.name !== name) {
    problems.push(`${file} is ${manifest.name}, order.tsv says ${name}`);
  }
  if (manifest.version !== listed || listed !== version) {
    problems.push(
      `${file} is version ${manifest.version}, order.tsv says ${listed}, asked for is ${version}`,
    );
  }
  const needs = { ...manifest.dependencies, ...manifest.optionalDependencies };
  for (const needed of Object.keys(needs)) {
    if (needed.startsWith("@codetracer/") && !uploaded.includes(needed)) {
      problems.push(`${manifest.name} comes before ${needed}, which it needs`);
    }
  }
  uploaded.push(manifest.name);
}

const missing = EXPECTED.filter((name) => !uploaded.includes(name));
const foreign = uploaded.filter((name) => !EXPECTED.includes(name));
if (missing.length > 0) problems.push(`missing: ${missing.join(", ")}`);
if (foreign.length > 0)
  problems.push(`not of the release: ${foreign.join(", ")}`);
if (uploaded.length !== EXPECTED.length) {
  problems.push(`${uploaded.length} packages, expected ${EXPECTED.length}`);
}
if (uploaded.at(-1) !== RECORDER) problems.push(`${RECORDER} is not the last`);
for (const file of fs.readdirSync(dist)) {
  if (!files.has(file) && file !== "order.tsv" && file !== "SHA256SUMS") {
    problems.push(`${file} is not named in order.tsv`);
  }
}

for (const problem of problems) console.error(`::error::${problem}`);
if (problems.length > 0) process.exit(1);
console.log(`check-release: ${uploaded.length} packages at ${version}`);
