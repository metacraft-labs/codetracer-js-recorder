/**
 * A loop's header is a step on every iteration.
 *
 * A debugger stops on a loop header each time round: V8 pauses at a `for`
 * loop's update and condition on every iteration, and at a `while` or
 * `do…while` condition, as Python's tracer reports the loop line. The
 * instrumenter used to step a loop's header only once, before the loop, so
 * the iterations of a one-line body were consecutive steps on one line,
 * which a line-granularity Step Over takes as one line: it could not step
 * from one iteration to the next. `withHeaderStep` and `mkHeaderStepCall`
 * in `packages/instrumenter/src/visitor.ts` add the steps.
 *
 * Each test checks that the body really iterates at least twice (vacuity
 * guard), that a header step separates every two iterations, and, as a
 * negative control, that the same predicate rejects the stream without the
 * header steps added for the loop's test, update or iteration head, which
 * is the stream the recorder produced before the fix.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import {
  runLogged,
  framedSteps,
  lineVisits,
  headerSeparatesIterations,
  type FramedStep,
  type LoggedEvent,
} from "../helpers/frame-log";

/** The steps inside function calls: the module's own steps left out. */
function stepsInFunctions(events: LoggedEvent[]): FramedStep[] {
  return framedSteps(events).filter((s) => s.fn !== "<module>");
}

/**
 * The steps without those a loop header adds: the steps on `headerLine`
 * other than the statement step at the loop's own column `stmtCol`.
 */
function withoutHeaderSteps(
  steps: FramedStep[],
  headerLine: number,
  stmtCol: number,
): FramedStep[] {
  return steps.filter((s) => s.line !== headerLine || s.col === stmtCol);
}

describe("loop headers are stepped on every iteration", () => {
  it("nested for loops step their headers between iterations", () => {
    const program = `function loops() {
  let total = 0;
  for (let row = 0; row < 2; row++) {
    for (let col = 0; col < 2; col++) {
      total += row * col;
    }
  }
  return total;
}
`;
    const log = runLogged(program, "loops()");
    expect(log.result).toBe(1);
    const steps = stepsInFunctions(log.events);
    // Vacuity guard: the inner body ran four times.
    expect(steps.filter((s) => s.line === 5)).toHaveLength(4);
    expect(headerSeparatesIterations(steps, 4, 5)).toBe(true);
    // Line by line, as a line-granularity Step Over sees it.
    expect(lineVisits(steps)).toEqual([
      2, 3, 4, 5, 4, 5, 4, 3, 4, 5, 4, 5, 4, 3, 8,
    ]);
    // Column by column on the inner header: the statement, then the test
    // once per round (the update is not a step of its own when the loop
    // has a test).
    const inner = steps.filter((s) => s.line === 4).map((s) => s.col);
    const forCol = 4; // `for`, 0-based columns as the manifest records them
    const testCol = program.split("\n")[3].indexOf("col < 2");
    // The inner loop runs once per outer round.
    expect(inner).toEqual([
      ...[forCol, testCol, testCol, testCol],
      ...[forCol, testCol, testCol, testCol],
    ]);
    // Header steps are in the loop's own frame.
    expect(new Set(steps.filter((s) => s.line === 4).map((s) => s.fn))).toEqual(
      new Set(["loops"]),
    );
    // Negative control: without the header steps the iterations run
    // together.
    const before = withoutHeaderSteps(steps, 4, forCol);
    expect(headerSeparatesIterations(before, 4, 5)).toBe(false);
    expect(lineVisits(before)).toContain(5);
    expect(lineVisits(withoutHeaderSteps(before, 3, 2))).toEqual([
      2, 3, 4, 5, 4, 5, 8,
    ]);
  });

  it("the condition of a for loop that never runs is still a step", () => {
    const program = `function never() {
  let total = 0;
  for (let k = 0; k < 0; k++) {
    total += 100;
  }
  return total;
}
`;
    const steps = stepsInFunctions(runLogged(program, "never()").events);
    expect(lineVisits(steps)).toEqual([2, 3, 6]);
    expect(steps.filter((s) => s.line === 3)).toHaveLength(2);
  });

  it("a while loop steps its condition between iterations", () => {
    const program = `function countdown() {
  let n = 3;
  while (n > 0) {
    n--;
  }
  return n;
}
`;
    const log = runLogged(program, "countdown()");
    expect(log.result).toBe(0);
    const steps = stepsInFunctions(log.events);
    expect(steps.filter((s) => s.line === 4)).toHaveLength(3);
    expect(headerSeparatesIterations(steps, 3, 4)).toBe(true);
    expect(lineVisits(steps)).toEqual([2, 3, 4, 3, 4, 3, 4, 3, 6]);
    expect(
      headerSeparatesIterations(withoutHeaderSteps(steps, 3, 2), 3, 4),
    ).toBe(false);
  });

  it("a do…while loop steps its condition between iterations", () => {
    const program = `function twice() {
  let n = 0;
  do {
    n++;
  } while (n < 2);
  return n;
}
`;
    const log = runLogged(program, "twice()");
    expect(log.result).toBe(2);
    const steps = stepsInFunctions(log.events);
    expect(steps.filter((s) => s.line === 4)).toHaveLength(2);
    expect(headerSeparatesIterations(steps, 5, 4)).toBe(true);
    expect(lineVisits(steps)).toEqual([2, 3, 4, 5, 4, 5, 6]);
    // Before the fix line 5 had no step at all.
    expect(
      headerSeparatesIterations(
        steps.filter((s) => s.line !== 5),
        5,
        4,
      ),
    ).toBe(false);
  });

  it("for…of and for…in step their iteration head between iterations", () => {
    const program = `function heads() {
  const out = [];
  for (const v of [1, 2]) {
    out.push(v);
  }
  for (const k in { a: 1, b: 2 }) {
    out.push(k);
  }
  return out;
}
`;
    const log = runLogged(program, "heads()");
    expect(log.result).toEqual([1, 2, "a", "b"]);
    const steps = stepsInFunctions(log.events);
    expect(steps.filter((s) => s.line === 4)).toHaveLength(2);
    expect(steps.filter((s) => s.line === 7)).toHaveLength(2);
    expect(headerSeparatesIterations(steps, 3, 4)).toBe(true);
    expect(headerSeparatesIterations(steps, 6, 7)).toBe(true);
    expect(lineVisits(steps)).toEqual([2, 3, 4, 3, 4, 6, 7, 6, 7, 9]);
    expect(
      headerSeparatesIterations(withoutHeaderSteps(steps, 3, 2), 3, 4),
    ).toBe(false);
    expect(
      headerSeparatesIterations(withoutHeaderSteps(steps, 6, 2), 6, 7),
    ).toBe(false);
  });

  it("continue and break keep the header steps where the loop evaluates them", () => {
    const program = `function skip() {
  let total = 0;
  for (let i = 0; i < 5; i++) {
    if (i === 1) continue;
    if (i === 3) break;
    total += i;
  }
  return total;
}
`;
    const log = runLogged(program, "skip()");
    expect(log.result).toBe(2);
    expect(lineVisits(stepsInFunctions(log.events))).toEqual([
      2, 3, 4, 5, 6, 3, 4, 3, 4, 5, 6, 3, 4, 5, 8,
    ]);
  });

  it("a header step captures the loop's own bindings", () => {
    const program = `function f() {
  let total = 0;
  for (let i = 0; i < 2; i++) {
    total += i;
  }
  return total;
}
`;
    const { manifestSlice } = instrument(program, { filename: "test.js" });
    const header = manifestSlice.sites
      .filter((s) => s.kind === "step" && s.line === 3)
      .sort((a, b) => a.col - b.col);
    // The statement step sees `total`; the test lists `i`, whose value
    // it passes, then `total`, which it records as not available.
    expect(header.map((s) => (s as { vars?: string[] }).vars ?? [])).toEqual([
      ["total"],
      ["i", "total"],
    ]);
  });
});
