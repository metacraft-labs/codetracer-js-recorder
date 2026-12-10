/**
 * `codetracer-js-recorder instrument <src> --out <dir>`
 * (`packages/cli/src/instrument-cmd.ts`): its usage errors, the refusal of
 * a source with nothing to instrument, source maps only when asked for, a
 * file that cannot be instrumented reported and left out while the rest
 * are written, and the endpoint `--browser` bakes into its runtime stub.
 *
 * The stub's own behaviour is pinned by `browser-runtime-stub.test.ts`.
 * Every case runs the built CLI as a child process on real directories.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "../helpers/cli.js";
import { listTree, writeTree } from "../helpers/tree.js";
import { loadStub } from "./stub-harness.js";

let tmp: string;
beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-instrument-"));
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe("instrument_usage", () => {
  it("--help prints the command's usage and exits 0", async () => {
    const r = await runCli(["instrument", "--help"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      "Usage: codetracer-js-recorder instrument <src> --out <dir>",
    );
  });

  it("refuses to run without --out, writing nothing", async () => {
    writeTree(tmp, { "src/app.js": "let a = 1;\n" });
    for (const args of [["src"], ["src", "--out"]]) {
      const r = await runCli(["instrument", ...args], { cwd: tmp });
      expect(r.status, args.join(" ")).toBe(1);
      expect(r.stderr).toContain("Error: --out <dir> is required.");
    }
    expect(listTree(tmp)).toEqual(["src/app.js"]);
  });

  it("refuses a source with nothing to instrument, writing nothing", async () => {
    writeTree(tmp, {
      "src/README.md": "# no code here\n",
      "src/node_modules/dep/index.js": "module.exports = 1;\n",
    });
    const out = path.join(tmp, "out");
    const r = await runCli(["instrument", path.join(tmp, "src"), "--out", out]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Error: No instrumentable files found.");
    expect(fs.existsSync(out)).toBe(false);
  });
});

describe("instrument_source_maps", () => {
  const SOURCES = {
    "app.js": "function twice(n) {\n  return n * 2;\n}\ntwice(2);\n",
    "lib/util.js": "const x = 1;\nmodule.exports = x + 1;\n",
  };

  it("writes no source map unless --source-maps is given", async () => {
    writeTree(path.join(tmp, "src"), SOURCES);
    const out = path.join(tmp, "out");
    const r = await runCli(["instrument", path.join(tmp, "src"), "--out", out]);
    expect(r.status, r.stderr).toBe(0);
    expect(listTree(out)).toEqual([
      "app.js",
      "codetracer.manifest.json",
      "lib/util.js",
    ]);
  });

  it("writes one source map per instrumented file with --source-maps", async () => {
    writeTree(path.join(tmp, "src"), SOURCES);
    const out = path.join(tmp, "out");
    const r = await runCli([
      "instrument",
      path.join(tmp, "src"),
      "--out",
      out,
      "--source-maps",
    ]);
    expect(r.status, r.stderr).toBe(0);
    expect(listTree(out)).toEqual([
      "app.js",
      "app.js.map",
      "codetracer.manifest.json",
      "lib/util.js",
      "lib/util.js.map",
    ]);
    for (const rel of Object.keys(SOURCES)) {
      const map = JSON.parse(
        fs.readFileSync(path.join(out, `${rel}.map`), "utf-8"),
      ) as { version: number; sources: string[] };
      expect(map.version, rel).toBe(3);
      expect(
        map.sources.some((s) => s.endsWith(path.basename(rel))),
        `${rel}.map names its source: ${JSON.stringify(map.sources)}`,
      ).toBe(true);
    }
  });
});

describe("instrument_partial_failure", () => {
  it("reports a file it cannot instrument, leaves it out and writes the rest", async () => {
    writeTree(path.join(tmp, "src"), {
      "broken.js": "function (\n",
      "ok.js": "let total = 1;\ntotal += 2;\n",
    });
    const out = path.join(tmp, "out");
    const r = await runCli(["instrument", path.join(tmp, "src"), "--out", out]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(`Instrumented 1 file(s) -> ${out}`);
    expect(r.stderr).toContain(
      `Warning: failed to instrument '${path.join(tmp, "src", "broken.js")}'`,
    );
    expect(listTree(out)).toEqual(["codetracer.manifest.json", "ok.js"]);
    const manifest = JSON.parse(
      fs.readFileSync(path.join(out, "codetracer.manifest.json"), "utf-8"),
    ) as { paths: string[] };
    expect(manifest.paths.map((p) => path.basename(p))).toEqual(["ok.js"]);
  });
});

describe("instrument_browser_endpoint", () => {
  /** Instrument one file with `--browser` and the extra `flags`. */
  async function stubFor(flags: string[]): Promise<{
    stdout: string;
    stub: string;
  }> {
    writeTree(path.join(tmp, "src"), { "app.js": "var x = 1;\n" });
    const out = path.join(tmp, "out");
    const r = await runCli([
      "instrument",
      path.join(tmp, "src"),
      "--out",
      out,
      "--browser",
      ...flags,
    ]);
    expect(r.status, r.stderr).toBe(0);
    const stubPath = path.join(out, "codetracer-runtime.js");
    expect(r.stdout).toContain(`Browser runtime stub written to ${stubPath}`);
    return { stdout: r.stdout, stub: fs.readFileSync(stubPath, "utf-8") };
  }

  it("connects to ws://localhost:9230/ct-stream by default", async () => {
    const { stub } = await stubFor([]);
    const { sockets } = loadStub(stub);
    expect(sockets.map((s) => s.url)).toEqual([
      "ws://localhost:9230/ct-stream",
    ]);
  });

  it("connects to the --endpoint given", async () => {
    const { stub } = await stubFor(["--endpoint", "ws://127.0.0.1:4567/trace"]);
    const { sockets } = loadStub(stub);
    expect(sockets.map((s) => s.url)).toEqual(["ws://127.0.0.1:4567/trace"]);
  });

  it("writes no stub without --browser", async () => {
    writeTree(path.join(tmp, "src"), { "app.js": "var x = 1;\n" });
    const out = path.join(tmp, "out");
    const r = await runCli(["instrument", path.join(tmp, "src"), "--out", out]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).not.toContain("Browser runtime stub");
    expect(fs.existsSync(path.join(out, "codetracer-runtime.js"))).toBe(false);
  });
});
