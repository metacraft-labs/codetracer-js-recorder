/**
 * The checkpoint cadence oracle of the conformance suite
 * (`checkpointCadence` in `packages/boundary-conformance/src/cadence.ts`;
 * CodeTracer's JS-Boundary-Recording specification §7.3) on its triggers,
 * its parsing rule and its bookkeeping: a checkpoint is due once 256
 * seq-bearing records or 2000 ms of recorded time (wall clock from `Clock`
 * src 1 and 3, monotonic from src 2 and 4) have passed since the last one;
 * none is due, or may be taken, while the document parses; ordinals count
 * from 0; a final checkpoint precedes `End` when anything was written since
 * the last one.
 *
 * `tests/boundary/cadence-oracle.test.ts` covers where a checkpoint may sit
 * relative to an input's pre-`Task` records; this file covers when one is
 * due. No mocks and no browser: the oracle is a pure function of a decoded
 * log, and each list here is the shape a recorder writes, numbered by the
 * replay package's own `renumber` as a recorder numbers its records.
 */

import { describe, expect, it } from "vitest";

import type { BoundaryRecord } from "../../packages/boundary-format/src/index.js";
import {
  CHECKPOINT_RECORDED_MS,
  CHECKPOINT_RECORDS,
  checkpointCadence,
  clockValue,
} from "../../packages/boundary-conformance/src/index.js";
import { renumber } from "../../packages/boundary-replay/src/index.js";

/** A record with a placeholder `seq`; {@link renumber} sets every one. */
const rec = (r: Record<string, unknown>): BoundaryRecord =>
  ({ seq: 0n, ...r }) as unknown as BoundaryRecord;

/** The IEEE-754 bits of `v`, as a recorder writes them into `Clock.bits`. */
function bitsOf(v: number): bigint {
  const d = new DataView(new ArrayBuffer(8));
  d.setFloat64(0, v);
  return d.getBigUint64(0);
}

/** The start of a macrotask: a timer's `Task` (kind 1). */
const task = () => rec({ record: "Task", task_id: 1n, kind: 1 });
/** A boundary read that is not a task start and not a clock. */
const read = () => rec({ record: "Random", src: 1, bytes: new Uint8Array(4) });
const reads = (n: number) => Array.from({ length: n }, read);
const clock = (src: number, ms: number) =>
  rec({ record: "Clock", src, bits: bitsOf(ms) });
const checkpoint = (ordinal: number) =>
  rec({
    record: "Checkpoint",
    ordinal,
    scheme: "dom-v1",
    state_hash: "00",
    dom_digest: "",
  });
const loading = (phase: number) =>
  rec({ record: "Loading", phase, elements: 1, scripts: 0, text: 0 });
const docTask = (kind: number) =>
  rec({ record: "DocTask", kind, src: "", target: "", event: "" });
const end = (): BoundaryRecord =>
  ({ record: "End", last_seq: 0n, reason: 2 }) as unknown as BoundaryRecord;

/** `parts` flattened and numbered from seq 1, `End.last_seq` following. */
const log = (...parts: (BoundaryRecord | BoundaryRecord[])[]) =>
  renumber(parts.flat());

/** The `seq` of the `n`th (from 0) record of kind `kind` in `records`. */
function seqOfNth(
  records: readonly BoundaryRecord[],
  kind: string,
  n = 0,
): string {
  const found = records.filter((r) => r.record === kind)[n] as
    | { seq: bigint }
    | undefined;
  if (found === undefined) throw new Error(`no ${kind} #${n}`);
  return found.seq.toString();
}

const missing = (seq: string) => `no checkpoint before the task at seq ${seq}`;

describe("checkpointCadence: the record-count trigger (§7.3)", () => {
  it("a checkpoint falls due after exactly 256 records, not 255", () => {
    expect(CHECKPOINT_RECORDS).toBe(256);
    // 256 records, then a task start: a checkpoint was due before it.
    const due = log(task(), reads(255), task(), checkpoint(0), end());
    expect(checkpointCadence(due).violations).toEqual([
      missing(seqOfNth(due, "Task", 1)),
    ]);
    // Negative control: one record fewer, and nothing is due there.
    const early = log(task(), reads(254), task(), checkpoint(0), end());
    expect(checkpointCadence(early).violations).toEqual([]);
  });

  it("reports a checkpoint taken after 256 records as due by count, not by time", () => {
    const records = log(
      task(),
      reads(255),
      checkpoint(0),
      task(),
      checkpoint(1),
      end(),
    );
    const result = checkpointCadence(records);
    expect(result.violations).toEqual([]);
    expect(result.dueByCount).toEqual([
      Number(seqOfNth(records, "Checkpoint", 0)),
    ]);
    expect(result.dueByTime).toEqual([]);
    expect(result.checkpoints).toBe(2);
  });
});

describe("checkpointCadence: the recorded-time trigger (§7.3)", () => {
  // Every clock source the oracle reads recorded time from: wall clock
  // (src 1 `Date.now`, 3 its other reader) and monotonic (src 2
  // `performance.now`, 4 its other reader).
  it.each([1, 2, 3, 4])(
    "a checkpoint falls due once Clock src %i has advanced 2000 ms",
    (src) => {
      expect(CHECKPOINT_RECORDED_MS).toBe(2000);
      const after = (ms: number) =>
        log(
          task(),
          clock(src, 10_000),
          task(),
          clock(src, 10_000 + ms),
          task(),
          checkpoint(0),
          end(),
        );
      const due = after(2000);
      expect(checkpointCadence(due).violations).toEqual([
        missing(seqOfNth(due, "Task", 2)),
      ]);
      // Negative control: 1999 ms is not 2000, and nothing is due.
      expect(checkpointCadence(after(1999)).violations).toEqual([]);
    },
  );

  it("reports a checkpoint taken at the 2000 ms mark as due by time", () => {
    const records = log(
      task(),
      clock(1, 10_000),
      task(),
      clock(1, 12_000),
      checkpoint(0),
      task(),
      checkpoint(1),
      end(),
    );
    const result = checkpointCadence(records);
    expect(result.violations).toEqual([]);
    expect(result.dueByTime).toEqual([
      Number(seqOfNth(records, "Checkpoint", 0)),
    ]);
    expect(result.dueByCount).toEqual([]);
  });

  it("measures recorded time from the last checkpoint, not from the first clock read", () => {
    // 10 s, then 12 s (due: a checkpoint), then 13 s: one second since the
    // checkpoint, so nothing is due at the task after it.
    const records = log(
      task(),
      clock(1, 10_000),
      task(),
      clock(1, 12_000),
      checkpoint(0),
      task(),
      clock(1, 13_000),
      task(),
      checkpoint(1),
      end(),
    );
    expect(checkpointCadence(records).violations).toEqual([]);
  });

  it("decodes Clock.bits as the IEEE-754 value they carry", () => {
    for (const v of [0, 1, -2.5, 1000.125, 1_761_000_000_000, 2 ** -1074]) {
      expect(clockValue(bitsOf(v))).toBe(v);
    }
  });
});

describe("checkpointCadence: no checkpoint while the document parses (§7.3, §6)", () => {
  /** 256 records and a task start before the parser's `Loading`. */
  const beforeLoading = () => [task(), ...reads(255), task()];

  it("treats a log that says the document parsed as parsing from its start", () => {
    // The task start after 256 records comes before the Loading{phase 1},
    // but the document was parsing from the session's start.
    const records = log(beforeLoading(), loading(1), task(), end());
    expect(checkpointCadence(records).violations).toEqual([]);
  });

  it("refuses a checkpoint taken while the document parses", () => {
    const records = log(loading(1), task(), checkpoint(0), task(), end());
    expect(checkpointCadence(records).violations).toEqual([
      `checkpoint at seq ${seqOfNth(records, "Checkpoint")} was taken while the document parsed`,
    ]);
  });

  it("needs no final checkpoint before an End written while the document parses", () => {
    const records = log(loading(1), task(), reads(3), end());
    expect(checkpointCadence(records).violations).toEqual([]);
  });

  // What ends the parsing: the DocTask of DOMContentLoaded (2) or load (3),
  // or a Loading of a later phase. A script's DocTask (1) does not.
  it.each([
    ["the DocTask of DOMContentLoaded", docTask(2)],
    ["the DocTask of load", docTask(3)],
    ["a Loading of the parsed phase", loading(2)],
    ["a Loading of the content-loaded phase", loading(3)],
  ])("ends the parsing at %s, after which a checkpoint is due", (_, ender) => {
    const records = log(beforeLoading(), loading(1), ender, task(), end());
    const { violations } = checkpointCadence(records);
    expect(violations).toContain(missing(seqOfNth(records, "Task", 2)));
  });

  it("does not end the parsing at a script's DocTask", () => {
    const records = log(beforeLoading(), loading(1), docTask(1), task(), end());
    expect(checkpointCadence(records).violations).toEqual([]);
  });
});

describe("checkpointCadence: the checkpoints' own sequence (§7.3)", () => {
  it("requires ordinals to count from 0 by one", () => {
    const withOrdinals = (a: number, b: number) =>
      log(task(), reads(255), checkpoint(a), task(), checkpoint(b), end());
    expect(checkpointCadence(withOrdinals(0, 1)).violations).toEqual([]);
    const skipped = withOrdinals(0, 2);
    expect(checkpointCadence(skipped).violations).toEqual([
      `checkpoint at seq ${seqOfNth(skipped, "Checkpoint", 1)} has ordinal 2, expected 1`,
    ]);
    const repeated = withOrdinals(0, 0);
    expect(checkpointCadence(repeated).violations).toEqual([
      `checkpoint at seq ${seqOfNth(repeated, "Checkpoint", 1)} has ordinal 0, expected 1`,
    ]);
  });

  it("refuses a checkpoint that follows another with nothing between", () => {
    const records = log(
      task(),
      reads(255),
      checkpoint(0),
      checkpoint(1),
      task(),
      checkpoint(2),
      end(),
    );
    expect(checkpointCadence(records).violations).toContain(
      `checkpoint at seq ${seqOfNth(records, "Checkpoint", 1)} follows another with nothing between`,
    );
  });

  it("accepts a final checkpoint before End that was not due, and requires one", () => {
    // A short session: the final checkpoint is not due by either trigger,
    // and is still the one §7.3 requires before End.
    expect(
      checkpointCadence(log(task(), reads(3), checkpoint(0), end())).violations,
    ).toEqual([]);
    expect(checkpointCadence(log(task(), reads(3), end())).violations).toEqual([
      "no final checkpoint before End: 4 record(s) were written since the last one",
    ]);
  });

  it("refuses a checkpoint in the middle of a session that was not due", () => {
    const records = log(
      task(),
      reads(3),
      checkpoint(0),
      task(),
      checkpoint(1),
      end(),
    );
    expect(checkpointCadence(records).violations).toEqual([
      `checkpoint at seq ${seqOfNth(records, "Checkpoint", 0)} was not due`,
    ]);
  });
});
