/**
 * `@codetracer/boundary-format`'s encoder and strict decoder at the edges
 * the shared byte vectors (`format.test.ts`) do not reach: the full range
 * of every integer wire type, the encoder's type and blobref checks, the
 * stream rules of spec §5.3 applied by {@link StreamRules} and
 * {@link decodeLog} (frame order, `Gap` and `End` bookkeeping, `seq`
 * overflow, the inline-body limit of both blob-carrying records), the
 * stream prefix's checks, and where a refusal is reported: the vectors
 * record each refusal's code, not the offset a {@link BoundaryFormatError}
 * carries.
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

import { refusal, sharedVectors } from "./format-fixtures.js";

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

  it("refuses a body that is not an inline or a 32-byte reference blobref", () => {
    const withData = (data: unknown) => () =>
      encodeFrame({ ...wsMessage(1n, 0), data } as BoundaryRecord);
    const sha256 = new Uint8Array(32).fill(7);
    // The negative controls.
    expect(withData({ kind: "inline", bytes: Uint8Array.of(1) })).not.toThrow();
    expect(withData({ kind: "ref", sha256, len: 1n })).not.toThrow();
    for (const [label, bad] of [
      ["inline bytes in a plain array", { kind: "inline", bytes: [1] }],
      [
        "a digest in a plain array",
        { kind: "ref", sha256: [...sha256], len: 1n },
      ],
      [
        "an unknown kind with bytes",
        { kind: "other", bytes: Uint8Array.of(1) },
      ],
      ["an unknown kind with a digest", { kind: "other", sha256, len: 1n }],
      [
        "a 31-byte digest",
        { kind: "ref", sha256: sha256.subarray(1), len: 1n },
      ],
      ["null", null],
      ["undefined", undefined],
    ] as const) {
      expect(withData(bad), label).toThrow(TypeError);
    }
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
    // The limit as the format documents it ("1 <= len <= 64 MiB"), written
    // out: a limit changed in the module fails here rather than moving the
    // test with it.
    expect(MAX_FRAME_LEN).toBe(64 * 1024 * 1024);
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

describe("boundary-format refusal offsets", () => {
  it("reports every refusal at the offset of the frame it is about", () => {
    // The vectors record each refusal's code, not its offset, so the offset
    // expected here is derived, from an assumption about the refusal
    // vectors: each is a valid vector, its base, with an edit, and is
    // refused in the first part of the base it differs from: the magic
    // (refused at 0), the version byte (at 4), a frame (at its start) or
    // the point right after the End (at the End's end). Up to that part
    // the vector is the base, which decodes. The edit may run past that
    // part (`header_not_first` swaps the first two frames); what is
    // assumed is that the decoder refuses the vector there, not at a later
    // frame. A vector made another way (an edit whose first changed frame
    // still decodes, refused only further on) fails with a message naming
    // the assumption: then the derived offset is wrong, not the decoder.
    const assumption =
      "the offset oracle assumes a refusal vector is refused in the first part of its valid base that it differs from (the magic, the version byte, a frame, or the point after the End)";
    const vectors = sharedVectors();
    let checked = 0;
    for (const v of vectors.filter((x) => x.class === "refusal")) {
      const base = vectors.find((b) => b.name === v.base);
      expect(base?.class, `${v.name}'s base; ${assumption}`).toBe("valid");
      const was = base!.data;
      let first = 0;
      while (
        first < was.length &&
        first < v.data.length &&
        was[first] === v.data[first]
      ) {
        first++;
      }
      // The parts of the base, as [start, end): the magic, the version
      // byte, each frame, and the empty point after the End.
      const starts = decodeLog(was).offsets;
      const parts: [number, number][] = [
        [0, 4],
        [4, 5],
        ...starts.map((s, i): [number, number] => [
          s,
          starts[i + 1] ?? was.length,
        ]),
        [was.length, was.length],
      ];
      const [start] = parts.find(
        ([s, e]) => s <= first && (first < e || (s === e && first === e)),
      )!;
      expect(
        refusal(() => decodeLog(v.data)),
        `${v.name} first differs from ${base!.name} at byte ${first}, in its part at ${start}; ${assumption}`,
      ).toEqual({ code: v.want.error, offset: start });
      checked++;
    }
    // Vacuity guard: the shared refusal set, not a stub of it.
    expect(checked).toBeGreaterThan(60);

    // The error names itself, so a refusal that is logged reads as one.
    try {
      decodeLog(Uint8Array.of(0x58));
      expect.unreachable("a stream starting with 'X' decodes");
    } catch (e) {
      expect(e).toBeInstanceOf(BoundaryFormatError);
      expect((e as Error).name).toBe("BoundaryFormatError");
    }
  });

  it("reports a refusal of decodeRecord at the offset it is given, 0 by default", () => {
    const unassigned = Uint8Array.of(0x5a);
    expect(refusal(() => decodeRecord(unassigned))).toEqual({
      code: "UnknownTag",
      offset: 0,
    });
    expect(refusal(() => decodeRecord(unassigned, 1234))).toEqual({
      code: "UnknownTag",
      offset: 1234,
    });
    // A payload with no room for its tag is shorter than its fields.
    expect(refusal(() => decodeRecord(new Uint8Array(0), 9))).toEqual({
      code: "FieldOverrun",
      offset: 9,
    });
    // The negative control: a frame's payload decodes to its record.
    expect(roundTrip(clock(7n))).toEqual(clock(7n));
  });
});
