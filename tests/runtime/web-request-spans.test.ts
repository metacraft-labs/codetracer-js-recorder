/**
 * The web-request span surface of the library runtime:
 * `webRequestStart` / `webRequestStop` in `packages/runtime/src/runtime.ts`,
 * whose contract is `WebRequestSpanSurface` in
 * `packages/runtime/src/spans.ts` and `docs/web-request-spans.md`.
 *
 * Spans go to whichever `SpanSink` is attached. `startRecording` attaches
 * one backed by the native addon; these tests attach their own, which is the
 * seam `spans.ts` documents for observing span boundaries without a trace
 * writer. The sink below records, for every call, what the runtime had
 * already flushed and what it still held, because "both `webRequestStart`
 * and `webRequestStop` check the async context and flush the event buffer
 * before taking their mark" is the property the span ranges rest on.
 */
import { describe, it, expect, afterEach } from "vitest";
import { AsyncResource } from "node:async_hooks";

import {
  createRuntime,
  EVENT_STEP,
  EVENT_THREAD_START,
  EVENT_THREAD_SWITCH,
  SPAN_STATUS_OK,
  SPAN_STATUS_ERROR,
} from "@codetracer/runtime";
import type {
  CtRuntime,
  SpanMetadata,
  SpanSink,
  SpanStatus,
} from "@codetracer/runtime";

/** One call the runtime made on the test's sink. */
interface SinkCall {
  op: "open" | "close";
  args: unknown[];
  /** `[kind, id]` of every event flushed before the call, oldest first. */
  flushed: Array<[number, number]>;
  /** Events still buffered (not yet flushed) when the call was made. */
  pending: number;
}

/** Every event of every batch the runtime has flushed so far. */
function flushedEvents(rt: CtRuntime): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (const batch of rt.buffer.flushedBatches) {
    for (let i = 0; i < batch.length; i++) {
      out.push([batch.eventKinds[i], batch.ids[i]]);
    }
  }
  return out;
}

/** A sink that records each call and hands out span id `spanId`. */
function recordingSink(rt: CtRuntime, calls: SinkCall[], spanId = 7): SpanSink {
  const snapshot = () => ({
    flushed: flushedEvents(rt),
    pending: rt.buffer.length,
  });
  return {
    open(spanType: string, label: string, metadata: SpanMetadata): number {
      calls.push({
        op: "open",
        args: [spanType, label, metadata],
        ...snapshot(),
      });
      return spanId;
    },
    close(id: number, status: SpanStatus, metadata: SpanMetadata): void {
      calls.push({ op: "close", args: [id, status, metadata], ...snapshot() });
    },
  };
}

function newRuntime(): CtRuntime {
  return createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
}

const REQUEST: SpanMetadata = [
  ["http.method", "GET"],
  ["http.url", "/api/users/2"],
];
const RESPONSE: SpanMetadata = [["http.status_code", "200"]];

// =============================================
// test_web_request_span_boundaries
// =============================================
describe("test_web_request_span_boundaries", () => {
  it("opens and settles a web-request span through the attached sink", () => {
    const rt = newRuntime();
    const calls: SinkCall[] = [];
    rt.attachSpanSink(recordingSink(rt, calls, 7));

    const id = rt.webRequestStart("GET /api/users/2", REQUEST);
    expect(id).toBe(7);
    rt.webRequestStop(id, SPAN_STATUS_OK, RESPONSE);

    expect(calls.map((c) => [c.op, c.args])).toEqual([
      ["open", ["web-request", "GET /api/users/2", REQUEST]],
      ["close", [7, SPAN_STATUS_OK, RESPONSE]],
    ]);
  });

  it("returns 0 and touches nothing when no recording is active", () => {
    const rt = newRuntime();
    rt.step(1);
    expect(rt.webRequestStart("GET /", REQUEST)).toBe(0);
    rt.webRequestStop(0, SPAN_STATUS_OK, RESPONSE);
    // Nothing was flushed on the span's behalf.
    expect(rt.buffer.flushedBatches).toHaveLength(0);
    expect(rt.buffer.length).toBe(1);

    // Detaching the sink returns the runtime to that state.
    const calls: SinkCall[] = [];
    rt.attachSpanSink(recordingSink(rt, calls));
    rt.attachSpanSink(null);
    expect(rt.webRequestStart("GET /", REQUEST)).toBe(0);
    expect(calls).toEqual([]);
  });

  it("flushes everything recorded so far before each boundary", () => {
    const rt = newRuntime();
    const calls: SinkCall[] = [];
    rt.attachSpanSink(recordingSink(rt, calls));

    rt.step(1);
    rt.step(2);
    const id = rt.webRequestStart("GET /", REQUEST);
    rt.step(3);
    rt.webRequestStop(id, SPAN_STATUS_OK, RESPONSE);

    const [open, close] = calls;
    expect(open.pending).toBe(0);
    expect(open.flushed).toEqual([
      [EVENT_STEP, 1],
      [EVENT_STEP, 2],
    ]);
    expect(close.pending).toBe(0);
    expect(close.flushed).toEqual([
      [EVENT_STEP, 1],
      [EVENT_STEP, 2],
      [EVENT_STEP, 3],
    ]);
  });

  it("records the async context a boundary happens on before the boundary", () => {
    const rt = newRuntime();
    const calls: SinkCall[] = [];
    rt.attachSpanSink(recordingSink(rt, calls));
    rt.enableAsyncTracking();
    try {
      const request = new AsyncResource("CT_TEST_REQUEST");
      const response = new AsyncResource("CT_TEST_RESPONSE");
      let id = 0;
      request.runInAsyncScope(() => {
        id = rt.webRequestStart("GET /", REQUEST);
      });
      response.runInAsyncScope(() => {
        rt.webRequestStop(id, SPAN_STATUS_OK, RESPONSE);
      });

      const [open, close] = calls;
      expect(open.flushed.slice(-2)).toEqual([
        [EVENT_THREAD_START, request.asyncId()],
        [EVENT_THREAD_SWITCH, request.asyncId()],
      ]);
      expect(close.flushed.slice(-2)).toEqual([
        [EVENT_THREAD_START, response.asyncId()],
        [EVENT_THREAD_SWITCH, response.asyncId()],
      ]);
    } finally {
      rt.disableAsyncTracking();
    }
  });

  it("never forwards a span id of 0", () => {
    const rt = newRuntime();
    const calls: SinkCall[] = [];
    rt.attachSpanSink(recordingSink(rt, calls));
    rt.webRequestStop(0, SPAN_STATUS_ERROR, RESPONSE);
    expect(calls).toEqual([]);
  });

  it("never lets a failing sink throw into the program", () => {
    const rt = newRuntime();
    rt.attachSpanSink({
      open(): number {
        throw new Error("sink open failed");
      },
      close(): void {
        throw new Error("sink close failed");
      },
    });
    // A failed open reads as "not recording", so the stop is a no-op...
    expect(rt.webRequestStart("GET /", REQUEST)).toBe(0);
    // ...and a failed close of a real id does not throw either.
    expect(() =>
      rt.webRequestStop(3, SPAN_STATUS_ERROR, RESPONSE),
    ).not.toThrow();
  });
});

// =============================================
// test_web_request_spans_when_disabled
// =============================================
describe("test_web_request_spans_when_disabled", () => {
  const origEnv = process.env.CODETRACER_JS_RECORDER_DISABLED;

  afterEach(() => {
    if (origEnv === undefined) {
      delete process.env.CODETRACER_JS_RECORDER_DISABLED;
    } else {
      process.env.CODETRACER_JS_RECORDER_DISABLED = origEnv;
    }
  });

  it("a disabled runtime records no spans, even with a sink attached", () => {
    process.env.CODETRACER_JS_RECORDER_DISABLED = "true";
    const rt = newRuntime();
    const calls: SinkCall[] = [];
    rt.attachSpanSink(recordingSink(rt, calls));
    expect(rt.webRequestStart("GET /", REQUEST)).toBe(0);
    rt.webRequestStop(7, SPAN_STATUS_OK, RESPONSE);
    expect(calls).toEqual([]);
  });
});
