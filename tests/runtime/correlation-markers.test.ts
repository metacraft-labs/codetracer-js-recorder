/**
 * What `__ct.markCorrelation` and `__ct.markSpanCoverage` hand to the trace
 * writer, in the library runtime (`packages/runtime/src/runtime.ts`).
 *
 * A correlation marker pairs with the marker of the other process by
 * `(boundary, key)` string equality, so both sides must render the same
 * logical key identically: strings as they are, everything else as
 * `JSON.stringify` renders it, and what JSON cannot express as `String()`
 * renders it. The runner the `record` command generates repeats that rule
 * (`_ctStringifyKey` in `packages/cli/src/record-cmd.ts`), and a recording
 * made either way must pair with one made the other way.
 *
 * A span-coverage declaration carries its nanosecond timestamps as decimal
 * strings, since they exceed `Number.MAX_SAFE_INTEGER`; a timestamp that is
 * not a non-negative count becomes "0" so the declaration still goes out
 * with its ids intact.
 *
 * Neither kind mints a step: both are marker events (kind 8) with id 0.
 */
import { describe, it, expect } from "vitest";

import { createRuntime } from "@codetracer/runtime";
import type { CtRuntime, EventBatch } from "@codetracer/runtime";

/** The marker event kind `buffer.ts` documents (8) but does not export. */
const EVENT_MARKER = 8;

const TRACE_ID = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN_ID = "00f067aa0ba902b7";

/** Run `record` against a fresh runtime and return the one batch it made. */
function recordBatch(record: (rt: CtRuntime) => void): EventBatch {
  const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
  record(rt);
  rt.flush();
  expect(rt.buffer.flushedBatches).toHaveLength(1);
  return rt.buffer.flushedBatches[0];
}

// =============================================
// test_correlation_marker_payload
// =============================================
describe("test_correlation_marker_payload", () => {
  it("renders keys the way the other side of the boundary renders them", () => {
    const circular: Record<string, unknown> = { id: 1 };
    circular.self = circular;
    const keys: unknown[] = [
      "order-17",
      42,
      { id: 7, region: "eu" },
      ["a", 1],
      null,
      true,
      undefined,
      Symbol("token"),
      circular,
      10n,
    ];
    const batch = recordBatch((rt) => {
      for (const key of keys) rt.markCorrelation("send", "orders", key);
    });
    expect(batch.markers.map((m) => (m as { key: string }).key)).toEqual([
      "order-17",
      "42",
      '{"id":7,"region":"eu"}',
      '["a",1]',
      "null",
      "true",
      "undefined",
      // JSON.stringify has no rendering for these: String() does.
      "Symbol(token)",
      "[object Object]",
      "10",
    ]);
  });

  it("carries the direction, boundary, payload and binding name as given", () => {
    const batch = recordBatch((rt) => {
      rt.markCorrelation("recv", "order-flow", "k1", { total: 3 }, "orderId");
      rt.markCorrelation("send", "order-flow", "k2");
    });
    expect(batch.markers).toEqual([
      {
        kind: "correlation",
        eventIndex: 0,
        direction: "recv",
        boundary: "order-flow",
        key: "k1",
        // The payload is rendered like a key.
        payload: '{"total":3}',
        showText: "orderId",
      },
      {
        kind: "correlation",
        eventIndex: 1,
        direction: "send",
        boundary: "order-flow",
        key: "k2",
      },
    ]);
    // An omitted payload is absent, not the text "undefined".
    expect((batch.markers[1] as { payload?: string }).payload).toBeUndefined();
  });

  it("records a marker event with no site id and no step", () => {
    const batch = recordBatch((rt) => {
      rt.markCorrelation("send", "orders", "k");
      rt.markSpanCoverage(TRACE_ID, SPAN_ID, 1n, 2n);
    });
    expect(Array.from(batch.eventKinds)).toEqual([EVENT_MARKER, EVENT_MARKER]);
    expect(Array.from(batch.ids)).toEqual([0, 0]);
  });
});

// =============================================
// test_span_coverage_payload
// =============================================
describe("test_span_coverage_payload", () => {
  it("keeps the ids and passes the timestamps as exact decimal strings", () => {
    const batch = recordBatch((rt) =>
      rt.markSpanCoverage(TRACE_ID, SPAN_ID, 1765400000123456789n, "987654321"),
    );
    expect(batch.markers).toEqual([
      {
        kind: "spanCoverage",
        eventIndex: 0,
        traceId: TRACE_ID,
        spanId: SPAN_ID,
        wallTimeUnixNs: "1765400000123456789",
        monotonicTimeNs: "987654321",
      },
    ]);
  });

  it("turns a timestamp that is not a non-negative count into 0", () => {
    const cases: Array<[number | bigint | string, string]> = [
      [5n, "5"],
      [0n, "0"],
      [-1n, "0"],
      [1500, "1500"],
      // Fractions of a nanosecond are dropped, never rounded up.
      [1500.9, "1500"],
      [0, "0"],
      [-1, "0"],
      [NaN, "0"],
      [Infinity, "0"],
      [-Infinity, "0"],
      ["000123", "000123"],
      ["", "0"],
      ["12abc", "0"],
      ["-5", "0"],
      [" 12", "0"],
      ["1e3", "0"],
      // Not a number, bigint or string at all.
      [{} as unknown as string, "0"],
    ];
    const batch = recordBatch((rt) => {
      for (const [input] of cases) {
        rt.markSpanCoverage(TRACE_ID, SPAN_ID, input, input);
      }
    });
    const got = batch.markers.map((m) => {
      const s = m as { wallTimeUnixNs: string; monotonicTimeNs: string };
      return [s.wallTimeUnixNs, s.monotonicTimeNs];
    });
    expect(got).toEqual(cases.map(([, want]) => [want, want]));
    // The declarations still carry their ids.
    for (const m of batch.markers) {
      expect(m).toMatchObject({ traceId: TRACE_ID, spanId: SPAN_ID });
    }
  });
});
