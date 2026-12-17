/**
 * A call an exception leaves closes its frame, in a real recording.
 *
 * The replay derives each step's frame purely from the call records around
 * it, and the debugger's motions depend on it: Step Over and Reverse Step
 * Over never stop deeper than where they started, and Step Out returns
 * exactly one frame. A call an exception left used to record no exit, so it
 * stayed open to the end of the trace, and the handler that caught the
 * exception, and everything after it, were attributed one frame deeper per
 * unwound call.
 *
 * These tests record programs with the CLI and decode them with
 * `ct-print`. The frames are derived from the call records, so the negative
 * control can rebuild the recording as it was before the fix (the unwound
 * calls left open to the end of the trace) and show that the same
 * predicate rejects it.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { requireCtPrint, type CtFullBundle } from "../helpers/ct-print.js";
import {
  record,
  framedSteps,
  callsOf,
  leftOpen,
  firstStepOn,
  type CallExit,
  type FramedStep,
  type Step,
} from "../helpers/recorded-frames.js";

const PROGRAM = `function deepThrow(value) {
  throw new Error(String(value));
}
function midPass(value) {
  deepThrow(value);
  return value;
}
function catchSite(value) {
  try {
    midPass(value);
    return "no error";
  } catch (error) {
    return "caught";
  }
}
function after() {
  return 1;
}
function loops() {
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
  return total;
}
function main() {
  const outcome = catchSite(9);
  after();
  loops();
  console.log(outcome);
}
main();
`;

const UNCAUGHT = `function c() {
  throw new TypeError("escapes");
}
function b() {
  c();
}
function a() {
  b();
}
a();
`;

/**
 * The exception property: the handler's first step (line 13) is in
 * catchSite's frame at catchSite's depth, and after() and loops(), called
 * after catchSite returned, are catchSite's siblings.
 */
function handlerInCatcherFrame(steps: FramedStep[]): void {
  const catchSiteBody = firstStepOn(steps, 9);
  expect(catchSiteBody.fn).toBe("catchSite");
  const handler = firstStepOn(steps, 13);
  expect(handler.fn, "the handler runs in catchSite's frame").toBe("catchSite");
  expect(handler.depth, "the handler runs at catchSite's depth").toBe(
    catchSiteBody.depth,
  );
  expect(firstStepOn(steps, 17)).toMatchObject({
    fn: "after",
    depth: catchSiteBody.depth,
  });
  expect(firstStepOn(steps, 20)).toMatchObject({
    fn: "loops",
    depth: catchSiteBody.depth,
  });
  expect(firstStepOn(steps, 34)).toMatchObject({
    fn: "main",
    depth: catchSiteBody.depth - 1,
  });
}

describe("a call an exception leaves, in a recording", () => {
  let dir: string;
  let main: CtFullBundle;
  let uncaught: CtFullBundle;

  beforeAll(() => {
    requireCtPrint();
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-e2e-frames-"));
    main = record(dir, "frames", PROGRAM);
    uncaught = record(dir, "uncaught", UNCAUGHT);
  });

  afterAll(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("the derived frames agree with ct-print's own", () => {
    const steps = framedSteps(main, callsOf(main));
    const printed = new Map(
      main.events
        .filter((e): e is Step => e.kind === "step")
        .map((s) => [s.step_index, s.depth]),
    );
    for (const s of steps) {
      expect(printed.get(s.index), `step ${s.index}`).toBe(s.depth);
    }
  });

  it("a caught exception closes the frames it unwound before the handler runs", () => {
    // Vacuity guard: the exception really passed through deepThrow and
    // midPass, whose exits carry it.
    const exits = main.events.filter(
      (e): e is CallExit => e.kind === "call_exit",
    );
    for (const fn of ["deepThrow", "midPass"]) {
      const exit = exits.filter((e) => e.function === fn);
      expect(exit, fn).toHaveLength(1);
      expect(
        (exit[0] as { exception?: unknown }).exception,
        `${fn} exits by the exception`,
      ).toBeDefined();
    }
    handlerInCatcherFrame(framedSteps(main, callsOf(main)));
  });

  it("negative control: the recording with the unwound calls left open is rejected", () => {
    expect(() =>
      handlerInCatcherFrame(
        framedSteps(main, leftOpen(main, ["deepThrow", "midPass"])),
      ),
    ).toThrow(/the handler runs in catchSite's frame/);
  });

  it("an uncaught exception closes every frame it leaves, by the exception", () => {
    const calls = callsOf(uncaught);
    const exits = uncaught.events.filter(
      (e): e is CallExit => e.kind === "call_exit",
    );
    for (const fn of ["a", "b", "c"]) {
      expect(
        calls.filter((c) => c.function === fn),
        fn,
      ).toHaveLength(1);
      const exit = exits.filter((e) => e.function === fn);
      expect(exit, fn).toHaveLength(1);
      expect(
        String(JSON.stringify((exit[0] as { exception?: unknown }).exception)),
        `${fn} exits by the exception`,
      ).toContain("escapes");
    }
  });
});
