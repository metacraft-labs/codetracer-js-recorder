/**
 * The canonical JSON form of a boundary record (`json.ts`): `toHex` and
 * `fromHex`, and `recordFromJson`'s refusals. The shared vectors
 * (`format.test.ts`) read only well-formed JSON, the Rust side's
 * expectations; these tests hold the reader to what its documentation
 * promises for the rest: an unknown kind, a missing or extra field, and a
 * value of the wrong type are refused with a `TypeError`.
 */

import { describe, expect, it } from "vitest";

import {
  type Json,
  fromHex,
  recordFromJson,
  recordToJson,
  toHex,
} from "../../packages/boundary-format/src/index.js";

import { clock, netResponse } from "./format-fixtures.js";

describe("toHex and fromHex", () => {
  it("write every byte as two lowercase digits and read them back", () => {
    const every = Uint8Array.from({ length: 256 }, (_, i) => i);
    const hex = toHex(every);
    expect(hex).toHaveLength(512);
    expect(hex.slice(0, 8)).toBe("00010203");
    expect(hex.slice(-8)).toBe("fcfdfeff");
    expect([...fromHex(hex)]).toEqual([...every]);
    expect(fromHex("")).toEqual(new Uint8Array(0));
  });

  it("fromHex refuses anything but an even run of lowercase hex digits", () => {
    // The canonical form writes bytes as lowercase hex (`toHex`); its reader
    // takes nothing else.
    for (const bad of [
      "a",
      "abc",
      "AB",
      "aB",
      "0g",
      "zz",
      " 00",
      "00 ",
      "0x00",
      "-1",
    ]) {
      expect(() => fromHex(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });
});

describe("recordFromJson", () => {
  /** A Clock's canonical JSON, `over` merged in (`undefined` removes). */
  const clockJson = (over: { [key: string]: Json | undefined } = {}): Json => {
    const json: { [key: string]: Json | undefined } = {
      ...recordToJson(clock(1n)),
      ...over,
    };
    for (const k of Object.keys(json)) {
      if (json[k] === undefined) delete json[k];
    }
    return json as Json;
  };

  it("reads a record's canonical JSON back (the negative control)", () => {
    expect(recordFromJson(clockJson())).toEqual(clock(1n));
    expect(recordFromJson(clockJson({ bits: "18446744073709551615" }))).toEqual(
      { ...clock(1n), bits: (1n << 64n) - 1n },
    );
  });

  it("refuses anything but a JSON object", () => {
    for (const bad of [null, [], [clockJson()], "Clock", 1, true]) {
      expect(() => recordFromJson(bad), JSON.stringify(bad)).toThrow(TypeError);
    }
  });

  it("refuses an unknown or missing record kind", () => {
    for (const record of ["Nope", "clock", "", 0x44, null, undefined]) {
      expect(
        () => recordFromJson(clockJson({ record })),
        JSON.stringify(record),
      ).toThrow(TypeError);
    }
  });

  it("refuses a missing field and a field the kind does not have", () => {
    for (const field of ["seq", "src", "bits"]) {
      expect(
        () => recordFromJson(clockJson({ [field]: undefined })),
        `without ${field}`,
      ).toThrow(TypeError);
    }
    expect(() => recordFromJson(clockJson({ extra: 1 }))).toThrow(TypeError);
    expect(() => recordFromJson(clockJson({ task_id: "1" }))).toThrow(
      TypeError,
    );
  });

  it("refuses a u64 that is not a decimal string of digits", () => {
    for (const seq of [1, "", "-1", "+1", "1.5", "1e3", "0x1", " 1", "1 "]) {
      expect(
        () => recordFromJson(clockJson({ seq })),
        JSON.stringify(seq),
      ).toThrow(TypeError);
    }
  });

  it("refuses a value of the wrong JSON type for its wire type", () => {
    // A number field (`u8`) given a string.
    expect(() => recordFromJson(clockJson({ src: "1" }))).toThrow(TypeError);
    // A `str` field given a number.
    const mark = { record: "Mark", seq: "1", name: "m", data: "" };
    expect(recordFromJson(mark)).toMatchObject({ name: "m" });
    expect(() => recordFromJson({ ...mark, name: 5 })).toThrow(TypeError);
    // A `bytes` field given a number, an array (even an empty one, which
    // holds no bytes either way), or an odd run of digits.
    const random = { record: "Random", seq: "1", src: 1, bytes: "0102" };
    expect(recordFromJson(random)).toMatchObject({
      bytes: Uint8Array.of(1, 2),
    });
    for (const bytes of [12, [], ["0102"], "abc"]) {
      expect(
        () => recordFromJson({ ...random, bytes }),
        JSON.stringify(bytes),
      ).toThrow(TypeError);
    }
  });

  it("refuses a blobref that is not an inline or a reference body", () => {
    const sha256 = "07".repeat(32);
    const response = (body: Json | undefined): Json => {
      const json = recordToJson(
        netResponse(1n, { kind: "inline", bytes: Uint8Array.of(1) }),
      );
      return { ...json, body: body as Json };
    };
    // The negative controls: both kinds read back.
    expect(
      recordFromJson(response({ kind: "inline", bytes: "0102" })),
    ).toMatchObject({ body: { kind: "inline", bytes: Uint8Array.of(1, 2) } });
    expect(
      recordFromJson(response({ kind: "ref", sha256, len: "9" })),
    ).toMatchObject({ body: { kind: "ref", len: 9n } });
    const refused: (Json | undefined)[] = [
      null,
      undefined,
      [],
      "0102",
      { kind: "inline" },
      { kind: "inline", bytes: 1 },
      // Bytes and digests are hex strings; an array, even an empty one,
      // is not one.
      { kind: "inline", bytes: [] },
      { kind: "ref", sha256: [], len: "9" },
      { kind: "ref", len: "9" },
      { kind: "ref", sha256, len: 9 },
      { kind: "ref", sha256 },
      { kind: "other", bytes: "0102" },
      { kind: "other", sha256, len: "9" },
      { bytes: "0102" },
      { sha256, len: "9" },
    ];
    for (const bad of refused) {
      expect(() => recordFromJson(response(bad)), JSON.stringify(bad)).toThrow(
        TypeError,
      );
    }
  });
});
