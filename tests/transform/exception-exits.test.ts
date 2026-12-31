/**
 * A call that an exception leaves records its exit.
 *
 * The replay derives every step's frame from the call and exit records
 * around it. A call an exception leaves used to record no exit, so the
 * handler that caught the exception, everything its callers ran afterwards
 * and every later call were attributed one frame deeper per unwound call,
 * for the rest of the trace: Step Over from a call that throws stopped in
 * the handler as if it were deeper, and Step Out returned to the wrong
 * frame. The instrumenter now runs each function body inside a `catch`
 * that reports the exit with `__ct.unwind` and rethrows (`guardBody` in
 * `packages/instrumenter/src/visitor.ts`).
 *
 * Each test checks the property on the real event stream and, as a
 * negative control, that the same predicate rejects that stream with its
 * unwind exits removed, which is the stream the recorder produced before
 * the fix. Each also checks that the exception really crossed the frames
 * it is about (vacuity guard).
 */

import { describe, it, expect } from "vitest";
import { transformSync } from "@swc/core";
import { instrument } from "@codetracer/instrumenter";
import {
  runLogged,
  framedSteps,
  firstStepOn,
  withoutUnwinds,
  type LoggedEvent,
} from "../helpers/frame-log";

/** The program the debugger's motion conformance suite records. */
const CAUGHT_TWO_FRAMES_BELOW = `function deepThrow(value) {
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
function phase() {
  const outcome = catchSite(9);
  after();
  return outcome;
}
`;

/** How many times each function was entered and exited, and how. */
function exits(events: LoggedEvent[], fn: string) {
  return {
    enters: events.filter((e) => e.kind === "enter" && e.fn === fn).length,
    rets: events.filter((e) => e.kind === "ret" && e.fn === fn).length,
    unwinds: events.filter((e) => e.kind === "unwind" && e.fn === fn).length,
  };
}

/** Whether every call has exactly one exit, and no exit has no call. */
function balanced(events: LoggedEvent[]): boolean {
  let depth = 0;
  for (const e of events) {
    if (e.kind === "enter") depth++;
    else if (e.kind === "ret" || e.kind === "unwind") {
      if (--depth < 0) return false;
    }
  }
  return depth === 0;
}

/**
 * The property for CAUGHT_TWO_FRAMES_BELOW: the handler's first step (line
 * 13) is in catchSite's frame, at catchSite's depth, and the call made
 * after catchSite returned is one level below phase, like catchSite.
 */
function handlerInCatcherFrame(events: LoggedEvent[]): void {
  const steps = framedSteps(events);
  // Line 9 is catchSite's first body step (line 8, the declaration, is a
  // module-level step).
  const catchDef = firstStepOn(steps, 9);
  const handler = firstStepOn(steps, 13);
  expect(handler.fn, "the handler runs in catchSite's frame").toBe("catchSite");
  expect(handler.depth, "the handler runs at catchSite's depth").toBe(
    catchDef.depth,
  );
  const afterDef = firstStepOn(steps, 17);
  expect(afterDef.fn).toBe("after");
  expect(afterDef.depth, "after() is a sibling of catchSite").toBe(
    catchDef.depth,
  );
  const phaseNext = firstStepOn(steps, 22);
  expect(phaseNext.fn).toBe("phase");
  expect(phaseNext.depth).toBe(catchDef.depth - 1);
}

describe("a call an exception leaves records its exit", () => {
  it("the handler of an exception thrown two frames below runs in the catching frame", () => {
    const log = runLogged(CAUGHT_TWO_FRAMES_BELOW, "phase()");
    // Vacuity guard: the exception really unwound two frames, and the
    // program's result is unchanged.
    expect(log.result).toBe("caught");
    expect(exits(log.events, "deepThrow")).toEqual({
      enters: 1,
      rets: 0,
      unwinds: 1,
    });
    expect(exits(log.events, "midPass")).toEqual({
      enters: 1,
      rets: 0,
      unwinds: 1,
    });
    expect(balanced(log.events)).toBe(true);
    handlerInCatcherFrame(log.events);
    // Both unwinds are recorded before the handler's first step.
    const handlerAt = log.events.findIndex(
      (e) => e.kind === "step" && e.line === 13,
    );
    const lastUnwind = log.events.findLastIndex((e) => e.kind === "unwind");
    expect(lastUnwind).toBeLessThan(handlerAt);
    // The exception reported is the one thrown.
    const unwound = log.events.filter((e) => e.kind === "unwind") as Array<{
      exception: unknown;
    }>;
    expect(unwound[0].exception).toBe(unwound[1].exception);
    expect((unwound[0].exception as Error).message).toBe("9");
  });

  it("negative control: the stream without unwind exits is rejected", () => {
    const log = runLogged(CAUGHT_TWO_FRAMES_BELOW, "phase()");
    expect(() => handlerInCatcherFrame(withoutUnwinds(log.events))).toThrow(
      /the handler runs in catchSite's frame/,
    );
    expect(balanced(withoutUnwinds(log.events))).toBe(false);
  });

  it("an exception that escapes to the top level closes every frame it leaves", () => {
    const program = `function c() {
  throw new TypeError("top");
}
function b() {
  c();
}
function a() {
  b();
}
`;
    const log = runLogged(program, "a()");
    // Vacuity guard: the exception escaped three frames, unchanged.
    expect(log.threw).toBe(true);
    expect(log.thrown).toBeInstanceOf(TypeError);
    expect((log.thrown as Error).message).toBe("top");
    for (const fn of ["a", "b", "c"]) {
      expect(exits(log.events, fn), fn).toEqual({
        enters: 1,
        rets: 0,
        unwinds: 1,
      });
    }
    // Innermost first, each carrying the exception that escaped.
    const unwinds = log.events.filter((e) => e.kind === "unwind") as Array<{
      fn: string;
      exception: unknown;
    }>;
    expect(unwinds.map((e) => e.fn)).toEqual(["c", "b", "a"]);
    for (const e of unwinds) expect(e.exception).toBe(log.thrown);
    expect(balanced(log.events)).toBe(true);
    expect(balanced(withoutUnwinds(log.events))).toBe(false);
  });

  it("a finally block runs in its own function's frame, and the handler in the caller's", () => {
    const program = `function g() {
  try {
    throw new Error("x");
  } finally {
    cleanup();
  }
}
function cleanup() {
  return 0;
}
function h() {
  try {
    g();
  } catch (e) {
    return "handled";
  }
}
`;
    const log = runLogged(program, "h()");
    expect(log.result).toBe("handled");
    expect(exits(log.events, "g")).toEqual({ enters: 1, rets: 0, unwinds: 1 });
    const check = (events: LoggedEvent[]) => {
      const steps = framedSteps(events);
      const gDef = firstStepOn(steps, 2);
      const fin = firstStepOn(steps, 5);
      expect(fin.fn, "the finally runs in g's frame").toBe("g");
      expect(fin.depth).toBe(gDef.depth);
      const handler = firstStepOn(steps, 15);
      expect(handler.fn, "the handler runs in h's frame").toBe("h");
      expect(handler.depth).toBe(gDef.depth - 1);
    };
    check(log.events);
    expect(() => check(withoutUnwinds(log.events))).toThrow(
      /the handler runs in h's frame/,
    );
  });

  it("a rethrown exception closes the rethrowing frame once", () => {
    const program = `function g() {
  try {
    throw new Error("first");
  } catch (e) {
    note(e);
    throw e;
  }
}
function note(e) {
  return e.message;
}
function h() {
  try {
    g();
  } catch (e) {
    return e.message;
  }
}
`;
    const log = runLogged(program, "h()");
    expect(log.result).toBe("first");
    expect(exits(log.events, "g")).toEqual({ enters: 1, rets: 0, unwinds: 1 });
    expect(exits(log.events, "note")).toEqual({
      enters: 1,
      rets: 1,
      unwinds: 0,
    });
    const steps = framedSteps(log.events);
    const gDef = firstStepOn(steps, 2);
    // g's own catch runs in g's frame, h's handler in h's.
    expect(firstStepOn(steps, 6)).toMatchObject({ fn: "g", depth: gDef.depth });
    expect(firstStepOn(steps, 16)).toMatchObject({
      fn: "h",
      depth: gDef.depth - 1,
    });
    expect(balanced(log.events)).toBe(true);
  });

  it("a finally that throws away a return closes the frame once, by the exception", () => {
    const program = `function g() {
  try {
    return 1;
  } finally {
    throw new Error("x");
  }
}
function h() {
  try {
    g();
  } catch (e) {
    return 3;
  }
}
`;
    const log = runLogged(program, "h()");
    expect(log.result).toBe(3);
    expect(exits(log.events, "g")).toEqual({ enters: 1, rets: 0, unwinds: 1 });
    expect(firstStepOn(framedSteps(log.events), 12).fn).toBe("h");
    expect(balanced(log.events)).toBe(true);
  });

  it("constructors, derived ones included, close their frame when they throw", () => {
    const program = `class Base {
  constructor() {
    throw new Error("base");
  }
}
class Derived extends Base {
  constructor() {
    const before = 1;
    super();
  }
}
function make() {
  try {
    new Derived();
  } catch (e) {
    return e.message;
  }
}
`;
    const log = runLogged(program, "make()");
    expect(log.result).toBe("base");
    // Both constructors were entered and unwound.
    expect(exits(log.events, "constructor")).toEqual({
      enters: 2,
      rets: 0,
      unwinds: 2,
    });
    const steps = framedSteps(log.events);
    const makeBody = firstStepOn(steps, 13);
    expect(firstStepOn(steps, 16)).toMatchObject({
      fn: "make",
      depth: makeBody.depth,
    });
    expect(balanced(log.events)).toBe(true);
  });

  it("an arrow function with an expression body closes its frame when it throws", () => {
    const program = `const boom = () => { throw new Error("b"); };
const viaArrow = () => boom();
function h() {
  try {
    viaArrow();
  } catch (e) {
    return "ok";
  }
}
`;
    const log = runLogged(program, "h()");
    expect(log.result).toBe("ok");
    expect(exits(log.events, "<arrow>")).toEqual({
      enters: 2,
      rets: 0,
      unwinds: 2,
    });
    expect(firstStepOn(framedSteps(log.events), 7).fn).toBe("h");
    expect(balanced(log.events)).toBe(true);
  });

  it("an async function closes its frame when it rejects after an await", async () => {
    const program = `async function g() {
  await null;
  throw new Error("late");
}
async function h() {
  try {
    await g();
  } catch (e) {
    return e.message;
  }
}
`;
    const log = runLogged(program, "h()");
    expect(await (log.result as Promise<string>)).toBe("late");
    expect(exits(log.events, "g")).toEqual({ enters: 1, rets: 0, unwinds: 1 });
    expect(exits(log.events, "h")).toEqual({ enters: 1, rets: 1, unwinds: 0 });
    // g's exit is recorded before h's handler step.
    const gExit = log.events.findIndex(
      (e) => e.kind === "unwind" && e.fn === "g",
    );
    const handler = log.events.findIndex(
      (e) => e.kind === "step" && e.line === 9,
    );
    expect(gExit).toBeGreaterThanOrEqual(0);
    expect(gExit).toBeLessThan(handler);
  });

  it("a generator closes its frame when it throws, and when an exception is thrown into it", () => {
    const program = `function* own() {
  yield 1;
  throw new Error("own");
}
function* thrownInto() {
  yield 1;
  yield 2;
}
function drive() {
  const out = [];
  try {
    for (const v of own()) out.push(v);
  } catch (e) {
    out.push(e.message);
  }
  const it = thrownInto();
  it.next();
  try {
    it.throw(new Error("into"));
  } catch (e) {
    out.push(e.message);
  }
  return out;
}
`;
    const log = runLogged(program, "drive()");
    expect(log.result).toEqual([1, "own", "into"]);
    expect(exits(log.events, "own")).toEqual({
      enters: 1,
      rets: 0,
      unwinds: 1,
    });
    expect(exits(log.events, "thrownInto")).toEqual({
      enters: 1,
      rets: 0,
      unwinds: 1,
    });
  });

  it("an async generator whose returned promise rejects records one exit, by the exception", async () => {
    const program = `async function* g() {
  return Promise.reject(new Error("r"));
}
async function* gWrapped() {
  try {
    return Promise.reject(new Error("w"));
  } finally {
    void 0;
  }
}
async function* gOk() {
  return Promise.resolve(5);
}
`;
    for (const [fn, message] of [
      ["g", "r"],
      ["gWrapped", "w"],
    ]) {
      const log = runLogged(program, `${fn}().next()`);
      await expect(log.result as Promise<unknown>).rejects.toThrow(message);
      expect(exits(log.events, fn), fn).toEqual({
        enters: 1,
        rets: 0,
        unwinds: 1,
      });
    }
    // A fulfilled returned promise reports its value, once.
    const ok = runLogged(program, "gOk().next()");
    expect(await (ok.result as Promise<unknown>)).toEqual({
      value: 5,
      done: true,
    });
    const rets = ok.events.filter((e) => e.kind === "ret" && e.fn === "gOk");
    expect(rets).toEqual([{ kind: "ret", fn: "gOk", value: 5 }]);
  });
});

describe("a runtime without unwind", () => {
  // A build plugin and the page's runtime package are installed
  // separately, so instrumented code can meet a runtime older than
  // `__ct.unwind`.
  it("gets the program's own exception, not a TypeError", () => {
    const { code } = instrument(
      'function f() {\n  throw new RangeError("own");\n}\n',
      { filename: "test.js" },
    );
    const oldCt = {
      step() {},
      enter() {},
      write(_id: number, v?: unknown) {
        return v;
      },
      ret(_id: number, v?: unknown) {
        return v;
      },
    };
    const own = new Function("__ct", `${code}\nreturn () => f();`)(oldCt);
    expect(own).toThrow(RangeError);
    expect(own).toThrow("own");
    // Control: the guard is there, and calls unwind where there is one.
    let unwound = 0;
    const newCt = {
      ...oldCt,
      unwind(_id: number, e: unknown) {
        unwound++;
        return e;
      },
    };
    const guarded = new Function("__ct", `${code}\nreturn () => f();`)(newCt);
    expect(guarded).toThrow("own");
    expect(unwound).toBe(1);
  });
});

describe("an iterator that throws when a return closes it", () => {
  // `return x` out of a for…of evaluates x, then calls the iterator's
  // return(); when that throws, the call is left by the exception.
  const ITERATOR = `function closing(log) {
  return {
    [Symbol.iterator]() { return this; },
    next() { return { value: 7, done: false }; },
    return() { log.push("closed"); throw new Error("close"); },
  };
}
`;

  it("leaves the call by the exception, with one exit", () => {
    const log = runLogged(
      `${ITERATOR}function first(it) {
  for (const x of it) return x;
}
`,
      "first(closing([]))",
    );
    expect(log.threw).toBe(true);
    expect((log.thrown as Error).message).toBe("close");
    expect(exits(log.events, "first")).toEqual({
      enters: 1,
      rets: 0,
      unwinds: 1,
    });
  });

  it("does not leave a return pending when the function catches it", () => {
    const log = runLogged(
      `${ITERATOR}function first(it) {
  let seen = 0;
  try {
    for (const x of it) return x;
  } catch (e) {
    seen = 1;
  }
  return seen + 1;
}
`,
      "first(closing([]))",
    );
    expect(log.result).toBe(2);
    const rets = log.events.filter((e) => e.kind === "ret" && e.fn === "first");
    expect(rets).toHaveLength(1);
    expect(rets[0]).toMatchObject({ value: 2 });
    expect(exits(log.events, "first").unwinds).toBe(0);
  });

  it("for await: leaves the call by the exception, with one exit", async () => {
    const log = runLogged(
      `function closingAsync(log) {
  return {
    [Symbol.asyncIterator]() { return this; },
    next() { return Promise.resolve({ value: 7, done: false }); },
    return() { log.push("closed"); throw new Error("close"); },
  };
}
async function first(it) {
  for await (const x of it) return x;
}
`,
      "first(closingAsync([]))",
    );
    await expect(log.result as Promise<unknown>).rejects.toThrow("close");
    expect(exits(log.events, "first")).toEqual({
      enters: 1,
      rets: 0,
      unwinds: 1,
    });
  });

  it("control: an iterator that closes quietly gives one return", () => {
    const log = runLogged(
      "function first(xs) {\n  for (const x of xs) return x;\n}\n",
      "first([7, 8])",
    );
    expect(log.result).toBe(7);
    expect(exits(log.events, "first")).toEqual({
      enters: 1,
      rets: 1,
      unwinds: 0,
    });
  });
});

describe("the value an async generator returns", () => {
  /** What `gen()`'s first result is, and that the call has one exit. */
  async function returned(body: string): Promise<unknown> {
    const log = runLogged(
      `async function* inner() {
  return 3;
}
async function* gen() {
  let a = Promise.resolve(0), b = 5, c = 0;
  return ${body};
}
`,
      "gen().next()",
    );
    const { value, done } = (await log.result) as {
      value: unknown;
      done: boolean;
    };
    expect(done).toBe(true);
    expect(exits(log.events, "gen")).toEqual({
      enters: 1,
      rets: 1,
      unwinds: 0,
    });
    // The return is reported with the awaited value, not with a promise
    // (the generator's own await would hide a promise in `value`).
    const ret = log.events.find((e) => e.kind === "ret" && e.fn === "gen");
    expect((ret as { value?: unknown }).value).toBe(value);
    return value;
  }

  it.each([
    ["a sequence", "a, b", 5],
    ["a logical expression", "a || b", 0],
    ["a conditional", "c ? b : a", 0],
    ["an assignment", "c = b", 5],
    ["a delegated generator", "yield* inner()", 3],
  ])("%s is awaited as a whole", async (_what, body, value) => {
    expect(await returned(body)).toBe(value);
  });
});

describe("a returned value is resolved as often as without the recorder", () => {
  // An async generator's `return` awaits its value, and an async function
  // resolves its promise with it; either reads the value's `then` once. In
  // an async generator the instrumenter settles the value before it reports
  // the return (a rejection is the call's one exit) and must not read
  // `then` again; in an async function it does not await, and a promise
  // that rejects after the body returned is a return of the call. Either
  // way a `then` getter runs exactly as often as in the program as written.
  // Each case gives `make` the counter its getter bumps.
  const CASES: [string, string][] = [
    ["a then getter that returns a non-function", "() => ({ get then() { c.n++; return 5; } })"],
    ["a then getter that returns a function", "() => ({ get then() { c.n++; return (r) => r(7); } })"],
    ["a then getter that throws on the second read", "() => ({ get then() { if (++c.n > 1) throw new Error('second'); return 5; } })"],
    ["a then getter that throws on the first read", "() => ({ get then() { c.n++; throw new Error('first'); } })"],
    ["a promise", "() => Promise.resolve(3)"],
    ["a rejected promise", "() => Promise.reject(new Error('rej'))"],
    ["a plain value", "() => 42"],
    ["a promise fulfilled with an object with a then getter", "() => Promise.resolve({ get then() { c.n++; return 5; } })"],
  ];
  // [kind, function, entry, whether a rejection is the call's exit]
  const KINDS: [string, string, string, boolean][] = [
    ["async generator", "async function* f() {\n  return make();\n}\n", "f().next()", true],
    ["async generator, return inside try…finally", "async function* f() {\n  try {\n    return make();\n  } finally {\n    void 0;\n  }\n}\n", "f().next()", true],
    ["async function", "async function f() {\n  return make();\n}\n", "f()", false],
  ];
  /** How `pending` settles, and how often the getter was read by then. */
  async function outcome(pending: unknown, c: { n: number }): Promise<string> {
    try {
      const r = await pending;
      const v =
        r !== null && typeof r === "object" && "done" in (r as object)
          ? (r as { value: unknown }).value
          : r;
      return `fulfilled ${typeof v} ${typeof v === "number" ? v : ""} reads ${c.n}`;
    } catch (e) {
      return `rejected ${(e as Error).message} reads ${c.n}`;
    }
  }
  for (const [kind, fn, entry, rejectionUnwinds] of KINDS) {
    it.each(CASES)(`${kind}: %s`, async (_what, make) => {
      const program = `const c = { n: 0 };\nconst make = ${make};\n${fn}`;
      const [plainPending, plainCounter] = new Function(
        `${program}\nreturn [${entry}, c];`,
      )() as [unknown, { n: number }];
      const expected = await outcome(plainPending, plainCounter);
      const log = runLogged(program, `[${entry}, c]`);
      const [pending, counter] = log.result as [unknown, { n: number }];
      expect(await outcome(pending, counter)).toBe(expected);
      // Exactly one exit; in an async generator it is the unwind when the
      // call rejected.
      const e = exits(log.events, "f");
      expect(e.enters).toBe(1);
      expect(e.rets + e.unwinds).toBe(1);
      expect(e.unwinds).toBe(
        rejectionUnwinds && expected.startsWith("rejected") ? 1 : 0,
      );
    });
  }

  it("the reviewer's case: a then getter that throws when read twice", async () => {
    const program = `let reads = 0;
const v = { get then() { reads++; if (reads > 1) throw new Error("then read twice"); return undefined; } };
async function* g() { return v; }
`;
    const log = runLogged(program, "[g().next(), () => reads]");
    const [pending, reads] = log.result as [Promise<{ done: boolean }>, () => number];
    expect((await pending).done).toBe(true);
    expect(reads()).toBe(1);
    expect(exits(log.events, "g")).toEqual({ enters: 1, rets: 1, unwinds: 0 });
  });

  it("uses Promise.resolve as the runtime found it, not one the program replaced", async () => {
    // The program replaces Promise.resolve with one that counts its calls.
    // As written it never calls it: a return's own await resolves without
    // it. Instrumented it must not call it either.
    const program = `const calls = { n: 0 };
const original = Promise.resolve;
Promise.resolve = function (v) { calls.n++; return original.call(Promise, v); };
async function* g() { return 9; }
`;
    const run = async (start: () => [Promise<{ value: unknown }>, { n: number }]) => {
      const original = Promise.resolve;
      try {
        const [pending, calls] = start();
        return [(await pending).value, calls.n];
      } finally {
        Promise.resolve = original;
      }
    };
    const expected = await run(
      () => new Function(`${program}\nreturn [g().next(), calls];`)(),
    );
    expect(expected).toEqual([9, 0]);
    expect(
      await run(() => runLogged(program, "[g().next(), calls]").result as [Promise<{ value: unknown }>, { n: number }]),
    ).toEqual(expected);
  });
});

describe("guarding a body keeps its declarations valid and meaning what they did", () => {
  it("a function declared again in a nested block, in sloppy code", () => {
    const program = `function g(again) {
  function f() { return 1; }
  if (again) { function f() { return 2; } }
  return f();
}
`;
    expect(runLogged(program, "[g(true), g(false)]").result).toEqual([2, 1]);
    // In strict code the nested function is the block's own.
    const strict = program.replace("{\n", '{\n  "use strict";\n');
    expect(runLogged(strict, "[g(true), g(false)]").result).toEqual([1, 1]);
  });

  it("a sloppy direct eval that declares a var of a function declaration's name", () => {
    const program = `function f() {
  function h() {
    return 1;
  }
  eval("var h = 2");
  return h;
}
`;
    // Control: the program as written gives 2.
    expect(new Function(`${program}\nreturn f();`)()).toBe(2);
    expect(runLogged(program, "f()").result).toBe(2);
    // `(eval)(…)` is a direct eval as well.
    const parenthesised = program.replace('eval("var h = 2")', '(eval)("var h = 2")');
    expect(new Function(`${parenthesised}\nreturn f();`)()).toBe(2);
    expect(runLogged(parenthesised, "f()").result).toBe(2);
  });

  it("a function declaration that shares a var's name", () => {
    const program = `function f() {
  var g = 1;
  function g() {
    return 2;
  }
  return typeof g;
}
`;
    expect(runLogged(program, "f()").result).toBe("number");
  });

  it("a function declaration declared twice, in strict code", () => {
    const program = `"use strict";
function f() {
  function a() {
    return 1;
  }
  const first = a();
  function a() {
    return 2;
  }
  return [first, a(), a.name];
}
`;
    expect(runLogged(program, "f()").result).toEqual([2, 2, "a"]);
  });

  it("a function declaration that shares a parameter's name, as `arguments` sees it", () => {
    const program = `function f(x) {
  function x() {
    return 1;
  }
  return [typeof x, typeof arguments[0]];
}
`;
    expect(runLogged(program, "f(5)").result).toEqual(["function", "function"]);
  });

  it("a function declaration that shares a var's name still sees the body's let, const and class", () => {
    const program = `function f() {
  const k = 3;
  let m = 4;
  class C {}
  function read() {
    return [k, m, typeof C];
  }
  var read;
  return read();
}
`;
    expect(runLogged(program, "f()").result).toEqual([3, 4, "function"]);
  });

  it("a nested TypeScript function with overload signatures stays valid and runs", () => {
    const program = `function outer(x: number | string) {
  function fmt(v: number): string;
  function fmt(v: string): string;
  function fmt(v: number | string): string {
    return typeof v === "number" ? "n:" + v : "s:" + v;
  }
  return fmt(x as never);
}
`;
    const instrumented = instrument(program, { filename: "overloads.ts" }).code;
    // Re-parsing and stripping types through SWC fails if any overload
    // signature was turned into a body-less FunctionExpression assignment.
    const js = transformSync(instrumented, {
      filename: "overloads.ts",
      jsc: {
        parser: { syntax: "typescript" },
        target: "es2022",
      },
    }).code;
    const noopCt = {
      step() {},
      enter() {},
      ret(_id: number, v?: unknown) {
        return v;
      },
      unwind(_id: number, e: unknown) {
        return e;
      },
      write() {},
    };
    const run = new Function("__ct", `${js}
return [outer(7), outer("hi")];`);
    expect(run(noopCt)).toEqual(["n:7", "s:hi"]);
  });
});
