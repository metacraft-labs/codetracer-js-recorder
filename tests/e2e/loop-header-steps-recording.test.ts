/**
 * A loop's header is a step on every iteration, in a real recording.
 *
 * A debugger stops on a loop header each time round (V8 at a `for` loop's
 * update and condition, and at a `while` condition; Python's tracer on the
 * loop line). The header used to be a step only once, so the iterations of
 * a one-line body were consecutive steps on one line, which a
 * line-granularity Step Over takes as one line.
 *
 * The test records a program with the CLI and decodes it with `ct-print`;
 * the negative control removes the header steps the fix adds (those not at
 * the loop statement's own column) and shows that the same predicate
 * rejects the result.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { requireCtPrint, type CtFullBundle } from "../helpers/ct-print.js";
import { record, framedSteps, callsOf } from "../helpers/recorded-frames.js";

const PROGRAM = `function loops() {
  let total = 0;
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 2; col++) {
      total += row * col;
    }
  }
  let n = 2;
  while (n > 0) {
    n--;
  }
  for (const v of [1, 2]) {
    total += v;
  }
  return total;
}
loops();
`;

/** Whether a step on `header` separates every two steps on `body`. */
function headerSeparatesIterations(
  steps: { line: number }[],
  header: number,
  body: number,
): boolean {
  const at = steps
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.line === body)
    .map(({ i }) => i);
  if (at.length < 2) return false;
  for (let k = 1; k < at.length; k++) {
    if (!steps.slice(at[k - 1] + 1, at[k]).some((s) => s.line === header)) {
      return false;
    }
  }
  return true;
}

function lineVisits(steps: { line: number }[], from: number, to: number) {
  const out: number[] = [];
  for (const s of steps) {
    if (s.line < from || s.line > to) continue;
    if (out[out.length - 1] !== s.line) out.push(s.line);
  }
  return out;
}

/** Each loop's header line and the line of its one-line body. */
const HEADERS: [header: number, body: number][] = [
  [4, 5],
  [9, 10],
  [12, 13],
];

describe("loop headers in a recording", () => {
  let dir: string;
  let main: CtFullBundle;

  beforeAll(() => {
    requireCtPrint();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-e2e-loops-"));
    main = record(dir, "loops", PROGRAM);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("nested for loops, a while loop and a for…of loop step their headers between iterations", () => {
    const steps = framedSteps(main, callsOf(main));
    // Vacuity guard: the inner for body ran four times, the while and
    // for…of bodies twice.
    expect(steps.filter((s) => s.line === 5)).toHaveLength(4);
    expect(steps.filter((s) => s.line === 10)).toHaveLength(2);
    expect(steps.filter((s) => s.line === 13)).toHaveLength(2);
    for (const [header, body] of HEADERS) {
      expect(
        headerSeparatesIterations(steps, header, body),
        `line ${header} between the iterations of line ${body}`,
      ).toBe(true);
    }
    expect(lineVisits(steps, 2, 15)).toEqual([
      2, 3, 4, 5, 4, 5, 4, 3, 4, 5, 4, 5, 4, 3, 8, 9, 10, 9, 10, 9, 12, 13, 12,
      13, 15,
    ]);
    // The header steps are in the loop's own frame.
    for (const s of steps.filter((s) => [3, 4, 9, 12].includes(s.line))) {
      expect(s.fn).toBe("loops");
    }
  });

  it("a header step records the head's variables and marks the others not available", () => {
    const steps = main.events.filter(
      (e): e is Extract<typeof e, { kind: "step" }> => e.kind === "step",
    ) as unknown as {
      line: number;
      column?: number;
      vars: { varname: string; value: { kind: string; i?: number; r?: string } }[];
    }[];
    const at = (line: number, col: number) =>
      steps
        .filter((s) => s.line === line && s.column === col)
        .map((s) =>
          Object.fromEntries(
            s.vars.map((v) => [
              v.varname,
              v.value.kind === "Raw" ? v.value.r : v.value.i,
            ]),
          ),
        );
    const NA = "[not available]";
    const colOf = (line: number, text: string) =>
      PROGRAM.split("\n")[line - 1].indexOf(text) + 1;
    // A step's values are in the order of its site's names: the head's
    // first, then the others (one value record per step, in order).
    expect(
      steps
        .filter((s) => s.line === 4 && s.column === colOf(4, "col < 2"))
        .map((s) => s.vars.map((v) => v.varname)),
    ).toEqual(Array(6).fill(["col", "total", "row"]));
    // The inner test: `col` is current, `row` and `total` are not passed.
    expect(at(4, colOf(4, "col < 2"))).toEqual(
      [0, 1, 2, 0, 1, 2].map((col) => ({ col, row: NA, total: NA })),
    );
    // The while test assigns nothing: every local is not available.
    expect(at(9, colOf(9, "n > 0"))).toEqual(
      [0, 1, 2].map(() => ({ total: NA, n: NA })),
    );
    // The for…of binding.
    expect(at(12, colOf(12, "const v"))).toEqual(
      [1, 2].map((v) => ({ v, total: NA, n: NA })),
    );
  });

  it("negative control: the recording without the header steps is rejected", () => {
    const steps = framedSteps(main, callsOf(main));
    // The control tells the steps apart by column: without columns in the
    // recording it would drop every step on a header line and pass
    // whatever the recorder did.
    const onHeaders = steps.filter((s) =>
      HEADERS.some(([h]) => h === s.line),
    );
    expect(onHeaders.length).toBeGreaterThan(0);
    for (const s of onHeaders) expect(typeof s.column).toBe("number");
    expect(new Set(onHeaders.map((s) => s.column)).size).toBeGreaterThan(1);
    // Before the fix each header had one step, at the loop statement's
    // column; the steps the fix adds are at the test (the update when
    // there is no test) or the
    // iteration binding, all to its right.
    const stmtColumn = (line: number) =>
      Math.min(
        ...steps.filter((s) => s.line === line).map((s) => s.column ?? 0),
      );
    const headerLines = HEADERS.map(([h]) => h);
    const before = steps.filter(
      (s) => !headerLines.includes(s.line) || s.column === stmtColumn(s.line),
    );
    for (const [header, body] of HEADERS) {
      expect(headerSeparatesIterations(before, header, body)).toBe(false);
    }
  });
});
