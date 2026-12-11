/**
 * The `envelope` check of the conformance suite's record leg (`checkBatches`
 * in `packages/boundary-conformance/src/envelope.ts`; CodeTracer's
 * JS-Boundary-Recording specification §9.8, Boundary-Ingest §4, the
 * assembler's rules of §5.6) on hand-built batch sequences: what it accepts
 * (a retry of the same bytes, a declared dropped range, a last batch that
 * carries only `End`) and each rule it holds a framework's uploads to.
 *
 * `tests/boundary/conformance.test.ts` runs the check on batches a real
 * framework uploaded and edits a few of them; this file builds each case
 * from records, so every rule is met by exactly one departure from an
 * otherwise conforming session. No mocks and no browser: every batch body
 * is written by the shared batch codec (`encodeBatch`), which the Rust
 * parser is held to, and every joined log is decoded strictly.
 */

import { describe, expect, it } from "vitest";

import {
  type BatchEnvelope,
  type BoundaryRecord,
  decodeLog,
  encodeBatch,
  encodeFrames,
  encodeLog,
  seqOf,
} from "../../packages/boundary-format/src/index.js";
import { checkBatches } from "../../packages/boundary-conformance/src/index.js";
import { renumber } from "../../packages/boundary-replay/src/index.js";

const SESSION = "0123456789abcdef0123456789abcdef";
const OTHER_SESSION = "fedcba9876543210fedcba9876543210";
const BUILD = "ab".repeat(32);
const OTHER_BUILD = "cd".repeat(32);

const header = (session = SESSION): BoundaryRecord => ({
  record: "Header",
  vocab: 1,
  protocol_level: 1,
  recorder_id: "test-recorder/1",
  framework: "test/1",
  build_hash: BUILD,
  session_id: session,
  prev_session: "",
  capabilities: "[]",
});

const env: BoundaryRecord = {
  record: "Env",
  ua: "",
  ua_major: 0,
  viewport_w: 800,
  viewport_h: 600,
  dpr: 1,
  locale: "en-US",
  tz: "UTC",
  fonts_digest: "",
  color_scheme: 0,
  reduced_motion: 0,
  arms: "",
  url: "http://127.0.0.1/counter/index.html",
  referrer_origin: "",
  traceparent: "",
};

/** A timer's task, `kind` 1 unless given; `renumber` sets its `seq`. */
const task = (kind = 1): BoundaryRecord =>
  ({ record: "Task", seq: 0n, task_id: 1n, kind }) as BoundaryRecord;
const end = (): BoundaryRecord => ({ record: "End", last_seq: 0n, reason: 2 });

/**
 * A conforming session's records: `Header`, `Env`, eight tasks (seq 1 to
 * 8) and `End`.
 */
const SESSION_RECORDS = renumber([
  header(),
  env,
  ...Array.from({ length: 8 }, () => task()),
  end(),
]);

/** The seqs of `records`' seq-bearing records. */
const seqsOf = (records: readonly BoundaryRecord[]) =>
  records
    .map((r) => seqOf(r))
    .filter((s): s is bigint => s !== undefined)
    .map(Number);

/** The envelope a conforming recorder writes for batch `i` of `n`. */
function envelopeFor(
  records: readonly BoundaryRecord[],
  i: number,
  n: number,
): BatchEnvelope {
  const seqs = seqsOf(records);
  return {
    session_id: SESSION,
    batch_seq: i,
    first_seq: seqs[0] ?? 0,
    last_seq: seqs[seqs.length - 1] ?? 0,
    dropped: [],
    build_hash: BUILD,
    final: i === n - 1,
  };
}

/**
 * The bodies of `parts`, one batch each, with the envelopes a conforming
 * recorder writes, changed by `edit` where it returns fields.
 */
function bodies(
  parts: readonly (readonly BoundaryRecord[])[],
  edit: (i: number) => Partial<BatchEnvelope> = () => ({}),
): Uint8Array[] {
  return parts.map((records, i) =>
    encodeBatch(
      { ...envelopeFor(records, i, parts.length), ...edit(i) },
      encodeFrames(records),
    ),
  );
}

/** `SESSION_RECORDS` cut before each index of `at`. */
function cut(records: readonly BoundaryRecord[], ...at: number[]) {
  const bounds = [0, ...at, records.length];
  return bounds.slice(1).map((b, i) => records.slice(bounds[i], b));
}

/** Header, Env, seq 1-2 | seq 3-5 | seq 6-8, End. */
const THREE = cut(SESSION_RECORDS, 4, 7);

const problemsOf = (b: Uint8Array[]) => checkBatches(b).problems;

describe("checkBatches: a conforming upload", () => {
  it("accepts a session's batches and joins them into the log the assembler writes", () => {
    const result = checkBatches(bodies(THREE));
    expect(result.problems).toEqual([]);
    expect(result.batches.map((b) => b.envelope.batch_seq)).toEqual([0, 1, 2]);
    // The join is the stream prefix and every batch's frames in order: the
    // session's own log, byte for byte.
    expect(result.log).toEqual(encodeLog(SESSION_RECORDS));
    expect(decodeLog(result.log!).termination).toBe("Complete");
  });

  it("refuses an upload of no batch at all", () => {
    expect(problemsOf([])).toEqual(["no batch was uploaded"]);
  });

  it("skips a batch repeated with the same bytes, the ingest's idempotent retry", () => {
    const [b0, b1, b2] = bodies(THREE);
    const result = checkBatches([b0, b1, b1.slice(), b2]);
    expect(result.problems).toEqual([]);
    expect(result.batches.length).toBe(3);
    expect(result.log).toEqual(encodeLog(SESSION_RECORDS));
  });

  it("accepts a last batch that carries only End", () => {
    const parts = cut(SESSION_RECORDS, 4, 10);
    expect(parts[2].map((r) => r.record)).toEqual(["End"]);
    const result = checkBatches(bodies(parts));
    expect(result.problems).toEqual([]);
    expect(decodeLog(result.log!).termination).toBe("Complete");
  });
});

describe("checkBatches: batch_seq (Boundary-Ingest §4)", () => {
  it("refuses a batch_seq repeated with other bytes, even of the same length", () => {
    const [b0, b1, b2] = bodies(THREE);
    // Batch 1 again, with one task's kind changed: other bytes, same length.
    const changed = THREE[1].map((r, i) =>
      i === 0 ? ({ ...r, kind: 3 } as BoundaryRecord) : r,
    );
    const [, conflicting] = bodies([THREE[0], changed, THREE[2]]);
    expect(conflicting.length).toBe(b1.length);
    expect(conflicting).not.toEqual(b1);
    expect(problemsOf([b0, b1, conflicting, b2])).toEqual([
      "batch_seq 1 arrived twice with different bytes (arrival #2)",
    ]);
  });

  it("refuses a batch_seq that does not start at 0 or skips one", () => {
    expect(problemsOf(bodies(THREE, (i) => ({ batch_seq: i + 1 })))).toEqual([
      "batch_seq skips from -1 to 1 at arrival #0",
    ]);
    expect(
      problemsOf(bodies(THREE, (i) => ({ batch_seq: i === 0 ? 0 : i + 1 }))),
    ).toEqual(["batch_seq skips from 0 to 2 at arrival #1"]);
  });
});

describe("checkBatches: what the batches name (§9.8)", () => {
  it("requires the first batch to begin with Header and Env", () => {
    // The Header alone in batch 0 and the Env first in batch 1: each
    // envelope is in order, but the first batch does not begin the session.
    const parts = cut(SESSION_RECORDS, 1, 4, 7);
    expect(problemsOf(bodies(parts))).toContain(
      "the first batch begins with Header instead of Header, Env",
    );
  });

  it("requires the Header to name the envelope's session", () => {
    const records = renumber([
      header(OTHER_SESSION),
      ...SESSION_RECORDS.slice(1),
    ]);
    expect(problemsOf(bodies(cut(records, 4, 7)))).toEqual([
      `the Header names session ${OTHER_SESSION} build ${BUILD}, the envelope ${SESSION} ${BUILD}`,
    ]);
  });

  it("requires the Header to name the envelope's build", () => {
    const records = renumber([
      { ...header(), build_hash: OTHER_BUILD },
      ...SESSION_RECORDS.slice(1),
    ]);
    expect(problemsOf(bodies(cut(records, 4, 7)))).toEqual([
      `the Header names session ${SESSION} build ${OTHER_BUILD}, the envelope ${SESSION} ${BUILD}`,
    ]);
  });

  it("requires every batch to name the first batch's session and build", () => {
    expect(
      problemsOf(
        bodies(THREE, (i) => (i === 1 ? { build_hash: OTHER_BUILD } : {})),
      ),
    ).toEqual([
      `batch_seq 1 names session ${SESSION} build ${OTHER_BUILD}, the first batch ${SESSION} ${BUILD}`,
    ]);
    expect(
      problemsOf(
        bodies(THREE, (i) => (i === 2 ? { session_id: OTHER_SESSION } : {})),
      ),
    ).toEqual([
      `batch_seq 2 names session ${OTHER_SESSION} build ${BUILD}, the first batch ${SESSION} ${BUILD}`,
    ]);
  });

  it("refuses a Header or an Env after the first batch", () => {
    const withEnv = [THREE[0], [env, ...THREE[1]], THREE[2]];
    expect(problemsOf(bodies(withEnv))).toEqual([
      "batch_seq 1 carries a Header or Env, which only the first batch may",
    ]);
    const withHeader = [THREE[0], [header(), ...THREE[1]], THREE[2]];
    expect(problemsOf(bodies(withHeader))).toEqual([
      "batch_seq 1 carries a Header or Env, which only the first batch may",
    ]);
  });

  it("refuses a Gap in any batch: only the assembler writes one", () => {
    const gap: BoundaryRecord = {
      record: "Gap",
      first_seq: 9n,
      last_seq: 9n,
      reason: 1,
    };
    const withGap = [THREE[0], [...THREE[1], gap], THREE[2]];
    expect(problemsOf(bodies(withGap))).toEqual([
      "batch_seq 1 carries a Gap record, which only the assembler writes",
    ]);
  });
});

describe("checkBatches: the final batch (Boundary-Ingest §4)", () => {
  it("requires the last batch to be final", () => {
    expect(
      problemsOf(bodies(THREE, (i) => (i === 2 ? { final: false } : {}))),
    ).toEqual(["the last batch, batch_seq 2, is not final"]);
  });

  it("refuses a final batch that other batches follow", () => {
    expect(
      problemsOf(bodies(THREE, (i) => (i === 1 ? { final: true } : {}))),
    ).toEqual(["batch_seq 1 is final but 1 batch(es) follow it"]);
  });
});

describe("checkBatches: seq continuity and dropped ranges (§5.6)", () => {
  it("requires a batch to declare the seqs it carries", () => {
    expect(
      problemsOf(bodies(THREE, (i) => (i === 1 ? { last_seq: 9 } : {}))),
    ).toEqual(["batch_seq 1 declares seq 3..9 but carries 3..5"]);
    expect(
      problemsOf(bodies(THREE, (i) => (i === 1 ? { first_seq: 2 } : {}))),
    ).toEqual(["batch_seq 1 declares seq 2..5 but carries 3..5"]);
  });

  /** Batch 1 (seq 3 to 5) lost; the rest renumbered to batch_seq 0, 1. */
  const lost = (dropped: [number, number][]) =>
    bodies([THREE[0], THREE[2]], (i) => (i === 1 ? { dropped } : {}));

  it("refuses a hole no dropped range covers, and joins a declared one as a Gap", () => {
    expect(problemsOf(lost([]))).toEqual([
      "batch_seq 1's first seq 6 does not follow the previous batch's last seq 2, and no dropped range covers 3..5",
    ]);
    const declared = checkBatches(lost([[3, 5]]));
    expect(declared.problems).toEqual([]);
    const records = decodeLog(declared.log!).records;
    expect(records.filter((r) => r.record === "Gap")).toEqual([
      { record: "Gap", first_seq: 3n, last_seq: 5n, reason: 1 },
    ]);
  });

  it("merges adjacent and overlapping dropped ranges before comparing them with the hole", () => {
    expect(
      problemsOf(
        lost([
          [3, 3],
          [4, 5],
        ]),
      ),
    ).toEqual([]);
    expect(
      problemsOf(
        lost([
          [4, 5],
          [3, 4],
        ]),
      ),
    ).toEqual([]);
  });

  it("refuses dropped ranges that do not cover exactly the missing seqs", () => {
    for (const dropped of [
      [[3, 6]],
      [[3, 4]],
      [[4, 5]],
      [
        [3, 3],
        [5, 5],
      ],
    ] as [number, number][][]) {
      expect(problemsOf(lost(dropped)), JSON.stringify(dropped)).toEqual([
        `batch_seq 1's dropped ${JSON.stringify(dropped)} does not cover exactly the missing seq 3..5`,
      ]);
    }
  });

  it("refuses a dropped range declared where no seq is missing", () => {
    expect(
      problemsOf(bodies(THREE, (i) => (i === 1 ? { dropped: [[1, 2]] } : {}))),
    ).toEqual([
      "batch_seq 1 declares dropped [[1,2]] but its first seq 3 follows the previous batch's last seq 2",
    ]);
  });

  it("refuses a dropped range on a batch that carries no seq", () => {
    // An empty batch between batch 0 and the rest.
    const parts = [THREE[0], [], THREE[1], THREE[2]];
    expect(
      problemsOf(bodies(parts, (i) => (i === 1 ? { dropped: [[3, 3]] } : {}))),
    ).toEqual(["batch_seq 1 declares dropped ranges but carries no seq"]);
  });

  it("refuses a batch that repeats the previous batch's last seq", () => {
    // Batch 1 starts again at seq 2 (a copy of batch 0's last task).
    const repeated = [THREE[0], [THREE[0][3], ...THREE[1]], THREE[2]];
    expect(seqsOf(repeated[1])[0]).toBe(2);
    expect(problemsOf(bodies(repeated))).toEqual([
      "batch_seq 1's first seq 2 repeats seqs up to the previous batch's last seq 2",
    ]);
  });

  it("continues from End.last_seq + 1 in a last batch that carries only End", () => {
    // Seq 6 to 8 lost before an End-only last batch: the hole is 6..8.
    const parts = [
      ...cut(SESSION_RECORDS, 4, 7).slice(0, 2),
      [SESSION_RECORDS[10]],
    ];
    expect(parts[2].map((r) => r.record)).toEqual(["End"]);
    expect(problemsOf(bodies(parts))).toEqual([
      "batch_seq 2's first seq 9 does not follow the previous batch's last seq 5, and no dropped range covers 6..8",
    ]);
    const declared = checkBatches(
      bodies(parts, (i) => (i === 2 ? { dropped: [[6, 8]] } : {})),
    );
    expect(declared.problems).toEqual([]);
    expect(decodeLog(declared.log!).termination).toBe("Complete");
  });
});
