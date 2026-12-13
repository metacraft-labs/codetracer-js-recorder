#!/usr/bin/env node
/**
 * The npm channel of the recorder's packaging recipes: `just build-package
 * npm` packs with it and `just verify-package npm` verifies with it.
 *
 *   node scripts/npm-package.mjs pack   <dist-dir> [<package-dir>]
 *   node scripts/npm-package.mjs verify <dist-dir> [<package-dir>]
 *   node scripts/npm-package.mjs installable [<package-dir>]
 *
 * <package-dir> is the package the channel publishes, by default
 * packages/cli (`@codetracer/cli`): the workspace that holds the recorder's
 * entry point, the `codetracer-js-recorder` bin. Never the repository root:
 * that is the npm workspace root, which is private, so npm refuses to publish
 * it (EPRIVATE), and whose tarball holds every workspace's sources and no
 * built entry point.
 *
 * pack   replaces every .tgz in <dist-dir> with the package's tarball, so the
 *        directory holds exactly the artifact .github/workflows/publish-npm.yml
 *        publishes (`npm publish dist/*.tgz`). It refuses a package that npm
 *        would not publish as the recorder: a private one, or one without the
 *        `codetracer-js-recorder` bin.
 *
 * verify fails unless <dist-dir> holds one .tgz, the package's, and
 *        `npm pack --dry-run` of the package matches it: the same name,
 *        version, files and integrity. npm packs deterministically (fixed
 *        mtimes; each file's mode is the one on disk, which pack and verify
 *        read alike), so a tarball packed from other files, or from files
 *        that have changed since, has another integrity. It also fails
 *        unless npm publishes the package with the recorder's entry point:
 *        the package is not private, and its `codetracer-js-recorder` bin is
 *        one of the files it packs. Those are read from the package, because
 *        a matching integrity makes the tarball's package.json the package's
 *        own, byte for byte.
 *
 *        npm's own dry runs check neither. `npm publish --dry-run` never reads
 *        `private` (npm reads it only when it uploads), and
 *        `npm publish --workspace` skips a private workspace with a warning
 *        and exits 0.
 *
 * installable fails while a runtime dependency of <package-dir> (its
 *        `dependencies`, `optionalDependencies` or `peerDependencies`) is a
 *        private package of this repository's npm workspaces. npm cannot
 *        install such a dependency from the registry, so a published
 *        package that names one cannot be installed (E404), and a published
 *        version can never be published again. publish-npm.yml runs it
 *        before it uploads, so the channel fails closed until those packages
 *        are published or bundled; neither pack nor verify checks it.
 *
 * Both run npm offline and without lifecycle scripts: building is `just
 * build`'s job, and verification never installs, uploads or contacts a
 * registry.
 *
 * Exit status: 0 on success; 1 when a check fails, each failure printed to
 * stderr as a `::error::` line (a GitHub Actions error annotation); 2 on bad
 * usage.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** The package the npm channel publishes: the one holding the entry point. */
const RECORDER_PACKAGE = path.join(REPO_ROOT, "packages", "cli");

/** The recorder's entry point: the bin the published package must install. */
const ENTRY_POINT = "codetracer-js-recorder";

const USAGE =
  "usage: node scripts/npm-package.mjs <pack|verify> <dist-dir> [<package-dir>]\n" +
  "       node scripts/npm-package.mjs installable [<package-dir>]";

/**
 * Run npm with `args` in `cwd` and return what it printed on stdout; throw,
 * with its stderr, when it fails.
 *
 * The npm is the one running the caller when npm runs it (`npm_execpath`
 * names npm's script, which node runs directly), else `npm` from PATH. On
 * Windows that `npm` is a `.cmd` shim, which Node runs only through a shell
 * (https://nodejs.org/api/child_process.html#spawning-bat-and-cmd-files-on-windows),
 * so arguments with spaces are quoted for cmd.exe there.
 */
function npm(args, cwd) {
  const cli = process.env.npm_execpath;
  const viaNode = Boolean(cli && /npm-cli\.[cm]?js$/.test(cli));
  const viaShell = !viaNode && process.platform === "win32";
  const command = viaNode ? process.execPath : "npm";
  const argv = viaNode
    ? [cli, ...args]
    : viaShell
      ? args.map((arg) => (/\s/.test(arg) ? `"${arg}"` : arg))
      : args;
  const run = spawnSync(command, argv, {
    cwd,
    encoding: "utf-8",
    shell: viaShell,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (run.error) throw new Error(`cannot run npm: ${run.error.message}`);
  if (run.status !== 0) {
    throw new Error(
      `npm ${args.join(" ")} (in ${cwd}) exited ${run.status ?? run.signal}:\n` +
        run.stderr.trim(),
    );
  }
  return run.stdout;
}

/**
 * What `npm pack --json` reports for the one package it packs (or, with
 * `--dry-run`, would pack): `name`, `version`, `filename`, `integrity`,
 * `entryCount` and `files` (each with `path`, `size` and `mode`).
 */
function packReport(args, cwd) {
  const stdout = npm(
    ["pack", "--json", "--offline", "--ignore-scripts", ...args],
    cwd,
  );
  let reports;
  try {
    reports = JSON.parse(stdout);
  } catch {
    throw new Error(`npm pack --json (in ${cwd}) printed no JSON:\n${stdout}`);
  }
  if (!Array.isArray(reports) || reports.length !== 1) {
    throw new Error(`npm pack --json (in ${cwd}) did not report one package`);
  }
  return reports[0];
}

/** The manifest of the package in `dir`. */
function readManifest(dir) {
  return JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf-8"));
}

/**
 * A manifest's bins by name. npm reads a string `bin` as the one bin named
 * after the package, without its scope
 * (https://docs.npmjs.com/cli/v10/configuring-npm/package-json#bin).
 */
function bins(manifest) {
  if (typeof manifest.bin === "string") {
    return { [String(manifest.name).replace(/^@[^/]+\//, "")]: manifest.bin };
  }
  return manifest.bin && typeof manifest.bin === "object" ? manifest.bin : {};
}

/** A bin's target as npm lists it among a package's files. */
function packagePath(target) {
  return path.posix.normalize(target.replaceAll("\\", "/"));
}

/**
 * Why npm would not publish the package as the recorder: it is private, or it
 * declares no `codetracer-js-recorder` bin, or (when the files that a pack of
 * it holds are given) that bin is not one of them.
 */
function publishProblems(manifest, files) {
  const problems = [];
  const name = manifest.name ?? "the package";
  if (manifest.private) {
    problems.push(`${name} is private: npm refuses to publish it (EPRIVATE)`);
  }
  const target = bins(manifest)[ENTRY_POINT];
  if (typeof target !== "string") {
    problems.push(
      `${name} declares no ${ENTRY_POINT} bin, the recorder's entry point`,
    );
  } else if (files && !files.has(packagePath(target))) {
    problems.push(
      `the ${ENTRY_POINT} bin, ${packagePath(target)}, is not in the package's files`,
    );
  }
  return problems;
}

/** The runtime dependency fields of a manifest: what npm installs with it. */
const RUNTIME_DEPENDENCY_FIELDS = [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
];

/**
 * The names of this repository's private workspace packages: the packages
 * the root manifest's `workspaces` lists whose own manifest is private
 * (https://docs.npmjs.com/cli/v10/using-npm/workspaces).
 */
function privateWorkspacePackages() {
  const names = new Set();
  for (const workspace of readManifest(REPO_ROOT).workspaces ?? []) {
    const manifest = readManifest(path.join(REPO_ROOT, workspace));
    if (manifest.private) names.add(manifest.name);
  }
  return names;
}

/**
 * Why npm could not install the package once published: a runtime
 * dependency it names is a private workspace package, which no registry
 * holds.
 */
function installProblems(manifest) {
  const name = manifest.name ?? "the package";
  const unpublished = privateWorkspacePackages();
  const problems = [];
  for (const field of RUNTIME_DEPENDENCY_FIELDS) {
    for (const dependency of Object.keys(manifest[field] ?? {})) {
      if (unpublished.has(dependency)) {
        problems.push(
          `${name}'s ${field} name ${dependency}, a private workspace ` +
            `package npm cannot install from the registry, so ${name} ` +
            `could not be installed once published`,
        );
      }
    }
  }
  return problems;
}

/** The names of the .tgz files in `dir`, sorted; none when it is missing. */
function tarballs(dir) {
  if (!fs.existsSync(dir)) return [];
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".tgz"))
    .sort();
}

/** Up to five paths, then how many more. */
function some(paths) {
  const shown = paths.slice(0, 5).join(", ");
  return paths.length > 5 ? `${shown} and ${paths.length - 5} more` : shown;
}

/** How the tarball's report `got` differs from the package's `want`. */
function differences(want, got) {
  const found = [];
  for (const key of ["name", "version"]) {
    if (want[key] !== got[key]) {
      found.push(`${key} ${got[key]} where the package has ${want[key]}`);
    }
  }
  const wantFiles = new Map(want.files.map((file) => [file.path, file]));
  const gotFiles = new Map(got.files.map((file) => [file.path, file]));
  const missing = [...wantFiles.keys()].filter((p) => !gotFiles.has(p));
  const extra = [...gotFiles.keys()].filter((p) => !wantFiles.has(p));
  const changed = [...wantFiles.keys()].filter((p) => {
    const ours = gotFiles.get(p);
    const theirs = wantFiles.get(p);
    return ours && (ours.size !== theirs.size || ours.mode !== theirs.mode);
  });
  if (missing.length > 0) found.push(`lacks ${some(missing)}`);
  if (extra.length > 0) found.push(`also holds ${some(extra)}`);
  if (changed.length > 0) {
    found.push(`holds another size or mode of ${some(changed)}`);
  }
  if (want.integrity !== got.integrity) {
    found.push(
      `its integrity is ${got.integrity}, the package packs to ${want.integrity}`,
    );
  }
  return found;
}

/** Print each problem as an error annotation; the exit status of a failure. */
function fail(problems) {
  for (const problem of problems) console.error(`::error::${problem}`);
  return 1;
}

function pack(distDir, packageDir) {
  const problems = publishProblems(readManifest(packageDir));
  if (problems.length > 0) {
    return fail(
      problems.map((p) => `${p}; the npm channel does not pack ${packageDir}`),
    );
  }
  fs.mkdirSync(distDir, { recursive: true });
  // dist/ holds the channel's one artifact: publish-npm.yml publishes
  // dist/*.tgz, and verify fails on a second tarball.
  for (const stale of tarballs(distDir)) fs.rmSync(path.join(distDir, stale));
  const report = packReport(
    ["--pack-destination", path.resolve(distDir)],
    packageDir,
  );
  const tarball = path.join(distDir, report.filename);
  if (!fs.existsSync(tarball)) {
    return fail([`npm pack reported ${tarball} but did not write it`]);
  }
  console.log(
    `[pack] ${tarball}: ${report.name}@${report.version}, ${report.entryCount} files`,
  );
  return 0;
}

function verify(distDir, packageDir) {
  const want = packReport(["--dry-run"], packageDir);
  const manifest = readManifest(packageDir);
  const problems = publishProblems(
    manifest,
    new Set(want.files.map((file) => file.path)),
  );
  const found = tarballs(distDir);
  if (found.length === 0) {
    problems.push(
      `${distDir} holds no .tgz: run \`just build-package npm\` first`,
    );
  } else if (!found.includes(want.filename)) {
    problems.push(`${distDir} holds no ${want.filename}`);
  }
  for (const other of found.filter((name) => name !== want.filename)) {
    problems.push(
      `${path.join(distDir, other)} is not the recorder package's tarball ` +
        `(${want.filename}): publish-npm.yml publishes every dist/*.tgz, ` +
        `so ${distDir} must hold that tarball alone`,
    );
  }
  const tarball = path.join(distDir, want.filename);
  if (found.includes(want.filename)) {
    // Run outside the package, so that npm reads only the tarball.
    const got = packReport(
      ["--dry-run", path.resolve(tarball)],
      path.resolve(distDir),
    );
    const mismatches = differences(want, got);
    if (mismatches.length > 0) {
      problems.push(
        `${tarball} does not match \`npm pack --dry-run\` of ${packageDir}: ` +
          mismatches.join("; "),
      );
    }
  }
  if (problems.length > 0) return fail(problems);
  console.log(
    `[verify] ${tarball} OK: ${want.name}@${want.version}, ` +
      `${want.entryCount} files, ${ENTRY_POINT} -> ` +
      packagePath(bins(manifest)[ENTRY_POINT]),
  );
  return 0;
}

function installable(packageDir) {
  const manifest = readManifest(packageDir);
  const problems = installProblems(manifest);
  if (problems.length > 0) return fail(problems);
  console.log(
    `[installable] ${manifest.name}: no runtime dependency is a private ` +
      `workspace package`,
  );
  return 0;
}

function main(args) {
  if (args[0] === "installable") {
    if (args.length > 2) {
      console.error(USAGE);
      return 2;
    }
    try {
      return installable(path.resolve(args[1] ?? RECORDER_PACKAGE));
    } catch (error) {
      return fail([error instanceof Error ? error.message : String(error)]);
    }
  }
  const [command, distDir, packageDir = RECORDER_PACKAGE, ...extra] = args;
  if (!["pack", "verify"].includes(command) || !distDir || extra.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const run = command === "pack" ? pack : verify;
  try {
    return run(distDir, path.resolve(packageDir));
  } catch (error) {
    return fail([error instanceof Error ? error.message : String(error)]);
  }
}

process.exitCode = main(process.argv.slice(2));
