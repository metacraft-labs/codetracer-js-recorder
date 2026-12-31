/**
 * Run an instrumented program against a `__ct` that logs, in order, every
 * step (with its source line and column), every call entry and every call
 * exit, and derive each step's frame the way the replay does: purely from
 * the call and exit records around it.
 *
 * Mock justification: the transform tests check what the instrumented code
 * itself reports, independently of the native recorder and the trace
 * writer, so `__ct` is a recording fake with the runtime's call surface.
 * The e2e tests (tests/e2e/exception-frames-recording.test.ts and
 * tests/e2e/loop-header-steps-recording.test.ts) check the
 * same properties against real recordings decoded by `ct-print`.
 */

import { expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";

/** `Promise.resolve` as this module found it, bound, as the runtimes take it. */
const promiseResolve: (value: unknown) => Promise<unknown> =
  Promise.resolve.bind(Promise);

/** One call to the runtime, in the order the program made it. */
export type LoggedEvent =
  | { kind: "step"; line: number; col: number }
  | { kind: "enter"; fn: string }
  | { kind: "ret"; fn: string; value?: unknown }
  | { kind: "unwind"; fn: string; exception: unknown };

/** A step with the frame the replay derives for it. */
export interface FramedStep {
  line: number;
  col: number;
  /** Open frames when the step ran: 1 inside a top-level function call. */
  depth: number;
  /** The function whose frame the step is attributed to. */
  fn: string;
}

export interface FrameLog {
  events: LoggedEvent[];
  /** What `entry` evaluated to (a promise is returned as it is). */
  result?: unknown;
  /** What `entry` threw, if it threw. */
  thrown?: unknown;
  /** Whether `entry` threw. */
  threw: boolean;
}

/**
 * Instrument `program` (as `test.js`), run it, then evaluate `entry`.
 * Steps at module level are logged like any other.
 */
export function runLogged(program: string, entry: string): FrameLog {
  const { code, manifestSlice } = instrument(program, { filename: "test.js" });
  const fnName = (id: number) => manifestSlice.functions[id]?.name ?? "?";
  const events: LoggedEvent[] = [];
  const __ct = {
    step(siteId: number) {
      const site = manifestSlice.sites[siteId];
      events.push({ kind: "step", line: site.line, col: site.col });
    },
    write(_siteId: number, value?: unknown) {
      return value;
    },
    enter(fnId: number) {
      events.push({ kind: "enter", fn: fnName(fnId) });
    },
    ret(fnId: number, value?: unknown) {
      events.push({ kind: "ret", fn: fnName(fnId), value });
      return value;
    },
    unwind(fnId: number, exception: unknown) {
      events.push({ kind: "unwind", fn: fnName(fnId), exception });
      return exception;
    },
    resolve: (value: unknown) => promiseResolve(value),
  };
  const run = new Function("__ct", `${code}\nreturn (() => ${entry});`);
  try {
    const result = (run(__ct) as () => unknown)();
    return { events, result, threw: false };
  } catch (thrown) {
    return { events, thrown, threw: true };
  }
}

/**
 * Each step with its frame, derived from the call (`enter`) and exit
 * (`ret`, `unwind`) records alone, as the replay derives it. The module's
 * own frame is depth 1 and its function `<module>`.
 */
export function framedSteps(events: LoggedEvent[]): FramedStep[] {
  const stack: string[] = [];
  const steps: FramedStep[] = [];
  for (const e of events) {
    if (e.kind === "enter") stack.push(e.fn);
    else if (e.kind === "ret" || e.kind === "unwind") stack.pop();
    else
      steps.push({
        line: e.line,
        col: e.col,
        depth: stack.length,
        fn: stack[stack.length - 1] ?? "<none>",
      });
  }
  return steps;
}

/** The first step on `line`, failing the test if there is none. */
export function firstStepOn(steps: FramedStep[], line: number): FramedStep {
  const step = steps.find((s) => s.line === line);
  expect(step, `a step on line ${line}`).toBeDefined();
  return step!;
}

/** The step lines, consecutive repeats of one line collapsed. */
export function lineVisits(steps: { line: number }[]): number[] {
  const out: number[] = [];
  for (const s of steps) {
    if (out[out.length - 1] !== s.line) out.push(s.line);
  }
  return out;
}

/** The events with every unwind exit removed: the stream before the fix. */
export function withoutUnwinds(events: LoggedEvent[]): LoggedEvent[] {
  return events.filter((e) => e.kind !== "unwind");
}

/**
 * Whether, between every two consecutive steps on `bodyLine`, there is a
 * step on `headerLine`: a line-granularity Step Over can then stop on each
 * iteration of a one-line body. Requires at least two body steps, so the
 * check is not vacuous.
 */
export function headerSeparatesIterations(
  steps: { line: number }[],
  headerLine: number,
  bodyLine: number,
): boolean {
  const body = steps
    .map((s, i) => ({ s, i }))
    .filter(({ s }) => s.line === bodyLine)
    .map(({ i }) => i);
  if (body.length < 2) return false;
  for (let k = 1; k < body.length; k++) {
    const between = steps.slice(body[k - 1] + 1, body[k]);
    if (!between.some((s) => s.line === headerLine)) return false;
  }
  return true;
}
