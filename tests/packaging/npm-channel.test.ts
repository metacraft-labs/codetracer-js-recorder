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

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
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

/** An entry of a tarball to write: path, contents, type (a file without). */
type TarEntry = [name: string, body: Buffer, type?: string];

/** A gzipped ustar archive of `entries`, as they are. */
function tarball(entries: TarEntry[]): Buffer {
  const blocks = entries.flatMap(([name, body, type = "0"]) => {
    const header = Buffer.alloc(512);
    header.write(name, 0, 100, "latin1");
    header.write("000644 ", 100);
    header.write("000000 ", 108);
    header.write("000000 ", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")} `, 124);
    header.write("00000000000 ", 136);
    header.write("        ", 148);
    header.write(type, 156);
    header.write("ustar\u000000", 257, "latin1");
    const sum = header.reduce((total, byte) => total + byte, 0);
    header.write(`${sum.toString(8).padStart(6, "0")} `, 148);
    return [header, body, Buffer.alloc((512 - (body.length % 512)) % 512)];
  });
  return zlib.gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]));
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

  it.runIf(process.platform !== "win32")(
    "stages the release in that order, once, and never publishes it",
    async () => {
      const order = await script("order", DIST);
      expect(order.status, transcript(order)).toBe(0);
      const all = order.stdout
        .trim()
        .split("\n")
        .map((line) => {
          const [spec, tarball] = line.split("\t");
          const bytes = fs.readFileSync(tarball);
          const at = spec.lastIndexOf("@");
          return {
            ...{ spec, name: spec.slice(0, at), version: spec.slice(at + 1) },
            file: path.basename(tarball),
            integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
            shasum: createHash("sha1").update(bytes).digest("hex"),
          };
        });
      const files = all.map((p) => p.file);
      fs.writeFileSync(path.join(DIST, "order.tsv"), order.stdout);

      /** What the registry holds: published integrity and staged entries. */
      interface Held {
        published?: Record<string, string>;
        staged?: Record<string, string>[];
      }
      const bin = scratch("fake-npm");
      // Answers `stage list` and `stage publish`, logs what is submitted, and
      // fails on anything else, a plain `npm publish` above all.
      fs.writeFileSync(
        path.join(bin, "npm"),
        `#!${process.execPath}
const fs = require("node:fs");
const [a, b, c] = process.argv.slice(2);
const { log, held, fail } = JSON.parse(process.env.FAKE);
if (a !== "stage") { fs.appendFileSync(log, "PLAIN " + process.argv.slice(2).join(" ") + "\\n"); process.exit(99); }
if (b === "list") {
  if (fail === "list") { console.error("npm error code E401"); process.exit(1); }
  if (fail === "no list") { console.log("Nothing staged."); process.exit(0); }
  console.log(JSON.stringify((held[c] || {}).staged || []));
} else if (b === "publish") {
  if (!process.argv.includes("--ignore-scripts")) process.exit(98);
  const file = c.split("/").pop();
  if (fail && file.startsWith(fail)) { console.error("npm error code E500"); process.exit(1); }
  fs.appendFileSync(log, file + "\\n");
  console.log(JSON.stringify({ x: { stageId: "id-of-" + file } }));
} else process.exit(97);
`,
        { mode: 0o755 },
      );
      const stage = async (held: Record<string, Held>, fail = "") => {
        const dir = scratch("stage");
        const log = path.join(dir, "log");
        const summary = path.join(dir, "summary");
        fs.writeFileSync(log, "");
        fs.writeFileSync(summary, "");
        const server = http.createServer((request, response) => {
          const name = decodeURIComponent((request.url ?? "").slice(1));
          if (fail === "registry") {
            response.writeHead(503).end();
            return;
          }
          const versions = held[name]?.published;
          response.writeHead(versions ? 200 : 404);
          response.end(
            JSON.stringify({
              versions: Object.fromEntries(
                Object.entries(versions ?? {}).map(([v, integrity]) => [
                  v,
                  { dist: { integrity } },
                ]),
              ),
            }),
          );
        });
        await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
        try {
          const run = await runCommand(
            process.execPath,
            [path.join(REPO_ROOT, "scripts", "npm-stage.mjs"), DIST],
            {
              cwd: REPO_ROOT,
              env: {
                ...process.env,
                PATH: `${bin}${path.delimiter}${process.env.PATH ?? ""}`,
                NODE_AUTH_TOKEN: "none",
                NPM_REGISTRY: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
                GITHUB_STEP_SUMMARY: summary,
                FAKE: JSON.stringify({ log, held, fail }),
              },
              timeoutMs: TIMEOUT_MS,
            },
          );
          const lines = fs.readFileSync(log, "utf-8").split("\n");
          return {
            run,
            submitted: lines.filter((line) => line !== ""),
            summary: fs.readFileSync(summary, "utf-8"),
          };
        } finally {
          server.close();
        }
      };
      const placeholder = { "0.0.0-stage": "sha512-placeholder" };
      const entry = (p: (typeof all)[number], shasum = p.shasum) => ({
        ...{ id: `id-${p.file}`, packageName: p.name, version: p.version },
        shasum,
      });
      /** The registry when each package holds what `what` says of it. */
      const holding = (
        what: (p: (typeof all)[number], index: number) => Held | undefined,
      ): Record<string, Held> =>
        Object.fromEntries(
          all.flatMap((p, i) => {
            const held = what(p, i);
            return held ? [[p.name, held]] : [];
          }),
        );

      // New to npm.
      const fresh = await stage({});
      expect(fresh.run.status, transcript(fresh.run)).toBe(0);
      expect(fresh.submitted).toEqual(files);
      expect(fresh.submitted[6]).toMatch(/^codetracer-cli-/);
      // The list to compare with: every name, version and sha512, in order.
      const rows = fresh.summary.split("\n").filter((l) => /^\| \d/.test(l));
      expect(rows).toHaveLength(7);
      all.forEach((p, i) => {
        expect(rows[i]).toContain(
          `| ${i + 1} | ${p.name} | ${p.version} | \`${p.integrity}\` | \`${p.shasum}\` | staged, id-of-${p.file} |`,
        );
      });

      // Only the placeholder is there: that is not the version.
      const holder = await stage(holding(() => ({ published: placeholder })));
      expect(holder.run.status, transcript(holder.run)).toBe(0);
      expect(holder.submitted).toEqual(files);

      // Stopped after three: those are not staged twice.
      const resumed = await stage(
        holding((p, i) =>
          i < 3 ? { published: placeholder, staged: [entry(p)] } : undefined,
        ),
      );
      expect(resumed.run.status, transcript(resumed.run)).toBe(0);
      expect(resumed.submitted).toEqual(files.slice(3));
      expect(resumed.summary).toContain(`staged already, id-${files[0]}`);

      // Another version waits: it says nothing about this one.
      const older = await stage(
        holding((p) => ({
          published: placeholder,
          staged: [{ ...entry(p), version: "0.0.1" }],
        })),
      );
      expect(older.submitted).toEqual(files);

      // Approved in part.
      const approved = await stage(
        holding((p, i) =>
          i < 5
            ? { published: { ...placeholder, [p.version]: p.integrity } }
            : { published: placeholder, staged: [entry(p)] },
        ),
      );
      expect(approved.run.status, transcript(approved.run)).toBe(0);
      expect(approved.submitted).toEqual([]);

      // Nothing at all is staged when one of them must stop the run.
      const last = all[6];
      for (const [why, held, fail] of [
        [
          "is staged with other contents",
          { published: placeholder, staged: [entry(last, "0".repeat(40))] },
          "",
        ],
        [
          "is published with other contents",
          { published: { [last.version]: "sha512-AAAA" } },
          "",
        ],
        ["is staged already; look at", { published: placeholder }, "list"],
        ["gave no list; look at", { published: placeholder }, "no list"],
        // An entry that does not say what it is may be this very version.
        ...(["packageName", "version", "shasum"] as const).map((field) => {
          const { [field]: _, ...rest } = entry(last);
          return [
            `without a ${field}; look at`,
            { published: placeholder, staged: [rest] },
            "",
          ];
        }),
        [
          "with an entry of @codetracer/other; look at",
          {
            published: placeholder,
            staged: [{ ...entry(last), packageName: "@codetracer/other" }],
          },
          "",
        ],
        ["are published (HTTP 503); look at", {}, "registry"],
      ] as [string, Held, string][]) {
        const stopped = await stage({ [last.name]: held }, fail);
        expect(stopped.run.status, transcript(stopped.run)).toBe(1);
        expect(stopped.run.stderr).toContain(why);
        expect(stopped.submitted, why).toEqual([]);
        expect(stopped.summary).toContain("**Stopped:**");
      }

      // A submission fails: what follows is not tried, the recorder least.
      const failed = await stage({}, "codetracer-runtime-browser");
      expect(failed.run.status).toBe(1);
      expect(failed.submitted).toEqual(
        files.slice(
          0,
          files.findIndex((file) => file.startsWith("codetracer-runtime-b")),
        ),
      );
      expect(failed.summary.match(/not submitted/g)?.length).toBeGreaterThan(1);
      fs.rmSync(path.join(DIST, "order.tsv"));
    },
  );

  // The release the workflow publishes holds the Linux x64 addon.
  it.runIf(process.platform === "linux" && process.arch === "x64")(
    "checks the packages by their own manifests before they are uploaded",
    async () => {
      const order = await script("order", DIST);
      expect(order.status, transcript(order)).toBe(0);
      const lines = order.stdout
        .trim()
        .split("\n")
        .map((line) => line.replace(/\t.*\//, "\t"));
      const version = /@([\d.]+)\t/.exec(lines[6])![1];
      let count = 0;
      /** A copy of the release, changed by `change`, and the check's answer. */
      const check = async (
        change: (dir: string, lines: string[]) => string[] | void = () => {},
        asked = version,
      ) => {
        const dir = scratch(`release-${count++}`);
        for (const line of lines) {
          const file = line.split("\t")[1];
          fs.copyFileSync(path.join(DIST, file), path.join(dir, file));
        }
        const changed = change(dir, [...lines]) ?? lines;
        fs.writeFileSync(
          path.join(dir, "order.tsv"),
          changed.map((line) => `${line}\n`).join(""),
        );
        return runCommand(
          process.execPath,
          [path.join(REPO_ROOT, "scripts", "check-release.mjs"), dir, asked],
          { cwd: REPO_ROOT, timeoutMs: TIMEOUT_MS },
        );
      };
      /** Repack `file` in `dir` with its manifest edited. */
      const edit = (
        dir: string,
        file: string,
        change: (manifest: Record<string, unknown>) => void,
      ): void => {
        const at = path.join(dir, file);
        const files = [...readTarball(at)];
        const own = files.find(([name]) => name === "package/package.json")!;
        const manifest = JSON.parse(own[1].toString("utf-8"));
        change(manifest);
        own[1] = Buffer.from(JSON.stringify(manifest));
        fs.writeFileSync(at, tarball(files));
      };
      const runtime = lines
        .find((line) => line.startsWith("@codetracer/runtime@"))!
        .split("\t")[1];

      /** Repack `file` in `dir` with one more entry, last or first. */
      const add = (
        dir: string,
        file: string,
        name: string,
        type = "0",
        first = false,
      ): void => {
        const at = path.join(dir, file);
        const files: TarEntry[] = [...readTarball(at)];
        const body =
          type === "0" ? '{"name":"@codetracer/evil","version":"6.6.6"}' : "";
        const extra: TarEntry = [name, Buffer.from(body), type];
        fs.writeFileSync(
          at,
          tarball(first ? [extra, ...files] : [...files, extra]),
        );
      };

      const real = await check();
      expect(real.status, transcript(real)).toBe(0);
      expect(real.stdout).toContain(`7 packages at ${version}`);

      const refused = async (
        why: string | RegExp,
        ...args: Parameters<typeof check>
      ) => {
        const run = await check(...args);
        expect(run.status, `${why}\n${transcript(run)}`).toBe(1);
        expect(run.stderr).toMatch(why);
      };
      await refused(/is @codetracer\/evil, order\.tsv says/, (dir) =>
        edit(dir, runtime, (m) => (m.name = "@codetracer/evil")),
      );
      await refused(/is left-pad, order\.tsv says/, (dir) =>
        edit(dir, runtime, (m) => (m.name = "left-pad")),
      );
      await refused(/is version 9\.9\.9/, (dir) =>
        edit(dir, runtime, (m) => (m.version = "9.9.9")),
      );
      await refused(/asked for is 9\.9\.9/, undefined, "9.9.9");
      await refused(/missing: @codetracer\/runtime$/m, (_, l) =>
        l.filter((line) => !line.includes(runtime)),
      );
      await refused(/is not named in order\.tsv/, (_, l) =>
        l.filter((line) => !line.includes(runtime)),
      );
      await refused(/names .* twice/, (_, l) => [l[0], ...l]);
      await refused(/unexpected line/, (_, l) => [
        `left-pad@${version}\t${runtime}`,
        ...l,
      ]);
      await refused(/unexpected line/, (_, l) => [
        ...l.slice(0, 6),
        l[6].replace("\t", "\t../"),
      ]);
      await refused(/@codetracer\/cli is not the last/, (_, l) => [
        l[6],
        ...l.slice(0, 6),
      ]);
      // npm drops the first folder whatever its name, and the last entry wins.
      for (const [why, name, type] of [
        [
          /"x\/package\.json" is no path under package\//,
          "x/package.json",
          "0",
        ],
        [/"package\.json" is no path under/, "package.json", "0"],
        [/package\/package\.json is in it twice/, "package/package.json", "0"],
        [/is no path under package\//, "package/../package.json", "0"],
        [/is no path under package\//, "package/./package.json", "0"],
        [/is no path under package\//, "/package/package.json", "0"],
        [/is no regular file/, "package/package.json", "2"],
        [/is no regular file/, "package/dist", "5"],
        [/is no regular file/, "PaxHeader/x", "x"],
        [/is no regular file/, "././@LongLink", "L"],
      ] as [RegExp, string, string][]) {
        await refused(why, (dir) => add(dir, runtime, name, type));
        await refused(why, (dir) => add(dir, runtime, name, type, true));
      }
      await refused(/something after its end/, (dir) => {
        const at = path.join(dir, runtime);
        const twice = zlib.gunzipSync(fs.readFileSync(at));
        fs.writeFileSync(at, zlib.gzipSync(Buffer.concat([twice, twice])));
      });
      for (const setting of [
        { registry: "https://example.org" },
        { tag: "next" },
        { access: "public", provenance: false },
      ]) {
        await refused(/has a publishConfig of/, (dir) =>
          edit(dir, runtime, (m) => (m.publishConfig = setting)),
        );
      }
      const access = await check((dir) =>
        edit(dir, runtime, (m) => (m.publishConfig = { access: "public" })),
      );
      expect(access.status, transcript(access)).toBe(0);
      await refused(/stowaway\.tgz is not named/, (dir) =>
        fs.writeFileSync(path.join(dir, "stowaway.tgz"), ""),
      );
    },
  );

  it("refuses an npm environment that anybody or any branch could use", async () => {
    const reviewers = [
      { type: "required_reviewers", reviewers: [{ type: "User" }] },
    ];
    const custom = { protected_branches: false, custom_branch_policies: true };
    const vTags = [{ name: "v*", type: "tag" }];
    const ask = async (
      environment: unknown,
      policies: unknown[] | undefined,
    ): Promise<RunResult> => {
      const server = http.createServer((request, response) => {
        const url = request.url ?? "";
        const body = url.endsWith("/repos/o/r/environments/npm")
          ? environment
          : url.includes("/npm/deployment-branch-policies") && policies
            ? { total_count: policies.length, branch_policies: policies }
            : undefined;
        response.writeHead(body ? 200 : 404);
        response.end(JSON.stringify(body ?? {}));
      });
      await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
      try {
        return await runCommand(
          process.execPath,
          [path.join(REPO_ROOT, "scripts", "check-npm-environment.mjs")],
          {
            cwd: REPO_ROOT,
            env: {
              ...process.env,
              GITHUB_API_URL: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
              GITHUB_REPOSITORY: "o/r",
              GH_TOKEN: "none",
            },
            timeoutMs: TIMEOUT_MS,
          },
        );
      } finally {
        server.close();
      }
    };
    const guarded = {
      protection_rules: reviewers,
      deployment_branch_policy: custom,
    };
    const good = await ask(guarded, vTags);
    expect(good.status, transcript(good)).toBe(0);
    for (const [why, environment, policies] of [
      ["no required reviewers", { ...guarded, protection_rules: [] }, vTags],
      [
        "no required reviewers",
        {
          ...guarded,
          protection_rules: [{ type: "required_reviewers", reviewers: [] }],
        },
        vTags,
      ],
      [
        "no rule for tags",
        { ...guarded, deployment_branch_policy: null },
        vTags,
      ],
      ["no rule for tags", guarded, []],
      ["admits the branch", guarded, [...vTags, { name: "*", type: "branch" }]],
      ["admits the tag", guarded, [{ name: "*", type: "tag" }]],
      ["cannot be read", guarded, undefined],
      ["cannot be read", undefined, vTags],
    ] as const) {
      const run = await ask(environment, policies as unknown[] | undefined);
      expect(run.status, `${why}\n${transcript(run)}`).toBe(1);
      expect(run.stderr).toContain(why);
    }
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

describe("publish-npm.yml", () => {
  const text = fs.readFileSync(PUBLISH_WORKFLOW, "utf-8");
  /** The text of one job: from its two-space key to the next one. */
  const job = (name: string): string => {
    const found = new RegExp(
      `\\n  ${name}:\\n([\\s\\S]*?)(?=\\n  [\\w-]+:\\n|$)`,
    ).exec(text.slice(text.indexOf("\njobs:\n")));
    if (!found) throw new Error(`${PUBLISH_WORKFLOW} has no job ${name}`);
    return found[1];
  };
  it("builds and verifies before anything else can happen", () => {
    const build = job("build");
    expect(build).toMatch(
      /just build-package npm[\s\S]*just verify-package npm/,
    );
    expect(build).not.toMatch(/continue-on-error|NPM_TOKEN|environment:/);
  });

  it("publishes only after the build, a released CodeTracer and an approval", () => {
    const publish = job("publish");
    expect(publish).toContain(
      "needs: [build, released-codetracer, approval-required]",
    );
    expect(publish).toMatch(/^    environment: npm$/m);
    expect(publish).not.toMatch(/\b(always|failure|cancelled)\s*\(/);
    expect(publish).not.toContain("continue-on-error");
    expect(job("released-codetracer")).toContain(
      "scripts/released-codetracer.sh",
    );
    expect(job("approval-required")).toContain(
      "scripts/check-npm-environment.mjs",
    );
    expect(text.match(/secrets\./g)).toHaveLength(1);
    expect(publish).toContain("secrets.NPM_TOKEN");
    expect(text.match(/scripts\/npm-stage\.mjs/g)).toHaveLength(1);
  });

  it("publishes from a v* tag only", () => {
    expect(job("publish")).toContain(
      "if: ${{ startsWith(github.ref, 'refs/tags/v') && " +
        "(github.event_name == 'push' || inputs.dry_run == false) }}\n",
    );
  });

  it("uploads on a fresh machine that builds nothing", () => {
    const publish = job("publish");
    expect(publish).toMatch(/^    runs-on: ubuntu-24\.04$/m);
    expect(publish).not.toMatch(/self-hosted|setup-dev-env|dev-exec|npm ci/);
    // The files are checked before the step that sees the token.
    const order = [
      "download-artifact",
      "sha256sum --check --strict SHA256SUMS",
      "scripts/check-release.mjs",
      "secrets.NPM_TOKEN",
    ].map((part) => publish.indexOf(part));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("publishes nothing itself: a person approves what it stages", () => {
    const scripts = fs
      .readdirSync(path.join(REPO_ROOT, "scripts"))
      .filter((name) => /\.(sh|mjs|js|ts)$/.test(name))
      .map((name) => path.join("scripts", name));
    const workflows = fs
      .readdirSync(path.dirname(PUBLISH_WORKFLOW))
      .map((name) => path.join(".github", "workflows", name));
    expect(scripts).toContain(path.join("scripts", "npm-stage.mjs"));
    let staging = 0;
    for (const file of ["Justfile", "package.json", ...scripts, ...workflows]) {
      const code = fs
        .readFileSync(path.join(REPO_ROOT, file), "utf-8")
        .split("\n")
        .filter((line) => !/^\s*(#|\/\/|\/?\*)/.test(line))
        .join("\n");
      expect(code, file).not.toMatch(/\bnpm\s+(-\S+\s+)*publish\b/);
      staging += code.match(/"stage",\s*"publish"/g)?.length ?? 0;
      const rest = code.replace(/"stage",\s*"publish"/g, "");
      expect(rest, file).not.toMatch(/["'`]publish["'`]/);
    }
    expect(staging).toBe(1);
  });

  it("stages with an exact npm, there before the token", () => {
    const publish = job("publish");
    expect(publish).toMatch(/node-version: '24\.24\.0'/);
    expect(publish).toContain('"$(npm --version)" == 11.21.3');
    expect(publish).not.toMatch(/latest|npm (install|i|ci)\b|corepack/);
    const at = publish.indexOf('"$(npm --version)"');
    expect(at).toBeLessThan(publish.indexOf("secrets.NPM_TOKEN"));
  });

  it("pins GitHub's actions by commit", () => {
    const uses = [...text.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
    const own = "metacraft-labs/metacraft-github-actions/setup-dev-env@dev";
    expect(uses.length).toBeGreaterThanOrEqual(7);
    for (const action of uses.filter((name) => name !== own)) {
      expect(action).toMatch(/^actions\/[a-z-]+@[0-9a-f]{40}$/);
    }
    // Ours moves with its branch, so it stays in the job without the token.
    expect(text.split(own)).toHaveLength(2);
    expect(job("build")).toContain(own);
  });

  /** The script of the step called `name`, up to the next empty line. */
  const stepScript = (name: string): string => {
    const at = text.indexOf(`- name: ${name}\n`);
    if (at === -1) throw new Error(`no step ${name}`);
    const from = text.indexOf("run: |\n", at) + 7;
    return text.slice(from, text.indexOf("\n\n", from)).replace(/^ {10}/gm, "");
  };

  it("hands the files over by a digest that did not travel with them", async () => {
    expect(job("build")).toContain("digest: ${{ steps.order.outputs.digest }}");
    expect(job("publish")).toContain("WANT: ${{ needs.build.outputs.digest }}");
    const dir = work();
    fs.mkdirSync(path.join(dir, "dist"));
    const put = (name: string, content: string) =>
      fs.writeFileSync(path.join(dir, "dist", name), content);
    const sha = (content: string) =>
      createHash("sha256").update(content).digest("hex");
    const sums = `${sha("one")}  a.tgz\n${sha("two")}  order.tsv\n`;
    const receive = (WANT: string) =>
      runCommand(
        "bash",
        ["-c", stepScript("Check that these are the files the build made")],
        {
          cwd: dir,
          env: { ...process.env, WANT },
          timeoutMs: TIMEOUT_MS,
        },
      );
    put("a.tgz", "one");
    put("order.tsv", "two");
    put("SHA256SUMS", sums);
    const good = await receive(sha(sums));
    expect(good.status, transcript(good)).toBe(0);
    expect((await receive("")).status, "no digest").not.toBe(0);
    expect((await receive(sha("other"))).status, "other").not.toBe(0);
    put("a.tgz", "changed");
    expect((await receive(sha(sums))).status, "changed file").not.toBe(0);
    put("SHA256SUMS", sums.replace(sha("one"), sha("changed")));
    expect((await receive(sha(sums))).status, "changed both").not.toBe(0);
  });

  it("puts no expression into a script", () => {
    const scripts = text
      .split(/\n(?=\s*(?:- )?run:)/)
      .slice(1)
      .map((part) => {
        const lines = part.split("\n");
        const indent = lines[0].search(/\S/);
        const end = lines.findIndex(
          (l, i) => i > 0 && l.trim() !== "" && l.search(/\S/) <= indent,
        );
        return lines.slice(0, end === -1 ? undefined : end).join("\n");
      });
    expect(scripts.length).toBeGreaterThanOrEqual(8);
    for (const script of scripts) expect(script).not.toContain("${{");
  });

  it("refuses a version that is not a version, or not the packages'", async () => {
    const output = path.join(work(), "output");
    const ask = async (
      EVENT: string,
      REF: string,
      INPUT_VERSION = "",
      DRY_RUN = "",
    ) => {
      fs.writeFileSync(output, "");
      const run = await runCommand(
        "bash",
        ["-c", stepScript("Check the version")],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            EVENT,
            REF,
            INPUT_VERSION,
            DRY_RUN,
            GITHUB_OUTPUT: output,
          },
          timeoutMs: TIMEOUT_MS,
        },
      );
      return { status: run.status, output: fs.readFileSync(output, "utf-8") };
    };
    const { version } = JSON.parse(
      fs.readFileSync(path.join(CLI_PACKAGE, "package.json"), "utf-8"),
    ) as { version: string };
    const accepted = { status: 0, output: `version=${version}\n` };
    const refused = { status: 1, output: "" };
    const tag = `refs/tags/v${version}`;
    const manual = "workflow_dispatch";
    expect(await ask("push", tag)).toEqual(accepted);
    expect(await ask(manual, tag, version, "false")).toEqual(accepted);
    expect(await ask(manual, "refs/heads/agents", version, "true")).toEqual(
      accepted,
    );
    // Publishing by hand: from the version's own tag, not from a branch.
    for (const ref of [
      "refs/heads/agents",
      `refs/heads/v${version}`,
      "refs/tags/v99.0.0",
    ]) {
      expect(await ask(manual, ref, version, "false"), ref).toEqual(refused);
    }
    const pwned = path.join(work(), "pwned");
    for (const bad of [
      "99.0.0",
      "",
      `1.0.0$(touch ${pwned})`,
      `${version}\nx`,
      "1.0",
    ]) {
      expect(await ask("push", `refs/tags/v${bad}`), bad).toEqual(refused);
      expect(await ask(manual, tag, bad, "true"), bad).toEqual(refused);
    }
    expect(fs.existsSync(pwned)).toBe(false);
  });
});

/** A scratch directory of its own, removed with the process's others. */
function work(): string {
  return fs.mkdtempSync(path.join(ADDON_DIR, "work-"));
}
