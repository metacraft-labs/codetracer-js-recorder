/**
 * One value encoder, three runtimes (AGENTS.md, "There are THREE
 * implementations of the `__ct` runtime"):
 *
 *   - `@codetracer/runtime` imports `packages/runtime/src/value-encoder.ts`;
 *   - the browser runtime imports `packages/runtime-browser/src/value-encoder.ts`,
 *     a copy kept so its bundle does not pull in the Node package, which
 *     must stay byte-identical to the original;
 *   - the runner `record` generates embeds the source text of
 *     `createValueEncoder` (`generateRunner` in
 *     `packages/cli/src/record-cmd.ts`), which therefore must refer to
 *     nothing outside its own body.
 *
 * A copy that drifts, or an encoder that reaches for an import, would make
 * one runtime record values differently from the others, or make every
 * `record` fail when its runner loads.
 */
import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as vm from "node:vm";

import { createValueEncoder } from "@codetracer/runtime";

const ROOT = path.resolve(__dirname, "..", "..");
const ORIGINAL = path.join(ROOT, "packages/runtime/src/value-encoder.ts");
const BROWSER_COPY = path.join(
  ROOT,
  "packages/runtime-browser/src/value-encoder.ts",
);

describe("the value encoder's copies", () => {
  it("the browser runtime's copy is byte-identical to the runtime package's", () => {
    const original = fs.readFileSync(ORIGINAL);
    const copy = fs.readFileSync(BROWSER_COPY);
    expect(
      copy.equals(original),
      `${BROWSER_COPY} differs from ${ORIGINAL}: copy it again (cp)`,
    ).toBe(true);
  });

  it("createValueEncoder runs from its own source text in a realm of its own", () => {
    // What the generated runner does: evaluate the function's text where
    // none of its module's bindings exist. Every branch of the encoder runs
    // here, so a reference to anything outside its body fails the test.
    const context = vm.createContext({});
    const limited = vm.runInContext(
      `(function () {
        var encoder = (${createValueEncoder.toString()})();
        return [
          encoder.encodeValue({ a: 1, b: 2, c: 3 }, { maxSize: 2 }),
          encoder.encodeValue([[1]], { maxDepth: 1 }),
        ];
      })()`,
      context,
    ) as unknown[];
    // The values were made in a realm of their own, so compare through JSON
    // (their prototypes are not this realm's).
    expect(JSON.parse(JSON.stringify(limited))).toEqual([
      {
        value: {
          fields: [
            { name: "a", value: { value: 1, typeKind: "Int" } },
            { name: "b", value: { value: 2, typeKind: "Int" } },
            { name: "[... 1 more]", value: { value: null, typeKind: "None" } },
          ],
        },
        typeKind: "Struct",
      },
      {
        value: [{ value: "[depth limit]", typeKind: "Raw" }],
        typeKind: "Seq",
      },
    ]);
    const wide = vm.runInContext(
      `(function () {
        var encoder = (${createValueEncoder.toString()})();
        var withGetter = {};
        Object.defineProperty(withGetter, "lazy", {
          enumerable: true,
          get: function () { throw new Error("the getter ran"); },
        });
        var cyclic = { name: "cyclic" };
        cyclic.self = cyclic;
        function named() {}
        return [
          null, true, 7, 1.5, NaN, -Infinity, "x".repeat(1001), 10n,
          Symbol("s"), named, new Date(0), /a/gi, new Error("boom"),
          new Map([["k", 1]]), new Set([2]), [1, 2, 3], withGetter, cyclic,
          { a: { b: { c: { d: { e: { f: 1 } } } } } }, new Uint8Array([4, 5]),
        ].map(function (value) { return encoder.encodeValue(value); });
      })()`,
      context,
    ) as unknown[];
    expect(JSON.parse(JSON.stringify(wide))).toEqual([
      { value: null, typeKind: "None" },
      { value: true, typeKind: "Bool" },
      { value: 7, typeKind: "Int" },
      { value: 1.5, typeKind: "Float" },
      { value: "NaN", typeKind: "Raw" },
      { value: "-Infinity", typeKind: "Raw" },
      { value: "x".repeat(1000), typeKind: "String" },
      { value: "10", typeKind: "BigInt" },
      { value: "Symbol(s)", typeKind: "Raw" },
      { value: "named", typeKind: "FunctionKind" },
      { value: "1970-01-01T00:00:00.000Z", typeKind: "Raw" },
      { value: "/a/gi", typeKind: "Raw" },
      { value: "boom", typeKind: "Error" },
      {
        value: [
          {
            key: { value: "k", typeKind: "String" },
            value: { value: 1, typeKind: "Int" },
          },
        ],
        typeKind: "TableKind",
      },
      { value: [{ value: 2, typeKind: "Int" }], typeKind: "Set" },
      {
        value: [
          { value: 1, typeKind: "Int" },
          { value: 2, typeKind: "Int" },
          { value: 3, typeKind: "Int" },
        ],
        typeKind: "Seq",
      },
      {
        value: {
          fields: [
            { name: "lazy", value: { value: "[getter]", typeKind: "Raw" } },
          ],
        },
        typeKind: "Struct",
      },
      {
        value: {
          fields: [
            { name: "name", value: { value: "cyclic", typeKind: "String" } },
            { name: "self", value: { value: "[circular]", typeKind: "Raw" } },
          ],
        },
        typeKind: "Struct",
      },
      {
        value: {
          fields: [
            {
              name: "a",
              value: {
                value: {
                  fields: [
                    {
                      name: "b",
                      value: {
                        value: {
                          fields: [
                            {
                              name: "c",
                              value: {
                                value: {
                                  fields: [
                                    {
                                      name: "d",
                                      value: {
                                        value: {
                                          fields: [
                                            {
                                              name: "e",
                                              value: {
                                                value: "[depth limit]",
                                                typeKind: "Raw",
                                              },
                                            },
                                          ],
                                        },
                                        typeKind: "Struct",
                                      },
                                    },
                                  ],
                                },
                                typeKind: "Struct",
                              },
                            },
                          ],
                        },
                        typeKind: "Struct",
                      },
                    },
                  ],
                },
                typeKind: "Struct",
              },
            },
          ],
        },
        typeKind: "Struct",
      },
      {
        value: {
          fields: [
            { name: "0", value: { value: 4, typeKind: "Int" } },
            { name: "1", value: { value: 5, typeKind: "Int" } },
          ],
        },
        typeKind: "Struct",
      },
    ]);
  });
});
