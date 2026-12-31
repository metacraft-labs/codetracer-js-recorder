/**
 * Helper to invoke `ct-print` (shipped with `codetracer-trace-format-nim`)
 * against a recorded `.ct` bundle and return its decoded JSON.
 *
 * The JS recorder, like every CodeTracer recorder, writes only the CTFS
 * `.ct` container — there is no JSON sidecar produced by the recorder itself.
 * Tests that previously asserted on `trace.json` content must now record
 * via the canonical CTFS path and pipe the produced `.ct` container
 * through `ct-print --json` (or `--full`) to obtain a textual oracle.
 *
 * Two output flavours:
 *
 * - `ct-print --json <bundle>` — legacy textual JSON dump.  Variable
 *   values are NOT decoded.  Useful for substring presence checks
 *   ("does the trace mention this name / value somewhere").
 *
 * - `ct-print --full --strip-paths <bundle>` — pretty-printed JSON with
 *   FULL decoded values: every CBOR `ValueRecord` becomes a structured
 *   JSON object like `{"kind":"Int","i":42,"type_id":7}` or
 *   `{"kind":"String","text":"World","type_id":3}`.  This is the
 *   canonical exact-value oracle (added 2026-05 in
 *   `codetracer-trace-format-nim`); use it for `(varname, value)`
 *   pair assertions.  See cairo / cardano / etc. precedents for the
 *   pattern.
 *
 * The schema of `ct-print` output is owned by `codetracer-trace-format-nim`
 * and may evolve — tests should prefer structural anchors (presence of
 * keys, value-mention checks, end-with checks for path/function names)
 * over exact JSON-key matches whenever possible.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

/**
 * Resolve the path to the `ct-print` binary.
 *
 * In the metacraft workspace `codetracer-trace-format-nim` is a sibling
 * repo and `ct-print` is built into its repo root.  The env var
 * `CT_PRINT` overrides the default discovery for CI / non-workspace
 * environments.
 */
export function ctPrintPath(): string {
  if (process.env.CT_PRINT && process.env.CT_PRINT.length > 0) {
    return process.env.CT_PRINT;
  }
  // Walk up to the workspace root and look for codetracer-trace-format-nim/ct-print.
  // tests/helpers -> tests -> repo root -> workspace root.
  const repoRoot = path.resolve(__dirname, "..", "..");
  const workspaceRoot = path.dirname(repoRoot);
  // The sibling's `buildCtPrint` writes `ct-print.exe` on Windows
  // (`build_writer_artifacts.ctPrintPath`), and `fs.existsSync` does not
  // apply PATHEXT, so the bare name would never be found there.
  const binary = process.platform === "win32" ? "ct-print.exe" : "ct-print";
  return path.join(workspaceRoot, "codetracer-trace-format-nim", binary);
}

/** Returns true if a usable `ct-print` binary is reachable. */
export function ctPrintAvailable(): boolean {
  const p = ctPrintPath();
  try {
    return fs.existsSync(p);
  } catch {
    return false;
  }
}

/**
 * Fail the calling test when `ct-print` is not reachable.
 *
 * Tests that decode a recording with `ct-print` must not return early
 * without it: the test runner would report a pass for a test that asserted
 * nothing. Build it in the sibling `codetracer-trace-format-nim` checkout
 * (`nimble buildCtPrint`, as CI does) or point `CT_PRINT` at a binary.
 */
export function requireCtPrint(): string {
  const p = ctPrintPath();
  if (!ctPrintAvailable()) {
    throw new Error(
      `ct-print not found at ${p} -- build it in codetracer-trace-format-nim ` +
        "(`nimble buildCtPrint`) or set CT_PRINT.",
    );
  }
  return p;
}

/**
 * Locate the first `.ct` file in a recorded trace directory.
 *
 * The Nim writer names the container after the program (e.g. `hello.ct`
 * for `hello.js`), not a fixed `trace.ct`.
 */
export function findCtFile(traceDir: string): string {
  if (!fs.existsSync(traceDir)) {
    throw new Error(`trace directory does not exist: ${traceDir}`);
  }
  const files = fs
    .readdirSync(traceDir)
    .filter((f) => f.endsWith(".ct"))
    .map((f) => path.join(traceDir, f));
  if (files.length === 0) {
    throw new Error(`no .ct file found in ${traceDir}`);
  }
  return files[0];
}

/**
 * Convert a recorded `.ct` bundle to JSON via `ct-print --json` and
 * parse the result.  Throws if `ct-print` is unavailable; callers start
 * with `requireCtPrint()`.
 */
export function ctPrintJson(ctFile: string): unknown {
  const bin = ctPrintPath();
  const stdout = execFileSync(bin, ["--json", ctFile], {
    encoding: "utf-8",
    timeout: 30000,
    // As for --full below: a loop of a thousand rounds prints more than
    // execFileSync's default 1 MiB.
    maxBuffer: 512 * 1024 * 1024,
  });
  return JSON.parse(stdout);
}

/**
 * Parsed shape of `ct-print --json` output.  Uses unknown for fields
 * whose schema is owned by codetracer-trace-format-nim — tests should
 * narrow as needed.
 */
export interface CtPrintBundle {
  metadata?: {
    program?: string;
    args?: string[];
    workdir?: string;
  };
  paths?: string[];
  functions?: string[];
  steps?: Array<Record<string, unknown>>;
  values?: Array<Record<string, unknown>>;
  ioEvents?: Array<{
    index?: number;
    kind?: string;
    step_id?: number;
    data?: string;
  }>;
}

// ---------------------------------------------------------------------------
// `ct-print --full` typed wrapper — exact-value oracle for tests.
// ---------------------------------------------------------------------------

/**
 * Decoded `ValueRecord` as it appears in `ct-print --full` output.
 *
 * Each variant is identified by the `kind` discriminant.  This mirrors
 * the Rust `ValueRecord` enum (see `crates/recorder_native/src/lib.rs`)
 * after `ct-print` decodes it back from CBOR.
 *
 * Variants observed for the JS recorder (non-exhaustive — extend as new
 * variants surface):
 *   - `Int`     : `i` carries the i64 payload
 *   - `Float`   : `f` is the stringified float (preserves precision)
 *   - `String`  : `text` carries the UTF-8 string
 *   - `Bool`    : `b` carries the boolean payload
 *   - `Raw`     : `r` carries the textual rendering (often a
 *                 quasi-formatted JS value like `"{...}"` or
 *                 `"require"`).  The JS recorder uses `Raw` for many
 *                 step-var snapshots even when the underlying type is
 *                 a string, so tests must accept both `String` and
 *                 `Raw` for string-typed variables.
 *   - `None`    : null / undefined sentinel (no payload field)
 *   - `Void`    : void return value (no payload field)
 *   - `Sequence`: `elements` array of nested values
 *   - `Struct`  : `field_values` array of nested values
 */
export interface CtFullValue {
  kind: string;
  type_id?: number;
  // Variant-specific payload fields:
  i?: number;
  f?: string;
  text?: string;
  b?: boolean;
  r?: string;
  elements?: CtFullValue[];
  field_values?: CtFullValue[];
  field_names?: string[];
}

/** A single named variable surfaced inside a `step` event's `vars[]`. */
export interface CtFullStepVar {
  varname_id: number;
  varname: string;
  type_id?: number;
  type_name?: string;
  value: CtFullValue;
}

/** A single named argument surfaced inside a `call_entry` event's `args[]`. */
export interface CtFullCallArg {
  varname_id: number;
  varname: string;
  value: CtFullValue;
}

/**
 * Tagged union of `events[]` entries in `ct-print --full` output.  The
 * `kind` discriminant routes between step / call_entry / call_exit / io
 * and the raise / catch / thread records.  Those records occupy an
 * exec-record index (`step_index`) but are not steps: `counts.steps`
 * does not include them.
 */
export type CtFullEvent =
  | {
      kind: "raise";
      step_index: number;
      exception_type_id: number;
      exception_message: string;
    }
  | {
      kind: "catch";
      step_index: number;
      exception_type_id: number;
    }
  | {
      kind: "thread_start" | "thread_exit" | "thread_switch";
      step_index: number;
      thread_id: number;
    }
  | {
      kind: "step";
      step_index: number;
      path_id: number;
      line: number;
      path: string;
      step_kind: string;
      function_id?: number;
      function?: string;
      depth?: number;
      thread_id?: number;
      vars: CtFullStepVar[];
    }
  | {
      kind: "call_entry";
      call_key: number;
      function_id: number;
      function: string;
      entry_step: number;
      exit_step: number;
      depth: number;
      parent_call_key: number;
      args: CtFullCallArg[];
      children: number[];
    }
  | {
      kind: "call_exit";
      call_key: number;
      function_id: number;
      function: string;
      exit_step: number;
      depth: number;
      return_value: CtFullValue;
    }
  | {
      kind: "io";
      io_kind: string; // the EventLogKind name: "Write", "WriteStderr", "WriteOther", "Error", ...
      io_index: number;
      step_id: number;
      text?: string;
      bytes_b64: string;
      bytes_len: number;
      /**
       * The event's raw metadata slot, when it has one.  Ordinary program
       * output puts the sink name here; a correlation marker puts a whole
       * `MarkerPayload` JSON document.
       */
      metadata?: string;
      /**
       * The decoded `MarkerPayload`, present only when the metadata slot
       * holds one.  `boundary_id` / `direction` / `key_value` are ALSO
       * hoisted to the top level of the event (below) so a marker is
       * greppable without decoding the slot.
       */
      correlation_marker?: CtMarkerPayload;
      boundary_id?: string;
      direction?: string;
      key_value?: string;
    };

/**
 * The `MarkerPayload` document a correlation marker rides in.
 *
 * Written by the shared CTFS writer (`registerCorrelationMarkerById` in
 * `codetracer-trace-format-nim`), NOT by any individual recorder — the
 * field names are a wire contract with `db-backend`'s
 * `correlation_markers.rs`, and a recorder whose names drifted would write
 * markers that are invisible rather than broken.
 */
export interface CtMarkerPayload {
  /** The interned boundary-label id the correlation index keys on. */
  marker_id: number;
  /** The boundary label, as text, for the debugger. */
  boundary_id: string;
  /** `"send"` or `"recv"` — anything else is normalised to `"send"`. */
  direction: string;
  /** The name the key was read under. */
  key_text: string;
  /** The correlation key; pairing is string equality on this. */
  key_value: string;
  /**
   * The name the shown value's binding had on the recording side.  A
   * cross-process origin chain resumes its walk on this name, so a marker
   * that carries the placeholder `"show"` instead of a real binding name
   * is visible with its history unreachable.
   */
  show_text?: string;
  /** The shown value, already stringified by the recorder. */
  show_value?: string;
  /** Optional human-readable description of the hop. */
  description?: string;
}

/**
 * One entry of the recording's correlation index (`corrmark.ns`), as
 * `ct-print --correlation-index --json-out` reports it.
 *
 * Boundary crossings and span-coverage declarations share the index and
 * are told apart by `kind`: a crossing has a pairing domain and a
 * direction, a span-coverage declaration has neither.
 */
export type CtCorrelationIndexEntry =
  | {
      kind: "span_coverage";
      trace_id: string;
      span_id: string;
      wall_time_unix_ns: number;
      monotonic_time_ns: number;
      geid: number;
      thread_id: number;
      exit: boolean;
    }
  | {
      kind: "boundary";
      marker_id: number;
      wall_time_unix_ns: number;
      monotonic_time_ns: number;
      geid: number;
      thread_id: number;
      exit: boolean;
    };

/**
 * The correlation index as reported by ct-print.
 *
 * `correlation_index` distinguishes a recording that was never indexed
 * (`"absent"` — it says nothing about any span) from one that was indexed
 * and covers nothing (`"present"` with no entries).  Collapsing the two
 * into "0 entries" is what the contract's §9 exists to prevent.
 */
export interface CtCorrelationIndex {
  correlation_index: "present" | "absent";
  entries: CtCorrelationIndexEntry[];
}

/**
 * Read a recording's correlation index via
 * `ct-print --correlation-index --json-out`.
 *
 * THE ONLY VIEW OF SPAN COVERAGE: a span-coverage declaration writes no
 * `MarkerPayload` and no event, so without this a recorder that declared
 * coverage and one that dropped the call produce byte-identical output.
 */
export function ctPrintCorrelationIndex(ctFile: string): CtCorrelationIndex {
  const bin = ctPrintPath();
  const stdout = execFileSync(
    bin,
    ["--correlation-index", "--json-out", ctFile],
    { encoding: "utf-8", timeout: 30000 },
  );
  return JSON.parse(stdout) as CtCorrelationIndex;
}

/**
 * The same report in its textual form.
 *
 * Needed alongside {@link ctPrintCorrelationIndex} for one specific
 * reason: the index stores nanosecond timestamps as u64, and
 * `JSON.parse` turns those into JS numbers, which stop being exact above
 * 9.0e15 — so a test that asserted an exact nanosecond timestamp through
 * the JSON view would be asserting on a rounded value and could not tell
 * a precision bug from a correct recorder.  The text view prints the
 * digits verbatim.
 */
export function ctPrintCorrelationIndexText(ctFile: string): string {
  const bin = ctPrintPath();
  return execFileSync(bin, ["--correlation-index", ctFile], {
    encoding: "utf-8",
    timeout: 30000,
  });
}

/**
 * One alternate source view as surfaced by `ct-print --full` under the
 * top-level `source_views` array.
 *
 * Inline content/sourcemap bytes are NOT included by ct-print (they'd
 * blow up the JSON dump); only the structural metadata + byte counts
 * are surfaced.  See
 * `codetracer-trace-format-spec/internal-files.md` §"Alternate Source
 * Views (Deminification Support)" for the underlying record layout.
 */
export interface CtFullSourceView {
  path_id: number;
  view_kind: number;
  view_name: string;
  content_len: number;
  map_len: number;
}

/**
 * Top-level shape of `ct-print --full` output.  Deterministic ordering
 * is guaranteed by ct-print itself (see its `--help`).
 */
export interface CtFullBundle {
  metadata: {
    program: string;
    args: string[];
    workdir: string;
    recorder?: string;
    /**
     * meta.dat flag bits surfaced as a flat boolean object.  Each
     * known flag bit gets its own key; readers MUST treat absent keys
     * as `false` to stay forward-compatible.
     */
    flags?: {
      has_column_aware_steps?: boolean;
      /**
       * Set when the trace carries one or more `srcviews.dat` records
       * (Alternate Source Views, P6.2 → canonical migration).
       */
      has_alternate_source_views?: boolean;
      /**
       * `meta.dat` bit 15 — the recording carries a `corrmark.ns`
       * correlation index.
       *
       * A stream-presence HINT, not a gate: the container's file entry is
       * the authority. Its value is that a consumer can tell "never
       * indexed" from "indexed and covers nothing" without opening the
       * namespace.
       */
      has_correlation_index?: boolean;
    };
  };
  paths: string[];
  functions: string[];
  varnames: string[];
  types: string[];
  /**
   * Alternate source views (deminification support).  Empty when the
   * trace was written without any `register_source_view` calls (the
   * common case for non-minified codebases).
   */
  source_views: CtFullSourceView[];
  counts: {
    paths: number;
    functions: number;
    varnames: number;
    types: number;
    /**
     * Number of `srcviews.dat` records — convenient anchor for tests
     * that want a single numeric assertion instead of walking
     * `source_views[]`.
     */
    source_views: number;
    steps: number;
    calls: number;
    values: number;
    io_events: number;
  };
  events: CtFullEvent[];
}

/**
 * Convert a recorded `.ct` bundle to JSON via `ct-print --full
 * --strip-paths` and parse the result.
 *
 * `--strip-paths` rewrites absolute workdir / tmp prefixes to
 * placeholders (`<workdir>`, `<tmpdir>`) so snapshots stay diff-stable
 * across machines and test runs.
 *
 * Throws if `ct-print` is unavailable so callers must guard with
 * `requireCtPrint()` first.
 */
export function ctPrintFull(ctFile: string): CtFullBundle {
  const bin = ctPrintPath();
  const stdout = execFileSync(bin, ["--full", "--strip-paths", ctFile], {
    encoding: "utf-8",
    timeout: 30000,
    // A trace of a few thousand steps prints more than execFileSync's
    // default 1 MiB of stdout, which it refuses with ENOBUFS.
    maxBuffer: 512 * 1024 * 1024,
  });
  return JSON.parse(stdout) as CtFullBundle;
}
