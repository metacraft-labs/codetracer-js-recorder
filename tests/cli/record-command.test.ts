/**
 * `codetracer-js-recorder record <file|dir> [options] [-- app-args...]`
 * (`packages/cli/src/record-cmd.ts`), run as a user runs it: the
 * arguments it hands the program, the output directory it picks, the
 * switches it honours, the files of a directory it instruments and stages,
 * how it refuses what it cannot record, the exit status it reports, the
 * environment variables that disable recording or size the per-step
 * snapshot, and the staging directory it cleans up.
 *
 * What landed in a recording is read back with `ct-print --full`, the
 * canonical decoder of the `.ct` container.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as module from "node:module";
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
    // The package.json is staged with the program, so its "type" governs
    // the staged sources as it governs them under node.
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

  /**
   * Prints, as one line of JSON, every entry of the directory the program
   * runs from, a symbolic link marked `@` and not followed: under `record`,
   * that is the staging directory.
   */
  const LIST_STAGED = [
    'const fs = require("node:fs");',
    'const path = require("node:path");',
    "function list(dir, rel) {",
    "  const out = [];",
    "  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {",
    '    const child = rel === "" ? e.name : rel + "/" + e.name;',
    '    if (e.isSymbolicLink()) out.push(child + "@");',
    "    else if (e.isDirectory()) out.push(...list(path.join(dir, e.name), child));",
    "    else out.push(child);",
    "  }",
    "  return out;",
    "}",
    'console.log(JSON.stringify(list(__dirname, "").sort()));',
    "",
  ].join("\n");

  it("stages no node_modules, no .git and none of the recording's own output", async () => {
    writeTree(tmp, {
      "app/index.js": LIST_STAGED,
      "app/config.json": "{}\n",
      "app/.git/HEAD": "ref: refs/heads/main\n",
      // The project's node_modules is linked into the staging directory;
      // a nested one is not linked, so only the walk keeps it out.
      "app/node_modules/greeting.js": 'module.exports = "hello";\n',
      "app/lib/node_modules/dep.js": "module.exports = 1;\n",
      // An earlier trace in the output directory, which lies in app/.
      "app/out/trace-1/files/index.js": 'console.log("an earlier trace");\n',
    });
    const r = await recordIn(["app", "-o", "app/out"]);
    expect(r.status, r.stderr).toBe(0);
    const staged = JSON.parse(r.stdout.split("\n")[0]) as string[];
    expect(staged).toEqual(
      expect.arrayContaining(["config.json", "index.js", "node_modules@"]),
    );
    const unstaged = new Set(["node_modules", ".git", "out"]);
    expect(
      staged.filter((entry) =>
        entry
          .replace(/@$/, "")
          .split("/")
          .some((segment) => unstaged.has(segment)),
      ),
    ).toEqual(["node_modules@"]);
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

/**
 * Node >= 22.15 lets the runner hook `import` synchronously. Before that, a
 * relative name computed at run time can be required but not imported.
 */
const HOOKS_IMPORT = "registerHooks" in module;

describe("record_file_modules", () => {
  /** Steps per base name of the source file they are in. */
  function stepsByFile(bundle: CtFullBundle): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const event of bundle.events) {
      if (event.kind !== "step") continue;
      const name = path.basename(event.path as string);
      counts[name] = (counts[name] ?? 0) + 1;
    }
    return counts;
  }

  it("records the ES modules a file entry imports by a relative path", async () => {
    writeTree(tmp, {
      "tests/main.mjs":
        'import { x } from "./lib.mjs";\nimport { y } from "../src/deep.mjs";\nconsole.log("sum", x + y);\n',
      "tests/lib.mjs": "export const x = 40;\n",
      "src/deep.mjs": "export const y = 2;\n",
    });
    const r = await recordIn(["tests/main.mjs", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("sum 42\n");
    const steps = stepsByFile(decoded(r));
    expect(Object.keys(steps).sort()).toEqual([
      "deep.mjs",
      "lib.mjs",
      "main.mjs",
    ]);
  });

  it("records the CommonJS modules a file entry requires, a cycle and JSON included", async () => {
    writeTree(tmp, {
      "main.js":
        'exports.early = 1;\nconst { x } = require("./lib");\nconst d = require("./data.json");\nconsole.log("sum", x + d.y);\n',
      "lib.js": 'exports.x = 39 + require("./main.js").early;\n',
      "data.json": '{"y": 2}\n',
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("sum 42\n");
    const steps = stepsByFile(decoded(r));
    expect(Object.keys(steps).sort()).toEqual(["lib.js", "main.js"]);
  });

  it("runs a module required by a name computed at run time from its original place", async () => {
    writeTree(tmp, {
      "main.js":
        'const name = "li" + "b";\nconst { x } = require("./" + name + ".js");\nconsole.log("sum", x + 2);\n',
      "lib.js": "exports.x = 40;\n",
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("sum 42\n");
  });

  it.skipIf(!HOOKS_IMPORT)(
    "runs a module imported by a name computed at run time from its original place",
    async () => {
      writeTree(tmp, {
        "main.js":
          'import("./li" + "b.mjs").then((m) => console.log("sum", m.y + 40));\n',
        "lib.mjs": "export const y = 2;\n",
      });
      const r = await recordIn(["main.js", "-o", "out"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("sum 42\n");
    },
  );

  it("loads a module once, whether a staged or an original module asks for it", async () => {
    // plugins/p.js is named at run time, so it runs from its original path;
    // what it requires is the module the entry already has.
    writeTree(tmp, {
      "main.js": [
        'const s = require("./state.js");',
        'const load = (name) => require("./plugins/" + name + ".js");',
        'load("p");',
        'load("absolute");',
        'console.log("registered", s.list.join(" "));',
        'load("forget");',
        'console.log("loaded again", require("./state.js") !== s);',
        "",
      ].join("\n"),
      "state.js": "exports.list = [];\n",
      "plugins/p.js":
        'require("../state.js").list.push("p", require("../main.js") === module.parent.exports);\n',
      "plugins/absolute.js":
        'require(require("path").join(__dirname, "..", "state.js")).list.push("absolute");\n',
      // The cache is keyed by path: here, the original one.
      "plugins/forget.js":
        'const key = require("path").join(__dirname, "..", "state.js");\nconsole.log("cached", key in require.cache, require.cache[key].exports.list.length);\ndelete require.cache[key];\n',
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    const direct = await runCommand(process.execPath, ["main.js"], {
      cwd: tmp,
      timeoutMs: 60_000,
    });
    expect(direct.stdout).toBe(
      "registered p true absolute\ncached true 3\nloaded again true\n",
    );
    expect(r.stdout.startsWith(direct.stdout), r.stdout).toBe(true);
  });

  it.skipIf(!HOOKS_IMPORT)(
    "loads a module once that an ES module imports by a name computed at run time",
    async () => {
      writeTree(tmp, {
        "main.mjs":
          'import { list } from "./state.mjs";\nimport("./plugins/" + "p" + ".mjs").then(() => console.log("registered", list.length));\n',
        "state.mjs": "export const list = [];\n",
        "plugins/p.mjs":
          'import { list } from "../state.mjs";\nlist.push("p");\n',
      });
      const r = await recordIn(["main.mjs", "-o", "out"]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toContain("registered 1\n");
    },
  );

  it.skipIf(WINDOWS)(
    "loads a module once that symlinks name differently",
    async () => {
      writeTree(tmp, {
        "app/main.js":
          'const s = require("./state.js");\nrequire("./alias.js").list.push("alias");\nrequire("./" + "alias" + ".js").list.push("computed");\nrequire("./far.js");\nconsole.log("registered", s.list.join(" "));\n',
        "app/state.js": "exports.list = [];\n",
        "lib/far.js": 'require("./near.js").list.push("far");\n',
        "lib/near.js": 'module.exports = require("../app/state.js");\n',
      });
      fs.symlinkSync("state.js", path.join(tmp, "app", "alias.js"));
      fs.symlinkSync("../lib/far.js", path.join(tmp, "app", "far.js"));
      fs.symlinkSync("app/main.js", path.join(tmp, "start.js"));
      for (const entry of ["app/main.js", "start.js"]) {
        const r = await recordIn([entry, "-o", "out"]);
        expect(r.status, r.stderr).toBe(0);
        expect(r.stdout).toContain("registered alias computed far\n");
      }
    },
  );

  it("loads a file the program wrote after it was staged as it is now", async () => {
    writeTree(tmp, {
      "main.js": [
        'const fs = require("fs");',
        'const file = require("path").join(process.cwd(), "config.json");',
        'if (false) require("./config.json");',
        'fs.writeFileSync(file, JSON.stringify({ v: "new" }));',
        "fs.utimesSync(file, new Date(), new Date(Date.now() + 5000));",
        "console.log(require(file).v);",
        "",
      ].join("\n"),
      "config.json": '{"v": "old"}\n',
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("new\n");
  });

  it("loads a module once whose file is dated in the future", async () => {
    writeTree(tmp, {
      "main.js":
        'const s = require("./state.js");\nrequire("./plug" + "in.js");\nconsole.log("registered", s.list.length, require("./data.json") === s.data);\n',
      "state.js":
        'exports.list = [];\nexports.data = require("./data.json");\n',
      "data.json": "{}\n",
      "plugin.js":
        'const s = require("./state.js");\ns.list.push(1);\ns.data = require("./data.json");\n',
    });
    const later = new Date(Date.now() + 86_400_000);
    for (const name of ["state.js", "data.json"]) {
      fs.utimesSync(path.join(tmp, name), later, later);
    }
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("registered 1 true\n");
  });

  it("still fails as node does for a module that does not exist", async () => {
    writeTree(tmp, { "main.js": 'require("./absent.js");\n' });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Cannot find module './absent.js'");
  });
});

describe("record_program_output", () => {
  it("records stdout and stderr exactly as the program wrote them", async () => {
    writeTree(tmp, {
      "main.js": [
        'console.log("line %s", "one", { a: [1] });',
        'process.stdout.write("two\\n");',
        'const e = Buffer.from("\u20ac\\n");',
        "process.stdout.write(e.subarray(0, 1));",
        "process.stdout.write(e.subarray(1));",
        'process.stdout.write("dGhyZWUK", "base64");',
        'console.error("to stderr");',
        "",
      ].join("\n"),
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    const text = (kind: string): string =>
      decoded(r)
        .events.flatMap((e) =>
          e.kind === "io" && e.io_kind === kind ? [e.text as string] : [],
        )
        .join("");
    const printed = "line one { a: [ 1 ] }\ntwo\n\u20ac\nthree\n";
    expect(r.stdout.startsWith(printed), r.stdout).toBe(true);
    expect(text("Write")).toBe(printed);
    expect(text("WriteStderr")).toBe("to stderr\n");
  });

  it("leaves the descriptors as they are until the program uses the streams", async () => {
    // Creating process.stdout makes a pipe non-blocking: a program (or its
    // child) that writes more than the pipe holds would fail with EAGAIN.
    const total = 4_000_000;
    writeTree(tmp, {
      "writer.js": [
        'const fs = require("fs");',
        `const b = Buffer.alloc(${total}, "a");`,
        "let done = 0;",
        "while (done < b.length) done += fs.writeSync(1, b, done);",
        "",
      ].join("\n"),
      "main.js": [
        'const { spawnSync } = require("child_process");',
        'const file = require("path").join(process.cwd(), "writer.js");',
        'const child = spawnSync(process.execPath, [file], { stdio: "inherit" });',
        'require("./writer.js");',
        "const shape = (name) => { const { get, ...rest } = Object.getOwnPropertyDescriptor(process, name); return { get: typeof get, ...rest }; };",
        'const own = [shape("stdout"), shape("stderr")];',
        'console.log("\\nchild", child.status, JSON.stringify(own));',
        "",
      ].join("\n"),
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("EAGAIN");
    const line = r.stdout.indexOf("\n");
    expect(line).toBe(2 * total);
    const shape = '{"get":"function","enumerable":true,"configurable":true}';
    expect(r.stdout.slice(line)).toContain(`\nchild 0 [${shape},${shape}]\n`);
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

describe("record_staging", () => {
  it("removes its staging directory and leaves the project's node_modules intact", async () => {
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

  it("removes its staging directory when it refuses a directory it cannot instrument", async () => {
    // The refusal comes after the whole directory, its data file
    // included, was copied to the staging directory: none of it may stay
    // behind in the temp directory.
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

describe("record_half_surrogates", () => {
  it("costs only the half character, not the values recorded around it", async () => {
    // Half of a surrogate pair in one value made the addon drop the values
    // of the whole batch, up to 4,096 events.
    writeTree(tmp, {
      "main.js": [
        "const before = 11;",
        'const half = "x" + "\ud83d\ude00"[0];',
        "const after = 22;",
        "const gone = new Error();",
        "Object.defineProperty(gone, 'message', { value: undefined });",
        "const last = 33;",
        "console.log(half);",
        "",
      ].join("\n"),
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    const { events } = decoded(r);
    const shown = (name: string): string[] => [
      ...new Set(
        events.flatMap((e) =>
          e.kind === "step"
            ? e.vars
                .filter((v) => v.varname === name)
                .map((v) => JSON.stringify(v.value))
            : [],
        ),
      ),
    ];
    expect(shown("before").join()).toContain("11");
    expect(shown("half").join()).toContain("x\ufffd");
    expect(shown("after").join()).toContain("22");
    expect(shown("last").join()).toContain("33");
    expect(events.some((e) => e.kind === "io" && e.text === "x\ufffd\n")).toBe(
      true,
    );
  });
});

describe("record_names_and_messages_that_are_not_text", () => {
  it("keeps the values recorded around them", async () => {
    // JSON.stringify throws on a BigInt and on a cycle, which cost the whole
    // batch: its steps, calls and values.
    writeTree(tmp, {
      "main.js": [
        "const before = 11;",
        "const cyclic = new Error();",
        "cyclic.message = { note: 1 };",
        "cyclic.message.self = cyclic.message;",
        "const big = new Error();",
        "big.message = 5n;",
        "const named = class { static name = 7n; };",
        "const method = class { static name() {} };",
        "const after = 22;",
        "console.log(before + after);",
        "",
      ].join("\n"),
    });
    const r = await recordIn(["main.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stderr).not.toContain("failed to append events");
    const { events } = decoded(r);
    const shown = (name: string): string =>
      JSON.stringify(
        events.flatMap((e) =>
          e.kind === "step"
            ? e.vars.filter((v) => v.varname === name).map((v) => v.value)
            : [],
        ),
      );
    expect(shown("before")).toContain("11");
    expect(shown("cyclic")).toContain("[object]");
    expect(shown("big")).toContain('"5"');
    expect(shown("named")).toContain('"7"');
    expect(shown("method")).toContain("[function]");
    expect(shown("after")).toContain("22");
  });
});

describe("record_objects_and_arrays", () => {
  it("does not read into them, which would run the program's getters", async () => {
    // The trace keeps no contents of an object or an array, so nothing may
    // read them: a getter would run program code the program did not run,
    // and record its steps.
    writeTree(tmp, {
      "getter.js": [
        "let reads = 0;",
        "const o = { get g() { reads += 1; return 1; } };",
        "function use(x) { const list = [x]; return list; }",
        "use(o);",
        "console.log(reads);",
        "",
      ].join("\n"),
    });
    const r = await recordIn(["getter.js", "-o", "out"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toMatch(/^0\n/);
    const { events } = decoded(r);
    const shown = events.flatMap((e) =>
      e.kind === "step"
        ? e.vars.filter((v) => v.varname === "o" || v.varname === "list")
        : [],
    );
    expect(new Set(shown.map((v) => v.value.r))).toEqual(
      new Set(["{...}", "[...]"]),
    );
  });
});

describe("record_step_locals_nodes", () => {
  it("cuts a tree in scope to the step's node budget", async () => {
    // Sets: the addon flattens an array or an object to a placeholder.
    writeTree(tmp, {
      "tree.js": [
        "function walk(tree, last) {",
        "  let n = 0;",
        "  return n;",
        "}",
        "const make = (d) => (d === 0 ? 7 : new Set(Array.from({ length: 9 }, (_, i) => (d === 1 ? i : make(d - 1)))));",
        "walk(make(3), 5);",
        "",
      ].join("\n"),
    });
    const bundle = decoded(
      await recordIn(["tree.js", "-o", "out"], {
        env: { CODETRACER_JS_STEP_LOCALS_MAX_NODES: "60" },
      }),
    );
    const step = bundle.events.find((e) => e.kind === "step" && e.line === 3);
    if (step === undefined || step.kind !== "step") throw new Error("no step");
    const count = (v: RunnerValue): number =>
      Array.isArray(v.value)
        ? (v.value as RunnerValue[])
            .filter((e) => !String(e.value).startsWith("[... "))
            .reduce((sum, e) => sum + 1 + count(e), 0)
        : 0;
    const shown = (name: string): RunnerValue[] =>
      runnerEncoding(
        step.vars.find((v) => v.varname === name)!.value,
      ) as RunnerValue[];
    const tree = shown("tree");
    expect(tree).toHaveLength(9); // its own elements all stay
    const total = tree.reduce((sum, e) => sum + 1 + count(e), 0);
    expect(total).toBeGreaterThan(9);
    expect(total).toBeLessThanOrEqual(60);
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
    expect(io).toEqual([`${(2999 * 3000) / 2}\n`]);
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
