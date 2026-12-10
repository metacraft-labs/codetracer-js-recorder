/**
 * `jsbound.chk`, the checkpoint index (`checkpoint-index.ts`): one
 * fixed-width row per `Checkpoint` record of the log, `ordinal:u32,
 * seq:u64, log_offset:u64` little-endian, derived from the log, and a
 * stored index refused when it disagrees with the log it indexes.
 *
 * The logs are built with the module's encoder; where a row is checked
 * against the log, the oracle reads the frame at the row's offset from the
 * log's bytes, not the decoder's offsets.
 */

import { describe, expect, it } from "vitest";

import {
  CHECKPOINT_ROW_LEN,
  CheckpointIndexMismatchError,
  type CheckpointRow,
  type DecodedLog,
  decodeCheckpointIndex,
  decodeLog,
  decodeRecord,
  deriveCheckpointIndex,
  encodeCheckpointIndex,
  nextFrame,
  verifyCheckpointIndex,
} from "../../packages/boundary-format/src/index.js";

import {
  checkpoint,
  clock,
  concat,
  end,
  gap,
  logOf,
} from "./format-fixtures.js";

// The logs are built inside each test, so that an encoder or decoder that
// throws fails the tests that use it, not the loading of this file.

/** A log with three Checkpoints among other records, ordinals 0 to 2. */
const logBytes = (): Uint8Array =>
  logOf(
    clock(1n),
    checkpoint(2n, 0),
    clock(3n),
    gap(4n, 6n),
    checkpoint(7n, 1),
    checkpoint(8n, 2),
    end(8n),
  );
/** That log, decoded. */
const decoded = (): DecodedLog => decodeLog(logBytes());
/** A decoded log with no Checkpoint. */
const plain = (): DecodedLog => decodeLog(logOf(clock(1n), end(1n)));

describe("the checkpoint index", () => {
  it("has a row for every Checkpoint, in log order, at its frame's offset", () => {
    const bytes = logBytes();
    const rows = deriveCheckpointIndex(decodeLog(bytes));
    expect(rows.map((r) => [r.ordinal, r.seq])).toEqual([
      [0, 2n],
      [1, 7n],
      [2, 8n],
    ]);
    for (const row of rows) {
      const frame = nextFrame(bytes, row.logOffset);
      expect(frame?.offset).toBe(row.logOffset);
      expect(decodeRecord(frame!.payload)).toEqual(
        checkpoint(row.seq, row.ordinal),
      );
    }
    expect(deriveCheckpointIndex(plain())).toEqual([]);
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
    expect(encodeCheckpointIndex([])).toHaveLength(0);
  });

  it("reads back the rows it was written from, from any view of them", () => {
    const rows = deriveCheckpointIndex(decoded());
    const chk = encodeCheckpointIndex(rows);
    expect(decodeCheckpointIndex(chk)).toEqual(rows);
    // The same bytes at a non-zero offset of a larger buffer.
    const view = concat(Uint8Array.of(0xaa, 0xbb, 0xcc), chk).subarray(3);
    expect(decodeCheckpointIndex(view)).toEqual(rows);
    expect(decodeCheckpointIndex(new Uint8Array(0))).toEqual([]);
  });

  it("reads nothing from bytes that are not a whole number of rows", () => {
    for (const n of [1, 19, 21, 39, 41]) {
      expect(decodeCheckpointIndex(new Uint8Array(n)), `${n}`).toBe(undefined);
    }
  });
});

describe("verifyCheckpointIndex", () => {
  /** The log's index as `jsbound.chk` stores it, and its rows. */
  const stored = (): { rows: CheckpointRow[]; chk: Uint8Array } => {
    const rows = deriveCheckpointIndex(decoded());
    return { rows, chk: encodeCheckpointIndex(rows) };
  };

  it("returns the rows of an index that agrees with its log", () => {
    const { rows, chk } = stored();
    expect(verifyCheckpointIndex(decoded(), chk)).toEqual(rows);
    expect(verifyCheckpointIndex(plain(), new Uint8Array(0))).toEqual([]);
  });

  /** The error `verifyCheckpointIndex` refuses `index` with. */
  function refused(index: Uint8Array, log = decoded()): Error {
    try {
      verifyCheckpointIndex(log, index);
    } catch (e) {
      expect(e).toBeInstanceOf(CheckpointIndexMismatchError);
      expect((e as Error).name).toBe("CheckpointIndexMismatchError");
      return e as Error;
    }
    throw new Error("the index was accepted");
  }

  it("refuses an edited row, naming the first row that differs", () => {
    const { chk } = stored();
    // One byte of each field of a row: the ordinal, the seq, the offset.
    for (const [at, row] of [
      [CHECKPOINT_ROW_LEN * 1 + 0, 1],
      [CHECKPOINT_ROW_LEN * 2 + 4, 2],
      [CHECKPOINT_ROW_LEN * 0 + 12, 0],
      [CHECKPOINT_ROW_LEN * 2 + 19, 2],
    ]) {
      const edited = chk.slice();
      edited[at] ^= 0x01;
      expect(refused(edited).message, `byte ${at}`).toMatch(
        new RegExp(`\\brow ${row}\\b`),
      );
    }
  });

  it("refuses reordered rows, naming the first row out of place", () => {
    const { chk } = stored();
    const swapped = concat(
      chk.subarray(CHECKPOINT_ROW_LEN, 2 * CHECKPOINT_ROW_LEN),
      chk.subarray(0, CHECKPOINT_ROW_LEN),
      chk.subarray(2 * CHECKPOINT_ROW_LEN),
    );
    expect(refused(swapped).message).toMatch(/\brow 0\b/);
  });

  it("refuses an index extended, shortened or cut mid-row", () => {
    const { chk } = stored();
    const last = chk.subarray(chk.length - CHECKPOINT_ROW_LEN);
    refused(concat(chk, last));
    refused(chk.subarray(0, chk.length - CHECKPOINT_ROW_LEN));
    refused(chk.subarray(0, chk.length - 1));
    refused(concat(chk, Uint8Array.of(0)));
    refused(new Uint8Array(0));
    refused(chk.subarray(0, CHECKPOINT_ROW_LEN), plain());
  });
});
