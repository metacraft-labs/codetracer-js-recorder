/**
 * The recent-execution ring: an opt-in, bounded, in-memory buffer of the
 * steps an instrumented page executed most recently, for a site that does
 * not record at the boundary. It is the page's `__ct` runtime in place of
 * the streaming one (`createBrowserRuntime`, which ships every event to a
 * recording daemon): instead of sending anything it keeps the newest events,
 * bounded by count, by size and by age, until the browser error reporter
 * (`error-report.ts`) captures an error. That error **freezes** the ring:
 * the window it holds is taken (and the ring starts again empty), scrubbed by
 * the reporter's rules, and goes with that error's report, under the same
 * per-report consent; a report that is not sent takes its window with it.
 *
 * A site that records at the boundary does not need it (replaying the
 * boundary log gives the steps before an error) and must not ship interior
 * instrumentation to its visitors, so the ring **refuses to start** when a
 * boundary recorder is active in the page (the generic shim, a cooperating
 * framework or a replay), and drops its window if one appears later: the
 * two never ship together.
 *
 * Off unless the site turns it on, and inert unless every gate is open (in
 * this order): `enabled: true`; neither Do Not Track nor Global Privacy
 * Control (`privacySignal`, the boundary transport's predicate); no boundary
 * recorder; no `__ct` runtime already installed; an error reporter that is
 * on to freeze it. When a gate is shut the page still gets a `__ct` (an
 * inert one, unless the page already has one), so its instrumented code
 * runs unchanged.
 *
 * The bounds ({@link RING_LIMITS}): the newest `maxEvents` events, of at
 * most `maxBytes` UTF-8 bytes as uploaded, none older than `maxAgeMs` at the
 * freeze; each recorded value encoded with tight limits (strings cut at 256
 * code units, two levels deep, 8 entries a level, 8 arguments a call), so
 * one event cannot hold the page's memory.
 *
 * What it records: `Step` (a site id), `Call` (a function id and its
 * arguments), `Return` (its value), `Assignment` (a write site's value) and
 * `Value`; the ids are the instrumented build's manifest's. A step's locals
 * array, correlation markers and span coverage are accepted and dropped, as
 * the streaming runtime drops them.
 *
 * The platform functions it calls (`addEventListener`, `performance.now`)
 * are the originals a boundary shim would have published
 * (`resolveTransportOriginals`), though it never runs beside one.
 */

import {
  type PrivacySignals,
  type TransportOriginals,
  privacySignal,
  resolveTransportOriginals,
} from "./batch-transport.js";
import type { ErrorReporter } from "./error-report.js";
import type { CtBrowserRuntime } from "./index.js";
import { isSecretName, redactCredentials } from "./scrub.js";
import {
  MIN_HOLED_LENGTH,
  eventField,
  fieldValue,
  holeText,
  internally,
  isValueField,
  rememberSensitive,
  sensitiveState,
} from "./sensitive.js";
import { type EncodedValue, encodeValue } from "./value-encoding.js";

import { HOLE_TOKEN } from "@codetracer/boundary-format";

/** The `schema` of a window this module writes. */
export const RECENT_EXECUTION_SCHEMA = "codetracer.browser-recent-execution/1";

/** A bound a site may set: its default and the range it is clamped to. */
interface BoundLimits {
  default: number;
  min: number;
  max: number;
}

/**
 * The ring's bounds and the limits of what one event holds. A site sets the
 * three bounds (`maxEvents`, `maxAgeMs`, `maxBytes`), each clamped to its
 * range; the value limits are fixed.
 */
export const RING_LIMITS: {
  maxEvents: BoundLimits;
  maxAgeMs: BoundLimits;
  maxBytes: BoundLimits;
  maxString: number;
  maxDepth: number;
  maxEntries: number;
  maxArgs: number;
} = {
  /** How many events the window holds, the newest. */
  maxEvents: { default: 2048, min: 16, max: 16384 },
  /** How long before the freeze an event may have run, in milliseconds. */
  maxAgeMs: { default: 10_000, min: 100, max: 60_000 },
  /** The window's events as uploaded (a JSON array), in UTF-8 bytes. */
  maxBytes: { default: 128 * 1024, min: 4 * 1024, max: 512 * 1024 },
  /** UTF-16 code units of a recorded string. */
  maxString: 256,
  /** Levels of a recorded object or array followed. */
  maxDepth: 2,
  /** Elements or fields of one recorded object or array kept. */
  maxEntries: 8,
  /** Arguments of one call kept. */
  maxArgs: 8,
};

/** The bounds of one ring, resolved. */
export interface RingBounds {
  maxEvents: number;
  maxAgeMs: number;
  maxBytes: number;
}

function clampBound(v: unknown, limits: BoundLimits): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return limits.default;
  return Math.min(limits.max, Math.max(limits.min, Math.floor(v)));
}

/** The bounds a site asked for, each clamped to its range (a non-number is the default). */
export function ringBounds(options: Partial<RingBounds>): RingBounds {
  return {
    maxEvents: clampBound(options.maxEvents, RING_LIMITS.maxEvents),
    maxAgeMs: clampBound(options.maxAgeMs, RING_LIMITS.maxAgeMs),
    maxBytes: clampBound(options.maxBytes, RING_LIMITS.maxBytes),
  };
}

/** One recorded event (the ids are the instrumented build's manifest's). */
export type RingEvent =
  | { kind: "Step"; siteId: number }
  | { kind: "Call"; fnId: number; args: EncodedValue[] }
  | { kind: "Return"; fnId: number; returnValue: EncodedValue }
  | { kind: "Assignment"; siteId: number; value: EncodedValue }
  | { kind: "Value"; name: string; value: EncodedValue };

/** An event of a window: how long before the freeze it ran, in milliseconds (to 0.1). */
export type WindowEvent = RingEvent & { ago_ms: number };

/** What a freeze takes from the ring, and what goes with a report (scrubbed). */
export interface RecentExecutionWindow {
  schema: typeof RECENT_EXECUTION_SCHEMA;
  /** The ring's bounds. */
  max_events: number;
  max_age_ms: number;
  max_bytes: number;
  /**
   * Events recorded since the last freeze (or the start) that a bound
   * pushed out before this one.
   */
  dropped: number;
  /** The events, oldest first. */
  events: WindowEvent[];
}

/**
 * A recorded value, encoded with the ring's limits ({@link RING_LIMITS}).
 * Never throws.
 */
export function encodeRingValue(value: unknown): EncodedValue {
  return encodeValue(value, {
    maxDepth: RING_LIMITS.maxDepth,
    maxSize: RING_LIMITS.maxEntries,
    maxString: RING_LIMITS.maxString,
  });
}

/**
 * The most bytes an event's `"ago_ms":…,` adds to its JSON (`ago_ms` is at
 * most {@link RING_LIMITS}' `maxAgeMs.max`, with one decimal), and the comma
 * that separates it from the next event in the window's array.
 */
const AGO_BYTES = '"ago_ms":60000.0,'.length;
const SEPARATOR_BYTES = 1;
/** The brackets of the window's array. */
const ARRAY_BYTES = 2;
/** `{"kind":"Step","siteId":}` without the id's digits. */
const STEP_BYTES = '{"kind":"Step","siteId":}'.length;

/**
 * The UTF-8 length of `s`, counted without a `TextEncoder` (a lone
 * surrogate as the three bytes of U+FFFD it is encoded as).
 */
function utf8Length(s: string): number {
  let bytes = 0;
  for (let k = 0; k < s.length; k++) {
    const c = s.charCodeAt(k);
    if (c < 0x80) bytes += 1;
    else if (c < 0x800) bytes += 2;
    else if (
      c >= 0xd800 &&
      c <= 0xdbff &&
      k + 1 < s.length &&
      (s.charCodeAt(k + 1) & 0xfc00) === 0xdc00
    ) {
      bytes += 4;
      k++;
    } else bytes += 3;
  }
  return bytes;
}

/**
 * At least the UTF-8 bytes `ev` takes in a window's events array. A step,
 * the commonest event by far, is counted without serialising it.
 */
function eventBytes(ev: RingEvent): number {
  const json =
    ev.kind === "Step" && Number.isSafeInteger(ev.siteId)
      ? STEP_BYTES + String(ev.siteId).length
      : utf8Length(JSON.stringify(ev));
  return json + AGO_BYTES + SEPARATOR_BYTES;
}

/** One kept event and when it ran. */
interface Slot {
  at: number;
  bytes: number;
  ev: RingEvent;
}

/** The buffer under a ring: the events, the bounds, the freeze. */
export interface RecentExecutionBuffer {
  step(siteId: number): void;
  enter(fnId: number, argsLike: ArrayLike<unknown>): void;
  ret(fnId: number, value?: unknown): void;
  write(siteId: number, value?: unknown): void;
  value(name: string, value: unknown): void;
  /** Freeze: the window as it is now, oldest first; the buffer starts again empty. */
  take(): RecentExecutionWindow;
  /** Forget every event. */
  clear(): void;
  /** Events held. */
  readonly size: number;
  /** The bytes the events held take as a window's array (at most `maxBytes`). */
  readonly bytes: number;
}

/** Round to 0.1 ms, the most a window says of when an event ran. */
function tenths(ms: number): number {
  return Math.round(ms * 10) / 10;
}

/**
 * A buffer with `bounds`, whose events are timed by `now` (milliseconds,
 * monotonic: the page's original `performance.now`).
 */
export function createRecentExecutionBuffer(
  bounds: RingBounds,
  now: () => number,
): RecentExecutionBuffer {
  const capacity = bounds.maxEvents;
  // A circular array: `head` is the oldest event, `size` events follow it.
  let slots: (Slot | undefined)[] = new Array<Slot | undefined>(capacity);
  let head = 0;
  let size = 0;
  let bytes = ARRAY_BYTES;
  let dropped = 0;

  const evictOldest = (): void => {
    const s = slots[head];
    slots[head] = undefined;
    head = (head + 1) % capacity;
    size--;
    if (s !== undefined) bytes -= s.bytes;
    dropped++;
  };
  /** Drop what ran longer than `maxAgeMs` before `at`. */
  const evictAged = (at: number): void => {
    while (size > 0 && at - slots[head]!.at > bounds.maxAgeMs) evictOldest();
  };
  const push = (ev: RingEvent): void => {
    const at = now();
    const b = eventBytes(ev);
    if (ARRAY_BYTES + b > bounds.maxBytes) {
      // Larger than the whole window on its own: never kept.
      dropped++;
      return;
    }
    evictAged(at);
    while (size > 0 && (size === capacity || bytes + b > bounds.maxBytes)) {
      evictOldest();
    }
    slots[(head + size) % capacity] = { at, bytes: b, ev };
    size++;
    bytes += b;
  };
  const clear = (): void => {
    slots = new Array<Slot | undefined>(capacity);
    head = 0;
    size = 0;
    bytes = ARRAY_BYTES;
    dropped = 0;
  };

  return {
    step(siteId: number): void {
      push({ kind: "Step", siteId });
    },
    enter(fnId: number, argsLike: ArrayLike<unknown>): void {
      const n = Math.min(argsLike.length, RING_LIMITS.maxArgs);
      const args: EncodedValue[] = [];
      for (let i = 0; i < n; i++) args.push(encodeRingValue(argsLike[i]));
      push({ kind: "Call", fnId, args });
    },
    ret(fnId: number, value?: unknown): void {
      push({ kind: "Return", fnId, returnValue: encodeRingValue(value) });
    },
    write(siteId: number, value?: unknown): void {
      push({ kind: "Assignment", siteId, value: encodeRingValue(value) });
    },
    value(name: string, value: unknown): void {
      push({
        kind: "Value",
        name: String(name).slice(0, RING_LIMITS.maxString),
        value: encodeRingValue(value),
      });
    },
    take(): RecentExecutionWindow {
      const at = now();
      evictAged(at);
      const events: WindowEvent[] = [];
      for (let i = 0; i < size; i++) {
        const s = slots[(head + i) % capacity]!;
        events.push({ ago_ms: tenths(Math.max(0, at - s.at)), ...s.ev });
      }
      const window: RecentExecutionWindow = {
        schema: RECENT_EXECUTION_SCHEMA,
        max_events: bounds.maxEvents,
        max_age_ms: bounds.maxAgeMs,
        max_bytes: bounds.maxBytes,
        dropped,
        events,
      };
      clear();
      return window;
    },
    clear,
    get size() {
      return size;
    },
    get bytes() {
      return bytes;
    },
  };
}

// ── Scrubbing ───────────────────────────────────────────────────────────

/** What stands for the value under a secret-named key or name. */
const SECRET_VALUE: EncodedValue = { value: "<secret>", typeKind: "Raw" };

/**
 * A recorded text scrubbed: every sensitive value of `holes` (and its
 * encoded forms) holed, then its credentials redacted.
 */
function scrubText(text: string, holes: readonly string[]): string {
  return redactCredentials(holeText(text, holes));
}

function scrubValue(v: EncodedValue, holes: readonly string[]): EncodedValue {
  const inner = v.value;
  if (typeof inner === "string") {
    return { value: scrubText(inner, holes), typeKind: v.typeKind };
  }
  if (typeof inner === "number") {
    // A sensitive value the page turned into a number (a PIN, a card).
    const text = String(inner);
    return text.length >= MIN_HOLED_LENGTH && holes.includes(text)
      ? { value: HOLE_TOKEN, typeKind: "Raw" }
      : v;
  }
  if (Array.isArray(inner)) {
    return {
      value: inner.map((e) => scrubValue(e as EncodedValue, holes)),
      typeKind: v.typeKind,
    };
  }
  if (inner !== null && typeof inner === "object") {
    const fields = (inner as { fields?: unknown }).fields;
    if (!Array.isArray(fields)) return { value: "[object]", typeKind: "Raw" };
    return {
      value: {
        fields: fields.map((f: { name: string; value: EncodedValue }) => ({
          name: scrubText(String(f.name), holes),
          value: isSecretName(String(f.name))
            ? SECRET_VALUE
            : scrubValue(f.value, holes),
        })),
      },
      typeKind: v.typeKind,
    };
  }
  return v;
}

function scrubEvent(e: WindowEvent, holes: readonly string[]): WindowEvent {
  switch (e.kind) {
    case "Step":
      return { ...e };
    case "Call":
      return { ...e, args: e.args.map((a) => scrubValue(a, holes)) };
    case "Return":
      return { ...e, returnValue: scrubValue(e.returnValue, holes) };
    case "Assignment":
      return { ...e, value: scrubValue(e.value, holes) };
    case "Value":
      return {
        ...e,
        name: scrubText(e.name, holes),
        value: isSecretName(e.name) ? SECRET_VALUE : scrubValue(e.value, holes),
      };
  }
}

/**
 * `window` as it goes with a report: in every recorded text (a string, an
 * object's key, a value's name) every sensitive value of `holes` (and its
 * encoded forms) replaced by the hole token, as the report's own text is
 * (`holeText`); then the credentials in it redacted (`redactCredentials`:
 * the value after a secret-named key or `Bearer`, a JWT, a vendor key or a
 * long mixed token); the value under a secret-named key or name replaced by
 * `<secret>` whatever it is; and a number whose text is a sensitive value
 * holed. Everything else (ids, timings, other values) as recorded. A new
 * window; `window` is not changed.
 */
export function scrubRecentExecution(
  window: RecentExecutionWindow,
  holes: readonly string[],
): RecentExecutionWindow {
  return {
    ...window,
    events: window.events.map((e) => scrubEvent(e, holes)),
  };
}

// ── Boundary recorders ──────────────────────────────────────────────────

/**
 * The globals an active boundary recorder publishes: the generic shim's
 * control surface (record or replay mode), a cooperating framework's
 * protocol declaration, and the replay runner's cursor.
 */
export const BOUNDARY_RECORDER_GLOBALS: readonly string[] = [
  "__ctBoundaryShim",
  "__ctBoundaryProtocol",
  "__ctReplay",
];

function activeBoundaryRecorderOf(
  g: Record<string, unknown>,
): string | undefined {
  for (const name of BOUNDARY_RECORDER_GLOBALS) {
    try {
      const v = g[name];
      if (v !== undefined && v !== null) return name;
    } catch {
      // A global whose getter throws is there.
      return name;
    }
  }
  return undefined;
}

/** The global of the boundary recorder active in `w`, or `undefined`. */
export function boundaryRecorderActive(w: object): string | undefined {
  const g = w as Record<string, unknown>;
  return activeBoundaryRecorderOf(g);
}

// ── Installing the ring ─────────────────────────────────────────────────

/** How a site configures the ring. */
export interface RecentExecutionOptions extends Partial<RingBounds> {
  /** Must be `true` for the ring to do anything (it is off by default). */
  enabled?: boolean;
  /** The installed error reporter whose trigger freezes the ring. */
  reporter?: ErrorReporter;
  /** Platform functions to use instead of the resolved originals. */
  originals?: Partial<TransportOriginals>;
  /** The window to record in (default: the global one). */
  window?: Window & typeof globalThis;
}

/** Where the ring is, and what it has done. */
export interface RecentExecutionStatus {
  state: "on" | "off";
  /**
   * Why it is off: `disabled`, `dnt`, `gpc`, `boundary-recorder`,
   * `ct-present`, `no-reporter`, `reporter-off`, `stopped`, `failed`.
   */
  reason: string | undefined;
  /** Events the ring recorded. */
  recorded: number;
  /** Freezes: windows handed to the reporter. */
  frozen: number;
}

/** The installed ring. */
export interface RecentExecutionRing {
  status(): RecentExecutionStatus;
  /** Stop recording and forget what the ring holds. */
  stop(): void;
}

/** The `__ct` methods, writing into `buffer()` while it is there. */
function ringRuntime(
  buffer: () => RecentExecutionBuffer | undefined,
  onRecorded: () => void,
): CtBrowserRuntime {
  // An instrumented page's code must never fail because of the ring.
  const record = (f: (b: RecentExecutionBuffer) => void): void => {
    const b = buffer();
    if (b === undefined) return;
    try {
      f(b);
      onRecorded();
    } catch {
      // Dropped.
    }
  };
  return {
    step(siteId: number): void {
      record((b) => b.step(siteId));
    },
    enter(fnId: number, argsLike: IArguments | unknown[]): void {
      record((b) => b.enter(fnId, argsLike));
    },
    ret(fnId: number, value?: unknown): unknown {
      record((b) => b.ret(fnId, value));
      return value;
    },
    write(siteId: number, value?: unknown): void {
      record((b) => b.write(siteId, value));
    },
    value(name: string, value: unknown): void {
      record((b) => b.value(name, value));
    },
    markCorrelation(): void {},
    markSpanCoverage(): void {},
    flush(): void {},
    stop(): void {},
    get bufferedCount() {
      return buffer()?.size ?? 0;
    },
    get endpoint() {
      return "";
    },
  };
}

/**
 * Install the ring as the page's `__ct` (see the module comment). Call it
 * before the page's instrumented code, after the error reporter. Never
 * throws; whatever it cannot do turns it off, and the page's `__ct` is then
 * inert.
 */
export function installRecentExecutionRing(
  options: RecentExecutionOptions = {},
): RecentExecutionRing {
  const w =
    options.window ?? (globalThis as unknown as Window & typeof globalThis);
  const status: RecentExecutionStatus = {
    state: "off",
    reason: undefined,
    recorded: 0,
    frozen: 0,
  };
  let buffer: RecentExecutionBuffer | undefined;
  const off = (reason: string): void => {
    status.state = "off";
    status.reason ??= reason;
    buffer?.clear();
    buffer = undefined;
  };
  const ring: RecentExecutionRing = {
    status(): RecentExecutionStatus {
      return { ...status };
    },
    stop(): void {
      off("stopped");
    },
  };
  const holder = w as unknown as { __ct?: unknown };
  let ctPresent = true;
  try {
    ctPresent = holder.__ct !== undefined && holder.__ct !== null;
  } catch {
    ctPresent = true;
  }

  try {
    const signal = privacySignal(w.navigator as PrivacySignals | undefined);
    const recorder = boundaryRecorderActive(w);
    if (options.enabled !== true) off("disabled");
    else if (signal !== undefined) off(signal);
    else if (recorder !== undefined) off("boundary-recorder");
    else if (ctPresent) off("ct-present");
    else if (options.reporter === undefined) off("no-reporter");
    else {
      const orig = resolveTransportOriginals(options.originals);
      const perf = w.performance;
      const pnow = orig.performanceNow;
      const now =
        pnow !== undefined && perf !== undefined
          ? () => pnow.call(perf)
          : () => Date.now();
      const sensitive = sensitiveState(w);
      buffer = createRecentExecutionBuffer(ringBounds(options), now);

      // Remember what is typed into sensitive fields, so a value the page
      // read and the field no longer holds is still holed at the freeze.
      if (orig.addEventListener !== undefined) {
        const remember = (ev: Event): void => {
          try {
            const { field, sensitive: isSensitive } = eventField(sensitive, ev);
            if (!isSensitive || field === null) return;
            if (!isValueField(sensitive, field)) return;
            sensitive.seen.add(field);
            rememberSensitive(
              sensitive,
              internally(sensitive, () => fieldValue(sensitive, field)),
            );
          } catch {
            // A field that cannot be read holds nothing to remember.
          }
        };
        for (const type of ["input", "change"]) {
          orig.addEventListener.call(w, type, remember, { capture: true });
        }
      }

      // The freeze: the reporter's trigger takes the window.
      const take = (): RecentExecutionWindow | undefined => {
        if (buffer === undefined) return undefined;
        // Read again: a signal turned on, or a boundary recorder that
        // appeared, since the ring started stops it, and its window stays.
        const later =
          privacySignal(w.navigator as PrivacySignals | undefined) ??
          (boundaryRecorderActive(w) === undefined
            ? undefined
            : "boundary-recorder");
        if (later !== undefined) {
          off(later);
          return undefined;
        }
        status.frozen++;
        return buffer.take();
      };
      if (options.reporter.attachRecentExecution(take)) status.state = "on";
      else off("reporter-off");
    }
  } catch {
    off("failed");
  }

  if (!ctPresent) {
    try {
      holder.__ct = ringRuntime(
        () => buffer,
        () => {
          status.recorded++;
        },
      );
    } catch {
      off("failed");
    }
  }
  return ring;
}
