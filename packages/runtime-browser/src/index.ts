/**
 * `@codetracer/runtime-browser` — browser-side CodeTracer runtime.
 *
 * Mirrors `@codetracer/runtime`'s `__ct.step/enter/ret/write` surface but
 * targets a *browser* environment. Instead of buffering to a Rust N-API
 * addon (which requires Node) it produces a **newline-delimited JSON event
 * stream** and ships it over WebSocket to the recording daemon's receiver
 * (`session-manager record-web`).
 *
 * The wire format and its policy:
 *
 *   * One event per line, JSON-encoded.
 *   * Event variants mirror `TraceLowLevelEvent`
 *     (`Step`, `Call`, `Return`, `Assignment`, `Value`, …), the event enum
 *     of the codetracer-trace-format crates
 *     (https://github.com/metacraft-labs/codetracer-trace-format).
 *   * **No protocol shims.** The browser recorder never intercepts
 *     `fetch` / `XMLHttpRequest` / `WebSocket` / `window.postMessage`.
 *     Cross-process correlation rides on the user-placed marker
 *     mechanism (`ct.mark_correlation_send(...)` / `mark_correlation_recv(...)`)
 *     emitted as a regular tracepoint event through the same JSON stream.
 *
 * The transport URL defaults to `ws://localhost:<port>/ct-stream` and is
 * configurable via either `window.__codetracer_endpoint` (set before the
 * instrumented bundle loads) or via the bundler-plugin options that wire a
 * `<script>` injection.
 */

/**
 * `Promise.resolve`, bound to `Promise`, as it was when this module loaded,
 * for `resolve` (an async generator's instrumented `return`): a program
 * that replaces `Promise`, `Promise.resolve` or `Function.prototype.call`
 * afterwards does not change what that uses.
 */
const promiseResolve: (value: unknown) => Promise<unknown> =
  Promise.resolve.bind(Promise);

// ── JSON event vocabulary ───────────────────────────────────────────────
//
// These shapes mirror the canonical `TraceLowLevelEvent` enum of the
// codetracer-trace-format crates. We send the JSON
// representation on the wire (one event per line); the daemon translates
// to the CTFS split-binary / CBOR-Zstd encoding before persisting.

export type EncodedValue = {
  /** Mirrors `ValueRecord` — primitive or compound rendering. */
  value: unknown;
  /** `TypeKind` tag from the trace-format spec. */
  typeKind: string;
};

/** `Path` interning event — declares a new source path. */
export interface PathEvent {
  kind: "Path";
  pathId: number;
  path: string;
}

/** `Step` event — execution reached the given site. */
export interface StepEvent {
  kind: "Step";
  siteId: number;
}

/** `Call` event — entered a function with the given args. */
export interface CallEvent {
  kind: "Call";
  fnId: number;
  args: EncodedValue[];
}

/** `Return` event — returned from a function with the given value. */
export interface ReturnEvent {
  kind: "Return";
  fnId: number;
  returnValue: EncodedValue;
}

/**
 * `Assignment` event — synthetic M16a event for a recognised
 * simple-assignment shape.  The daemon resolves the manifest write-site
 * entry for `siteId` and lowers into `BindVariable + Assignment`.
 */
export interface AssignmentEvent {
  kind: "Assignment";
  siteId: number;
  /**
   * The assigned value.
   *
   * Carrying it is what gives a browser recording *variables* rather
   * than just positions. Without it the trace records that a line ran
   * but not what it produced, so nothing downstream that reasons about
   * values — the state pane, and any origin query — has anything to
   * work with.
   */
  value?: EncodedValue;
}

/** `Value` event — full value snapshot for a variable. */
export interface ValueEvent {
  kind: "Value";
  name: string;
  value: EncodedValue;
}

/** `Write` event — I/O capture (`console.log` etc.). */
export interface WriteEvent {
  kind: "Write";
  channel: "stdout" | "stderr";
  content: string;
}

/**
 * `CorrelationMarker` event — M25 user-placed cross-process correlation
 * marker.  No protocol-specific shim runs; the user's instrumented code
 * calls `__ct.markCorrelation(...)` explicitly at the source location
 * where the value crosses a boundary.
 */
export interface CorrelationMarkerEvent {
  kind: "CorrelationMarker";
  /**
   * Name of the binding the value came from on this side of the
   * boundary. A cross-process origin chain resumes its walk on this
   * name in the sending recording, so omitting it leaves the boundary
   * visible but its history unreachable.
   */
  showText?: string;
  direction: "send" | "recv";
  /** Boundary identifier (e.g. `"outbound"`, `"http-in"`). */
  boundary: string;
  /** Match key used to pair a send / recv across recorders. */
  key: unknown;
  /** Optional payload alongside the key (carried through verbatim). */
  payload?: unknown;
}

/** `Manifest` event — sent once at session start to ship the manifest. */
export interface ManifestEvent {
  kind: "Manifest";
  manifest: unknown;
}

/** `SessionStart` event — sent once before any payload event. */
export interface SessionStartEvent {
  kind: "SessionStart";
  program: string;
  args: string[];
}

/** `SessionEnd` event — sent when the page tears down / explicit flush. */
export interface SessionEndEvent {
  kind: "SessionEnd";
}

export type BrowserEvent =
  | PathEvent
  | StepEvent
  | CallEvent
  | ReturnEvent
  | AssignmentEvent
  | ValueEvent
  | WriteEvent
  | CorrelationMarkerEvent
  | ManifestEvent
  | SessionStartEvent
  | SessionEndEvent;

// ── Captured originals ──────────────────────────────────────────────────
//
// A page recorded at the boundary (CodeTracer's JS-Boundary-Recording
// specification, §6 and §8) has its `setTimeout`, `WebSocket` and clocks
// patched by the boundary shim, which logs every timer the page registers and
// every socket it opens. The runtime's own flush timer and daemon socket are
// not the page's: if they went through the patched globals they would appear
// in the recorded task order, and a replay of the instrumented build would
// diverge from the uninstrumented recording on the first flush. So the
// runtime uses the functions as they were before any patching:
//
//   1. the originals the replay runner publishes (`__ctReplay.originals`);
//   2. else the originals the boundary shim published when it installed
//      (`__ctBoundaryShim.originals`) — the shim is the first script of the
//      page, so it captured them before anything else could patch them;
//   3. else the globals as they were when this module was evaluated.

/** The platform functions the runtime calls, captured before any patching. */
export interface RuntimeOriginals {
  setTimeout: typeof setTimeout;
  clearTimeout: typeof clearTimeout;
  WebSocket: (new (url: string) => unknown) | undefined;
  dateNow: () => number;
  performanceNow: (() => number) | undefined;
  /**
   * `Document.prototype.visibilityState`'s accessor, read when the page is
   * hidden to flush: in a replayed page the shim answers the page's reads
   * of it from the log, and the runtime's own read is none of them.
   */
  visibilityState: { descriptor: PropertyDescriptor } | undefined;
}

type PublishedOriginals = Partial<RuntimeOriginals> | undefined;

function globalOriginals(): RuntimeOriginals {
  const g = globalThis as {
    WebSocket?: new (url: string) => unknown;
    performance?: { now?: () => number };
    Document?: { prototype: Document };
  };
  const visibility =
    g.Document === undefined
      ? undefined
      : Object.getOwnPropertyDescriptor(
          g.Document.prototype,
          "visibilityState",
        );
  return {
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    WebSocket: g.WebSocket,
    dateNow: Date.now,
    performanceNow: g.performance?.now,
    visibilityState:
      visibility?.get === undefined ? undefined : { descriptor: visibility },
  };
}

const MODULE_ORIGINALS: RuntimeOriginals = globalOriginals();

/**
 * The originals the runtime uses (see the lookup order above). Each entry
 * falls back separately, so a publisher that captured only some of them
 * still wins for those.
 */
export function resolveOriginals(): RuntimeOriginals {
  const g = globalThis as {
    __ctReplay?: { originals?: PublishedOriginals };
    __ctBoundaryShim?: { originals?: PublishedOriginals };
  };
  const published = g.__ctReplay?.originals ?? g.__ctBoundaryShim?.originals;
  return {
    setTimeout: published?.setTimeout ?? MODULE_ORIGINALS.setTimeout,
    clearTimeout: published?.clearTimeout ?? MODULE_ORIGINALS.clearTimeout,
    WebSocket: published?.WebSocket ?? MODULE_ORIGINALS.WebSocket,
    dateNow: published?.dateNow ?? MODULE_ORIGINALS.dateNow,
    performanceNow:
      published?.performanceNow ?? MODULE_ORIGINALS.performanceNow,
    visibilityState:
      published?.visibilityState ?? MODULE_ORIGINALS.visibilityState,
  };
}

// ── Transport ────────────────────────────────────────────────────────────

/**
 * Minimal subset of the WHATWG `WebSocket` interface we depend on.
 *
 * Exposed as an interface so tests can swap in a fake transport without
 * pulling in a real `WebSocket` polyfill (`ws` is Node-only; jsdom does
 * not ship a `WebSocket`).
 */
export interface BrowserTransport {
  send(payload: string): void;
  close(): void;
  readyState: number;
}

/** Factory that constructs the transport given an endpoint URL. */
export type TransportFactory = (url: string) => BrowserTransport;

/**
 * Default transport factory — uses the WHATWG `WebSocket` constructor as it
 * was before any patching ({@link resolveOriginals}), so a boundary shim on
 * the page does not log the daemon socket as one the page opened.
 *
 * Bundler-plugin / test environments can override this so the runtime
 * never references the `WebSocket` symbol at module-evaluation time
 * (avoids `ReferenceError` in non-browser smoke tests).
 */
export const defaultWebSocketFactory: TransportFactory = (url) => {
  const Ctor = resolveOriginals().WebSocket;
  if (!Ctor) {
    throw new Error(
      "WebSocket is not available in this environment; provide a custom transportFactory",
    );
  }
  return new Ctor(url) as unknown as BrowserTransport;
};

// ── Runtime options ──────────────────────────────────────────────────────

export interface BrowserRuntimeOptions {
  /**
   * WebSocket endpoint URL.  Defaults to
   * `ws://localhost:9230/ct-stream` (matching the M26 daemon-receiver
   * default port; configurable via the bundler-plugin options).
   *
   * The runtime also consults `window.__codetracer_endpoint` at construction
   * time so a static deployment can be re-pointed without rebuilding.
   */
  endpoint?: string;
  /**
   * Maximum number of events to buffer before flushing to the transport.
   * Defaults to {@link DEFAULT_FLUSH_THRESHOLD}; see the note there for
   * why the count alone is not the whole policy.
   */
  flushThreshold?: number;
  /**
   * Maximum time, in milliseconds, that an event may sit in the buffer
   * before it is shipped regardless of how full the buffer is.
   *
   * Defaults to {@link DEFAULT_FLUSH_INTERVAL_MS}. Set to `0` to disable
   * the time-based flush and go back to a purely count-based policy.
   */
  flushIntervalMs?: number;
  /**
   * Override the WebSocket factory (mostly for tests).  When provided,
   * the runtime never touches the global `WebSocket` symbol.
   */
  transportFactory?: TransportFactory;
  /**
   * When true, the runtime starts disabled — every method is a no-op.
   * Equivalent to the `CODETRACER_JS_RECORDER_DISABLED` env var on the
   * Node path.
   */
  disabled?: boolean;
  /**
   * The trace manifest, shipped to the daemon at session start.
   * Mirrors the Node runtime's `init(manifestPath)` step — the browser
   * cannot read the filesystem, so the manifest is bundled as a JSON
   * object alongside the instrumented code.
   */
  manifest?: unknown;
  /**
   * Program identifier reported alongside the `SessionStart` event.
   * Defaults to the page's `document.title` if available, else `"browser"`.
   */
  program?: string;
  /** Program args reported alongside the `SessionStart` event. */
  args?: string[];
}

const DEFAULT_ENDPOINT = "ws://localhost:9230/ct-stream";

// ── Flush policy ────────────────────────────────────────────────────────
//
// Two bounds, and the buffer drains at whichever is reached first. Both
// numbers are here rather than inline because the trade-off between them is
// the whole design and the count alone had no rationale recorded against it.
//
// The cost being traded is a WebSocket frame per event against a recording
// that only exists once the page has ended. The second must not happen: a
// replaying consumer derives snapshots from this stream *while the page runs*,
// so a recording delivered in one batch at `stop()` leaves it nothing to work
// on until the page is gone, however promptly everything downstream works. A count-only policy does exactly that for any page
// producing fewer events than the threshold — which is most short pages, and
// every fixture in this repo.
//
// `DEFAULT_FLUSH_THRESHOLD` bounds the *memory* a burst can occupy and amortises
// the per-frame overhead over a batch. 256 events is a few tens of kilobytes of
// JSON, and it is what a hot loop is governed by.
//
// `DEFAULT_FLUSH_INTERVAL_MS` bounds the *latency* an event can suffer. It is
// deliberately not "small": the interval caps timer-driven frames at
// 1000/interval per second no matter how fast events arrive, so the policy's
// cost is a constant rather than something proportional to the workload. At
// 50ms that is 20 frames/second, and any page producing more than
// 256/0.05 = 5120 events per second hits the count threshold first and never
// arms the timer at all — a hot loop pays nothing. Below that rate the page is
// human-scale, where 50ms is under the ~100ms at which a person perceives a
// reaction as immediate, so a consumer acting on the stream acts *during* the
// interaction rather than after the page.
const DEFAULT_FLUSH_THRESHOLD = 256;
const DEFAULT_FLUSH_INTERVAL_MS = 50;

/** Resolve the effective endpoint URL per the §14.4 lookup order. */
export function resolveEndpoint(
  optsEndpoint: string | undefined,
  globalRef?: { __codetracer_endpoint?: string },
): string {
  if (optsEndpoint) return optsEndpoint;
  const fromGlobal =
    globalRef?.__codetracer_endpoint ??
    (typeof globalThis !== "undefined"
      ? (globalThis as { __codetracer_endpoint?: string }).__codetracer_endpoint
      : undefined);
  if (fromGlobal) return fromGlobal;
  return DEFAULT_ENDPOINT;
}

/**
 * Resolve the effective instrumentation manifest.
 *
 * Lookup order mirrors {@link resolveEndpoint}: an explicit option wins,
 * otherwise the `window.__codetracer_manifest` global the bundler plugin
 * bakes into the page.  Returning `undefined` is normal and simply means
 * the recording will carry opaque site ids instead of source locations.
 *
 * Having this here rather than in every app's bootstrap is what keeps
 * `createBrowserRuntime()` a zero-argument call for the common case.
 */
export function resolveManifest(
  optsManifest: unknown,
  globalRef?: { __codetracer_manifest?: unknown },
): unknown {
  if (optsManifest != null) return optsManifest;
  const fromGlobal =
    globalRef?.__codetracer_manifest ??
    (typeof globalThis !== "undefined"
      ? (globalThis as { __codetracer_manifest?: unknown })
          .__codetracer_manifest
      : undefined);
  return fromGlobal ?? undefined;
}

// ── Value encoding ───────────────────────────────────────────────────────
//
// We re-use the same encoding rules as `@codetracer/runtime` (depth-limited,
// circular-reference-safe).  Duplicated here so the browser bundle does
// not have to pull in the Node runtime (which has `node:fs` imports at
// module top-level).

const MAX_STRING_LENGTH = 1000;
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_SIZE = 100;

export interface EncodeValueOptions {
  maxDepth?: number;
  maxSize?: number;
}

export function encodeValue(
  value: unknown,
  options?: EncodeValueOptions,
): EncodedValue {
  const maxDepth = options?.maxDepth ?? DEFAULT_MAX_DEPTH;
  const maxSize = options?.maxSize ?? DEFAULT_MAX_SIZE;
  const seen = new WeakSet<object>();
  return encodeInner(value, 0, maxDepth, maxSize, seen);
}

function encodeInner(
  value: unknown,
  depth: number,
  maxDepth: number,
  maxSize: number,
  seen: WeakSet<object>,
): EncodedValue {
  try {
    if (value === undefined || value === null) {
      return { value: null, typeKind: "None" };
    }
    switch (typeof value) {
      case "boolean":
        return { value, typeKind: "Bool" };
      case "number":
        if (Number.isNaN(value)) return { value: "NaN", typeKind: "Raw" };
        if (!Number.isFinite(value)) {
          return {
            value: value > 0 ? "Infinity" : "-Infinity",
            typeKind: "Raw",
          };
        }
        // `numberTypeKind()` in packages/runtime/src/runtime.ts: an `Int`
        // only when a safe integer and not -0 (an `Int` has no negative
        // zero, and past 2^53 an integer is no longer exact); every other
        // finite number is a `Float`.
        return {
          value,
          typeKind:
            Number.isSafeInteger(value) && !Object.is(value, -0)
              ? "Int"
              : "Float",
        };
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
          value: asText((value as { name?: string }).name || "anonymous"),
          typeKind: "FunctionKind",
        };
      case "object":
        return encodeObject(value as object, depth, maxDepth, maxSize, seen);
      default:
        return { value: typeof value, typeKind: "Raw" };
    }
  } catch {
    return { value: "[encoding error]", typeKind: "Raw" };
  }
}

/**
 * A function's name or an error's message as text. A program may set either
 * to anything; a BigInt or a cyclic object there would make `JSON.stringify`
 * throw and cost the queue of messages this value is sent with. An object is
 * not turned into text, which could run the program's own `toString`.
 */
function asText(text: unknown): string {
  if (typeof text === "string") return text;
  if (typeof text === "function") return "[function]";
  return typeof text === "object" && text !== null ? "[object]" : String(text);
}

function encodeObject(
  obj: object,
  depth: number,
  maxDepth: number,
  maxSize: number,
  seen: WeakSet<object>,
): EncodedValue {
  if (seen.has(obj)) return { value: "[circular]", typeKind: "Raw" };
  if (depth >= maxDepth) return { value: "[depth limit]", typeKind: "Raw" };
  seen.add(obj);
  try {
    if (obj instanceof Date) {
      return { value: obj.toISOString(), typeKind: "Raw" };
    }
    if (obj instanceof RegExp) {
      return { value: obj.toString(), typeKind: "Raw" };
    }
    if (obj instanceof Error) {
      return { value: asText(obj.message), typeKind: "Error" };
    }
    if (Array.isArray(obj)) {
      const total = obj.length;
      const limit = Math.min(total, maxSize);
      const elements: EncodedValue[] = [];
      for (let i = 0; i < limit; i++) {
        elements.push(encodeInner(obj[i], depth + 1, maxDepth, maxSize, seen));
      }
      if (total > maxSize) {
        elements.push({
          value: `[... ${total - maxSize} more]`,
          typeKind: "Raw",
        });
      }
      return { value: elements, typeKind: "Seq" };
    }
    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return { value: "[object]", typeKind: "Raw" };
    }
    const total = keys.length;
    const limit = Math.min(total, maxSize);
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
        value: encodeInner(val, depth + 1, maxDepth, maxSize, seen),
      });
    }
    if (total > maxSize) {
      fields.push({
        name: `[... ${total - maxSize} more]`,
        value: { value: null, typeKind: "None" },
      });
    }
    return { value: { fields }, typeKind: "Struct" };
  } finally {
    seen.delete(obj);
  }
}

// ── Runtime ──────────────────────────────────────────────────────────────

/**
 * Public runtime interface — matches the Node `CtRuntime` shape closely
 * so instrumented code is transport-agnostic.  The only browser-specific
 * surface is `markCorrelation` (the M25 marker hook) which the user calls
 * explicitly at boundary-crossing sites.
 */
export interface CtBrowserRuntime {
  /**
   * Record that execution reached the source position `siteId` names.
   *
   * `locals` is the M37 per-step visible-locals array the Node
   * instrumenter emits.  It is accepted so browser bundles instrumented
   * by the same pass load and run unchanged, but it is not forwarded:
   * the `Step` message on the daemon transport carries only a site id,
   * and widening that is a wire-protocol change of its own.  Locals in a
   * browser recording therefore still arrive via the `write` /
   * assignment path, exactly as before M37.
   */
  step(siteId: number, locals?: readonly unknown[], unavailable?: number): void;
  enter(fnId: number, argsLike: IArguments | unknown[]): void;
  ret(fnId: number, value?: unknown): unknown;
  /**
   * An exception left the call to `fnId` (`throw __ct.unwind(fnId, e)`
   * from the instrumenter's `catch` around each function body); returns
   * `exception` unchanged. The daemon's `Return` message has no exception
   * field, and widening it is a wire-protocol change of its own, so the
   * frame is closed by a `Return` with no value: closing it is what keeps
   * the handler's steps in the catching frame.
   */
  unwind(fnId: number, exception: unknown): unknown;
  /**
   * `Promise.resolve(value)` as it was when the runtime loaded: an async
   * generator's instrumented `return` turns its value into a promise with
   * it, once, so that a program that replaces `Promise.resolve` is not
   * changed.
   */
  resolve(value: unknown): Promise<unknown>;
  write(siteId: number, value?: unknown): void;
  value(name: string, value: unknown): void;
  /**
   * User-placed correlation marker.  Mirrors the Python recorder's
   * `mark_correlation_send` / `mark_correlation_recv` helpers: the two ends of
   * one value crossing a process boundary carry the same id, so a reader can
   * pair them.  No protocol shim runs — the user's own code calls this at the source
   * location where the value crosses a boundary.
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
   * Accepted so a page instrumented by the same pass loads and runs
   * unchanged, and then **dropped**: span coverage is written into
   * `corrmark.ns` by the CTFS writer at close, and this runtime does not
   * own a writer — it speaks a message-based protocol to the recording
   * daemon, whose vocabulary has no span-coverage message. Extending it
   * is a wire-protocol change of its own, exactly as it is for the M37
   * per-step locals `step()` already drops.
   *
   * This is the same silent-acceptance shape `markCorrelation` had before
   * the daemon protocol grew `CorrelationMarker`, and it is deliberate:
   * the alternative is a page that throws where a Node program records.
   */
  markSpanCoverage(
    traceIdHex: string,
    spanIdHex: string,
    wallTimeUnixNs: number | bigint | string,
    monotonicTimeNs: number | bigint | string,
  ): void;
  /** Force any buffered events to be flushed to the transport. */
  flush(): void;
  /**
   * Tear the session down — emits the `SessionEnd` event and closes the
   * WebSocket.  Safe to call multiple times.
   */
  stop(): void;
  /** Currently-buffered event count (mostly for tests). */
  readonly bufferedCount: number;
  /** Endpoint URL the runtime is connected to (mostly for tests). */
  readonly endpoint: string;
}

export interface CreateBrowserRuntimeOptions extends BrowserRuntimeOptions {}

/**
 * Build a fresh `CtBrowserRuntime`.  The first event sent (after the
 * connection opens) is `SessionStart`; the optional `Manifest` event
 * follows.  All subsequent calls into `step` / `enter` / `ret` / `write`
 * push events onto the in-memory queue and flush when the count threshold
 * is reached, when `flushIntervalMs` elapses after the batch's first event,
 * or when the visibility-change / `beforeunload` lifecycle hook fires.
 * See {@link DEFAULT_FLUSH_THRESHOLD} for why both bounds exist.
 */
export function createBrowserRuntime(
  options: CreateBrowserRuntimeOptions = {},
): CtBrowserRuntime {
  const disabled = options.disabled === true;
  if (disabled) {
    return noopRuntime();
  }

  const endpoint = resolveEndpoint(options.endpoint);
  const threshold = options.flushThreshold ?? DEFAULT_FLUSH_THRESHOLD;
  const flushIntervalMs = options.flushIntervalMs ?? DEFAULT_FLUSH_INTERVAL_MS;
  const factory = options.transportFactory ?? defaultWebSocketFactory;
  // The flush timer goes through the originals, not the page's globals:
  // see resolveOriginals.
  const originals = resolveOriginals();

  let transport: BrowserTransport | null = null;
  try {
    transport = factory(endpoint);
  } catch {
    // Recording is best-effort.  When the transport cannot be built we
    // fall back to a no-op runtime — the program runs unmodified.
    return noopRuntime(endpoint);
  }

  // Buffer used both before the connection opens (the WHATWG WebSocket
  // reaches `OPEN` asynchronously) and between forced flushes.
  let queue: BrowserEvent[] = [];
  let stopped = false;
  // Pending time-based flush, armed when a batch starts and cleared the
  // moment the batch leaves.  `null` means "no deadline outstanding".
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  function cancelFlushTimer(): void {
    if (flushTimer === null) return;
    try {
      originals.clearTimeout.call(globalThis, flushTimer);
    } catch {
      // Some sandboxed contexts restrict timers; never let it propagate.
    }
    flushTimer = null;
  }

  function armFlushTimer(): void {
    if (flushIntervalMs <= 0 || flushTimer !== null || stopped) return;
    if (typeof originals.setTimeout !== "function") return;
    try {
      flushTimer = originals.setTimeout.call(
        globalThis,
        onFlushDeadline,
        flushIntervalMs,
      );
      // Node keeps its event loop alive for a pending timer.  A recorder
      // must never be the reason a process (or a test runner) refuses to
      // exit; browsers have no `unref` and need none.
      (flushTimer as unknown as { unref?: () => void }).unref?.();
    } catch {
      flushTimer = null;
    }
  }

  function onFlushDeadline(): void {
    flushTimer = null;
    flushNow();
    // Still queued means the socket has not opened yet — `flushNow` is a
    // no-op while CONNECTING.  Renew the deadline for as long as it is
    // still trying, and no longer: a page with no daemon behind it must
    // not poll forever, and `onopen` drains the backlog anyway.
    if (queue.length > 0 && transport?.readyState === 0) {
      armFlushTimer();
    }
  }

  function enqueue(event: BrowserEvent): void {
    if (stopped) return;
    queue.push(event);
    if (queue.length >= threshold) {
      flushNow();
      return;
    }
    // The deadline is measured from the FIRST event of a batch, not the
    // last, so a steady dribble of events cannot postpone its own delivery
    // indefinitely.  Arming on the empty-to-non-empty transition is what
    // makes that true, and it also keeps the per-event cost to one integer
    // comparison on every event but the first.
    if (queue.length === 1) {
      armFlushTimer();
    }
  }

  function flushNow(): void {
    if (!transport) return;
    // Per WHATWG, `readyState === 1` is OPEN.  When the socket is still
    // CONNECTING we keep buffering — `send()` would throw otherwise.
    if (transport.readyState !== 1) return;
    if (queue.length === 0) return;
    const lines = queue.map((evt) => JSON.stringify(evt)).join("\n");
    try {
      transport.send(lines + "\n");
    } catch {
      // Transport errors must not crash the host program.  We discard
      // the batch and keep going — the daemon may have torn the socket
      // down mid-recording.
    }
    queue = [];
    // The batch this deadline belonged to has left; the next one arms its
    // own.
    cancelFlushTimer();
  }

  // Seed the session.  We push the SessionStart + (optional) Manifest
  // events immediately so they reach the daemon as the very first lines.
  const program =
    options.program ??
    (typeof document !== "undefined" ? document.title || "browser" : "browser");
  enqueue({ kind: "SessionStart", program, args: options.args ?? [] });
  const resolvedManifest = resolveManifest(options.manifest);
  if (resolvedManifest != null) {
    enqueue({ kind: "Manifest", manifest: resolvedManifest });
  }

  function safeFlushOnLifecycle(): void {
    try {
      flushNow();
    } catch {
      // Lifecycle hooks must not propagate exceptions.
    }
  }

  // The `pagehide` event fires when the browser is about to discard the
  // page.  It is the only reliable hook on Safari — `beforeunload` does
  // not always fire on mobile Safari.
  if (typeof globalThis.addEventListener === "function") {
    try {
      globalThis.addEventListener("pagehide", safeFlushOnLifecycle);
      globalThis.addEventListener("beforeunload", safeFlushOnLifecycle);
      if (typeof document !== "undefined") {
        document.addEventListener("visibilitychange", () => {
          // Through the original accessor (resolveOriginals): in a replayed
          // page the shim answers the page's reads from the log.
          const get = originals.visibilityState?.descriptor.get;
          const state =
            get === undefined
              ? document.visibilityState
              : (get.call(document) as unknown);
          if (state === "hidden") {
            safeFlushOnLifecycle();
          }
        });
      }
    } catch {
      // Some sandboxed contexts disallow event subscription — ignore.
    }
  }

  // When the socket opens, drain whatever has been queued up.
  try {
    (transport as unknown as { onopen?: () => void }).onopen = () => {
      flushNow();
    };
  } catch {
    // Custom transports may not expose `onopen`; the explicit flush()
    // path still works for them.
  }

  const runtime: CtBrowserRuntime = {
    step(
      siteId: number,
      _locals?: readonly unknown[],
      _unavailable?: number,
    ): void {
      // See CtBrowserRuntime.step — the locals array is deliberately
      // dropped rather than silently reshaped into a message the daemon
      // does not understand.
      enqueue({ kind: "Step", siteId });
    },
    enter(fnId: number, argsLike: IArguments | unknown[]): void {
      const arr: unknown[] = [];
      for (let i = 0; i < (argsLike as ArrayLike<unknown>).length; i++) {
        arr.push((argsLike as ArrayLike<unknown>)[i]);
      }
      enqueue({
        kind: "Call",
        fnId,
        args: arr.map((a) => encodeValue(a)),
      });
    },
    ret(fnId: number, value?: unknown): unknown {
      enqueue({
        kind: "Return",
        fnId,
        returnValue: encodeValue(value),
      });
      return value;
    },
    unwind(fnId: number, exception: unknown): unknown {
      enqueue({
        kind: "Return",
        fnId,
        returnValue: encodeValue(undefined),
      });
      return exception;
    },
    resolve(value: unknown): Promise<unknown> {
      return promiseResolve(value);
    },
    write(siteId: number, value?: unknown): void {
      enqueue({ kind: "Assignment", siteId, value: encodeValue(value) });
    },
    value(name: string, value: unknown): void {
      enqueue({ kind: "Value", name, value: encodeValue(value) });
    },
    markCorrelation(
      direction: "send" | "recv",
      boundary: string,
      key: unknown,
      payload?: unknown,
      showText?: string,
    ): void {
      const evt: CorrelationMarkerEvent = {
        kind: "CorrelationMarker",
        direction,
        boundary,
        key,
      };
      if (payload !== undefined) evt.payload = payload;
      if (showText !== undefined) evt.showText = showText;
      enqueue(evt);
    },
    markSpanCoverage(
      _traceIdHex: string,
      _spanIdHex: string,
      _wallTimeUnixNs: number | bigint | string,
      _monotonicTimeNs: number | bigint | string,
    ): void {
      // Accepted and dropped — see the interface declaration for why the
      // daemon transport cannot carry it yet.
    },
    flush(): void {
      flushNow();
    },
    stop(): void {
      if (stopped) return;
      enqueue({ kind: "SessionEnd" });
      flushNow();
      stopped = true;
      cancelFlushTimer();
      try {
        transport?.close();
      } catch {
        // Best-effort.
      }
    },
    get bufferedCount() {
      return queue.length;
    },
    get endpoint() {
      return endpoint;
    },
  };

  return runtime;
}

function noopRuntime(endpoint = ""): CtBrowserRuntime {
  return {
    step(): void {},
    enter(): void {},
    ret(_fnId: number, value?: unknown): unknown {
      return value;
    },
    unwind(_fnId: number, exception: unknown): unknown {
      return exception;
    },
    resolve(value: unknown): Promise<unknown> {
      return promiseResolve(value);
    },
    write(): void {},
    value(): void {},
    markCorrelation(): void {},
    markSpanCoverage(): void {},
    flush(): void {},
    stop(): void {},
    get bufferedCount() {
      return 0;
    },
    get endpoint() {
      return endpoint;
    },
  };
}

// ── Singleton ────────────────────────────────────────────────────────────

/**
 * Install the runtime on `globalThis` as `__ct`.  Instrumented code
 * references `__ct.step(...)` / `__ct.enter(...)` / `__ct.ret(...)`, the
 * same call shape the Node recorder uses.
 *
 * Idempotent: calling twice returns the same runtime.
 */
export function installBrowserRuntime(
  options: CreateBrowserRuntimeOptions = {},
): CtBrowserRuntime {
  const existing = (globalThis as { __ct?: CtBrowserRuntime }).__ct;
  if (existing) return existing;
  const runtime = createBrowserRuntime(options);
  (globalThis as { __ct?: CtBrowserRuntime }).__ct = runtime;
  return runtime;
}

// ── Boundary recording's batched upload transport ───────────────────────
//
// `HttpBatchTransport` (CodeTracer's JS-Boundary-Recording specification
// §11.1) lives in its own module so the boundary shim's bundle can import it
// without the `__ct` runtime above (`@codetracer/runtime-browser/dist/batch-transport.js`).
export * from "./batch-transport.js";

// ── Browser error reports ───────────────────────────────────────────────
//
// The opt-in error reporter (uncaught errors and unhandled rejections become
// scrubbed reports, uploaded only with the page's consent and never under Do
// Not Track or Global Privacy Control) and the server-rendered response's
// W3C trace context it attaches. Each is its own module, importable by its
// subpath like the transport.
export * from "./error-report.js";
export * from "./trace-context.js";
export * from "./error-frames.js";
