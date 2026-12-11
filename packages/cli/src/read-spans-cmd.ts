/**
 * CLI `read-spans` command implementation (RS-M9).
 *
 * Usage: codetracer-js-recorder read-spans <trace-dir|container.ct> [--all]
 *
 * Prints the `spans.dat` stream of a recorded container as JSON.
 *
 * The decode goes through the canonical **Nim** span reader
 * (`initSpanStreamReader` / `settledSpans`, reached via the native addon's
 * `readSpanStream` binding) — the same decoder `ct print -f http` and the
 * db-backend use.  There is deliberately no JavaScript span parser anywhere in
 * this repo: a second implementation is a second thing that can drift from the
 * format, and the recorder's own tests assert through this path precisely so
 * they cannot agree with a bug in it.
 *
 * By default the output is the *settled* view — last-record-wins per span id,
 * ascending by span id, which is what a panel displays.  `--all` returns every
 * record in append order, in-flight `is_open` records included.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const _require = createRequire(__filename);

/** Shape of the addon export this command needs. */
interface SpanReadingAddon {
  readSpanStream(containerPath: string, settled: boolean): string;
}

/** Whether `candidate` is a regular file, through links; false if unreadable. */
function isRegularFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    // A dangling or looping link, or an entry without permission.
    return false;
  }
}

/**
 * The `.ct` container files directly inside the directory `dir`. A `.ct`
 * entry that is not a regular file (a directory, or a link that cannot be
 * followed, such as one left behind by a deleted recording) is no container,
 * and does not hide the containers beside it.
 */
function containersIn(dir: string): string[] {
  return fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".ct"))
    .map((name) => path.join(dir, name))
    .filter(isRegularFile);
}

/**
 * Whether `entry` is a recording: a directory holding at least one container.
 * `record` creates `trace-<n>` when a recording starts, so one that never
 * finished can leave it without any. An entry that cannot be listed (a file,
 * a dangling or looping link, a directory without permission) is no
 * recording either, so that it cannot keep an output directory's one
 * recording from being read; naming it directly is refused (as `no such
 * path` for a link that cannot be followed).
 */
function isRecording(entry: string): boolean {
  let containers: string[];
  try {
    containers = containersIn(entry);
  } catch {
    return false;
  }
  return containers.length > 0;
}

/**
 * Locate the `.ct` container a user pointed us at.
 *
 * Accepts the container itself, the `trace-<n>` directory `record` prints, or
 * an output directory holding exactly one such trace directory — all three are
 * paths a person plausibly has to hand after a recording.
 */
export function resolveContainerPath(target: string): string {
  const resolved = path.resolve(target);
  if (!fs.existsSync(resolved)) {
    throw new Error(`no such path: ${resolved}`);
  }
  if (fs.statSync(resolved).isFile()) return resolved;

  const direct = path.join(resolved, "trace.ct");
  if (fs.existsSync(direct)) return direct;

  const containers = containersIn(resolved);
  if (containers.length === 1) return containers[0];
  if (containers.length > 1) {
    throw new Error(
      `${resolved} holds ${containers.length} containers; name the one to read`,
    );
  }

  // An output directory. `record` writes a recording into `trace-<n>` under
  // it, numbered from 1 in each `record` process (`NEXT_HANDLE` and
  // `trace-{handle}` in crates/recorder_native/src/lib.rs), and the writer
  // names the container after the program it recorded (`progBase & ".ct"` in
  // codetracer-trace-format-nim's src/codetracer_trace_writer_ffi.nim), so a
  // recording is a `trace-*` directory holding a container of any name. It
  // is read as if that directory had been named: a `trace.ct` in it is
  // preferred (above), and otherwise one holding several containers (every
  // `record` run writes `trace-1`, whatever the program) is refused as
  // ambiguous.
  const traceDirs = fs
    .readdirSync(resolved)
    .filter((name) => name.startsWith("trace-"))
    .map((name) => path.join(resolved, name))
    .filter(isRecording);
  if (traceDirs.length === 1) return resolveContainerPath(traceDirs[0]);
  if (traceDirs.length > 1) {
    throw new Error(
      `${resolved} holds ${traceDirs.length} recordings; name the one to read`,
    );
  }

  throw new Error(`no .ct container found under ${resolved}`);
}

/** Absolute path of the built native addon. */
export function addonPath(): string {
  return path.resolve(
    __dirname,
    "..",
    "..",
    "..",
    "crates",
    "recorder_native",
    "index.node",
  );
}

/**
 * Decode a container's span stream to a JSON string through the Nim reader.
 *
 * Exported so the recorder's integration tests read spans the same way the
 * CLI does.
 */
export function readSpans(target: string, settled: boolean): string {
  const container = resolveContainerPath(target);
  const addon = _require(addonPath()) as SpanReadingAddon;
  return addon.readSpanStream(container, settled);
}

/** Entry point for the `read-spans` command. */
export function readSpansCommand(args: string[]): void {
  let settled = true;
  const positional: string[] = [];
  for (const arg of args) {
    if (arg === "--all") {
      settled = false;
    } else if (arg === "--settled") {
      settled = true;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown read-spans option '${arg}'.`);
      process.exit(1);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 1) {
    console.error(
      "Usage: codetracer-js-recorder read-spans <trace-dir|container.ct> [--all]",
    );
    process.exit(1);
  }

  try {
    process.stdout.write(readSpans(positional[0], settled) + "\n");
  } catch (err) {
    console.error(`Error: ${err instanceof Error ? err.message : err}`);
    process.exit(1);
  }
}
