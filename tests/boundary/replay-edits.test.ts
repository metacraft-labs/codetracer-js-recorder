/**
 * The seeded edits of a recorded boundary log
 * (`packages/boundary-replay/src/edit.ts`), with which the replay runner's
 * tests and the conformance suite's replay leg prove that a replay diverges
 * where and how it must.
 *
 * An edit is only useful if the edited log is still one the replay reads:
 * every edit returns records that decode strictly, with the `seq`s
 * renumbered from 1, a `Gap` keeping its length and `End.last_seq`
 * following. These tests hold the edits to that, and to editing exactly the
 * record they name, on logs written here (no browser).
 */

import { describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  decodeLog,
  encodeLog,
  seqOf,
} from "../../packages/boundary-format/src/index.js";
import {
  isPageRead,
  logBytes,
  renumber,
  seqAt,
  withoutRecord,
  withRecordBefore,
  withRecordReplaced,
  withRecordsSwapped,
} from "../../packages/boundary-replay/src/index.js";

/** A record with a placeholder `seq`; {@link renumber} sets every one. */
const rec = (r: Record<string, unknown>): BoundaryRecord =>
  ({ seq: 0n, ...r }) as unknown as BoundaryRecord;
/** A record that has no `seq` (Header, Env, End, Gap). */
const unnumbered = (r: Record<string, unknown>): BoundaryRecord =>
  r as unknown as BoundaryRecord;

const HEADER = unnumbered({
  record: "Header",
  vocab: 1,
  protocol_level: 0,
  recorder_id: "test",
  framework: "",
  build_hash: "00",
  session_id: "07",
  prev_session: "",
  capabilities: "[]",
});
const ENV = unnumbered({
  record: "Env",
  ua: "test",
  ua_major: 120,
  viewport_w: 800,
  viewport_h: 600,
  dpr: 1,
  locale: "en-US",
  tz: "UTC",
  fonts_digest: "",
  color_scheme: 1,
  reduced_motion: 0,
  arms: "",
  url: "https://site.test/",
  referrer_origin: "",
  traceparent: "",
});
const clock = (bits: bigint) => rec({ record: "Clock", src: 1, bits });
const gap = (len: bigint) =>
  unnumbered({ record: "Gap", first_seq: 0n, last_seq: len - 1n, reason: 2 });
const END = unnumbered({ record: "End", last_seq: 0n, reason: 1 });

/**
 * A session with a `Gap` of three records in it: Header, Env, clocks 1 and
 * 2, the Gap, clocks 3 and 4, End.
 */
const SESSION = renumber([
  HEADER,
  ENV,
  clock(1n),
  clock(2n),
  gap(3n),
  clock(3n),
  clock(4n),
  END,
]);

/** The clocks' `bits` and seqs, and the Gap's and End's seqs, in order. */
function shape(records: readonly BoundaryRecord[]): string[] {
  return records.map((r) => {
    switch (r.record) {
      case "Clock":
        return `clock${r.bits}@${r.seq}`;
      case "Gap":
        return `gap@${r.first_seq}..${r.last_seq}`;
      case "End":
        return `end@${r.last_seq}`;
      default:
        return r.record;
    }
  });
}

/** `records` decoded strictly after encoding (throws on a refusal). */
function roundTrip(records: readonly BoundaryRecord[]): BoundaryRecord[] {
  const decoded = decodeLog(encodeLog(records));
  expect(decoded.records.length).toBe(records.length);
  return decoded.records;
}

describe("seeded edits of a boundary log", () => {
  it("renumber_numbers_from_one_keeps_a_gap_s_length_and_ends_at_the_last_seq", () => {
    expect(shape(SESSION)).toEqual([
      "Header",
      "Env",
      "clock1@1",
      "clock2@2",
      "gap@3..5",
      "clock3@6",
      "clock4@7",
      "end@7",
    ]);
    // Header and Env are not numbered.
    expect(seqOf(SESSION[0])).toBeUndefined();
    expect(seqOf(SESSION[1])).toBeUndefined();
    // Renumbering a numbered log changes nothing, and it decodes strictly.
    expect(shape(renumber(SESSION))).toEqual(shape(SESSION));
    expect(shape(roundTrip(SESSION))).toEqual(shape(SESSION));
  });

  it("without_record_removes_exactly_that_record_and_renumbers", () => {
    const edited = withoutRecord(SESSION, 3);
    expect(shape(edited)).toEqual([
      "Header",
      "Env",
      "clock1@1",
      "gap@2..4",
      "clock3@5",
      "clock4@6",
      "end@6",
    ]);
    expect(shape(roundTrip(edited))).toEqual(shape(edited));
    // The record after a Gap: the Gap keeps its length.
    expect(shape(withoutRecord(SESSION, 5))).toEqual([
      "Header",
      "Env",
      "clock1@1",
      "clock2@2",
      "gap@3..5",
      "clock4@6",
      "end@6",
    ]);
  });

  it("with_record_before_inserts_the_record_at_the_index_and_renumbers", () => {
    const edited = withRecordBefore(SESSION, 3, clock(9n));
    expect(shape(edited)).toEqual([
      "Header",
      "Env",
      "clock1@1",
      "clock9@2",
      "clock2@3",
      "gap@4..6",
      "clock3@7",
      "clock4@8",
      "end@8",
    ]);
    expect(shape(roundTrip(edited))).toEqual(shape(edited));
    // Before the End: the inserted record is the last one.
    expect(shape(withRecordBefore(SESSION, 7, clock(9n))).slice(-2)).toEqual([
      "clock9@8",
      "end@8",
    ]);
  });

  it("with_records_swapped_keeps_each_position_s_seq", () => {
    const edited = withRecordsSwapped(SESSION, 2, 6);
    expect(shape(edited)).toEqual([
      "Header",
      "Env",
      "clock4@1",
      "clock2@2",
      "gap@3..5",
      "clock3@6",
      "clock1@7",
      "end@7",
    ]);
    expect(shape(roundTrip(edited))).toEqual(shape(edited));
  });

  it("with_record_replaced_puts_the_record_there_as_given", () => {
    const replacement = { ...clock(9n), seq: 2n } as BoundaryRecord;
    const edited = withRecordReplaced(SESSION, 3, replacement);
    expect(edited[3]).toBe(replacement);
    expect(shape(edited)).toEqual([
      "Header",
      "Env",
      "clock1@1",
      "clock9@2",
      "gap@3..5",
      "clock3@6",
      "clock4@7",
      "end@7",
    ]);
    // The input is left as it was.
    expect(shape(SESSION)[3]).toBe("clock2@2");
  });

  it("seq_at_names_a_record_by_its_seq_and_a_gap_by_its_first", () => {
    expect(seqAt(SESSION, 2)).toBe("1");
    expect(seqAt(SESSION, 4)).toBe("3");
    expect(seqAt(SESSION, 6)).toBe("7");
    for (const i of [0, 1, 7, 8]) {
      expect(() => seqAt(SESSION, i), `${i}`).toThrow(`record ${i} has no seq`);
    }
  });

  it("log_bytes_are_the_records_as_a_bare_stream", () => {
    const bytes = logBytes(SESSION);
    expect(Buffer.from(bytes.subarray(0, 4)).toString("latin1")).toBe("CTBL");
    expect(shape(decodeLog(bytes).records)).toEqual(shape(SESSION));
  });
});

/** A record as JSON, for a failure message. */
const describeRecord = (r: BoundaryRecord): string =>
  JSON.stringify(r, (_, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );

describe("which records are the page's own reads", () => {
  it("page_reads_are_the_reads_the_page_makes_in_its_own_code", () => {
    const reads = [
      clock(1n),
      rec({ record: "Random", src: 1, bytes: new Uint8Array(4) }),
      rec({
        record: "NetRequest",
        req_id: 1n,
        api: 1,
        method: "GET",
        url: "/",
        body_digest: "",
      }),
      rec({ record: "StorageRead", area: 1, key: "k", present: 1, value: "v" }),
      rec({
        record: "LayoutRead",
        target: "window",
        prop: "innerWidth",
        value: "800",
      }),
      rec({ record: "Declassify", fn_id: "f", output: "1" }),
      // pushState and replaceState.
      rec({ record: "Navigation", kind: 1, url: "https://site.test/a" }),
      rec({ record: "Navigation", kind: 2, url: "https://site.test/b" }),
    ];
    for (const r of reads) expect(isPageRead(r), describeRecord(r)).toBe(true);
    // What the scheduler releases, or the page does not ask for.
    const notReads = [
      rec({ record: "Task", task_id: 1n, kind: 1 }),
      rec({ record: "TaskReg", task_id: 1n, kind: 1, delay_ms: 0 }),
      rec({
        record: "Input",
        task_id: 1n,
        type: "click",
        target: "path:#b",
        props: "{}",
        label: "",
      }),
      rec({ record: "DomEffect", target: "path:#b", effect: 1, value: "" }),
      rec({
        record: "Checkpoint",
        ordinal: 0,
        scheme: "dom-v1",
        state_hash: "ab",
        dom_digest: "",
      }),
      rec({ record: "Mark", name: "m", data: "" }),
      rec({ record: "Loading", phase: 1, elements: 1, scripts: 0, text: 0 }),
      rec({ record: "DocTask", kind: 2, src: "", target: "", event: "" }),
      ...[3, 4, 5].map((kind) =>
        rec({ record: "Navigation", kind, url: "https://site.test/" }),
      ),
      HEADER,
      ENV,
      gap(1n),
      END,
    ];
    for (const r of notReads)
      expect(isPageRead(r), describeRecord(r)).toBe(false);
  });
});
