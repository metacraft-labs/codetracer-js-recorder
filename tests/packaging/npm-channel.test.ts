/**
 * The npm release channel packs, verifies and publishes the recorder.
 *
 * Every CodeTracer recorder exposes `just build-package <channel>`, which
 * builds the channel's release artifact, and `just verify-package <channel>`,
 * which checks it. The npm channel's artifact is a `.tgz`, its check is that
 * `npm pack --dry-run` of the package matches that `.tgz`, and
 * `.github/workflows/publish-npm.yml` publishes it.
 *
 * The release is several tarballs: the recorder, the workspace packages it
 * needs at run time, and this platform's native addon.
 *
 * The repository root is the npm workspace root. It is `"private": true`, so
 * npm refuses to publish it (`EPRIVATE`), and its tarball holds the sources
 * of every workspace but no built entry point. The recorder's entry point is
 * the `codetracer-js-recorder` bin of `packages/cli`. A channel that packs the
 * root can therefore never publish the recorder, and nothing notices before a
 * real upload: `npm publish --dry-run` does not check `private` (npm checks it
 * only when it uploads), `npm publish --workspace` skips a private workspace
 * with a warning and exits 0, and without `NPM_TOKEN` the workflow skips the
 * upload and stays green.
 *
 * So these tests run the channel's own recipes, and read what they produce
 * with a tar reader of their own, independent of npm and of
 * `scripts/npm-package.mjs`, which packs and verifies the artifact.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as zlib from "node:zlib";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCommand, type RunResult } from "../helpers/run.js";

const REPO_ROOT = path.resolve(__dirname, "..", "..");

/** Where `just build-package npm` writes and `just verify-package npm` reads. */
const DIST = path.join(REPO_ROOT, "dist");

/** The recorder's entry point: the bin the README's usage runs. */
const ENTRY_POINT = "codetracer-js-recorder";

/** The workspace that holds the entry point; `npm run build` builds it. */
const CLI_PACKAGE = path.join(REPO_ROOT, "packages", "cli");

const PACKAGE_SCRIPT = path.join(REPO_ROOT, "scripts", "npm-package.mjs");

const PUBLISH_WORKFLOW = path.join(
  REPO_ROOT,
  ".github",
  "workflows",
  "publish-npm.yml",
);

/** The package that holds this platform's native addon. */
const NATIVE_PACKAGE = `@codetracer/recorder-native-${process.platform}-${process.arch}`;

/**
 * Stand-ins for the release build's addon and notices, which every run of the
 * channel here packs: an ordinary build's addon names the machine that built
 * it, and the release refuses that.
 */
const ADDON_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "ct-npm-addon-"));
fs.writeFileSync(path.join(ADDON_DIR, "index.node"), "stand-in addon\n");
fs.writeFileSync(path.join(ADDON_DIR, "THIRD-PARTY-NOTICES.txt"), "notices\n");
process.env.CT_RELEASE_ADDON_DIR = ADDON_DIR;
afterAll(() => {
  fs.rmSync(ADDON_DIR, { recursive: true, force: true });
  // Nobody may find, and publish, a release with the stand-in in it.
  for (const name of tarballsIn(DIST)) fs.rmSync(path.join(DIST, name));
});

/** A hang guard, not a speed assertion (see vitest.config.ts). */
const TIMEOUT_MS = 300_000;

/** A run's exit and output, for an assertion's message. */
function transcript(run: RunResult): string {
  return [
    `exit ${run.status ?? run.signal}`,
    "--- stdout",
    run.stdout,
    "--- stderr",
    run.stderr,
  ].join("\n");
}

/** The first file called `name` (with Windows' `.exe`) on PATH. */
function findOnPath(name: string): string | undefined {
  const names = process.platform === "win32" ? [`${name}.exe`, name] : [name];
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    for (const candidate of names.map((n) => path.join(dir, n))) {
      if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
        return candidate;
      }
    }
  }
  return undefined;
}

/**
 * How to run npm: the npm that runs this suite (`npm test` names its script
 * in `npm_execpath`), else `npm` from PATH. Running npm's script with node
 * also works on Windows, where `npm` is a `.cmd` shim that Node spawns only
 * through a shell.
 */
function npmCommand(): [string, string[]] {
  const cli = process.env.npm_execpath;
  if (cli && /npm-cli\.[cm]?js$/.test(cli)) return [process.execPath, [cli]];
  return ["npm", []];
}

/**
 * The regular files of a gzipped tar archive, by path.
 *
 * A reader of its own, so that the test does not take npm's word for what npm
 * packed: POSIX ustar headers (name, size, type flag and the prefix that
 * extends the name), pax `path` records and GNU long names, which is every
 * form npm writes. Header layout:
 * https://pubs.opengroup.org/onlinepubs/9799919799/utilities/pax.html#tag_20_94_13_06
 */
function readTarball(file: string): Map<string, Buffer> {
  const archive = zlib.gunzipSync(fs.readFileSync(file));
  const text = (header: Buffer, start: number, length: number): string => {
    const field = header.subarray(start, start + length);
    const end = field.indexOf(0);
    return field.subarray(0, end === -1 ? length : end).toString("utf-8");
  };
  const files = new Map<string, Buffer>();
  let longName: string | undefined;
  for (let offset = 0; offset + 512 <= archive.length; ) {
    const header = archive.subarray(offset, offset + 512);
    // Two zero blocks end the archive.
    if (header.every((byte) => byte === 0)) break;
    const size = Number.parseInt(text(header, 124, 12).trim() || "0", 8);
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`${file}: unreadable size at byte ${offset}`);
    }
    const type = String.fromCharCode(header[156]);
    const body = archive.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === "x") {
      // pax extended header: "<length> <key>=<value>\n" records that apply
      // to the next entry; <length> counts the whole record.
      for (let at = 0; at < body.length; ) {
        const space = body.indexOf(0x20, at);
        const length = Number.parseInt(body.toString("ascii", at, space), 10);
        if (space === -1 || !(length > 0)) break;
        const record = body.toString("utf-8", space + 1, at + length - 1);
        const eq = record.indexOf("=");
        if (record.slice(0, eq) === "path") longName = record.slice(eq + 1);
        at += length;
      }
      continue;
    }
    if (type === "L") {
      longName = body.toString("utf-8").replace(/\0+$/, "");
      continue;
    }
    const prefix = text(header, 345, 155);
    const name = text(header, 0, 100);
    const entry = longName ?? (prefix ? `${prefix}/${name}` : name);
    longName = undefined;
    if (type === "0" || type === "\0") files.set(entry, Buffer.from(body));
  }
  return files;
}

interface Manifest {
  name?: string;
  version?: string;
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  os?: string[];
  cpu?: string[];
  private?: unknown;
  bin?: unknown;
  workspaces?: unknown;
}

/** A packed tarball's `package.json`. */
function packedManifest(files: Map<string, Buffer>): Manifest {
  const manifest = files.get("package/package.json");
  if (!manifest) throw new Error("the tarball has no package/package.json");
  return JSON.parse(manifest.toString("utf-8")) as Manifest;
}

/**
 * A manifest's bins by name. npm reads a string `bin` as the one bin named
 * after the package (without its scope).
 */
function bins(manifest: Manifest): Record<string, string> {
  if (typeof manifest.bin === "string") {
    const name = String(manifest.name).replace(/^@[^/]+\//, "");
    return { [name]: manifest.bin };
  }
  if (manifest.bin && typeof manifest.bin === "object") {
    return manifest.bin as Record<string, string>;
  }
  return {};
}

/** Where a bin's file sits in a tarball npm packed. */
function tarballPath(binTarget: string): string {
  return `package/${path.posix.normalize(binTarget.replaceAll("\\", "/"))}`;
}

/** Each `.tgz` in `dir`, with a stamp that changes when it is written. */
function tarballStamps(dir: string): Map<string, string> {
  const stamps = new Map<string, string>();
  if (!fs.existsSync(dir)) return stamps;
  for (const name of fs.readdirSync(dir).filter((n) => n.endsWith(".tgz"))) {
    const stat = fs.statSync(path.join(dir, name));
    stamps.set(name, `${stat.ino}:${stat.size}:${stat.mtimeMs}`);
  }
  return stamps;
}

/** The `.tgz` files in `dir`. */
function tarballsIn(dir: string): string[] {
  return [...tarballStamps(dir).keys()];
}

/**
 * Put a `just` first on PATH that answers `just build` with success and hands
 * every other call to the real `just`, logging each call.
 *
 * `build-package npm` runs `just build` before it packs: npm install, the
 * native addon and every workspace. The suite runs after `just test` has done
 * all of that, and doing it again here would reinstall node_modules under the
 * test files that run beside this one. Only that step is skipped: the recipe,
 * and what it packs, are the real ones.
 */
function stubJustBuild(
  dir: string,
  realJust: string,
): { env: NodeJS.ProcessEnv; calls: string } {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir);
  const calls = path.join(dir, "just-calls.log");
  fs.writeFileSync(calls, "");
  const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
  fs.writeFileSync(
    path.join(binDir, "just"),
    [
      "#!/bin/sh",
      `printf '%s\\n' "$*" >> ${quote(calls)}`,
      'if [ "$*" = build ]; then exit 0; fi',
      `exec ${quote(realJust)} "$@"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const PATH = `${binDir}${path.delimiter}${process.env.PATH ?? ""}`;
  return { env: { ...process.env, PATH }, calls };
}

/** The real `just`, or an error naming what is missing. */
function requireJust(): string {
  const just = findOnPath("just");
  if (!just) {
    throw new Error(
      "`just` is not on PATH: this test runs the Justfile's npm channel " +
        "(the dev shell provides just)",
    );
  }
  return just;
}

/**
 * The recipe itself, run once: it writes the repository's dist/ (ignored by
 * git) as it does for a release, so it replaces any older tarball there and
 * leaves the one it packed.
 */
describe("just build-package npm", () => {
  let work: string | undefined;
  let just: string;
  let build: RunResult;
  let justCalls: string[];
  let written: string[];

  beforeAll(async () => {
    const entry = path.join(CLI_PACKAGE, "dist", "index.js");
    if (!fs.existsSync(entry)) {
      throw new Error(
        `${entry} is missing: build the workspaces first ` +
          "(`npm run build`, which `just test` runs)",
      );
    }
    just = requireJust();
    work = fs.mkdtempSync(path.join(os.tmpdir(), "ct-npm-channel-"));
    const stub = stubJustBuild(work, just);
    const before = tarballStamps(DIST);
    build = await runCommand(just, ["build-package", "npm"], {
      cwd: REPO_ROOT,
      env: stub.env,
      timeoutMs: TIMEOUT_MS,
    });
    justCalls = fs
      .readFileSync(stub.calls, "utf-8")
      .split("\n")
      .filter((line) => line !== "");
    written = [...tarballStamps(DIST)]
      .filter(([name, stamp]) => before.get(name) !== stamp)
      .map(([name]) => name);
  });

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  /** The recorder's tarball, read. */
  function packed(): Map<string, Buffer> {
    const own = written.filter((name) => name.startsWith("codetracer-cli-"));
    if (own.length !== 1) {
      throw new Error(
        `the run wrote ${written.join(", ")}\n${transcript(build)}`,
      );
    }
    return readTarball(path.join(DIST, own[0]));
  }

  /** Every tarball the run wrote, read, by package name. */
  function release(): Map<string, Map<string, Buffer>> {
    return new Map(
      written.map((name) => {
        const files = readTarball(path.join(DIST, name));
        return [String(packedManifest(files).name), files];
      }),
    );
  }

  it("builds the recorder, then packs the release into dist/", () => {
    expect(build.status, transcript(build)).toBe(0);
    expect(justCalls).toEqual(["build"]);
    expect([...release().keys()].sort()).toEqual(
      [
        "@codetracer/boundary-format",
        "@codetracer/boundary-shim",
        "@codetracer/cli",
        "@codetracer/instrumenter",
        NATIVE_PACKAGE,
        "@codetracer/runtime",
        "@codetracer/runtime-browser",
      ].sort(),
    );
    expect(tarballsIn(DIST).sort()).toEqual([...written].sort());
  });

  it("names every package of the release at its exact version", () => {
    const all = release();
    const versions = new Map(
      [...all].map(([name, files]) => [name, packedManifest(files).version]),
    );
    for (const [name, files] of all) {
      const manifest = packedManifest(files);
      const needs = {
        ...manifest.dependencies,
        ...manifest.optionalDependencies,
      };
      for (const [needed, range] of Object.entries(needs)) {
        if (!needed.startsWith("@codetracer/")) continue;
        expect(range, `${name} needs ${needed}`).toBe(versions.get(needed));
      }
    }
    const recorder = packedManifest(all.get("@codetracer/cli")!);
    expect(recorder.optionalDependencies).toEqual({
      [NATIVE_PACKAGE]: recorder.version,
    });
  });

  it("names every outside dependency at the locked version", () => {
    const lock = JSON.parse(
      fs.readFileSync(path.join(REPO_ROOT, "package-lock.json"), "utf-8"),
    ) as { packages: Record<string, { version?: string }> };
    const outside = [...release().values()].flatMap((files) =>
      Object.entries(packedManifest(files).dependencies ?? {}).filter(
        ([name]) => !name.startsWith("@codetracer/"),
      ),
    );
    expect(outside.map(([name]) => name)).toContain("@swc/core");
    for (const [name, version] of outside) {
      expect(version, name).toBe(lock.packages[`node_modules/${name}`].version);
    }
  });

  it("ships the native addon with its notices, for this platform only", () => {
    const files = release().get(NATIVE_PACKAGE)!;
    expect([...files.keys()].sort()).toEqual([
      "package/LICENSE",
      "package/THIRD-PARTY-NOTICES.txt",
      "package/index.node",
      "package/package.json",
    ]);
    const manifest = packedManifest(files);
    expect(manifest.os).toEqual([process.platform]);
    expect(manifest.cpu).toEqual([process.arch]);
  });

  it("names nothing of the building machine", () => {
    for (const [name, files] of release()) {
      for (const [file, bytes] of files) {
        for (const place of [os.homedir(), REPO_ROOT, "/nix/store/"]) {
          expect(bytes.includes(place), `${name}: ${file} names ${place}`).toBe(
            false,
          );
        }
      }
    }
  });

  it("packs a package npm publishes, not the private workspace root", () => {
    const manifest = packedManifest(packed());
    // npm refuses any truthy `private`, not only `true`.
    expect
      .soft(manifest.private, `${written[0]} is private: npm refuses it`)
      .toBeFalsy();
    expect
      .soft(manifest.workspaces, `${written[0]} is the workspace root`)
      .toBeUndefined();
  });

  it("packs the recorder's entry point", () => {
    const files = packed();
    const target = bins(packedManifest(files))[ENTRY_POINT];
    expect(target, `${written[0]} declares no ${ENTRY_POINT} bin`).toEqual(
      expect.any(String),
    );
    const entry = files.get(tarballPath(target));
    expect(entry, `${tarballPath(target)} is not in ${written[0]}`).toEqual(
      expect.any(Buffer),
    );
    // npm runs a bin through its shebang on POSIX and through the shim it
    // writes from that shebang on Windows.
    expect(entry?.toString("utf-8")).toMatch(/^#!\/usr\/bin\/env node\n/);
  });

  it("ships the licence", () => {
    // Apache-2.0 section 4(a): a redistribution carries a copy of the
    // licence. npm packs a LICENSE at the package root whatever `files` says.
    const licence = packed().get("package/LICENSE");
    expect(licence, `${written[0]} holds no LICENSE`).toEqual(
      expect.any(Buffer),
    );
    expect(licence?.toString("utf-8")).toBe(
      fs.readFileSync(path.join(REPO_ROOT, "LICENSE"), "utf-8"),
    );
  });

  it("is what just verify-package npm accepts", async () => {
    // Strict, so a verify that found no tarball cannot pass.
    const verify = await runCommand(just, ["verify-package", "npm"], {
      cwd: REPO_ROOT,
      env: { ...process.env, CT_VERIFY_STRICT: "1" },
      timeoutMs: TIMEOUT_MS,
    });
    expect(verify.status, transcript(verify)).toBe(0);
  });
});

describe("scripts/npm-package.mjs", () => {
  let work: string;

  beforeAll(() => {
    work = fs.mkdtempSync(path.join(os.tmpdir(), "ct-npm-package-"));
  });

  afterAll(() => {
    if (work) fs.rmSync(work, { recursive: true, force: true });
  });

  /** A fresh directory under the test's scratch directory. */
  function scratch(name: string): string {
    const dir = path.join(work, name);
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  }

  /**
   * A copy of the built CLI package that npm would publish, its manifest then
   * edited by `edit`: the controls below make one thing wrong at a time.
   */
  function cliCopy(
    name: string,
    edit: (manifest: Record<string, unknown>) => void = () => {},
  ): string {
    const dir = scratch(name);
    fs.cpSync(path.join(CLI_PACKAGE, "dist"), path.join(dir, "dist"), {
      recursive: true,
    });
    const manifest = JSON.parse(
      fs.readFileSync(path.join(CLI_PACKAGE, "package.json"), "utf-8"),
    ) as Record<string, unknown>;
    delete manifest.private;
    edit(manifest);
    fs.writeFileSync(
      path.join(dir, "package.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
    );
    return dir;
  }

  /** Pack `packageDir` with npm itself, as the script would refuse to. */
  async function npmPack(packageDir: string, dist: string): Promise<void> {
    const [command, prefix] = npmCommand();
    const run = await runCommand(
      command,
      [...prefix, "pack", "--ignore-scripts", "--pack-destination", dist],
      { cwd: packageDir, timeoutMs: TIMEOUT_MS },
    );
    if (run.status !== 0) {
      throw new Error(`npm pack in ${packageDir} failed\n${transcript(run)}`);
    }
  }

  function script(...args: string[]): Promise<RunResult> {
    return runCommand(process.execPath, [PACKAGE_SCRIPT, ...args], {
      cwd: REPO_ROOT,
      timeoutMs: TIMEOUT_MS,
    });
  }

  it("packs one tarball of the package and accepts it", async () => {
    const pkg = cliCopy("good");
    const dist = scratch("good-dist");
    // A tarball from an earlier pack is replaced, not kept beside the new one.
    fs.writeFileSync(path.join(dist, "codetracer-cli-0.0.0.tgz"), "stale");
    const pack = await script("pack", dist, pkg);
    expect(pack.status, transcript(pack)).toBe(0);
    expect(tarballsIn(dist)).toHaveLength(1);
    const verify = await script("verify", dist, pkg);
    expect(verify.status, transcript(verify)).toBe(0);
  });

  it("refuses to pack a private package", async () => {
    const pkg = cliCopy("private", (m) => (m.private = true));
    const dist = scratch("private-pack");
    const pack = await script("pack", dist, pkg);
    expect(pack.status, transcript(pack)).not.toBe(0);
    expect(pack.stderr).toMatch(/ is private: npm refuses to publish it/);
    expect(tarballsIn(dist)).toEqual([]);
  });

  it("rejects a private package's tarball", async () => {
    const pkg = cliCopy("private-verify", (m) => (m.private = true));
    const dist = scratch("private-verify-dist");
    await npmPack(pkg, dist);
    const verify = await script("verify", dist, pkg);
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toMatch(/ is private: npm refuses to publish it/);
  });

  it("rejects a package without the recorder's entry point", async () => {
    const pkg = cliCopy("no-bin", (m) => delete m.bin);
    const dist = scratch("no-bin-dist");
    await npmPack(pkg, dist);
    const verify = await script("verify", dist, pkg);
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toContain(`declares no ${ENTRY_POINT} bin`);
  });

  it("rejects an entry point the tarball does not hold", async () => {
    const pkg = cliCopy("missing-entry", (m) => {
      m.bin = { [ENTRY_POINT]: "dist/no-such-file.js" };
    });
    const dist = scratch("missing-entry-dist");
    await npmPack(pkg, dist);
    const verify = await script("verify", dist, pkg);
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toContain(
      `the ${ENTRY_POINT} bin, dist/no-such-file.js, is not in the package`,
    );
  });

  it("rejects a tarball that npm pack of the package no longer matches", async () => {
    const pkg = cliCopy("stale");
    const dist = scratch("stale-dist");
    const pack = await script("pack", dist, pkg);
    expect(pack.status, transcript(pack)).toBe(0);
    // A rebuild after the pack: the tarball is no longer the package.
    fs.appendFileSync(path.join(pkg, "dist", "index.js"), "// rebuilt\n");
    const verify = await script("verify", dist, pkg);
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toContain("does not match `npm pack --dry-run`");
  });

  it("rejects a second tarball beside the package's", async () => {
    const pkg = cliCopy("extra");
    const dist = scratch("extra-dist");
    const pack = await script("pack", dist, pkg);
    expect(pack.status, transcript(pack)).toBe(0);
    const [own] = tarballsIn(dist);
    fs.copyFileSync(path.join(dist, own), path.join(dist, "other-1.0.0.tgz"));
    const verify = await script("verify", dist, pkg);
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toContain(
      "other-1.0.0.tgz is not the recorder package's tarball",
    );
  });

  it("rejects a directory without the tarball", async () => {
    const verify = await script("verify", scratch("empty"), cliCopy("lone"));
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toContain("holds no .tgz");
  });

  it("refuses the recorder only while no released CodeTracer opens its recordings", async () => {
    // The guard publish-npm.yml runs before it uploads. No dependency of the
    // recorder is private any more, so this is the one thing left.
    const run = await script("installable");
    expect(run.status, transcript(run)).not.toBe(0);
    const problems = run.stderr.split("\n").filter((l) => l !== "");
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("no released CodeTracer opens");
  });

  it("refuses an addon that names the building machine", async () => {
    const addon = scratch("dirty-addon");
    fs.writeFileSync(
      path.join(addon, "index.node"),
      `panicked at ${path.join(os.homedir(), ".cargo", "lib.rs")}\n`,
    );
    fs.writeFileSync(path.join(addon, "THIRD-PARTY-NOTICES.txt"), "notices\n");
    const dist = scratch("dirty-addon-dist");
    const pack = await runCommand(
      process.execPath,
      [PACKAGE_SCRIPT, "pack", dist],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, CT_RELEASE_ADDON_DIR: addon },
        timeoutMs: TIMEOUT_MS,
      },
    );
    expect(pack.status, transcript(pack)).not.toBe(0);
    expect(pack.stderr).toContain("index.node names the building machine");
    expect(tarballsIn(dist)).toEqual([]);
  });

  it("orders the release with the recorder last", async () => {
    const run = await script("order", DIST);
    expect(run.status, transcript(run)).toBe(0);
    const lines = run.stdout.trim().split("\n");
    expect(lines).toHaveLength(7);
    for (const line of lines) {
      const [name, tarball] = line.split("\t");
      expect(name).toMatch(/^@codetracer\/[\w-]+@\d+\.\d+\.\d+/);
      // npm takes a relative `dist/x.tgz` for a GitHub repository.
      expect(path.isAbsolute(tarball), tarball).toBe(true);
      expect(fs.existsSync(tarball), tarball).toBe(true);
    }
    expect(lines[6]).toMatch(/^@codetracer\/cli@/);
  });

  it("accepts a package whose runtime dependencies npm can install", async () => {
    const pkg = cliCopy("installable", (m) => {
      m.dependencies = { "left-pad": "1.3.0" };
      m.peerDependencies = { typescript: "*" };
    });
    const run = await script("installable", pkg);
    expect(run.status, transcript(run)).toBe(0);
  });

  it("refuses a private workspace package named in any runtime dependency field", async () => {
    for (const field of ["optionalDependencies", "peerDependencies"]) {
      const pkg = cliCopy(`installable-${field}`, (m) => {
        m.dependencies = {};
        m[field] = { "@codetracer/boundary-replay": "*" };
      });
      const run = await script("installable", pkg);
      expect(run.status, `${field}\n${transcript(run)}`).not.toBe(0);
      expect(run.stderr).toContain(
        `'s ${field} name @codetracer/boundary-replay`,
      );
    }
  });

  it("rejects the workspace root's tarball, which the channel once packed", async () => {
    const dist = scratch("root-dist");
    await npmPack(REPO_ROOT, dist);
    // Against the recorder package, the script's default.
    const verify = await script("verify", dist);
    expect(verify.status, transcript(verify)).not.toBe(0);
    expect(verify.stderr).toContain(
      `${tarballsIn(dist)[0]} is not one of the recorder package's tarballs`,
    );
  });
});

/**
 * The steps of the workflow's job, each as its lines without full-line
 * comments. A reader of the one layout publish-npm.yml has (one job whose
 * `steps:` items start with `- ` at one indentation), enough to tell which
 * commands a step runs and whether it has an `if:`; not a YAML parser.
 */
function workflowSteps(text: string): string[][] {
  const lines = text.split(/\r?\n/).filter((line) => !/^\s*#/.test(line));
  const start = lines.findIndex((line) => /^\s*steps:\s*$/.test(line));
  if (start === -1) throw new Error(`${PUBLISH_WORKFLOW} has no steps:`);
  const steps: string[][] = [];
  let indent: number | undefined;
  for (const line of lines.slice(start + 1)) {
    const item = /^(\s*)- /.exec(line);
    if (item && (indent === undefined || item[1].length === indent)) {
      indent = item[1].length;
      steps.push([line]);
    } else if (steps.length > 0) {
      steps[steps.length - 1].push(line);
    }
  }
  return steps;
}

describe("publish-npm.yml", () => {
  const steps = workflowSteps(fs.readFileSync(PUBLISH_WORKFLOW, "utf-8"));
  const stepRunning = (pattern: RegExp): number =>
    steps.findIndex((step) => step.some((line) => pattern.test(line)));
  const hasIf = (step: string[]): boolean =>
    step.some((line) => /^\s*(- +)?if:/.test(line));
  const continuesOnError = (step: string[]): boolean =>
    step.some((line) => /^\s*(- +)?continue-on-error:/.test(line));

  it("builds and verifies the package with the channel's recipes, token or not", () => {
    const build = stepRunning(/\bjust build-package npm\b/);
    const verify = stepRunning(/\bjust verify-package npm\b/);
    expect(build, "no step runs `just build-package npm`").not.toBe(-1);
    expect(verify, "no step runs `just verify-package npm`").not.toBe(-1);
    expect(verify).toBeGreaterThan(build);
    expect(hasIf(steps[build]), steps[build].join("\n")).toBe(false);
    expect(hasIf(steps[verify]), steps[verify].join("\n")).toBe(false);
  });

  it("publishes only after the checks passed", () => {
    const verify = stepRunning(/\bjust verify-package npm\b/);
    const installable = stepRunning(/\bnpm-package\.mjs installable\b/);
    const publish = stepRunning(/\bnpm publish\b/);
    expect(installable, "no step runs the installable check").not.toBe(-1);
    expect(installable).toBeGreaterThan(verify);
    expect(publish).toBeGreaterThan(installable);
    for (const at of [verify, installable]) {
      // A failed check must fail the job, so no later step can upload.
      expect(hasIf(steps[at]), steps[at].join("\n")).toBe(false);
      expect(continuesOnError(steps[at]), steps[at].join("\n")).toBe(false);
    }
    // Publish runs only on success: no status function lets it run after a
    // failed check.
    const condition = steps[publish].join("\n");
    expect(condition).not.toMatch(/\b(always|failure|cancelled)\s*\(/);
    expect(continuesOnError(steps[publish]), condition).toBe(false);
  });

  it("publishes the tarball it verified, never a pack of the workspace", () => {
    const verify = stepRunning(/\bjust verify-package npm\b/);
    const publishes = steps.flatMap((step, at) =>
      step
        .filter((line) => /\bnpm publish\b/.test(line))
        .map((line) => ({ at, line: line.trim() })),
    );
    expect(publishes, "no step runs npm publish").not.toEqual([]);
    for (const { at, line } of publishes) {
      expect(line).toMatch(/^npm publish dist\/\*\.tgz --access public$/);
      expect(at, line).toBeGreaterThan(verify);
    }
    const packs = steps.flat().filter((line) => /\bnpm pack\b/.test(line));
    expect(packs, "packing is just build-package npm's job").toEqual([]);
  });
});
