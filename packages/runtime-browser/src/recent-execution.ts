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
 * Off unless the site turns it on, and records nothing unless every gate is
 * open (in this order): `enabled: true`; neither Do Not Track nor Global
 * Privacy Control (`privacySignal`, the boundary transport's predicate); no
 * boundary recorder; no `__ct` runtime already installed; an error reporter
 * that is on to freeze it (the reporter releases the ring when it stops,
 * turns off or reaches its cap, and the ring then stops too). When a gate is
 * shut the page still gets a `__ct` (an inert one, unless the page already
 * has one), so its instrumented code runs unchanged. Consent is per report,
 * as the reporter's: the ring records into the page's memory once its gates
 * are open, and nothing it holds leaves the page except inside a report the
 * page's consent callback was shown and said yes to.
 *
 * The bounds ({@link RING_LIMITS}): the newest `maxEvents` events, of at
 * most `maxBytes` UTF-8 bytes as uploaded, none older than `maxAgeMs` at the
 * freeze. By default it records each value's type only; with `values: true`
 * it records the values, encoded with tight limits (strings cut at 256 code
 * units, two levels deep, 8 entries a level, 8 arguments a call), so one
 * event cannot hold the page's memory. Recorded values are the page's own
 * program values: the scrubber holes what it recognises as derived from
 * what a visitor typed, not everything that is (a hash of it, a value
 * combined with other text), which is why they are opt-in.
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
  type ConsentCallback,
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
  type SensitiveState,
  eventField,
  fieldValue,
  holeMatcher,
  internally,
  isSensitive,
  isValueField,
  rememberSensitive,
  sensitiveState,
  valuesWithin,
} from "./sensitive.js";
import {
  type EncodedValue,
  encodeValue,
  typeKindOf,
} from "./value-encoding.js";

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

/**
 * A recorded value: with `values`, the encoded value; without, its
 * `typeKind` alone.
 */
export type RingValue = EncodedValue | { typeKind: string; value?: never };

/** One recorded event (the ids are the instrumented build's manifest's). */
export type RingEvent =
  | { kind: "Step"; siteId: number }
  | { kind: "Call"; fnId: number; args: RingValue[] }
  | { kind: "Return"; fnId: number; returnValue: RingValue }
  | { kind: "Assignment"; siteId: number; value: RingValue }
  | { kind: "Value"; name: string; value: RingValue };

/** An event of a window: how long before the freeze it ran, in milliseconds (to 0.1). */
export type WindowEvent = RingEvent & { ago_ms: number };

/** What a freeze takes from the ring, and what goes with a report (scrubbed). */
export interface RecentExecutionWindow {
  schema: typeof RECENT_EXECUTION_SCHEMA;
  /** The ring's bounds. */
  max_events: number;
  max_age_ms: number;
  max_bytes: number;
  /** Whether values were recorded (else each value is its `typeKind` only). */
  values: boolean;
  /**
   * Present when the values recorded were withheld at the freeze: the
   * sensitive values remembered had reached their cap, so no recorded value
   * could be trusted to be holed (each is its `typeKind` only, and a
   * `Value`'s name is the hole token).
   */
  values_withheld?: true;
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

/** What a buffer records of each value. */
export interface RingRecording {
  /**
   * Record values (encoded with {@link RING_LIMITS}), not only their types.
   * Off by default: a value the page's code derives from what a visitor
   * typed is holed only as far as {@link scrubRecentExecution} recognises it.
   * Even then a window keeps types only (`values_withheld`) when the ring
   * could miss a sensitive value: its consent answered after the install,
   * it was installed once the document had a body, a sensitive field came
   * filled in, or the remembered values reached their cap.
   */
  values?: boolean;
}

/**
 * A buffer with `bounds`, whose events are timed by `now` (milliseconds,
 * monotonic: the page's original `performance.now`).
 */
export function createRecentExecutionBuffer(
  bounds: RingBounds,
  now: () => number,
  recording: RingRecording = {},
): RecentExecutionBuffer {
  const values = recording.values === true;
  const encode = (v: unknown): RingValue =>
    values ? encodeRingValue(v) : { typeKind: typeKindOf(v) };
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
      push({ kind: "Step", siteId: idOf(siteId) });
    },
    enter(fnId: number, argsLike: ArrayLike<unknown>): void {
      const n = Math.min(argsLike.length, RING_LIMITS.maxArgs);
      const args: RingValue[] = [];
      for (let i = 0; i < n; i++) args.push(encode(argsLike[i]));
      push({ kind: "Call", fnId: idOf(fnId), args });
    },
    ret(fnId: number, value?: unknown): void {
      push({ kind: "Return", fnId: idOf(fnId), returnValue: encode(value) });
    },
    write(siteId: number, value?: unknown): void {
      push({ kind: "Assignment", siteId: idOf(siteId), value: encode(value) });
    },
    value(name: string, value: unknown): void {
      push({
        kind: "Value",
        name: String(name).slice(0, RING_LIMITS.maxString),
        value: encode(value),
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
        values,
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

/**
 * A site's or function's id as recorded: the instrumenter writes each as a
 * number literal, so anything else is the page's own call of `__ct`, kept
 * as -1 (never the page's object, which could grow after it was counted,
 * or run its code when the window is serialised).
 */
function idOf(id: unknown): number {
  return typeof id === "number" ? id : -1;
}

// ── Scrubbing ───────────────────────────────────────────────────────────

/** What stands for the value under a secret-named key or name. */
const SECRET_VALUE: EncodedValue = { value: "<secret>", typeKind: "Raw" };

/**
 * Text folded for the derived-value test, two ways. `foldWords`: lower
 * case, its letters and digits only; a page strips what was typed of its
 * punctuation and spaces (a card's spaces and dashes, a phone number's
 * brackets, a date's slashes, `value.replace(/\D/g, "")`) before it keeps
 * it. `foldSpaces`: lower case, without whitespace and `.`, `_`, `-` only,
 * so a text that is a value's symbols (one key of it read at a time: `&`,
 * an emoji), which `foldWords` reduces to nothing, is still recognised.
 */
function foldWords(text: string): string {
  return text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
}

function foldSpaces(text: string): string {
  return text.toLowerCase().replace(/[\s._-]+/g, "");
}

/**
 * The most code units of folded values a freeze searches each recorded
 * text in, for each fold. The prefixes of one typed text collapse to the
 * longest, so a paragraph typed in order costs its length; values that
 * share little (a visitor editing the middle of a long text) would make
 * each text's search cost all of them, and the window is withheld.
 */
const FOLDED_BUDGET = 65_536;

/**
 * The most code units of sensitive values a freeze folds (each fold reads
 * every value): past it the window is withheld before any folding. A
 * visitor's draft of 100,000 characters edited in its middle leaves a
 * hundred million, which would take seconds to fold to find out.
 */
const FOLD_INPUT_BUDGET = 4_000_000;

/**
 * The folded values, joined by a separator neither fold keeps (a newline),
 * so one search tells whether a folded text is part of any of them, or
 * `undefined` past {@link FOLDED_BUDGET}. A value that is a prefix of
 * another is left out (in sorted order a prefix comes right before the
 * values that extend it, and only before them): the remembered prefixes of
 * a typed text collapse to the longest, and the search costs the distinct
 * text typed, not the number of values remembered.
 */
function joinFolded(
  values: readonly string[],
  fold: (t: string) => string,
): string | undefined {
  const folded = [...new Set(values.map(fold))].filter((f) => f !== "").sort();
  let joined = "";
  for (let i = 0; i < folded.length; i++) {
    if (i + 1 < folded.length && folded[i + 1].startsWith(folded[i])) continue;
    joined += `\n${folded[i]}`;
    if (joined.length > FOLDED_BUDGET) return undefined;
  }
  return joined;
}

/**
 * Whether a text is part of `s`, answered by its suffix automaton
 * (https://doi.org/10.1016/0304-3975(85)90157-4): at most two states per
 * code unit of `s`, made in time proportional to `s`; a question costs the
 * text's length, whatever `s` repeats (a substring search would retry at
 * each place the text's first character recurs).
 */
function partOf(s: string): (text: string) => boolean {
  const next: Map<number, number>[] = [new Map()];
  const link: number[] = [-1];
  const len: number[] = [0];
  let last = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    const cur = next.length;
    next.push(new Map());
    len.push(len[last] + 1);
    link.push(0);
    let p = last;
    while (p !== -1 && !next[p].has(c)) {
      next[p].set(c, cur);
      p = link[p];
    }
    if (p !== -1) {
      const q = next[p].get(c)!;
      if (len[p] + 1 === len[q]) {
        link[cur] = q;
      } else {
        const clone = next.length;
        next.push(new Map(next[q]));
        len.push(len[p] + 1);
        link.push(link[q]);
        while (p !== -1 && next[p].get(c) === q) {
          next[p].set(c, clone);
          p = link[p];
        }
        link[q] = clone;
        link[cur] = clone;
      }
    }
    last = cur;
  }
  return (text: string): boolean => {
    let state = 0;
    for (let i = 0; i < text.length; i++) {
      const n = next[state].get(text.charCodeAt(i));
      if (n === undefined) return false;
      state = n;
    }
    return true;
  };
}

/**
 * What a window is scrubbed with, prepared once per freeze (the freeze runs
 * on the page's thread, and the page may remember many values): the holing
 * of the values' encoded forms, and whether a text is part of a value
 * folded either way.
 */
interface Holes {
  hole: (text: string) => string;
  words: (folded: string) => boolean;
  spaces: (folded: string) => boolean;
}

/**
 * `undefined` when the values cannot be prepared within the freeze's
 * budget (`HOLE_MATCHER_BUDGET` in `sensitive.ts`, {@link FOLD_INPUT_BUDGET},
 * {@link FOLDED_BUDGET}). The matcher needs only the values no longer than `longest`, the window's
 * longest text (`valuesWithin`: it holes as all of them would); the derived
 * test needs them all (a text can be part of a longer value).
 */
function holesOf(
  values: readonly string[],
  longest: number,
): Holes | undefined {
  let total = 0;
  for (const v of values) total += v.length;
  if (total > FOLD_INPUT_BUDGET) return undefined;
  const hole = holeMatcher(valuesWithin(values, longest));
  if (hole === undefined) return undefined;
  const words = joinFolded(values, foldWords);
  if (words === undefined) return undefined;
  const spaces = joinFolded(values, foldSpaces);
  if (spaces === undefined) return undefined;
  return { hole, words: partOf(words), spaces: partOf(spaces) };
}

/**
 * The longest text the scrubbing holes in `window`: a string value, an
 * object's key, a `Value`'s name, a number's text.
 */
function longestText(window: RecentExecutionWindow): number {
  let longest = 0;
  const visit = (v: RingValue): void => {
    if (!("value" in v)) return;
    const inner: unknown = v.value;
    if (typeof inner === "string" || typeof inner === "number") {
      longest = Math.max(longest, String(inner).length);
    } else if (Array.isArray(inner)) {
      for (const e of inner) visit(e as RingValue);
    } else if (inner !== null && typeof inner === "object") {
      const fields = (inner as { fields?: unknown }).fields;
      if (!Array.isArray(fields)) return;
      for (const f of fields as { name: unknown; value: RingValue }[]) {
        longest = Math.max(longest, String(f.name).length);
        visit(f.value);
      }
    }
  };
  for (const e of window.events) {
    switch (e.kind) {
      case "Call":
        e.args.forEach(visit);
        break;
      case "Return":
        visit(e.returnValue);
        break;
      case "Assignment":
        visit(e.value);
        break;
      case "Value":
        longest = Math.max(longest, e.name.length);
        visit(e.value);
        break;
    }
  }
  return longest;
}

/** Whether all of `text`, folded either way, is part of a sensitive value. */
function derived(text: string, holes: Holes): boolean {
  const words = foldWords(text);
  if (words !== "" && holes.words(words)) return true;
  const spaces = foldSpaces(text);
  return spaces !== "" && holes.spaces(spaces);
}

/** Whether `digits` (a number's, non-empty) are part of a sensitive value. */
function derivedDigits(digits: string, holes: Holes): boolean {
  return digits !== "" && holes.words(digits);
}

/**
 * A recorded text scrubbed. A text derived from a sensitive value, as far
 * as it can be recognised (all of it, folded, is part of one: a prefix read
 * while the visitor typed, one character of it, the value lowercased or
 * stripped of its separators, a PIN parsed and printed), is the hole token
 * as a whole. Otherwise every sensitive value (and its encoded forms) in it
 * is holed, then its credentials are redacted.
 */
function scrubText(text: string, holes: Holes): string {
  if (derived(text, holes)) return HOLE_TOKEN;
  return redactCredentials(holes.hole(text));
}

/** The digits of `n`'s magnitude, its exponent written out as zeros. */
function digitsOf(n: number): string {
  const [mantissa, exponent] = String(Math.abs(n)).split("e");
  const [whole, fraction = ""] = mantissa.split(".");
  if (exponent === undefined) return whole + fraction;
  const zeros = Number(exponent) - fraction.length;
  return whole + fraction + "0".repeat(Math.max(0, zeros));
}

/**
 * Whether `n` is a sensitive value parsed as a number: its text is derived
 * from one (a PIN), or it is larger than a double holds exactly (a card
 * number parsed with `Number`) and, for it or the doubles either side of it
 * (the value typed may have been rounded up or down to it, carrying into
 * its digits), the first 15 digits, zeros included (a double keeps any 15
 * digits exactly), are part of one, or the digits before its trailing
 * zeros, all but the last, at least {@link MIN_HOLED_LENGTH} of them, are.
 */
function derivedNumber(n: number, holes: Holes): boolean {
  const text = String(n);
  if (scrubText(text, holes) !== text) return true;
  const a = Math.abs(n);
  if (!Number.isFinite(a) || a <= Number.MAX_SAFE_INTEGER) return false;
  // The spacing of doubles at `a` (2^(exponent - 52)).
  const ulp = 2 ** (Math.floor(Math.log2(a)) - 52);
  return [a, a - ulp, a + ulp].some((m) => {
    const digits = digitsOf(m);
    if (derivedDigits(digits.slice(0, 15), holes)) return true;
    const kept = digits.replace(/0+$/, "").slice(0, -1);
    return kept.length >= MIN_HOLED_LENGTH && derivedDigits(kept, holes);
  });
}

function scrubValue(v: RingValue, holes: Holes): RingValue {
  if (!("value" in v)) return v; // a type alone
  const inner = v.value;
  if (typeof inner === "string") {
    return { value: scrubText(inner, holes), typeKind: v.typeKind };
  }
  if (typeof inner === "number") {
    // A sensitive value the page turned into a number (a PIN, a card).
    return derivedNumber(inner, holes)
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

function scrubEvent(e: WindowEvent, holes: Holes): WindowEvent {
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
        value:
          isSecretName(e.name) && "value" in e.value
            ? SECRET_VALUE
            : scrubValue(e.value, holes),
      };
  }
}

/**
 * `window` as it goes with a report: in every recorded text (a string, an
 * object's key, a value's name), a text derived from a sensitive value of
 * `holes` (all of it, folded, part of one) becomes the hole token, and in
 * the rest every sensitive value (and its encoded forms) is holed, as the
 * report's own text is (`holeText`), then the credentials are redacted
 * (`redactCredentials`: the value after a secret-named key or `Bearer`, a
 * JWT, a vendor key or a long mixed token); the value under a secret-named
 * key or name becomes `<secret>` whatever it is; a number whose text is
 * derived from a sensitive value is holed. Everything else (ids, timings,
 * other values, the types of a window without values) as recorded. Holing
 * can make a window longer, so the oldest events are then dropped (and
 * counted in `dropped`) until it is within `max_bytes` again. A new window;
 * `window` is not changed.
 *
 * `undefined`, the window withheld, when the sensitive values are more than
 * the freeze can prepare on the page's thread within its budget
 * (`HOLE_MATCHER_BUDGET` in `sensitive.ts`, {@link FOLDED_BUDGET}): failing closed.
 */
export function scrubRecentExecution(
  window: RecentExecutionWindow,
  holes: readonly string[],
): RecentExecutionWindow | undefined {
  const h = holesOf(holes, longestText(window));
  if (h === undefined) return undefined;
  const events = window.events.map((e) => scrubEvent(e, h));
  // Back within the bound: the array's brackets, each event and a comma.
  let bytes = ARRAY_BYTES;
  const sizes = events.map((e) => {
    const b = utf8Length(JSON.stringify(e)) + SEPARATOR_BYTES;
    bytes += b;
    return b;
  });
  let first = 0;
  while (first < events.length && bytes > window.max_bytes) {
    bytes -= sizes[first];
    first++;
  }
  return {
    ...window,
    dropped: window.dropped + first,
    events: first === 0 ? events : events.slice(first),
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

/**
 * Why a ring that started must not freeze now: a privacy signal, or a
 * boundary recorder in the page; `undefined` when it may.
 */
function refusalAtFreeze(w: Window & typeof globalThis): string | undefined {
  return (
    privacySignal(w.navigator as PrivacySignals | undefined) ??
    (boundaryRecorderActive(w) === undefined ? undefined : "boundary-recorder")
  );
}

// ── Installing the ring ─────────────────────────────────────────────────

/** How a site configures the ring. */
export interface RecentExecutionOptions
  extends Partial<RingBounds>, RingRecording {
  /** Must be `true` for the ring to do anything (it is off by default). */
  enabled?: boolean;
  /**
   * The site's consent callback, asked once: the ring records nothing, not
   * even into memory, until it answers `true` or a native promise of
   * `true`; any other answer turns the ring off. Without one the ring waits
   * (also settable later with {@link RecentExecutionRing.consent}). Each
   * report, and the window with it, is still shown to the reporter's own
   * consent callback before it is sent.
   */
  consent?: ConsentCallback;
  /** The installed error reporter whose trigger freezes the ring. */
  reporter?: ErrorReporter;
  /** Platform functions to use instead of the resolved originals. */
  originals?: Partial<TransportOriginals>;
  /** The window to record in (default: the global one). */
  window?: Window & typeof globalThis;
}

/** Where the ring is, and what it has done. */
export interface RecentExecutionStatus {
  /** `waiting-for-consent`: every gate passed but the consent's. */
  state: "on" | "off" | "waiting-for-consent";
  /**
   * Why it is off: `disabled`, `dnt`, `gpc`, `boundary-recorder`,
   * `ct-present`, `no-reporter`, `reporter-off`, `consent-refused`,
   * `stopped`, `failed`.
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
  /** Set the consent callback, if none was given; it is asked at once. */
  consent(callback: ConsentCallback): void;
  /** Stop recording and forget what the ring holds. */
  stop(): void;
}

/**
 * `window` with no value it recorded: each value its `typeKind` only and
 * each `Value`'s name the hole token, marked `values_withheld`. What the
 * freeze hands the reporter once the sensitive values remembered have
 * reached their cap, when holing could miss a value that left them.
 */
export function withholdValues(
  window: RecentExecutionWindow,
): RecentExecutionWindow {
  const typeOnly = (v: RingValue): RingValue => ({ typeKind: v.typeKind });
  const events = window.events.map((e): WindowEvent => {
    switch (e.kind) {
      case "Call":
        return { ...e, args: e.args.map(typeOnly) };
      case "Return":
        return { ...e, returnValue: typeOnly(e.returnValue) };
      case "Assignment":
        return { ...e, value: typeOnly(e.value) };
      case "Value":
        return { ...e, name: HOLE_TOKEN, value: typeOnly(e.value) };
      default:
        return e;
    }
  });
  return { ...window, events, values_withheld: true };
}

/**
 * Whether a sensitive field in `w`'s document has a value it came with: an
 * `<input>`'s `value` attribute or a `<textarea>`'s text (the server filled
 * it in). Such a value reaches the page without an input event, so the
 * ring never remembers it. Read through the getters captured before the
 * page's code; a document that cannot be read counts as having one.
 */
function prefilledSensitiveField(
  w: Window & typeof globalThis,
  s: SensitiveState,
): boolean {
  return internally(s, () => {
    try {
      const list = s.getters.querySelectorAll.call(
        w.document,
        "input[value], textarea",
      );
      for (let i = 0; i < list.length; i++) {
        const el = list[i];
        if (!isSensitive(s, el)) continue;
        const given = s.getters.hasAttribute.call(el, "value")
          ? s.getters.getAttribute.call(el, "value")
          : s.getters.textContent.call(el);
        if (given !== null && given !== "") return true;
      }
      return false;
    } catch {
      return true;
    }
  });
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
  /** Set once every gate but the consent's has passed. */
  let start: (() => void) | undefined;
  /** True while this function runs: no page event can come before it ends. */
  let installing = true;
  /**
   * Whether the ring saw every input its window's values could hold: its
   * recording started inside an install made before the document had any
   * field (`beforeAnyField`), and its listener of input is in place. A later yes, or a ring installed once the document
   * has loaded, comes after the page could read what was typed, which the
   * ring never saw and cannot hole: its values are then never trusted (see
   * `take`). Nothing about the visitor is kept to know this.
   */
  let sawEveryInput = false;
  /**
   * Whether no field could have been typed into before the install: the
   * document is still loading and has no `<body>` yet (a field is always in
   * the body: the parser opens it for the first one), so the install runs
   * from the `<head>`. Loading alone is not enough: a field parsed before a
   * script in the body can be typed into while the parser waits for it.
   */
  let beforeAnyField = false;
  try {
    const proto = (w as unknown as { Document: { prototype: object } }).Document
      .prototype;
    const readyState = Object.getOwnPropertyDescriptor(
      proto,
      "readyState",
    )?.get;
    const body = Object.getOwnPropertyDescriptor(proto, "body")?.get;
    beforeAnyField =
      readyState !== undefined &&
      body !== undefined &&
      readyState.call(w.document) === "loading" &&
      body.call(w.document) === null;
  } catch {
    beforeAnyField = false;
  }
  let consentAsked = false;
  let promiseThen: TransportOriginals["promiseThen"] | undefined;
  let NativePromise: PromiseConstructor | undefined;
  const askConsent = (callback: ConsentCallback): void => {
    if (consentAsked || status.state !== "waiting-for-consent") return;
    consentAsked = true;
    const decide = (yes: unknown): void => {
      if (status.state !== "waiting-for-consent") return;
      if (yes === true && start !== undefined) {
        try {
          start();
        } catch {
          off("failed");
        }
      } else off("consent-refused");
    };
    let answer: unknown;
    try {
      answer = callback();
    } catch {
      answer = false;
    }
    if (typeof answer === "boolean") decide(answer);
    else if (
      NativePromise !== undefined &&
      promiseThen !== undefined &&
      answer instanceof NativePromise
    ) {
      // Only a native promise, through the captured `then`: a page's
      // thenable would run the page's code inside the ring.
      try {
        (
          promiseThen as (
            this: Promise<unknown>,
            ok: (v: unknown) => void,
            err: () => void,
          ) => unknown
        ).call(answer, decide, () => decide(false));
      } catch {
        decide(false);
      }
    } else decide(false);
  };
  const ring: RecentExecutionRing = {
    status(): RecentExecutionStatus {
      return { ...status };
    },
    consent(callback: ConsentCallback): void {
      if (typeof callback === "function") askConsent(callback);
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
      promiseThen = orig.promiseThen;
      NativePromise = orig.Promise;
      let sensitive: SensitiveState | undefined;

      // The freeze: the reporter's trigger takes the window. The one place
      // the freeze's policy lives: each report takes what the ring holds
      // and empties it, so nothing recorded outlives the report it went
      // with (or was refused with).
      const take = (): RecentExecutionWindow | undefined => {
        if (buffer === undefined || sensitive === undefined) return undefined;
        // Read again: a signal turned on, or a boundary recorder that
        // appeared (a cooperating framework's bundle loads after the ring),
        // since the ring started stops it, and its window stays.
        const later = refusalAtFreeze(w);
        if (later !== undefined) {
          off(later);
          return undefined;
        }
        status.frozen++;
        const window = buffer.take();
        // Fail closed when holing could miss a value: past the cap of
        // remembered values (one left them); when the ring did not see
        // every input (a late consent or install: a value typed before was
        // never remembered, and the page may still hold it); or when a
        // sensitive field came with a value (the server filled it in; no
        // input event ever showed it).
        return sensitive.evicted === true ||
          !sawEveryInput ||
          prefilledSensitiveField(w, sensitive)
          ? withholdValues(window)
          : window;
      };
      // Released when the reporter can no longer freeze it (stopped, off,
      // or at its cap): nothing the ring holds could leave the page.
      const release = (): void => off("reporter-off");
      if (!options.reporter.attachRecentExecution(take, release)) {
        off("reporter-off");
      } else {
        status.state = "waiting-for-consent";
        // Recording starts here, at the consent's yes, and not before.
        start = (): void => {
          // A signal or a boundary recorder that came while consent was
          // asked keeps the ring off.
          const refused = refusalAtFreeze(w);
          if (refused !== undefined) return off(refused);
          const perf = w.performance;
          const pnow = orig.performanceNow;
          const now =
            pnow !== undefined && perf !== undefined
              ? () => pnow.call(perf)
              : () => Date.now();
          const state = sensitiveState(w);
          sensitive = state;
          buffer = createRecentExecutionBuffer(ringBounds(options), now, {
            values: options.values === true,
          });

          // Remember what is typed into sensitive fields, so a value the
          // page read and the field no longer holds is still holed at the
          // freeze.
          if (orig.addEventListener !== undefined) {
            const remember = (ev: Event): void => {
              // Once the ring is off nothing it remembers could be used,
              // and the reporter's own holing would only grow.
              if (buffer === undefined) return;
              try {
                const { field, sensitive: isSensitive } = eventField(state, ev);
                if (!isSensitive || field === null) return;
                if (!isValueField(state, field)) return;
                state.seen.add(field);
                rememberSensitive(
                  state,
                  internally(state, () => fieldValue(state, field)),
                );
              } catch {
                // A field that cannot be read holds nothing to remember.
              }
            };
            for (const type of ["input", "change"]) {
              orig.addEventListener.call(w, type, remember, { capture: true });
            }
          }
          status.state = "on";
          sawEveryInput =
            installing && beforeAnyField && orig.addEventListener !== undefined;
        };
      }
    }
  } catch {
    off("failed");
  }

  // The page's `__ct` first, so a consent callback that runs instrumented
  // code finds it (inert until the yes).
  const askAtInstall = (): void => {
    if (typeof options.consent === "function") askConsent(options.consent);
  };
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
  try {
    askAtInstall();
  } finally {
    installing = false;
  }
  return ring;
}
