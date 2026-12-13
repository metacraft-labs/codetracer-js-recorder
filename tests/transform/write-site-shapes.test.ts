/**
 * The `RValue` a write site declares for the right-hand sides
 * `m16a.test.ts` and `m16b.test.ts` leave out.
 *
 * The classification (`classifyAssignmentRhs` and the destructuring
 * collector in `packages/instrumenter/src/visitor.ts`) promises:
 * literals, template literals without interpolation included, are
 * `Literal`; a bare identifier is `Simple`; `obj.field` and
 * `obj["field"]` are `FieldAccess`; `arr[n]` with an integer literal is
 * `IndexAccess`; calls (`new` and tagged templates included) are
 * `FunctionReturn`; anything else is `Compound`. Parentheses and
 * TypeScript's type-only wrappers do not change what a value is.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import type { SiteEntry } from "@codetracer/instrumenter";

/**
 * The write site for `target` in `code` (on `line`, when given); fails
 * unless there is exactly one.
 */
function writeSiteFor(
  code: string,
  target: string,
  { filename = "test.js", line }: { filename?: string; line?: number } = {},
): SiteEntry {
  const { manifestSlice } = instrument(code, { filename });
  const writes = manifestSlice.sites.filter(
    (s) =>
      s.kind === "write" &&
      s.target === target &&
      (line === undefined || s.line === line),
  );
  expect(
    writes,
    `one write site for ${target} in ${JSON.stringify(manifestSlice.sites)}`,
  ).toHaveLength(1);
  return writes[0]!;
}

/** The RValue fields of a write site, absent ones left out. */
function rvalue(site: SiteEntry): Record<string, unknown> {
  const out: Record<string, unknown> = { kind: site.rvalueKind };
  if (site.rvalueSource !== undefined) out.source = site.rvalueSource;
  if (site.rvalueField !== undefined) out.field = site.rvalueField;
  if (site.rvalueIndex !== undefined) out.index = site.rvalueIndex;
  return out;
}

describe("literal right-hand sides", () => {
  it("classifies a BigInt literal as Literal", () => {
    expect(rvalue(writeSiteFor("let x = 10n;", "x"))).toEqual({
      kind: "Literal",
    });
  });

  it("classifies a template literal without interpolation as Literal", () => {
    expect(rvalue(writeSiteFor("let x = `plain text`;", "x"))).toEqual({
      kind: "Literal",
    });
  });
});

describe("member access with a literal key", () => {
  it('classifies obj[""] as a FieldAccess of the empty name', () => {
    expect(rvalue(writeSiteFor('let x = obj[""];', "x"))).toEqual({
      kind: "FieldAccess",
      source: "obj",
      field: "",
    });
  });

  it("does not treat a fractional index as an IndexAccess", () => {
    // `arr[1.5]` reads the property "1.5", not an element.
    expect(rvalue(writeSiteFor("let x = arr[1.5];", "x"))).toEqual({
      kind: "Compound",
    });
  });
});

describe("calls", () => {
  it("classifies a constructor call as FunctionReturn", () => {
    expect(rvalue(writeSiteFor("let x = new Foo(1);", "x"))).toEqual({
      kind: "FunctionReturn",
    });
  });

  it("classifies a tagged template as FunctionReturn", () => {
    expect(rvalue(writeSiteFor("let x = tag`hi ${name}`;", "x"))).toEqual({
      kind: "FunctionReturn",
    });
  });
});

describe("wrappers that do not change the value", () => {
  it("sees through parentheses", () => {
    expect(rvalue(writeSiteFor("let x = (y);", "x"))).toEqual({
      kind: "Simple",
      source: "y",
    });
    expect(rvalue(writeSiteFor("let x = ((obj.f));", "x"))).toEqual({
      kind: "FieldAccess",
      source: "obj",
      field: "f",
    });
  });

  const TS_WRAPPERS: [string, string][] = [
    ["an `as` cast", "let x = y as number;"],
    ["an angle-bracket assertion", "let x = <number>y;"],
    ["a non-null assertion", "let x = y!;"],
    ["a `satisfies` check", "let x = y satisfies number;"],
    ["an `as const` assertion", "let x = y as const;"],
  ];
  for (const [what, code] of TS_WRAPPERS) {
    it(`sees through ${what}`, () => {
      expect(rvalue(writeSiteFor(code, "x", { filename: "test.ts" }))).toEqual({
        kind: "Simple",
        source: "y",
      });
    });
  }
});

describe("assignment statements", () => {
  it("records a parenthesised destructuring assignment", () => {
    // `({ a } = obj)` needs its parentheses: without them the braces
    // start a block.
    const code = "let a, b;\n({ a, b } = obj);\n";
    expect(rvalue(writeSiteFor(code, "a", { line: 2 }))).toEqual({
      kind: "FieldAccess",
      source: "obj",
      field: "a",
    });
    expect(rvalue(writeSiteFor(code, "b", { line: 2 }))).toEqual({
      kind: "FieldAccess",
      source: "obj",
      field: "b",
    });
  });

  it("records a parenthesised plain assignment", () => {
    expect(
      rvalue(writeSiteFor("let x;\n(x = y);\n", "x", { line: 2 })),
    ).toEqual({
      kind: "Simple",
      source: "y",
    });
  });

  for (const operator of ["+=", "-=", "*=", "||=", "&&=", "??=", "<<="]) {
    it(`classifies x ${operator} 1 as Compound: it reads x too`, () => {
      const code = `let x = 0;\nx ${operator} 1;\n`;
      expect(rvalue(writeSiteFor(code, "x", { line: 2 }))).toEqual({
        kind: "Compound",
      });
    });
  }
});

describe("where a write is located", () => {
  it("places each declarator's write at the declarator", () => {
    const code = "let first = 1,\n  second = 2;\n";
    expect(writeSiteFor(code, "first")).toMatchObject({ line: 1, col: 4 });
    expect(writeSiteFor(code, "second")).toMatchObject({ line: 2, col: 2 });
  });
});

describe("writes in nested blocks", () => {
  for (const [what, code] of [
    [
      "an if block",
      "function f(x) {\n  if (x) {\n    let y = 1;\n    return y;\n  }\n}\n",
    ],
    [
      "a loop body",
      "function f(xs) {\n  for (const x of xs) {\n    let y = x;\n    use(y);\n  }\n}\n",
    ],
    ["a module-level block", "if (ready) {\n  var y = 1;\n}\n"],
  ] as const) {
    it(`records a write in ${what}`, () => {
      const site = writeSiteFor(code, "y");
      expect(site.line).toBe(3 - (what === "a module-level block" ? 1 : 0));
      // The emitted code reports the write, with the written value.
      const { code: out } = instrument(code, { filename: "test.js" });
      expect(out).toMatch(/__ct\.write\(\d+,\s*y\)/);
    });
  }
});

describe("destructuring", () => {
  it("records a computed-key binding as Compound", () => {
    expect(rvalue(writeSiteFor("const { [key]: v } = obj;", "v"))).toEqual({
      kind: "Compound",
    });
  });

  it("records a renamed binding with a default as a FieldAccess", () => {
    expect(rvalue(writeSiteFor("const { a: x = 1 } = obj;", "x"))).toEqual({
      kind: "FieldAccess",
      source: "obj",
      field: "a",
    });
  });

  it("finds the source behind parentheses", () => {
    expect(rvalue(writeSiteFor("const { a } = (obj);", "a"))).toEqual({
      kind: "FieldAccess",
      source: "obj",
      field: "a",
    });
  });
});
