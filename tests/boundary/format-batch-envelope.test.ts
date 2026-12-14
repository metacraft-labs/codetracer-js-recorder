/**
 * The batch parser of `@codetracer/boundary-format` (`parseBatch`) at the
 * edges the shared batch vectors (`format.test.ts`,
 * `jsbound_ts_batch_codec_agrees_with_rust_vectors`) do not reach: the
 * prefix of a body of exactly five bytes, a body cut anywhere before its
 * envelope ends, an envelope of exactly the size limit, a declared length
 * with its top bit set and an empty envelope, numbers written with an
 * exponent or a fraction (inside `dropped` too), a field written twice
 * however its name is spelled, hex fields of the wrong length or with a
 * digit that is not lowercase hex, seqs above 2^53 - 1, `dropped` ranges
 * of one seq, from seq 1, and ones that are not a pair of seqs, an
 * envelope that is JSON but not an object, and the field order
 * `encodeBatch` writes. Where the Rust parser decides the same input, the
 * expectation is its decision.
 *
 * Every refusal must be a `BatchFormatError` with its code, as the ingest
 * reports it; each is paired with the nearest body that parses.
 */

import { describe, expect, it } from "vitest";

import {
  BATCH_MAGIC,
  BATCH_VERSION,
  BatchFormatError,
  MAX_ENVELOPE_LEN,
  type BatchEnvelope,
  type BatchErrorCode,
  type BoundaryRecord,
  encodeBatch,
  encodeFrames,
  parseBatch,
} from "../../packages/boundary-format/src/index.js";

const SESSION = "0123456789abcdef0123456789abcdef";
const BUILD = "ab".repeat(32);

const ENVELOPE: BatchEnvelope = {
  session_id: SESSION,
  batch_seq: 0,
  first_seq: 1,
  last_seq: 2,
  dropped: [],
  build_hash: BUILD,
  final: false,
};

const RECORDS: BoundaryRecord[] = [
  { record: "Clock", seq: 1n, src: 1, bits: 5n },
  { record: "Clock", seq: 2n, src: 2, bits: 6n },
];

/** A batch body whose envelope is exactly the text `json`. */
function body(json: string, frames = new Uint8Array()): Uint8Array {
  const text = new TextEncoder().encode(json);
  const out = new Uint8Array(9 + text.length + frames.length);
  out.set(BATCH_MAGIC, 0);
  out[4] = BATCH_VERSION;
  new DataView(out.buffer).setUint32(5, text.length, true);
  out.set(text, 9);
  out.set(frames, 9 + text.length);
  return out;
}

/** The envelope text with `fields` replacing or adding to {@link ENVELOPE}. */
const envelopeText = (fields: Record<string, unknown> = {}): string =>
  JSON.stringify({ ...ENVELOPE, ...fields });

/** The code `parseBatch` refuses `bytes` with, or `"ok"`. */
function outcome(bytes: Uint8Array): BatchErrorCode | "ok" {
  try {
    parseBatch(bytes);
    return "ok";
  } catch (e) {
    if (e instanceof BatchFormatError) return e.code;
    throw e;
  }
}

describe("boundary-format batch parser", () => {
  it("round-trips an envelope and its frame run", () => {
    const frames = encodeFrames(RECORDS);
    const parsed = parseBatch(encodeBatch(ENVELOPE, frames));
    expect(parsed.envelope).toEqual(ENVELOPE);
    expect(parsed.records).toEqual(RECORDS);
    expect([...parsed.frames]).toEqual([...frames]);
  });

  it("checks the whole prefix of a body of exactly five bytes", () => {
    // Five bytes hold the magic and the version: both are judged before
    // the missing envelope length is.
    expect(outcome(Uint8Array.of(0x58, 0x54, 0x4a, 0x42, 1))).toBe("BadMagic");
    expect(outcome(Uint8Array.of(...BATCH_MAGIC, 2))).toBe(
      "UnsupportedVersion",
    );
    // The one version is 1 (`"CTJB" u8 version (1)`): one below it is
    // refused as one above it is.
    expect(outcome(Uint8Array.of(...BATCH_MAGIC, 0))).toBe(
      "UnsupportedVersion",
    );
    // Every byte of the magic counts.
    for (let i = 0; i < 4; i++) {
      const bad = body(envelopeText());
      bad[i] ^= 0x20;
      expect(outcome(bad), `magic byte ${i}`).toBe("BadMagic");
    }
    // The error names itself, so a refusal that is logged reads as one.
    try {
      parseBatch(Uint8Array.of(1, 2, 3));
      expect.unreachable("a three-byte body parses");
    } catch (e) {
      expect(e).toBeInstanceOf(BatchFormatError);
      expect((e as Error).name).toBe("BatchFormatError");
    }
  });

  it("refuses every body cut before the end of its envelope as Truncated", () => {
    const whole = body(envelopeText());
    expect(outcome(whole)).toBe("ok");
    // Inside the prefix, inside the envelope length, and inside the
    // envelope itself, up to its last byte.
    for (let cut = 0; cut < whole.length; cut++) {
      expect(outcome(whole.subarray(0, cut)), `cut at ${cut}`).toBe(
        "Truncated",
      );
    }
  });

  it("accepts an envelope of exactly the size limit and refuses one byte more", () => {
    // The limit as the format documents it ("at most 4 KiB"), not only as
    // the module's constant: the tests below read the constant.
    expect(MAX_ENVELOPE_LEN).toBe(4096);
    // JSON allows whitespace after the object: pad the envelope with it.
    const text = envelopeText();
    const at = (len: number) => body(text + " ".repeat(len - text.length));
    expect(outcome(at(MAX_ENVELOPE_LEN))).toBe("ok");
    expect(parseBatch(at(MAX_ENVELOPE_LEN)).envelope).toEqual(ENVELOPE);
    expect(outcome(at(MAX_ENVELOPE_LEN + 1))).toBe("EnvelopeTooLarge");
    // The length is a u32 (`len:u32`): one with the top bit set is too
    // large, whatever follows it.
    for (const declared of [2 ** 31, 0xffffffff]) {
      const bytes = body(text);
      new DataView(bytes.buffer).setUint32(5, declared, true);
      expect(outcome(bytes), `${declared}`).toBe("EnvelopeTooLarge");
    }
  });

  it("refuses an empty envelope as a bad envelope, not a truncation", () => {
    expect(outcome(body(""))).toBe("BadEnvelope");
  });

  it("refuses a number written with an exponent or a fraction, as serde does", () => {
    const text = envelopeText();
    expect(
      outcome(body(text.replace('"batch_seq":0', '"batch_seq":0e0'))),
    ).toBe("BadEnvelope");
    expect(outcome(body(text.replace('"last_seq":2', '"last_seq":2E0')))).toBe(
      "BadEnvelope",
    );
    expect(
      outcome(body(text.replace('"first_seq":1', '"first_seq":1e+0'))),
    ).toBe("BadEnvelope");
    // A fraction, even one whose value is an integer.
    for (const n of ["1.0", "1.5", "10e-1"]) {
      expect(
        outcome(body(text.replace('"batch_seq":0', `"batch_seq":${n}`))),
        n,
      ).toBe("BadEnvelope");
    }
    // Inside `dropped` too (the control: the same range written as
    // integers parses).
    const dropped = envelopeText({ dropped: [[1, 2]] });
    expect(outcome(body(dropped))).toBe("ok");
    expect(outcome(body(dropped.replace("[[1,2]]", "[[1,2e0]]")))).toBe(
      "BadEnvelope",
    );
    // An integer of more than one digit is one (the control).
    expect(outcome(body(envelopeText({ batch_seq: 10 })))).toBe("ok");
    // The letters of the hex strings are not numbers (the control: the
    // build hash is full of them and the text parses).
    expect(outcome(body(envelopeText({ build_hash: "e".repeat(64) })))).toBe(
      "ok",
    );
  });

  it("refuses a field that appears twice, however its name is written", () => {
    // serde, the Rust parser, unescapes a key before it matches it to a
    // field, so the escaped spelling `batch\u005fseq` is `batch_seq`.
    // JSON also allows whitespace between a key and its colon.
    for (const repeat of ['"batch\\u005fseq":0', '"batch_seq" \n:0']) {
      const text = envelopeText().replace(
        '"batch_seq":0',
        `"batch_seq":0,${repeat}`,
      );
      expect(JSON.parse(text), repeat).toMatchObject({ batch_seq: 0 });
      expect(outcome(body(text)), repeat).toBe("BadEnvelope");
    }
  });

  it("refuses a session id or a build hash that is not lowercase hex of its length", () => {
    for (const session_id of [SESSION.slice(1), `${SESSION}0`]) {
      expect(outcome(body(envelopeText({ session_id }))), session_id).toBe(
        "BadEnvelope",
      );
    }
    for (const build_hash of [
      BUILD.slice(1),
      `${BUILD}0`,
      // A session id's length is not a build hash's.
      SESSION,
    ]) {
      expect(outcome(body(envelopeText({ build_hash }))), build_hash).toBe(
        "BadEnvelope",
      );
    }
    // Of the right length, but with a digit that is not lowercase hex at
    // the start, in the middle or at the end.
    const digit = (s: string, at: number, c: string) =>
      s.slice(0, at) + c + s.slice(at + 1);
    for (const [field, value] of [
      ["session_id", SESSION],
      ["build_hash", BUILD],
    ] as const) {
      for (const bad of [
        digit(value, 0, "g"),
        digit(value, 7, "g"),
        digit(value, value.length - 1, "g"),
        digit(value, value.length - 1, "-"),
        digit(value, 0, "A"),
        value.toUpperCase(),
      ]) {
        expect(
          outcome(body(envelopeText({ [field]: bad }))),
          `${field} ${bad}`,
        ).toBe("BadEnvelope");
      }
    }
  });

  it("refuses a seq above 2^53 - 1, which a JavaScript number cannot hold exactly", () => {
    const max = Number.MAX_SAFE_INTEGER;
    for (const field of ["batch_seq", "first_seq", "last_seq"]) {
      expect(
        parseBatch(body(envelopeText({ [field]: max }))).envelope,
      ).toMatchObject({ [field]: max });
      expect(outcome(body(envelopeText({ [field]: max + 1 }))), field).toBe(
        "BadEnvelope",
      );
    }
    expect(outcome(body(envelopeText({ dropped: [[1, max + 1]] })))).toBe(
      "BadEnvelope",
    );
  });

  it("accepts a dropped range of a single seq, and one that starts at seq 1", () => {
    for (const dropped of [
      [[1, 1]],
      [[1, 4]],
      [
        [3, 3],
        [5, 9],
      ],
      [
        [1, 1],
        [5, 9],
      ],
    ]) {
      expect(
        parseBatch(body(envelopeText({ dropped }))).envelope.dropped,
      ).toEqual(dropped);
    }
    expect(outcome(body(envelopeText({ dropped: [[4, 3]] })))).toBe(
      "BadEnvelope",
    );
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
        outcome(body(envelopeText({ dropped }))),
        JSON.stringify(dropped),
      ).toBe("BadEnvelope");
    }
  });

  it("refuses an envelope that is JSON but not an object as BadEnvelope", () => {
    for (const text of ["null", "[]", "1", '"x"', "true"]) {
      expect(outcome(body(text)), text).toBe("BadEnvelope");
    }
  });
});

describe("boundary-format batch encoder", () => {
  it("writes the envelope's fields in their documented order, whatever the object's", () => {
    // The documented order, reversed.
    const reversed: BatchEnvelope = {
      final: true,
      build_hash: BUILD,
      dropped: [[3, 4]],
      last_seq: 2,
      first_seq: 1,
      batch_seq: 2,
      session_id: SESSION,
    };
    const frames = encodeFrames(RECORDS);
    const encoded = encodeBatch(reversed, frames);
    const envLen = new DataView(encoded.buffer).getUint32(5, true);
    const text = new TextDecoder().decode(encoded.subarray(9, 9 + envLen));
    expect(Object.keys(JSON.parse(text))).toEqual([
      "session_id",
      "batch_seq",
      "first_seq",
      "last_seq",
      "dropped",
      "build_hash",
      "final",
    ]);
    const parsed = parseBatch(encoded);
    expect(parsed.envelope).toEqual(reversed);
    expect([...parsed.frames]).toEqual([...frames]);
  });
});
