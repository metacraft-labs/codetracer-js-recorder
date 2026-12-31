/**
 * CodeTracer runtime — the `__ct` global that instrumented code calls.
 *
 * Responsibilities:
 *   1. Buffer step / enter / ret events in typed arrays (no per-event objects).
 *   2. Load the trace manifest so site/function metadata is available.
 *   3. Flush buffered events at configurable thresholds, on process exit,
 *      and on uncaught exceptions.
 *   4. Become a complete no-op when CODETRACER_JS_RECORDER_DISABLED=true.
 *   5. Optionally connect to the Rust N-API addon for trace writing.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";
import {
  EventBuffer,
  EVENT_STEP,
  EVENT_ENTER,
  EVENT_RET,
  EVENT_WRITE,
  EVENT_ASSIGNMENT,
  EVENT_MARKER,
} from "./buffer.js";
import type {
  FlushCallback,
  EventBatch,
  EncodedValue,
  WriteEntry,
  MarkerEntry,
} from "./buffer.js";
import { readConfig } from "./config.js";
import type { RuntimeConfig } from "./config.js";
import { installConsoleCapture, removeConsoleCapture } from "./io-capture.js";
import { AsyncContextTracker } from "./async-context.js";
import type { SpanMetadata, SpanSink, SpanStatus } from "./spans.js";

/**
 * `Promise.resolve`, bound to `Promise`, as it was when this module loaded,
 * for `resolve` (an async generator's instrumented `return`): a program
 * that replaces `Promise`, `Promise.resolve` or `Function.prototype.call`
 * afterwards does not change what that uses.
 */
const promiseResolve: (value: unknown) => Promise<unknown> =
  Promise.resolve.bind(Promise);

// ── Correlation keys ────────────────────────────────────────────────

/**
 * Render a correlation key as the string the pair index matches on.
 *
 * Marker pairing is string equality, so both sides of a boundary must
 * stringify the same logical identifier identically. Plain strings pass
 * through untouched (the overwhelmingly common case: a request id, an
 * order id, a `traceparent` header). Everything else goes through
 * `JSON.stringify` so a numeric id recorded as `42` on one side matches
 * a numeric id on the other — but a *string* `"42"` deliberately does
 * not collide with it, because those are different values in the
 * program and conflating them would pair unrelated crossings.
 */
function stringifyCorrelationKey(key: unknown): string {
  if (typeof key === "string") return key;
  if (key === undefined) return "undefined";
  try {
    return JSON.stringify(key) ?? String(key);
  } catch {
    // Circular or otherwise unserialisable — fall back to a coarse
    // description rather than throwing inside the user's program.
    return String(key);
  }
}

/**
 * Render a nanosecond timestamp as the decimal string the wire carries.
 *
 * Nanoseconds since the Unix epoch are ~1.8e18, and JavaScript numbers
 * stop being exact above 9.0e15, so the value crosses into the addon as
 * text rather than as a JSON number: a `bigint` (what a
 * `process.hrtime.bigint()` / OTel-style clock hands you) keeps every
 * digit, and a plain `number` at least does not lose *more* on the way.
 *
 * Never throws — a bad timestamp must not take a marker down with it, so
 * anything unrecognisable becomes `"0"` and the declaration is still
 * written with its ids intact, which is what the index keys on.
 */
function stringifyNanoTimestamp(value: number | bigint | string): string {
  if (typeof value === "bigint") return value < 0n ? "0" : value.toString();
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value < 0) return "0";
    return Math.trunc(value).toFixed(0);
  }
  if (typeof value === "string" && /^[0-9]+$/.test(value)) return value;
  return "0";
}

// ── Value encoding ──────────────────────────────────────────────────

/** Maximum string length before truncation. */
const MAX_STRING_LENGTH = 1000;

/** Default maximum depth for nested object/array encoding. */
const DEFAULT_MAX_DEPTH = 5;

/** Default maximum number of elements/fields captured per object/array. */
const DEFAULT_MAX_SIZE = 100;

/**
 * M37: breadth budget for the per-step visible-locals snapshot.
 *
 * A step snapshot re-encodes every live binding, so a collection that a
 * loop grows costs `O(steps × size)` — a 20k-iteration loop appending to
 * one array spends far more time encoding that array than running the
 * program.  Capping breadth (not depth: depth is what makes a nested
 * value readable, breadth is what makes it quadratic) keeps a step's
 * cost bounded by the number of *bindings* rather than by how much data
 * they happen to hold.
 *
 * Nothing is lost from the trace as a whole: the write event for a
 * binding still records it at the full {@link DEFAULT_MAX_SIZE} budget
 * on the step that assigns it, so the complete value remains in the
 * recording — the per-step snapshot is a summary of what is in scope.
 *
 * Override with `CODETRACER_JS_STEP_LOCALS_MAX_SIZE`.
 */
export const DEFAULT_STEP_LOCALS_MAX_SIZE = 32;

/** Resolve the per-step breadth budget from the environment, once. */
function readStepLocalsMaxSize(): number {
  const raw = process.env.CODETRACER_JS_STEP_LOCALS_MAX_SIZE;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_STEP_LOCALS_MAX_SIZE;
}

/**
 * How many nested values one step snapshot may hold, over all its locals.
 *
 * Breadth ({@link DEFAULT_STEP_LOCALS_MAX_SIZE}) and depth each have a cap,
 * but their product does not help: 32 elements at 5 levels are millions of
 * values. A program whose functions hold a tree (a parsed document, a UI
 * model) would encode it again at every step. Locals share this budget
 * evenly, and what one does not use goes to those after it, so every local
 * is always present, a scalar in full, a large object cut short with the
 * usual `[... n more]`.
 *
 * Override with `CODETRACER_JS_STEP_LOCALS_MAX_NODES`.
 */
export const DEFAULT_STEP_LOCALS_MAX_NODES = 512;

/**
 * Resolve the per-step node budget from the environment. The `record`
 * command uses it too, for the runner it generates.
 */
export function readStepLocalsMaxNodes(): number {
  const raw = process.env.CODETRACER_JS_STEP_LOCALS_MAX_NODES;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return DEFAULT_STEP_LOCALS_MAX_NODES;
}

/** What is left to spend while one value is encoded. */
interface EncodeLimits {
  readonly maxSize: number;
  nodesLeft: number;
}

/**
 * How many of a collection's `total` members to encode. They are paid for
 * here, before any of them is encoded, so a deep first member cannot use up
 * what its siblings need.
 */
function takeNodes(total: number, limits: EncodeLimits): number {
  const n = Math.min(total, limits.maxSize, limits.nodesLeft);
  limits.nodesLeft -= n;
  return n;
}

/** Encode the locals of one step within `maxNodes` nested values. */
function encodeStepLocals(
  locals: readonly unknown[],
  maxSize: number,
  maxNodes: number,
): EncodedValue[] {
  const encoded: EncodedValue[] = new Array(locals.length);
  let left = maxNodes;
  for (let i = 0; i < locals.length; i++) {
    const share = Math.ceil(left / (locals.length - i));
    const limits: EncodeLimits = { maxSize, nodesLeft: share };
    encoded[i] = encodeValueInner(
      locals[i],
      0,
      DEFAULT_MAX_DEPTH,
      limits,
      new WeakSet(),
    );
    left -= share - limits.nodesLeft;
  }
  return encoded;
}

/** Options for controlling deep value encoding behavior. */
export interface EncodeValueOptions {
  /** Maximum nesting depth before values are encoded as "[depth limit]". Default: 5. */
  maxDepth?: number;
  /** Maximum number of elements/fields per object/array. Default: 100. */
  maxSize?: number;
}

/**
 * The trace type of a finite JavaScript number.
 *
 * A number is an `Int` only when it is a safe integer
 * (`Number.isSafeInteger`) and not negative zero. Every other finite number
 * is a `Float`:
 *
 * - `-0` is a whole number to `Number.isInteger`, but an `Int` has no
 *   negative zero, so recording it as one drops its sign.
 * - An integer past 2^53 is no longer exact (`2 ** 53 + 1 === 2 ** 53`), and
 *   past 2^63 it does not fit the trace's 64-bit `Int` at all.
 *
 * NaN and the infinities never reach here: `encodeValue` records them as
 * `Raw`. The runner `record` emits (`generateRunner()` in
 * `packages/cli/src/record-cmd.ts`) and the browser runtimes repeat this
 * rule; keep them in step.
 */
export function numberTypeKind(value: number): "Int" | "Float" {
  return Number.isSafeInteger(value) && !Object.is(value, -0) ? "Int" : "Float";
}

/**
 * Whether `encodeValue` has produced a Float of `-0` since the last flush.
 *
 * `JSON.stringify(-0)` is `"0"`, so a batch that holds one is serialized
 * with a replacer that sends the string `"-0"`. The replacer calls back
 * into JS for every key, and almost no batch holds a `-0` (a 4096-entry
 * batch measured 12.9 ms with plain `JSON.stringify` against 27.1 ms with
 * the replacer, Node 22), so the flush uses plain `JSON.stringify` unless
 * this is set. Cleared at the end of every flush. One flag for the
 * process: a recording encodes and flushes on a single runtime.
 *
 * Encoding a value can run the program's own code (a getter, a proxy
 * trap), and that code can fill the buffer and flush it, clearing this,
 * before the event carrying an already-encoded `-0` is pushed. The push
 * sites therefore re-arm it with {@link armIfEncodedNegativeZero}.
 */
let batchHasNegativeZero = false;

/** How many `-0` Floats `encodeValue` has produced; never reset. */
let negativeZeroEncodes = 0;

/**
 * Re-arm {@link batchHasNegativeZero} for the event about to be pushed when
 * its values, encoded since `encodesBefore` was read from
 * {@link negativeZeroEncodes}, hold a `-0`.
 */
function armIfEncodedNegativeZero(encodesBefore: number): void {
  if (negativeZeroEncodes !== encodesBefore) batchHasNegativeZero = true;
}

/**
 * `JSON.stringify` for the batches handed to the native addon, keeping the
 * sign of negative zero.
 *
 * `JSON.stringify(-0)` is `"0"`, so a `Float` of `-0` would reach the addon
 * as `+0`. JSON itself can spell `-0`, but `JSON.stringify` never writes it
 * and a replacer cannot emit a bare number token, so `-0` is sent as the
 * string `"-0"`, which the addon decodes back to `-0.0` for a `Float`
 * (`decode_js_number` in `crates/recorder_native/src/lib.rs`). Only a
 * recorded value can be `-0`: the batches' indices and ids are counters.
 * The replacer runs only when {@link batchHasNegativeZero} is set.
 */
export function stringifyBatchJson(data: unknown): string {
  if (!batchHasNegativeZero) return JSON.stringify(data);
  return JSON.stringify(data, (_key, v: unknown) =>
    typeof v === "number" && Object.is(v, -0) ? "-0" : v,
  );
}

/**
 * Encode a JavaScript value into a serializable format with type annotation.
 *
 * Handles primitive types, arrays, plain objects, Map, Set, Error, RegExp,
 * Date, and functions. Supports depth limiting, circular reference detection,
 * and size limiting for safe serialization of complex values.
 *
 * This function never throws and never infinite-loops.
 */
export function encodeValue(
  value: unknown,
  options?: EncodeValueOptions,
): EncodedValue {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxSize = options?.maxSize ?? DEFAULT_MAX_SIZE;
  const seen = new WeakSet<object>();

  const limits: EncodeLimits = { maxSize, nodesLeft: Infinity };
  return encodeValueInner(value, 0, maxDepth, limits, seen);
}

/**
 * Inner recursive encoder with depth tracking and circular reference detection.
 */
function encodeValueInner(
  value: unknown,
  depth: number,
  maxDepth: number,
  limits: EncodeLimits,
  seen: WeakSet<object>,
): EncodedValue {
  try {
    // Primitives: null and undefined
    if (value === undefined) {
      return { value: null, typeKind: "None" };
    }
    if (value === null) {
      return { value: null, typeKind: "None" };
    }

    switch (typeof value) {
      case "boolean":
        return { value, typeKind: "Bool" };

      case "number":
        if (Number.isNaN(value)) {
          return { value: "NaN", typeKind: "Raw" };
        }
        if (!Number.isFinite(value)) {
          return {
            value: value > 0 ? "Infinity" : "-Infinity",
            typeKind: "Raw",
          };
        }
        // A Float of -0 is the one number plain JSON.stringify cannot
        // round-trip. Remember it so this batch's flush uses the replacer;
        // the flush clears the flag after both side channels are serialized.
        if (Object.is(value, -0)) {
          batchHasNegativeZero = true;
          negativeZeroEncodes++;
        }
        return { value, typeKind: numberTypeKind(value) };

      case "string": {
        const truncated =
          value.length > MAX_STRING_LENGTH
            ? value.slice(0, MAX_STRING_LENGTH)
            : value;
        return { value: truncated, typeKind: "String" };
      }

      case "bigint":
        return { value: value.toString(), typeKind: "BigInt" };

      case "symbol":
        return { value: value.toString(), typeKind: "Raw" };

      case "function":
        return {
          value: asText((value as Function).name || "anonymous"),
          typeKind: "FunctionKind",
        };

      case "object":
        return encodeObject(value as object, depth, maxDepth, limits, seen);

      default:
        return { value: typeof value, typeKind: "Raw" };
    }
  } catch {
    // Safety net: never throw from encodeValue
    return { value: "[encoding error]", typeKind: "Raw" };
  }
}

/**
 * A function's name or an error's message as text. A program may set either
 * to anything; a BigInt or a cyclic object there would make `JSON.stringify`
 * throw and cost the batch of events this value is sent with. An object is
 * not turned into text, which could run the program's own `toString`.
 */
function asText(text: unknown): string {
  if (typeof text === "string") return text;
  if (typeof text === "function") return "[function]";
  return typeof text === "object" && text !== null ? "[object]" : String(text);
}

/**
 * Encode an object value (arrays, plain objects, Map, Set, Error, RegExp, Date).
 */
function encodeObject(
  obj: object,
  depth: number,
  maxDepth: number,
  limits: EncodeLimits,
  seen: WeakSet<object>,
): EncodedValue {
  // Circular reference detection
  if (seen.has(obj)) {
    return { value: "[circular]", typeKind: "Raw" };
  }

  // Depth limit check
  if (depth >= maxDepth) {
    return { value: "[depth limit]", typeKind: "Raw" };
  }

  // Track this object for circular reference detection
  seen.add(obj);

  try {
    // Date (check before plain object)
    if (obj instanceof Date) {
      return { value: obj.toISOString(), typeKind: "Raw" };
    }

    // RegExp (check before plain object)
    if (obj instanceof RegExp) {
      return { value: obj.toString(), typeKind: "Raw" };
    }

    // Error (check before plain object)
    if (obj instanceof Error) {
      return { value: asText(obj.message), typeKind: "Error" };
    }

    // Array
    if (Array.isArray(obj)) {
      return encodeArray(obj, depth, maxDepth, limits, seen);
    }

    // Map
    if (obj instanceof Map) {
      return encodeMap(obj, depth, maxDepth, limits, seen);
    }

    // Set
    if (obj instanceof Set) {
      return encodeSet(obj, depth, maxDepth, limits, seen);
    }

    // Plain object (or other object types)
    return encodeStruct(obj, depth, maxDepth, limits, seen);
  } finally {
    // Remove from seen set after encoding so the same object can appear
    // in different branches of the object graph (just not recursively)
    seen.delete(obj);
  }
}

/**
 * Encode an array as Seq typeKind.
 */
function encodeArray(
  arr: unknown[],
  depth: number,
  maxDepth: number,
  limits: EncodeLimits,
  seen: WeakSet<object>,
): EncodedValue {
  const total = arr.length;
  const limit = takeNodes(total, limits);
  const elements: EncodedValue[] = [];

  for (let i = 0; i < limit; i++) {
    elements.push(encodeValueInner(arr[i], depth + 1, maxDepth, limits, seen));
  }

  if (total > limit) {
    elements.push({
      value: `[... ${total - limit} more]`,
      typeKind: "Raw",
    });
  }

  return { value: elements, typeKind: "Seq" };
}

/**
 * Encode a Map as TableKind typeKind.
 */
function encodeMap(
  map: Map<unknown, unknown>,
  depth: number,
  maxDepth: number,
  limits: EncodeLimits,
  seen: WeakSet<object>,
): EncodedValue {
  const total = map.size;
  const limit = takeNodes(total, limits);
  const entries: Array<{ key: EncodedValue; value: EncodedValue }> = [];

  let count = 0;
  for (const [key, val] of map) {
    if (count >= limit) break;
    entries.push({
      key: encodeValueInner(key, depth + 1, maxDepth, limits, seen),
      value: encodeValueInner(val, depth + 1, maxDepth, limits, seen),
    });
    count++;
  }

  if (total > limit) {
    entries.push({
      key: { value: `[... ${total - limit} more]`, typeKind: "Raw" },
      value: { value: null, typeKind: "None" },
    });
  }

  return { value: entries, typeKind: "TableKind" };
}

/**
 * Encode a Set as Set typeKind.
 */
function encodeSet(
  set: Set<unknown>,
  depth: number,
  maxDepth: number,
  limits: EncodeLimits,
  seen: WeakSet<object>,
): EncodedValue {
  const total = set.size;
  const limit = takeNodes(total, limits);
  const elements: EncodedValue[] = [];

  let count = 0;
  for (const val of set) {
    if (count >= limit) break;
    elements.push(encodeValueInner(val, depth + 1, maxDepth, limits, seen));
    count++;
  }

  if (total > limit) {
    elements.push({
      value: `[... ${total - limit} more]`,
      typeKind: "Raw",
    });
  }

  return { value: elements, typeKind: "Set" };
}

/**
 * Encode a plain object as Struct typeKind.
 */
function encodeStruct(
  obj: object,
  depth: number,
  maxDepth: number,
  limits: EncodeLimits,
  seen: WeakSet<object>,
): EncodedValue {
  let keys: string[];
  try {
    keys = Object.keys(obj);
  } catch {
    // Some exotic objects may throw on Object.keys
    return { value: "[object]", typeKind: "Raw" };
  }

  const total = keys.length;
  const limit = takeNodes(total, limits);
  const fields: Array<{ name: string; value: EncodedValue }> = [];

  for (let i = 0; i < limit; i++) {
    const key = keys[i];
    let val: unknown;
    try {
      val = (obj as Record<string, unknown>)[key];
    } catch {
      val = "[access error]";
    }
    fields.push({
      name: key,
      value: encodeValueInner(val, depth + 1, maxDepth, limits, seen),
    });
  }

  if (total > limit) {
    fields.push({
      name: `[... ${total - limit} more]`,
      value: { value: null, typeKind: "None" },
    });
  }

  return { value: { fields }, typeKind: "Struct" };
}

// createRequire needs a base URL; in CJS __filename is available.
const _require = createRequire(__filename);

// ── Native addon interface ──────────────────────────────────────────

/**
 * Shape of the Rust N-API addon exports.
 *
 * The addon writes only the CTFS container — there is no `format`
 * parameter on `startRecording`.
 */
export interface NativeAddon {
  version(): string;
  startRecording(opts: {
    outDir: string;
    program: string;
    args: string[];
    manifestJson: string;
    /**
     * P2.6: opt the writer into column-aware step encoding (CTFS
     * `DeltaColumn` tag 0x07 + `paths.dat` Layout A line-length
     * tables).  Defaults to `true`; pass `false` to fall back to
     * line-only step encoding (the trace shape from before column-aware
     * steps existed), for a reader that does not know `DeltaColumn`.
     */
    columnAware?: boolean;
  }): number;
  appendEvents(
    handle: number,
    eventKinds: Uint8Array,
    ids: Uint32Array,
    valuesJson: string,
    writesJson?: string,
    /**
     * M25 correlation markers for `EVENT_MARKER` slots, as a JSON array
     * of `MarkerEntry`. Optional so an older addon build keeps working
     * (it simply ignores the extra argument and the markers are lost).
     */
    markersJson?: string,
  ): void;
  flushAndStop(handle: number): string;
  /**
   * RS-M9: open a span at the current end of the addon's buffered event
   * stream.  The caller must have flushed its own buffer first — a span's
   * extent is a position in that stream, so an unflushed buffer would place
   * the boundary in the past.  `metadataJson` is a `[[key, value], ...]`
   * array; order is part of the wire contract.  Returns the new span id.
   */
  spanOpen(
    handle: number,
    spanType: string,
    label: string,
    metadataJson: string,
  ): number;
  /** RS-M9: settle a span opened by `spanOpen`.  Idempotent. */
  spanClose(
    handle: number,
    spanId: number,
    status: number,
    metadataJson: string,
  ): void;
  /**
   * RS-M9: decode a recorded container's span stream to JSON through the
   * canonical Nim reader — the same decoder `ct print -f http` uses.
   */
  readSpanStream(containerPath: string, settled: boolean): string;
}

/** Options for starting a recording session. */
export interface StartRecordingOptions {
  /** The runtime instance to connect to. */
  runtime: CtRuntime;
  /** Path to the native addon (.node file). */
  addonPath: string;
  /** Output directory for traces. */
  outDir: string;
  /** Program name (e.g., "app.js"). */
  program: string;
  /** Program arguments. */
  args?: string[];
  /** When true, do NOT register process.on('exit') for auto flush+stop. */
  skipProcessHooks?: boolean;
  /**
   * P2.6: opt the writer into column-aware step encoding.  Defaults to
   * `true` (matches the spec's recommended default).  Pass `false` to
   * fall back to line-only steps; the trace will be smaller but the
   * column-aware decoder will surface `column = None` for every step.
   */
  columnAware?: boolean;
}

/** Handle returned by startRecording, used to control the recording. */
export interface RecordingSession {
  /** The numeric handle used by the native addon. */
  handle: number;
  /** The native addon instance. */
  addon: NativeAddon;
  /** Flush remaining events and finalize the trace. Returns the trace directory path. */
  stop(): string;
}

// ── Manifest types ──────────────────────────────────────────────────

export interface ManifestFunctionEntry {
  name: string;
  pathIndex: number;
  line: number;
  col: number;
  params?: string[];
}

export interface ManifestSiteEntry {
  kind: string;
  pathIndex: number;
  line: number;
  col: number;
  fnId?: number;
}

export interface TraceManifest {
  formatVersion: number;
  paths: string[];
  functions: ManifestFunctionEntry[];
  sites: ManifestSiteEntry[];
}

// ── CtRuntime interface ─────────────────────────────────────────────

export interface CtRuntime {
  init(manifestPath: string): void;
  /**
   * Record that execution reached the source position `siteId` names.
   *
   * @param siteId Manifest step-site id minted by the instrumenter.
   * @param locals M37: the values of the locals visible at this step,
   *   in the same order as the site's `vars` list in the manifest.
   *   Instrumented code passes a plain array literal of the live
   *   bindings; the names stay in the manifest so nothing but values
   *   crosses the boundary.  Omitted when the site captures nothing,
   *   which is also what pre-M37 instrumented code emits.
   * @param unavailable The number of the site's `vars` after `locals`
   *   that this step does not pass: a loop header passes only what its
   *   head can have changed. The recorder records each as
   *   `[not available]`.
   */
  step(siteId: number, locals?: readonly unknown[], unavailable?: number): void;
  enter(fnId: number, argsLike: IArguments): void;
  ret(fnId: number, value?: unknown): unknown;
  /**
   * Record that an exception left the call to `fnId`: the instrumenter
   * calls it from a `catch` around each function body, as
   * `throw __ct.unwind(fnId, e)`, so it returns `exception` unchanged.
   * The call's frame is closed like a return, before any step of the
   * handler that catches the exception, and records the exception
   * instead of a return value.
   */
  unwind(fnId: number, exception: unknown): unknown;
  /**
   * `Promise.resolve(value)` as it was when the runtime loaded: an async
   * generator's instrumented `return` turns its value into a promise with
   * it, once, so that a program that replaces `Promise.resolve` is not
   * changed.
   */
  resolve(value: unknown): Promise<unknown>;
  /**
   * M16a: synthetic assignment event.
   *
   * Called by instrumented code after every recognised
   * simple-assignment shape (`const b = a`, `x = expr`, parameter
   * binding).  The runtime resolves the manifest entry for
   * `siteId`, mints a `BindVariable` event the first time it sees
   * the target name in the current scope, then a stamped
   * `Assignment` event whose `RValue` is taken from the manifest
   * write-site metadata.  See the SWC visitor
   * (`packages/instrumenter/src/visitor.ts`,
   * `collectAssignmentSitesFromStatement`) for the shape set.
   *
   * No-op when the manifest entry is absent (e.g. when running an
   * un-instrumented program against a stale manifest).  Never
   * throws — the runtime is designed to be transparent to the host
   * program even when its bookkeeping is wrong.
   */
  write(siteId: number, value?: unknown): void;

  /**
   * M25 correlation marker — record that a value crossed a process
   * boundary at this point in the program.
   *
   * This is the user-facing half of cross-process debugging. CodeTracer
   * deliberately runs no protocol shims: it does not hook `fetch`, HTTP
   * servers, message queues, or any other transport. Instead the
   * program itself declares the crossing at the source location where
   * it happens, which is the only place that reliably knows *which*
   * identifier correlates the two sides.
   *
   * Both processes must record a marker with the same `boundary` and
   * the same `key` — pairing is string equality — and opposite
   * directions:
   *
   * ```js
   * // sender
   * __ct.markCorrelation("send", "order-flow", orderId);
   * await fetch("/api/orders", { body: JSON.stringify({ orderId, ... }) });
   *
   * // receiver, in the other process
   * __ct.markCorrelation("recv", "order-flow", body.orderId);
   * ```
   *
   * With both recordings loaded as one session, an origin query on a
   * value derived from the request can then walk backwards out of the
   * receiving process and continue inside the sender.
   *
   * Never throws: a failed marker must not take the host program down.
   *
   * @param direction `"send"` where the value leaves, `"recv"` where it arrives.
   * @param boundary Identifier shared by both sides of the crossing.
   * @param key Correlation key; stringified before it goes on the wire.
   * @param payload Optional human-readable label for the boundary hop.
   * @param showText Name of the binding the value came from on this side.
   *   A chain crossing this boundary resumes its walk on this name, so
   *   supplying it is what makes the history beyond the boundary
   *   reachable.
   */
  markCorrelation(
    direction: "send" | "recv",
    boundary: string,
    key: unknown,
    payload?: unknown,
    showText?: string,
  ): void;

  /**
   * Declare that this recording covers a distributed-trace span.
   *
   * The other half of cross-process debugging, and the one an
   * observability stack drives: a consumer holding an OTel
   * `(trace_id, span_id)` pair — from a Jaeger link, a Grafana data link,
   * a failing request's `traceparent` — can then decide whether this
   * recording covers that span with a single index lookup, instead of
   * downloading and decoding the trace to find out.
   *
   * ```js
   * const ctx = otelSpan.spanContext();
   * __ct.markSpanCoverage(ctx.traceId, ctx.spanId, wallNs, monoNs);
   * ```
   *
   * This is NOT a correlation marker and does not pair with anything: a
   * span has no send/recv sense and no pairing domain. Both kinds land in
   * the same `corrmark.ns` index under different kind discriminators.
   *
   * Never throws, and mints no step, exactly like {@link markCorrelation}.
   *
   * @param traceIdHex 32 hex characters, either case.
   * @param spanIdHex 16 hex characters, either case.
   * @param wallTimeUnixNs Wall-clock nanoseconds since the Unix epoch.
   *   Accepts a `bigint` or a decimal string as well as a `number`,
   *   because that count exceeds `Number.MAX_SAFE_INTEGER` — a plain
   *   `Date.now() * 1e6` has already lost its low digits by the time it
   *   gets here.
   * @param monotonicTimeNs Monotonic-clock nanoseconds, same accepted forms.
   */
  markSpanCoverage(
    traceIdHex: string,
    spanIdHex: string,
    wallTimeUnixNs: number | bigint | string,
    monotonicTimeNs: number | bigint | string,
  ): void;

  /**
   * Enable async context tracking.
   *
   * Once enabled, the runtime will automatically emit ThreadStart and
   * ThreadSwitch events when execution moves between async contexts
   * (e.g., across await boundaries, setTimeout callbacks).
   */
  enableAsyncTracking(): void;

  /**
   * Disable async context tracking.
   */
  disableAsyncTracking(): void;

  /**
   * RS-M9: open a web-request span at this instant of the recording.
   *
   * Called by framework middleware (see `@codetracer/express`), never by
   * instrumented user code.  Returns the span id to pass to
   * `webRequestStop`, or 0 when no recording is active — in which case
   * `webRequestStop` is a no-op, so middleware can stay installed
   * unconditionally.
   *
   * Before the boundary is taken this checks the async context, so the exec
   * stream records which context (== container thread) the request entered
   * on, and flushes the event buffer, so the span's mark really is "the end
   * of everything recorded so far".
   */
  webRequestStart(label: string, metadata: SpanMetadata): number;

  /** RS-M9: settle a span opened by `webRequestStart`.  A 0 id is a no-op. */
  webRequestStop(
    spanId: number,
    status: SpanStatus,
    metadata: SpanMetadata,
  ): void;

  /**
   * Install (or clear, with `null`) the sink span boundaries are forwarded
   * to.  `startRecording` installs one backed by the native addon.
   */
  attachSpanSink(sink: SpanSink | null): void;

  // ── testing / inspection helpers ──
  /** The underlying event buffer (exposed for testing). */
  readonly buffer: EventBuffer;
  /** The loaded manifest, or null if init() has not been called yet. */
  readonly manifest: TraceManifest | null;
  /** The resolved configuration. */
  readonly config: RuntimeConfig;
  /** Whether the runtime has been initialized. */
  readonly initialized: boolean;
  /** The async context tracker (exposed for testing). */
  readonly asyncTracker: AsyncContextTracker;
  /** Manually flush remaining buffered events. */
  flush(): void;
}

// ── Factory ─────────────────────────────────────────────────────────

export interface CreateRuntimeOptions {
  /** Override buffer capacity (default 4096). */
  bufferCapacity?: number;
  /** Override flush callback (default: store in flushedBatches). */
  onFlush?: FlushCallback;
  /**
   * When true, the runtime will NOT register process.on('exit') etc.
   * Useful for unit tests that create many runtimes.
   */
  skipProcessHooks?: boolean;
}

/**
 * Create a new CtRuntime instance.
 *
 * Typically called once at startup; the returned object is the `__ct` global.
 */
export function createRuntime(opts: CreateRuntimeOptions = {}): CtRuntime {
  const config = readConfig();
  const buffer = new EventBuffer(opts.bufferCapacity ?? 4096);
  // Resolved once per runtime: the budget must not change between steps
  // or the same binding would encode to different shapes over time.
  const stepLocalsMaxSize = readStepLocalsMaxSize();
  const stepLocalsMaxNodes = readStepLocalsMaxNodes();

  if (opts.onFlush) {
    buffer.onFlush = opts.onFlush;
  }

  let manifest: TraceManifest | null = null;
  let initialized = false;

  const asyncTracker = new AsyncContextTracker();

  /** Where web-request span boundaries go once a recording is active. */
  let spanSink: SpanSink | null = null;

  // ── Disabled mode ───────────────────────────────────────────────
  if (config.disabled) {
    const noop: CtRuntime = {
      init(_manifestPath: string): void {},
      step(
        _siteId: number,
        _locals?: readonly unknown[],
        _unavailable?: number,
      ): void {},
      enter(_fnId: number, _argsLike: IArguments): void {},
      ret(_fnId: number, value?: unknown): unknown {
        return value;
      },
      unwind(_fnId: number, exception: unknown): unknown {
        return exception;
      },
      resolve(value: unknown): Promise<unknown> {
        return promiseResolve(value);
      },
      write(_siteId: number, _value?: unknown): void {},
      markCorrelation(
        _direction: "send" | "recv",
        _boundary: string,
        _key: unknown,
        _payload?: unknown,
        _showText?: string,
      ): void {},
      markSpanCoverage(
        _traceIdHex: string,
        _spanIdHex: string,
        _wallTimeUnixNs: number | bigint | string,
        _monotonicTimeNs: number | bigint | string,
      ): void {},
      enableAsyncTracking(): void {},
      disableAsyncTracking(): void {},
      webRequestStart(_label: string, _metadata: SpanMetadata): number {
        return 0;
      },
      webRequestStop(
        _spanId: number,
        _status: SpanStatus,
        _metadata: SpanMetadata,
      ): void {},
      attachSpanSink(_sink: SpanSink | null): void {},
      get buffer() {
        return buffer;
      },
      get manifest() {
        return null;
      },
      get config() {
        return config;
      },
      get initialized() {
        return false;
      },
      get asyncTracker() {
        return asyncTracker;
      },
      flush(): void {},
    };
    return noop;
  }

  // ── Active runtime ──────────────────────────────────────────────

  function flush(): void {
    buffer.flush();
  }

  const runtime: CtRuntime = {
    init(manifestPath: string): void {
      if (initialized) return;
      initialized = true;

      // Load the manifest from disk.
      const resolved = path.resolve(manifestPath);
      const raw = fs.readFileSync(resolved, "utf-8");
      manifest = JSON.parse(raw) as TraceManifest;
    },

    step(
      siteId: number,
      locals?: readonly unknown[],
      unavailable?: number,
    ): void {
      try {
        asyncTracker.checkContext(buffer);
        // M37: attach the frame's visible locals so the trace answers
        // "what is in scope here" at every step, not only at the steps
        // that happen to write a binding.  The node budget bounds what one
        // step can cost, whatever object graph its locals hold.
        const encodesBefore = negativeZeroEncodes;
        let encoded: EncodedValue[] | undefined;
        if (locals !== undefined && locals.length > 0) {
          encoded = encodeStepLocals(
            locals,
            stepLocalsMaxSize,
            stepLocalsMaxNodes,
          );
        }
        armIfEncodedNegativeZero(encodesBefore);
        if (typeof unavailable === "number" && unavailable > 0) {
          // One count, not a value each: the recorder writes the markers.
          buffer.push(EVENT_STEP, siteId, {
            value: { locals: encoded ?? [], unavailable },
          });
        } else {
          buffer.push(
            EVENT_STEP,
            siteId,
            encoded === undefined ? undefined : { value: { locals: encoded } },
          );
        }
      } catch {
        // Never crash the user's program
      }
    },

    enter(fnId: number, argsLike: IArguments): void {
      try {
        asyncTracker.checkContext(buffer);
        // Capture argument values in the side channel
        const encodesBefore = negativeZeroEncodes;
        const encodedArgs: EncodedValue[] = [];
        for (let i = 0; i < argsLike.length; i++) {
          encodedArgs.push(encodeValue(argsLike[i]));
        }
        armIfEncodedNegativeZero(encodesBefore);
        buffer.push(EVENT_ENTER, fnId, { value: { args: encodedArgs } });
      } catch {
        // Never crash the user's program
      }
    },

    ret(fnId: number, value?: unknown): unknown {
      try {
        asyncTracker.checkContext(buffer);
        // Capture return value in the side channel
        const encodesBefore = negativeZeroEncodes;
        const returnValue = encodeValue(value);
        armIfEncodedNegativeZero(encodesBefore);
        buffer.push(EVENT_RET, fnId, { value: { returnValue } });
      } catch {
        // Never crash the user's program
      }
      return value;
    },

    unwind(fnId: number, exception: unknown): unknown {
      try {
        asyncTracker.checkContext(buffer);
        // A `ret` event, so the frame closes even where the exception
        // field is not understood; the field makes it an exceptional exit.
        const encodesBefore = negativeZeroEncodes;
        const encodedException = encodeValue(exception);
        armIfEncodedNegativeZero(encodesBefore);
        buffer.push(EVENT_RET, fnId, {
          value: { exception: encodedException },
        });
      } catch {
        // Never crash the user's program
      }
      return exception;
    },
    resolve(value: unknown): Promise<unknown> {
      return promiseResolve(value);
    },

    write(siteId: number, value?: unknown): void {
      // M16a: emit an EVENT_ASSIGNMENT for the site.  The native
      // addon resolves the manifest write-site entry for `siteId`
      // and lowers it into a `BindVariable + Assignment` pair on the
      // trace stream.  We do not attempt to read the live binding
      // here — the M14 spec carries the RValue description on the
      // Assignment event, and the corresponding `Value` event for
      // the target name is emitted independently by the existing
      // step-level value-snapshot pass.
      try {
        asyncTracker.checkContext(buffer);
        const encodesBefore = negativeZeroEncodes;
        const assignmentValue = encodeValue(value);
        armIfEncodedNegativeZero(encodesBefore);
        buffer.push(EVENT_ASSIGNMENT, siteId, { value: { assignmentValue } });
      } catch {
        // Never crash the user's program
      }
    },

    markCorrelation(
      direction: "send" | "recv",
      boundary: string,
      key: unknown,
      payload?: unknown,
      showText?: string,
    ): void {
      try {
        asyncTracker.checkContext(buffer);
        // The marker carries no site id of its own: its source position
        // comes from the enclosing step, which is exactly the line the
        // user wrote the call on. The native addon writes it as a
        // tracepoint Event, and the trace reader attributes that event
        // to the most recent Step — so the marker lands on the crossing
        // line without the instrumenter needing to mint a site for it.
        buffer.push(EVENT_MARKER, 0, {
          marker: {
            kind: "correlation",
            direction,
            boundary,
            key: stringifyCorrelationKey(key),
            payload:
              payload === undefined
                ? undefined
                : stringifyCorrelationKey(payload),
            showText,
          },
        });
      } catch {
        // Never crash the user's program
      }
    },

    markSpanCoverage(
      traceIdHex: string,
      spanIdHex: string,
      wallTimeUnixNs: number | bigint | string,
      monotonicTimeNs: number | bigint | string,
    ): void {
      try {
        asyncTracker.checkContext(buffer);
        // Like a correlation marker this carries no site id and mints no
        // step: it is a fact about the whole recording, and inserting an
        // exec-stream event no user code executed would shift every
        // later step index — which is what spans' start_step / end_step
        // are measured in.
        buffer.push(EVENT_MARKER, 0, {
          marker: {
            kind: "spanCoverage",
            traceId: String(traceIdHex),
            spanId: String(spanIdHex),
            wallTimeUnixNs: stringifyNanoTimestamp(wallTimeUnixNs),
            monotonicTimeNs: stringifyNanoTimestamp(monotonicTimeNs),
          },
        });
      } catch {
        // Never crash the user's program
      }
    },

    enableAsyncTracking(): void {
      asyncTracker.enable(buffer);
    },

    disableAsyncTracking(): void {
      asyncTracker.disable();
    },

    webRequestStart(label: string, metadata: SpanMetadata): number {
      if (!spanSink) return 0;
      try {
        // Record the async context the request entered on BEFORE the mark is
        // taken; otherwise the span binds to whichever context the last
        // instrumented event happened to run on, and the contiguity bit is
        // then measured against the wrong thread.
        asyncTracker.checkContext(buffer);
        flush();
        return spanSink.open("web-request", label, metadata);
      } catch {
        // A recorder failure must never change how a server answers.
        return 0;
      }
    },

    webRequestStop(
      spanId: number,
      status: SpanStatus,
      metadata: SpanMetadata,
    ): void {
      if (!spanSink || !spanId) return;
      try {
        asyncTracker.checkContext(buffer);
        flush();
        spanSink.close(spanId, status, metadata);
      } catch {
        // As above.
      }
    },

    attachSpanSink(sink: SpanSink | null): void {
      spanSink = sink;
    },

    get buffer() {
      return buffer;
    },
    get manifest() {
      return manifest;
    },
    get config() {
      return config;
    },
    get initialized() {
      return initialized;
    },
    get asyncTracker() {
      return asyncTracker;
    },

    flush,
  };

  // ── Lifecycle hooks ─────────────────────────────────────────────
  if (!opts.skipProcessHooks) {
    process.on("exit", () => {
      flush();
    });

    // Flush as soon as an uncaught exception is reported, and so a promise
    // rejection nothing handles (by default Node raises it as one): the
    // program's own handler may keep it running, or end the process without
    // the exit listeners. Only as a monitor, which observes the exception
    // without handling it, so that the crash stays Node's: its exit status,
    // its report and the exit listeners it runs (where the hook above
    // flushes again and `startRecording` finalises the trace). An
    // `uncaughtException` listener would handle the exception instead
    // (re-throwing from one ends the process with status 7, skipping the
    // exit listeners and every later listener, another runtime's or the
    // program's own), and under the default `--unhandled-rejections=throw`
    // an `unhandledRejection` listener makes Node take the rejection as
    // handled, so that it neither reports it nor exits.
    //
    // The trade-off: where an unhandled rejection does not end the process
    // (`--unhandled-rejections=warn`, `warn-with-error-code` or `none`, or a
    // program that handles rejections itself), nothing flushes the moment
    // one is reported; the buffer still flushes when it fills up and at
    // exit. No listener can keep that flush without becoming the
    // rejection's handler, which under the default mode would change how
    // the program ends.
    //   https://nodejs.org/api/process.html#event-uncaughtexceptionmonitor
    //   https://nodejs.org/api/cli.html#--unhandled-rejectionsmode
    //   https://nodejs.org/api/process.html#exit-codes
    process.on("uncaughtExceptionMonitor", () => {
      try {
        flush();
      } catch {
        // A monitor runs inside Node's fatal-exception handler, where
        // anything thrown replaces the program's own report and status.
      }
    });
  }

  return runtime;
}

// ── Recording integration ───────────────────────────────────────────

/**
 * Load the native addon from the given path.
 *
 * Uses createRequire to load the .node file as a CommonJS module,
 * which is how napi-rs addons are loaded.
 *
 * Returns null if the addon fails to load (graceful degradation).
 */
export function loadNativeAddon(addonPath: string): NativeAddon | null {
  try {
    const resolved = path.resolve(addonPath);
    return _require(resolved) as NativeAddon;
  } catch (err) {
    process.stderr.write(
      `[codetracer] Warning: failed to load native addon from '${addonPath}': ${err}\n`,
    );
    return null;
  }
}

/**
 * Start a recording session.
 *
 * This connects a CtRuntime to the Rust trace writer via the native addon:
 *   1. Loads the native addon
 *   2. Calls startRecording on it with the manifest
 *   3. Sets up the buffer's onFlush callback to forward events to appendEvents
 *   4. Optionally registers process exit hooks to auto-stop
 *
 * The runtime must already be initialized (init() called) so the manifest
 * is available.
 */
export function startRecording(
  opts: StartRecordingOptions,
): RecordingSession | null {
  const {
    runtime,
    addonPath,
    outDir,
    program,
    args = [],
    skipProcessHooks = false,
    columnAware = true,
  } = opts;

  if (!runtime.manifest) {
    throw new Error(
      "Runtime must be initialized (call runtime.init(manifestPath)) before startRecording",
    );
  }

  // Load the native addon — returns null on failure (graceful degradation)
  const addonOrNull = loadNativeAddon(addonPath);
  if (!addonOrNull) {
    process.stderr.write(
      "[codetracer] Warning: recording disabled — native addon failed to load. Program will run normally.\n",
    );
    return null;
  }
  const addon: NativeAddon = addonOrNull;

  // Serialize the manifest to JSON for the Rust side
  const manifestJson = JSON.stringify(runtime.manifest);

  let handle: number;
  try {
    // Start recording on the Rust side
    handle = addon.startRecording({
      outDir,
      program,
      args,
      manifestJson,
      columnAware,
    });
  } catch (err) {
    process.stderr.write(
      `[codetracer] Warning: failed to start recording: ${err}\n`,
    );
    return null;
  }

  let stopped = false;

  // Wire the buffer's onFlush callback to forward batches to the addon.
  // The -0 flag stays set while both side channels are serialized, then
  // cleared whether or not the addon took the batch, so the next batch is
  // not stuck paying for the replacer.
  runtime.buffer.onFlush = (batch: EventBatch) => {
    try {
      if (!stopped) {
        try {
          const valuesJson =
            batch.values.length > 0 ? stringifyBatchJson(batch.values) : "[]";
          const writesJson =
            batch.writes.length > 0 ? stringifyBatchJson(batch.writes) : "[]";
          const markersJson =
            batch.markers.length > 0 ? JSON.stringify(batch.markers) : "[]";
          addon.appendEvents(
            handle,
            batch.eventKinds,
            batch.ids,
            valuesJson,
            writesJson,
            markersJson,
          );
        } catch (err) {
          process.stderr.write(
            `[codetracer] Warning: failed to append events: ${err}\n`,
          );
        }
      }
    } finally {
      batchHasNegativeZero = false;
    }
  };

  // RS-M9: forward web-request span boundaries into the container's span
  // stream.  Installed before async tracking is enabled so a middleware that
  // opens a span in the very first tick still lands.
  runtime.attachSpanSink({
    open(spanType: string, label: string, metadata: SpanMetadata): number {
      if (stopped) return 0;
      return addon.spanOpen(handle, spanType, label, JSON.stringify(metadata));
    },
    close(spanId: number, status: SpanStatus, metadata: SpanMetadata): void {
      if (stopped) return;
      addon.spanClose(handle, spanId, status, JSON.stringify(metadata));
    },
  });

  // Enable async context tracking for the recording session
  runtime.enableAsyncTracking();

  // Install console capture to record Write events
  installConsoleCapture((kind: string, content: string) => {
    try {
      runtime.buffer.push(EVENT_WRITE, 0, { write: { kind, content } });
    } catch {
      // Never let capture errors affect the program
    }
  });

  function stop(): string {
    if (stopped) {
      throw new Error("Recording session already stopped");
    }

    // Remove console capture and disable async tracking before flushing
    removeConsoleCapture();
    runtime.disableAsyncTracking();
    runtime.attachSpanSink(null);

    // Flush any remaining buffered events first (while onFlush is still active)
    runtime.flush();

    // Mark as stopped after flushing so the onFlush callback runs
    stopped = true;

    // Finalize the trace on the Rust side
    try {
      return addon.flushAndStop(handle);
    } catch (err) {
      process.stderr.write(
        `[codetracer] Warning: failed to finalize trace: ${err}\n`,
      );
      return "";
    }
  }

  // Register process exit hooks to auto-stop. Node runs exit listeners when
  // a crash (an uncaught exception, or an unhandled rejection it raises as
  // one) ends the process too, which is why the runtime's crash hook only
  // observes (`createRuntime`): a hook that re-threw would skip them, and a
  // program that dies would lose its trace.
  if (!skipProcessHooks) {
    process.on("exit", () => {
      if (!stopped) {
        try {
          stop();
        } catch {
          // Never crash on exit
        }
      }
    });
  }

  return { handle, addon, stop };
}
