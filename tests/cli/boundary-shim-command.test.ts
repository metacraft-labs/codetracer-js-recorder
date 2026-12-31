/**
 * `codetracer-js-recorder boundary-shim <html-file|dir>... [--build-hash
 * <hex>] [--ingest <url> [--consent-required]] [--import-seam]`
 * (`packages/cli/src/boundary-shim-cmd.ts`): the build hash it accepts, the
 * configuration it writes into each page's bootstrap, the scripts
 * `--import-seam` rewrites and reports, and its refusals.
 *
 * The configuration is read back from the page the CLI wrote: the
 * bootstrap sets `globalThis.__ctBoundaryShimConfig` to it as JSON before
 * running the shim (`bootstrapScript` in `@codetracer/boundary-shim`).
 * Where the bootstrap goes in the page is pinned by
 * `tests/boundary/bootstrap-placement.test.ts`.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "../helpers/cli.js";

const USAGE =
  "Usage: codetracer-js-recorder boundary-shim <html-file|dir>... [--build-hash <hex>] [--ingest <url> [--consent-required]] [--import-seam]";
const PAGE =
  "<!doctype html><html><head><title>t</title></head><body></body></html>";
const HASH = "0123456789abcdef".repeat(4);

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-shim-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Write a page at `rel` under the test directory and return its path. */
function writeFile(rel: string, content: string): string {
  const file = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** The configuration the bootstrap in `page` hands the shim. */
function configOf(page: string): unknown {
  const html = fs.readFileSync(page, "utf-8");
  const m = html.match(/globalThis\.__ctBoundaryShimConfig=(.*?);\n/);
  if (m === null) throw new Error(`no shim configuration in ${page}`);
  return JSON.parse(m[1]);
}

describe("boundary_shim_build_hash", () => {
  it.each([
    ["upper-case hex", HASH.toUpperCase()],
    ["63 digits", HASH.slice(1)],
    ["65 digits", HASH + "0"],
    ["a prefix before 64 digits", "x" + HASH],
    ["a suffix after 64 digits", HASH + "x"],
  ])("refuses a hash of %s and leaves the page alone", async (_, hash) => {
    const page = writeFile("index.html", PAGE);
    const r = await runCli(["boundary-shim", page, "--build-hash", hash]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "Error: --build-hash must be 64 lowercase hex digits (a SHA-256).",
    );
    expect(r.stdout).toBe("");
    expect(fs.readFileSync(page, "utf-8")).toBe(PAGE);
  });

  it("refuses --build-hash without a value", async () => {
    const page = writeFile("index.html", PAGE);
    const r = await runCli(["boundary-shim", page, "--build-hash"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: --build-hash needs a value.");
    expect(fs.readFileSync(page, "utf-8")).toBe(PAGE);
  });
});

describe("boundary_shim_config", () => {
  it.each([
    [[], { buildHash: "" }],
    [["--build-hash", HASH], { buildHash: HASH }],
    [
      ["--build-hash", HASH, "--ingest", "https://ingest.test/api"],
      { buildHash: HASH, ingest: "https://ingest.test/api" },
    ],
    [
      ["--build-hash", HASH, "--ingest", "/ingest", "--consent-required"],
      { buildHash: HASH, ingest: "/ingest", consentRequired: true },
    ],
    [["--import-seam"], { buildHash: "", importSeam: true }],
  ])("%j writes %j into the bootstrap", async (args, config) => {
    const page = writeFile("index.html", PAGE);
    const r = await runCli(["boundary-shim", page, ...args]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`injected: ${page}\n`);
    expect(configOf(page)).toEqual(config);
  });
});

describe("boundary_shim_import_seam", () => {
  const LAZY = 'export const load = () => import("./lazy.js");\n';
  const PLAIN = "export const two = 1 + 1;\n";

  it("rewrites and reports the scripts with a dynamic import", async () => {
    const page = writeFile("site/index.html", PAGE);
    const lazy = writeFile("site/js/app.js", LAZY);
    const plain = writeFile("site/js/plain.mjs", PLAIN);
    const r = await runCli([
      "boundary-shim",
      path.join(tmp, "site"),
      "--import-seam",
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`injected: ${page}\nimport seam: ${lazy}\n`);
    const rewritten = fs.readFileSync(lazy, "utf-8");
    expect(rewritten).toContain("globalThis.__ctBoundaryImport");
    expect(rewritten).not.toBe(LAZY);
    expect(fs.readFileSync(plain, "utf-8")).toBe(PLAIN);
  });

  it("leaves every script alone without --import-seam", async () => {
    const page = writeFile("site/index.html", PAGE);
    const lazy = writeFile("site/js/app.js", LAZY);
    const r = await runCli(["boundary-shim", path.join(tmp, "site")]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`injected: ${page}\n`);
    expect(fs.readFileSync(lazy, "utf-8")).toBe(LAZY);
  });
});

describe("boundary_shim_inputs", () => {
  it("--help prints the usage and exits 0", async () => {
    const r = await runCli(["boundary-shim", "--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toBe(`${USAGE}\n`);
  });

  it("reports the pages it was given in sorted order", async () => {
    const b = writeFile("b.html", PAGE);
    const a = writeFile("a.html", PAGE);
    const r = await runCli(["boundary-shim", b, a]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`injected: ${a}\ninjected: ${b}\n`);
  });

  it("refuses a directory without a page", async () => {
    const script = writeFile("site/app.js", "export {};\n");
    const r = await runCli(["boundary-shim", path.join(tmp, "site")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: no .html files found.");
    expect(r.stderr).toContain(USAGE);
    expect(fs.readFileSync(script, "utf-8")).toBe("export {};\n");
  });

  it("refuses a path it cannot read", async () => {
    const r = await runCli(["boundary-shim", path.join(tmp, "missing")]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: cannot read '");
  });

  it("refuses an option it does not know", async () => {
    const page = writeFile("index.html", PAGE);
    const r = await runCli(["boundary-shim", page, "--bogus"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: unknown option '--bogus'.");
    expect(fs.readFileSync(page, "utf-8")).toBe(PAGE);
  });
});
