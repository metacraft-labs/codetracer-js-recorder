/**
 * `codetracer-js-recorder record <file|dir> [options] [-- app-args...]`
 * (`packages/cli/src/record-cmd.ts`), run as a user runs it: the
 * arguments it hands the program, the output directory it picks, the
 * switches it honours, the program it runs in place, the files of a
 * directory it instruments, how it refuses what it cannot record, the exit
 * status it reports, the environment variables that disable recording or
 * size the per-step snapshot, and the temp directory it cleans up.
 *
 * What landed in a recording is read back with `ct-print --full`, the
 * canonical decoder of the `.ct` container.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  record,
  runCli,
  traceDirOf,
  type CliOptions,
  type Recording,
} from "../helpers/cli.js";
import {
  ctPrintFull,
  findCtFile,
  requireCtPrint,
  type CtFullBundle,
} from "../helpers/ct-print.js";
import { runCommand } from "../helpers/run.js";
import { listTree, writeTree } from "../helpers/tree.js";
import { runnerEncoding, type RunnerValue } from "./recorded-values.js";

let tmp: string;
beforeEach(() => {
  // Resolved, as the CLI resolves the paths it reports from its working
  // directory: on macOS the temp directory is under /var, a link to
  // /private/var, and a path built from the link would never match.
  tmp = fs.realpathSync.native(
    fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-record-")),
  );
});
afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Prints the program's arguments as one line of JSON. */
const PRINT_ARGS =
  'process.stdout.write(JSON.stringify(process.argv.slice(2)) + "\\n");\n';

/** Windows, which has no signals (see `selfKillStatus`). */
const WINDOWS = process.platform === "win32";

/**
 * The status `record` exits with when the program it runs sends itself
 * `signal` with `process.kill(process.pid, signal)`. On POSIX the signal
 * kills the program, and `record` reports a signal death as 128+N, the
 * shell's convention. Windows has no signals: libuv ends the program with
 * `TerminateProcess(handle, 1)` and reports a signal to the parent only
 * when the parent sent it, so the program simply exits 1, and `record`
 * mirrors that (`uv__kill` and `uv_process_kill` in
 * https://github.com/libuv/libuv/blob/v1.x/src/win/process.c).
 */
function selfKillStatus(signal: "SIGKILL" | "SIGTERM"): number {
  return WINDOWS ? 1 : 128 + os.constants.signals[signal];
}

/** A recording that must have succeeded, decoded. */
function decoded(recording: Recording): CtFullBundle {
  requireCtPrint();
  return ctPrintFull(findCtFile(traceDirOf(recording)));
}

/** The base names of the files a recording has steps in. */
function recordedFiles(bundle: CtFullBundle): string[] {
  return [...new Set(bundle.paths.map((p) => path.basename(p)))].sort();
}

/** Record `args` with the test directory as the working directory. */
function recordIn(
  args: string[],
  options: CliOptions = {},
): Promise<Recording> {
  return record(args, { cwd: tmp, ...options });
}

describe("record_app_args", () => {
  it("hands the arguments after -- to the program and records them", async () => {
    writeTree(tmp, { "args.js": PRINT_ARGS });
    const r = await recordIn(["args.js", "-o", "out", "--", "--two", "three"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain('["--two","three"]\n');
    const { metadata } = decoded(r);
    expect(metadata.args).toEqual(["--two", "three"]);
    expect(path.basename(metadata.program)).toBe("args.js");
  });
});

/**
 * `record <file>` runs the program where it is, as `node <file>` does: the
 * entry's relative imports and requires, the files it reads next to itself
 * and its own identity (`__dirname`, `import.meta.url`, `require.main`,
 * `process.argv[1]`) are those of the original, not of a copy.
 */
describe("record_in_place", () => {
  /** Record `entry` (in `tmp`), and run it under node for the oracle. */
  async function recordAndRun(entry: string): Promise<{
    underNode: { status: number | null; stdout: string; stderr: string };
    r: Recording;
  }> {
    const underNode = await runCommand(process.execPath, [entry], {
      cwd: tmp,
      timeoutMs: 60_000,
    });
    const r = await recordIn([entry, "-o", "out"]);
    return { underNode, r };
  }

  it.each([
    [
      "an ES module importing its sibling",
      {
        "prog/main.mjs":
          'import { x } from "./lib.mjs";\nconsole.log("x =", x);\n',
        "prog/lib.mjs": "export const x = 42;\n",
      },
      "prog/main.mjs",
    ],
    [
      "a CommonJS script requiring its sibling",
      {
        "prog/main.js":
          'const { x } = require("./lib.js");\nconsole.log("x =", x);\n',
        "prog/lib.js": "exports.x = 42;\n",
      },
      "prog/main.js",
    ],
    [
      "an ES module importing from its parent directory",
      {
        "prog/tests/main.mjs":
          'import { x } from "../src/lib.mjs";\nconsole.log("x =", x);\n',
        "prog/src/lib.mjs": "export const x = 42;\n",
      },
      "prog/tests/main.mjs",
    ],
    [
      "an ES module awaiting at top level",
      {
        "prog/main.mjs":
          'const { x } = await import("./lib.mjs");\nconsole.log("x =", x);\n',
        "prog/lib.mjs": "export const x = 42;\n",
      },
      "prog/main.mjs",
    ],
  ])("records %s, entered by its file", async (_, tree, entry) => {
    writeTree(tmp, tree);
    const { underNode, r } = await recordAndRun(entry);
    expect(underNode.status, underNode.stderr).toBe(0);
    expect(underNode.stdout).toBe("x = 42\n");
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(`x = 42\nTrace written to: ${r.traceDir}\n`);
    const bundle = decoded(r);
    expect(bundle.counts.steps).toBeGreaterThan(0);
    // The entry is instrumented; its siblings run as they are.
    expect(recordedFiles(bundle)).toEqual([path.basename(entry)]);
  });

  it("gives the program its own identity, not a copy's", async () => {
    writeTree(tmp, {
      "prog/main.js": [
        'const fs = require("node:fs");',
        'const path = require("node:path");',
        "console.log(JSON.stringify({",
        "  dirname: __dirname,",
        "  filename: __filename,",
        "  argv1: process.argv[1],",
        "  main: require.main === module,",
        '  data: fs.readFileSync(path.join(__dirname, "data.txt"), "utf-8"),',
        "}));",
        "",
      ].join("\n"),
      "prog/data.txt": "read next to the script",
      "prog/main.mjs": [
        'import { readFileSync } from "node:fs";',
        "console.log(JSON.stringify({",
        "  url: import.meta.url,",
        "  argv1: process.argv[1],",
        '  data: readFileSync(new URL("./data.txt", import.meta.url), "utf-8"),',
        "}));",
        "",
      ].join("\n"),
    });
    const dir = path.join(tmp, "prog");
    for (const entry of ["prog/main.js", "prog/main.mjs"]) {
      const { underNode, r } = await recordAndRun(entry);
      expect(underNode.status, underNode.stderr).toBe(0);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(`${underNode.stdout}Trace written to: ${r.traceDir}\n`);
      const seen = JSON.parse(underNode.stdout) as Record<string, unknown>;
      expect(seen.argv1).toBe(path.join(dir, path.basename(entry)));
      expect(seen.data).toBe("read next to the script");
      if (entry.endsWith(".js")) {
        expect(seen.dirname).toBe(dir);
        expect(seen.main).toBe(true);
      }
    }
    // Recording wrote nothing into the program's directory.
    expect(listTree(dir)).toEqual(["data.txt", "main.js", "main.mjs"]);
  });
});

describe("record_usage", () => {
  it("--help prints the usage and exits 0", async () => {
    const r = await runCli(["record", "--help"]);
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/^Usage: codetracer-js-recorder record <file> /);
  });

  it("refuses an unknown flag with status 2, recording nothing", async () => {
    writeTree(tmp, { "app.js": "let a = 1;\n" });
    const r = await recordIn(["app.js", "--verbose", "-o", "out"]);
    expect(r.status).toBe(2);
    expect(r.stderr).toContain(
      "Error: unexpected argument '--verbose' (use --help for usage).",
    );
    expect(listTree(tmp)).toEqual(["app.js"]);
  });

  it("refuses an entry that does not exist, recording nothing", async () => {
    const r = await recordIn(["missing.js", "-o", "out"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      `Error: entry file '${path.join(tmp, "missing.js")}' does not exist.`,
    );
    expect(listTree(tmp)).toEqual([]);
  });
});

describe("record_out_dir", () => {
  it.each([
    ["no flag and no variable", {}],
    [
      "an empty CODETRACER_JS_RECORDER_OUT_DIR",
      { CODETRACER_JS_RECORDER_OUT_DIR: "" },
    ],
  ])("writes under ./ct-traces/ with %s", async (_, env) => {
    writeTree(tmp, { "app.js": "let a = 1;\n" });
    const r = await recordIn(["app.js"], { env });
    expect(path.dirname(traceDirOf(r))).toBe(path.join(tmp, "ct-traces"));
  });

  /** Every file under `dir`, with the SHA-256 of its bytes. */
  function fileHashes(dir: string): Record<string, string> {
    return Object.fromEntries(
      listTree(dir).map((rel) => [
        rel,
        crypto
          .createHash("sha256")
          .update(fs.readFileSync(path.join(dir, rel)))
          .digest("hex"),
      ]),
    );
  }

  // The README lays the output out as `<out-dir>/trace-<N>/`, one numbered
  // directory per recording, and `read-spans` asks which recording to read
  // when an output directory holds several. The program changes between the
  // two runs, as it does while one works on it, so a second recording
  // written over the first would change the first one's files.
  it("gives a second recording into the same directory its own trace-<n>, keeping the first", async () => {
    writeTree(tmp, { "app.js": "let a = 1;\n" });
    const first = traceDirOf(await recordIn(["app.js", "-o", "out"]));
    const firstFiles = fileHashes(first);
    writeTree(tmp, { "app.js": "let a = 2;\n" });
    const second = traceDirOf(await recordIn(["app.js", "-o", "out"]));

    expect(second).not.toBe(first);
    const out = path.join(tmp, "out");
    for (const dir of [first, second]) {
      expect(path.dirname(dir)).toBe(out);
      expect(path.basename(dir)).toMatch(/^trace-\d+$/);
    }
    expect(fs.readdirSync(out).sort()).toEqual(
      [path.basename(first), path.basename(second)].sort(),
    );
    expect(fileHashes(first)).toEqual(firstFiles);
  });
});

describe("record_switches", () => {
  it("--column-aware records column-aware steps, as the default does", async () => {
    writeTree(tmp, { "app.js": "let a = 1; let b = a + 1;\n" });
    for (const flags of [[], ["--column-aware"]]) {
      const out = `out${flags.join("")}`;
      const r = await recordIn(["app.js", "-o", out, ...flags]);
      const bundle = decoded(r);
      expect(
        bundle.metadata.flags?.has_column_aware_steps,
        flags.join(" "),
      ).toBe(true);
    }
  });

  /**
   * A one-line bundle long enough for the minified-source heuristic
   * (500 characters a line), with statements prettier can break apart.
   */
  function minifiedLibrary(): string {
    const fns: string[] = [];
    for (let i = 0; i < 12; i++) {
      fns.push(
        `function f${i}(a${i},b${i}){var l${i}=a${i}+b${i};return l${i}*2;}`,
      );
    }
    return `${fns.join("")}module.exports={call:f11};`;
  }
  const DRIVER =
    'var lib = require("./lib.min.js");\nconsole.log(lib.call(2, 3));\n';

  it("--autoformat pre-formats a minified source", async () => {
    writeTree(tmp, {
      "app/index.js": DRIVER,
      "app/lib.min.js": minifiedLibrary(),
    });
    const r = await recordIn(["app", "-o", "out", "--autoformat"]);
    expect(r.stderr).toContain(
      "autoformat: pre-formatted minified source 'lib.min.js'",
    );
    expect(r.stdout).toContain("10\n");
    expect(decoded(r).counts.source_views).toBe(1);
  });

  it("leaves a minified source with its own source map as it is", async () => {
    writeTree(tmp, {
      "app/index.js": DRIVER,
      "app/lib.min.js": minifiedLibrary(),
      "app/lib.min.js.map": JSON.stringify({
        version: 3,
        sources: ["lib.js"],
        names: [],
        mappings: "",
      }),
    });
    const r = await recordIn(["app", "-o", "out"]);
    expect(r.stderr).not.toContain("autoformat");
    expect(r.stdout).toContain("10\n");
    expect(decoded(r).counts.source_views).toBe(0);
  });
});

describe("record_directory", () => {
  const PROJECT = {
    "app/index.js":
      'const lib = require("./lib.js");\nconsole.log(lib.twice(21));\n',
    "app/lib.js": "exports.twice = function (n) {\n  return n * 2;\n};\n",
  };

  it("records every file of a directory entered through its index.js", async () => {
    writeTree(tmp, PROJECT);
    const r = await recordIn(["app", "-o", "out"]);
    expect(r.stdout).toContain("42\n");
    expect(recordedFiles(decoded(r))).toEqual(["index.js", "lib.js"]);
  });

  it("instruments only the files --include matches", async () => {
    writeTree(tmp, PROJECT);
    const r = await recordIn(["app", "-o", "out", "--include", "index.js"]);
    expect(r.stdout).toContain("42\n");
    expect(recordedFiles(decoded(r))).toEqual(["index.js"]);
  });

  it("runs the files --exclude matches without instrumenting them", async () => {
    writeTree(tmp, PROJECT);
    const r = await recordIn(["app", "-o", "out", "--exclude", "lib.js"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("42\n");
    expect(recordedFiles(decoded(r))).toEqual(["index.js"]);
  });

  /**
   * A directory whose program loads more than its sources: a JSON module,
   * a data file read next to `__dirname`, and an installed package.
   */
  const APP_WITH_DATA = {
    "app/index.js": [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const config = require("./config.json");',
      'const dataFile = path.join(__dirname, "data", "words.txt");',
      'const words = fs.readFileSync(dataFile, "utf-8").trim();',
      'console.log(require("greeting") + " " + config.name + ": " + words);',
      "",
    ].join("\n"),
    "app/config.json": '{ "name": "config.json" }\n',
    "app/data/words.txt": "read from data/words.txt\n",
    "app/node_modules/greeting.js": 'module.exports = "hello";\n',
  };

  it.each([
    ["no filter", []],
    // Matches config.json and words.txt too: they still run as they are.
    ["an --include that matches every file", ["--include", "**"]],
    // Replaces the default exclusion of node_modules.
    ["an --exclude", ["--exclude", "**/*.test.js"]],
  ])(
    "runs a program that loads the directory's other files as node does, with %s",
    async (_, flags) => {
      writeTree(tmp, APP_WITH_DATA);
      const underNode = await runCommand(process.execPath, ["app/index.js"], {
        cwd: tmp,
        timeoutMs: 60_000,
      });
      expect(underNode.status, underNode.stderr).toBe(0);
      expect(underNode.stdout).toBe(
        "hello config.json: read from data/words.txt\n",
      );

      const r = await recordIn(["app", "-o", "out", ...flags]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(
        `${underNode.stdout}Trace written to: ${r.traceDir}\n`,
      );
      // The program's one source is recorded; the files it loads are not
      // sources and run as they are, the package from the project's own
      // node_modules.
      expect(recordedFiles(decoded(r))).toEqual(["index.js"]);
      // Recording wrote nothing into the project.
      for (const [file, content] of Object.entries(APP_WITH_DATA)) {
        expect(fs.readFileSync(path.join(tmp, file), "utf-8")).toBe(content);
      }
      expect(listTree(path.join(tmp, "app"))).toEqual(
        Object.keys(APP_WITH_DATA)
          .map((file) => file.slice("app/".length))
          .sort(),
      );
    },
  );

  it("runs a directory whose package.json declares ES modules as node does", async () => {
    // The program runs in place, so its package.json's "type" governs its
    // sources as it governs them under node.
    writeTree(tmp, {
      "app/package.json": '{ "type": "module", "version": "1.2.3" }\n',
      "app/index.js": [
        'import { createRequire } from "node:module";',
        "const require = createRequire(import.meta.url);",
        'console.log("version " + require("./package.json").version);',
        "",
      ].join("\n"),
    });
    const underNode = await runCommand(process.execPath, ["app/index.js"], {
      cwd: tmp,
      timeoutMs: 60_000,
    });
    expect(underNode.status, underNode.stderr).toBe(0);
    expect(underNode.stdout).toBe("version 1.2.3\n");

    const r = await recordIn(["app", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toBe(
      `${underNode.stdout}Trace written to: ${r.traceDir}\n`,
    );
    expect(recordedFiles(decoded(r))).toEqual(["index.js"]);
  });

  it("runs a directory in place, instrumenting nothing under node_modules, .git or its own output", async () => {
    writeTree(tmp, {
      "app/index.js": [
        'require("./lib/node_modules/dep.js");',
        'require("./out/trace-1/files/index.js");',
        'console.log(require("greeting") + " from " + __dirname);',
        "",
      ].join("\n"),
      "app/.git/hooks/post-commit.js": "module.exports = 1;\n",
      "app/node_modules/greeting.js": 'module.exports = "hello";\n',
      "app/lib/node_modules/dep.js": "module.exports = 1;\n",
      // An earlier trace in the output directory, which lies in app/.
      "app/out/trace-1/files/index.js": 'console.log("an earlier trace");\n',
    });
    const r = await recordIn(["app", "-o", "app/out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain(
      `an earlier trace\nhello from ${path.join(tmp, "app")}\n`,
    );
    expect(recordedFiles(decoded(r))).toEqual(["index.js"]);
  });

  it("records the program, not an earlier trace's copy of it, when the output is inside the directory", async () => {
    // `record .` writes to ./ct-traces/, inside the directory it records,
    // and each trace there keeps a copy of the program's sources.
    writeTree(tmp, {
      "app/index.js": "const answer = 6 * 7;\nconsole.log(answer);\n",
    });
    for (const run of ["first", "second"]) {
      const r = await record(["."], { cwd: path.join(tmp, "app") });
      expect(r.status, `${run} recording: ${r.stderr}`).toBe(0);
      expect(r.stdout).toContain("42\n");
      const { metadata, paths } = decoded(r);
      expect(metadata.program, run).not.toContain("ct-traces");
      expect(
        paths.filter((p) => p.includes("ct-traces")),
        run,
      ).toEqual([]);
    }
  });

  it("enters a directory through its index.ts", async () => {
    writeTree(tmp, {
      "app/index.ts": "const answer: number = 6 * 7;\nconsole.log(answer);\n",
    });
    const r = await recordIn(["app", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("42\n");
    expect(recordedFiles(decoded(r))).toEqual(["index.ts"]);
  });

  it("refuses a directory without an index.js or index.ts", async () => {
    writeTree(tmp, { "app/main.js": "let a = 1;\n" });
    const r = await recordIn(["app", "-o", "out"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "Error: no index.js or index.ts found in the directory.",
    );
    expect(listTree(tmp)).toEqual(["app/main.js"]);
  });
});

describe("record_failures", () => {
  it("refuses a program none of whose files can be instrumented", async () => {
    writeTree(tmp, { "broken.js": "function (\n" });
    const r = await recordIn(["broken.js", "-o", "out"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      `Warning: failed to instrument '${path.join(tmp, "broken.js")}'`,
    );
    expect(r.stderr).toContain(
      "Error: no files were successfully instrumented.",
    );
    expect(r.stdout).not.toContain("Trace written to:");
    expect(listTree(tmp)).toEqual(["broken.js"]);
  });

  it("exits with the status the program exited with", async () => {
    writeTree(tmp, { "app.js": "let a = 1;\nprocess.exit(3);\n" });
    const r = await recordIn(["app.js", "-o", "out"]);
    expect(r.status).toBe(3);
    expect(r.stderr).toContain("Warning: recorded program exited with code 3");
    expect(r.traceDir).toBeDefined();
  });

  it("exits 128+N for a program killed by signal N, with no trace", async () => {
    writeTree(tmp, {
      "app.js": 'let a = 1;\nprocess.kill(process.pid, "SIGKILL");\n',
    });
    const r = await recordIn(["app.js", "-o", "out"]);
    expect(r.status).toBe(selfKillStatus("SIGKILL"));
    expect(r.stderr).toContain(
      WINDOWS
        ? "Warning: recorded program exited with code 1"
        : "Warning: recorded program was killed by signal SIGKILL",
    );
    expect(r.stderr).toContain(
      "Warning: trace directory marker not found. The recording may have failed.",
    );
    expect(r.stdout).not.toContain("Trace written to:");
  });
});

describe("record_disabled", () => {
  it.each(["1", "true", "TRUE", "True"])(
    "CODETRACER_JS_RECORDER_DISABLED=%s runs the program unrecorded",
    async (value) => {
      writeTree(tmp, { "args.js": PRINT_ARGS });
      const r = await recordIn(["args.js", "-o", "out", "--", "a", "--b"], {
        env: { CODETRACER_JS_RECORDER_DISABLED: value },
      });
      expect(r.status, r.stderr).toBe(0);
      expect(r.stderr).toContain(
        "recording disabled by CODETRACER_JS_RECORDER_DISABLED",
      );
      expect(r.stdout).toBe('["a","--b"]\n');
      expect(listTree(tmp)).toEqual(["args.js"]);
    },
  );

  it("exits with the status the unrecorded program exited with", async () => {
    writeTree(tmp, { "app.js": "process.exit(3);\n" });
    const r = await recordIn(["app.js"], {
      env: { CODETRACER_JS_RECORDER_DISABLED: "1" },
    });
    expect(r.status).toBe(3);
  });

  // A signal leaves the program no exit status to mirror. Unrecorded, it is
  // reported as the recording path reports it (record_failures): 128+N, so
  // a pipeline that opted out of recording still sees the program crash.
  // Two signals, so that on POSIX only N itself gives both statuses.
  it.each(["SIGKILL", "SIGTERM"] as const)(
    "exits 128+N for an unrecorded program killed by %s",
    async (signal) => {
      writeTree(tmp, { "app.js": `process.kill(process.pid, "${signal}");\n` });
      const r = await recordIn(["app.js"], {
        env: { CODETRACER_JS_RECORDER_DISABLED: "1" },
      });
      expect(r.status, r.stderr).toBe(selfKillStatus(signal));
      expect(listTree(tmp)).toEqual(["app.js"]);
    },
  );

  // Node has no name for a Linux real-time signal (34-64) and reports it
  // as `signal: ""`. It is still a signal death, so `record` exits with
  // the plain failure 1, never 0. Linux only: elsewhere `process.kill`
  // refuses signal 40, and the program would exit 1 for that reason
  // without reaching the signal path.
  it.runIf(process.platform === "linux")(
    "exits 1 for an unrecorded program killed by a signal Node cannot name",
    async () => {
      writeTree(tmp, { "app.js": "process.kill(process.pid, 40);\n" });
      const r = await recordIn(["app.js"], {
        env: { CODETRACER_JS_RECORDER_DISABLED: "1" },
      });
      expect(r.status, r.stderr).toBe(1);
      expect(listTree(tmp)).toEqual(["app.js"]);
    },
  );

  it("refuses an entry that does not exist", async () => {
    const r = await recordIn(["missing.js"], {
      env: { CODETRACER_JS_RECORDER_DISABLED: "1" },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      `Error: entry file '${path.join(tmp, "missing.js")}' does not exist.`,
    );
  });
});

describe("record_temp_directory", () => {
  it("removes its temp directory and leaves the project's node_modules intact", async () => {
    writeTree(tmp, {
      "project/app.js": 'console.log(require("greeting"));\n',
      "project/node_modules/greeting/index.js": 'module.exports = "hello";\n',
      "staging/.keep": "",
    });
    const staging = path.join(tmp, "staging");
    const r = await recordIn(["project/app.js", "-o", "out"], {
      env: { TMPDIR: staging, TMP: staging, TEMP: staging },
    });
    expect(r.status, r.stderr).toBe(0);
    // The program found its dependency through the project's node_modules.
    expect(r.stdout).toContain("hello\n");
    expect(fs.readdirSync(staging)).toEqual([".keep"]);
    expect(listTree(path.join(tmp, "project"))).toEqual([
      "app.js",
      "node_modules/greeting/index.js",
    ]);
  });

  it("removes its temp directory when it refuses a directory it cannot instrument", async () => {
    // The refusal comes after the directory was walked: nothing of it may
    // stay behind in the temp directory.
    writeTree(tmp, {
      "project/index.js": "function (\n",
      "project/data.json": '{"secret": "kept out of the temp directory"}\n',
      "staging/.keep": "",
    });
    const staging = path.join(tmp, "staging");
    const r = await recordIn(["project", "-o", "out"], {
      env: { TMPDIR: staging, TMP: staging, TEMP: staging },
    });
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(
      "Error: no files were successfully instrumented.",
    );
    expect(fs.readdirSync(staging)).toEqual([".keep"]);
  });
});

describe("record_step_locals_budget", () => {
  // A step snapshot holds every live binding, each collection cut to the
  // step budget (the write event of an assignment keeps the whole value).
  // A Set shows the cut in a recording: see `recorded-values.ts`.
  const PROGRAM = [
    "function fill() {",
    "  const seen = new Set();",
    "  for (let i = 0; i < 40; i++) seen.add(i);",
    "  return seen.size;",
    "}",
    "fill();",
    "",
  ].join("\n");

  /** The elements of `seen` the snapshot of `return seen.size;` shows. */
  async function shownOnReturn(
    env: Record<string, string>,
  ): Promise<unknown[]> {
    writeTree(tmp, { "fill.js": PROGRAM });
    const bundle = decoded(await recordIn(["fill.js", "-o", "out"], { env }));
    for (const e of bundle.events) {
      if (e.kind !== "step" || e.line !== 4) continue;
      const seen = e.vars.find((v) => v.varname === "seen");
      if (seen === undefined) continue;
      return (runnerEncoding(seen.value) as RunnerValue[]).map((v) => v.value);
    }
    throw new Error("no step on line 4 shows seen");
  }

  it.each([
    ["32 elements by default", {}, 32],
    [
      "CODETRACER_JS_STEP_LOCALS_MAX_SIZE=2",
      { CODETRACER_JS_STEP_LOCALS_MAX_SIZE: "2" },
      2,
    ],
    [
      "CODETRACER_JS_STEP_LOCALS_MAX_SIZE=0",
      { CODETRACER_JS_STEP_LOCALS_MAX_SIZE: "0" },
      0,
    ],
  ])("a step snapshot shows %s", async (_, env, budget) => {
    expect(await shownOnReturn(env)).toEqual([
      ...Array.from({ length: budget }, (__, i) => i),
      `[... ${40 - budget} more]`,
    ]);
  });
});

describe("record_event_buffer", () => {
  it("keeps every event of a run longer than one event buffer", async () => {
    // The runner buffers 4096 events before handing them to the native
    // addon; this run records more than twice that many.
    writeTree(tmp, {
      "loop.js": [
        "let total = 0;",
        "for (let i = 0; i < 3000; i++) {",
        "  total += i;",
        "}",
        "console.log(total);",
        "",
      ].join("\n"),
    });
    const r = await recordIn(["loop.js", "-o", "out"]);
    const bundle = decoded(r);
    const loopSteps = bundle.events.filter(
      (e) => e.kind === "step" && e.line === 3,
    );
    expect(loopSteps).toHaveLength(3000);
    const io = bundle.events.flatMap((e) => (e.kind === "io" ? [e.text] : []));
    expect(io).toEqual([String((2999 * 3000) / 2)]);
  });
});

describe("record_async_contexts", () => {
  it("switches threads where an async function resumes", async () => {
    // The runner records each async context as a thread of the trace
    // (`async_hooks.executionAsyncId()`): a continuation after `await`
    // runs in a new context, so the trace starts that thread and switches
    // to it before the continuation's first step.
    writeTree(tmp, {
      "resume.js": [
        "async function work() {",
        "  await null;",
        "  let after = 1;",
        "  return after;",
        "}",
        "work();",
        "",
      ].join("\n"),
    });
    const bundle = decoded(await recordIn(["resume.js", "-o", "out"]));
    let current: number | undefined;
    let first: number | undefined;
    let resumedOn: number | undefined;
    for (const e of bundle.events) {
      if (e.kind === "thread_start" && first === undefined) {
        first = current = e.thread_id;
      } else if (e.kind === "thread_switch") {
        current = e.thread_id;
      } else if (e.kind === "step" && e.line === 3) {
        resumedOn = current;
      }
    }
    expect(first).toBeDefined();
    expect(resumedOn).toBeDefined();
    expect(resumedOn).not.toBe(first);
  });
});
