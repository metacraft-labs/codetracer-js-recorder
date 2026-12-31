/**
 * `codetracer-js-recorder bundle-manifest <dir> [--out <file>]`
 * (`packages/cli/src/bundle-manifest-cmd.ts`): it writes the bundle
 * manifest (`ct-bundle.json` in the directory, or the `--out` file) and
 * prints the build hash, the SHA-256 of the manifest's bytes, as the only
 * line on standard output, so a deploy script can pass it straight to
 * `boundary-shim --build-hash`. The manifest's contents are pinned by
 * `tests/integration/deterministic-instrumentation.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "../helpers/cli.js";
import { listTree } from "../helpers/tree.js";

const USAGE =
  "Usage: codetracer-js-recorder bundle-manifest <dir> [--out <file>]";

let tmp: string;
/** A small built site. */
let site: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-bundle-manifest-"));
  site = path.join(tmp, "site");
  fs.mkdirSync(path.join(site, "js"), { recursive: true });
  fs.writeFileSync(
    path.join(site, "index.html"),
    '<!doctype html><html><head><script src="js/app.js"></script></head></html>',
  );
  fs.writeFileSync(path.join(site, "js", "app.js"), "console.log(1);\n");
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** SHA-256 of a file's bytes, as lowercase hex. */
function sha256(file: string): string {
  return createHash("sha256").update(fs.readFileSync(file)).digest("hex");
}

describe("bundle_manifest_output", () => {
  it("writes ct-bundle.json in the directory and prints its hash alone", async () => {
    const r = await runCli(["bundle-manifest", site]);
    expect(r.status, r.stderr).toBe(0);
    const manifest = path.join(site, "ct-bundle.json");
    expect(r.stdout).toBe(`${sha256(manifest)}\n`);
    expect(r.stdout).toMatch(/^[0-9a-f]{64}\n$/);
  });

  it("writes the manifest to --out instead, with the same hash", async () => {
    const inSite = await runCli(["bundle-manifest", site]);
    fs.rmSync(path.join(site, "ct-bundle.json"));
    const out = path.join(tmp, "manifests", "site.json");
    fs.mkdirSync(path.dirname(out));
    const r = await runCli(["bundle-manifest", site, "--out", out]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`${sha256(out)}\n`);
    expect(r.stdout).toBe(inSite.stdout);
    expect(listTree(site)).toEqual(["index.html", "js/app.js"]);
  });

  it("prints the same hash after boundary-shim installed the shim", async () => {
    const before = await runCli(["bundle-manifest", site]);
    const hash = before.stdout.trim();
    const shim = await runCli(["boundary-shim", site, "--build-hash", hash]);
    expect(shim.status, shim.stderr).toBe(0);
    const after = await runCli(["bundle-manifest", site]);
    expect(after.status, after.stderr).toBe(0);
    expect(after.stdout).toBe(before.stdout);
  });
});

describe("bundle_manifest_usage", () => {
  it("--help prints the usage and exits 0", async () => {
    const r = await runCli(["bundle-manifest", "--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${USAGE}\n`);
  });

  it.each([
    [["SITE", "other"], "Error: unexpected argument 'other'."],
    [["SITE", "--out"], "Error: --out needs a value."],
    [["SITE", "--bogus"], "Error: unknown option '--bogus'."],
  ])("refuses %j, writing nothing", async (args, message) => {
    const r = await runCli([
      "bundle-manifest",
      ...args.map((a) => (a === "SITE" ? site : a)),
    ]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.stderr).toContain(USAGE);
    expect(r.stdout).toBe("");
    expect(listTree(site)).toEqual(["index.html", "js/app.js"]);
  });
});
