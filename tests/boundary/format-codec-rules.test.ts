/**
 * `@codetracer/boundary-format`'s encoder and strict decoder at the edges
 * the shared byte vectors (`format.test.ts`) do not reach: the full range
 * of every integer wire type, the encoder's type checks, the stream rules
 * of spec §5.3 applied by {@link StreamRules} and {@link decodeLog} (frame
 * order, `Gap` and `End` bookkeeping, `seq` overflow, the inline-body limit
 * of both blob-carrying records) and the stream prefix's checks.
 *
 * No mocks: every log is built with the real encoder and read back with the
 * real decoder. Each refusal is paired with the nearest log that is
 * accepted, so a test cannot pass because everything is refused.
 */

import { describe, expect, it } from "vitest";

import {
  BoundaryFormatError,
  CTBL_MAGIC,
  MAX_FRAME_LEN,
  MAX_INLINE_BLOB,
  StreamRules,
  type BoundaryRecord,
  type DecodeErrorCode,
  decodeLog,
  decodeRecord,
  encodeFrame,
  encodeFrames,
  encodeLog,
  streamPrefix,
} from "../../packages/boundary-format/src/index.js";

const U64_MAX = (1n << 64n) - 1n;

const header = (vocab = 1): BoundaryRecord => ({
  record: "Header",
  vocab,
  protocol_level: 0,
  recorder_id: "test",
  framework: "",
  build_hash: "",
  session_id: "",
  prev_session: "",
  capabilities: "",
});

const env = (over: Partial<Record<string, unknown>> = {}): BoundaryRecord =>
  ({
    record: "Env",
    ua: "ua",
    ua_major: 120,
    viewport_w: 800,
    viewport_h: 600,
    dpr: 1,
    locale: "en",
    tz: "UTC",
    fonts_digest: "",
    color_scheme: 0,
    reduced_motion: 0,
    arms: "",
    url: "https://example.test/",
    referrer_origin: "",
    traceparent: "",
    ...over,
  }) as BoundaryRecord;

const clock = (seq: bigint, bits = 0n): BoundaryRecord => ({
  record: "Clock",
  seq,
  src: 1,
  bits,
});

const gap = (first: bigint, last: bigint): BoundaryRecord => ({
  record: "Gap",
  first_seq: first,
  last_seq: last,
  reason: 1,
});

const end = (lastSeq: bigint): BoundaryRecord => ({
  record: "End",
  last_seq: lastSeq,
  reason: 1,
});

const wsMessage = (seq: bigint, size: number): BoundaryRecord => ({
  record: "WsMessage",
  seq,
  req_id: 1n,
  dir: 1,
  frame: 1,
  event: "",
  last_event_id: "",
  data: { kind: "inline", bytes: new Uint8Array(size) },
});

/** The refusal code decoding `bytes` gives, or its termination. */
function outcome(bytes: Uint8Array): DecodeErrorCode | string {
  try {
    return decodeLog(bytes).termination;
  } catch (e) {
    if (e instanceof BoundaryFormatError) return e.code;
    throw e;
  }
}

/** The record one encoded frame decodes back to. */
const roundTrip = (record: BoundaryRecord): BoundaryRecord =>
  decodeRecord(encodeFrame(record).subarray(4));

const concat = (...parts: Uint8Array[]): Uint8Array => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

describe("boundary-format encoder: wire ranges and types", () => {
  it("round-trips the greatest value of every integer wire type", () => {
    // u16, u32 and u64 at their maxima, and an f64 that is not an integer:
    // each must reach the wire and come back unchanged.
    const extremes = env({
      ua_major: 0xffff,
      viewport_w: 0xffffffff,
      viewport_h: 0,
      dpr: 2.75,
    });
    expect(roundTrip(extremes)).toEqual(extremes);
    expect(roundTrip(clock(U64_MAX, U64_MAX))).toEqual(clock(U64_MAX, U64_MAX));
  });

  it("refuses an integer one past either end of its wire type", () => {
    expect(() => encodeFrame(env({ ua_major: 0x10000 }))).toThrow(RangeError);
    expect(() => encodeFrame(env({ viewport_w: 0x100000000 }))).toThrow(
      RangeError,
    );
    expect(() => encodeFrame(env({ viewport_w: -1 }))).toThrow(RangeError);
    expect(() => encodeFrame(env({ color_scheme: -1 }))).toThrow(RangeError);
    expect(() => encodeFrame(clock(-1n))).toThrow(RangeError);
    expect(() => encodeFrame(clock(1n, U64_MAX + 1n))).toThrow(RangeError);
  });

  it("refuses a value of the wrong JavaScript type for its field", () => {
    expect(() => encodeFrame(env({ dpr: "2" }))).toThrow(TypeError);
    expect(() => encodeFrame(env({ ua: 42 }))).toThrow(TypeError);
    expect(() =>
      encodeFrame({
        record: "Random",
        seq: 1n,
        src: 1,
        bytes: "abcd" as unknown as Uint8Array,
      }),
    ).toThrow(TypeError);
    // The same record with a real byte array is accepted (the control).
    expect(
      roundTrip({ record: "Random", seq: 1n, src: 1, bytes: Uint8Array.of(7) }),
    ).toEqual({ record: "Random", seq: 1n, src: 1, bytes: Uint8Array.of(7) });
  });

  it("encodes a frame run as the concatenation of its frames", () => {
    // `encodeFrames` is the body of an uploaded batch; `encodeLog` is the
    // stream prefix followed by the same run.
    const records = [header(), env(), clock(1n), clock(2n, 9n), end(2n)];
    const run = encodeFrames(records);
    expect([...run]).toEqual([...concat(...records.map(encodeFrame))]);
    expect([...encodeLog(records)]).toEqual([...concat(streamPrefix(), run)]);
    expect(decodeLog(encodeLog(records)).records).toEqual(records);
  });
});

describe("boundary-format stream rules (spec §5.3)", () => {
  it("refuses any frame StreamRules is given after End", () => {
    // A producer checking its stream as it writes it never reaches the
    // decoder's own byte check, so StreamRules must refuse on its own.
    const rules = new StreamRules();
    rules.accept(header(), 5);
    rules.accept(env(), 10);
    rules.accept(clock(1n), 20);
    expect(rules.ended).toBe(false);
    rules.accept(end(1n), 30);
    expect(rules.ended).toBe(true);
    expect(rules.lastSeq).toBe(1n);
    let err: unknown;
    try {
      rules.accept(clock(2n), 40);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BoundaryFormatError);
    expect((err as BoundaryFormatError).code).toBe("BytesAfterEnd");
    expect((err as BoundaryFormatError).offset).toBe(40);
  });

  it("refuses a second Header and a second Env wherever they appear", () => {
    expect(outcome(encodeLog([header(), env(), clock(1n), end(1n)]))).toBe(
      "Complete",
    );
    expect(outcome(encodeLog([header(), env(), header()]))).toBe(
      "HeaderNotFirst",
    );
    expect(outcome(encodeLog([header(), env(), clock(1n), header()]))).toBe(
      "HeaderNotFirst",
    );
    expect(outcome(encodeLog([header(), env(), env()]))).toBe("EnvNotSecond");
    expect(outcome(encodeLog([header(), env(), clock(1n), env()]))).toBe(
      "EnvNotSecond",
    );
  });

  it("accepts a Gap of one seq and refuses one that ends before it starts", () => {
    expect(
      outcome(encodeLog([header(), env(), gap(1n, 1n), clock(2n), end(2n)])),
    ).toBe("Complete");
    expect(
      outcome(encodeLog([header(), env(), clock(1n), gap(2n, 4n), end(4n)])),
    ).toBe("Complete");
    expect(outcome(encodeLog([header(), env(), clock(1n), gap(2n, 1n)]))).toBe(
      "GapMismatch",
    );
  });

  it("refuses an End whose last_seq is below or above the last seq", () => {
    const body = [header(), env(), clock(1n), clock(2n)];
    expect(outcome(encodeLog([...body, end(2n)]))).toBe("Complete");
    expect(outcome(encodeLog([...body, end(1n)]))).toBe("EndSeqMismatch");
    expect(outcome(encodeLog([...body, end(3n)]))).toBe("EndSeqMismatch");
    // Before any seq-bearing record, the last seq is 0.
    expect(outcome(encodeLog([header(), env(), end(0n)]))).toBe("Complete");
  });

  it("refuses a seq that would leave no next seq in u64", () => {
    // The last usable seq is 2^64 - 2: the seq after 2^64 - 1 does not exist.
    expect(
      outcome(
        encodeLog([header(), env(), gap(1n, U64_MAX - 1n), end(U64_MAX - 1n)]),
      ),
    ).toBe("Complete");
    expect(
      outcome(encodeLog([header(), env(), gap(1n, U64_MAX), end(U64_MAX)])),
    ).toBe("SeqDiscontinuity");
    expect(
      outcome(
        encodeLog([
          header(),
          env(),
          gap(1n, U64_MAX - 1n),
          clock(U64_MAX),
          end(U64_MAX),
        ]),
      ),
    ).toBe("SeqDiscontinuity");
  });

  it("limits an inline WsMessage body as it limits a NetResponse body", () => {
    const at = (size: number) =>
      encodeLog([header(), env(), wsMessage(1n, size), end(1n)]);
    expect(outcome(at(MAX_INLINE_BLOB))).toBe("Complete");
    expect(outcome(at(MAX_INLINE_BLOB + 1))).toBe("InlineBlobTooLarge");
    // An uploaded batch inlines bodies of any length (spec §5.2).
    expect(
      decodeLog(at(MAX_INLINE_BLOB + 1), { inlineBodies: "batch" }).termination,
    ).toBe("Complete");
  });
});

describe("boundary-format stream prefix and frame length", () => {
  it("refuses a change to any byte of the magic", () => {
    const good = encodeLog([header(), env(), end(0n)]);
    expect(outcome(good)).toBe("Complete");
    for (let i = 0; i < CTBL_MAGIC.length; i++) {
      const bad = good.slice();
      bad[i] ^= 0x20;
      expect(outcome(bad), `magic byte ${i}`).toBe("BadMagic");
      // A cut inside the magic is checked as far as it goes.
      expect(outcome(bad.subarray(0, i + 1)), `cut after byte ${i}`).toBe(
        "BadMagic",
      );
    }
  });

  it("refuses an unsupported version even in a bare stream prefix", () => {
    expect(outcome(streamPrefix())).toBe("TruncatedUnterminated");
    const v2 = streamPrefix();
    v2[4] = 2;
    expect(outcome(v2)).toBe("UnsupportedVersion");
  });

  it("reads a frame of exactly 64 MiB as truncated, one byte more as refused", () => {
    // The length is refused as soon as its four bytes are read, never as a
    // truncation, and the limit itself is allowed (spec §5.3 rule 2).
    const declaring = (len: number) => {
      const out = concat(streamPrefix(), new Uint8Array(4));
      new DataView(out.buffer).setUint32(5, len, true);
      return out;
    };
    expect(outcome(declaring(MAX_FRAME_LEN))).toBe("TruncatedMidRecord");
    expect(outcome(declaring(MAX_FRAME_LEN + 1))).toBe("FrameTooLarge");
  });
});
