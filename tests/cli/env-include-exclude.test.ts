/**
 * `CODETRACER_JS_RECORDER_INCLUDE` and `CODETRACER_JS_RECORDER_EXCLUDE`
 * as fallbacks for `--include` and `--exclude` (README, "Environment
 * variables"): each variable is a comma-separated glob list, the matching
 * flag replaces only that kind, and spaces around commas and empty items
 * are ignored.
 *
 * Every case runs the built CLI as a child process. `instrument` is
 * checked by which output files carry `__ct.` calls; `record` is checked
 * by which files the decoded `.ct` has steps in. Parsed options alone
 * would not show that the filters actually selected files.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { record, runCli, traceDirOf, type CliOptions } from "../helpers/cli.js";
import {
  ctPrintFull,
  findCtFile,
  requireCtPrint,
} from "../helpers/ct-print.js";
import { listTree, writeTree } from "../helpers/tree.js";

const PROJECT = {
  "app/index.js": [
    'const lib = require("./lib.js");',
    'const extra = require("./extra.js");',
    "console.log(lib.n + extra.n);",
    "",
  ].join("\n"),
  "app/lib.js": "exports.n = 1;\n",
  "app/extra.js": "exports.n = 2;\n",
};

const ALL_FILES = ["extra.js", "index.js", "lib.js"];

let tmp: string;
beforeEach(() => {
  tmp = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-env-filter-")),
  );
  writeTree(tmp, PROJECT);
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** True when `file` is instrumented source: it contains a `__ct.` call. */
function isInstrumented(file: string): boolean {
  return fs.readFileSync(file, "utf-8").includes("__ct.");
}

/**
 * The base names of the files `instrument` wrote that carry `__ct.`
 * calls, sorted. The command writes only the files it selected.
 */
async function instrumentedByCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<string[]> {
  const out = path.join(tmp, "out");
  const r = await runCli(
    ["instrument", path.join(tmp, "app"), "--out", out, ...args],
    { cwd: tmp, env },
  );
  expect(r.status, r.stderr).toBe(0);
  const written = listTree(out).filter((rel) => rel.endsWith(".js"));
  for (const rel of written) {
    expect(isInstrumented(path.join(out, rel)), rel).toBe(true);
  }
  const manifest = JSON.parse(
    fs.readFileSync(path.join(out, "codetracer.manifest.json"), "utf-8"),
  ) as { paths: string[] };
  expect(manifest.paths.map((p) => path.basename(p)).sort()).toEqual(
    written.map((rel) => path.basename(rel)).sort(),
  );
  return written.map((rel) => path.basename(rel)).sort();
}

/** The base names of the files a recording has steps in. */
async function recordedByCli(
  args: string[],
  env: Record<string, string> = {},
): Promise<string[]> {
  requireCtPrint();
  const options: CliOptions = { cwd: tmp, env };
  const r = await record(["app", "-o", "out", ...args], options);
  expect(r.status, r.stderr).toBe(0);
  expect(r.stdout).toContain("3\n");
  const bundle = ctPrintFull(findCtFile(traceDirOf(r)));
  return [...new Set(bundle.paths.map((p) => path.basename(p)))].sort();
}

describe("instrument_env_include_exclude", () => {
  it("instruments every source when neither the flags nor the variables are given", async () => {
    expect(await instrumentedByCli([])).toEqual(ALL_FILES);
  });

  it("uses CODETRACER_JS_RECORDER_INCLUDE when --include is absent", async () => {
    expect(
      await instrumentedByCli([], {
        CODETRACER_JS_RECORDER_INCLUDE: "index.js,lib.js",
      }),
    ).toEqual(["index.js", "lib.js"]);
  });

  it("uses CODETRACER_JS_RECORDER_EXCLUDE when --exclude is absent", async () => {
    expect(
      await instrumentedByCli([], {
        CODETRACER_JS_RECORDER_EXCLUDE: "lib.js",
      }),
    ).toEqual(["extra.js", "index.js"]);
  });

  it("uses --include when only the flag is given", async () => {
    expect(await instrumentedByCli(["--include", "index.js"])).toEqual([
      "index.js",
    ]);
  });

  it("uses --exclude when only the flag is given", async () => {
    expect(await instrumentedByCli(["--exclude", "lib.js"])).toEqual([
      "extra.js",
      "index.js",
    ]);
  });

  it("lets --include replace CODETRACER_JS_RECORDER_INCLUDE", async () => {
    expect(
      await instrumentedByCli(["--include", "extra.js"], {
        CODETRACER_JS_RECORDER_INCLUDE: "index.js,lib.js",
      }),
    ).toEqual(["extra.js"]);
  });

  it("lets --exclude replace CODETRACER_JS_RECORDER_EXCLUDE", async () => {
    expect(
      await instrumentedByCli(["--exclude", "extra.js"], {
        CODETRACER_JS_RECORDER_EXCLUDE: "lib.js",
      }),
    ).toEqual(["index.js", "lib.js"]);
  });

  it("lets --include replace only INCLUDE, leaving EXCLUDE in force", async () => {
    expect(
      await instrumentedByCli(
        ["--include", "index.js", "--include", "lib.js"],
        {
          CODETRACER_JS_RECORDER_INCLUDE: "extra.js",
          CODETRACER_JS_RECORDER_EXCLUDE: "lib.js",
        },
      ),
    ).toEqual(["index.js"]);
  });

  it("ignores spaces around commas and empty items in the variables", async () => {
    expect(
      await instrumentedByCli([], {
        CODETRACER_JS_RECORDER_INCLUDE: " index.js , ,lib.js,",
        CODETRACER_JS_RECORDER_EXCLUDE: " lib.js,, ",
      }),
    ).toEqual(["index.js"]);
  });
});

describe("record_env_include_exclude", () => {
  it("records every source when neither the flags nor the variables are given", async () => {
    expect(await recordedByCli([])).toEqual(ALL_FILES);
  });

  it("uses CODETRACER_JS_RECORDER_INCLUDE when --include is absent", async () => {
    expect(
      await recordedByCli([], {
        CODETRACER_JS_RECORDER_INCLUDE: "index.js,lib.js",
      }),
    ).toEqual(["index.js", "lib.js"]);
  });

  it("uses CODETRACER_JS_RECORDER_EXCLUDE when --exclude is absent", async () => {
    expect(
      await recordedByCli([], {
        CODETRACER_JS_RECORDER_EXCLUDE: "lib.js",
      }),
    ).toEqual(["extra.js", "index.js"]);
  });

  it("uses --include when only the flag is given", async () => {
    expect(await recordedByCli(["--include", "index.js"])).toEqual([
      "index.js",
    ]);
  });

  it("uses --exclude when only the flag is given", async () => {
    expect(await recordedByCli(["--exclude", "lib.js"])).toEqual([
      "extra.js",
      "index.js",
    ]);
  });

  it("lets --include replace CODETRACER_JS_RECORDER_INCLUDE", async () => {
    expect(
      await recordedByCli(["--include", "extra.js"], {
        CODETRACER_JS_RECORDER_INCLUDE: "index.js,lib.js",
      }),
    ).toEqual(["extra.js"]);
  });

  it("lets --exclude replace CODETRACER_JS_RECORDER_EXCLUDE", async () => {
    expect(
      await recordedByCli(["--exclude", "extra.js"], {
        CODETRACER_JS_RECORDER_EXCLUDE: "lib.js",
      }),
    ).toEqual(["index.js", "lib.js"]);
  });

  it("lets --include replace only INCLUDE, leaving EXCLUDE in force", async () => {
    expect(
      await recordedByCli(["--include", "index.js", "--include", "lib.js"], {
        CODETRACER_JS_RECORDER_INCLUDE: "extra.js",
        CODETRACER_JS_RECORDER_EXCLUDE: "lib.js",
      }),
    ).toEqual(["index.js"]);
  });

  it("ignores spaces around commas and empty items in the variables", async () => {
    expect(
      await recordedByCli([], {
        CODETRACER_JS_RECORDER_INCLUDE: " index.js , ,lib.js,",
        CODETRACER_JS_RECORDER_EXCLUDE: " lib.js,, ",
      }),
    ).toEqual(["index.js"]);
  });
});
