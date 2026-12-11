/**
 * M37 — recording with step locals on never changes what a correct
 * program does.
 *
 * The per-step capture (`packages/instrumenter/src/scopes.ts`) names the
 * locals in scope at each step as plain identifier reads: `__ct.step(7,
 * [a, b])`.  An identifier resolves to the innermost binding of its name
 * at the step, and reading a `let`/`const`/`class` binding before its
 * declaration has executed throws a `ReferenceError`
 * (https://tc39.es/ecma262/#sec-declarative-environment-records-getbindingvalue-n-s).
 * So a capture that names a binding in its temporal dead zone makes a
 * correct program throw — only when it is recorded.
 *
 * Every program below runs cleanly as written.  Each test runs it twice
 * in a fresh V8 context: as written, and instrumented with step locals
 * on, against the real runtime (`createRuntime` from
 * `@codetracer/runtime`, the library the bundler plugins embed), and
 * requires the same output and the same outcome.  It then checks what
 * the steps recorded: a local whose declaration has not run is recorded
 * as uninitialised, never read; one whose declaration has run keeps its
 * value.
 *
 * The patterns, one program each, are the ones the analysis got wrong:
 *
 * * a `let` from an earlier `switch` clause, captured in a later clause
 *   that control entered directly (the clauses share one block);
 * * a block's own `let`/`const`/`class` shadowing a name the step
 *   captures — a parameter, an outer `let`, a `var`, a loop binder, a
 *   `catch` parameter, a module-level binding — at the steps before the
 *   block's declaration has run (the block binds the name from its
 *   first statement).
 *
 * The guard cases at the end (closures, default parameters) already ran
 * cleanly; they pin that the fix keeps them so.
 *
 * The same programs through the `record` CLI, the generated runner, the
 * native addon and the `.ct` container are in
 * `tests/e2e/step-locals-recording.test.ts`.
 */

import { describe, it, expect } from "vitest";
import * as vm from "node:vm";
import { instrument } from "@codetracer/instrumenter";
import type { SiteEntry } from "@codetracer/instrumenter";
import {
  createRuntime,
  EVENT_STEP,
  UNINITIALIZED_LOCAL,
} from "@codetracer/runtime";
import type { EncodedValue, EventBatch } from "@codetracer/runtime";

/** What a program did: its `console.log` lines and how it ended. */
interface Outcome {
  output: string[];
  /** `null` when the program completed; otherwise `"<name>: <message>"`. */
  error: string | null;
}

/** One executed step, with the values its locals were recorded with. */
interface RecordedStep {
  line: number;
  locals: Map<string, EncodedValue>;
}

/**
 * Run `code` as a script in a fresh V8 context.
 *
 * The context has its own globals, so nothing leaks between programs or
 * between the plain and the recorded run of one program.  A program
 * with asynchronous work stores its promise in `globalThis.done`, which
 * is awaited, so an asynchronous failure counts too.  (The script's
 * completion value cannot carry it: instrumentation appends the module
 * frame's `__ct.ret` after the program's last statement.)
 */
async function runScript(code: string, ct?: unknown): Promise<Outcome> {
  const output: string[] = [];
  const context = vm.createContext({
    console: {
      log: (...args: unknown[]) => output.push(args.map(String).join(" ")),
    },
    __ct: ct,
  });
  let error: string | null = null;
  try {
    vm.runInContext(code, context, { filename: "program.js" });
    await (context as { done?: unknown }).done;
  } catch (e) {
    // The error belongs to the context's realm, so `instanceof
    // ReferenceError` would be false here: compare by name and message.
    const err = e as { name?: unknown; message?: unknown };
    error = `${String(err?.name)}: ${String(err?.message)}`;
  }
  return { output, error };
}

/**
 * Instrument `source` with step locals on, run it against the real
 * runtime, and decode every step it recorded.
 */
async function record(
  source: string,
): Promise<{ outcome: Outcome; steps: RecordedStep[]; code: string }> {
  const { code, manifestSlice } = instrument(source, {
    filename: "program.js",
    stepLocals: true,
  });
  const steps: RecordedStep[] = [];
  const runtime = createRuntime({
    skipProcessHooks: true,
    // Decoded as each batch is flushed: the buffer may reuse its arrays.
    onFlush: (batch) => decodeSteps(batch, manifestSlice.sites, steps),
  });
  const outcome = await runScript(code, runtime);
  runtime.flush();
  return { outcome, steps, code };
}

/**
 * Pair each step event of `batch` with its site's capture list.
 *
 * The names come from the manifest and the values from the runtime, by
 * position — exactly how the native addon zips them — so a list and an
 * array of different lengths is a defect in itself.
 */
function decodeSteps(
  batch: EventBatch,
  sites: SiteEntry[],
  into: RecordedStep[],
): void {
  const valuesByEvent = new Map<number, EncodedValue[]>();
  for (const entry of batch.values) {
    if (entry.locals) valuesByEvent.set(entry.eventIndex, entry.locals);
  }
  for (let i = 0; i < batch.length; i++) {
    if (batch.eventKinds[i] !== EVENT_STEP) continue;
    const site = sites[batch.ids[i]];
    const names = site.vars ?? [];
    const values = valuesByEvent.get(i) ?? [];
    if (values.length !== names.length) {
      throw new Error(
        `step on line ${site.line} recorded ${values.length} values for ` +
          `${names.length} names (${names.join(", ")})`,
      );
    }
    into.push({
      line: site.line,
      locals: new Map(names.map((name, k) => [name, values[k]])),
    });
  }
}

/**
 * The locals recorded the `occurrence`-th time (0-based) the step on
 * `line` executed.  Throws when it did not execute that often, so a
 * mis-numbered line fails loudly instead of asserting on nothing.
 */
function localsAt(
  steps: RecordedStep[],
  line: number,
  occurrence = 0,
): Map<string, EncodedValue> {
  const hits = steps.filter((s) => s.line === line);
  if (hits.length <= occurrence) {
    throw new Error(
      `the step on line ${line} ran ${hits.length} time(s), not ${occurrence + 1}`,
    );
  }
  return hits[occurrence].locals;
}

/** A recorded value, in a form that reads well in a failed assertion. */
function shown(value: EncodedValue | undefined): string {
  return value === undefined ? "(not captured)" : JSON.stringify(value);
}

const UNINITIALIZED = JSON.stringify(UNINITIALIZED_LOCAL);
const int = (i: number) => JSON.stringify({ value: i, typeKind: "Int" });
const str = (s: string) => JSON.stringify({ value: s, typeKind: "String" });

/**
 * Run `source` plain and recorded, require the same outcome, and hand
 * back the recorded steps.  The plain run must complete: a program that
 * fails as written proves nothing about the recorder.
 */
async function expectSameBehaviour(source: string): Promise<RecordedStep[]> {
  const plain = await runScript(source);
  expect(plain.error, "the program must run cleanly as written").toBeNull();
  const recorded = await record(source);
  expect(recorded.outcome).toEqual(plain);
  return recorded.steps;
}

// =============================================
// `switch` clauses share one block
// =============================================
describe("test_step_locals_switch_clauses", () => {
  // Line numbers are the source lines of the program (1-based).
  const SWITCH_LET = `"use strict";
function pick(k) {
  switch (k) {
    case 0:
      let label = "zero";
      console.log(label);
    case 1:
      console.log("one");
      return k;
  }
}
console.log(pick(0), pick(1));
`;

  it("runs a let from an earlier clause, entered past it, without throwing", async () => {
    // `pick(1)` jumps straight to `case 1`: `label` is bound in the
    // whole switch body but its declaration never ran.  The step on
    // line 8 used to name it and throw.
    await expectSameBehaviour(SWITCH_LET);
  });

  it("reads the let on fall-through and records it uninitialised otherwise", async () => {
    const steps = await expectSameBehaviour(SWITCH_LET);
    // pick(0) falls through from `case 0`, where `label` was assigned.
    expect(shown(localsAt(steps, 8, 0).get("label"))).toBe(str("zero"));
    // pick(1) entered at `case 1`: never read, recorded uninitialised.
    expect(shown(localsAt(steps, 8, 1).get("label"))).toBe(UNINITIALIZED);
  });

  it("keeps each clause's let apart when several are pending", async () => {
    // Entering at `case 1` initialises `b` but not `a`; one
    // uninitialised local must not cost another its value.
    const steps = await expectSameBehaviour(`"use strict";
function f(k) {
  switch (k) {
    case 0:
      let a = 1;
    case 1:
      let b = 2;
    default:
      console.log("tail");
  }
}
f(0);
f(1);
f(2);
`);
    const viaZero = localsAt(steps, 9, 0);
    expect([shown(viaZero.get("a")), shown(viaZero.get("b"))]).toEqual([
      int(1),
      int(2),
    ]);
    const viaOne = localsAt(steps, 9, 1);
    expect([shown(viaOne.get("a")), shown(viaOne.get("b"))]).toEqual([
      UNINITIALIZED,
      int(2),
    ]);
    const viaDefault = localsAt(steps, 9, 2);
    expect([shown(viaDefault.get("a")), shown(viaDefault.get("b"))]).toEqual([
      UNINITIALIZED,
      UNINITIALIZED,
    ]);
  });

  it("lets the program meet its own temporal dead zone where it would", async () => {
    // The program probes `a` itself and catches the ReferenceError
    // `typeof` throws in the dead zone.  A capture that threw first
    // would skip the "probe" line, so the outputs would differ.
    await expectSameBehaviour(`"use strict";
function f(k) {
  switch (k) {
    case 0:
      let a = 1;
    case 1:
      console.log("probe");
      try {
        return typeof a;
      } catch (e) {
        return e.name;
      }
  }
}
console.log(f(0), f(1));
`);
  });

  it("does not capture an outer name a clause's class shadows", async () => {
    // `Kind` names the switch body's class in every clause, so the
    // outer `let Kind` is unreachable there; the class itself, like any
    // class declaration, is not captured.
    const steps = await expectSameBehaviour(`"use strict";
function g(k) {
  let Kind = "outer";
  switch (k) {
    case "a":
      class Kind {}
      return typeof Kind;
    default:
      console.log("default");
  }
  return Kind;
}
console.log(g("a"), g("b"));
`);
    expect(localsAt(steps, 6).has("Kind")).toBe(false);
    expect(localsAt(steps, 9).has("Kind")).toBe(false);
    // Past the switch, `Kind` is the outer let again.
    expect(shown(localsAt(steps, 11).get("Kind"))).toBe(str("outer"));
  });

  it("reads switch clauses' lets around await and yield", async () => {
    // Entered directly at `case 1`, `x` and `y` are uninitialised
    // there. The guarded read of such a local is a nested function, so
    // it must work inside async functions and generators alike.
    await expectSameBehaviour(`"use strict";
async function a(k) {
  switch (k) {
    case 0:
      let x = await Promise.resolve(1);
    case 1:
      await null;
      return typeof k;
  }
}
function* g(k) {
  switch (k) {
    case 0:
      let y = 1;
    case 1:
      yield "step";
      return k;
  }
}
async function main() {
  console.log(await a(0), await a(1));
  console.log([...g(0)].join(","), [...g(1)].join(","));
}
globalThis.done = main();
`);
  });
});

// =============================================
// A block's declarations shadow from its first statement
// =============================================
describe("test_step_locals_block_shadowing", () => {
  it("records a parameter shadowed by a later block let as uninitialised", async () => {
    const steps = await expectSameBehaviour(`"use strict";
function f(x) {
  if (x) {
    console.log("enter");
    let x = 2;
    return x;
  }
}
console.log(f(1));
`);
    // Line 4: `x` is the block's own, not yet initialised.
    expect(shown(localsAt(steps, 4).get("x"))).toBe(UNINITIALIZED);
    // Line 6: past the declaration, the block's `x`.
    expect(shown(localsAt(steps, 6).get("x"))).toBe(int(2));
    // Line 3: before the block, the parameter.
    expect(shown(localsAt(steps, 3).get("x"))).toBe(int(1));
  });

  it("shadows an outer let with a block const", async () => {
    const steps = await expectSameBehaviour(`"use strict";
function f() {
  let v = 1;
  {
    console.log("block");
    const v = 2;
    console.log(v);
  }
  return v;
}
console.log(f());
`);
    expect(shown(localsAt(steps, 5).get("v"))).toBe(UNINITIALIZED);
    expect(shown(localsAt(steps, 7).get("v"))).toBe(int(2));
    expect(shown(localsAt(steps, 9).get("v"))).toBe(int(1));
  });

  it("shadows a var with a block let", async () => {
    await expectSameBehaviour(`"use strict";
function f() {
  var total = 1;
  {
    console.log("block");
    let total = 2;
    console.log(total);
  }
  return total;
}
console.log(f());
`);
  });

  it("does not capture an outer name a block's class shadows", async () => {
    const steps = await expectSameBehaviour(`"use strict";
function f() {
  let Shape = 1;
  {
    console.log("before class");
    class Shape {}
    console.log(typeof Shape);
  }
  return Shape;
}
console.log(f());
`);
    // Inside the block `Shape` is the class — in its dead zone on line 5,
    // and a class (never captured) on line 7.
    expect(localsAt(steps, 5).has("Shape")).toBe(false);
    expect(localsAt(steps, 7).has("Shape")).toBe(false);
    expect(shown(localsAt(steps, 9).get("Shape"))).toBe(int(1));
  });

  it("does not capture a parameter a block's function shadows", async () => {
    // No dead zone here — a block's function is initialised on entry —
    // but `x` names that function inside the block, not the parameter.
    const steps = await expectSameBehaviour(`"use strict";
function f(x) {
  {
    console.log(typeof x);
    function x() {}
  }
  return x;
}
console.log(f(5));
`);
    expect(localsAt(steps, 4).has("x")).toBe(false);
    expect(shown(localsAt(steps, 7).get("x"))).toBe(int(5));
  });

  it("shadows a for-loop binder with the body's own let", async () => {
    const steps = await expectSameBehaviour(`"use strict";
function f() {
  for (let i = 0; i < 2; i++) {
    console.log("iteration");
    let i = 10;
    console.log(i);
  }
}
f();
`);
    expect(shown(localsAt(steps, 4, 1).get("i"))).toBe(UNINITIALIZED);
    expect(shown(localsAt(steps, 6, 1).get("i"))).toBe(int(10));
  });

  it("shadows a catch parameter with a nested block's let", async () => {
    await expectSameBehaviour(`"use strict";
function f() {
  try {
    throw new Error("boom");
  } catch (e) {
    {
      console.log("caught");
      let e = 3;
      console.log(e);
    }
    return e.message;
  }
}
console.log(f());
`);
  });

  it("shadows a module-level let in a top-level block", async () => {
    await expectSameBehaviour(`"use strict";
let total = 5;
{
  console.log("module block");
  let total = 6;
  console.log(total);
}
console.log(total);
`);
  });

  it("keeps a let holding undefined apart from an uninitialised one", async () => {
    // A hole in the locals array means "not read"; `undefined` is a
    // value.  Conflating the two would record a declared-but-unassigned
    // `let` as uninitialised.
    const steps = await expectSameBehaviour(`"use strict";
function f() {
  let u;
  {
    console.log("block");
    let u = 1;
  }
  return u;
}
console.log(f());
`);
    expect(shown(localsAt(steps, 5).get("u"))).toBe(UNINITIALIZED);
    expect(shown(localsAt(steps, 8).get("u"))).toBe(
      JSON.stringify({ value: null, typeKind: "None" }),
    );
  });
});

// =============================================
// Guards: shapes that already ran cleanly
// =============================================
describe("test_step_locals_guards", () => {
  it("never captures an enclosing frame's binding in a closure", async () => {
    // A closure called before an outer `let` it uses is initialised:
    // the closure's steps name only its own locals, so only the
    // program's own read meets the dead zone.
    await expectSameBehaviour(`"use strict";
function outer() {
  const read = () => {
    const own = 1;
    return own + later;
  };
  let result;
  try {
    result = read();
  } catch (e) {
    result = e.name;
  }
  let later = 2;
  return result + " " + read();
}
console.log(outer());
`);
  });

  it("runs closures in default parameters before later parameters exist", async () => {
    await expectSameBehaviour(`"use strict";
function f(a = (() => { const t = 1; return t; })(), b = a + 1) {
  return a + b;
}
console.log(f());
`);
  });
});
