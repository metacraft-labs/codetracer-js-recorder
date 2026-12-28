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
 * It reads the tarballs itself and accepts only the plainest form, the one npm
 * packs these packages in: regular files, each once, all under package/. npm
 * drops the first folder of a path whatever its name, so an entry like
 * x/package.json would replace the manifest that was checked; and two readers
 * can disagree about links, long-name records and damaged headers.
 *
 * Needs only node; installs nothing and runs nothing from the packages.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as zlib from "node:zlib";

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

/**
 * The files of a tarball by path; throws on anything but the plain form. The
 * layout is POSIX ustar's:
 * https://pubs.opengroup.org/onlinepubs/9799919799/utilities/pax.html#tag_20_94_13_06
 */
function readTarball(file) {
  const tar = zlib.gunzipSync(fs.readFileSync(file));
  const files = new Map();
  let at = 0;
  for (; at + 512 <= tar.length; ) {
    const header = tar.subarray(at, at + 512);
    if (header.every((byte) => byte === 0)) break;
    const text = (from, size) => {
      const field = header.subarray(from, from + size);
      const end = field.indexOf(0);
      return field.toString("latin1", 0, end === -1 ? size : end);
    };
    const octal = (from, size) => {
      const digits = text(from, size).trim();
      if (!/^[0-7]+$/.test(digits)) throw new Error("a damaged header");
      return Number.parseInt(digits, 8);
    };
    let sum = 0;
    header.forEach((byte, i) => (sum += i >= 148 && i < 156 ? 32 : byte));
    if (sum !== octal(148, 8)) throw new Error("a damaged header");
    const prefix = text(345, 155);
    const name = (prefix ? `${prefix}/` : "") + text(0, 100);
    if (header[156] !== 0x30) {
      throw new Error(`${JSON.stringify(name)} is no regular file`);
    }
    const parts = name.split("/");
    if (
      parts.length < 2 ||
      parts[0] !== "package" ||
      parts.some((part) => !/^[\w@.+-]+$/.test(part) || /^\.\.?$/.test(part))
    ) {
      throw new Error(`${JSON.stringify(name)} is no path under package/`);
    }
    if (files.has(name)) throw new Error(`${name} is in it twice`);
    const size = octal(124, 12);
    if (at + 512 + size > tar.length) throw new Error(`${name} is cut off`);
    files.set(name, tar.subarray(at + 512, at + 512 + size));
    at += 512 + Math.ceil(size / 512) * 512;
  }
  if (tar.subarray(at).some((byte) => byte !== 0)) {
    throw new Error("something after its end");
  }
  return files;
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
    const packed = readTarball(path.join(dist, file)).get(
      "package/package.json",
    );
    if (!packed) throw new Error("no package/package.json");
    manifest = JSON.parse(packed.toString("utf-8"));
  } catch (error) {
    problems.push(`${file} is no plain package: ${error.message}`);
    continue;
  }
  // npm takes any of its settings from here, the registry and the tag too.
  const settings = Object.keys(manifest.publishConfig ?? {});
  if (settings.some((key) => key !== "access")) {
    problems.push(`${file} has a publishConfig of ${settings.join(", ")}`);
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
