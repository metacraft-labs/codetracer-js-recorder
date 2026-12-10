/**
 * The batch parser of `@codetracer/boundary-format` (`parseBatch`) at the
 * edges the shared batch vectors (`format.test.ts`,
 * `jsbound_ts_batch_codec_agrees_with_rust_vectors`) do not reach: a body
 * cut before or inside the envelope length, an envelope of exactly the
 * size limit, numbers written with an exponent, hex fields of the wrong
 * length, a one-seq dropped range and an envelope that is JSON but not an
 * object.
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

  it("refuses every body cut before the end of the envelope length as Truncated", () => {
    const whole = body(envelopeText());
    expect(outcome(whole)).toBe("ok");
    for (let cut = 0; cut < 9; cut++) {
      expect(outcome(whole.subarray(0, cut)), `cut at ${cut}`).toBe(
        "Truncated",
      );
    }
  });

  it("accepts an envelope of exactly the size limit and refuses one byte more", () => {
    // JSON allows whitespace after the object: pad the envelope with it.
    const text = envelopeText();
    const at = (len: number) => body(text + " ".repeat(len - text.length));
    expect(outcome(at(MAX_ENVELOPE_LEN))).toBe("ok");
    expect(parseBatch(at(MAX_ENVELOPE_LEN)).envelope).toEqual(ENVELOPE);
    expect(outcome(at(MAX_ENVELOPE_LEN + 1))).toBe("EnvelopeTooLarge");
  });

  it("refuses a number written with an exponent, as serde does", () => {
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
    // The letters of the hex strings are not numbers (the control: the
    // build hash is full of them and the text parses).
    expect(outcome(body(envelopeText({ build_hash: "e".repeat(64) })))).toBe(
      "ok",
    );
  });

  it("refuses a session id or a build hash of the wrong length", () => {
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
  });

  it("accepts a dropped range of a single seq", () => {
    const parsed = parseBatch(
      body(
        envelopeText({
          dropped: [
            [3, 3],
            [5, 9],
          ],
        }),
      ),
    );
    expect(parsed.envelope.dropped).toEqual([
      [3, 3],
      [5, 9],
    ]);
    expect(outcome(body(envelopeText({ dropped: [[4, 3]] })))).toBe(
      "BadEnvelope",
    );
  });

  it("refuses an envelope that is JSON but not an object as BadEnvelope", () => {
    for (const text of ["null", "[]", "1", '"x"', "true"]) {
      expect(outcome(body(text)), text).toBe("BadEnvelope");
    }
  });
});
