/**
 * CLI `record` command implementation.
 *
 * Usage: codetracer-js-recorder record <file> [-o|--out-dir <dir>] [-- app-args...]
 *
 * 1. Instruments the entry file (and directory siblings if entry is a dir,
 *    or the modules a file entry loads by a relative path).
 * 2. Creates a temp directory with:
 *    - Instrumented source code (and, for a directory entry, the
 *      directory's other files, copied as they are)
 *    - codetracer.manifest.json
 *    - __ct_runner.cjs — a bootstrap script that sets up the runtime + addon
 * 3. Executes __ct_runner.cjs with Node.js as a child process.
 * 4. Reports the trace directory path on completion.
 *
 * The recorder always writes the canonical CTFS multi-stream container into
 * --out-dir.  There is no `--format` flag and no `CODETRACER_FORMAT` env
 * var: like every CodeTracer recorder it writes no other format.  For
 * human-readable conversion of the produced bundle, use `ct print` from
 * codetracer-trace-format-nim.
 *
 * Environment variables (each a fallback for the flag it names; the flag wins):
 *   CODETRACER_JS_RECORDER_OUT_DIR    Fallback for --out-dir.
 *   CODETRACER_JS_RECORDER_INCLUDE    Fallback for --include (comma-separated).
 *   CODETRACER_JS_RECORDER_EXCLUDE    Fallback for --exclude (comma-separated).
 *   CODETRACER_JS_RECORDER_DISABLED   When set to "1" / "true", write no trace
 *                                     but still run the target program,
 *                                     uninstrumented, with plain `node`, and
 *                                     exit with its exit status as when
 *                                     recording (128+N when signal N kills
 *                                     it).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { execFileSync } from "node:child_process";
import {
  instrument,
  mergeManifestSlices,
  nextManifestIdBases,
  shouldInstrument,
  tryAutoformat,
} from "@codetracer/instrumenter";
// The generated runner re-implements the runtime inline (it must be a
// dependency-free CommonJS script), but the *budgets* it encodes with
// are imported from the real runtime so the two cannot drift.
import {
  DEFAULT_STEP_LOCALS_MAX_SIZE,
  readStepLocalsMaxNodes,
} from "@codetracer/runtime";
import { globsFromFlagOrEnv } from "./filter-globs.js";
import { addonPath as resolveAddonPath } from "./native-addon.js";
import { nodeExecutable } from "./node-executable.js";
import { nodeVersionProblem } from "./node-version.js";
import type {
  ManifestSlice,
  FilterOptions,
  AutoformatOutcome,
} from "@codetracer/instrumenter";

/**
 * The directories, by name, that the walk of a directory entry does not
 * descend into. `node_modules` is linked into the staging directory instead
 * (`linkNodeModules`), never copied: a copy made through that link would
 * write into the project's own `node_modules`. `.git` holds the
 * repository's history, which can be far larger than the program, and
 * changes while `git` runs (its lock files come and go); a program that
 * reads it finds nothing there under `record`.
 */
const UNSTAGED_DIRECTORIES: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
]);

/**
 * Recursively collect the files of a directory entry: every regular file
 * under `dir`, in the order the walk meets them, except those inside an
 * {@link UNSTAGED_DIRECTORIES} directory or inside `outputDir`, the
 * recording's own output directory, when it lies in `dir` (`record .`
 * writes to `./ct-traces/`, and each trace there keeps a copy of the
 * program's sources, which would otherwise be staged, instrumented and even
 * taken for the program's `index.js`).
 *
 * The program runs from a staging copy of the directory, so the copy must
 * hold every file the program may load or read, not only the sources that
 * are instrumented: under `node`, `require("./config.json")` or a data file
 * read next to `__dirname` resolves against the directory itself. The
 * caller decides which of these files are instrumented and copies the rest
 * as they are.
 */
function collectFiles(dir: string, outputDir: string): string[] {
  const results: string[] = [];

  function walk(current: string): void {
    const entries = fs.readdirSync(current, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        if (!UNSTAGED_DIRECTORIES.has(entry.name) && fullPath !== outputDir) {
          walk(fullPath);
        }
      } else if (entry.isFile()) {
        results.push(fullPath);
      }
    }
  }

  walk(dir);
  return results;
}

/** A JavaScript or TypeScript source file, by its name. */
const SOURCE_FILE = /\.[cm]?[jt]sx?$/;

/**
 * A relative module specifier in a source text: `import … from "./x"`,
 * `export … from "./x"`, `import "./x"`, `import("./x")`, `require("./x")`.
 * Matching text, not syntax, can only name a file too many (one mentioned
 * in a comment), which is then staged and never loaded.
 */
const RELATIVE_SPECIFIER =
  /(?:\bfrom|\bimport|\brequire)\s*\(?\s*(["'`])(\.{1,2}\/[^"'`\n]+)\1/g;

/** The file a relative specifier names, as CommonJS and ES modules look it up. */
function resolveRelativeModule(from: string, specifier: string): string | null {
  const target = path.resolve(path.dirname(from), specifier);
  const candidates = [
    target,
    ...[".js", ".json", ".mjs", ".cjs", ".ts"].map((ext) => target + ext),
    ...["index.js", "index.json"].map((name) => path.join(target, name)),
  ];
  for (const candidate of candidates) {
    if (fs.statSync(candidate, { throwIfNoEntry: false })?.isFile()) {
      return candidate;
    }
  }
  return null;
}

/**
 * A file entry and every module it reaches through relative specifiers,
 * entry first, in the order they are found.
 *
 * The program runs from a staging copy, where a specifier like `./lib.js`
 * finds only what was staged, so these files are staged beside the entry.
 * Dependencies in `node_modules` are linked (`linkNodeModules`), not
 * collected. A specifier computed at run time is not found here; the runner
 * resolves it against the original location (`resolveFromOriginals`).
 *
 * Node knows a module by its real path, so files are collected by theirs: a
 * module reached through a symlink as well is staged once. When they all lie
 * in the entry's directory they are named the way the caller named that.
 */
function collectModules(entry: string): string[] {
  const found = [fs.realpathSync(entry)];
  const seen = new Set(found);
  for (let i = 0; i < found.length; i++) {
    const file = found[i];
    if (!SOURCE_FILE.test(file)) continue;
    let code: string;
    try {
      code = fs.readFileSync(file, "utf-8");
    } catch {
      continue; // unreadable: `node` reports it if the program loads it
    }
    for (const match of code.matchAll(RELATIVE_SPECIFIER)) {
      const named = resolveRelativeModule(file, match[2]);
      const target = named === null ? null : fs.realpathSync(named);
      if (target === null || seen.has(target)) continue;
      if (target.split(path.sep).includes("node_modules")) continue;
      seen.add(target);
      found.push(target);
    }
  }
  const dir = path.dirname(entry);
  const inDir = found.map((file) => path.relative(fs.realpathSync(dir), file));
  return inDir.some((rel) => rel.split(path.sep)[0] === "..")
    ? found
    : inDir.map((rel) => path.join(dir, rel));
}

/**
 * Give a staged copy the modification time of its source. The runner takes a
 * source newer than its copy for one the program changed (`staged`), which a
 * file dated in the future would otherwise always be.
 */
function keepFileTime(source: string, copy: string): void {
  const { atime, mtime } = fs.statSync(source);
  fs.utimesSync(copy, atime, mtime);
}

/** The deepest directory that holds all of `files`. */
function commonDirectory(files: string[]): string {
  let dir = path.dirname(files[0]);
  for (const file of files) {
    while (path.relative(dir, file).split(path.sep)[0] === "..") {
      dir = path.dirname(dir);
    }
  }
  return dir;
}

/**
 * Nearest `node_modules` directory at or above `from`, or null.
 *
 * Mirrors the directory walk CommonJS `require()` performs
 * (https://nodejs.org/api/modules.html#loading-from-node_modules-folders):
 * the first `node_modules` found walking up from the requiring file's
 * directory wins.
 */
export function findNodeModules(from: string): string | null {
  let dir = path.resolve(from);
  for (;;) {
    const candidate = path.join(dir, "node_modules");
    if (fs.existsSync(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

/**
 * Make the recorded program's dependencies resolvable from the instrumented
 * copy.
 *
 * The instrumented sources are written to a fresh directory under the OS temp
 * dir and executed from there, so Node's `node_modules` walk starts at `/tmp`
 * and finds nothing — `require("express")` in an otherwise perfectly
 * installed project throws MODULE_NOT_FOUND. Linking the project's real
 * `node_modules` into the temp root puts it exactly where the walk looks
 * first, without copying a dependency tree.
 *
 * A symlink is attempted first and a junction second (Windows refuses
 * directory symlinks to unprivileged users); if both fail the recording still
 * proceeds, because a program with no dependencies does not need this at all.
 */
export function linkNodeModules(tmpDir: string, baseDir: string): void {
  const realNodeModules = findNodeModules(baseDir);
  if (!realNodeModules) return;
  const link = path.join(tmpDir, "node_modules");
  if (fs.existsSync(link)) return;
  try {
    fs.symlinkSync(realNodeModules, link, "junction");
  } catch {
    try {
      fs.symlinkSync(realNodeModules, link, "dir");
    } catch (err) {
      process.stderr.write(
        `[codetracer-js-recorder] Warning: could not link '${realNodeModules}' into the ` +
          `instrumented copy (${err}); require() of installed packages may fail.\n`,
      );
    }
  }
}

/**
 * Parse command-line arguments for the record command.
 *
 * Output-directory resolution order (the same in every CodeTracer recorder):
 *   1. `--out-dir` / `-o` CLI flag (highest precedence)
 *   2. `CODETRACER_JS_RECORDER_OUT_DIR` env var
 *   3. `./ct-traces/` (default)
 *
 * Unknown flags (including the now-removed `--format`) are rejected with a
 * "unexpected argument" diagnostic so accidental use of legacy invocations
 * fails loudly rather than silently being interpreted as the entry file.
 */
function parseArgs(args: string[]): {
  entryFile: string;
  outDir: string;
  appArgs: string[];
  include: string[];
  exclude: string[];
  /**
   * P2.6: opt the writer into column-aware step encoding.  Defaults to
   * `true` per the milestone spec — pass `--no-column-aware` to fall
   * back to line-only step encoding.
   */
  columnAware: boolean;
  /**
   * P6.2: enable / disable recorder-side autoformat of minified
   * sources.  Defaults to `true`; `--no-autoformat` disables.  Also
   * respects the `CT_AUTOFORMAT` env var (shared with replay-server,
   * see `db-backend/autoformat.rs::autoformat_enabled`).
   */
  autoformat: boolean;
} {
  let entryFile: string | undefined;
  let outDirFromFlag: string | undefined;
  const appArgs: string[] = [];
  const include: string[] = [];
  const exclude: string[] = [];
  let seenDashDash = false;
  // P2.6: column-aware step encoding defaults ON.  The companion
  // `--no-column-aware` flag forces the legacy line-only path for
  // bisection / back-compat testing.
  let columnAware = true;
  // P6.2: recorder-side autoformat defaults ON; `--no-autoformat`
  // disables.  When disabled, minified sources are recorded as-is
  // and the replay-server's lazy P4 fallback formats them at view
  // time (slower but still correct).
  let autoformat = true;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];

    if (seenDashDash) {
      appArgs.push(arg);
      continue;
    }

    if (arg === "--") {
      seenDashDash = true;
      continue;
    }

    if ((arg === "--out-dir" || arg === "-o") && i + 1 < args.length) {
      outDirFromFlag = args[++i];
    } else if (arg === "--include" && i + 1 < args.length) {
      include.push(args[++i]);
    } else if (arg === "--exclude" && i + 1 < args.length) {
      exclude.push(args[++i]);
    } else if (arg === "--column-aware") {
      columnAware = true;
    } else if (arg === "--no-column-aware") {
      columnAware = false;
    } else if (arg === "--autoformat") {
      autoformat = true;
    } else if (arg === "--no-autoformat") {
      autoformat = false;
    } else if (arg === "--help" || arg === "-h") {
      // The recorder writes only the CTFS container:
      // there is no `--format` flag and no `CODETRACER_FORMAT` env var.
      // Use `ct print` from codetracer-trace-format-nim to convert the
      // produced .ct bundle to JSON / text.
      console.log(
        `Usage: codetracer-js-recorder record <file> [-o|--out-dir <dir>] [--include <glob>] [--exclude <glob>] [--no-column-aware] [--no-autoformat] [-- app-args...]

Options:
  -o, --out-dir <dir>     Trace output directory (default: ./ct-traces/)
  --include <glob>        Include glob pattern (repeatable)
  --exclude <glob>        Exclude glob pattern (repeatable)
  --column-aware          Emit column-aware step encoding (default: on)
  --no-column-aware       Fall back to line-only step encoding
  --autoformat            Pre-format minified sources at record time (default: on)
  --no-autoformat         Record minified sources unformatted (replay-server
                          P4 fallback formats them at view time instead)

Environment variables:
  CODETRACER_JS_RECORDER_OUT_DIR    Output directory (overridden by --out-dir)
  CODETRACER_JS_RECORDER_DISABLED   Set to "true" / "1" to disable recording
  CT_AUTOFORMAT                     Set to 0/off/false/no to disable autoformat
                                    (shared with replay-server's P4 fallback)
  CT_AUTOFORMAT_THRESHOLD           Override the minified-line-length heuristic
                                    threshold (default 500 chars/line)

The recorder always writes the canonical CTFS multi-stream container.
Use 'ct print' from codetracer-trace-format-nim for human-readable
JSON / text conversion of the produced bundle.`,
      );
      process.exit(0);
    } else if (!entryFile && !arg.startsWith("-")) {
      entryFile = arg;
    } else if (arg.startsWith("-")) {
      // Reject unknown flags loudly — protects the CTFS-only contract by
      // preventing the legacy `--format` from being silently consumed as
      // the positional <file> argument.
      console.error(
        `Error: unexpected argument '${arg}' (use --help for usage).`,
      );
      process.exit(2);
    }
  }

  if (!entryFile) {
    console.error("Error: <file> argument is required.");
    process.exit(1);
  }

  // Resolve --out-dir with env-var fallback per convention §5.
  const envOutDir = process.env.CODETRACER_JS_RECORDER_OUT_DIR;
  const outDir =
    outDirFromFlag ??
    (envOutDir && envOutDir.length > 0 ? envOutDir : "./ct-traces/");

  return {
    entryFile: entryFile!,
    outDir,
    appArgs,
    include: globsFromFlagOrEnv(
      include,
      process.env.CODETRACER_JS_RECORDER_INCLUDE,
    ),
    exclude: globsFromFlagOrEnv(
      exclude,
      process.env.CODETRACER_JS_RECORDER_EXCLUDE,
    ),
    columnAware,
    autoformat,
  };
}

/**
 * Resolve the M37 per-step visible-locals breadth budget.
 *
 * Mirrors `readStepLocalsMaxSize` in `packages/runtime/src/runtime.ts`,
 * reading the same `CODETRACER_JS_STEP_LOCALS_MAX_SIZE` variable, so the
 * two recording paths (the `@codetracer/runtime` package and this
 * command's generated runner) never disagree about how much of a
 * collection a step snapshot captures.  A malformed value falls back to
 * the default rather than disabling capture.
 */
function resolveStepLocalsMaxSize(): number {
  const raw = process.env.CODETRACER_JS_STEP_LOCALS_MAX_SIZE;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_STEP_LOCALS_MAX_SIZE;
}

/**
 * Generate the runner script content.
 *
 * The runner is a standalone CommonJS script that:
 * 1. Loads the native addon
 * 2. Reads the manifest
 * 3. Starts recording via the addon
 * 4. Sets up globalThis.__ct to buffer events and forward to the addon
 * 5. Requires the instrumented entry file
 * 6. Flushes and stops on process exit
 */
function generateRunner(opts: {
  addonPath: string;
  manifestPath: string;
  instrumentedEntry: string;
  /** The staging directory, and the directory it is the copy of. */
  stagingDir: string;
  baseDir: string;
  outDir: string;
  program: string;
  appArgs: string[];
  /**
   * P2.6: when true, the recorder emits column-aware step events
   * (CTFS `DeltaColumn` tag 0x07 + `paths.dat` Layout A line-length
   * tables).  Mirrors the `--column-aware` / `--no-column-aware` CLI
   * flag.
   */
  columnAware: boolean;
  /**
   * M37: breadth budget for the per-step visible-locals snapshot,
   * baked into the generated runner.  Resolved in the parent process so
   * the recorded program's own environment cannot change it midway.
   */
  stepLocalsMaxSize: number;
  stepLocalsMaxNodes: number;
}): string {
  // Escape paths for embedding in JS strings (handle backslashes on Windows)
  const esc = (s: string) => JSON.stringify(s);

  // The recorder always writes CTFS — no `format` parameter is passed to
  // the addon.
  return `// Auto-generated CodeTracer runner script.
// This file is created by "codetracer-js-recorder record" and is not meant to be edited.
"use strict";

var addon = require(${esc(opts.addonPath)});
var fs = require("fs");
var async_hooks = require("async_hooks");

// Read the manifest
var manifestJson = fs.readFileSync(${esc(opts.manifestPath)}, "utf-8");
var manifest = JSON.parse(manifestJson);

// Start recording
var handle = addon.startRecording({
  outDir: ${esc(opts.outDir)},
  program: ${esc(opts.program)},
  args: ${JSON.stringify(opts.appArgs)},
  manifestJson: manifestJson,
  columnAware: ${JSON.stringify(opts.columnAware)},
});

// Deep value encoding with depth/circular/size limits
var MAX_STRING_LENGTH = 1000;
var DEFAULT_MAX_DEPTH = 5;
var DEFAULT_MAX_SIZE = 100;
// M37: breadth budget for the per-step visible-locals snapshot.  Kept in
// sync with DEFAULT_STEP_LOCALS_MAX_SIZE in packages/runtime/src/runtime.ts
// and resolved from the same environment variable.
var STEP_LOCALS_MAX_SIZE = ${JSON.stringify(opts.stepLocalsMaxSize)};
// How many nested values one step snapshot may hold, over all its locals:
// DEFAULT_STEP_LOCALS_MAX_NODES in packages/runtime/src/runtime.ts.
var STEP_LOCALS_MAX_NODES = ${JSON.stringify(opts.stepLocalsMaxNodes)};

// \`limits.maxSize\` is the per-collection breadth budget.  It is a parameter
// rather than a constant because the M37 per-step visible-locals
// snapshot re-encodes every live binding on every step: a collection a
// loop grows would otherwise cost O(steps x size), and encoding it would
// dominate the recording.  Step snapshots pass a tighter budget; the
// write event that records a binding on the step it is assigned still
// uses the full one, so the complete value stays in the trace.
// Armed when encodeValue produces a Float of -0. stringifyBatchJson (below)
// uses the replacer only while this is set; flushBuffer clears it.
// Encoding can run the program's own code (a getter), which can flush and
// clear it before the event holding an encoded -0 is pushed, so the push
// sites re-arm it from negativeZeroEncodes (armIfEncodedNegativeZero()
// in packages/runtime/src/runtime.ts).
var batchHasNegativeZero = false;
var negativeZeroEncodes = 0;
function armIfEncodedNegativeZero(encodesBefore) {
  if (negativeZeroEncodes !== encodesBefore) batchHasNegativeZero = true;
}
// takeNodes() in packages/runtime/src/runtime.ts: how many members of a
// collection to encode, paid for before any of them is.
function takeNodes(total, limits) {
  var n = Math.min(total, limits.maxSize, limits.nodesLeft);
  limits.nodesLeft -= n;
  return n;
}
// asText() in packages/runtime/src/runtime.ts: a name or a message, which a
// program may set to anything, as text JSON.stringify cannot fail on.
function asText(text) {
  if (typeof text === "string") return text;
  if (typeof text === "function") return "[function]";
  return typeof text === "object" && text !== null ? "[object]" : String(text);
}
function encodeValue(value, depth, seen, limits) {
  if (depth === undefined) depth = 0;
  if (seen === undefined) seen = new WeakSet();
  if (limits === undefined) limits = { maxSize: DEFAULT_MAX_SIZE, nodesLeft: Infinity };
  try {
    if (value === undefined) return { value: null, typeKind: "None" };
    if (value === null) return { value: null, typeKind: "None" };
    switch (typeof value) {
      case "boolean": return { value: value, typeKind: "Bool" };
      case "number":
        if (value !== value) return { value: "NaN", typeKind: "Raw" };
        if (!isFinite(value)) return { value: value > 0 ? "Infinity" : "-Infinity", typeKind: "Raw" };
        // numberTypeKind() in packages/runtime/src/runtime.ts: an Int only
        // when a safe integer and not -0, every other finite number a Float.
        // A Float of -0 arms batchHasNegativeZero; plain JSON.stringify
        // would write it as 0.
        if (Object.is(value, -0)) { batchHasNegativeZero = true; negativeZeroEncodes++; }
        return { value: value, typeKind: Number.isSafeInteger(value) && !Object.is(value, -0) ? "Int" : "Float" };
      case "string":
        return { value: value.length > MAX_STRING_LENGTH ? value.slice(0, MAX_STRING_LENGTH) : value, typeKind: "String" };
      case "bigint": return { value: value.toString(), typeKind: "BigInt" };
      case "symbol": return { value: value.toString(), typeKind: "Raw" };
      case "function": return { value: asText(value.name || "anonymous"), typeKind: "FunctionKind" };
      case "object": {
        if (seen.has(value)) return { value: "[circular]", typeKind: "Raw" };
        if (depth >= DEFAULT_MAX_DEPTH) return { value: "[depth limit]", typeKind: "Raw" };
        seen.add(value);
        try {
          if (value instanceof Date) return { value: value.toISOString(), typeKind: "Raw" };
          if (value instanceof RegExp) return { value: value.toString(), typeKind: "Raw" };
          if (value instanceof Error) return { value: asText(value.message), typeKind: "Error" };
          // The addon writes an array or an object as the placeholder
          // "[...]" / "{...}" and drops what is in it
          // (local_value_to_upstream() in crates/recorder_native/src/lib.rs),
          // so its contents are encoded only inside a Map or a Set, which the
          // trace keeps as text. At depth 0 that would be work for nothing at
          // every step, call and assignment.
          if (Array.isArray(value)) {
            if (depth === 0) return { value: [], typeKind: "Seq" };
            var total = value.length;
            var limit = takeNodes(total, limits);
            var elements = [];
            for (var i = 0; i < limit; i++) elements.push(encodeValue(value[i], depth + 1, seen, limits));
            if (total > limit) elements.push({ value: "[... " + (total - limit) + " more]", typeKind: "Raw" });
            return { value: elements, typeKind: "Seq" };
          }
          if (value instanceof Map) {
            var mapTotal = value.size;
            var mapLimit = takeNodes(mapTotal, limits);
            var mapEntries = [];
            var mapCount = 0;
            value.forEach(function(v, k) {
              if (mapCount < mapLimit) {
                mapEntries.push({ key: encodeValue(k, depth + 1, seen, limits), value: encodeValue(v, depth + 1, seen, limits) });
                mapCount++;
              }
            });
            if (mapTotal > mapLimit) mapEntries.push({ key: { value: "[... " + (mapTotal - mapLimit) + " more]", typeKind: "Raw" }, value: { value: null, typeKind: "None" } });
            return { value: mapEntries, typeKind: "TableKind" };
          }
          if (value instanceof Set) {
            var setTotal = value.size;
            var setLimit = takeNodes(setTotal, limits);
            var setElements = [];
            var setCount = 0;
            value.forEach(function(v) {
              if (setCount < setLimit) {
                setElements.push(encodeValue(v, depth + 1, seen, limits));
                setCount++;
              }
            });
            if (setTotal > setLimit) setElements.push({ value: "[... " + (setTotal - setLimit) + " more]", typeKind: "Raw" });
            return { value: setElements, typeKind: "Set" };
          }
          // Plain object
          if (depth === 0) return { value: { fields: [] }, typeKind: "Struct" };
          var keys;
          try { keys = Object.keys(value); } catch(e) { return { value: "[object]", typeKind: "Raw" }; }
          var objTotal = keys.length;
          var objLimit = takeNodes(objTotal, limits);
          var fields = [];
          for (var j = 0; j < objLimit; j++) {
            var k = keys[j];
            var v;
            try { v = value[k]; } catch(e) { v = "[access error]"; }
            fields.push({ name: k, value: encodeValue(v, depth + 1, seen, limits) });
          }
          if (objTotal > objLimit) fields.push({ name: "[... " + (objTotal - objLimit) + " more]", value: { value: null, typeKind: "None" } });
          return { value: { fields: fields }, typeKind: "Struct" };
        } finally {
          seen.delete(value);
        }
      }
      default: return { value: typeof value, typeKind: "Raw" };
    }
  } catch(e) {
    return { value: "[encoding error]", typeKind: "Raw" };
  }
}

// Event buffer (typed arrays for performance)
var BUFFER_CAPACITY = 4096;
var eventKinds = new Uint8Array(BUFFER_CAPACITY);
var ids = new Uint32Array(BUFFER_CAPACITY);
var bufLen = 0;
var valueEntries = [];

var writeEntries = [];

var markerEntries = [];

// Correlation keys pair by string equality across processes, so both
// sides must render the same logical identifier identically.  Mirrors
// stringifyCorrelationKey() in packages/runtime/src/runtime.ts.
function _ctStringifyKey(key) {
  if (typeof key === "string") return key;
  if (key === undefined) return "undefined";
  try {
    var s = JSON.stringify(key);
    return s === undefined ? String(key) : s;
  } catch(e) {
    return String(key);
  }
}

// Nanosecond timestamps cross into the addon as DECIMAL STRINGS: ns since
// the Unix epoch is ~1.8e18 and JS numbers stop being exact above 9.0e15,
// so a JSON number would silently corrupt the low digits.  Mirrors
// stringifyNanoTimestamp() in packages/runtime/src/runtime.ts.
function _ctStringifyNanos(value) {
  if (typeof value === "bigint") return value < 0n ? "0" : value.toString();
  if (typeof value === "number") {
    if (!isFinite(value) || value < 0) return "0";
    return Math.trunc(value).toFixed(0);
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value;
  return "0";
}

// stringifyBatchJson() in packages/runtime/src/runtime.ts. JSON.stringify
// writes -0 as 0, so a batch that holds one sends it as the string "-0",
// which the addon decodes back to a Float of -0.0. The replacer calls back
// into JS for every key, so it runs only when encodeValue produced a -0
// since the last flush (batchHasNegativeZero). Cleared at the end of every
// flush, after both side channels are serialized.
function stringifyBatchJson(data) {
  if (!batchHasNegativeZero) return JSON.stringify(data);
  return JSON.stringify(data, function (_key, v) {
    return typeof v === "number" && Object.is(v, -0) ? "-0" : v;
  });
}

function flushBuffer() {
  if (bufLen === 0) return;
  try {
    var valuesJson = valueEntries.length > 0 ? stringifyBatchJson(valueEntries) : "[]";
    var writesJson = writeEntries.length > 0 ? stringifyBatchJson(writeEntries) : "[]";
    var markersJson = markerEntries.length > 0 ? JSON.stringify(markerEntries) : "[]";
    addon.appendEvents(handle, eventKinds.slice(0, bufLen), ids.slice(0, bufLen), valuesJson, writesJson, markersJson);
  } catch(e) {
    warn("failed to append events: " + e);
  }
  batchHasNegativeZero = false;
  bufLen = 0;
  valueEntries = [];
  writeEntries = [];
  markerEntries = [];
}

// Append one event, together with any side-channel data it carries.
//
// The attachment MUST be recorded here rather than by the caller after
// the fact: an event that fills the buffer is flushed the instant it is
// written, so a follow-up push would land the entry in the next (empty)
// window under a stale index — silently losing the values for one event
// out of every BUFFER_CAPACITY.
function pushEvent(kind, id, value, write, marker) {
  var idx = bufLen;
  eventKinds[idx] = kind;
  ids[idx] = id;
  bufLen = idx + 1;
  if (value !== undefined) { value.eventIndex = idx; valueEntries.push(value); }
  if (write !== undefined) { write.eventIndex = idx; writeEntries.push(write); }
  if (marker !== undefined) { marker.eventIndex = idx; markerEntries.push(marker); }
  if (bufLen >= BUFFER_CAPACITY) {
    flushBuffer();
  }
}

// Async context tracking via async_hooks.executionAsyncId()
// Install a minimal async hook so executionAsyncId() returns meaningful values
// after async boundaries. Without this, all async continuations return 0.
var _asyncHook = async_hooks.createHook({ init: function() {} });
_asyncHook.enable();

var _knownContexts = {};
var _lastCtxId = 0;

// Initialize with the current context
var _initialCtxId = async_hooks.executionAsyncId();
_knownContexts[_initialCtxId] = true;
pushEvent(4, _initialCtxId); // EVENT_THREAD_START
_lastCtxId = _initialCtxId;

function checkAsyncContext() {
  var ctxId = async_hooks.executionAsyncId();
  if (ctxId !== _lastCtxId) {
    if (!_knownContexts[ctxId]) {
      _knownContexts[ctxId] = true;
      pushEvent(4, ctxId); // EVENT_THREAD_START
    }
    pushEvent(5, ctxId); // EVENT_THREAD_SWITCH
    _lastCtxId = ctxId;
  }
}

// Set up globalThis.__ct
globalThis.__ct = {
  // M37: \`locals\` is the array of live bindings visible at this step,
  // positionally aligned with the step site's \`vars\` list in the
  // manifest.  Emitting it on every step is what makes the trace
  // point-in-time queryable — without it a binding's value only exists
  // on the step that wrote it, so stopping on a \`return\` line shows an
  // empty state view.  Matches the Ruby / Python recorders.
  // \`unavailable\` counts the site's \`vars\` after \`locals\` that the step
  // does not pass (a loop header passes only what its head can have
  // changed); the recorder records each as \`[not available]\`.
  step: function(siteId, locals, unavailable) {
    try {
      checkAsyncContext();
      var encodesBefore = negativeZeroEncodes;
      var encodedLocals;
      if (locals !== undefined && locals.length > 0) {
        encodedLocals = new Array(locals.length);
        // encodeStepLocals() in packages/runtime/src/runtime.ts
        var nodesLeft = STEP_LOCALS_MAX_NODES;
        for (var i = 0; i < locals.length; i++) {
          var share = Math.ceil(nodesLeft / (locals.length - i));
          var limits = { maxSize: STEP_LOCALS_MAX_SIZE, nodesLeft: share };
          encodedLocals[i] = encodeValue(locals[i], 0, undefined, limits);
          nodesLeft -= share - limits.nodesLeft;
        }
      }
      armIfEncodedNegativeZero(encodesBefore);
      if (typeof unavailable === "number" && unavailable > 0) {
        // One count, not a value each: the recorder writes the markers.
        pushEvent(0, siteId, { locals: encodedLocals || [], unavailable: unavailable });
      } else {
        pushEvent(0, siteId, encodedLocals === undefined ? undefined : { locals: encodedLocals });
      }
    } catch(e) {}
  },
  enter: function(fnId, argsLike) {
    try {
      checkAsyncContext();
      var encodesBefore = negativeZeroEncodes;
      var encodedArgs = [];
      for (var i = 0; i < argsLike.length; i++) {
        encodedArgs.push(encodeValue(argsLike[i]));
      }
      armIfEncodedNegativeZero(encodesBefore);
      pushEvent(1, fnId, { args: encodedArgs });
    } catch(e) {}
  },
  ret: function(fnId, value) {
    try {
      checkAsyncContext();
      var encodesBefore = negativeZeroEncodes;
      var returnValue = encodeValue(value);
      armIfEncodedNegativeZero(encodesBefore);
      pushEvent(2, fnId, { returnValue: returnValue });
    } catch(e) {}
    return value;
  },
  // An exception left the call: the instrumenter's \`catch\` around each
  // function body calls \`throw __ct.unwind(fnId, e)\`, so this returns the
  // exception unchanged.  It is a ret event (2) carrying the exception
  // instead of a return value, which closes the frame before the handler's
  // first step.
  unwind: function(fnId, exception) {
    try {
      checkAsyncContext();
      var encodesBefore = negativeZeroEncodes;
      var encodedException = encodeValue(exception);
      armIfEncodedNegativeZero(encodesBefore);
      pushEvent(2, fnId, { exception: encodedException });
    } catch(e) {}
    return exception;
  },
  // Promise.resolve as it was when the runner started, before the
  // program ran: an async generator's instrumented \`return\` turns its
  // value into a promise with it, once.
  resolve: Promise.resolve.bind(Promise),
  // M16a: synthetic per-assignment write event emitted by the
  // instrumenter (see packages/instrumenter/src/visitor.ts).  Event
  // type 7 = EVENT_ASSIGNMENT (distinct from the IO EVENT_WRITE at
  // event type 3 used for stdout / stderr captures and from the
  // EVENT_THREAD_* events at 4-6).  Kept side-effect-free so it
  // never disrupts the instrumented program if the runtime is
  // partially initialised.
  write: function(siteId, value) {
    try {
      checkAsyncContext();
      var encodesBefore = negativeZeroEncodes;
      var assignmentValue = encodeValue(value);
      armIfEncodedNegativeZero(encodesBefore);
      pushEvent(7, siteId, { assignmentValue: assignmentValue });
    } catch(e) {}
  },
  // RS-M9: web-request span boundaries.  Called by framework middleware
  // (see @codetracer/express) — never by instrumented user code — to
  // partition this recording's one timeline into request-sized intervals
  // written straight into the container's spans.dat stream.
  //
  // Both calls do the same two things before touching the addon:
  //
  //   1. checkAsyncContext() — so the exec stream records the async
  //      context (== container thread) the boundary happens on BEFORE the
  //      mark is taken.  Without it the thread the span binds to would be
  //      whatever the last instrumented event happened to run on, and the
  //      contiguity bit would be measured against the wrong thread.
  //   2. flushBuffer() — so the addon's event vector really does end at
  //      this instant.  A span's mark is a position in that vector, so an
  //      unflushed buffer would place the boundary in the past.
  //
  // Neither call can throw into the host program: a recorder failure must
  // not change how a server answers a request.
  webRequestStart: function(label, metadata) {
    try {
      checkAsyncContext();
      flushBuffer();
      return addon.spanOpen(handle, "web-request", String(label), JSON.stringify(metadata || []));
    } catch(e) {
      return 0;
    }
  },
  webRequestStop: function(spanId, status, metadata) {
    if (!spanId) return;
    try {
      checkAsyncContext();
      flushBuffer();
      addon.spanClose(handle, spanId, status, JSON.stringify(metadata || []));
    } catch(e) {}
  },
  // M25 correlation marker.  Event type 8 = EVENT_MARKER.  The user's
  // own code calls this at a boundary crossing; CodeTracer runs no
  // protocol shims, so this call is the only thing that tells the
  // debugger which identifier correlates two processes.  The addon
  // forwards it to the shared CTFS writer, which builds the
  // MarkerPayload the db-backend's correlation index decodes and indexes
  // the marker into corrmark.ns.
  markCorrelation: function(direction, boundary, key, payload, showText) {
    try {
      checkAsyncContext();
      pushEvent(8, 0, undefined, undefined, {
        kind: "correlation",
        direction: direction === "recv" || direction === "receive" ? "recv" : "send",
        boundary: String(boundary),
        key: _ctStringifyKey(key),
        payload: payload === undefined ? undefined : _ctStringifyKey(payload),
        showText: showText,
      });
    } catch(e) {}
  },
  // Declare that this recording covers a distributed-trace span.  Shares
  // the EVENT_MARKER slot with markCorrelation but not its shape: a span
  // has no send/recv sense and no pairing domain, so it lands in
  // corrmark.ns under a different kind discriminator.
  markSpanCoverage: function(traceIdHex, spanIdHex, wallTimeUnixNs, monotonicTimeNs) {
    try {
      checkAsyncContext();
      pushEvent(8, 0, undefined, undefined, {
        kind: "spanCoverage",
        traceId: String(traceIdHex),
        spanId: String(spanIdHex),
        wallTimeUnixNs: _ctStringifyNanos(wallTimeUnixNs),
        monotonicTimeNs: _ctStringifyNanos(monotonicTimeNs),
      });
    } catch(e) {}
  },
};

// Record the program's output where it leaves the program: at the write
// method of process.stdout / process.stderr. console.* writes through it, so
// the trace holds what the console printed (its formatting, its newline), and
// so does everything that does not use the console (process.stdout.write,
// test reporters). Writes to the descriptors themselves (fs.writeSync(1, …))
// are not seen.
var StringDecoder = require("string_decoder").StringDecoder;
// The method is replaced when the program first asks for the stream, not
// before: node creates process.stdout on that first read, which switches a
// pipe to non-blocking mode. In a program that only uses fs.writeSync(1, …),
// or hands descriptor 1 to a child, that would make a large write fail with
// EAGAIN. The console reads process.stdout itself when it first prints.
var capturing = true;
function captureStream(stream, kind) {
  var original = stream.write;
  // A character may be split over two binary writes.
  var decoder = new StringDecoder("utf8");
  function write(chunk, encoding) {
    var result = original.apply(this, arguments);
    if (!capturing) return result;
    try {
      var text;
      if (typeof chunk === "string") {
        text = typeof encoding === "string" && !/^utf-?8$/i.test(encoding)
          ? decoder.write(Buffer.from(chunk, encoding))
          : chunk;
      } else {
        text = decoder.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      }
      if (text) pushEvent(3, 0, undefined, { kind: kind, content: text });
    } catch(e) {}
    return result;
  }
  stream.write = write;
  // Leave a replacement the program installed over ours alone.
  return function() { if (stream.write === write) stream.write = original; };
}
var releases = [];
function captureOnFirstUse(name) {
  var property = Object.getOwnPropertyDescriptor(process, name);
  var getStream = property && property.get;
  if (!getStream) {   // not node's own any more: a --require module replaced it
    releases.push(captureStream(process[name], name));
    return;
  }
  var seen = false;
  // Same kind of property as node's: a getter without a setter.
  property.get = function() {
    var stream = getStream.call(process);
    if (!seen) {
      seen = true;
      releases.push(captureStream(stream, name));
    }
    return stream;
  };
  Object.defineProperty(property.get, "name", { value: getStream.name, configurable: true });
  Object.defineProperty(process, name, property);
}
captureOnFirstUse("stdout");
captureOnFirstUse("stderr");
// The recorder's own messages are not the program's output.
function warn(text) {
  var before = capturing;
  capturing = false;
  try { process.stderr.write("[codetracer] Warning: " + text + "\\n"); } catch(_) {}
  capturing = before;
}

// Register exit handler to flush and stop
var stopped = false;
process.on("exit", function() {
  if (!stopped) {
    stopped = true;
    // Disable async hook
    _asyncHook.disable();
    capturing = false;
    releases.forEach(function(release) { release(); });
    try {
      flushBuffer();
      var traceDir = addon.flushAndStop(handle);
      // Write trace dir path to a marker file so the parent process can read it
      var markerPath = ${esc(opts.manifestPath)}.replace("codetracer.manifest.json", "__ct_trace_dir.txt");
      fs.writeFileSync(markerPath, traceDir);
    } catch(e) {
      warn("failed to finalize trace: " + e);
    }
  }
});

// Resolve from the ORIGINAL location what the staging copy does not hold: a
// specifier computed at run time, or a package only a nested node_modules has.
// Such a module runs from its own path, uninstrumented. What IT loads must
// still be the copy wherever there is one: a module loaded once from each
// place would be two modules, each with its own state.
var STAGING_DIR = ${esc(fs.realpathSync(opts.stagingDir))};
var BASE_DIR = ${esc(opts.baseDir)};
var REAL_BASE_DIR = ${esc(fs.realpathSync(opts.baseDir))};
(function resolveFromOriginals() {
  var path = require("path");
  var url = require("url");
  var Module = require("module");
  function inside(dir, file) {
    var rel = path.relative(dir, file);
    return rel === "" || rel.split(path.sep)[0] === ".." || path.isAbsolute(rel) ? null : rel;
  }
  function original(file) {
    var rel = inside(STAGING_DIR, file);
    return rel === null ? null : path.join(BASE_DIR, rel);
  }
  // The staged copy of an original file, or null. A file the program changed
  // after it was staged has none: the copy is not what is there now.
  function staged(file) {
    if (typeof file !== "string" || !path.isAbsolute(file)) return null;
    var rel = inside(REAL_BASE_DIR, file);
    if (rel === null || rel.split(path.sep).includes("node_modules")) return null;
    var copy = path.join(STAGING_DIR, rel);
    var copyStat = fs.statSync(copy, { throwIfNoEntry: false });
    if (!copyStat || !copyStat.isFile()) return null;
    var fileStat = fs.statSync(file, { throwIfNoEntry: false });
    // The copy's time is the source's, rounded to a millisecond.
    return fileStat && fileStat.mtimeMs > copyStat.mtimeMs + 1 ? null : copy;
  }
  function notFound(e) {
    return e && (e.code === "ERR_MODULE_NOT_FOUND" || e.code === "MODULE_NOT_FOUND");
  }
  // require() and require.resolve()
  var resolveFilename = Module._resolveFilename;
  Module._resolveFilename = function(request, parent) {
    var found;
    try {
      found = resolveFilename.apply(this, arguments);
    } catch(e) {
      var from = notFound(e) && parent && parent.filename ? original(parent.filename) : null;
      if (from === null) throw e;
      try { found = Module.createRequire(from).resolve(request); } catch(_) { throw e; }
    }
    return staged(found) || found;
  };
  // A module that runs from its original path names cache entries by it.
  function cacheKey(cache, key) {
    return typeof key !== "string" || key in cache ? key : staged(key) || key;
  }
  Module._cache = new Proxy(Module._cache, {
    get: function(cache, key) { return cache[cacheKey(cache, key)]; },
    has: function(cache, key) { return cacheKey(cache, key) in cache; },
    set: function(cache, key, value) { cache[cacheKey(cache, key)] = value; return true; },
    deleteProperty: function(cache, key) { return delete cache[cacheKey(cache, key)]; },
    getOwnPropertyDescriptor: function(cache, key) {
      return Object.getOwnPropertyDescriptor(cache, cacheKey(cache, key));
    },
  });
  // import: only Node >= 22.15 lets a program hook it synchronously. Older
  // versions fail to import a name computed at run time.
  if (typeof Module.registerHooks !== "function") return;
  Module.registerHooks({
    resolve: function(specifier, context, nextResolve) {
      if ((context.conditions || []).includes("require")) return nextResolve(specifier, context);
      var found;
      try {
        found = nextResolve(specifier, context);
      } catch(e) {
        var parent = notFound(e) && /^file:/.test(context.parentURL || "")
          ? original(url.fileURLToPath(context.parentURL)) : null;
        if (parent === null) throw e;
        try {
          found = nextResolve(specifier, Object.assign({}, context, { parentURL: url.pathToFileURL(parent).href }));
        } catch(_) { throw e; }
      }
      if (!/^file:/.test(found.url)) return found;
      var target = new URL(found.url);
      var copy = staged(url.fileURLToPath(target));
      if (copy === null) return found;
      return nextResolve(url.pathToFileURL(copy).href + target.search + target.hash, context);
    },
  });
})();

// Run the instrumented entry file
require(${esc(opts.instrumentedEntry)});
`;
}

/**
 * Returns true when CODETRACER_JS_RECORDER_DISABLED is set to a truthy
 * value ("1" or "true", case-insensitive).  As in every CodeTracer
 * recorder, this skips trace emission entirely
 * but still runs the target program (so a CI pipeline that opts out of
 * recording still sees the program's exit code and stdout/stderr —
 * mirrors the Python / Ruby runtime-disable semantics).  We achieve
 * that by spawning the target via `node` directly without
 * instrumentation, rather than going through the instrument →
 * runner-script pipeline.
 */
function recordingDisabledByEnv(): boolean {
  const v = process.env.CODETRACER_JS_RECORDER_DISABLED;
  if (!v) return false;
  const lc = v.toLowerCase();
  return lc === "1" || lc === "true";
}

/**
 * The exit status `record` reports for a program that `signal` killed,
 * recorded or not.  A signal leaves the program no exit status to mirror
 * (`execFileSync`'s error has `status: null`), so this is the shell's
 * 128+N convention for a signal this platform numbers (SIGKILL, 9, gives
 * 137), and a plain failure, 1, for one it does not.  Never 0: a caller
 * that checks only the exit status must not see a crashed program succeed.
 */
function signalExitStatus(signal: string): number {
  const signum = (os.constants.signals as Record<string, number>)[signal];
  return typeof signum === "number" ? 128 + signum : 1;
}

/**
 * Entry point for the `record` command.
 */
export function recordCommand(args: string[]): void {
  const {
    entryFile,
    outDir,
    appArgs,
    include,
    exclude,
    columnAware,
    autoformat,
  } = parseArgs(args);

  if (recordingDisabledByEnv()) {
    // §5: when recording is disabled via env, the recorder must not
    // write any trace artefacts but should still run the target
    // program (so CI pipelines that opt out still see the program's
    // exit code, stdout and stderr).  We bypass the instrument →
    // runner-script pipeline and exec the program directly via Node,
    // mirroring `node <entry> <appArgs...>`.
    const directPath = path.resolve(entryFile);
    if (!fs.existsSync(directPath)) {
      console.error(`Error: entry file '${directPath}' does not exist.`);
      process.exit(1);
    }
    process.stderr.write(
      "[codetracer-js-recorder] recording disabled by CODETRACER_JS_RECORDER_DISABLED — running target without instrumentation\n",
    );
    try {
      execFileSync(nodeExecutable(), [directPath, ...appArgs], {
        stdio: "inherit",
        cwd: process.cwd(),
        env: process.env,
      });
      process.exit(0);
    } catch (err: unknown) {
      const exitErr = err as { status?: number | null; signal?: string | null };
      // Killed by a signal: report it as the recording path below does.
      // Node reports a signal it has no name for (Linux real-time signals,
      // 34-64) as `signal: ""`, which is falsy but still a signal death:
      // compare with null, or such a program would make `record` exit 0.
      // `signal` is null only when the program was not killed by a signal:
      // https://nodejs.org/api/child_process.html#child_processspawnsynccommand-args-options
      if (exitErr.signal != null) {
        process.exit(signalExitStatus(exitErr.signal));
      }
      process.exit(exitErr.status ?? 0);
    }
  }

  // Before anything else, so that an old Node is named as the cause instead of
  // whatever fails first under it.
  const versionProblem = nodeVersionProblem();
  if (versionProblem) {
    console.error(`Error: ${versionProblem}`);
    process.exit(1);
  }

  const entryPath = path.resolve(entryFile);
  if (!fs.existsSync(entryPath)) {
    console.error(`Error: entry file '${entryPath}' does not exist.`);
    process.exit(1);
  }

  const stat = fs.statSync(entryPath);
  const isDir = stat.isDirectory();

  // Build filter options from CLI flags
  const filterOpts: FilterOptions | undefined =
    include.length > 0 || exclude.length > 0
      ? {
          ...(include.length > 0 ? { include } : {}),
          ...(exclude.length > 0 ? { exclude } : {}),
        }
      : undefined;

  // Resolve output directory for traces (a directory entry's walk skips it)
  const traceOutDir = path.resolve(outDir);

  // Collect files to instrument
  let files: string[];
  let baseDir: string;
  let mainEntry: string;

  if (isDir) {
    baseDir = entryPath;
    // Stage every file of the directory, not only its sources: the program
    // may load or read any of them. Select the entry independently of
    // instrumentation filters. Excluded source files must still exist when
    // the instrumented app requires them.
    files = collectFiles(entryPath, traceOutDir);
    // Look for index.js or index.ts as entry point
    const indexFile = files.find(
      (f) => path.basename(f) === "index.js" || path.basename(f) === "index.ts",
    );
    if (!indexFile) {
      console.error("Error: no index.js or index.ts found in the directory.");
      process.exit(1);
    }
    mainEntry = indexFile!;
  } else {
    // The modules the entry loads by a relative path are staged with it,
    // each at its place relative to the entry.
    files = collectModules(entryPath);
    baseDir = commonDirectory(files);
    mainEntry = files[0];
  }

  // Create temp directory for instrumented output
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-record-"));

  // The instrumented copy runs from `tmpDir`, so give Node's module walk the
  // project's real `node_modules` to find there.  Without this a recorded
  // Express app cannot even `require("express")`.
  linkNodeModules(tmpDir, path.dirname(mainEntry));

  try {
    // Instrument each file.  For files that look minified, run the
    // P6.2 recorder-side autoformat first so the trace records
    // positions on the formatted view instead of the gibberish
    // single-line bundle.  See `packages/instrumenter/src/autoformat.ts`
    // for the heuristic + prettier wiring.
    // Merge order IS instrumentation order: each file is instrumented
    // with `nextManifestIdBases(slices)` so the ids baked into its
    // `__ct.*` calls are already the merged manifest's ids.
    const slices: ManifestSlice[] = [];
    // P6.2: per-file autoformat artefacts, keyed by the *virtual*
    // filename that the manifest will reference (`<file>.fmt.js`).
    // Each entry carries the formatted source + the V3 sourcemap
    // (formatted → original) that the native addon materialises as
    // sidecars under `<trace>/files/`.  Replay-server's P3 path
    // discovers the `.map` sibling automatically.
    const formattedSiblings: Array<{
      virtualPath: string;
      formattedContent: string;
      sourceMapJson: string;
    }> = [];
    // Tracks whether we already warned the user that prettier is
    // missing.  We only emit one warning per record() invocation so
    // a bundle with dozens of minified files doesn't drown the
    // console in identical messages.
    let prettierMissingWarned = false;

    for (const file of files) {
      const relPath = path.relative(baseDir, file);
      // A file of a directory entry is instrumented only when it is a JS/TS
      // source (the default filter) that --include/--exclude select; any
      // other file (a JSON module, a data file, an excluded source) is
      // copied as it is, whatever glob --include gives.
      // A module a file entry loads is instrumented when it is a source the
      // same options select; the entry itself always is.
      const instrumented = isDir
        ? shouldInstrument(relPath) && shouldInstrument(relPath, filterOpts)
        : file === mainEntry ||
          (SOURCE_FILE.test(file) &&
            (filterOpts === undefined ||
              shouldInstrument(relPath, filterOpts)));
      if (!instrumented) {
        const plainPath = path.join(tmpDir, relPath);
        try {
          fs.mkdirSync(path.dirname(plainPath), { recursive: true });
          fs.copyFileSync(file, plainPath);
          keepFileTime(file, plainPath);
        } catch (err) {
          // The walk lists files the program may never open: one this user
          // cannot read, or one deleted since it was listed.  Under `node`
          // such a file does not stop the program, so it must not stop the
          // recording either: it is left out, and the program fails only if
          // it opens it.
          console.error(
            `Warning: could not stage '${file}' (${err}); the recorded program will not find it.`,
          );
        }
        continue;
      }
      const originalCode = fs.readFileSync(file, "utf-8");

      // P6.2 — recorder-side autoformat hook.  We run *before* the
      // instrumenter so the SWC pass sees the formatted view; that
      // way the manifest's column offsets land at sensible columns
      // in the formatted source instead of all clustering at column
      // 1 of the single minified line.
      let codeToInstrument = originalCode;
      let instrumentFilename = path.resolve(file);
      // The instrumented output is always emitted at `<tmpDir>/<relPath>`
      // (the original filename) so `require()` calls in sibling
      // instrumented files resolve cleanly.  When autoformat fires
      // we only change the *manifest* virtual path — not the file
      // on disk.
      const outFilePath = path.join(tmpDir, relPath);
      const baseName = path.basename(file);

      // P6.2 follow-up: if the source already ships with an adjacent
      // `<file>.map` sourcemap, the upstream toolchain already knows
      // how to map positions on this (possibly minified) view back to
      // the original sources.  Recorder-side autoformat would replace
      // that mapping with our line-level inverse, which is a strict
      // downgrade.  Skip and let the replay-server's existing P3
      // sourcemap discovery use the upstream `.map` sibling directly.
      const siblingMapPath = file + ".map";
      const hasSiblingMap = autoformat && fs.existsSync(siblingMapPath);

      if (autoformat && !hasSiblingMap) {
        const outcome: AutoformatOutcome = tryAutoformat(
          originalCode,
          baseName,
          { enabled: true },
        );

        if (outcome.kind === "ok") {
          // The instrumenter sees the formatted code; the manifest's
          // path entry uses a `.fmt.js`-suffixed virtual filename so
          // recorded steps reference the sibling we materialise into
          // `<trace>/files/<virtualPath>` + its V3 sourcemap.  The
          // emitted instrumented file on disk keeps its original
          // name so `require()` from sibling instrumented files
          // resolves correctly.
          const virtualPath = `${path.resolve(file)}.fmt.js`;
          codeToInstrument = outcome.formatted;
          instrumentFilename = virtualPath;

          formattedSiblings.push({
            virtualPath,
            formattedContent: outcome.formatted,
            sourceMapJson: JSON.stringify(outcome.sourceMap),
          });

          process.stderr.write(
            `[codetracer-js-recorder] autoformat: pre-formatted minified source '${baseName}' (` +
              `${originalCode.length} → ${outcome.formatted.length} bytes)\n`,
          );
        } else if (outcome.kind === "tool-missing") {
          if (!prettierMissingWarned) {
            process.stderr.write(
              "[codetracer-js-recorder] autoformat: prettier not found on PATH — minified sources will display unformatted (replay-server P4 fallback will format at view time)\n",
            );
            prettierMissingWarned = true;
          }
        } else if (outcome.kind === "tool-error") {
          process.stderr.write(
            `[codetracer-js-recorder] autoformat: prettier failed for '${baseName}': ${outcome.message} — recording original source\n`,
          );
        }
        // "skipped", "not-minified", "no-change" — silent: these
        // are the steady-state outcomes for normal source files.
      }

      try {
        const result = instrument(codeToInstrument, {
          filename: instrumentFilename,
          // The site / function ids the instrumenter bakes into this
          // file's `__ct.*` calls must be the ids of the MERGED
          // manifest — a file numbered from zero and merged behind
          // another one reports steps that resolve to the earlier
          // file's lines.  Only a slice that is actually appended
          // advances the bases, which is why this reads `slices`
          // rather than a counter the failure path below could skew.
          idBases: nextManifestIdBases(slices),
        });

        // Write instrumented code
        const outFileDir = path.dirname(outFilePath);
        fs.mkdirSync(outFileDir, { recursive: true });
        fs.writeFileSync(outFilePath, result.code);
        keepFileTime(file, outFilePath);

        slices.push(result.manifestSlice);
      } catch (err) {
        console.error(`Warning: failed to instrument '${file}': ${err}`);
      }
    }

    if (slices.length === 0) {
      console.error("Error: no files were successfully instrumented.");
      // `return`, not `process.exit()`: the `finally` below must still
      // remove the staging directory, which holds a copy of the project.
      process.exitCode = 1;
      return;
    }

    // Merge manifests and write
    const merged = mergeManifestSlices(slices);
    // P6.2 — extra files materialised by the native addon under
    // `<trace>/files/`.  The first entry per pair is the formatted
    // source itself (so the UI's filesystem reader serves it as
    // `<virtual-path>`); the second is the V3 sourcemap sibling
    // (`<virtual-path>.map`) that the replay-server discovers via
    // the existing P3 sibling-lookup path.
    //
    // Keying by absolute virtual path mirrors how
    // `manifest.paths` is keyed — the native addon shares the same
    // "strip leading drive letter / slash, join under files/" logic
    // for both lists.
    const extraFiles: Record<string, string> = {};
    for (const sib of formattedSiblings) {
      extraFiles[sib.virtualPath] = sib.formattedContent;
      extraFiles[`${sib.virtualPath}.map`] = sib.sourceMapJson;
    }
    const manifest: Record<string, unknown> = {
      formatVersion: 1,
      ...merged,
    };
    if (Object.keys(extraFiles).length > 0) {
      manifest.extraFiles = extraFiles;
    }
    const manifestPath = path.join(tmpDir, "codetracer.manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));

    // Resolve the native addon path
    let addonPath: string;
    try {
      addonPath = resolveAddonPath();
    } catch (error) {
      console.error(`Error: ${(error as Error).message}`);
      // As above: let the `finally` remove the staging directory.
      process.exitCode = 1;
      return;
    }

    // Determine the instrumented entry file path.  The instrumented
    // output keeps the original filename (autoformat only changes
    // the manifest virtual path, not the on-disk filename), so the
    // legacy 1:1 mapping holds in both autoformat and
    // no-autoformat cases.
    const instrumentedEntry = path.join(
      tmpDir,
      path.relative(baseDir, mainEntry),
    );

    // Generate the runner script
    const runnerCode = generateRunner({
      addonPath,
      manifestPath,
      instrumentedEntry,
      stagingDir: tmpDir,
      baseDir,
      outDir: traceOutDir,
      program: path.resolve(mainEntry),
      appArgs,
      columnAware,
      stepLocalsMaxSize: resolveStepLocalsMaxSize(),
      stepLocalsMaxNodes: readStepLocalsMaxNodes(),
    });

    // `.cjs`, because the runner is CommonJS whatever the program is: a
    // directory entry's own package.json is staged beside it, and its
    // `"type": "module"` would make Node load a `.js` runner as an ES
    // module (https://nodejs.org/api/packages.html#determining-module-system).
    const runnerPath = path.join(tmpDir, "__ct_runner.cjs");
    fs.writeFileSync(runnerPath, runnerCode);

    // Execute the runner with Node.js
    const nodeExe = nodeExecutable();

    try {
      execFileSync(nodeExe, [runnerPath, ...appArgs], {
        stdio: "inherit",
        cwd: process.cwd(),
        env: {
          ...process.env,
          // Prevent recursive instrumentation
          CODETRACER_JS_RECORDER_DISABLED: "false",
        },
      });
    } catch (err: unknown) {
      // The child may exit non-zero and still have produced a usable
      // (if truncated) trace, so we keep going and finish writing it.
      // But the recorder's OWN exit code must mirror the target's, as every
      // CodeTracer recorder's does: if the target exits with code 42, the
      // recorder exits with code 42, so a CI pipeline that records a test
      // run still sees the tests fail.
      //
      // This used to only print a warning and still exit 0, which turned
      // every caller's `status.success()` check into a silent self-pass:
      // `codetracer/src/db-backend/tests/javascript_hcr_ctfs_integration.rs`
      // reported success for two months against a program that died at
      // its first `require`.
      //
      // `process.exitCode` rather than `process.exit()`: the `finally`
      // block below still has to take down the `node_modules` symlink
      // and the staging directory, and stdout still has to flush.
      const exitErr = err as { status?: number | null; signal?: string | null };
      if (typeof exitErr.status === "number" && exitErr.status !== 0) {
        console.error(
          `Warning: recorded program exited with code ${exitErr.status}`,
        );
        process.exitCode = exitErr.status;
      } else if (exitErr.signal) {
        // Killed by a signal: there is no exit status to mirror, so use
        // the shell's 128+N convention when the signal is one we know,
        // and a plain failure otherwise.
        console.error(
          `Warning: recorded program was killed by signal ${exitErr.signal}`,
        );
        process.exitCode = signalExitStatus(exitErr.signal);
      } else {
        // `execFileSync` threw without a status or a signal — the child
        // could not be spawned at all (missing interpreter, bad cwd).
        // That is a recorder failure, which the convention gives code 1.
        console.error(`Error: failed to run the recorded program: ${err}`);
        process.exitCode = 1;
      }
    }

    // Read the trace directory from the marker file
    const markerPath = path.join(tmpDir, "__ct_trace_dir.txt");
    if (fs.existsSync(markerPath)) {
      const traceDir = fs.readFileSync(markerPath, "utf-8").trim();
      console.log(`Trace written to: ${traceDir}`);
    } else {
      console.error(
        "Warning: trace directory marker not found. The recording may have failed.",
      );
    }
  } finally {
    // Remove the node_modules link BEFORE the recursive delete.  `fs.rmSync`
    // does unlink symlinks rather than descend into them, but the cost of
    // being wrong here is deleting the user's real dependency tree, so the
    // link is taken down explicitly rather than trusted to that behaviour.
    try {
      const link = path.join(tmpDir, "node_modules");
      if (fs.lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink()) {
        fs.unlinkSync(link);
      }
    } catch {
      // Ignore — the recursive delete below handles it.
    }
    // Clean up temp directory
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors
    }
  }
}
