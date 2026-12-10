/**
 * The W3C trace context a server-rendered page carries, as
 * `packages/runtime-browser/src/trace-context.ts` reads it for the browser
 * error reporter and the boundary shim's `Env.traceparent`: the edges of
 * `parseTraceparent` (the longest value examined), the navigation's
 * `Server-Timing` entries (the first well-formed `traceparent` entry, its
 * name in any case) and `timelineThrough`, the captured original through
 * which the timeline is read.
 *
 * `tests/browser/error-report.test.ts` holds the well-formedness cases and
 * the end-to-end join with a real OpenTelemetry backend; these are the
 * cases it does not reach. The document and the performance timeline are
 * stand-ins with the two methods the reader calls (its
 * `TraceContextDocument` and `TraceContextPerformance` types).
 */

import { describe, expect, it } from "vitest";

import {
  parseTraceparent,
  readPageTraceContext,
  timelineThrough,
} from "../../packages/runtime-browser/src/trace-context.js";

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const PARENT_ID = "00f067aa0ba902b7";
const V00 = `00-${TRACE_ID}-${PARENT_ID}-01`;
const V01 = `01-${TRACE_ID}-${PARENT_ID}-01`;

/** A navigation entry whose `serverTiming` holds `entries`. */
const timeline = (entries: { name?: unknown; description?: unknown }[]) => ({
  getEntriesByType: (type: string) =>
    type === "navigation" ? [{ serverTiming: entries }] : [],
});

describe("parseTraceparent: the longest value examined", () => {
  it("examines a later version's header of 512 characters, not one of 513", () => {
    const at512 = `${V01}-${"a".repeat(512 - V01.length - 1)}`;
    expect(at512).toHaveLength(512);
    expect(parseTraceparent(at512)).toMatchObject({
      value: V01,
      version: "01",
      traceId: TRACE_ID,
      parentId: PARENT_ID,
    });
    expect(parseTraceparent(`${at512}a`)).toBeNull();
  });
});

describe("readPageTraceContext: the Server-Timing entry", () => {
  it("skips a malformed traceparent entry for a well-formed one after it", () => {
    expect(
      readPageTraceContext(
        undefined,
        timeline([
          { name: "traceparent", description: "not-a-traceparent" },
          { name: "traceparent", description: V00 },
        ]),
      ),
    ).toMatchObject({ source: "server-timing", value: V00 });
  });

  it("reads the entry's name in any case", () => {
    expect(
      readPageTraceContext(
        undefined,
        timeline([{ name: "TraceParent", description: V00 }]),
      ),
    ).toMatchObject({ source: "server-timing", traceId: TRACE_ID });
  });

  it("ignores entries without a string name or with another name", () => {
    expect(
      readPageTraceContext(
        undefined,
        timeline([{ description: V00 }, { name: "db", description: V00 }]),
      ),
    ).toBeNull();
  });
});

describe("timelineThrough (the timeline read through a captured original)", () => {
  it("is undefined without a performance object or without the method", () => {
    const method = function (this: never) {
      return [];
    };
    expect(timelineThrough(undefined, method)).toBeUndefined();
    expect(timelineThrough(null, method)).toBeUndefined();
    expect(timelineThrough({}, undefined)).toBeUndefined();
  });

  it("calls the captured method with the performance object as `this`", () => {
    const perf = { entries: [{ serverTiming: [] }] };
    const calls: { self: unknown; type: string }[] = [];
    const captured = function (this: typeof perf, type: string) {
      calls.push({ self: this, type });
      return this.entries;
    };
    const t = timelineThrough(perf, captured as never);
    expect(t?.getEntriesByType("navigation")).toBe(perf.entries);
    expect(calls).toEqual([{ self: perf, type: "navigation" }]);
  });
});
