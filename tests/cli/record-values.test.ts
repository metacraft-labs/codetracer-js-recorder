/**
 * The values `record` writes into a trace, encoded by the runner it
 * generates (`generateRunner` in `packages/cli/src/record-cmd.ts`), which
 * is what `record` runs: the `__ct` runtime package's encoder is a separate
 * implementation and its tests do not reach this one (see AGENTS.md, "There
 * are THREE implementations of the `__ct` runtime"). The runner mirrors the
 * runtime package's `encodeValue`: strings cut at 1000 characters, numbers
 * as Int only when a safe integer and not -0, nesting cut at depth 5,
 * collections at 100 elements with a `[... N more]` marker, `[circular]`
 * for a value that contains itself, and console output captured as IO
 * events.
 *
 * One program is recorded; `probe(label, value)` is called once per case,
 * and each case reads the value its call recorded, decoded by
 * `ct-print --full`. Where a Map or a Set carries a case, the value is the
 * runner's own encoding (see `recorded-values.ts`). The span surface's
 * no-op for span id 0 is checked on a program of its own.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { record, traceDirOf, type Recording } from "../helpers/cli.js";
import {
  ctPrintCorrelationIndex,
  ctPrintFull,
  findCtFile,
  requireCtPrint,
  type CtFullBundle,
  type CtFullValue,
} from "../helpers/ct-print.js";
import {
  runnerEncoding,
  type RunnerEntry,
  type RunnerValue,
} from "./recorded-values.js";

const PROGRAM = `function probe(label, value) {
  return label;
}
probe("long string", "x".repeat(1500));
probe("int", 7);
probe("negative zero", -0);
probe("unsafe integer", 2 ** 60);
probe("NaN", NaN);
probe("-Infinity", -Infinity);
probe("bigint", 12345678901234567890n);
probe("error", new Error("boom"));
probe("date", new Date(0));
probe("map", new Map([["k", 1]]));
probe("set", new Set([7]));
let nested = { l4: { l5: 5 } };
nested = { l1: { l2: { l3: nested } } };
probe("deep map", new Map([["n", nested]]));
probe("set of 150", new Set(Array.from({ length: 150 }, (_, i) => i)));
probe("set of 100", new Set(Array.from({ length: 100 }, (_, i) => i)));
probe("array of 100", new Map([["a", Array.from({ length: 100 }, (_, i) => i)]]));
const cyclic = new Map();
cyclic.set("self", cyclic);
probe("cyclic map", cyclic);
const shared = { v: 1 };
probe("shared value", new Map([["a", shared], ["b", shared]]));
console.info("info", "line");
console.warn("warn", 2);
console.log("log", "line");
globalThis.__ct.markSpanCoverage(
  "4bf92f3577b34da6a3ce929d0e0e4736",
  "00f067aa0ba902b7",
  -1,
  -5,
);
`;

let tmp: string;
let recording: Recording;
let container: string;
let bundle: CtFullBundle;

beforeAll(async () => {
  requireCtPrint();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-record-values-"));
  fs.writeFileSync(path.join(tmp, "probe.js"), PROGRAM);
  recording = await record(["probe.js", "-o", "out"], { cwd: tmp });
  container = findCtFile(traceDirOf(recording));
  bundle = ctPrintFull(container);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The value `probe(label, value)` recorded for `value`. */
function probed(label: string): CtFullValue {
  for (const e of bundle.events) {
    if (e.kind !== "call_entry" || e.function !== "probe") continue;
    if (e.args[0]?.value.text === label) return e.args[1].value;
  }
  throw new Error(`no probe("${label}", ...) call was recorded`);
}

/** The runner's encoding of a struct with these fields. */
function struct(fields: Record<string, RunnerValue>): RunnerValue {
  return {
    typeKind: "Struct",
    value: {
      fields: Object.entries(fields).map(([name, value]) => ({ name, value })),
    },
  };
}

const int = (value: number): RunnerValue => ({ typeKind: "Int", value });

describe("record_value_encoding", () => {
  it("cuts a string at 1000 characters", () => {
    expect(probed("long string")).toMatchObject({
      kind: "String",
      text: "x".repeat(1000),
    });
  });

  it("records numbers as the runtime package does", () => {
    expect(probed("int")).toMatchObject({ kind: "Int", i: 7 });
    const negativeZero = probed("negative zero");
    expect(negativeZero.kind).toBe("Float");
    expect(Object.is(Number(negativeZero.f), -0)).toBe(true);
    expect(probed("unsafe integer")).toMatchObject({ kind: "Float" });
    expect(Number(probed("unsafe integer").f)).toBe(2 ** 60);
    expect(probed("NaN")).toMatchObject({ kind: "Raw", r: "NaN" });
    expect(probed("-Infinity")).toMatchObject({ kind: "Raw", r: "-Infinity" });
  });

  it("records a bigint, an Error and a Date as text", () => {
    expect(probed("bigint")).toMatchObject({
      kind: "Raw",
      r: "12345678901234567890",
    });
    expect(probed("error")).toMatchObject({ kind: "Raw", r: "boom" });
    expect(probed("date")).toMatchObject({
      kind: "Raw",
      r: "1970-01-01T00:00:00.000Z",
    });
  });

  it("records a Map's entries and a Set's elements", () => {
    expect(runnerEncoding(probed("map"))).toEqual([
      { key: { typeKind: "String", value: "k" }, value: int(1) },
    ]);
    expect(runnerEncoding(probed("set"))).toEqual([int(7)]);
  });
});

describe("record_value_limits", () => {
  it("cuts nesting at depth 5", () => {
    expect(runnerEncoding(probed("deep map"))).toEqual([
      {
        key: { typeKind: "String", value: "n" },
        value: struct({
          l1: struct({
            l2: struct({
              l3: struct({ l4: { typeKind: "Raw", value: "[depth limit]" } }),
            }),
          }),
        }),
      },
    ]);
  });

  it("cuts a collection at 100 elements, saying how many it left out", () => {
    const elements = runnerEncoding(probed("set of 150")) as RunnerValue[];
    expect(elements).toHaveLength(101);
    expect(elements.slice(0, 100)).toEqual(
      Array.from({ length: 100 }, (_, i) => int(i)),
    );
    expect(elements[100]).toEqual({ typeKind: "Raw", value: "[... 50 more]" });
  });

  it("keeps a collection of exactly 100 elements whole, without a marker", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => int(i));
    expect(runnerEncoding(probed("set of 100"))).toEqual(hundred);
    // An array is flattened to `[...]` on its own, so it is read inside a Map.
    expect(runnerEncoding(probed("array of 100"))).toEqual([
      {
        key: { typeKind: "String", value: "a" },
        value: { typeKind: "Seq", value: hundred },
      },
    ]);
  });

  it("records a value inside itself as [circular]", () => {
    expect(runnerEncoding(probed("cyclic map"))).toEqual([
      {
        key: { typeKind: "String", value: "self" },
        value: { typeKind: "Raw", value: "[circular]" },
      },
    ]);
  });

  it("records a value reached twice, but not inside itself, both times", () => {
    const entries = runnerEncoding(probed("shared value")) as RunnerEntry[];
    expect(entries.map((e) => e.value)).toEqual([
      struct({ v: int(1) }),
      struct({ v: int(1) }),
    ]);
  });
});

describe("record_console_capture", () => {
  it("passes console output through and records it as IO events", () => {
    expect(recording.stdout).toContain("info line\nlog line\n");
    expect(recording.stderr).toContain("warn 2\n");
    const io = bundle.events.flatMap((e) =>
      e.kind === "io" ? [[e.io_kind, e.text]] : [],
    );
    expect(io).toEqual([
      ["Write", "info line\n"],
      ["WriteStderr", "warn 2\n"],
      ["Write", "log line\n"],
    ]);
  });
});

describe("record_span_coverage", () => {
  it("records a negative timestamp as 0, as the runtime package does", () => {
    // stringifyNanoTimestamp() in packages/runtime/src/runtime.ts: a
    // timestamp that is not a count of nanoseconds becomes "0" before it
    // reaches the native addon, and the declaration keeps its ids.
    const index = ctPrintCorrelationIndex(container);
    expect(index.entries).toEqual([
      expect.objectContaining({
        kind: "span_coverage",
        trace_id: "4bf92f3577b34da6a3ce929d0e0e4736",
        span_id: "00f067aa0ba902b7",
        wall_time_unix_ns: 0,
        monotonic_time_ns: 0,
      }),
    ]);
    expect(recording.stderr).not.toContain("span coverage:");
  });
});

describe("record_span_stop", () => {
  it("records nothing for span id 0, the id of a span never opened", async () => {
    // packages/runtime/src/spans.ts: webRequestStart returns 0 when it
    // opens no span, and webRequestStop(0) is a no-op. The timer calls it
    // in an async context no instrumented code runs in, so anything it
    // recorded would start a thread of its own.
    fs.writeFileSync(
      path.join(tmp, "stop.js"),
      "setTimeout(globalThis.__ct.webRequestStop, 0, 0, 1);\n",
    );
    const stopped = await record(["stop.js", "-o", "stop-out"], { cwd: tmp });
    const { events } = ctPrintFull(findCtFile(traceDirOf(stopped)));
    const threads = events.flatMap((e) =>
      e.kind === "thread_start" || e.kind === "thread_switch" ? [e.kind] : [],
    );
    expect(threads).toEqual(["thread_start"]);
  });
});
