/**
 * The recent-execution ring (`packages/runtime-browser/src/recent-execution.ts`):
 * the opt-in, bounded in-memory buffer of the steps an instrumented page
 * executed most recently, for a site that does not record at the boundary.
 * The error reporter's trigger (`error-report.ts`) freezes it, and the window
 * it held goes, scrubbed, with that error's report.
 *
 * Unit tests pin the bounds (events, bytes, age), the freeze, the value
 * encoding's limits and the window's scrubbing. The end-to-end cases run in
 * real headless Chromium against a real page whose own script was
 * instrumented by the shipped instrumenter and whose `__ct` is the ring:
 *
 * - `e2e_browser_ring_buffer_upload_is_scrubbed`: with the ring enabled and
 *   consent given, a click whose handler throws (after a password was typed)
 *   uploads one report whose window holds the steps that led to the throw,
 *   resolved to their source lines through the instrumenter's manifest, and
 *   where the password was recorded (an assignment, an argument, an object's
 *   field) the window carries a placeholder, never the password.
 * - Its falsifier, built in: the same page with the window's scrubber
 *   removed (a mutation of the shipped module applied as the page's bundle
 *   is built) uploads the password. It must keep showing the leak.
 * - Its negative control: on a page the boundary shim records (installed by
 *   the shipped injector, and shown to be recording), the ring refuses to
 *   start and the error's report carries no window. Its falsifier, built in:
 *   with the ring's boundary-recorder test removed, the same page ships a
 *   window, so the control discriminates.
 * - Values derived from what was typed (a strength meter reading the field
 *   on each keystroke, the password lowercased) are holed too, and a value
 *   the page read before clearing the field is holed through what the ring
 *   remembered from input (its falsifier: the listener removed).
 * - A boundary recorder declared after the ring started (a cooperating
 *   framework's bundle), or a privacy signal turned on after load, stops the
 *   ring at the freeze: no window ships (their falsifier: the freeze-time
 *   check removed).
 * - Without `values: true` the window carries each value's type only.
 * - The other gates: the ring disabled, consent refused, Do Not Track and
 *   Global Privacy Control at install, the reporter stopping; and the bounds
 *   in a real page: the age bound drops the steps of a page's load that ran
 *   longer ago than it, and the count bound keeps exactly the newest
 *   events.
 *
 * Mocks: none of the browser, the instrumenter or the page's code. One
 * stand-in: the test's server receives the uploads at `POST /reports`,
 * because no ingest route accepts browser error reports yet; it records
 * each request as received and answers 204, which is all the reporter reads
 * of an answer.
 *
 * Needs headless Chromium and playwright-core (`PLAYWRIGHT_CORE_PATH`,
 * `PLAYWRIGHT_BROWSERS_PATH`), which the dev shell provides; without them the
 * end-to-end cases fail, naming the shell, rather than skip.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";

import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { instrument } from "../../packages/instrumenter/src/index.js";
import type { ManifestSlice } from "../../packages/instrumenter/src/index.js";
import { injectBoundaryShim } from "../../packages/boundary-shim/src/index.js";
import { CONTROL_GLOBAL } from "../../packages/boundary-shim/src/browser/config.js";
import { REPLAY_GLOBAL } from "../../packages/boundary-shim/src/browser/replay-api.js";
import { PROTOCOL_GLOBAL } from "../../packages/boundary-conformance/src/protocol.js";
import { HOLE_TOKEN } from "../../packages/boundary-format/src/index.js";
import {
  type BrowserErrorReport,
  installErrorReporter,
  rawKeyDigest,
  scrubErrorReport,
} from "../../packages/runtime-browser/src/error-report.js";
import {
  BOUNDARY_RECORDER_GLOBALS,
  RECENT_EXECUTION_SCHEMA,
  RING_LIMITS,
  type RecentExecutionWindow,
  type WindowEvent,
  createRecentExecutionBuffer,
  encodeRingValue,
  installRecentExecutionRing,
  ringBounds,
  scrubRecentExecution,
  withholdValues,
} from "../../packages/runtime-browser/src/recent-execution.js";
import {
  HOLER_FORMS_BUDGET,
  holeForms,
  holeMatcher,
  holeText,
  holerFor,
} from "../../packages/runtime-browser/src/sensitive.js";
import {
  encodeValue,
  typeKindOf,
} from "../../packages/runtime-browser/src/value-encoding.js";
import {
  type Browser,
  type Page,
  REPO_ROOT,
  loadPlaywright,
} from "../boundary/harness.js";

const FIXTURE = path.join(__dirname, "fixtures", "recent-execution");
const RING_SRC = path.join(
  REPO_ROOT,
  "packages",
  "runtime-browser",
  "src",
  "recent-execution.ts",
);

/** What the visitor types into the password field. */
const PASSWORD = "Tr0ub4dor&3-horse";
/** A sensitive field's value the server sent (an HTML-safe text). */
const PREFILL = "Prefilled-Secret-9q7";
/** A bearer token the page's code puts into a header string. */
const TOKEN =
  "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ2aXNpdG9yIn0.c2lnbmF0dXJlLXNpZ24";

// ── Unit: the buffer, its bounds and the freeze ─────────────────────────

/** A clock the test moves by hand. */
function manualClock(start = 1000): { now: () => number; at: number } {
  const c = {
    at: start,
    now: () => c.at,
  };
  return c;
}

const stepsOf = (w: RecentExecutionWindow): number[] =>
  w.events
    .filter((e): e is WindowEvent & { kind: "Step" } => e.kind === "Step")
    .map((e) => e.siteId);

describe("recent-execution ring: bounds and freeze", () => {
  it("clamps the configured bounds to the documented ranges", () => {
    expect(ringBounds({})).toEqual({
      maxEvents: RING_LIMITS.maxEvents.default,
      maxAgeMs: RING_LIMITS.maxAgeMs.default,
      maxBytes: RING_LIMITS.maxBytes.default,
    });
    expect(ringBounds({ maxEvents: 1, maxAgeMs: 1, maxBytes: 1 })).toEqual({
      maxEvents: RING_LIMITS.maxEvents.min,
      maxAgeMs: RING_LIMITS.maxAgeMs.min,
      maxBytes: RING_LIMITS.maxBytes.min,
    });
    expect(
      ringBounds({ maxEvents: 1e9, maxAgeMs: 1e9, maxBytes: 1e12 }),
    ).toEqual({
      maxEvents: RING_LIMITS.maxEvents.max,
      maxAgeMs: RING_LIMITS.maxAgeMs.max,
      maxBytes: RING_LIMITS.maxBytes.max,
    });
    // Not a number: the default, never NaN or Infinity.
    expect(
      ringBounds({
        maxEvents: Number.NaN,
        maxAgeMs: Infinity,
        maxBytes: "4096" as unknown as number,
      }),
    ).toEqual({
      maxEvents: RING_LIMITS.maxEvents.default,
      maxAgeMs: RING_LIMITS.maxAgeMs.default,
      maxBytes: RING_LIMITS.maxBytes.default,
    });
    // Fractions are floored.
    expect(ringBounds({ maxEvents: 100.9 }).maxEvents).toBe(100);
  });

  it("keeps the newest maxEvents events and counts the rest as dropped", () => {
    const clock = manualClock();
    const buf = createRecentExecutionBuffer(
      ringBounds({ maxEvents: 16 }),
      clock.now,
    );
    for (let i = 0; i < 100; i++) buf.step(i);
    expect(buf.size).toBe(16);
    const w = buf.take();
    expect(w.schema).toBe(RECENT_EXECUTION_SCHEMA);
    expect(stepsOf(w)).toEqual(Array.from({ length: 16 }, (_, k) => 84 + k));
    expect(w.dropped).toBe(84);
    expect(w.max_events).toBe(16);
  });

  it("drops events older than maxAgeMs, measured back from the freeze", () => {
    const clock = manualClock();
    const buf = createRecentExecutionBuffer(
      ringBounds({ maxAgeMs: 1000 }),
      clock.now,
    );
    buf.step(1); // t = 1000
    clock.at += 400;
    buf.step(2); // t = 1400
    clock.at += 700;
    buf.step(3); // t = 2100: step 1 is now 1100 ms old
    clock.at += 200; // freeze at 2300: step 2 is 900 ms old
    const w = buf.take();
    expect(stepsOf(w)).toEqual([2, 3]);
    expect(w.dropped).toBe(1);
    // `ago_ms`: how long before the freeze, oldest first.
    expect(w.events.map((e) => e.ago_ms)).toEqual([900, 200]);
  });

  it("the freeze itself drops what aged since the last event", () => {
    const clock = manualClock();
    const buf = createRecentExecutionBuffer(
      ringBounds({ maxAgeMs: 1000 }),
      clock.now,
    );
    buf.step(1); // t = 1000
    clock.at += 600;
    buf.step(2); // t = 1600
    // Nothing runs for a while, then the error: no event was pushed since,
    // so only the freeze can drop step 1 (1500 ms old) and keep step 2.
    clock.at += 900;
    const w = buf.take();
    expect(stepsOf(w)).toEqual([2]);
    expect(w.dropped).toBe(1);
  });

  it("an id that is not a number is recorded as -1: nothing of the page's is kept", () => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0);
    let touched = 0;
    const hostile = {
      toJSON() {
        touched++;
        return "x".repeat(100_000);
      },
      valueOf() {
        touched++;
        return 7;
      },
    };
    buf.step(hostile as unknown as number);
    buf.enter(hostile as unknown as number, []);
    buf.ret(hostile as unknown as number, 1);
    buf.write(hostile as unknown as number, 1);
    const w = buf.take();
    const text = JSON.stringify(w);
    expect(touched).toBe(0);
    expect(w.events.map((e) => ("siteId" in e ? e.siteId : e.fnId))).toEqual([
      -1, -1, -1, -1,
    ]);
    expect(text.length).toBeLessThan(1000);
  });

  it("keeps the window within maxBytes of JSON, dropping the oldest", () => {
    const clock = manualClock();
    const bounds = ringBounds({ maxBytes: 4096 });
    const buf = createRecentExecutionBuffer(bounds, clock.now, {
      values: true,
    });
    const big = "x".repeat(200);
    for (let i = 0; i < 200; i++) buf.write(i, `${i}:${big}`);
    expect(buf.bytes).toBeLessThanOrEqual(4096);
    const w = buf.take();
    expect(w.dropped).toBeGreaterThan(0);
    expect(w.events.length + w.dropped).toBe(200);
    // The window as uploaded is within the bound (UTF-8 bytes of its events).
    const bytes = Buffer.byteLength(JSON.stringify(w.events), "utf8");
    expect(bytes).toBeLessThanOrEqual(4096);
    // The newest event is the last one written.
    const last = w.events[w.events.length - 1];
    expect(last.kind).toBe("Assignment");
    expect((last as { siteId: number }).siteId).toBe(199);
  });

  it("an event larger than the byte bound on its own is never kept", () => {
    const clock = manualClock();
    const buf = createRecentExecutionBuffer(
      ringBounds({ maxBytes: 4096 }),
      clock.now,
      { values: true },
    );
    buf.step(1);
    // Twenty-four strings of 256 code units, three UTF-8 bytes each.
    const huge = Array.from({ length: 8 }, () =>
      Array.from({ length: 3 }, () => "€".repeat(256)),
    );
    buf.write(2, huge);
    buf.step(3);
    const w = buf.take();
    expect(stepsOf(w)).toEqual([1, 3]);
    expect(w.dropped).toBe(1);
  });

  it("the freeze empties the ring: each event is uploaded at most once", () => {
    const clock = manualClock();
    const buf = createRecentExecutionBuffer(ringBounds({}), clock.now);
    buf.step(1);
    buf.step(2);
    expect(stepsOf(buf.take())).toEqual([1, 2]);
    buf.step(3);
    const second = buf.take();
    expect(stepsOf(second)).toEqual([3]);
    expect(second.dropped).toBe(0);
    expect(buf.take().events).toEqual([]);
  });

  it("records calls, returns, assignments and values, in order", () => {
    const clock = manualClock();
    const buf = createRecentExecutionBuffer(ringBounds({}), clock.now, {
      values: true,
    });
    buf.enter(4, ["a", 1]);
    buf.write(5, { k: true });
    buf.value("v", 2.5);
    buf.ret(4, null);
    const w = buf.take();
    expect(w.events.map((e) => e.kind)).toEqual([
      "Call",
      "Assignment",
      "Value",
      "Return",
    ]);
    expect(w.events[0]).toMatchObject({
      fnId: 4,
      args: [
        { value: "a", typeKind: "String" },
        { value: 1, typeKind: "Int" },
      ],
    });
    expect(w.events[3]).toMatchObject({
      fnId: 4,
      returnValue: { value: null, typeKind: "None" },
    });
    expect(w.values).toBe(true);
  });

  it("without values, records each value's type only", () => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0);
    buf.enter(4, [PASSWORD, 1, { a: 1 }]);
    buf.write(5, PASSWORD);
    buf.value("v", [1]);
    buf.ret(4, null);
    const w = buf.take();
    expect(w.values).toBe(false);
    expect(JSON.stringify(w)).not.toContain(PASSWORD);
    expect(w.events).toEqual([
      {
        ago_ms: 0,
        kind: "Call",
        fnId: 4,
        args: [
          { typeKind: "String" },
          { typeKind: "Int" },
          { typeKind: "Struct" },
        ],
      },
      {
        ago_ms: 0,
        kind: "Assignment",
        siteId: 5,
        value: { typeKind: "String" },
      },
      { ago_ms: 0, kind: "Value", name: "v", value: { typeKind: "Seq" } },
      { ago_ms: 0, kind: "Return", fnId: 4, returnValue: { typeKind: "None" } },
    ]);
  });

  it("a value's type is the one the full encoding gives it", () => {
    const samples: unknown[] = [
      undefined,
      null,
      true,
      0,
      1.5,
      Number.NaN,
      -Infinity,
      "s",
      10n,
      Symbol("x"),
      () => 1,
      new Date(0),
      /r/,
      new Error("e"),
      [1],
      { a: 1 },
      new Map(),
    ];
    for (const v of samples) {
      expect(typeKindOf(v), String(typeof v)).toBe(encodeValue(v).typeKind);
    }
  });
});

describe("recent-execution ring: value encoding limits", () => {
  it("cuts strings, depth, entries and arguments", () => {
    const s = encodeRingValue("y".repeat(1000));
    expect((s.value as string).length).toBe(RING_LIMITS.maxString);
    const deep = encodeRingValue({ a: { b: { c: { d: 1 } } } });
    expect(JSON.stringify(deep)).toContain("[depth limit]");
    expect(JSON.stringify(deep)).not.toContain('"d"');
    const wide = encodeRingValue(Array.from({ length: 50 }, (_, i) => i));
    expect((wide.value as unknown[]).length).toBe(
      RING_LIMITS.maxEntries + 1, // the entries kept, then "[... n more]"
    );
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0);
    buf.enter(
      1,
      Array.from({ length: 20 }, (_, i) => i),
    );
    const call = buf.take().events[0] as { args: unknown[] };
    expect(call.args.length).toBe(RING_LIMITS.maxArgs);
  });

  it("never throws on a hostile value", () => {
    const hostile = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("no keys");
        },
      },
    );
    expect(() => encodeRingValue(hostile)).not.toThrow();
    const getter = {
      get boom(): number {
        throw new Error("getter");
      },
    };
    expect(JSON.stringify(encodeRingValue(getter))).toContain("[access error]");
  });
});

/**
 * What the page remembers while a visitor edits the middle of a long text:
 * each value differs from the rest past its middle, so they share little,
 * and preparing them all would take seconds and hundreds of megabytes.
 */
function middleEdits(): string[] {
  const base = "lorem ipsum dolor sit amet ".repeat(40).slice(0, 1000);
  const out: string[] = [];
  for (let i = 0; i < 1024; i++) {
    out.push(
      `${base.slice(0, 500)}${"x".repeat(i)}${base.slice(500)}`.slice(
        0,
        1000 + (i % 7),
      ),
    );
  }
  return out;
}

/** `window` scrubbed, which must be within the freeze's budget. */
function scrubbed_(
  window: RecentExecutionWindow,
  holes: readonly string[],
): RecentExecutionWindow {
  const out = scrubRecentExecution(window, holes);
  expect(out, "the window is scrubbed, not withheld").toBeDefined();
  return out!;
}

describe("recent-execution ring: the window's scrubbing", () => {
  const window = (): RecentExecutionWindow => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.step(1);
    buf.write(2, PASSWORD);
    buf.write(3, `Bearer ${TOKEN}`);
    buf.enter(4, [PASSWORD, `user=${encodeURIComponent(PASSWORD)}`]);
    buf.write(5, { user: "visitor", secret: "not-the-password", note: "ok" });
    buf.value("apiKey", "plain-looking");
    buf.write(6, "Zk3q9XbT2mWv7LpR4sYd8NcH");
    buf.ret(4, "nothing to hide");
    return buf.take();
  };

  it("holes sensitive values in every encoded form, wherever they are", () => {
    const scrubbed = scrubbed_(window(), [PASSWORD]);
    const text = JSON.stringify(scrubbed);
    expect(text).not.toContain(PASSWORD);
    expect(text).not.toContain(encodeURIComponent(PASSWORD));
    const ev = scrubbed.events;
    expect(ev[1]).toMatchObject({ value: { value: HOLE_TOKEN } });
    expect(ev[3]).toMatchObject({
      args: [{ value: HOLE_TOKEN }, { value: `user=${HOLE_TOKEN}` }],
    });
  });

  it("redacts credentials: bearer tokens, secret-named keys, token-shaped strings", () => {
    const scrubbed = scrubbed_(window(), []);
    const text = JSON.stringify(scrubbed);
    expect(text).not.toContain(TOKEN);
    expect(text).not.toContain("not-the-password");
    expect(text).not.toContain("plain-looking");
    expect(text).not.toContain("Zk3q9XbT2mWv7LpR4sYd8NcH");
    const ev = scrubbed.events;
    expect(ev[2]).toMatchObject({ value: { value: "Bearer <secret>" } });
    // An object's secret-named field: its value, whatever it looks like.
    const fields = (
      ev[4] as {
        value: { value: { fields: { name: string; value: unknown }[] } };
      }
    ).value.value.fields;
    expect(fields.find((f) => f.name === "secret")?.value).toEqual({
      value: "<secret>",
      typeKind: "Raw",
    });
    // Its other fields as recorded.
    expect(fields.find((f) => f.name === "note")?.value).toEqual({
      value: "ok",
      typeKind: "String",
    });
    expect(ev[5]).toMatchObject({
      name: "apiKey",
      value: { value: "<secret>", typeKind: "Raw" },
    });
    expect(ev[6]).toMatchObject({ value: { value: "<token>" } });
    // What is not a credential is kept as recorded.
    expect(ev[7]).toMatchObject({
      returnValue: { value: "nothing to hide", typeKind: "String" },
    });
  });

  it("holes values derived from a sensitive value: prefixes, characters, case, separators, numbers", () => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.write(1, "Tr"); // a prefix read while typing
    buf.write(2, "u"); // one character of it
    buf.write(3, PASSWORD.toLowerCase());
    buf.write(4, "4111111111111111"); // the card, its spaces stripped
    buf.write(5, 123); // the PIN, parsed
    buf.write(6, "visitor"); // not derived: kept
    buf.write(7, 42); // not derived: kept
    buf.write(8, ""); // nothing to hole
    const scrubbed = scrubbed_(buf.take(), [
      PASSWORD,
      "4111 1111 1111 1111",
      "0123",
    ]);
    const values = scrubbed.events.map(
      (e) => (e as { value: { value: unknown } }).value.value,
    );
    expect(values).toEqual([
      HOLE_TOKEN,
      HOLE_TOKEN,
      HOLE_TOKEN,
      HOLE_TOKEN,
      HOLE_TOKEN,
      "visitor",
      42,
      "",
    ]);
  });

  /** The largest window the ring can be configured to keep. */
  const largest = ringBounds({
    maxEvents: RING_LIMITS.maxEvents.max,
    maxBytes: RING_LIMITS.maxBytes.max,
  });

  it("holes what a page keeps of a typed value after stripping its punctuation", () => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.write(1, "15551234567"); // the phone number, digits only
    buf.write(2, 15551234567); // ... parsed
    buf.write(3, "12311990"); // the birth date, digits only
    buf.write(4, "4111.1111.1111.1111"); // the card, dashes made dots
    buf.write(5, Number("6212345678901234567")); // a 19-digit card, rounded
    buf.write(6, "6212345678901234567"); // ... and as typed, digits only
    buf.write(7, "+1 (555)"); // a prefix with its punctuation
    buf.write(8, "4111-1111"); // the card's first two groups
    buf.write(9, "visitor@example.com"); // not derived: kept
    buf.write(10, 2.5); // not derived: kept
    buf.write(11, Number.MAX_VALUE); // a huge number not derived: kept
    buf.write(12, 25e19); // a huge round number: too few digits to tell
    buf.write(13, "&"); // a password's symbols, read one key at a time
    buf.write(14, "!");
    buf.write(15, "%^&");
    buf.write(16, "\u{1F511}"); // an emoji of a password
    buf.write(17, Number("6200000000000000005")); // zeros kept by rounding
    buf.write(18, Number("6212345678901299999")); // rounding carried
    buf.write(19, Number("9123999999999999")); // carried into its 4th digit
    buf.write(20, Number("9999999999999999")); // carried into a new digit
    const scrubbed = scrubbed_(buf.take(), [
      "+1 (555) 123-4567",
      "12/31/1990",
      "4111-1111-1111-1111",
      "6212 3456 7890 1234 567",
      "Tr0ub4dor&3!",
      "!@#$%^&*()",
      "open \u{1F511} sesame",
      "6200000000000000005",
      "6212345678901299999",
      "9123999999999999",
      "9999999999999999",
    ]);
    const values = scrubbed.events.map(
      (e) => (e as { value: { value: unknown } }).value.value,
    );
    expect(values).toEqual([
      ...Array.from({ length: 8 }, () => HOLE_TOKEN),
      "visitor@example.com",
      2.5,
      Number.MAX_VALUE,
      25e19,
      ...Array.from({ length: 8 }, () => HOLE_TOKEN),
    ]);
  });

  it("holes a sensitive value used as a value's name or an object's key", () => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.value(`seen:${PASSWORD}`, 1);
    buf.write(1, { [PASSWORD]: true, [`k-${PASSWORD}`]: 2, plain: 3 });
    const scrubbed = scrubbed_(buf.take(), [PASSWORD]);
    expect(leaksPassword(JSON.stringify(scrubbed))).toBe(false);
    expect(scrubbed.events[0]).toMatchObject({ name: `seen:${HOLE_TOKEN}` });
    const names = (
      scrubbed.events[1] as {
        value: { value: { fields: { name: string }[] } };
      }
    ).value.value.fields.map((f) => f.name);
    expect(names).toEqual([HOLE_TOKEN, `k-${HOLE_TOKEN}`, "plain"]);
  });

  it("scrubs a full window at the largest bounds against a long typed text, at a cost that does not grow with what was remembered", () => {
    // The ring remembers each value a sensitive field held while typed: a
    // visitor's paragraph in an undeclared textarea leaves hundreds of
    // prefixes. The freeze runs in the error's listener on the page's
    // thread, so its scrubbing must not grow with values times texts.
    const typed = Array.from(
      { length: 1100 },
      (_, i) => "lorem ipsum dolor sit amet "[i % 27],
    ).join("");
    /** `count` prefixes of what was typed, of lengths spread over it. */
    const prefixes = (count: number): string[] =>
      Array.from({ length: count }, (_, k) =>
        typed.slice(0, 4 + Math.round((k * (typed.length - 4)) / (count - 1))),
      ).reverse();
    const buf = createRecentExecutionBuffer(largest, () => 0, {
      values: true,
    });
    for (let i = 0; i < 20_000; i++) {
      buf.write(
        i,
        i % 8 === 0
          ? { id: i, label: `row ${i}` }
          : i % 8 === 1
            ? // Holed through the matcher (not derived as a whole).
              `Draft: ${typed.slice(0, 4 + (i % 200))}`
            : `item-${i}`,
      );
    }
    const window = buf.take();
    expect(window.events.length).toBeGreaterThan(3000);
    /** The fastest of three scrubs against `count` remembered prefixes. */
    const time = (count: number): number => {
      const remembered = prefixes(count);
      let best = Infinity;
      for (let k = 0; k < 3; k++) {
        const started = performance.now();
        const scrubbed = scrubbed_(window, remembered);
        best = Math.min(best, performance.now() - started);
        expect(scrubbed.events.length).toBe(window.events.length);
        // Vacuity guard: the matcher's match path ran.
        expect(JSON.stringify(scrubbed)).toContain(`Draft: ${HOLE_TOKEN}`);
      }
      return best;
    };
    const few = time(32);
    const many = time(1024);
    expect(many).toBeLessThan(2000);
    // A cost of values times texts is about 30 times higher with 1024;
    // preparing the values (not the texts) grows a few times.
    expect(many).toBeLessThan(Math.max(12 * few, few + 300));
  });

  it("scrubs a window of long runs at the largest bounds against a typed run of one character within a few hundred milliseconds", () => {
    // The worst input for matching from each position: every remembered
    // prefix of the typed text matches at every position of every text.
    const typed = " ".repeat(1100);
    const remembered: string[] = [];
    for (let n = 1024 + 3; n >= 4; n--) remembered.push(typed.slice(0, n));
    const buf = createRecentExecutionBuffer(largest, () => 0, {
      values: true,
    });
    for (let i = 0; i < 20_000; i++) buf.write(i, `x${" ".repeat(250)}${i}`);
    const window = buf.take();
    expect(window.events.length).toBeGreaterThan(1200);
    const started = performance.now();
    const scrubbed = scrubRecentExecution(window, remembered);
    const ms = performance.now() - started;
    expect(JSON.stringify(scrubbed)).toContain(`x${HOLE_TOKEN}`);
    expect(ms).toBeLessThan(2000);
  });

  it("the ring's holing is holeText's, prepared once", () => {
    // Overlapping forms of equal length are taken in the values' order,
    // as holeText takes them: in another order this leaves "aba" of
    // "abaa" in the clear.
    const values = ["babaa", "ababa", "abaa"];
    expect(holeMatcher(values)!("abaababaa")).toBe(
      holeText("abaababaa", values),
    );
    expect(holeText("abaababaa", values)).toBe(HOLE_TOKEN + HOLE_TOKEN);
    // A form that straddles a hole token's edge, which holeText's loop
    // finds after an earlier replacement.
    const edge = ["XXXXXXXX", "\uFDD1abc"];
    expect(holeMatcher(edge)!("XXXXXXXXabcd")).toBe(
      holeText("XXXXXXXXabcd", edge),
    );
    // A value that is another's encoded form near the token's edge: the
    // form occurs twice in holeText's list, and its second replacement
    // finds what the first made.
    const twice = ['\uFDD1\\"a', '\uFDD1"a'];
    expect(holeMatcher(twice)!('\uFDD1\\"a\\"a')).toBe(
      holeText('\uFDD1\\"a\\"a', twice),
    );
    expect(holeMatcher(["ct:h", "ct:h"])!("ct:h")).toBe(
      holeText("ct:h", ["ct:h", "ct:h"]),
    );
    // Dense overlaps: few symbols (with those the encodings and the hole
    // token use), many values, prefixes, values that are other values'
    // encoded forms, and texts made of whole and overlapping values.
    // mulberry32 (https://gist.github.com/tommyettinger/46a874533244883189143505d203312c):
    // the low bits of a power-of-two linear congruential generator repeat
    // with a short period, which would leave most branches untried.
    let seed = 7;
    const rnd = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    let alphabet = "abc";
    const word = (min: number, max: number): string => {
      let w = "";
      for (let n = min + rnd(max - min + 1); n > 0; n--) {
        w += alphabet[rnd(alphabet.length)];
      }
      return w;
    };
    const alphabets = [
      "abc",
      "ab%",
      "a \uFDD1",
      "ab",
      '\\"+%25\uFDD1',
      "ct:hole\uFDD0\uFDD1",
    ];
    const tried = { pieces: 0, overlapping: 0, encoded: 0, holed: 0 };
    for (let it = 0; it < 30_000; it++) {
      alphabet = alphabets[it % alphabets.length];
      const vs: string[] = [];
      for (let n = 1 + rnd(30); n > 0; n--) vs.push(word(4, 8));
      if (rnd(2) === 0) vs.push(...vs.map((v) => v.slice(0, 4 + rnd(3))));
      if (rnd(2) === 0) {
        tried.encoded++;
        const v = vs[rnd(vs.length)];
        vs.push(JSON.stringify(v).slice(1, -1));
        try {
          vs.push(encodeURIComponent(v));
        } catch {
          // A lone surrogate.
        }
      }
      vs.sort((a, b) => b.length - a.length);
      let text: string;
      if (rnd(2) === 0) {
        const n = 1 + rnd(4);
        if (n > 1) tried.pieces++;
        text = Array.from({ length: n }, () =>
          rnd(2) === 0 ? vs[rnd(vs.length)] : word(0, 6),
        ).join("");
      } else {
        // Values overlapping: each next one starts inside the last.
        tried.overlapping++;
        text = vs
          .slice(0, 2 + rnd(3))
          .reduce((t, v) => t.slice(0, t.length - rnd(4)) + v, "");
      }
      const expected = holeText(text, vs);
      if (expected !== text) tried.holed++;
      expect(holeMatcher(vs)!(text), JSON.stringify({ vs, text })).toBe(
        expected,
      );
    }
    // Vacuity guard: every kind of case was tried, many times.
    expect(tried.pieces).toBeGreaterThan(5000);
    expect(tried.overlapping).toBeGreaterThan(10_000);
    expect(tried.encoded).toBeGreaterThan(10_000);
    expect(tried.holed).toBeGreaterThan(15_000);
  });

  it("a report or a window is holed with the values no longer than its longest text, exactly as with all", () => {
    // A value longer than every text holed cannot be in any of them, and
    // each of its forms is at least as long: holeText tries those first,
    // on texts it has not changed yet, so leaving them out changes
    // nothing.
    let seed = 11;
    const rnd = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const word = (min: number, max: number): string => {
      let w = "";
      for (let n = min + rnd(max - min + 1); n > 0; n--)
        w += "ab %\uFDD1"[rnd(5)];
      return w;
    };
    for (let it = 0; it < 5000; it++) {
      const vs = Array.from({ length: 1 + rnd(20) }, () => word(4, 16)).sort(
        (a, b) => b.length - a.length,
      );
      const texts = Array.from({ length: 1 + rnd(4) }, () =>
        rnd(2) === 0 ? vs[rnd(vs.length)] + word(0, 4) : word(0, 12),
      );
      const longest = Math.max(...texts.map((t) => t.length));
      const kept = vs.filter((v) => v.length <= longest);
      for (const t of texts) {
        expect(holeText(t, kept), JSON.stringify({ vs, t })).toBe(
          holeText(t, vs),
        );
      }
    }
  });

  it("an error report's holing costs what its texts can hold, however long the values", () => {
    // A 20,000-character draft in Chinese, edited 1,024 times in its
    // middle: each value's URI form is nine times its length, so the forms
    // alone would be 200 million code units. The report's texts are short.
    let draft = "\u6211\u4eec\u7684\u4ea7\u54c1".repeat(4000);
    const values: string[] = [];
    for (let k = 0; k < 1024; k++) {
      draft = draft.slice(0, 10_000) + "\u5b57" + draft.slice(10_000);
      values.push(draft);
    }
    values.reverse();
    const started = performance.now();
    const r = scrubErrorReport(
      {
        kind: "error",
        errorClass: "TypeError",
        message: `x is undefined near ${values[0].slice(0, 30)}`,
        frames: [{ url: "https://x.example/a.js", line: 1, col: 1, fn: "go" }],
        pageUrl: "https://x.example/compose",
        traceparent: null,
        occurredAtUnixMs: 0,
      },
      { headers: [], queryKeys: [] },
      values,
    );
    expect(performance.now() - started).toBeLessThan(500);
    expect(r.frames[0].fn).toBe("go");
  });

  it("finding the forms in a text costs its length, not its length times the forms", () => {
    const run = " ".repeat(1100);
    const remembered: string[] = [];
    for (let n = 1027; n >= 4; n--) remembered.push(run.slice(0, n));
    const hole = holeMatcher(remembered)!;
    const text = " ".repeat(100_000);
    const started = performance.now();
    const out = hole(text);
    const ms = performance.now() - started;
    expect(out).not.toMatch(/ {4}/);
    expect(ms).toBeLessThan(250);
  });

  it("a freeze whose sensitive values exceed its budget withholds the window", () => {
    const remembered = middleEdits();
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    for (let i = 0; i < 4000; i++) buf.write(i, `item-${i}`);
    const window = buf.take();
    const started = performance.now();
    expect(holeMatcher(remembered)).toBeUndefined();
    expect(scrubRecentExecution(window, remembered)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(2000);
    // holeText still holes, by itself.
    expect(holeText(`note: ${remembered[3]}`, remembered)).toBe(
      `note: ${HOLE_TOKEN}`,
    );
  });

  it("a matcher whose values would take too long to walk is refused, quickly", () => {
    // The prefixes a 10,000-character text typed in order leaves: their
    // states are shared, but walking every one costs its length.
    const typed = "lorem ipsum dolor sit amet ".repeat(400).slice(0, 10_000);
    const remembered = Array.from({ length: 1024 }, (_, k) =>
      typed.slice(0, 10_000 - k),
    );
    const started = performance.now();
    expect(holeMatcher(remembered)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("the window's longest text is found in every place a text is holed", () => {
    // In each case only one place holds the password, and no other text
    // of the window is as long: the window's matcher must be made with it.
    const pw = "Tr0ub4dor&3-horse";
    const cases: [
      string,
      (b: ReturnType<typeof createRecentExecutionBuffer>) => void,
      string,
    ][] = [
      ["a Value's name", (b) => b.value(`seen:${pw}`, 1), `seen:${HOLE_TOKEN}`],
      [
        "an object's key",
        (b) => b.write(1, { [`k-${pw}`]: 2 }),
        `k-${HOLE_TOKEN}`,
      ],
      [
        "an array's element",
        (b) => b.write(1, [1, `k-${pw}`]),
        `k-${HOLE_TOKEN}`,
      ],
      ["a call's argument", (b) => b.enter(1, [`a-${pw}`]), `a-${HOLE_TOKEN}`],
      ["a return value", (b) => b.ret(1, `r-${pw}`), `r-${HOLE_TOKEN}`],
    ];
    for (const [where, record, holed] of cases) {
      const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
        values: true,
      });
      buf.write(9, "ok");
      record(buf);
      const text = JSON.stringify(scrubbed_(buf.take(), [pw]));
      expect(leaksPassword(text), where).toBe(false);
      expect(text, where).toContain(JSON.stringify(holed).slice(1, -1));
    }
    // A number whose text holds a sensitive value it is not derived from.
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.write(1, 1234567890123);
    expect(
      (
        scrubbed_(buf.take(), ["56789"]).events[0] as {
          value: { value: unknown };
        }
      ).value.value,
    ).toBe(HOLE_TOKEN);
  });

  it("past its budget, the report's holer holes a text exactly or, if it is as long as a value left out, whole", () => {
    // mulberry32, as above.
    let seed = 11;
    const rnd = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const word = (n: number, alphabet: string): string => {
      let w = "";
      for (; n > 0; n--) w += alphabet[rnd(alphabet.length)];
      return w;
    };
    for (let round = 0; round < 1; round++) {
      // Long values whose forms exceed the budget (some encode to three
      // times their length), and short ones every text can hold.
      const values: string[] = [];
      for (let k = 0; k < 110; k++) {
        values.push(
          word(20_000 + rnd(50_000), k % 3 === 0 ? "ab\u00e9" : "abcd"),
        );
      }
      for (let k = 0; k < 6; k++) values.push(word(4 + rnd(4), "abcd"));
      values.sort((x, y) => y.length - x.length);
      let units = 0;
      for (const v of values)
        units += holeForms([v]).reduce((n, f) => n + f.length, 0);
      expect(units).toBeGreaterThan(2 * HOLER_FORMS_BUDGET); // not vacuous
      // Every value is a text too, the first left out among them.
      const texts = [...values];
      for (let k = 0; k < 12; k++) {
        const v = values[rnd(values.length)];
        const at = rnd(v.length);
        texts.push(`x${v.slice(at, at + 1 + rnd(30_000))}y`);
      }
      texts.push(values[3] + values[7]);
      const hole = holerFor(values, texts);
      let whole = Infinity;
      let exactLongest = 0;
      for (const t of texts) {
        const got = hole(t);
        const exact = holeText(t, values);
        if (got === exact) {
          if (exact !== HOLE_TOKEN)
            exactLongest = Math.max(exactLongest, t.length);
          continue;
        }
        // Not exact: holed whole, never a text the values leave alone.
        expect(got).toBe(HOLE_TOKEN);
        whole = Math.min(whole, t.length);
      }
      // Holed whole only past a length every shorter text is exact under,
      // and some texts are (the budget was reached).
      expect(whole).toBeLessThan(Infinity);
      expect(exactLongest).toBeLessThan(whole);
      expect(exactLongest).toBeGreaterThan(1_000);
    }
  });

  it("past the matcher's budget, a report text the forms would take too long to search is holed whole", () => {
    // mulberry32, as above.
    let seed = 5;
    const rnd = (n: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * n);
    };
    const word = (n: number): string => {
      let w = "";
      for (; n > 0; n--) w += 'abcdefghij "!'[rnd(13)];
      return w;
    };
    // A thousand short values that share little (four forms each, too many
    // automaton states) and one long one, which sets where texts are holed
    // whole far beyond the message's length.
    const short: string[] = [];
    for (let k = 0; k < 1023; k++) short.push(word(24));
    expect(holeMatcher(short)).toBeUndefined(); // the forms' path, not vacuous
    const values = [word(1_500_000), ...short];
    const message = word(1_499_999);
    const started = performance.now();
    const hole = holerFor(values, [message, "a"]);
    const holed = hole(message);
    expect(performance.now() - started).toBeLessThan(500);
    expect(holed).toBe(HOLE_TOKEN);
    // A short text is still holed exactly.
    const text = `at ${short[7]} and ${short[900].slice(3)}`;
    expect(hole(text)).toBe(holeText(text, values));
    expect(hole(text)).toContain(HOLE_TOKEN);
  });

  it("an error's long raw key is kept as a digest that two different keys do not share", () => {
    expect(rawKeyDigest('["error","Error","x",null]')).toBe(
      '["error","Error","x",null]',
    );
    // Two keys that differ only in the top bit of some characters: one
    // FNV-1a hash carries such a difference only upward, so two of them
    // with the same prime collided after half a million tries.
    const mark = (bits: number): string => {
      let s = "";
      for (let i = 0; i < 22; i++) {
        s += String.fromCharCode((bits >> i) & 1 ? 0xce00 : 0x4e00);
      }
      return `["error","Error","${"x".repeat(17_000)} ${s}",null]`;
    };
    const one = rawKeyDigest(mark(15_488));
    const two = rawKeyDigest(mark(533_504));
    expect(one.startsWith("#")).toBe(true);
    expect(one).not.toBe(two);
    // No two of many keys that differ in such bits share a digest.
    const digests = new Set<string>();
    for (let bits = 0; bits < 1 << 12; bits++)
      digests.add(rawKeyDigest(mark(bits)));
    expect(digests.size).toBe(1 << 12);
  });

  it("an error report with a text as long as the remembered values stays within its budget, holing that text whole", () => {
    // The Chinese draft edited in its middle, and an error message that
    // carries a server's 30,000-character answer: every value could be in
    // the message, and their forms would be 200 million code units.
    let draft = "\u6211\u4eec\u7684\u4ea7\u54c1".repeat(4000);
    const values: string[] = [];
    for (let k = 0; k < 1024; k++) {
      draft = draft.slice(0, 10_000) + "\u5b57" + draft.slice(10_000);
      values.push(draft);
    }
    values.reverse();
    const answer = "<html>" + "x".repeat(30_000) + "</html>";
    const started = performance.now();
    const r = scrubErrorReport(
      {
        kind: "unhandledrejection",
        errorClass: "Error",
        message: answer,
        frames: [
          {
            url: "https://x.example/a.js",
            line: 1,
            col: 1,
            fn: `go ${values[9].slice(0, 6)}`,
          },
        ],
        pageUrl: "https://x.example/compose",
        traceparent: null,
        occurredAtUnixMs: 0,
      },
      { headers: [], queryKeys: [] },
      // Short values too, which every text is holed with.
      [...values, "\u6211\u4eec\u7684\u4ea7"],
    );
    expect(performance.now() - started).toBeLessThan(500);
    // The message, as long as the values the budget left out, is holed
    // whole; the frame's name is holed with the values that fit.
    expect(r.message).toBe(HOLE_TOKEN);
    expect(r.frames[0].fn).toBe(`go ${HOLE_TOKEN}\u54c1\u6211`);
    // Exactly as all the values hole it: none of the long ones is in it.
    expect(r.frames[0].fn).toBe(
      holeText(`go ${values[9].slice(0, 6)}`, [
        ...values,
        "\u6211\u4eec\u7684\u4ea7",
      ]),
    );
  });

  it("a window is scrubbed with the values its texts can hold, so long values do not withhold it", () => {
    // 1,000 Chinese characters typed in order: their URI forms are nine
    // times as long, too many for the matcher together, but the window's
    // texts are at most a few hundred characters.
    const typed = "\u6211\u4eec\u7684\u4ea7\u54c1".repeat(200);
    const values: string[] = [];
    for (let n = typed.length; n >= 4 && values.length < 1024; n--) {
      values.push(typed.slice(0, n));
    }
    expect(holeMatcher(values)).toBeUndefined();
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.write(1, `note: ${typed.slice(0, 12)}!`);
    buf.write(2, encodeURIComponent(typed.slice(0, 8)));
    buf.write(3, "visitor");
    const scrubbed = scrubbed_(buf.take(), values);
    expect(
      scrubbed.events.map(
        (e) => (e as { value: { value: unknown } }).value.value,
      ),
    ).toEqual([`note: ${HOLE_TOKEN}!`, HOLE_TOKEN, "visitor"]);
  });

  it("values too long to fold within the budget withhold the window before folding", () => {
    // A 100,000-character draft edited in its middle: 100 million code
    // units of values, which would take seconds to fold.
    let draft = "lorem ipsum ".repeat(8400).slice(0, 100_000);
    const values: string[] = [];
    for (let k = 0; k < 1024; k++) {
      draft =
        draft.slice(0, 50_000) + "abcdefghij"[k % 10] + draft.slice(50_000);
      values.push(draft);
    }
    values.reverse();
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    for (let i = 0; i < 4000; i++) buf.write(i, `item-${i}`);
    const window = buf.take();
    const started = performance.now();
    expect(scrubRecentExecution(window, values)).toBeUndefined();
    expect(performance.now() - started).toBeLessThan(200);
  });

  it("values the matcher can prepare but whose folded text exceeds the budget withhold the window", () => {
    // A long run with a different last character each: one path of states
    // for the matcher, but no value is a prefix of another.
    const remembered = Array.from(
      { length: 1000 },
      (_, i) => `${"a".repeat(1000)}${String.fromCharCode(0x4e00 + i)}`,
    );
    expect(holeMatcher(remembered)).toBeDefined();
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    for (let i = 0; i < 4000; i++) buf.write(i, `item-${i}`);
    expect(scrubRecentExecution(buf.take(), remembered)).toBeUndefined();
  });

  it("an error report whose values exceed the matcher's budget is still holed, text by text", () => {
    const remembered = middleEdits();
    expect(holeMatcher(remembered)).toBeUndefined();
    const secret = remembered[3];
    const r = scrubErrorReport(
      {
        kind: "error",
        errorClass: "Error",
        message: `failed: ${secret}`,
        frames: [
          { url: "https://x.example/a.js", line: 1, col: 1, fn: secret },
        ],
        pageUrl: "https://x.example/p",
        traceparent: null,
        occurredAtUnixMs: 1,
      },
      { headers: [], queryKeys: [] },
      remembered,
    );
    expect(JSON.stringify(r)).not.toContain(secret.slice(0, 600));
    expect(r.frames[0].fn).toBe(HOLE_TOKEN);
  });

  it("an error report past the matcher's budget is holed within a few hundred milliseconds", () => {
    // A prefilled draft of 5,000 characters in an undeclared textarea, and
    // 1,100 characters typed into its middle: past the matcher's budget, so
    // each of the report's texts is holed with every value's forms.
    let draft = "the quick brown fox jumps over the lazy dog "
      .repeat(120)
      .slice(0, 5000);
    const remembered: string[] = [];
    let at = 2500;
    for (let k = 0; k < 1100; k++) {
      draft = draft.slice(0, at) + "abcdefghij"[k % 10] + draft.slice(at);
      at++;
      remembered.push(draft);
    }
    remembered.reverse();
    const values = remembered.slice(0, 1024);
    expect(holeMatcher(values)).toBeUndefined();
    const frames = Array.from({ length: 32 }, (_, i) => ({
      url: `https://cdn.example.com/assets/app.${i}.js`,
      line: 1,
      col: i,
      fn: i === 3 ? values[5] : `onClick${i}`,
    }));
    const started = performance.now();
    const r = scrubErrorReport(
      {
        kind: "error",
        errorClass: "TypeError",
        message: "x is undefined",
        frames,
        pageUrl: "https://example.com/compose",
        traceparent: null,
        occurredAtUnixMs: 0,
      },
      { headers: [], queryKeys: [] },
      values,
    );
    const ms = performance.now() - started;
    expect(r.frames[3].fn).toBe(HOLE_TOKEN);
    expect(ms).toBeLessThan(1000);
  });

  it("the derived test costs each text its length, however the folded values repeat", () => {
    // Values whose folded forms repeat a text's first letter every other
    // character, and many short keys that start with it: a substring
    // search over the joined values would retry at each repetition.
    const prefix = "ex ".repeat(62).slice(0, 54);
    const values: string[] = [];
    for (let i = 0; i < 1024; i++) {
      let t = prefix;
      for (
        let k = i;
        t.length < 62;
        k = Math.floor(k / 26) + i * 7 + t.length
      ) {
        t += String.fromCharCode(97 + (k % 26));
      }
      values.push(t);
    }
    const buf = createRecentExecutionBuffer(largest, () => 0, {
      values: true,
    });
    for (let i = 0; i < 40_000; i++) {
      const args: Record<string, string>[] = [];
      for (let j = 0; j < 8; j++) {
        const o: Record<string, string> = {};
        for (let k = 0; k < 8; k++) o[`e${k}q${j}`] = `eq${(i + k) % 97}`;
        args.push(o);
      }
      buf.enter(i, args);
    }
    const window = buf.take();
    const started = performance.now();
    scrubbed_(window, values);
    expect(performance.now() - started).toBeLessThan(1000);
  });

  it("keeps the scrubbed window within maxBytes, dropping the oldest", () => {
    const bounds = ringBounds({ maxBytes: 4096 });
    const buf = createRecentExecutionBuffer(bounds, () => 0, { values: true });
    // Numbers that are a sensitive value: each grows into the hole token.
    for (let i = 0; i < 400; i++) buf.write(i, 98765);
    const raw = buf.take();
    const rawBytes = Buffer.byteLength(JSON.stringify(raw.events), "utf8");
    expect(rawBytes).toBeLessThanOrEqual(4096);
    const scrubbed = scrubbed_(raw, ["98765"]);
    const bytes = Buffer.byteLength(JSON.stringify(scrubbed.events), "utf8");
    expect(bytes).toBeLessThanOrEqual(4096);
    // Holing grew it, so the oldest left and were counted.
    expect(scrubbed.events.length).toBeLessThan(raw.events.length);
    expect(scrubbed.dropped).toBe(
      raw.dropped + raw.events.length - scrubbed.events.length,
    );
    expect(scrubbed.events[scrubbed.events.length - 1]).toMatchObject({
      siteId: 399,
      value: { value: HOLE_TOKEN },
    });
  });

  it("withholding the values keeps each one's type and holes each Value's name", () => {
    const buf = createRecentExecutionBuffer(ringBounds({}), () => 0, {
      values: true,
    });
    buf.step(1);
    buf.enter(2, [PASSWORD, 42]);
    buf.write(3, { pw: PASSWORD });
    buf.value(`seen:${PASSWORD}`, PASSWORD);
    buf.ret(2, [PASSWORD]);
    const raw = buf.take();
    const w = withholdValues(raw);
    expect(w.values_withheld).toBe(true);
    expect(w.dropped).toBe(raw.dropped);
    expect(w.events).toEqual([
      { kind: "Step", siteId: 1, ago_ms: 0 },
      {
        kind: "Call",
        fnId: 2,
        args: [{ typeKind: "String" }, { typeKind: "Int" }],
        ago_ms: 0,
      },
      {
        kind: "Assignment",
        siteId: 3,
        value: { typeKind: "Struct" },
        ago_ms: 0,
      },
      {
        kind: "Value",
        name: HOLE_TOKEN,
        value: { typeKind: "String" },
        ago_ms: 0,
      },
      { kind: "Return", fnId: 2, returnValue: { typeKind: "Seq" }, ago_ms: 0 },
    ]);
    expect(leaksPassword(JSON.stringify(w))).toBe(false);
  });

  it("does not change the window it is given", () => {
    const w = window();
    const before = JSON.stringify(w);
    scrubbed_(w, [PASSWORD]);
    expect(JSON.stringify(w)).toBe(before);
  });
});

describe("recent-execution ring: the boundary recorders it refuses to run beside", () => {
  it("names the globals the shim, its replay and a cooperating framework publish", () => {
    // One name each, imported from where each recorder defines it, so a
    // rename there cannot silently reopen the gate.
    expect([...BOUNDARY_RECORDER_GLOBALS].sort()).toEqual(
      [CONTROL_GLOBAL, PROTOCOL_GLOBAL, REPLAY_GLOBAL].sort(),
    );
  });
});

describe("recent-execution ring: the install gates", () => {
  /** A window with only what the gates before the reporter read. */
  const bareWindow = (extra: Record<string, unknown> = {}) =>
    ({ navigator: {}, ...extra }) as unknown as Window & typeof globalThis;
  const reporter = {
    attachRecentExecution: () => true,
  } as unknown as Parameters<typeof installRecentExecutionRing>[0]["reporter"];

  it("an error reporter that is off accepts no ring", () => {
    for (const options of [
      {},
      { enabled: true, endpoint: "/reports" },
    ] as const) {
      // Disabled; or enabled under Do Not Track.
      const w = bareWindow(
        "enabled" in options ? { navigator: { doNotTrack: "1" } } : {},
      );
      const off = installErrorReporter({ ...options, window: w });
      expect(off.status().state).toBe("off");
      let released = 0;
      expect(
        off.attachRecentExecution(
          () => undefined,
          () => released++,
        ),
      ).toBe(false);
      // Nothing was attached, so nothing is released either.
      off.stop();
      expect(released).toBe(0);
    }
  });

  it("waits for its consent callback, and a refusal, a throw or a page's thenable turns it off", () => {
    const cases = [
      [undefined, { state: "waiting-for-consent", reason: undefined }],
      [() => false, { state: "off", reason: "consent-refused" }],
      [
        () => {
          throw new Error("no");
        },
        { state: "off", reason: "consent-refused" },
      ],
      // Only a native promise: a thenable would run the page's code.
      [
        () => ({ then: (ok: (v: boolean) => void) => ok(true) }),
        { state: "off", reason: "consent-refused" },
      ],
      [() => "yes", { state: "off", reason: "consent-refused" }],
    ] as const;
    for (const [consent, expected] of cases) {
      const w = bareWindow();
      const ring = installRecentExecutionRing({
        enabled: true,
        reporter,
        window: w,
        consent: consent as unknown as () => boolean,
      });
      expect(ring.status()).toMatchObject(expected);
      const ct = (w as unknown as { __ct: CtLike }).__ct;
      ct.write(2, PASSWORD);
      expect(ct.bufferedCount).toBe(0);
      expect(ring.status().recorded).toBe(0);
    }
  });

  it("a privacy signal or a boundary recorder that came while consent was asked keeps it off", async () => {
    for (const [extra, reason] of [
      [{ navigator: { globalPrivacyControl: true } }, "gpc"],
      [{ __ctBoundaryProtocol: { protocol: 1 } }, "boundary-recorder"],
    ] as const) {
      const w = bareWindow();
      let grant: (yes: boolean) => void = () => undefined;
      const ring = installRecentExecutionRing({
        enabled: true,
        reporter,
        window: w,
        consent: () =>
          new Promise<boolean>((r) => {
            grant = r;
          }),
      });
      expect(ring.status().state).toBe("waiting-for-consent");
      Object.assign(w, extra);
      grant(true);
      await new Promise((r) => setTimeout(r, 0));
      expect(ring.status()).toMatchObject({ state: "off", reason });
      const ct = (w as unknown as { __ct: CtLike }).__ct;
      ct.write(2, PASSWORD);
      expect(ring.status().recorded).toBe(0);
    }
  });

  it("the page's __ct is there when the consent callback is asked", () => {
    const w = bareWindow();
    let seen: unknown;
    installRecentExecutionRing({
      enabled: true,
      reporter,
      window: w,
      consent: () => {
        seen = (w as unknown as { __ct?: unknown }).__ct;
        return false;
      },
    });
    expect(seen).toBe((w as unknown as { __ct: unknown }).__ct);
    expect(seen).toBeDefined();
  });

  it("never replaces a __ct the page already has", () => {
    const existing = { step() {} };
    const w = bareWindow({ __ct: existing });
    const ring = installRecentExecutionRing({
      enabled: true,
      reporter,
      window: w,
    });
    expect(ring.status()).toMatchObject({ state: "off", reason: "ct-present" });
    expect((w as unknown as { __ct: unknown }).__ct).toBe(existing);
  });

  it("an off ring installs an inert __ct, so instrumented code runs", () => {
    for (const [options, reason] of [
      [{}, "disabled"],
      [{ enabled: true }, "no-reporter"],
      [{ enabled: true, reporter }, "boundary-recorder"],
    ] as const) {
      const w = bareWindow(
        reason === "boundary-recorder" ? { __ctReplay: {} } : {},
      );
      const ring = installRecentExecutionRing({ ...options, window: w });
      expect(ring.status()).toMatchObject({ state: "off", reason });
      const ct = (w as unknown as { __ct: CtLike }).__ct;
      ct.step(1);
      ct.enter(1, [PASSWORD]);
      ct.write(2, PASSWORD);
      expect(ct.ret(1, 5)).toBe(5);
      expect(ct.bufferedCount).toBe(0);
      expect(ring.status().recorded).toBe(0);
    }
  });
});

/** The `__ct` methods the gates' tests call. */
interface CtLike {
  step(siteId: number): void;
  enter(fnId: number, args: unknown[]): void;
  write(siteId: number, value: unknown): void;
  ret(fnId: number, value: unknown): unknown;
  readonly bufferedCount: number;
}

// ── End to end ──────────────────────────────────────────────────────────

/** A mutation of the shipped ring module: one exact replacement, or the build fails. */
interface Mutation {
  find: string;
  replace: string;
}

/**
 * The page's bundle (`fixtures/recent-execution/entry.ts`: the shipped
 * reporter and ring), with `mutation` applied to `recent-execution.ts` (the
 * falsifiers). A mutation whose text is not found exactly once fails the
 * build, so a falsifier can never pass by mutating nothing.
 */
async function buildBundle(mutation?: Mutation): Promise<string> {
  const plugins: esbuild.Plugin[] =
    mutation === undefined
      ? []
      : [
          {
            name: "mutate-recent-execution",
            setup(build) {
              build.onLoad({ filter: /recent-execution\.ts$/ }, (args) => {
                if (path.resolve(args.path) !== RING_SRC) return undefined;
                const src = fs.readFileSync(args.path, "utf8");
                const count = src.split(mutation.find).length - 1;
                if (count !== 1) {
                  throw new Error(
                    `mutation text found ${count} times in recent-execution.ts, expected once`,
                  );
                }
                return {
                  contents: src.replace(mutation.find, mutation.replace),
                  loader: "ts",
                };
              });
            },
          },
        ];
  const r = await esbuild.build({
    entryPoints: [path.join(FIXTURE, "entry.ts")],
    write: false,
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2020",
    logLevel: "warning",
    plugins,
  });
  return r.outputFiles[0].text;
}

/** The page's own script, instrumented by the shipped instrumenter. */
interface InstrumentedApp {
  source: string;
  code: string;
  manifest: ManifestSlice;
  /** The 1-based line of the source line carrying `marker`. */
  lineOf(marker: string): number;
}

function instrumentApp(): InstrumentedApp {
  const source = fs.readFileSync(path.join(FIXTURE, "app.js"), "utf8");
  const { code, manifestSlice } = instrument(source, { filename: "app.js" });
  const lines = source.split("\n");
  return {
    source,
    code,
    manifest: manifestSlice,
    lineOf(marker: string): number {
      const hits = lines
        .map((l, i) => (l.includes(marker) ? i + 1 : 0))
        .filter((n) => n > 0);
      if (hits.length !== 1) {
        throw new Error(
          `marker ${marker} is on ${hits.length} lines of app.js`,
        );
      }
      return hits[0];
    },
  };
}

/** One upload the server received. */
interface Upload {
  cookie: string | undefined;
  authorization: string | undefined;
  referer: string | undefined;
  contentType: string | undefined;
  body: string;
  report: BrowserErrorReport;
}

/** How a case's page is configured (the server's query). */
interface PageConfig {
  ring?: "on" | "off";
  /** The ring's `values` (on unless `off`). */
  values?: "on" | "off";
  /** Declare a cooperating framework's protocol after the ring started. */
  late?: "on";
  /** The page's code reads the field on each keystroke. */
  meter?: "on";
  /** The page's code clears the field before it throws. */
  clear?: "on";
  /** The page keeps what is typed as it is typed (`save`). */
  save?: "on";
  /** The ring (and the app after it) installed at DOMContentLoaded. */
  lateRing?: "on";
  /** The ring installed by a script in the body, after the field. */
  ringInBody?: "on";
  /** The password field comes with a value from the server. */
  prefill?: "on";
  consent?: "yes" | "no" | "none";
  /** The ring's own consent callback (to record at all): default yes. */
  ringConsent?: "yes" | "no" | "none" | "later";
  maxAgeMs?: number;
  maxEvents?: number;
  warm?: number;
  /** The reporter's `maxReports`. */
  maxReports?: number;
}

/** The page: the bundle, the reporter and the ring first, the app last. */
function pageHtml(config: PageConfig): string {
  const consent =
    config.consent === "no"
      ? "function (r) { window.__shown.push(r); return false; }"
      : config.consent === "none"
        ? "undefined"
        : "function (r) { window.__shown.push(r); return true; }";
  const ring: Record<string, unknown> = {
    enabled: config.ring !== "off",
    values: config.values !== "off",
  };
  if (config.maxAgeMs !== undefined) ring.maxAgeMs = config.maxAgeMs;
  if (config.maxEvents !== undefined) ring.maxEvents = config.maxEvents;
  // The configuration is the test's own, but it still goes into a script as
  // JSON with `<` escaped, never as text pasted into the page.
  const ringJson = JSON.stringify(ring).replace(/</g, "\\u003c");
  const ringConsent =
    config.ringConsent === "no"
      ? "function () { return false; }"
      : config.ringConsent === "none"
        ? "undefined"
        : config.ringConsent === "later"
          ? // Answered when the test calls window.__grantRing().
            "function () { return new Promise(function (r) { window.__grantRing = function () { r(true); }; }); }"
          : "function () { return true; }";
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>recent-execution fixture</title>
<script src="/ring.js"></script>
<script>
  window.__shown = [];
  window.__reporter = CtRing.installErrorReporter({
    enabled: true,
    endpoint: "/reports",
    consent: ${consent},${
      config.maxReports !== undefined
        ? `\n    maxReports: ${Number(config.maxReports)},`
        : ""
    }
  });
  var ringOptions = ${ringJson};
  ringOptions.reporter = window.__reporter;
  ringOptions.consent = ${ringConsent};
  ${
    config.lateRing === "on"
      ? `document.addEventListener("DOMContentLoaded", function () {
    window.__ring = CtRing.installRecentExecutionRing(ringOptions);
    var app = document.createElement("script");
    app.src = "/app.js";
    document.body.appendChild(app);
  });`
      : config.ringInBody === "on"
        ? ""
        : "window.__ring = CtRing.installRecentExecutionRing(ringOptions);"
  }
</script>
</head>
<body>
<input id="pw" type="password"${config.prefill === "on" ? ` value="${PREFILL}"` : ""}>
<button id="boom">boom</button>
${
  config.ringInBody === "on"
    ? // Still loading, but the field is there to be typed into.
      "<script>window.__ring = CtRing.installRecentExecutionRing(ringOptions);</script>"
    : ""
}
${
  config.late === "on"
    ? // A cooperating framework's bundle, loaded after the ring, declares
      // the protocol as JS-boundary recording's level 1 has it.
      `<script>globalThis.__ctBoundaryProtocol = { protocol: 1, framework: "late/0.0.0", capabilities: ["input"] };</script>`
    : ""
}
${config.lateRing === "on" ? "" : '<script src="/app.js"></script>'}
</body>
</html>
`;
}

/** One running server: a bundle (shipped or mutated) and its uploads. */
interface Server {
  origin: string;
  uploads: Upload[];
  stop(): Promise<void>;
}

const MAX_BODY = 2 * 1024 * 1024;

function startServer(bundle: string, app: InstrumentedApp): Promise<Server> {
  const uploads: Upload[] = [];
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://fixture");
    if (req.method === "POST" && url.pathname === "/reports") {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= MAX_BODY) chunks.push(c);
      });
      req.on("end", () => {
        if (size > MAX_BODY) {
          res.writeHead(413).end();
          return;
        }
        const body = Buffer.concat(chunks).toString("utf8");
        uploads.push({
          cookie: req.headers.cookie,
          authorization: req.headers.authorization,
          referer: req.headers.referer,
          contentType: req.headers["content-type"],
          body,
          report: JSON.parse(body) as BrowserErrorReport,
        });
        res.writeHead(204).end();
      });
      return;
    }
    if (req.method !== "GET") {
      res.writeHead(405).end();
      return;
    }
    const send = (type: string, text: string): void => {
      res.writeHead(200, {
        "Content-Type": `${type}; charset=utf-8`,
        "Cache-Control": "no-store",
        // The page sets a cookie, so an upload that carried one would show.
        "Set-Cookie": "session=s3cr3t-session-cookie; Path=/",
      });
      res.end(text);
    };
    const q = url.searchParams;
    const num = (k: string): number | undefined =>
      q.has(k) ? Number(q.get(k)) : undefined;
    const config: PageConfig = {
      ring: q.get("ring") === "off" ? "off" : "on",
      consent: (q.get("consent") as PageConfig["consent"]) ?? "yes",
      ringConsent:
        (q.get("ringConsent") as PageConfig["ringConsent"]) ?? undefined,
      maxAgeMs: num("maxAgeMs"),
      maxEvents: num("maxEvents"),
      maxReports: num("maxReports"),
      values: q.get("values") === "off" ? "off" : "on",
      late: q.get("late") === "on" ? "on" : undefined,
      save: q.get("save") === "on" ? "on" : undefined,
      lateRing: q.get("lateRing") === "on" ? "on" : undefined,
      ringInBody: q.get("ringInBody") === "on" ? "on" : undefined,
      prefill: q.get("prefill") === "on" ? "on" : undefined,
    };
    switch (url.pathname) {
      case "/page":
        return send("text/html", pageHtml(config));
      case "/shim-page":
        // The same page, recorded at the boundary: the shipped injector puts
        // the shim's bootstrap first in the head (it keeps its log in the
        // page, having no ingest to send it to).
        return send("text/html", injectBoundaryShim(pageHtml(config)));
      case "/ring.js":
        return send("text/javascript", bundle);
      case "/app.js":
        return send("text/javascript", app.code);
      default:
        res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as AddressInfo;
      resolve({
        origin: `http://127.0.0.1:${port}`,
        uploads,
        stop: () =>
          new Promise<void>((r) => {
            server.closeAllConnections();
            server.close(() => r());
          }),
      });
    });
  });
}

async function waitFor(cond: () => boolean, ms: number): Promise<boolean> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (cond()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return cond();
}

/** The reporter's status, as the page reads it. */
interface ReporterStatus {
  state: string;
  reason: string | undefined;
  captured: number;
  sent: number;
  accepted: number;
  declined: number;
  failed: number;
}

/** The ring's status, as the page reads it. */
interface RingStatus {
  state: string;
  reason: string | undefined;
  recorded: number;
  frozen: number;
}

/** How long a case waits for an upload that must not come. */
const NO_UPLOAD_GRACE_MS = 1500;

interface CaseResult {
  reporter: ReporterStatus;
  ring: RingStatus;
  shown: BrowserErrorReport[];
  uploads: Upload[];
  page: Page;
  close(): Promise<void>;
}

/**
 * Open `route` (with `caseId` and `config` as its query) in a fresh context,
 * with `initScript` run before the page's own scripts; wait `pauseMs`, type
 * the password, click the button whose handler throws, and return what the
 * reporter and the ring did and what the server received for the case.
 */
async function runCase(
  browser: Browser,
  s: Server,
  caseId: string,
  config: PageConfig,
  options: {
    route?: "/page" | "/shim-page";
    initScript?: string;
    pauseMs?: number;
    expectUpload?: boolean;
    /** Run in the page after it loaded, before the password is typed. */
    beforeType?: string;
    /** What is typed into the password field (default the password). */
    typed?: string;
    /** Run in the page after the password is typed, before the click. */
    afterType?: string;
  } = {},
): Promise<CaseResult> {
  const context = await browser.newContext();
  const page = await context.newPage();
  page.on("pageerror", () => undefined);
  if (options.initScript !== undefined) {
    await page.addInitScript({ content: options.initScript });
  }
  const q = new URLSearchParams({ case: caseId });
  for (const [k, v] of Object.entries(config)) {
    if (v !== undefined) q.set(k, String(v));
  }
  await page.goto(`${s.origin}${options.route ?? "/page"}?${q.toString()}`);
  await page.evaluate((token) => {
    (window as unknown as { __token: string }).__token = token;
  }, TOKEN);
  if (options.pauseMs !== undefined) {
    await new Promise((r) => setTimeout(r, options.pauseMs));
  }
  if (options.beforeType !== undefined) {
    await page.evaluate(options.beforeType);
  }
  await page.type("#pw", options.typed ?? PASSWORD);
  if (options.afterType !== undefined) {
    await page.evaluate(options.afterType);
  }
  await page.click("#boom");
  const forCase = (): Upload[] =>
    s.uploads.filter(
      (u) => new URL(u.report.page_url).searchParams.get("case") === caseId,
    );
  if (options.expectUpload === false) {
    await new Promise((r) => setTimeout(r, NO_UPLOAD_GRACE_MS));
  } else {
    await waitFor(() => forCase().length >= 1, 10_000);
  }
  const read = () =>
    page.evaluate(() => {
      const w = window as unknown as {
        __reporter: { status(): unknown };
        __ring: { status(): unknown };
        __shown: unknown[];
      };
      return {
        reporter: w.__reporter.status() as ReporterStatus,
        ring: w.__ring.status() as RingStatus,
        shown: w.__shown as BrowserErrorReport[],
      };
    });
  let seen = await read();
  // The server writes an upload down before it answers, so the page may
  // not have read the answer yet.
  const end = Date.now() + 10_000;
  while (
    Date.now() < end &&
    seen.reporter.accepted + seen.reporter.failed < seen.reporter.sent
  ) {
    await new Promise((r) => setTimeout(r, 50));
    seen = await read();
  }
  return {
    ...seen,
    uploads: forCase(),
    page,
    close: () => context.close(),
  };
}

/** The source line of each step of `w`, through the manifest. */
function stepLines(app: InstrumentedApp, w: RecentExecutionWindow): number[] {
  return w.events
    .filter((e): e is WindowEvent & { kind: "Step" } => e.kind === "Step")
    .map((e) => {
      const site = app.manifest.sites[e.siteId];
      expect(site, `site ${e.siteId} is in the manifest`).toBeDefined();
      expect(site.kind).toBe("step");
      return site.line;
    });
}

/** The names of the functions entered in `w`, in order. */
function callNames(app: InstrumentedApp, w: RecentExecutionWindow): string[] {
  return w.events
    .filter((e): e is WindowEvent & { kind: "Call" } => e.kind === "Call")
    .map((e) => app.manifest.functions[e.fnId].name);
}

/** The assignment of `target` in `w` (the last one), through the manifest. */
function assignmentOf(
  app: InstrumentedApp,
  w: RecentExecutionWindow,
  target: string,
): (WindowEvent & { kind: "Assignment" }) | undefined {
  return w.events
    .filter(
      (e): e is WindowEvent & { kind: "Assignment" } =>
        e.kind === "Assignment" &&
        (app.manifest.sites[e.siteId] as { target?: string }).target === target,
    )
    .pop();
}

/** Whether `needle` occurs in order (not necessarily adjacent) in `hay`. */
function inOrder(hay: readonly number[], needle: readonly number[]): boolean {
  let k = 0;
  for (const x of hay) if (k < needle.length && x === needle[k]) k++;
  return k === needle.length;
}

/** The password in any form a page or an encoder might have written it. */
function leaksPassword(text: string): boolean {
  return [
    PASSWORD,
    encodeURIComponent(PASSWORD),
    JSON.stringify(PASSWORD).slice(1, -1),
  ].some((f) => text.includes(f));
}

describe("recent-execution ring (real Chromium, an instrumented page)", () => {
  let browser: Browser;
  let app: InstrumentedApp;
  let shipped: Server;

  beforeAll(async () => {
    browser = await loadPlaywright().chromium.launch({ headless: true });
    app = instrumentApp();
    // Vacuity guard: the page's code is instrumented and calls `__ct`.
    expect(app.code).toContain("__ct.step(");
    expect(app.code).toContain("__ct.write(");
    shipped = await startServer(await buildBundle(), app);
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await shipped?.stop();
  });

  /**
   * Run `f` against a server of the bundle with `mutation` applied (a
   * falsifier). Built here, not with the shipped server, so that a mutation
   * applied by hand to the shipped source (whose text a falsifier then
   * cannot find) fails only the falsifiers, never the cases above them.
   */
  async function withMutated(
    mutation: Mutation,
    f: (s: Server) => Promise<void>,
  ): Promise<void> {
    const s = await startServer(await buildBundle(mutation), app);
    try {
      await f(s);
    } finally {
      await s.stop();
    }
  }

  it("e2e_browser_ring_buffer_upload_is_scrubbed", async () => {
    const r = await runCase(browser, shipped, "positive", {});
    try {
      expect(r.ring.state, "the ring is on").toBe("on");
      expect(r.ring.frozen, "the error froze the ring once").toBe(1);
      expect(r.reporter.captured).toBe(1);
      expect(r.uploads, "exactly one upload").toHaveLength(1);
      expect(r.reporter.accepted).toBe(1);
      const u = r.uploads[0];
      expect(u.contentType).toBe("application/json");
      // The report's own fields are the error reporter's, unchanged by the
      // window.
      expect(u.report.kind).toBe("error");
      expect(u.report.message).toBe("Uncaught Error: login failed");

      const w = u.report.recent_execution;
      expect(w, "the report carries the ring's window").toBeDefined();
      expect(w!.schema).toBe(RECENT_EXECUTION_SCHEMA);
      expect(w!.max_events).toBe(RING_LIMITS.maxEvents.default);
      expect(w!.max_age_ms).toBe(RING_LIMITS.maxAgeMs.default);
      expect(w!.max_bytes).toBe(RING_LIMITS.maxBytes.default);

      // The steps that led to the throw, as the page executed them,
      // resolved to their source lines through the manifest.
      const lines = stepLines(app, w!);
      const path = [
        app.lineOf("// READ-PASSWORD"),
        app.lineOf("// LOWER"),
        app.lineOf("// HEADER"),
        app.lineOf("// ATTEMPT"),
        app.lineOf("// CHECK"),
        app.lineOf("if (candidate.length > 3)"),
        app.lineOf("// THROW"),
      ];
      expect(
        inOrder(lines, path),
        `steps ${lines.join(",")} hold ${path.join(",")} in order`,
      ).toBe(true);
      expect(lines[lines.length - 1], "the last step is the throw").toBe(
        app.lineOf("// THROW"),
      );
      const calls = callNames(app, w!);
      expect(calls.slice(-2)).toEqual(["login", "checkPassword"]);
      // The page's load ran within the default age bound: its steps are in
      // the window too, before the click's (the positive side of the age
      // bound's case below).
      expect(calls).toContain("warmUp");
      expect(calls.indexOf("warmUp")).toBeLessThan(calls.indexOf("login"));
      // Oldest first: how long before the error never grows along the window.
      const agos = w!.events.map((e) => e.ago_ms);
      for (let k = 1; k < agos.length; k++) {
        expect(agos[k]).toBeLessThanOrEqual(agos[k - 1]);
      }
      expect(agos.every((a) => a >= 0)).toBe(true);
      expect(w!.dropped).toBe(0);

      // The password typed during the window: only a placeholder.
      expect(leaksPassword(u.body), "the password is not in the upload").toBe(
        false,
      );
      expect(assignmentOf(app, w!, "password")?.value).toEqual({
        value: HOLE_TOKEN,
        typeKind: "String",
      });
      expect(assignmentOf(app, w!, "lower")?.value).toEqual({
        value: HOLE_TOKEN,
        typeKind: "String",
      });
      expect(w!.values).toBe(true);
      expect(assignmentOf(app, w!, "candidate")?.value).toEqual({
        value: HOLE_TOKEN,
        typeKind: "String",
      });
      const check = w!.events.filter(
        (e): e is WindowEvent & { kind: "Call" } =>
          e.kind === "Call" &&
          app.manifest.functions[e.fnId].name === "checkPassword",
      );
      expect(check).toHaveLength(1);
      expect(check[0].args[0]).toEqual({
        value: HOLE_TOKEN,
        typeKind: "String",
      });
      // The object holding it: its secret-named field redacted.
      const attempt = assignmentOf(app, w!, "attempt")?.value as {
        value: { fields: { name: string; value: unknown }[] };
      };
      expect(attempt.value.fields).toEqual([
        { name: "user", value: { value: "visitor", typeKind: "String" } },
        { name: "secret", value: { value: "<secret>", typeKind: "Raw" } },
      ]);
      // The header string the page built: its token redacted.
      expect(u.body).not.toContain(TOKEN);
      expect(assignmentOf(app, w!, "header")?.value).toEqual({
        value: "Bearer <secret>",
        typeKind: "String",
      });

      // The consent callback was shown exactly what was sent.
      expect(r.shown).toHaveLength(1);
      expect(JSON.stringify(r.shown[0])).toBe(u.body);
      // And the upload carried no credentials and no referrer.
      expect(u.cookie).toBeUndefined();
      expect(u.authorization).toBeUndefined();
      expect(u.referer).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it("falsifier: with the window's scrubber removed the password is uploaded", async () => {
    await withMutated(
      {
        find: "function scrubText(text: string, holes: Holes): string {",
        replace:
          "function scrubText(text: string, holes: Holes): string { return text;",
      },
      async (scrubberOff) => {
        const r = await runCase(browser, scrubberOff, "scrubber-off", {});
        try {
          expect(r.uploads).toHaveLength(1);
          const w = r.uploads[0].report.recent_execution;
          expect(w).toBeDefined();
          expect(leaksPassword(r.uploads[0].body)).toBe(true);
          expect(assignmentOf(app, w!, "password")?.value).toEqual({
            value: PASSWORD,
            typeKind: "String",
          });
        } finally {
          await r.close();
        }
      },
    );
  });

  it("negative control: on a page the boundary shim records, the ring refuses to start", async () => {
    const r = await runCase(
      browser,
      shipped,
      "shim",
      {},
      {
        route: "/shim-page",
      },
    );
    try {
      // The recorder was there and recording (not a page where the shim
      // failed to install, which would pass this case for free).
      const shim = await r.page.evaluate(() => {
        const s = (globalThis as Record<string, unknown>).__ctBoundaryShim as
          | { protocolLevel: number; log(): Uint8Array }
          | undefined;
        return s === undefined
          ? null
          : { level: s.protocolLevel, bytes: s.log().length };
      });
      expect(shim, "the boundary shim is installed").not.toBeNull();
      expect(shim!.level).toBe(0);
      expect(shim!.bytes).toBeGreaterThan(0);
      expect(r.ring).toMatchObject({
        state: "off",
        reason: "boundary-recorder",
        recorded: 0,
        frozen: 0,
      });
      // The page's instrumented code still ran (its `__ct` is inert, not
      // missing), and its error was reported, without a window.
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0].report.message).toBe("Uncaught Error: login failed");
      expect(r.uploads[0].report.recent_execution).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it("falsifier of the control: without the boundary-recorder test the ring ships beside the shim", async () => {
    await withMutated(
      {
        find: "return activeBoundaryRecorderOf(g);",
        replace: "return undefined;",
      },
      async (gateOff) => {
        const r = await runCase(
          browser,
          gateOff,
          "gate-off",
          {},
          {
            route: "/shim-page",
          },
        );
        try {
          expect(r.ring.state).toBe("on");
          expect(r.uploads).toHaveLength(1);
          const w = r.uploads[0].report.recent_execution;
          expect(
            w,
            "a window shipped beside the boundary recorder",
          ).toBeDefined();
          expect(stepLines(app, w!).pop()).toBe(app.lineOf("// THROW"));
        } finally {
          await r.close();
        }
      },
    );
  });

  it("control: with the ring disabled the report carries no window", async () => {
    const r = await runCase(browser, shipped, "ring-off", { ring: "off" });
    try {
      expect(r.ring).toMatchObject({ state: "off", reason: "disabled" });
      expect(r.ring.recorded).toBe(0);
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0].report.recent_execution).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it("control: without the ring's own consent it records nothing, not even in memory", async () => {
    for (const ringConsent of ["none", "no"] as const) {
      const r = await runCase(browser, shipped, `ring-consent-${ringConsent}`, {
        ringConsent,
      });
      try {
        expect(r.ring).toMatchObject(
          ringConsent === "none"
            ? { state: "waiting-for-consent", reason: undefined }
            : { state: "off", reason: "consent-refused" },
        );
        expect(r.ring.recorded).toBe(0);
        expect(r.ring.frozen).toBe(0);
        expect(
          await r.page.evaluate(
            () =>
              (window as unknown as { __ct: { bufferedCount: number } }).__ct
                .bufferedCount,
          ),
        ).toBe(0);
        // The report itself still goes, with the reporter's own consent.
        expect(r.uploads).toHaveLength(1);
        expect(r.uploads[0].report.recent_execution).toBeUndefined();
        expect(leaksPassword(r.uploads[0].body)).toBe(false);
      } finally {
        await r.close();
      }
    }
  });

  it("the ring starts when its consent callback's promise answers yes, recording only after", async () => {
    const r = await runCase(
      browser,
      shipped,
      "ring-consent-later",
      { ringConsent: "later" },
      {
        beforeType:
          "window.__beforeGrant = window.__ring.status(); window.__grantRing();",
      },
    );
    try {
      const before = (await r.page.evaluate(
        () => (window as unknown as { __beforeGrant: unknown }).__beforeGrant,
      )) as RingStatus;
      // The app's code ran at load, before the answer: nothing recorded.
      expect(before).toMatchObject({
        state: "waiting-for-consent",
        recorded: 0,
      });
      expect(r.ring.state).toBe("on");
      expect(r.ring.recorded).toBeGreaterThan(0);
      const w = r.uploads[0].report.recent_execution;
      expect(w).toBeDefined();
      // A yes after the install: values are never trusted.
      expect(w!.values_withheld).toBe(true);
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("a value typed before the ring's consent, kept by the page and cleared from the field, is not uploaded", async () => {
    const r = await runCase(
      browser,
      shipped,
      "typed-before-consent",
      { ringConsent: "later", save: "on" },
      {
        // The field's `change` fires on the blur, before the consent: no
        // event after the consent shows the ring the value.
        afterType:
          "document.getElementById('pw').blur(); window.__grantRing();",
      },
    );
    try {
      expect(r.ring.state).toBe("on");
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution;
      expect(w).toBeDefined();
      // The page's code after the consent ran with the value it kept.
      expect(w!.events.some((e) => e.kind === "Call")).toBe(true);
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
      // Consent came after the page could read what was typed: the ring
      // cannot know every value to hole, so it keeps none.
      expect(w!.values_withheld).toBe(true);
    } finally {
      await r.close();
    }
  });

  it("a ring installed after the document loaded keeps no value, even with a synchronous yes", async () => {
    const r = await runCase(browser, shipped, "late-ring", { lateRing: "on" });
    try {
      expect(r.ring.state).toBe("on");
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution;
      expect(w).toBeDefined();
      expect(w!.events.some((e) => e.kind === "Call")).toBe(true);
      // The visitor could have typed before it, unseen.
      expect(w!.values_withheld).toBe(true);
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("a ring installed while the document loads, but after a field, keeps no value", async () => {
    const r = await runCase(browser, shipped, "ring-in-body", {
      ringInBody: "on",
    });
    try {
      expect(r.ring.state).toBe("on");
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution;
      expect(w).toBeDefined();
      // The field was there to be typed into before the ring.
      expect(w!.values_withheld).toBe(true);
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("a sensitive field the server filled in keeps the window's values out", async () => {
    const r = await runCase(browser, shipped, "prefill", { prefill: "on" });
    try {
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution;
      expect(w).toBeDefined();
      // The value came with the page, never through an input event.
      expect(w!.values_withheld).toBe(true);
      expect(r.uploads[0].body.includes(PREFILL)).toBe(false);
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("past the cap of remembered values, the window keeps no value it recorded", async () => {
    // Every prefix of what is typed is remembered: more of them than the
    // remembered values' cap.
    const typed = PASSWORD + "x".repeat(1_100);
    const r = await runCase(browser, shipped, "past-cap", {}, { typed });
    try {
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution;
      expect(w).toBeDefined();
      expect(w!.values_withheld).toBe(true);
      // Recorded with values (a value-recording ring), uploaded without.
      expect(w!.values).toBe(true);
      const kept: unknown[] = [];
      for (const e of w!.events) {
        if (e.kind === "Call") kept.push(...e.args);
        if (e.kind === "Return") kept.push(e.returnValue);
        if (e.kind === "Assignment" || e.kind === "Value") kept.push(e.value);
        if (e.kind === "Value") expect(e.name).toBe(HOLE_TOKEN);
      }
      expect(kept.length).toBeGreaterThan(0); // not vacuous
      for (const v of kept) expect(v).not.toHaveProperty("value");
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
      expect(r.uploads[0].body.includes("xxxxxxxx")).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("control: with consent refused nothing is uploaded", async () => {
    const r = await runCase(
      browser,
      shipped,
      "consent-no",
      { consent: "no" },
      { expectUpload: false },
    );
    try {
      expect(r.ring.state).toBe("on");
      expect(r.ring.frozen).toBe(1);
      // The callback was shown the window it refused.
      expect(r.shown).toHaveLength(1);
      expect(r.shown[0].recent_execution).toBeDefined();
      expect(r.reporter.declined).toBe(1);
      expect(r.reporter.sent).toBe(0);
      expect(r.uploads).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it("control: with no consent callback nothing is uploaded", async () => {
    const r = await runCase(
      browser,
      shipped,
      "consent-none",
      { consent: "none" },
      { expectUpload: false },
    );
    try {
      expect(r.reporter.declined).toBe(1);
      expect(r.uploads).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it("control: under Do Not Track the ring does not start", async () => {
    const r = await runCase(
      browser,
      shipped,
      "dnt",
      {},
      {
        initScript:
          "Object.defineProperty(Navigator.prototype, 'doNotTrack', { get: () => '1' });",
        expectUpload: false,
      },
    );
    try {
      expect(r.ring).toMatchObject({ state: "off", reason: "dnt" });
      expect(r.ring.recorded).toBe(0);
      expect(r.uploads).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it("the age bound: steps older than maxAgeMs are not in the window", async () => {
    // The page's load runs `warmUp`; the click comes 1.5 s later, past a
    // 1 s bound. (The positive case above, under the default 10 s bound,
    // shows the same load's steps in its window.)
    const r = await runCase(
      browser,
      shipped,
      "age",
      { maxAgeMs: 1000 },
      { pauseMs: 1500 },
    );
    try {
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution!;
      expect(w.max_age_ms).toBe(1000);
      const calls = callNames(app, w);
      expect(calls).not.toContain("warmUp");
      expect(calls.slice(-2)).toEqual(["login", "checkPassword"]);
      expect(w.dropped).toBeGreaterThan(0);
      expect(w.events.every((e) => e.ago_ms <= 1000)).toBe(true);
    } finally {
      await r.close();
    }
  });

  it("the count bound: the window holds exactly the newest maxEvents events", async () => {
    const r = await runCase(browser, shipped, "count", {
      maxEvents: 64,
      warm: 500,
    });
    try {
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution!;
      expect(w.max_events).toBe(64);
      expect(w.events).toHaveLength(64);
      expect(w.dropped).toBeGreaterThan(500);
      expect(stepLines(app, w).pop()).toBe(app.lineOf("// THROW"));
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
    } finally {
      await r.close();
    }
  });

  /** The values the window recorded for `target`'s write site. */
  function valuesOf(w: RecentExecutionWindow, target: string): unknown[] {
    return w.events
      .filter(
        (e): e is WindowEvent & { kind: "Assignment" } =>
          e.kind === "Assignment" &&
          (app.manifest.sites[e.siteId] as { target?: string }).target ===
            target,
      )
      .map((e) => e.value.value);
  }

  it("values derived from what was typed are holed: a meter reading each keystroke, the password lowercased", async () => {
    const r = await runCase(browser, shipped, "meter", { meter: "on" });
    try {
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution!;
      // Vacuity guard: the meter ran on every keystroke, in the window.
      const typed = valuesOf(w, "typed");
      expect(typed).toHaveLength(PASSWORD.length);
      expect(typed.every((v) => v === HOLE_TOKEN)).toBe(true);
      expect(valuesOf(w, "lower")).toEqual([HOLE_TOKEN]);
      const body = r.uploads[0].body;
      expect(leaksPassword(body)).toBe(false);
      expect(body).not.toContain(PASSWORD.toLowerCase());
      for (let k = 2; k < PASSWORD.length; k++) {
        expect(body, `prefix of ${k}`).not.toContain(
          JSON.stringify(PASSWORD.slice(0, k)),
        );
      }
    } finally {
      await r.close();
    }
  });

  it("a value read from a field the page has since cleared is holed (what the ring remembered from input)", async () => {
    const r = await runCase(browser, shipped, "clear", { clear: "on" });
    try {
      // Vacuity guard: the field is empty when the error is reported.
      expect(await r.page.inputValue("#pw")).toBe("");
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution!;
      expect(stepLines(app, w)).toContain(app.lineOf("// CLEAR"));
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
      expect(valuesOf(w, "password")).toEqual([HOLE_TOKEN]);
    } finally {
      await r.close();
    }
  });

  it("falsifier: without the input listener the cleared field's value is uploaded", async () => {
    await withMutated(
      { find: "state.seen.add(field);", replace: "return;" },
      async (s) => {
        const r = await runCase(browser, s, "clear-unremembered", {
          clear: "on",
        });
        try {
          expect(r.uploads).toHaveLength(1);
          expect(leaksPassword(r.uploads[0].body)).toBe(true);
        } finally {
          await r.close();
        }
      },
    );
  });

  /** The ring's freeze-time check removed: the falsifier of the next two cases. */
  const FREEZE_CHECK_OFF: Mutation = {
    find: "const later = refusalAtFreeze(w);",
    replace: "const later = undefined as string | undefined;",
  };

  it("a boundary recorder declared after the ring started stops it at the freeze: no window ships", async () => {
    const r = await runCase(browser, shipped, "late", { late: "on" });
    try {
      // Vacuity guard: the ring started (the declaration came after it) and
      // recorded the page's steps.
      expect(
        await r.page.evaluate(
          () =>
            (globalThis as Record<string, unknown>).__ctBoundaryProtocol !==
            undefined,
        ),
      ).toBe(true);
      expect(r.ring.recorded).toBeGreaterThan(0);
      expect(r.ring).toMatchObject({
        state: "off",
        reason: "boundary-recorder",
        frozen: 0,
      });
      expect(r.uploads).toHaveLength(1);
      expect(r.uploads[0].report.recent_execution).toBeUndefined();
    } finally {
      await r.close();
    }
  });

  it("falsifier: without the freeze-time check the window ships beside the late recorder", async () => {
    await withMutated(FREEZE_CHECK_OFF, async (s) => {
      const r = await runCase(browser, s, "late-unchecked", { late: "on" });
      try {
        expect(r.uploads).toHaveLength(1);
        expect(r.uploads[0].report.recent_execution).toBeDefined();
      } finally {
        await r.close();
      }
    });
  });

  /** Global Privacy Control as the page's `window.__gpc` says. */
  const GPC_SWITCH =
    "window.__gpc = window.__gpc || false;" +
    "Object.defineProperty(Navigator.prototype, 'globalPrivacyControl', " +
    "{ get: () => window.__gpc === true, configurable: true });";

  it("Global Privacy Control turned on after load stops the ring at the freeze", async () => {
    const r = await runCase(
      browser,
      shipped,
      "gpc-later",
      {},
      {
        initScript: GPC_SWITCH,
        beforeType: "window.__gpc = true",
        expectUpload: false,
      },
    );
    try {
      expect(r.ring.recorded).toBeGreaterThan(0);
      expect(r.ring).toMatchObject({ state: "off", reason: "gpc", frozen: 0 });
      expect(r.uploads).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it("falsifier: without the freeze-time check the ring freezes under a later signal", async () => {
    await withMutated(FREEZE_CHECK_OFF, async (s) => {
      const r = await runCase(
        browser,
        s,
        "gpc-later-unchecked",
        {},
        {
          initScript: GPC_SWITCH,
          beforeType: "window.__gpc = true",
          expectUpload: false,
        },
      );
      try {
        expect(r.ring).toMatchObject({ state: "on", frozen: 1 });
      } finally {
        await r.close();
      }
    });
  });

  it("control: under Global Privacy Control at load the ring does not start", async () => {
    const r = await runCase(
      browser,
      shipped,
      "gpc",
      {},
      {
        initScript: GPC_SWITCH.replace("window.__gpc || false", "true"),
        expectUpload: false,
      },
    );
    try {
      expect(r.ring).toMatchObject({ state: "off", reason: "gpc" });
      expect(r.ring.recorded).toBe(0);
      expect(r.uploads).toHaveLength(0);
    } finally {
      await r.close();
    }
  });

  it("without values the window carries each value's type only", async () => {
    const r = await runCase(browser, shipped, "shapes", { values: "off" });
    try {
      expect(r.uploads).toHaveLength(1);
      const w = r.uploads[0].report.recent_execution!;
      expect(w.values).toBe(false);
      expect(stepLines(app, w).pop()).toBe(app.lineOf("// THROW"));
      expect(assignmentOf(app, w, "password")?.value).toEqual({
        typeKind: "String",
      });
      expect(leaksPassword(r.uploads[0].body)).toBe(false);
    } finally {
      await r.close();
    }
  });

  it("a reporter at its cap releases the ring after the last report took its window", async () => {
    const r = await runCase(browser, shipped, "reporter-cap", {
      maxReports: 1,
    });
    try {
      expect(r.uploads).toHaveLength(1);
      // The report that reached the cap still carries its window.
      const w = r.uploads[0].report.recent_execution;
      expect(w, "the last report's window").toBeDefined();
      expect(stepLines(app, w!).pop()).toBe(app.lineOf("// THROW"));
      expect(r.reporter.captured).toBe(1);
      // Then nothing can freeze the ring, so it no longer records.
      expect(r.ring).toMatchObject({ state: "off", reason: "reporter-off" });
      const recorded = await r.page.evaluate(() => {
        const w = window as unknown as {
          __ring: { status(): { recorded: number } };
          __ct: { step(n: number): void };
        };
        const before = w.__ring.status().recorded;
        w.__ct.step(0);
        return { before, after: w.__ring.status().recorded };
      });
      expect(recorded.after).toBe(recorded.before);
    } finally {
      await r.close();
    }
  });

  it("a reporter that stops releases the ring: it stops recording", async () => {
    const r = await runCase(browser, shipped, "reporter-stop", {});
    try {
      expect(r.ring.state).toBe("on");
      const after = await r.page.evaluate(() => {
        const w = window as unknown as {
          __reporter: { stop(): void };
          __ring: {
            status(): { state: string; reason: string; recorded: number };
          };
          __ct: { step(n: number): void };
        };
        w.__reporter.stop();
        const before = w.__ring.status().recorded;
        w.__ct.step(0);
        return { ...w.__ring.status(), before };
      });
      expect(after).toMatchObject({ state: "off", reason: "reporter-off" });
      expect(after.recorded).toBe(after.before);
    } finally {
      await r.close();
    }
  });
});
