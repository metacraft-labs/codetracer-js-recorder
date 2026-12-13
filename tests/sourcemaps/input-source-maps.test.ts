/**
 * How `instrument()` finds and uses a file's input source map, beyond
 * `sourcemaps.test.ts`:
 *
 *   * every spelling of an inline map the detector documents is found:
 *     `//#` and the legacy `//@`, base64 with or without a charset, and
 *     URL-encoded JSON;
 *   * an explicit map that cannot be parsed does not hide the file's
 *     own map;
 *   * sites resolve through the map at their column, not just their
 *     line, so two statements on one generated line keep their own
 *     original positions, on a one-line bundle's only line too;
 *   * the manifest records a mapped source by its absolute, normalised
 *     path: the map's entry resolved against the map's directory (for
 *     an inline or explicit map, the generated file's);
 *   * the output source map is chained through the input map, to the
 *     same original line and column, and code the input map does not
 *     cover (a bundler's footer) maps to no original file at all.
 *
 * The input maps are built with `@jridgewell/gen-mapping` and read back
 * with `@jridgewell/trace-mapping`, the libraries the instrumenter
 * itself uses.
 */

import * as path from "node:path";
import { describe, it, expect } from "vitest";
import {
  GenMapping,
  addMapping,
  setSourceContent,
  toEncodedMap,
} from "@jridgewell/gen-mapping";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import { instrument } from "@codetracer/instrumenter";
import type { InstrumentResult, SiteEntry } from "@codetracer/instrumenter";

const ORIGINAL = "src/app.ts";
/**
 * The path the manifest records for {@link ORIGINAL}: the entry resolved
 * against the directory of the generated file `/proj/dist/app.js`, whose
 * map is inline or handed over with it.
 */
const RECORDED = path.resolve("/proj/dist", ORIGINAL);
const ORIGINAL_CONTENT = `const first: number = 1;
  const second: number = 2;
const third: number = 3;
`;

/**
 * The generated file: its first line holds two statements, which the
 * map sends to two different original lines and columns.
 */
const GENERATED = `var first = 1; var second = 2;
var third = 3;
`;

/** [generated line, generated column, original line, original column] */
type Mapping = [number, number, number, number];

const MAPPINGS: Mapping[] = [
  [1, 0, 1, 0], // `var first`  -> line 1, column 0
  [1, 15, 2, 2], // `var second` -> line 2, column 2
  [2, 0, 3, 0], // `var third`  -> line 3, column 0
];

/** A V3 source map of `mappings` into {@link ORIGINAL}. */
function sourceMap(mappings: Mapping[] = MAPPINGS): string {
  const gen = new GenMapping({ file: "app.js" });
  for (const [genLine, genCol, origLine, origCol] of mappings) {
    addMapping(gen, {
      generated: { line: genLine, column: genCol },
      source: ORIGINAL,
      original: { line: origLine, column: origCol },
    });
  }
  setSourceContent(gen, ORIGINAL, ORIGINAL_CONTENT);
  return JSON.stringify(toEncodedMap(gen));
}

function base64(text: string): string {
  return Buffer.from(text).toString("base64");
}

/** Instrument {@link GENERATED} followed by `trailer`. */
function instrumentWith(
  trailer: string,
  options: { inputSourceMap?: string } = {},
): InstrumentResult {
  return instrument(`${GENERATED}${trailer}\n`, {
    filename: "/proj/dist/app.js",
    ...options,
  });
}

/** The step sites, as `path:line:col`, in id order. */
function stepLocations(result: InstrumentResult): string[] {
  const { paths, sites } = result.manifestSlice;
  return sites
    .filter((s: SiteEntry) => s.kind === "step")
    .map((s) => `${paths[s.pathIndex]}:${s.line}:${s.col}`);
}

const RESOLVED = [`${RECORDED}:1:0`, `${RECORDED}:2:2`, `${RECORDED}:3:0`];

describe("finding an inline source map", () => {
  const json = sourceMap();
  const SPELLINGS: [string, string][] = [
    [
      "base64",
      `//# sourceMappingURL=data:application/json;base64,${base64(json)}`,
    ],
    [
      "the legacy //@ marker",
      `//@ sourceMappingURL=data:application/json;base64,${base64(json)}`,
    ],
    [
      "base64 with a charset",
      `//# sourceMappingURL=data:application/json;charset=utf-8;base64,${base64(json)}`,
    ],
    [
      "URL-encoded JSON",
      `//# sourceMappingURL=data:application/json,${encodeURIComponent(json)}`,
    ],
    [
      "URL-encoded JSON with a charset",
      `//# sourceMappingURL=data:application/json;charset=utf-8,${encodeURIComponent(json)}`,
    ],
  ];

  for (const [what, comment] of SPELLINGS) {
    it(`resolves sites through ${what}`, () => {
      const result = instrumentWith(comment);
      expect(stepLocations(result)).toEqual(RESOLVED);
      expect(result.manifestSlice.sourcesContent?.[RECORDED]).toBe(
        ORIGINAL_CONTENT,
      );
    });
  }

  it("resolves a one-line bundle's statements through their own columns", () => {
    // A minified bundle: all its code on one line, then the map comment,
    // which the instrumenter strips, leaving the code as the last line.
    const generated = "var first = 1; var second = 2;";
    const map = sourceMap([
      [1, 0, 1, 0],
      [1, 15, 2, 2],
    ]);
    const result = instrument(
      `${generated}\n//# sourceMappingURL=data:application/json;base64,${base64(map)}\n`,
      { filename: "/proj/dist/app.js" },
    );
    expect(stepLocations(result)).toEqual([
      `${RECORDED}:1:0`,
      `${RECORDED}:2:2`,
    ]);
  });

  it("keeps generated positions when the file names no map", () => {
    expect(stepLocations(instrumentWith("// no map here"))).toEqual([
      "/proj/dist/app.js:1:0",
      "/proj/dist/app.js:1:15",
      "/proj/dist/app.js:2:0",
    ]);
  });
});

describe("an explicit input source map", () => {
  const inline = `//# sourceMappingURL=data:application/json;base64,${base64(sourceMap())}`;

  it("falls back to the file's own map when it cannot be parsed", () => {
    const result = instrumentWith(inline, { inputSourceMap: "{ not json" });
    expect(stepLocations(result)).toEqual(RESOLVED);
  });

  it("wins over the file's own map when it can", () => {
    // Every statement mapped to line 9 of the original instead.
    const explicit = sourceMap([
      [1, 0, 9, 0],
      [1, 15, 9, 4],
      [2, 0, 9, 8],
    ]);
    const result = instrumentWith(inline, { inputSourceMap: explicit });
    expect(stepLocations(result)).toEqual([
      `${RECORDED}:9:0`,
      `${RECORDED}:9:4`,
      `${RECORDED}:9:8`,
    ]);
  });
});

describe("the chained output source map", () => {
  /** Where `needle` starts in the instrumented code (1-based line). */
  function generatedPosition(
    code: string,
    needle: string,
  ): { line: number; column: number } {
    const lines = code.split("\n");
    const line = lines.findIndex((l) => l.includes(needle));
    if (line < 0) throw new Error(`${needle} is not in the output`);
    return { line: line + 1, column: lines[line]!.indexOf(needle) };
  }

  it("maps each statement of the output to its original line and column", () => {
    const result = instrumentWith(
      `//# sourceMappingURL=data:application/json;base64,${base64(sourceMap())}`,
    );
    const consumer = new TraceMap(result.map!);
    const expected: [string, number, number][] = [
      ["var first = 1", 1, 0],
      ["var second = 2", 2, 2],
      ["var third = 3", 3, 0],
    ];
    for (const [statement, line, column] of expected) {
      const pos = originalPositionFor(
        consumer,
        generatedPosition(result.code, statement),
      );
      expect({
        statement,
        source: pos.source,
        line: pos.line,
        column: pos.column,
      }).toEqual({
        statement,
        source: ORIGINAL,
        line,
        column,
      });
    }
  });

  it("resolves the original source through the input map's sourceRoot", () => {
    const map = JSON.parse(
      sourceMap([
        [1, 0, 1, 0],
        [2, 0, 2, 2],
      ]),
    );
    map.sources = ["app.ts"];
    map.sourceRoot = "/proj/src/";
    const result = instrument(
      `var first = 1;\nvar second = 2;\n// end\n//# sourceMappingURL=data:application/json;base64,${base64(JSON.stringify(map))}\n`,
      { filename: "/proj/dist/app.js" },
    );
    const pos = originalPositionFor(
      new TraceMap(result.map!),
      generatedPosition(result.code, "var second = 2"),
    );
    expect([pos.source, pos.line, pos.column]).toEqual([
      "/proj/src/app.ts",
      2,
      2,
    ]);
  });

  it("code the input map does not cover is not attributed to an original source", () => {
    // The input map covers the first two lines only; the third line (a
    // bundler's footer, say) comes from no original source. A fourth
    // line keeps the footer off the file's last line.
    const generated = `var first = 1;\nvar second = 2;\nvar footer = 3;\n// end\n`;
    const map = sourceMap([
      [1, 0, 1, 0],
      [2, 0, 2, 2],
    ]);
    const result = instrument(
      `${generated}//# sourceMappingURL=data:application/json;base64,${base64(map)}\n`,
      { filename: "/proj/dist/app.js" },
    );
    const consumer = new TraceMap(result.map!);
    // Fixture: the covered lines are chained to the original.
    const second = originalPositionFor(
      consumer,
      generatedPosition(result.code, "var second = 2"),
    );
    expect([second.source, second.line]).toEqual([ORIGINAL, 2]);
    // The footer's statement maps to no line of the original source.
    const footer = originalPositionFor(
      consumer,
      generatedPosition(result.code, "var footer = 3"),
    );
    expect(footer.source).not.toBe(ORIGINAL);
  });

  it("maps a footer the input map does not cover to none of a bundle's original files", () => {
    // A bundle of two original files and a footer the bundler added: the
    // input map sends the first line to src/a.ts and the second to
    // src/b.ts, and does not cover the third. The output map's only
    // source is the bundle, so the footer's segments there name source
    // 0, which among the chained map's sources is src/a.ts: a file the
    // footer does not come from, at a line that file does not have. A
    // fourth line keeps the footer off the file's last line.
    const A = "src/a.ts";
    const B = "src/b.ts";
    const gen = new GenMapping({ file: "bundle.js" });
    addMapping(gen, {
      generated: { line: 1, column: 0 },
      source: A,
      original: { line: 1, column: 0 },
    });
    addMapping(gen, {
      generated: { line: 2, column: 0 },
      source: B,
      original: { line: 1, column: 0 },
    });
    setSourceContent(gen, A, "const a: number = 1;\n");
    setSourceContent(gen, B, "const b: number = 2;\n");
    const map = JSON.stringify(toEncodedMap(gen));
    const result = instrument(
      `var a = 1;\nvar b = 2;\nvar footer = 3;\n// end\n//# sourceMappingURL=data:application/json;base64,${base64(map)}\n`,
      { filename: "/proj/dist/bundle.js" },
    );
    const consumer = new TraceMap(result.map!);
    // Fixture: each covered line is chained to its own file.
    const covered: [string, string][] = [
      ["var a = 1", A],
      ["var b = 2", B],
    ];
    for (const [statement, file] of covered) {
      const pos = originalPositionFor(
        consumer,
        generatedPosition(result.code, statement),
      );
      expect([statement, pos.source, pos.line, pos.column]).toEqual([
        statement,
        file,
        1,
        0,
      ]);
    }
    // No column of the footer's statement maps to an original file.
    const footer = "var footer = 3;";
    const start = generatedPosition(result.code, footer);
    for (let c = start.column; c < start.column + footer.length; c++) {
      const pos = originalPositionFor(consumer, {
        line: start.line,
        column: c,
      });
      expect({ column: c, source: pos.source, line: pos.line }).toEqual({
        column: c,
        source: null,
        line: null,
      });
    }
  });

  it("maps a bundler's glue between two files' code to neither file", () => {
    // Lines 1 and 3 come from src/a.ts and src/b.ts; line 2 is glue the
    // bundler added between them, which the input map does not cover.
    // Unlike a footer, the glue has covered code after it.
    const A = "src/a.ts";
    const B = "src/b.ts";
    const gen = new GenMapping({ file: "bundle.js" });
    addMapping(gen, {
      generated: { line: 1, column: 0 },
      source: A,
      original: { line: 1, column: 0 },
    });
    addMapping(gen, {
      generated: { line: 3, column: 0 },
      source: B,
      original: { line: 1, column: 0 },
    });
    const map = JSON.stringify(toEncodedMap(gen));
    const result = instrument(
      `var a = 1;\nvar glue = 2;\nvar b = 3;\n// end\n//# sourceMappingURL=data:application/json;base64,${base64(map)}\n`,
      { filename: "/proj/dist/bundle.js" },
    );
    const consumer = new TraceMap(result.map!);
    // Fixture: the code after the glue is chained to its own file.
    const b = originalPositionFor(
      consumer,
      generatedPosition(result.code, "var b = 3"),
    );
    expect([b.source, b.line]).toEqual([B, 1]);
    // No column of the glue's statement maps to an original file.
    const glue = "var glue = 2;";
    const start = generatedPosition(result.code, glue);
    for (let c = start.column; c < start.column + glue.length; c++) {
      const pos = originalPositionFor(consumer, {
        line: start.line,
        column: c,
      });
      expect({ column: c, source: pos.source }).toEqual({
        column: c,
        source: null,
      });
    }
  });

  it("keeps code the input map marks as unmapped unmapped after mapped code on its line", () => {
    // One generated line: the input map sends column 0 to src/a.ts and
    // marks column 12 (`q`) with a one-field segment, code with no
    // original source. Dropping the chained segment, instead of keeping
    // it unmapped, would let a lookup at `q` take the segment before it
    // on the line, in src/a.ts.
    const A = "src/a.ts";
    const gen = new GenMapping({ file: "bundle.js" });
    addMapping(gen, {
      generated: { line: 1, column: 0 },
      source: A,
      original: { line: 1, column: 0 },
    });
    addMapping(gen, { generated: { line: 1, column: 12 } });
    const map = JSON.stringify(toEncodedMap(gen));
    const result = instrument(
      `var x = p + q;\n// end\n//# sourceMappingURL=data:application/json;base64,${base64(map)}\n`,
      { filename: "/proj/dist/bundle.js" },
    );
    const consumer = new TraceMap(result.map!);
    const start = generatedPosition(result.code, "var x = p + q");
    // Fixture: the line's mapped code is chained to its file.
    expect(originalPositionFor(consumer, start).source).toBe(A);
    const q = originalPositionFor(consumer, {
      line: start.line,
      column: start.column + "var x = p + ".length,
    });
    expect([q.source, q.line]).toEqual([null, null]);
  });
});
