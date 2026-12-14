/**
 * `jsbound.chk`, the checkpoint index of a boundary recording
 * (`packages/boundary-format/src/checkpoint-index.ts`): one 20-byte row per
 * `Checkpoint` record, `ordinal:u32, seq:u64, log_offset:u64`
 * little-endian, where `log_offset` is the byte offset of the `Checkpoint`
 * frame in `jsbound.log`. The replay runner refuses a recording whose stored
 * index disagrees with its log, so the derivation, the byte layout and the
 * verification are all a contract with the Rust assembler that writes it.
 *
 * No mocks: the log is built with the real encoder and decoded with the
 * real decoder; the expected index bytes are written out by hand from the
 * layout above, not by the encoder under test.
 */

import { describe, expect, it } from "vitest";

import {
  CHECKPOINT_ROW_LEN,
  CheckpointIndexMismatchError,
  type BoundaryRecord,
  type CheckpointRow,
  decodeCheckpointIndex,
  decodeLog,
  decodeRecord,
  deriveCheckpointIndex,
  encodeCheckpointIndex,
  encodeLog,
  verifyCheckpointIndex,
} from "../../packages/boundary-format/src/index.js";

const checkpoint = (seq: bigint, ordinal: number): BoundaryRecord => ({
  record: "Checkpoint",
  seq,
  ordinal,
  scheme: "dom-v1",
  state_hash: "",
  dom_digest: "",
});

const clock = (seq: bigint): BoundaryRecord => ({
  record: "Clock",
  seq,
  src: 1,
  bits: 0n,
});

/** A complete log with three checkpoints among other records. */
const LOG_BYTES = encodeLog([
  {
    record: "Header",
    vocab: 1,
    protocol_level: 0,
    recorder_id: "test",
    framework: "",
    build_hash: "",
    session_id: "",
    prev_session: "",
    capabilities: "",
  },
  {
    record: "Env",
    ua: "",
    ua_major: 1,
    viewport_w: 1,
    viewport_h: 1,
    dpr: 1,
    locale: "",
    tz: "",
    fonts_digest: "",
    color_scheme: 0,
    reduced_motion: 0,
    arms: "",
    url: "",
    referrer_origin: "",
    traceparent: "",
  },
  checkpoint(1n, 0),
  clock(2n),
  clock(3n),
  checkpoint(4n, 1),
  clock(5n),
  checkpoint(6n, 2),
  { record: "End", last_seq: 6n, reason: 1 },
]);
const LOG = decodeLog(LOG_BYTES);

/** The row layout, written byte by byte (little-endian). */
function rowBytes(ordinal: number, seq: bigint, offset: number): number[] {
  const le = (v: bigint, n: number) =>
    Array.from({ length: n }, (_, i) => Number((v >> BigInt(8 * i)) & 0xffn));
  return [...le(BigInt(ordinal), 4), ...le(seq, 8), ...le(BigInt(offset), 8)];
}

/** Whatever `verifyCheckpointIndex` throws for `chk`, or `undefined`. */
function refusal(chk: Uint8Array): CheckpointIndexMismatchError | undefined {
  try {
    verifyCheckpointIndex(LOG, chk);
    return undefined;
  } catch (e) {
    expect(e).toBeInstanceOf(CheckpointIndexMismatchError);
    // The error names itself, so a refusal that is logged reads as one.
    expect((e as Error).name).toBe("CheckpointIndexMismatchError");
    return e as CheckpointIndexMismatchError;
  }
}

describe("jsbound.chk, the checkpoint index", () => {
  it("indexes exactly the Checkpoint records, at the offsets of their frames", () => {
    expect(LOG.termination).toBe("Complete");
    const rows = deriveCheckpointIndex(LOG);
    expect(rows.map((r) => [r.ordinal, r.seq])).toEqual([
      [0, 1n],
      [1, 4n],
      [2, 6n],
    ]);
    // Each log_offset is where that Checkpoint's frame (its length prefix)
    // starts in the log bytes.
    const view = new DataView(LOG_BYTES.buffer);
    for (const row of rows) {
      const len = view.getUint32(row.logOffset, true);
      const frame = LOG_BYTES.subarray(
        row.logOffset + 4,
        row.logOffset + 4 + len,
      );
      expect(decodeRecord(frame, row.logOffset)).toEqual(
        checkpoint(row.seq, row.ordinal),
      );
    }
    // A log with no Checkpoint indexes as nothing.
    expect(
      deriveCheckpointIndex({ ...LOG, records: LOG.records.slice(0, 2) }),
    ).toEqual([]);
  });

  it("is written as 20-byte little-endian rows: ordinal u32, seq u64, log offset u64", () => {
    expect(CHECKPOINT_ROW_LEN).toBe(20);
    const rows: CheckpointRow[] = [
      { ordinal: 0x04030201, seq: 0x0c0b0a0908070605n, logOffset: 0x14131211 },
      { ordinal: 1, seq: 2n, logOffset: 2 ** 40 + 3 },
      // Every field is unsigned: values with the top bit set (2^63 is a log
      // offset a JavaScript number holds exactly).
      { ordinal: 0xffffffff, seq: (1n << 64n) - 1n, logOffset: 2 ** 63 },
    ];
    const bytes = [
      ...[0x01, 0x02, 0x03, 0x04],
      ...[0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c],
      ...[0x11, 0x12, 0x13, 0x14, 0, 0, 0, 0],
      ...[1, 0, 0, 0],
      ...[2, 0, 0, 0, 0, 0, 0, 0],
      ...[3, 0, 0, 0, 0, 1, 0, 0],
      ...[0xff, 0xff, 0xff, 0xff],
      ...[0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff],
      ...[0, 0, 0, 0, 0, 0, 0, 0x80],
    ];
    expect([...encodeCheckpointIndex(rows)]).toEqual(bytes);
    // Read back from the same layout.
    expect(decodeCheckpointIndex(Uint8Array.from(bytes))).toEqual(rows);
    expect(encodeCheckpointIndex([])).toEqual(new Uint8Array());
  });

  it("reads back the rows it was written from, from any view of them", () => {
    const rows = deriveCheckpointIndex(LOG);
    const chk = encodeCheckpointIndex(rows);
    expect(decodeCheckpointIndex(chk)).toEqual(rows);
    // The same bytes at a non-zero offset of a larger buffer.
    const view = new Uint8Array([0xaa, 0xbb, 0xcc, ...chk]).subarray(3);
    expect(decodeCheckpointIndex(view)).toEqual(rows);
    expect(decodeCheckpointIndex(new Uint8Array())).toEqual([]);
  });

  it("decodes nothing from an index cut mid-row", () => {
    const bytes = encodeCheckpointIndex(deriveCheckpointIndex(LOG));
    expect(decodeCheckpointIndex(bytes)).toHaveLength(3);
    for (const len of [1, 19, 21, 59]) {
      expect(decodeCheckpointIndex(bytes.subarray(0, len)), `${len}`).toBe(
        undefined,
      );
    }
    expect(decodeCheckpointIndex(bytes.subarray(0, 40))).toHaveLength(2);
  });

  it("verifies the index the log derives and returns its rows", () => {
    const chk = new Uint8Array(
      deriveCheckpointIndex(LOG).flatMap((r) =>
        rowBytes(r.ordinal, r.seq, r.logOffset),
      ),
    );
    expect(verifyCheckpointIndex(LOG, chk)).toEqual(deriveCheckpointIndex(LOG));
  });

  it("refuses an index that was extended, shortened, cut or reordered", () => {
    const good = encodeCheckpointIndex(deriveCheckpointIndex(LOG));
    expect(refusal(good)).toBe(undefined);

    const extended = new Uint8Array([...good, ...good.subarray(40, 60)]);
    expect(refusal(extended)?.message).toMatch(/4 row\(s\).*3 Checkpoint/);
    // An extra row of zeros, too: no prefix of the index is enough.
    expect(
      refusal(new Uint8Array([...good, ...new Uint8Array(20)])),
    ).toBeInstanceOf(CheckpointIndexMismatchError);

    expect(refusal(good.subarray(0, 40))?.message).toMatch(
      /2 row\(s\).*3 Checkpoint/,
    );
    expect(refusal(new Uint8Array())?.message).toMatch(/0 row\(s\)/);
    expect(refusal(good.subarray(0, 50))?.message).toMatch(
      /50 byte\(s\), not a whole number/,
    );

    const reordered = new Uint8Array([
      ...good.subarray(20, 40),
      ...good.subarray(0, 20),
      ...good.subarray(40),
    ]);
    expect(refusal(reordered)?.message).toMatch(/row 0 /);
  });

  it("names the first row that differs, in any field of any row", () => {
    const good = encodeCheckpointIndex(deriveCheckpointIndex(LOG));
    // One byte of each field: the ordinal of a middle row, the seq and the
    // top byte of the offset of the last row (a reader of fewer than 64 bits
    // misses that one), and the offset of the first row.
    for (const [at, row] of [
      [CHECKPOINT_ROW_LEN * 1 + 0, 1],
      [CHECKPOINT_ROW_LEN * 2 + 4, 2],
      [CHECKPOINT_ROW_LEN * 0 + 12, 0],
      [CHECKPOINT_ROW_LEN * 2 + 19, 2],
    ]) {
      const edited = good.slice();
      edited[at] ^= 0x01;
      expect(refusal(edited)?.message, `byte ${at}`).toMatch(
        new RegExp(`\\brow ${row} is `),
      );
    }
  });
});
