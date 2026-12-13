/**
 * The uploaded batch (`batch.ts`): `parseBatch` at the limits of its
 * documented rules, and `encodeBatch`. The shared batch vectors
 * (`format.test.ts`, written by the Rust `parse_batch`'s side) pin one
 * refusal of each kind; these tests hold the parser to each rule at its
 * edge: the envelope's 4 KiB limit, a field that appears once however its
 * name is written, numbers written as integers, seqs a JavaScript number
 * holds exactly, `dropped` ranges `[a, b]` with `1 <= a <= b`. Where the
 * Rust parser decides the same input, the expectation is its decision.
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import {
  BATCH_MAGIC,
  BATCH_VERSION,
  BatchFormatError,
  type BatchEnvelope,
  type BatchErrorCode,
  encodeBatch,
  encodeFrames,
  parseBatch,
} from "../../packages/boundary-format/src/index.js";

import { VECTORS, clock, concat, end, u32le } from "./format-fixtures.js";

const SESSION_ID = "5f0c2a9e7b6d4e1f8a3c9b2d1e0f7a6b";
const BUILD_HASH =
  "9c1e4b7a2d5f8e3c6b9a0d1e2f3a4b5c6d7e8f9a0b1c2d3e4f5a6b7c8d9e0f1a";

/** A well-formed envelope, `over` merged in. */
const envelope = (over: Partial<BatchEnvelope> = {}): BatchEnvelope => ({
  session_id: SESSION_ID,
  batch_seq: 0,
  first_seq: 1,
  last_seq: 1,
  dropped: [],
  build_hash: BUILD_HASH,
  final: false,
  ...over,
});

/**
 * The frame run of a one-record batch, built when a test needs it (an
 * encoder that throws fails that test, not the loading of this file).
 */
const oneFrame = (): Uint8Array => encodeFrames([clock(1n)]);

/** A batch body whose envelope is exactly `text`, then `frames`. */
const rawBatch = (
  text: string,
  frames: Uint8Array = oneFrame(),
): Uint8Array => {
  const json = new TextEncoder().encode(text);
  return concat(
    BATCH_MAGIC,
    Uint8Array.of(BATCH_VERSION),
    u32le(json.length),
    json,
    frames,
  );
};

/** The JSON text of a well-formed envelope with `over`'s fields replaced. */
const envelopeText = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...envelope(), ...over });

/** The code `parseBatch` refuses `body` with, or `undefined` if it parses. */
function refusedWith(body: Uint8Array): BatchErrorCode | undefined {
  try {
    parseBatch(body);
    return undefined;
  } catch (e) {
    if (e instanceof BatchFormatError) return e.code;
    throw e;
  }
}

describe("parseBatch", () => {
  it("checks the whole prefix of a body of exactly five bytes", () => {
    // Five bytes hold the magic and the version: both are judged before
    // the missing envelope length is.
    expect(refusedWith(Uint8Array.of(0x58, 0x54, 0x4a, 0x42, 1))).toBe(
      "BadMagic",
    );
    expect(refusedWith(Uint8Array.of(...BATCH_MAGIC, 2))).toBe(
      "UnsupportedVersion",
    );
    // A well-formed body cut anywhere before its envelope ends.
    const whole = rawBatch(envelopeText());
    const envelopeEnd = whole.length - oneFrame().length;
    for (let n = 0; n < envelopeEnd; n++) {
      expect(refusedWith(whole.subarray(0, n)), `${n} bytes`).toBe("Truncated");
    }
    // Every byte of the magic counts.
    for (let i = 0; i < 4; i++) {
      const body = rawBatch(envelopeText());
      body[i] ^= 0x20;
      expect(refusedWith(body), `magic byte ${i}`).toBe("BadMagic");
    }
    try {
      parseBatch(Uint8Array.of(1, 2, 3));
      expect.unreachable("a three-byte body parses");
    } catch (e) {
      expect(e).toBeInstanceOf(BatchFormatError);
      expect((e as Error).name).toBe("BatchFormatError");
    }
  });

  it("takes an envelope of up to 4 KiB, judged by its declared length", () => {
    // The limit as the format documents it ("at most 4 KiB"), written out
    // rather than read from the module's constant.
    const limit = 4096;
    const text = envelopeText();
    const padded = (n: number) => text + " ".repeat(n - text.length);
    const atLimit = parseBatch(rawBatch(padded(limit)));
    expect(atLimit.envelope).toEqual(envelope());
    expect(refusedWith(rawBatch(padded(limit + 1)))).toBe("EnvelopeTooLarge");
    // The length is a u32: one with the top bit set is too large, whatever
    // follows it.
    for (const declared of [2 ** 31, 0xffffffff]) {
      const body = rawBatch(text);
      new DataView(body.buffer).setUint32(5, declared, true);
      expect(refusedWith(body), `${declared}`).toBe("EnvelopeTooLarge");
    }
  });

  it("refuses a session id or build hash that is not lowercase hex of its length", () => {
    const digits = (s: string, at: number, c: string) =>
      s.slice(0, at) + c + s.slice(at + 1);
    for (const [field, value] of [
      ["session_id", SESSION_ID],
      ["build_hash", BUILD_HASH],
    ] as const) {
      for (const bad of [
        digits(value, 0, "g"),
        digits(value, 7, "g"),
        digits(value, value.length - 1, "g"),
        digits(value, value.length - 1, "-"),
        digits(value, 0, "A"),
        value.toUpperCase(),
        value.slice(1),
        value + "0",
      ]) {
        expect(
          refusedWith(rawBatch(envelopeText({ [field]: bad }))),
          `${field} ${bad}`,
        ).toBe("BadEnvelope");
      }
    }
  });

  it("refuses an empty envelope as a bad envelope, not a truncation", () => {
    expect(refusedWith(rawBatch("", new Uint8Array(0)))).toBe("BadEnvelope");
  });

  it("takes a batch whose envelope is followed by no frame", () => {
    const parsed = parseBatch(rawBatch(envelopeText(), new Uint8Array(0)));
    expect(parsed.envelope).toEqual(envelope());
    expect(parsed.records).toEqual([]);
    expect(parsed.frames).toHaveLength(0);
  });

  it("refuses an envelope that is not a JSON object", () => {
    for (const text of ["null", "[]", "5", '"x"', "true"]) {
      expect(refusedWith(rawBatch(text)), text).toBe("BadEnvelope");
    }
  });

  it("refuses a field that appears twice, however its name is written", () => {
    // serde, the Rust parser, unescapes a key before it matches it to a
    // field, so `batch_seq` is `batch_seq`.
    // JSON also allows whitespace between a key and its colon.
    for (const repeat of ['"batch\\u005fseq":0', '"batch_seq" \n:0']) {
      const text = envelopeText().replace(
        '"batch_seq":0',
        `"batch_seq":0,${repeat}`,
      );
      expect(JSON.parse(text), repeat).toMatchObject({ batch_seq: 0 });
      expect(refusedWith(rawBatch(text)), repeat).toBe("BadEnvelope");
    }
  });

  it("refuses a number not written as an integer", () => {
    for (const n of ["1e0", "1E0", "1e+0", "10e-1", "1.0", "1.5"]) {
      const text = envelopeText().replace('"batch_seq":0', `"batch_seq":${n}`);
      expect(refusedWith(rawBatch(text)), n).toBe("BadEnvelope");
    }
    const inRange = envelopeText({ dropped: [[1, 2]] }).replace(
      "[[1,2]]",
      "[[1,2e0]]",
    );
    expect(refusedWith(rawBatch(inRange))).toBe("BadEnvelope");
    // The negative control: an integer, and digits inside a string.
    expect(refusedWith(rawBatch(envelopeText({ batch_seq: 10 })))).toBe(
      undefined,
    );
  });

  it("refuses a seq above 2^53 - 1, which a JavaScript number cannot hold exactly", () => {
    const max = Number.MAX_SAFE_INTEGER;
    for (const field of ["batch_seq", "first_seq", "last_seq"]) {
      expect(
        parseBatch(rawBatch(envelopeText({ [field]: max }))).envelope,
      ).toMatchObject({ [field]: max });
      expect(
        refusedWith(rawBatch(envelopeText({ [field]: max + 1 }))),
        field,
      ).toBe("BadEnvelope");
    }
    expect(
      refusedWith(rawBatch(envelopeText({ dropped: [[1, max + 1]] }))),
    ).toBe("BadEnvelope");
  });

  it("takes a dropped range of a single seq, and one that starts at seq 1", () => {
    for (const dropped of [
      [[1, 1]],
      [[1, 4]],
      [[3, 3]],
      [
        [1, 1],
        [5, 9],
      ],
    ]) {
      expect(
        parseBatch(rawBatch(envelopeText({ dropped }))).envelope.dropped,
      ).toEqual(dropped);
    }
  });

  it("refuses a dropped range that is not a pair of seqs", () => {
    for (const dropped of [
      [[1, "2"]],
      [["1", 2]],
      [[1, null]],
      [{ 0: 1, 1: 2, length: 2 }],
      [[1, 2], 3],
      {},
      { 0: [1, 2], length: 1 },
    ]) {
      expect(
        refusedWith(rawBatch(envelopeText({ dropped }))),
        JSON.stringify(dropped),
      ).toBe("BadEnvelope");
    }
  });

  it("returns the frame run the records were encoded as", () => {
    // Every valid shared batch vector: its frames, as uploaded, are the
    // module's frame encoding of its records.
    const manifest = JSON.parse(
      readFileSync(join(VECTORS, "batches.json"), "utf8"),
    ) as { vectors: { name: string; class: string; bytes: string }[] };
    let checked = 0;
    for (const v of manifest.vectors.filter((x) => x.class === "valid")) {
      const parsed = parseBatch(
        new Uint8Array(readFileSync(join(VECTORS, v.bytes))),
      );
      expect([...encodeFrames(parsed.records)], v.name).toEqual([
        ...parsed.frames,
      ]);
      checked++;
    }
    expect(checked).toBeGreaterThanOrEqual(4);
  });
});

describe("encodeBatch", () => {
  it("writes the envelope's fields in their documented order, whatever the object's", () => {
    const fields = Object.entries(
      envelope({ batch_seq: 2, dropped: [[3, 4]], final: true }),
    );
    const reversed = Object.fromEntries(fields.reverse()) as BatchEnvelope;
    const frames = encodeFrames([clock(5n), end(5n)]);
    const body = encodeBatch(reversed, frames);
    const envLen = new DataView(body.buffer).getUint32(5, true);
    const text = new TextDecoder().decode(body.subarray(9, 9 + envLen));
    expect(Object.keys(JSON.parse(text))).toEqual([
      "session_id",
      "batch_seq",
      "first_seq",
      "last_seq",
      "dropped",
      "build_hash",
      "final",
    ]);
    const parsed = parseBatch(body);
    expect(parsed.envelope).toEqual(reversed);
    expect([...parsed.frames]).toEqual([...frames]);
  });
});
