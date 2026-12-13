/**
 * The edges of `encodeValue` that the existing value tests leave open: the
 * size cap of a Map, a Set and an object at exactly `maxSize` entries, the
 * depth at which a Map's values and a Set's elements are encoded, and how
 * values that cannot be read are shown.
 *
 * `encodeValue` is what every recorded value goes through, so each of these
 * is what a trace shows the user: a spurious `[... 0 more]` entry, a nested
 * object cut at the wrong depth, or an unreadable object shown as `null` or
 * as an empty object would all misreport the program's state.
 */

import { describe, it, expect } from "vitest";
import { encodeValue } from "@codetracer/runtime";
import type { EncodedValue } from "@codetracer/runtime";
// The browser runtime's encoder is the same code (a copy of the runtime
// package's `value-encoder.ts`) without Node's `util.types.isProxy`: it is
// the one that still reads a Proxy, through its descriptor traps.
import { encodeValue as encodeInBrowser } from "../../packages/runtime-browser/src/index.js";

type TableEntry = { key: EncodedValue; value: EncodedValue };
type StructValue = { fields: Array<{ name: string; value: EncodedValue }> };

describe("test_encode_value_size_boundaries", () => {
  // The cap is "more than maxSize entries": a container that has exactly
  // maxSize entries is shown whole, with no overflow entry. The array case is
  // already covered by the deep-values tests; these are the other three
  // container encoders, each of which has its own comparison.

  it("shows a Map of exactly maxSize entries whole, with no overflow entry", () => {
    const encoded = encodeValue(
      new Map([
        ["a", 1],
        ["b", 2],
        ["c", 3],
      ]),
      { maxSize: 3 },
    );

    expect(encoded.typeKind).toBe("TableKind");
    expect(encoded.value as TableEntry[]).toEqual([
      {
        key: { value: "a", typeKind: "String" },
        value: { value: 1, typeKind: "Int" },
      },
      {
        key: { value: "b", typeKind: "String" },
        value: { value: 2, typeKind: "Int" },
      },
      {
        key: { value: "c", typeKind: "String" },
        value: { value: 3, typeKind: "Int" },
      },
    ]);
  });

  it("shows a Set of exactly maxSize elements whole, with no overflow entry", () => {
    const encoded = encodeValue(new Set(["x", "y", "z"]), { maxSize: 3 });

    expect(encoded.typeKind).toBe("Set");
    expect(encoded.value as EncodedValue[]).toEqual([
      { value: "x", typeKind: "String" },
      { value: "y", typeKind: "String" },
      { value: "z", typeKind: "String" },
    ]);
  });

  it("shows an object of exactly maxSize fields whole, with no overflow field", () => {
    const encoded = encodeValue({ a: 1, b: 2, c: 3 }, { maxSize: 3 });

    expect(encoded.typeKind).toBe("Struct");
    expect((encoded.value as StructValue).fields).toEqual([
      { name: "a", value: { value: 1, typeKind: "Int" } },
      { name: "b", value: { value: 2, typeKind: "Int" } },
      { name: "c", value: { value: 3, typeKind: "Int" } },
    ]);
  });
});

describe("test_encode_value_container_depth", () => {
  // Every container's contents are one level deeper than the container, so
  // with `maxDepth: 1` the container itself is shown and any object inside it
  // is cut at the depth limit, as it is for arrays and objects.

  it("encodes a Map's values one level deeper than the Map", () => {
    const encoded = encodeValue(new Map([["config", { retries: 3 }]]), {
      maxDepth: 1,
    });

    expect(encoded.typeKind).toBe("TableKind");
    expect(encoded.value as TableEntry[]).toEqual([
      {
        key: { value: "config", typeKind: "String" },
        value: { value: "[depth limit]", typeKind: "Raw" },
      },
    ]);
  });

  it("encodes a Set's elements one level deeper than the Set", () => {
    const encoded = encodeValue(new Set([{ id: 1 }]), { maxDepth: 1 });

    expect(encoded.typeKind).toBe("Set");
    expect(encoded.value as EncodedValue[]).toEqual([
      { value: "[depth limit]", typeKind: "Raw" },
    ]);
  });

  it("shows the contents of a Map and a Set nested one level below the limit", () => {
    // The control: one more level of depth shows the same objects in full,
    // so the cut above is the depth limit and not the container's encoding.
    expect(
      encodeValue(new Map([["config", { retries: 3 }]]), { maxDepth: 2 }),
    ).toEqual({
      value: [
        {
          key: { value: "config", typeKind: "String" },
          value: {
            value: {
              fields: [
                { name: "retries", value: { value: 3, typeKind: "Int" } },
              ],
            },
            typeKind: "Struct",
          },
        },
      ],
      typeKind: "TableKind",
    });
    expect(encodeValue(new Set([{ id: 1 }]), { maxDepth: 2 })).toEqual({
      value: [
        {
          value: {
            fields: [{ name: "id", value: { value: 1, typeKind: "Int" } }],
          },
          typeKind: "Struct",
        },
      ],
      typeKind: "Set",
    });
  });
});

describe("test_encode_value_unreadable_values", () => {
  it("names a function without a name `anonymous`", () => {
    // An arrow function in an array literal gets no name from its context,
    // unlike `const f = () => 1`, whose name is "f".
    const [nameless] = [() => 1];
    expect(nameless.name).toBe("");

    expect(encodeValue(nameless)).toEqual({
      value: "anonymous",
      typeKind: "FunctionKind",
    });
  });

  it("shows an object whose keys cannot be listed as `[object]`, not as an empty object", () => {
    // A proxy whose `ownKeys` trap throws makes `Object.keys` throw. Only an
    // encoder that cannot tell a proxy apart reads it: the browser's.
    const unlistable = new Proxy(
      {},
      {
        ownKeys() {
          throw new Error("keys are not available");
        },
      },
    );

    expect(encodeInBrowser(unlistable)).toEqual({
      value: "[object]",
      typeKind: "Raw",
    });
    // Its siblings are still shown.
    expect(encodeInBrowser({ before: 1, inner: unlistable, after: 2 })).toEqual(
      {
        value: {
          fields: [
            { name: "before", value: { value: 1, typeKind: "Int" } },
            { name: "inner", value: { value: "[object]", typeKind: "Raw" } },
            { name: "after", value: { value: 2, typeKind: "Int" } },
          ],
        },
        typeKind: "Struct",
      },
    );
    // In Node the proxy is not read at all.
    expect(encodeValue(unlistable)).toEqual({
      value: "[Proxy]",
      typeKind: "Raw",
    });
  });

  it("marks a value whose encoding fails as an encoding error, not as `null`", () => {
    // The value is there, so showing it as `None` (what `null` and
    // `undefined` are shown as) would be wrong. An invalid date has no ISO
    // form, and an object that only inherits from `Date.prototype` fails the
    // brand check of the `toISOString` the encoder captured.
    const invalid = new Date(Number.NaN);
    const notADate = Object.create(Date.prototype) as object;
    for (const encode of [encodeValue, encodeInBrowser]) {
      expect(encode(invalid)).toEqual({
        value: "[encoding error]",
        typeKind: "Raw",
      });
      expect(encode([1, notADate, 3])).toEqual({
        value: [
          { value: 1, typeKind: "Int" },
          { value: "[encoding error]", typeKind: "Raw" },
          { value: 3, typeKind: "Int" },
        ],
        typeKind: "Seq",
      });
    }
  });

  it("marks a proxy whose traps throw as an encoding error where it reads one (the browser)", () => {
    // A proxy whose `getPrototypeOf` trap throws: the browser encoder looks
    // for a built-in prototype on its chain and the trap throws there.
    const opaque = new Proxy(
      {},
      {
        getPrototypeOf() {
          throw new Error("prototype is not available");
        },
      },
    );

    expect(encodeInBrowser(opaque)).toEqual({
      value: "[encoding error]",
      typeKind: "Raw",
    });
    expect(encodeInBrowser([1, opaque, 3])).toEqual({
      value: [
        { value: 1, typeKind: "Int" },
        { value: "[encoding error]", typeKind: "Raw" },
        { value: 3, typeKind: "Int" },
      ],
      typeKind: "Seq",
    });
    // A function proxy whose `getOwnPropertyDescriptor` trap throws: its
    // name cannot be read.
    const nameless = new Proxy(function named(): void {}, {
      getOwnPropertyDescriptor() {
        throw new Error("descriptors are not available");
      },
    });
    expect(encodeInBrowser(nameless)).toEqual({
      value: "[encoding error]",
      typeKind: "Raw",
    });
    // In Node neither proxy is read.
    expect(encodeValue([opaque, nameless])).toEqual({
      value: [
        { value: "[Proxy]", typeKind: "Raw" },
        { value: "[Proxy]", typeKind: "Raw" },
      ],
      typeKind: "Seq",
    });
  });
});
