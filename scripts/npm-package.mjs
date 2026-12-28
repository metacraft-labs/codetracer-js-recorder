#!/usr/bin/env node
/**
 * The npm channel of the recorder's packaging recipes: `just build-package
 * npm` packs with it and `just verify-package npm` verifies with it.
 *
 *   node scripts/npm-package.mjs pack   <dist-dir> [<package-dir>]
 *   node scripts/npm-package.mjs verify <dist-dir> [<package-dir>]
 *   node scripts/npm-package.mjs installable [<package-dir>]
 *   node scripts/npm-package.mjs order  <dist-dir>
 *
 * Without <package-dir> they work on the RELEASE: packages/cli
 * (`@codetracer/cli`, which holds the recorder's entry point, the
 * `codetracer-js-recorder` bin), every workspace package it needs at run
 * time, and this platform's native addon as
 * `@codetracer/recorder-native-<os>-<cpu>`. Each is packed from a staged copy
 * whose manifest names the exact versions of the others and of every outside
 * dependency (the lock file's); the recorder's also
 * lists the addon's package as an optional dependency. The checkout's own
 * manifest never does: until that package exists, `npm install` would ask
 * the registry for a name nobody has published. `order` prints the
 * release's packages in the order to publish them in, dependencies first and
 * the recorder last: `<name>@<version>`, a tab, and the tarball's absolute
 * path (npm reads `dist/x.tgz` as a GitHub repository, not as a file). With <package-dir>, only that package. Never the repository root:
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
 *        are published or bundled; neither pack nor verify checks it. For
 *        the recorder it also fails while no released CodeTracer opens its
 *        recordings.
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
import * as os from "node:os";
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

/**
 * The Node versions the release declares. The recorder runs a TypeScript
 * program's instrumented sources with their types still in them, which Node
 * strips by default from 22.18 on
 * (https://nodejs.org/docs/latest-v22.x/api/typescript.html). `record` refuses
 * an older one itself (packages/cli/src/node-version.ts). The checkout's
 * manifests do not carry it: package-lock.json would, and the Nix package pins
 * a hash of that.
 */
const NODE_VERSIONS = "^22.18.0 || >=23.6.0";

const USAGE =
  "usage: node scripts/npm-package.mjs <pack|verify> <dist-dir> [<package-dir>]\n" +
  "       node scripts/npm-package.mjs order <dist-dir>\n" +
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

/**
 * The addon a release build writes, and the notices that go with it. The
 * packaging tests put stand-ins elsewhere (CT_RELEASE_ADDON_DIR): what they
 * check must not depend on how the checkout's addon was built.
 */
const ADDON_DIR =
  process.env.CT_RELEASE_ADDON_DIR ||
  path.join(REPO_ROOT, "crates", "recorder_native");

/**
 * The workspace directories of the release, dependencies before the packages
 * that need them, so the recorder is last.
 */
function releaseWorkspaces() {
  const byName = new Map();
  for (const workspace of readManifest(REPO_ROOT).workspaces ?? []) {
    const dir = path.join(REPO_ROOT, workspace);
    byName.set(readManifest(dir).name, dir);
  }
  const ordered = [];
  const visit = (dir) => {
    for (const name of Object.keys(readManifest(dir).dependencies ?? {})) {
      const needed = byName.get(name);
      if (needed && !ordered.includes(needed)) visit(needed);
    }
    if (!ordered.includes(dir)) ordered.push(dir);
  };
  visit(RECORDER_PACKAGE);
  return ordered;
}

/**
 * The version of an outside dependency that package-lock.json holds, which is
 * the one the tests ran with. The release names exactly it: a customer's npm
 * has no lock file of ours and takes the newest version a range allows, and
 * the recorder exchanges syntax trees with `@swc/core`, whose shape changes
 * between minor versions.
 */
function lockedVersion(name) {
  const lock = JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf-8"),
  );
  const version = lock.packages[`node_modules/${name}`]?.version;
  if (!version) throw new Error(`package-lock.json holds no ${name}`);
  return version;
}

function writeManifest(dir, manifest) {
  fs.writeFileSync(
    path.join(dir, "package.json"),
    `${JSON.stringify(manifest, null, 2)}\n`,
  );
}

/** Stage the native addon as this platform's package; its name and version. */
function stageNative(dir, recorder) {
  const notices = path.join(ADDON_DIR, "THIRD-PARTY-NOTICES.txt");
  for (const file of [path.join(ADDON_DIR, "index.node"), notices]) {
    if (!fs.existsSync(file)) {
      throw new Error(
        `${file} is missing: run \`CT_RELEASE_BUILD=1 just build-native\``,
      );
    }
  }
  const manifest = {
    name: `@codetracer/recorder-native-${process.platform}-${process.arch}`,
    version: recorder.version,
    license: recorder.license,
    description: `The native addon of @codetracer/cli for ${process.platform} ${process.arch}`,
    homepage: recorder.homepage,
    repository: { ...recorder.repository, directory: "crates/recorder_native" },
    main: "index.node",
    files: ["index.node", "THIRD-PARTY-NOTICES.txt"],
    os: [process.platform],
    cpu: [process.arch],
    ...(process.platform === "linux" ? { libc: ["glibc"] } : {}),
    // No `engines`: npm silently leaves out an optional dependency whose
    // engines do not match, and the recorder would then miss its addon
    // instead of npm warning about the Node version.
  };
  fs.mkdirSync(dir, { recursive: true });
  for (const name of ["index.node", "THIRD-PARTY-NOTICES.txt"]) {
    fs.copyFileSync(path.join(ADDON_DIR, name), path.join(dir, name));
    fs.chmodSync(path.join(dir, name), 0o644);
  }
  fs.copyFileSync(path.join(REPO_ROOT, "LICENSE"), path.join(dir, "LICENSE"));
  writeManifest(dir, manifest);
  return manifest;
}

/** Stage every package of the release under `root`, in publishing order. */
function stageRelease(root) {
  const workspaces = releaseWorkspaces();
  const versions = new Map(
    workspaces.map((dir) => [
      readManifest(dir).name,
      readManifest(dir).version,
    ]),
  );
  const recorder = readManifest(RECORDER_PACKAGE);
  const nativeDir = path.join(root, "native");
  const native = stageNative(nativeDir, recorder);
  const staged = [nativeDir];
  for (const workspace of workspaces) {
    const dir = path.join(root, path.basename(workspace));
    const manifest = readManifest(workspace);
    fs.mkdirSync(dir, { recursive: true });
    for (const name of [...(manifest.files ?? []), "README.md"]) {
      const from = path.join(workspace, name);
      if (fs.existsSync(from)) {
        fs.cpSync(from, path.join(dir, name), { recursive: true });
      } else if (name !== "README.md") {
        throw new Error(`${from} is missing: run \`just build\` first`);
      }
    }
    fs.copyFileSync(path.join(REPO_ROOT, "LICENSE"), path.join(dir, "LICENSE"));
    manifest.engines = { node: NODE_VERSIONS };
    delete manifest.devDependencies;
    delete manifest.scripts;
    for (const name of Object.keys(manifest.dependencies ?? {})) {
      manifest.dependencies[name] = versions.get(name) ?? lockedVersion(name);
    }
    if (workspace === RECORDER_PACKAGE) {
      manifest.optionalDependencies = { [native.name]: native.version };
    }
    writeManifest(dir, manifest);
    staged.push(dir);
  }
  return staged;
}

/** Run `use` on the staged release, in a directory removed afterwards. */
function withStagedRelease(use) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-npm-release-"));
  try {
    return use(stageRelease(root));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

/** The files a package of the release may hold. */
const EXPECTED_FILE =
  /^(package\.json|LICENSE|README\.md|CHANGELOG\.md|THIRD-PARTY-NOTICES\.txt|index\.node|dist\/.+\.(js|d\.ts))$/;

/** Files the packer never expects under dist/, whatever their extension. */
const TEST_FILE = /(^|\/)(tests?|fixtures?|__tests__)\/|\.(test|spec)\./;

/**
 * What must not reach a customer in the package staged in `dir`: a file of a
 * kind the release does not ship, or a file that names the machine it was
 * built on (its home, this checkout, the Nix store).
 */
function contentProblems(dir, report) {
  const problems = [];
  const machine = [os.homedir(), path.dirname(REPO_ROOT), "/nix/store/"];
  for (const { path: file } of report.files) {
    if (!EXPECTED_FILE.test(file) || TEST_FILE.test(file)) {
      problems.push(`${report.name} holds ${file}, which is no release file`);
    }
    const bytes = fs.readFileSync(path.join(dir, file));
    for (const place of machine) {
      if (bytes.includes(place)) {
        problems.push(
          `${report.name}'s ${file} names the building machine (${place})`,
        );
      }
    }
  }
  return problems;
}

/** The newest glibc the Linux addon may need, which the README states. */
const NEWEST_GLIBC = [2, 34];

/**
 * Why the staged addon would not work for a customer: Node cannot load it, or
 * it needs a newer glibc than the README says. Not asked of the tests'
 * stand-ins.
 */
function addonProblems(dir) {
  if (process.env.CT_RELEASE_ADDON_DIR) return [];
  const addon = path.join(dir, "index.node");
  const problems = [];
  const load = spawnSync(
    process.execPath,
    [
      "-e",
      "if (typeof require(process.argv[1]).startRecording !== 'function') throw new Error('no startRecording')",
      addon,
    ],
    { encoding: "utf-8" },
  );
  if (load.status !== 0) {
    problems.push(`Node cannot load the addon: ${load.stderr.trim()}`);
  }
  if (process.platform === "linux") {
    const text = fs.readFileSync(addon, "latin1");
    for (const [, major, minor] of text.matchAll(/GLIBC_(\d+)\.(\d+)/g)) {
      const newer =
        Number(major) - NEWEST_GLIBC[0] || Number(minor) - NEWEST_GLIBC[1];
      if (newer > 0) {
        problems.push(
          `the addon needs glibc ${major}.${minor}, the README says ${NEWEST_GLIBC.join(".")}`,
        );
        break;
      }
    }
  }
  return problems;
}

function removeTarballs(distDir) {
  fs.mkdirSync(distDir, { recursive: true });
  for (const stale of tarballs(distDir)) fs.rmSync(path.join(distDir, stale));
}

function packRelease(distDir) {
  return withStagedRelease((staged) => {
    const problems = staged.flatMap((dir) => {
      const manifest = readManifest(dir);
      const found = contentProblems(dir, packReport(["--dry-run"], dir));
      if (manifest.private) found.push(`${manifest.name} is private`);
      return found;
    });
    problems.push(...addonProblems(staged[0]));
    problems.push(...publishProblems(readManifest(staged.at(-1))));
    if (problems.length > 0) return fail(problems);
    removeTarballs(distDir);
    for (const dir of staged) {
      const report = packReport(
        ["--pack-destination", path.resolve(distDir)],
        dir,
      );
      console.log(
        `[pack] ${path.join(distDir, report.filename)}: ` +
          `${report.name}@${report.version}, ${report.entryCount} files`,
      );
    }
    return 0;
  });
}

function verifyRelease(distDir) {
  return withStagedRelease((staged) => {
    const problems = addonProblems(staged[0]);
    const expected = new Set();
    for (const dir of staged) {
      const want = packReport(["--dry-run"], dir);
      expected.add(want.filename);
      problems.push(...contentProblems(dir, want));
      if (dir === staged.at(-1)) {
        const files = new Set(want.files.map((file) => file.path));
        problems.push(...publishProblems(readManifest(dir), files));
      }
      const tarball = path.join(distDir, want.filename);
      if (!fs.existsSync(tarball)) {
        problems.push(
          `${distDir} holds no ${want.filename}: run \`just build-package npm\` first`,
        );
        continue;
      }
      const got = packReport(
        ["--dry-run", path.resolve(tarball)],
        path.resolve(distDir),
      );
      const mismatches = differences(want, got);
      if (mismatches.length > 0) {
        problems.push(
          `${tarball} does not match \`npm pack --dry-run\` of ${want.name}: ` +
            mismatches.join("; "),
        );
      }
    }
    for (const other of tarballs(distDir).filter((t) => !expected.has(t))) {
      problems.push(
        `${path.join(distDir, other)} is not one of the recorder package's ` +
          `tarballs (${[...expected].join(", ")})`,
      );
    }
    if (problems.length > 0) return fail(problems);
    console.log(
      `[verify] ${distDir} OK: ${expected.size} packages, ${ENTRY_POINT} in ` +
        [...expected].at(-1),
    );
    return 0;
  });
}

/** Print the release's packages in `distDir` in publishing order. */
function order(distDir) {
  return withStagedRelease((staged) => {
    for (const dir of staged) {
      const { filename, name, version } = packReport(["--dry-run"], dir);
      const tarball = path.resolve(distDir, filename);
      if (!fs.existsSync(tarball)) return fail([`${tarball} is missing`]);
      console.log(`${name}@${version}\t${tarball}`);
    }
    return 0;
  });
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

/**
 * The first released CodeTracer that opens this recorder's recordings, for
 * example "26.12.0"; null while there is none. 26.10.1 refuses them
 * ("unsupported CTFS version"), so a recorder published before that release
 * would be of no use to a customer, and `installable` refuses it.
 */
const OPENED_BY_CODETRACER = null;

function installable(packageDir) {
  const manifest = readManifest(packageDir);
  const problems = installProblems(manifest);
  if (packageDir === RECORDER_PACKAGE && OPENED_BY_CODETRACER === null) {
    problems.push(
      `no released CodeTracer opens ${manifest.name}'s recordings yet ` +
        `(OPENED_BY_CODETRACER in scripts/npm-package.mjs)`,
    );
  }
  if (problems.length > 0) return fail(problems);
  console.log(
    `[installable] ${manifest.name}: no runtime dependency is a private ` +
      `workspace package`,
  );
  return 0;
}

function main(args) {
  if (args[0] === "order") {
    if (args.length !== 2) {
      console.error(USAGE);
      return 2;
    }
    try {
      return order(args[1]);
    } catch (error) {
      return fail([error instanceof Error ? error.message : String(error)]);
    }
  }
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
  const [command, distDir, packageDir, ...extra] = args;
  if (!["pack", "verify"].includes(command) || !distDir || extra.length > 0) {
    console.error(USAGE);
    return 2;
  }
  const run = command === "pack" ? pack : verify;
  try {
    if (packageDir === undefined) {
      return command === "pack" ? packRelease(distDir) : verifyRelease(distDir);
    }
    return run(distDir, path.resolve(packageDir));
  } catch (error) {
    return fail([error instanceof Error ? error.message : String(error)]);
  }
}

process.exitCode = main(process.argv.slice(2));
