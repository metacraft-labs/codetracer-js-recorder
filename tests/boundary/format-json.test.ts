/**
 * The canonical JSON form of boundary records
 * (`packages/boundary-format/src/json.ts`): the form the shared vectors'
 * expectation files, the conformance suite and the replay reports use.
 * `recordFromJson` documents that it throws on an unknown kind, a missing
 * or extra field, or a value of the wrong type, and `fromHex` that it takes
 * nothing but an even run of lowercase hex digits; these pin both, next to
 * the round trip they guard.
 */

import { describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  type Json,
  fromHex,
  recordFromJson,
  recordToJson,
  toHex,
} from "../../packages/boundary-format/src/index.js";

const CLOCK_JSON = { record: "Clock", seq: "1", src: 1, bits: "0" };

const MARK_JSON = { record: "Mark", seq: "1", name: "n", data: "d" };

const with_ = (
  base: { [key: string]: Json },
  over: { [key: string]: Json },
): Json => ({ ...base, ...over });

describe("boundary-format canonical JSON", () => {
  it("round-trips every byte value through hex", () => {
    const all = Uint8Array.from({ length: 256 }, (_, i) => i);
    const hex = toHex(all);
    expect(hex).toMatch(/^[0-9a-f]{512}$/);
    expect(fromHex(hex)).toEqual(all);
    expect(fromHex("")).toEqual(new Uint8Array());
  });

  it("refuses hex of odd length or not lowercase", () => {
    for (const bad of ["a", "abc", "0", "AB", "aB", "0g", " 00"]) {
      expect(() => fromHex(bad), bad).toThrow(TypeError);
    }
  });

  it("round-trips records with every wire type", () => {
    const records: BoundaryRecord[] = [
      { record: "Clock", seq: (1n << 64n) - 1n, src: 7, bits: 12345n },
      { record: "Random", seq: 2n, src: 1, bytes: Uint8Array.of(0, 15, 255) },
      {
        record: "WsMessage",
        seq: 3n,
        req_id: 4n,
        dir: 1,
        frame: 2,
        event: "message",
        last_event_id: "",
        data: { kind: "ref", sha256: new Uint8Array(32).fill(0xab), len: 9n },
      },
    ];
    for (const r of records) {
      const json = JSON.parse(JSON.stringify(recordToJson(r))) as Json;
      expect(recordFromJson(json)).toEqual(r);
    }
  });

  it("refuses a u64 that is not a plain run of decimal digits", () => {
    expect(recordFromJson(CLOCK_JSON)).toEqual({
      record: "Clock",
      seq: 1n,
      src: 1,
      bits: 0n,
    });
    // Strings `BigInt` would read, or read as something else.
    for (const seq of ["", " 1", "0x10", "0o7", "0b1", "-1", "1e3", "1.0"]) {
      expect(() => recordFromJson(with_(CLOCK_JSON, { seq })), seq).toThrow(
        TypeError,
      );
    }
    expect(() => recordFromJson(with_(CLOCK_JSON, { seq: 1 }))).toThrow(
      TypeError,
    );
  });

  it("refuses a field of the wrong JSON type", () => {
    expect(() => recordFromJson(with_(CLOCK_JSON, { src: "1" }))).toThrow(
      TypeError,
    );
    expect(() => recordFromJson(with_(CLOCK_JSON, { src: null }))).toThrow(
      TypeError,
    );
    expect(recordFromJson(MARK_JSON)).toMatchObject({ name: "n", data: "d" });
    expect(() => recordFromJson(with_(MARK_JSON, { name: 1 }))).toThrow(
      TypeError,
    );
    expect(() => recordFromJson(with_(MARK_JSON, { data: null }))).toThrow(
      TypeError,
    );
  });

  it("refuses a missing or an extra field", () => {
    const { bits: _bits, ...missing } = CLOCK_JSON;
    expect(() => recordFromJson(missing)).toThrow(TypeError);
    expect(() => recordFromJson(with_(CLOCK_JSON, { extra: 0 }))).toThrow(
      /Clock has no field extra/,
    );
  });
});
