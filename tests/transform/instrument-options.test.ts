/**
 * What `instrument()` promises about its input handling, beyond the
 * transform itself:
 *
 *   * the parser follows the file's extension (`.ts` is TypeScript
 *     without JSX, `.tsx` is TypeScript with it);
 *   * every site is reported at the line and column where its statement
 *     starts in the file, whatever precedes the first statement
 *     (indentation, a licence header), on a last line without a line
 *     break (a minified bundle's only line) as on any other line, and
 *     whatever multi-byte characters precede the statement: columns are
 *     UTF-8 byte offsets, like SWC's spans and the line-length table's
 *     counts;
 *   * the manifest's line-length table counts UTF-8 bytes per line,
 *     including an unterminated last line and nothing after a final
 *     newline;
 *   * per-step locals capture (M37) is on unless switched off, by the
 *     option or by `CODETRACER_JS_STEP_LOCALS` (`0` / `false` / `off`,
 *     any case), and its cap ignores a value that is not a positive
 *     number, so a typo cannot switch capture off.
 *
 * Every test runs the real SWC parse, transform and print.
 */

import { describe, it, expect } from "vitest";
import {
  instrument,
  DEFAULT_MAX_STEP_LOCALS,
  declaredRecorderVersion,
  RECORDER_VERSION,
} from "@codetracer/instrumenter";
import type { InstrumentOptions, SiteEntry } from "@codetracer/instrumenter";
import { expectedFailure } from "../helpers/expected-failure";

const FILE = "/proj/src/app.js";

function inst(code: string, options: Partial<InstrumentOptions> = {}) {
  return instrument(code, { filename: FILE, ...options });
}

function stepSites(sites: SiteEntry[]): SiteEntry[] {
  return sites.filter((s) => s.kind === "step");
}

/**
 * 1-based line and 0-based column where `needle` first occurs. The
 * column counts UTF-8 bytes, the unit the sites report.
 */
function positionOf(
  source: string,
  needle: string,
): { line: number; col: number } {
  const offset = source.indexOf(needle);
  if (offset < 0)
    throw new Error(`${JSON.stringify(needle)} is not in the source`);
  const before = source.slice(0, offset);
  return {
    line: before.split("\n").length,
    col: Buffer.byteLength(before.slice(before.lastIndexOf("\n") + 1)),
  };
}

/** The positions of the step sites, in id order. */
function stepPositions(sites: SiteEntry[]): { line: number; col: number }[] {
  return stepSites(sites).map(({ line, col }) => ({ line, col }));
}

/**
 * Run `body` with the given environment variables set (or removed, for
 * `undefined`), restoring the previous values afterwards.
 */
function withEnv<T>(
  vars: Record<string, string | undefined>,
  body: () => T,
): T {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

describe("choosing the parser from the file's extension", () => {
  it("parses a .tsx file as TypeScript with JSX", () => {
    const source = `type Props = { name: string };
function Hello(props: Props) {
  return <div>{props.name}</div>;
}
`;
    const { manifestSlice } = inst(source, { filename: "/proj/Hello.tsx" });
    expect(manifestSlice.functions.map((f) => f.name)).toContain("Hello");
  });

  it("parses a .ts file without JSX, so angle-bracket assertions work", () => {
    // `<number>raw` is a type assertion in a .ts file and the start of a
    // JSX element in a .tsx file.
    const source = `function toNumber(raw: unknown): number {
  const n = <number>raw;
  return n;
}
`;
    const { manifestSlice } = inst(source, { filename: "/proj/convert.ts" });
    expect(manifestSlice.functions.map((f) => f.name)).toContain("toNumber");
  });

  it("parses a .jsx file with JSX", () => {
    const source = `function View() {
  return <p>hello</p>;
}
`;
    const { manifestSlice } = inst(source, { filename: "/proj/View.jsx" });
    expect(manifestSlice.functions.map((f) => f.name)).toContain("View");
  });
});

describe("site positions after what precedes the first statement", () => {
  const PREAMBLES: [string, string][] = [
    ["a tab-indented first statement", "\t"],
    ["a block comment", "/* Copyright header */\n"],
    ["a multi-line block comment", "/**\n * Licence text.\n */\n"],
    ["a line comment", "// header\n"],
    ["blank lines and spaces", "\n\n   "],
    ["CRLF line endings", "// header\r\n\r\n"],
    // Longer in UTF-8 bytes than in UTF-16 code units: the statements'
    // positions are found from where the first one starts in bytes.
    ["a comment with multi-byte characters", "// © Müller, 日本語, 😀\n"],
    // SWC leaves a byte order mark out of its spans, while the line
    // starts count its 3 bytes; the first statement is at byte column 3.
    ["a byte order mark", "\uFEFF"],
  ];

  for (const [what, preamble] of PREAMBLES) {
    it(`reports statements where they start, after ${what}`, () => {
      const source = `${preamble}var first = 1;\n\tvar second = 2;\n`;
      const { manifestSlice } = inst(source);
      expect(stepPositions(manifestSlice.sites)).toEqual([
        positionOf(source, "var first"),
        positionOf(source, "var second"),
      ]);
    });
  }

  it("reports a statement after a multi-byte comment on its line at its byte column", () => {
    const comment = "/* © */ ";
    // Vacuity guard: the comment is longer in bytes than in code units.
    expect(Buffer.byteLength(comment)).toBe(comment.length + 1);
    const { manifestSlice } = inst(`${comment}var a = 1;\n`);
    expect(stepPositions(manifestSlice.sites)).toEqual([
      { line: 1, col: Buffer.byteLength(comment) },
    ]);
  });

  it("reports two statements on one line at their own columns", () => {
    const source = "var first = 1; var second = 2;\n";
    const { manifestSlice } = inst(source);
    expect(stepPositions(manifestSlice.sites)).toEqual([
      { line: 1, col: 0 },
      { line: 1, col: 15 },
    ]);
  });

  it("reports multi-byte text on an unterminated last line at byte columns", () => {
    // The clamp keeps a last line without a line break whole, and its
    // positions count UTF-8 bytes like every other line's.
    const prefix = 'var s = "日本語日本語日本語"; ';
    const source = `${prefix}var t = 2; var u = 3;`;
    const { manifestSlice } = inst(source);
    // Fixture: the text before `var t` is longer in bytes than in UTF-16.
    expect(positionOf(source, "var t").col).toBe(Buffer.byteLength(prefix));
    expect(stepPositions(manifestSlice.sites)).toEqual([
      { line: 1, col: 0 },
      positionOf(source, "var t"),
      positionOf(source, "var u"),
    ]);
  });

  it("keeps every site of an unterminated last line inside the line-length table", () => {
    // What the clamp promises: every site of a last line without a line
    // break, a function's implicit return at the very end of the file
    // included, names a column the line has (`ManifestSlice.lineLengths`).
    // SWC's spans end inside the source, so the clamp's upper side is a
    // guard this test does not reach; it pins the property, not the guard.
    const first = 'var s = "日本語";';
    const last = "function h() { var t = 1; }";
    const { manifestSlice } = inst(`${first}\n${last}`);
    const table = manifestSlice.lineLengths?.[FILE];
    expect(table).toEqual([Buffer.byteLength(first), Buffer.byteLength(last)]);
    expect(manifestSlice.sites.some((s) => s.line === 2)).toBe(true);
    for (const site of manifestSlice.sites) {
      expect(site.line, JSON.stringify(site)).toBeLessThanOrEqual(
        table!.length,
      );
      expect(site.col, JSON.stringify(site)).toBeLessThanOrEqual(
        table![site.line - 1],
      );
    }
  });

  it("reports a statement on an unterminated last line at its own column", () => {
    // The same line as above, without the final newline: a minified
    // bundle, or any file whose last line has no line break.
    const source = "var first = 1; var second = 2;";
    const { manifestSlice } = inst(source);
    expect(stepPositions(manifestSlice.sites)).toEqual([
      { line: 1, col: 0 },
      { line: 1, col: 15 },
    ]);
  });
});

describe("site positions on a last line without a line break", () => {
  // The last line of a minified bundle (all its code on that one line), or
  // of any file saved without a final newline. Its sites used to be
  // reported at column 0, all of them: `LineColMapper.resolve` clamped
  // every position to the start of the file's last line.
  const SOURCES: [string, string, string[]][] = [
    [
      "the only line, as in a minified bundle",
      "var first = 1; var second = 2; var third = 3;",
      ["var first", "var second", "var third"],
    ],
    [
      "the last of several lines",
      "var first = 1;\nvar second = 2; var third = 3;",
      ["var first", "var second", "var third"],
    ],
    [
      "an indented last line",
      "var first = 1;\n\t  var second = 2;",
      ["var first", "var second"],
    ],
    [
      "a last line after CRLF line ends",
      "var first = 1;\r\n  var second = 2; var third = 3;",
      ["var first", "var second", "var third"],
    ],
  ];

  for (const [what, source, statements] of SOURCES) {
    it(`reports each statement where it starts, on ${what}`, () => {
      expect(stepPositions(inst(source).manifestSlice.sites)).toEqual(
        statements.map((statement) => positionOf(source, statement)),
      );
    });
  }

  it("reports every site and function where it does with a final newline", () => {
    // Steps, writes, calls and returns, among them the implicit return of
    // `h`, whose body closes the file: its span ends at the end of the
    // source, a position on the last line too.
    const source =
      "function f(x) { var y = x + 1; return y; } f(1); var z = f(2); function h() { z = f(3); }";
    const unterminated = inst(source).manifestSlice;
    const terminated = inst(`${source}\n`).manifestSlice;
    // Vacuity guard: with the newline, the sites reach the end of the line.
    expect(Math.max(...terminated.sites.map((s) => s.col))).toBe(source.length);
    expect(unterminated.sites).toEqual(terminated.sites);
    expect(unterminated.functions).toEqual(terminated.functions);
  });
});

// SWC's spans count UTF-8 bytes, so a line that is longer in bytes than in
// UTF-16 code units must not move the statements after it.
describe("site positions after a multi-byte character", () => {
  it("statements after a multi-byte character keep their lines", () => {
    // Columns are UTF-8 byte offsets (see `ManifestSlice.lineLengths`),
    // so `var t` is at byte column 21 of line 1; the next statements
    // start their own lines.
    const prefix = 'var s = "日本語"; ';
    const source = `${prefix}var t = 2;\nvar u = 3;\nvar w = 4;\n`;
    const { manifestSlice } = inst(source);
    // Fixture: four steps, the first at the start of the file.
    const positions = stepPositions(manifestSlice.sites);
    expect(positions).toHaveLength(4);
    expect(positions[0]).toEqual({ line: 1, col: 0 });
    // Each later statement is reported on its own line, at its byte column.
    expect(positions.slice(1)).toEqual([
      { line: 1, col: Buffer.byteLength(prefix) },
      { line: 2, col: 0 },
      { line: 3, col: 0 },
    ]);
  });

  // The first case is the input the defect was found with: its steps of
  // lines 2 and 3 were reported at 3:1 and 4:0.
  const MULTI_BYTE_LINES: [string, string][] = [
    ["CJK characters, 3 bytes each", 'var s = "日本語日本語";'],
    ["accented letters, 2 bytes each", 'var s = "éàü";'],
    ["an emoji, 4 bytes and a surrogate pair", 'var s = "😀";'],
    // SWC is handed the source as UTF-8, where an unpaired surrogate
    // becomes U+FFFD, 3 bytes.
    ["an unpaired surrogate", 'var s = "\uD800";'],
  ];

  for (const [what, first] of MULTI_BYTE_LINES) {
    it(`reports the statements after a line with ${what} on their own lines`, () => {
      // Vacuity guard: the first line is longer in bytes than in code units.
      expect(Buffer.byteLength(first)).toBeGreaterThan(first.length);
      const source = `${first}\nvar a = 1;\nvar b = 2;\n`;
      const { manifestSlice } = inst(source);
      expect(stepPositions(manifestSlice.sites)).toEqual([
        { line: 1, col: 0 },
        { line: 2, col: 0 },
        { line: 3, col: 0 },
      ]);
    });
  }
});

describe("the line-length table", () => {
  /** The table `instrument` records for the file. */
  function lineLengthsOf(source: string): number[] | undefined {
    return inst(source).manifestSlice.lineLengths?.[FILE];
  }

  it("counts UTF-8 bytes, not UTF-16 code units", () => {
    const lines = ['const s = "héllo";', 'const t = "€";', "const u = 1;"];
    // Vacuity guard: these lines are longer in bytes than in code units.
    expect(Buffer.byteLength(lines[0]!)).toBe(lines[0]!.length + 1);
    expect(Buffer.byteLength(lines[1]!)).toBe(lines[1]!.length + 2);
    expect(lineLengthsOf(`${lines.join("\n")}\n`)).toEqual([19, 16, 12]);
  });

  it("has one entry per line of a file ending in a newline", () => {
    expect(lineLengthsOf("var a = 1;\nvar bb = 2;\n")).toEqual([10, 11]);
  });

  it("counts an unterminated last line", () => {
    expect(lineLengthsOf("var a = 1;\nvar bb = 2;")).toEqual([10, 11]);
  });

  it("counts empty lines and a CR before the newline", () => {
    expect(lineLengthsOf("var a = 1;\r\n\nvar b;\r\n")).toEqual([11, 0, 7]);
  });
});

describe("the step-locals switches", () => {
  const PROGRAM = `function f(a) {
  var b = a + 1;
  return b;
}
f(1);
`;
  const RETURN_LINE = 3;

  /** The names captured on the `return b;` step, or `[]`. */
  function capturedAtReturn(
    options: Partial<InstrumentOptions> = {},
  ): string[] {
    const { manifestSlice } = inst(PROGRAM, options);
    const site = stepSites(manifestSlice.sites).find(
      (s) => s.line === RETURN_LINE,
    );
    if (!site) throw new Error(`no step site on line ${RETURN_LINE}`);
    return site.vars ?? [];
  }

  /** Whether any step in the program captures anything. */
  function capturesAnything(options: Partial<InstrumentOptions> = {}): boolean {
    const { code, manifestSlice } = inst(PROGRAM, options);
    const inManifest = stepSites(manifestSlice.sites).some(
      (s) => s.vars !== undefined,
    );
    // The emitted calls agree with the manifest.
    expect(/__ct\.step\(\d+,/.test(code)).toBe(inManifest);
    return inManifest;
  }

  it("captures by default", () => {
    withEnv(
      {
        CODETRACER_JS_STEP_LOCALS: undefined,
        CODETRACER_JS_MAX_STEP_LOCALS: undefined,
      },
      () => expect(capturedAtReturn()).toEqual(["a", "b"]),
    );
  });

  for (const value of ["0", "false", "off", "OFF", "False", " off "]) {
    it(`is switched off by CODETRACER_JS_STEP_LOCALS=${JSON.stringify(value)}`, () => {
      withEnv({ CODETRACER_JS_STEP_LOCALS: value }, () =>
        expect(capturesAnything()).toBe(false),
      );
    });
  }

  for (const value of ["1", "true", "on", "yes"]) {
    it(`stays on with CODETRACER_JS_STEP_LOCALS=${JSON.stringify(value)}`, () => {
      withEnv({ CODETRACER_JS_STEP_LOCALS: value }, () =>
        expect(capturesAnything()).toBe(true),
      );
    });
  }

  it("lets the option override the environment", () => {
    withEnv({ CODETRACER_JS_STEP_LOCALS: "0" }, () =>
      expect(capturesAnything({ stepLocals: true })).toBe(true),
    );
    withEnv({ CODETRACER_JS_STEP_LOCALS: "1" }, () =>
      expect(capturesAnything({ stepLocals: false })).toBe(false),
    );
  });

  it("caps the capture at CODETRACER_JS_MAX_STEP_LOCALS", () => {
    withEnv({ CODETRACER_JS_MAX_STEP_LOCALS: "1" }, () =>
      expect(capturedAtReturn()).toEqual(["a"]),
    );
  });

  for (const value of ["0", "-2", "many", ""]) {
    it(`ignores CODETRACER_JS_MAX_STEP_LOCALS=${JSON.stringify(value)}`, () => {
      // A cap that is not a positive number falls back to the default
      // rather than switching capture off.
      expect(DEFAULT_MAX_STEP_LOCALS).toBeGreaterThan(2);
      withEnv({ CODETRACER_JS_MAX_STEP_LOCALS: value }, () =>
        expect(capturedAtReturn()).toEqual(["a", "b"]),
      );
    });
  }

  it("ignores a maxStepLocals option that is not a positive number", () => {
    // Under a cap of one from the environment: an ignored option leaves
    // that cap, while an accepted one would capture both locals (Infinity)
    // or none.
    withEnv({ CODETRACER_JS_MAX_STEP_LOCALS: "1" }, () => {
      for (const maxStepLocals of [0, -1, Number.NaN, Infinity]) {
        expect(
          capturedAtReturn({ maxStepLocals }),
          String(maxStepLocals),
        ).toEqual(["a"]);
      }
    });
  });

  it("lets the maxStepLocals option override the environment", () => {
    // A valid cap in the environment, so that only precedence decides.
    withEnv({ CODETRACER_JS_MAX_STEP_LOCALS: "1" }, () =>
      expect(capturedAtReturn({ maxStepLocals: 2 })).toEqual(["a", "b"]),
    );
  });
});

describe("the recorder-version declaration", () => {
  for (const [what, source] of [
    ["ending in a newline", "var a = 1;\n"],
    ["without a final newline", "var a = 1;"],
    ["ending in a comment", "var a = 1;\n// trailing"],
    ["that is empty", ""],
  ] as const) {
    it(`is the last line of the output for a file ${what}`, () => {
      const { code } = inst(source);
      expect(code.endsWith("\n")).toBe(true);
      const lines = code.slice(0, -1).split("\n");
      const last = lines[lines.length - 1]!;
      expect(declaredRecorderVersion(last)).toBe(RECORDER_VERSION);
      // The declaration sits on a line of its own, after the code.
      expect(last.startsWith("/*!")).toBe(true);
      expect(declaredRecorderVersion(lines.slice(0, -1).join("\n"))).toBeNull();
    });
  }
});
