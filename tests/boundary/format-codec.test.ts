/**
 * `@codetracer/boundary-format`'s encoder and strict decoder (`codec.ts`):
 * the behaviour their documentation promises beyond what the shared vectors
 * pin (`format.test.ts`): where a refusal is reported, the frame-length
 * rules at their limits, the stream rules the vectors do not reach, the
 * value ranges the encoder holds each wire type to, and the exported
 * pieces (`nextFrame`, `decodeRecord`, `StreamRules`, `encodeFrames`) on
 * their own.
 *
 * No mocks: logs are built with the module's encoder (itself held to the
 * Rust side's bytes by `format.test.ts`) and decoded strictly.
 */

import { describe, expect, it } from "vitest";

import {
  BoundaryFormatError,
  CTBL_MAGIC,
  MAX_FRAME_LEN,
  StreamRules,
  type BoundaryRecord,
  type RecordOf,
  decodeLog,
  decodeRecord,
  encodeFrame,
  encodeFrames,
  encodeLog,
  nextFrame,
  recordFromJson,
  streamPrefix,
} from "../../packages/boundary-format/src/index.js";

import {
  clock,
  concat,
  end,
  env,
  gap,
  header,
  inline,
  logOf,
  netResponse,
  refusal,
  sharedVectors,
  u32le,
  wsMessage,
} from "./format-fixtures.js";

const U64_MAX = (1n << 64n) - 1n;

// The limits as the format documents them ("1 <= len <= 64 MiB", "an inline
// body over 1024 bytes"), written out rather than read from the module's
// constants, so that a limit changed in the module is a failure here.
const FRAME_LIMIT = 64 * 1024 * 1024;
const INLINE_LIMIT = 1024;

/**
 * The offset of the `index`th frame of an encoded log, found by stepping
 * over the length prefixes the encoder wrote (not by decoding: the logs
 * these tests build are refused).
 */
function frameAt(log: Uint8Array, index: number): number {
  const view = new DataView(log.buffer, log.byteOffset, log.byteLength);
  let pos = streamPrefix().length;
  for (let i = 0; i < index; i++) pos += 4 + view.getUint32(pos, true);
  return pos;
}

describe("a refusal", () => {
  it("is a BoundaryFormatError with the offset of the frame it is about", () => {
    // The oracle: a refusal vector is its base with one edit, so the frame
    // the refusal is about is the base's frame that holds the first byte
    // that differs. An edit inside the stream prefix is about the prefix
    // (the magic at 0, the version byte at 4), and a byte past the base's
    // End is about the position right after it.
    const vectors = sharedVectors();
    let checked = 0;
    for (const v of vectors.filter((x) => x.class === "refusal")) {
      const base = vectors.find((b) => b.name === v.base);
      expect(base, `${v.name}'s base`).toBeDefined();
      const starts = decodeLog(base!.data).offsets;
      let diff = 0;
      while (diff < base!.data.length && base!.data[diff] === v.data[diff]) {
        diff++;
      }
      const offset =
        diff < 4
          ? 0
          : diff === 4
            ? 4
            : diff >= base!.data.length
              ? base!.data.length
              : Math.max(...starts.filter((s) => s <= diff));
      expect(
        refusal(() => decodeLog(v.data)),
        v.name,
      ).toEqual({ code: v.want.error, offset });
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

  it("from decodeRecord is reported at the offset it is given, 0 by default", () => {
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
    expect(decodeRecord(encodeFrame(clock(7n)).subarray(4))).toEqual(clock(7n));
  });
});

describe("the stream prefix", () => {
  it("is refused at the version byte even when nothing follows it", () => {
    const magic = [...CTBL_MAGIC];
    expect(refusal(() => decodeLog(Uint8Array.of(...magic, 2)))).toEqual({
      code: "UnsupportedVersion",
      offset: 4,
    });
    // The negative control: version 1 and nothing else is a stream that
    // stopped at a frame boundary.
    expect(decodeLog(streamPrefix()).termination).toBe("TruncatedUnterminated");
  });

  it("is refused for any byte of the magic, however short the input", () => {
    // Every byte of "CTBL" is checked, as far as the input reaches; a
    // strict prefix of the magic is a stream that stopped early.
    for (let i = 0; i < 4; i++) {
      const bad = Uint8Array.of(...CTBL_MAGIC, 1);
      bad[i] ^= 0x20;
      expect(
        refusal(() => decodeLog(bad)),
        `byte ${i}`,
      ).toEqual({
        code: "BadMagic",
        offset: 0,
      });
      expect(
        refusal(() => decodeLog(bad.subarray(0, i + 1))),
        `cut after byte ${i}`,
      ).toEqual({ code: "BadMagic", offset: 0 });
      expect(decodeLog(CTBL_MAGIC.subarray(0, i)).termination).toBe(
        "TruncatedMidRecord",
      );
    }
  });
});

describe("a frame's length", () => {
  /** A stream of a Header, an Env and a Clock, stopped at a frame boundary. */
  const stopped = (): Uint8Array => logOf(clock(1n));

  it("of 0 or over 64 MiB is refused as soon as its four bytes are read", () => {
    // Never taken for a truncation, even with nothing after the length.
    const unterminated = stopped();
    const at = unterminated.length;
    expect(refusal(() => decodeLog(concat(unterminated, u32le(0))))).toEqual({
      code: "EmptyFrame",
      offset: at,
    });
    // A length is a u32: one past the limit, and lengths with the top bit
    // set, are all too large.
    for (const len of [FRAME_LIMIT + 1, 2 ** 31, 0xffffffff]) {
      expect(
        refusal(() => decodeLog(concat(unterminated, u32le(len)))),
        `length ${len}`,
      ).toEqual({ code: "FrameTooLarge", offset: at });
    }
    // nextFrame itself, at a position past the start of its input.
    const run = concat(Uint8Array.of(1, 2, 3), u32le(0));
    expect(refusal(() => nextFrame(run, 3))).toEqual({
      code: "EmptyFrame",
      offset: 3,
    });
  });

  it("of up to 64 MiB that the input does not yet hold is a truncation", () => {
    // The module exports the limit it documents.
    expect(MAX_FRAME_LEN).toBe(FRAME_LIMIT);
    for (const len of [1, 100, FRAME_LIMIT]) {
      const log = decodeLog(concat(stopped(), u32le(len)));
      expect(log.termination, `length ${len}`).toBe("TruncatedMidRecord");
      expect(log.records.map((r) => r.record)).toEqual([
        "Header",
        "Env",
        "Clock",
      ]);
    }
    expect(nextFrame(u32le(FRAME_LIMIT), 0)).toBeUndefined();
    // Fewer than four bytes: not even a length yet.
    expect(nextFrame(Uint8Array.of(0, 0, 0), 0)).toBeUndefined();
    // The negative control: a whole frame is returned with its payload.
    const frame = encodeFrame(clock(1n));
    const got = nextFrame(concat(Uint8Array.of(9), frame), 1);
    expect(got?.offset).toBe(1);
    expect([...got!.payload]).toEqual([...frame.subarray(4)]);
  });
});

describe("the stream rules", () => {
  it("refuse a Header anywhere but first", () => {
    for (const body of [[header()], [clock(1n), header()]]) {
      const log = logOf(...body);
      expect(refusal(() => decodeLog(log))).toEqual({
        code: "HeaderNotFirst",
        offset: frameAt(log, 1 + body.length),
      });
    }
  });

  it("refuse an Env anywhere but second", () => {
    for (const body of [[env()], [clock(1n), env()]]) {
      const log = logOf(...body);
      expect(refusal(() => decodeLog(log))).toEqual({
        code: "EnvNotSecond",
        offset: frameAt(log, 1 + body.length),
      });
    }
  });

  it("refuse a Gap whose last_seq is below its first_seq", () => {
    const log = logOf(clock(1n), gap(2n, 1n));
    expect(refusal(() => decodeLog(log))).toEqual({
      code: "GapMismatch",
      offset: frameAt(log, 3),
    });
  });

  it("accept a Gap of a single seq, after which the next seq follows it", () => {
    const log = decodeLog(logOf(gap(1n, 1n), clock(2n), end(2n)));
    expect(log.termination).toBe("Complete");
    expect(log.records.map((r) => r.record)).toEqual([
      "Header",
      "Env",
      "Gap",
      "Clock",
      "End",
    ]);
  });

  it("refuse a seq that leaves no next seq in u64", () => {
    // The largest seq a stream can carry is 2^64 - 2: a record (or a Gap)
    // at 2^64 - 1 leaves nothing for the next seq, as the Rust decoder
    // (`checked_add`) refuses it too.
    const fits = decodeLog(logOf(gap(1n, U64_MAX - 1n), end(U64_MAX - 1n)));
    expect(fits.termination).toBe("Complete");
    const atMax = logOf(gap(1n, U64_MAX - 1n), clock(U64_MAX));
    expect(refusal(() => decodeLog(atMax))).toEqual({
      code: "SeqDiscontinuity",
      offset: frameAt(atMax, 3),
    });
    const gapToMax = logOf(gap(1n, U64_MAX));
    expect(refusal(() => decodeLog(gapToMax))).toEqual({
      code: "SeqDiscontinuity",
      offset: frameAt(gapToMax, 2),
    });
  });

  it("refuse an inline body over 1024 bytes in a WsMessage as in a NetResponse", () => {
    for (const make of [netResponse, wsMessage]) {
      const fits = decodeLog(logOf(make(1n, inline(INLINE_LIMIT)), end(1n)));
      expect(fits.termination).toBe("Complete");
      const over = logOf(make(1n, inline(INLINE_LIMIT + 1)), end(1n));
      expect(refusal(() => decodeLog(over))).toEqual({
        code: "InlineBlobTooLarge",
        offset: frameAt(over, 2),
      });
    }
  });

  it("accept inline bodies of any length in a batch's frames", () => {
    // `inlineBodies: "batch"` decodes the frames of uploaded batches, which
    // inline bodies of any length; "log", the default, refuses them.
    const records = [
      netResponse(1n, inline(5000)),
      wsMessage(2n, inline(INLINE_LIMIT + 1)),
      end(2n),
    ];
    const batch = decodeLog(logOf(...records), { inlineBodies: "batch" });
    expect(batch.termination).toBe("Complete");
    expect(batch.records.slice(2)).toEqual(records);
    for (const options of [{}, { inlineBodies: "log" as const }]) {
      expect(refusal(() => decodeLog(logOf(...records), options)).code).toBe(
        "InlineBlobTooLarge",
      );
    }
  });
});

describe("StreamRules, used on its own as a producer writes", () => {
  it("tracks the last seq and the End, and refuses anything after it", () => {
    const rules = new StreamRules();
    expect(rules.lastSeq).toBe(0n);
    expect(rules.ended).toBe(false);
    rules.accept(header(), 5);
    rules.accept(env(), 60);
    rules.accept(clock(1n), 200);
    rules.accept(gap(2n, 4n), 240);
    expect(rules.lastSeq).toBe(4n);
    expect(rules.ended).toBe(false);
    rules.accept(end(4n), 270);
    expect(rules.ended).toBe(true);
    expect(refusal(() => rules.accept(clock(5n), 290))).toEqual({
      code: "BytesAfterEnd",
      offset: 290,
    });
  });

  it("refuses an inline body over 1024 bytes unless told it checks a batch", () => {
    const records = [header(), env(), netResponse(1n, inline(1025))];
    const log = new StreamRules();
    expect(refusal(() => records.forEach((r, i) => log.accept(r, i)))).toEqual({
      code: "InlineBlobTooLarge",
      offset: 2,
    });
    const batch = new StreamRules({ inlineBodies: "batch" });
    records.forEach((r, i) => batch.accept(r, i));
    expect(batch.lastSeq).toBe(1n);
  });
});

describe("the decoder", () => {
  it("gives back, field for field, the records a log was encoded from", () => {
    // The records themselves, not their canonical JSON (which spells a
    // blobref's kind on its own): every valid shared vector's records,
    // encoded and decoded again.
    let records = 0;
    for (const v of sharedVectors().filter((x) => x.class === "valid")) {
      const written = v.want.records!.map(recordFromJson);
      expect(decodeLog(encodeLog(written)).records, v.name).toEqual(written);
      records += written.length;
    }
    expect(records).toBeGreaterThan(100);
  });
});

describe("the encoder", () => {
  it("writes a frame run as the log without its stream prefix", () => {
    const records = [header(), env(), clock(1n), end(1n)];
    const log = encodeLog(records);
    expect([...log.subarray(0, 5)]).toEqual([...streamPrefix()]);
    expect([...encodeFrames(records)]).toEqual([...log.subarray(5)]);
    expect([...encodeFrames(records)]).toEqual([
      ...concat(...records.map(encodeFrame)),
    ]);
    expect(encodeFrames([])).toHaveLength(0);
  });

  // An integer field of each wire type, the type's largest value, and a
  // record carrying it.
  const integerFields: {
    type: string;
    max: number | bigint;
    with: (v: number | bigint) => BoundaryRecord;
  }[] = [
    {
      type: "u8",
      max: 0xff,
      with: (v) => ({ ...clock(1n), src: v as number }),
    },
    {
      type: "u16",
      max: 0xffff,
      with: (v) => ({ ...env(), ua_major: v as number }),
    },
    {
      type: "u32",
      max: 0xffffffff,
      with: (v) => ({ ...env(), viewport_w: v as number }),
    },
    {
      type: "u64",
      max: U64_MAX,
      with: (v) => ({ ...clock(1n), bits: v as bigint }),
    },
  ];

  it("writes the largest value of each integer type", () => {
    for (const f of integerFields) {
      const frame = encodeFrame(f.with(f.max));
      const zero = encodeFrame(f.with(typeof f.max === "bigint" ? 0n : 0));
      // The two frames differ exactly in the field's bytes, all 0xff.
      const differing = [...frame].filter((b, i) => b !== zero[i]);
      const width = { u8: 1, u16: 2, u32: 4, u64: 8 }[f.type]!;
      expect(differing, f.type).toEqual(new Array(width).fill(0xff));
    }
    // Decoded back, the u16, u32 and u64 maxima are the values written
    // (every u8 field is enumerated, and 0xff is in no value set).
    const big = decodeLog(
      encodeLog([
        header(),
        { ...env(), ua_major: 0xffff, viewport_w: 0xffffffff },
        { ...clock(1n), bits: U64_MAX },
        end(1n),
      ]),
    ).records;
    expect(big[1]).toMatchObject({ ua_major: 0xffff, viewport_w: 0xffffffff });
    expect(big[2]).toMatchObject({ bits: U64_MAX });
  });

  it("refuses an integer past either end of its type, or not whole", () => {
    for (const f of integerFields) {
      const over =
        typeof f.max === "bigint" ? f.max + 1n : (f.max as number) + 1;
      const negative = typeof f.max === "bigint" ? -1n : -1;
      expect(() => encodeFrame(f.with(over)), `${f.type} max + 1`).toThrow(
        RangeError,
      );
      expect(() => encodeFrame(f.with(negative)), `${f.type} -1`).toThrow(
        RangeError,
      );
      if (typeof f.max === "number") {
        expect(() => encodeFrame(f.with(1.5)), `${f.type} 1.5`).toThrow(
          RangeError,
        );
      }
    }
  });

  it("refuses a value of the wrong JavaScript type for its wire type", () => {
    const wrong =
      <K extends BoundaryRecord["record"]>(
        record: RecordOf<K>,
        field: string,
        value: unknown,
      ) =>
      () =>
        encodeFrame({ ...record, [field]: value } as BoundaryRecord);
    expect(wrong(env(), "dpr", "2")).toThrow(TypeError);
    expect(wrong(env(), "locale", 5)).toThrow(TypeError);
    const random: RecordOf<"Random"> = {
      record: "Random",
      seq: 1n,
      src: 1,
      bytes: Uint8Array.of(1, 2),
    };
    expect(() => encodeFrame(random)).not.toThrow();
    expect(wrong(random, "bytes", [1, 2])).toThrow(TypeError);
  });

  it("refuses a body that is not an inline or a 32-byte reference blobref", () => {
    const body = (b: unknown) => () =>
      encodeFrame(netResponse(1n, b as RecordOf<"NetResponse">["body"]));
    const sha256 = new Uint8Array(32).fill(7);
    // The negative controls.
    expect(body({ kind: "inline", bytes: Uint8Array.of(1) })).not.toThrow();
    expect(body({ kind: "ref", sha256, len: 1n })).not.toThrow();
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
      expect(body(bad), label).toThrow(TypeError);
    }
  });
});
