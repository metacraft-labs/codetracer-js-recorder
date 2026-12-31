/**
 * Loop-header steps keep the program's behaviour, in the loop shapes where
 * adding a step could change it.
 *
 * A header step names the locals visible in the loop head, evaluates the
 * loop's test or update inside a sequence, and, for `for…of` and `for…in`,
 * runs at the start of every iteration. Each case below runs the program as
 * written and instrumented, and requires the same result and the same
 * observable side effects (reads, calls, closures). Where the loop iterates
 * at least twice, it also requires a header step between iterations, with a
 * vacuity guard on the number of iterations.
 *
 * Mock justification: as in loop-header-steps.test.ts, `__ct` is the
 * recording fake of tests/helpers/frame-log.ts; the real recording is
 * checked in tests/e2e/loop-header-steps-recording.test.ts.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import {
  runLogged,
  framedSteps,
  headerSeparatesIterations,
  type FramedStep,
  type LoggedEvent,
} from "../helpers/frame-log";

/** The steps inside function calls: the module's own steps left out. */
function stepsInFunctions(events: LoggedEvent[]): FramedStep[] {
  return framedSteps(events).filter((s) => s.fn !== "<module>");
}

/** `program` as written, without instrumentation, then `entry`. */
function runPlain(program: string, entry: string): unknown {
  return new Function(`${program}\nreturn (() => ${entry});`)()();
}

/** Run as written and instrumented; both must agree and not throw. */
function same(program: string, entry: string) {
  const want = runPlain(program, entry);
  const log = runLogged(program, entry);
  if (log.threw) throw log.thrown;
  expect(log.result).toEqual(want);
  return { want, log, steps: stepsInFunctions(log.events) };
}

describe("a for…of or for…in body may redeclare a local the header step names", () => {
  // The header step stands before the body's block, not inside it: inside,
  // a `let`/`const` of the body that shadows a name of the head is in its
  // temporal dead zone when the step reads it, and the step throws.
  const cases: [string, string][] = [
    [
      "an outer let",
      `function f() {
  let y = 1;
  const out = [];
  for (const x of [1, 2]) {
    const y = x * 10;
    out.push(y);
  }
  return [out, y];
}`,
    ],
    [
      "a parameter",
      `function f(y) {
  const out = [];
  for (const x of [1, 2]) {
    let y = x + 1;
    out.push(y);
  }
  return [out, y];
}`,
    ],
    [
      "a var",
      `function f() {
  var y = 5;
  const out = [];
  for (const k in { a: 1, b: 2 }) {
    const y = k + "!";
    out.push(y);
  }
  return [out, y];
}`,
    ],
    [
      "the loop's own binding",
      `function f() {
  const out = [];
  for (const x of [1, 2]) {
    const x = 7;
    out.push(x);
  }
  return out;
}`,
    ],
    [
      "a class in the body",
      `function f() {
  const out = [];
  for (let C of [1, 2]) {
    class C {}
    out.push(typeof C);
  }
  return out;
}`,
    ],
  ];
  for (const [what, program] of cases) {
    it(what, () => {
      const { steps } = same(program, "f(3)");
      const headerLine = program
        .split("\n")
        .findIndex((l) => /for \(/.test(l));
      expect(headerSeparatesIterations(steps, headerLine + 1, headerLine + 3)).toBe(
        true,
      );
    });
  }
});

describe("labelled continue and break", () => {
  it("continue to an outer for loop steps its update and test", () => {
    const program = `function f() {
  let t = 0;
  outer: for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (j === 1) continue outer;
      t += i;
    }
  }
  return t;
}`;
    const { steps } = same(program, "f()");
    // Vacuity guard: the inner body ran once per outer round.
    expect(steps.filter((s) => s.line === 6)).toHaveLength(3);
    expect(headerSeparatesIterations(steps, 3, 6)).toBe(true);
  });

  it("continue to an outer for…of steps its iteration head", () => {
    const program = `function f() {
  const out = [];
  outer: for (const r of [0, 1, 2]) {
    for (const c of [0, 1]) {
      if (c === 1) continue outer;
      out.push(r);
    }
  }
  return out;
}`;
    const { steps } = same(program, "f()");
    expect(steps.filter((s) => s.line === 6)).toHaveLength(3);
    expect(headerSeparatesIterations(steps, 3, 6)).toBe(true);
  });

  it("continue in a do…while steps its condition", () => {
    const program = `function f() {
  let n = 0, t = 0;
  do {
    if (++n === 2) continue;
    t += n;
  } while (n < 3);
  return t;
}`;
    const { steps } = same(program, "f()");
    // Vacuity guard: three rounds, by the `if` step (the `continue` is a
    // step on the same line).
    const rounds = steps.filter((s) => s.line !== 4 || s.col === 4);
    expect(rounds.filter((s) => s.line === 4)).toHaveLength(3);
    expect(headerSeparatesIterations(rounds, 6, 4)).toBe(true);
  });
});

describe("a header without a test or an update", () => {
  it("for (;;) is a step between iterations", () => {
    const program = `function f() {
  let n = 0;
  for (;;) {
    if (++n > 2) break;
  }
  return n;
}`;
    const { steps } = same(program, "f()");
    const rounds = steps.filter((s) => s.line !== 4 || s.col === 4);
    expect(rounds.filter((s) => s.line === 4)).toHaveLength(3);
    expect(headerSeparatesIterations(rounds, 3, 4)).toBe(true);
  });

  it("for (;;) on one line stops at the header between iterations", () => {
    const program = `function f() {
  let n = 0;
  for (;;) if (++n > 2) break;
  return n;
}`;
    const { steps } = same(program, "f()");
    const line3 = steps.filter((s) => s.line === 3).map((s) => s.col);
    const forCol = 2;
    const ifCol = program.split("\n")[2].indexOf("if");
    // Vacuity guard: the body ran three times.
    expect(line3.filter((c) => c === ifCol)).toHaveLength(3);
    // Every body step is preceded by a header step.
    line3.forEach((c, k) => {
      if (c === ifCol) expect(line3[k - 1]).toBe(forCol);
    });
  });

  it("for (; test;) and for (;; update) step what they have", () => {
    const program = `function f() {
  let n = 0, m = 0;
  for (; n < 2;) {
    n++;
  }
  for (;; m++) {
    if (m > 1) break;
  }
  return [n, m];
}`;
    const { steps } = same(program, "f()");
    expect(steps.filter((s) => s.line === 4)).toHaveLength(2);
    expect(headerSeparatesIterations(steps, 3, 4)).toBe(true);
    const rounds = steps.filter((s) => s.line !== 7 || s.col === 4);
    expect(rounds.filter((s) => s.line === 7)).toHaveLength(3);
    expect(headerSeparatesIterations(rounds, 6, 7)).toBe(true);
  });
});

describe("for await", () => {
  it("steps its iteration head between iterations and keeps the values", async () => {
    const program = `async function f() {
  const out = [];
  async function* g() { yield 1; yield 2; }
  for await (const v of g()) {
    out.push(v);
  }
  for await (const v of [Promise.resolve(3), 4]) {
    const out2 = v;
    out.push(out2);
  }
  return out;
}`;
    const want = await (runPlain(program, "f()") as Promise<unknown>);
    const log = runLogged(program, "f()");
    expect(await log.result).toEqual(want);
    // After its first await an async function's steps run outside the
    // frame the synchronous call opened, so the steps are taken by line.
    const steps = framedSteps(log.events);
    expect(steps.filter((s) => s.line === 5)).toHaveLength(2);
    expect(headerSeparatesIterations(steps, 4, 5)).toBe(true);
    expect(steps.filter((s) => s.line === 9)).toHaveLength(2);
    expect(headerSeparatesIterations(steps, 7, 9)).toBe(true);
  });
});

describe("destructuring and getters in the head", () => {
  it("a destructuring binding is read once per iteration, by the program", () => {
    const program = `function f() {
  let reads = 0;
  const item = (v) => ({ get v() { reads++; return v; }, w: [v] });
  const out = [];
  for (const { v, w: [z] } of [item(1), item(2)]) {
    out.push(v + z);
  }
  return [out, reads];
}`;
    const { steps } = same(program, "f()");
    expect(headerSeparatesIterations(steps, 5, 6)).toBe(true);
  });

  it("the iterable expression is evaluated once", () => {
    const program = `function f() {
  let reads = 0;
  const o = { get list() { reads++; return [1, 2, 3]; } };
  let t = 0;
  for (const x of o.list) {
    t += x;
  }
  for (const k in o.list) {
    t += Number(k);
  }
  return [t, reads];
}`;
    same(program, "f()");
  });

  it("a member target in the head is assigned through its setter only", () => {
    const program = `function f() {
  const log = [];
  const o = { set p(v) { log.push("set " + v); }, get p() { log.push("get"); return 0; } };
  for (o.p of [1, 2]) {
    log.push("body");
  }
  for (o.p in { a: 1 }) {
    log.push("body");
  }
  return log;
}`;
    same(program, "f()");
  });

  it("the step names the destructured bindings", () => {
    const program = `function f() {
  let t = 0;
  for (const [a, { b }] of [[1, { b: 2 }]]) {
    t += a + b;
  }
  return t;
}`;
    same(program, "f()");
    // The head's bindings are passed, the others listed after them.
    expect(headerVars(program, 3, "const [a")).toEqual(["a", "b", "t"]);
  });
});

/**
 * The names the header step on `line` captures, the step being the one at
 * the column where `marker` starts.
 */
function headerVars(program: string, line: number, marker: string): string[] {
  const col = program.split("\n")[line - 1].indexOf(marker);
  if (col < 0) throw new Error(`${marker} is not on line ${line}`);
  const { manifestSlice } = instrument(program, {
    filename: "test.js",
    stepLocals: true,
  });
  const site = manifestSlice.sites.find(
    (s) => s.kind === "step" && s.line === line && s.col === col,
  );
  if (!site) throw new Error(`no step at ${line}:${col}`);
  return (site as { vars?: string[] }).vars ?? [];
}

/**
 * Run `program` instrumented with per-step locals, then `entry`; each step
 * as its line, column and captured values, in order.
 */
function stepValues(
  program: string,
  entry: string,
): { line: number; col: number; values: Record<string, unknown> }[] {
  const { code, manifestSlice } = instrument(program, {
    filename: "test.js",
    stepLocals: true,
  });
  const out: { line: number; col: number; values: Record<string, unknown> }[] =
    [];
  const __ct = {
    // As the runtime does: the site's names after the values passed are
    // the `unavailable` ones, recorded as not available.
    step(siteId: number, locals?: unknown[], unavailable?: number) {
      const site = manifestSlice.sites[siteId] as {
        line: number;
        col: number;
        vars?: string[];
      };
      const passed = locals ?? [];
      const vars = site.vars ?? [];
      expect(passed.length + (unavailable ?? 0)).toBe(vars.length);
      const values: Record<string, unknown> = {};
      vars.forEach(
        (n, i) => (values[n] = i < passed.length ? passed[i] : NA),
      );
      out.push({ line: site.line, col: site.col, values });
    },
    write: (_: number, v?: unknown) => v,
    enter() {},
    ret: (_: number, v?: unknown) => v,
    unwind: (_: number, e: unknown) => e,
    resolve: (v: unknown) => Promise.resolve(v),
  };
  new Function("__ct", `${code}\nreturn (() => ${entry});`)(__ct)();
  return out;
}

const NA = "[not available]";

describe("a var the loop body declares, at the header step", () => {
  // From the second round on the var has a value at the header. The
  // header step names it, as not available: it passes only what the
  // loop's head can have changed, and the body changed this.
  const cases: [string, string, number, string, unknown[]][] = [
    [
      "do…while",
      `function f() {
  let n = 0;
  do {
    var line = "r" + n++;
  } while (n < 3);
  return line;
}`,
      5,
      "n < 3",
      [NA, NA, NA],
    ],
    [
      "while",
      `function f() {
  let n = 0;
  while (n < 2) {
    var line = "r" + n++;
  }
  return line;
}`,
      3,
      "n < 2",
      [NA, NA, NA],
    ],
    [
      "for",
      `function f() {
  for (let i = 0; i < 2; i++) {
    var line = "r" + i;
  }
  return line;
}`,
      2,
      "i < 2",
      [NA, NA, NA],
    ],
    [
      "for…of",
      `function f() {
  for (const x of ["a", "b"]) {
    var line = x + "!";
  }
  return line;
}`,
      2,
      "const x",
      [NA, NA],
    ],
  ];
  for (const [what, program, line, marker, want] of cases) {
    it(what, () => {
      expect(headerVars(program, line, marker)).toContain("line");
      const col = program.split("\n")[line - 1].indexOf(marker);
      const atHeader = stepValues(program, "f()").filter(
        (s) => s.line === line && s.col === col,
      );
      // Vacuity guard: the header ran once per round (and once more for
      // the test that ends a for or while loop).
      expect(atHeader.length).toBe(want.length);
      expect(atHeader.map((s) => s.values.line)).toEqual(want);
    });
  }
});

describe("what a header step passes", () => {
  // Each round at the header: the head's own variables and what the test
  // or update assigns carry their current value; every other local is
  // not available. None shows the value of an earlier step.
  const cases: [string, string, number, string, Record<string, unknown>[]][] =
    [
      [
        "for: the head's let and what the update assigns",
        `function f() {
  let t = 0, j = 10;
  for (let i = 0; i < 2; i++, j--) {
    t += i;
  }
  return t + j;
}`,
        3,
        "i < 2",
        [
          { i: 0, j: 10, t: NA },
          { i: 1, j: 9, t: NA },
          { i: 2, j: 8, t: NA },
        ],
      ],
      [
        "while: what the test assigns",
        `function f() {
  const xs = [5, 6];
  let x, k = 0;
  while ((x = xs.shift()) !== undefined) {
    k += x;
  }
  return k;
}`,
        4,
        "(x = ",
        // The step comes before the test runs: x still holds what the
        // previous round's test assigned.
        [
          { x: undefined, xs: NA, k: NA },
          { x: 5, xs: NA, k: NA },
          { x: 6, xs: NA, k: NA },
        ],
      ],
      [
        "for…of: the destructured binding",
        `function f() {
  let t = 0;
  for (const [a, { b }] of [[1, { b: 2 }], [3, { b: 4 }]]) {
    t += a + b;
  }
  return t;
}`,
        3,
        "const [a",
        [
          { a: 1, b: 2, t: NA },
          { a: 3, b: 4, t: NA },
        ],
      ],
      [
        "for (x of …): an assignment target outside the loop",
        `function f() {
  let x, t = 0;
  for (x of [7, 8]) t += x;
  return t;
}`,
        3,
        "x of",
        [
          { x: 7, t: NA },
          { x: 8, t: NA },
        ],
      ],
      [
        "a function in the test is its own frame: what it assigns is not the head's",
        `function f() {
  let k = 0;
  while ((() => (k += 1))() < 3) {}
  return k;
}`,
        3,
        "(() =>",
        [{ k: NA }, { k: NA }, { k: NA }],
      ],
      [
        "a method of an object literal in the test is its own frame too",
        `function f() {
  let k = 0;
  const o = { m() { k += 1; return k; }, get g() { k += 1; return k; } };
  while ({ m() { k = 9; } } && o.m() + 0 < 3) {}
  return k;
}`,
        4,
        "{ m()",
        [
          { k: NA, o: NA },
          { k: NA, o: NA },
          { k: NA, o: NA },
        ],
      ],
      [
        "a write in a closure the test calls is not passed",
        `function f() {
  let n = 0;
  const bump = () => (n += 1);
  while (bump() < 3) {}
  return n;
}`,
        4,
        "bump()",
        [
          { n: NA, bump: NA },
          { n: NA, bump: NA },
          { n: NA, bump: NA },
        ],
      ],
    ];
  for (const [what, program, line, marker, want] of cases) {
    it(what, () => {
      const col = program.split("\n")[line - 1].indexOf(marker);
      const atHeader = stepValues(program, "f()").filter(
        (s) => s.line === line && s.col === col,
      );
      expect(atHeader.map((s) => s.values)).toEqual(want);
      same(program, "f()");
    });
  }
});

describe("closures over the loop's binding", () => {
  it("each round of a for (let …) keeps its own binding", () => {
    const program = `function f() {
  const fns = [];
  for (let i = 0; i < 3; i++) {
    fns.push(() => i);
  }
  return fns.map((g) => g());
}`;
    const { want } = same(program, "f()");
    expect(want).toEqual([0, 1, 2]);
  });

  it("closures made in the test and the update see that round's binding", () => {
    const program = `function f() {
  const t = [], u = [];
  for (let i = 0; t.push(() => i), i < 3; u.push(() => i), i++) {}
  return [t.map((g) => g()), u.map((g) => g())];
}`;
    const { want } = same(program, "f()");
    expect(want).toEqual([
      [0, 1, 2, 3],
      [1, 2, 3],
    ]);
  });

  it("each round of a for…of keeps its own binding", () => {
    const program = `function f() {
  const fns = [];
  for (const v of ["a", "b"]) fns.push(() => v);
  return fns.map((g) => g());
}`;
    same(program, "f()");
  });
});

describe("a test or update with side effects is evaluated exactly once", () => {
  it("for, while and do…while", () => {
    const program = `function f() {
  const calls = [];
  const c = (tag, v) => (calls.push(tag), v);
  let i = 0;
  for (; c("for-test", i < 2); c("for-update", i++)) {}
  let n = 0;
  while (c("while-test", n++ < 2)) {}
  let m = 0;
  do {} while (c("do-test", m++ < 1));
  return calls;
}`;
    const { want } = same(program, "f()");
    expect((want as string[]).filter((t) => t === "for-test")).toHaveLength(3);
  });
});

describe("a generator's yield in the head", () => {
  it("in a for test, a while test and a for…of iterable", () => {
    const program = `function* g() {
  const seen = [];
  for (let i = 0; i < (yield "for " + i); i++) {
    seen.push(i);
  }
  let k = 0;
  while (yield "while " + k) {
    k++;
  }
  for (const x of yield "of") {
    seen.push(x);
  }
  return seen;
}
function drive() {
  const it = g();
  const out = [];
  const feed = [undefined, 2, 2, 0, true, true, false, ["p", "q"]];
  let r;
  for (const v of feed) {
    r = it.next(v);
    out.push(r.value);
    if (r.done) break;
  }
  return out;
}`;
    const { want, steps } = same(program, "drive()");
    expect((want as unknown[]).at(-1)).toEqual([0, 1, "p", "q"]);
    const inG = steps.filter((s) => s.fn === "g");
    expect(headerSeparatesIterations(inG, 3, 4)).toBe(true);
    expect(headerSeparatesIterations(inG, 7, 8)).toBe(true);
  });
});

describe("an empty body", () => {
  it("every iteration is a header step", () => {
    const program = `function f() {
  let n = 3, m = 0, t = 0;
  for (let i = 0; i < 3; i++);
  while (n-- > 0);
  for (const v of [1, 2]) ;
  do ; while (m++ < 1);
  for (const k in { a: 1, b: 2 }) {}
  return [n, m, t];
}`;
    const { steps } = same(program, "f()");
    const on = (line: number) => steps.filter((s) => s.line === line).length;
    // statement + 4 tests (the update is no step when there is a test)
    expect(on(3)).toBe(5);
    // statement + 4 tests
    expect(on(4)).toBe(5);
    // statement + 2 iteration heads
    expect(on(5)).toBe(3);
    // the do statement + 2 tests
    expect(on(6)).toBe(3);
    expect(on(7)).toBe(3);
  });
});

describe("minified code on one line", () => {
  it("separates iterations by column and keeps the result", () => {
    const program = `function f(a){let s=0;for(let i=0;i<a.length;i++)s+=a[i];for(const v of a)s+=v;let j=0;while(j<a.length)s+=a[j++];return s}`;
    const { steps } = same(program, "f([1,2,3])");
    const cols = steps.map((s) => s.col);
    const body1 = program.indexOf("s+=a[i]");
    const test1 = program.indexOf("i<a.length");
    const body2 = program.indexOf("s+=v");
    const head2 = program.indexOf("const v");
    const body3 = program.indexOf("s+=a[j++]");
    const test3 = program.indexOf("j<a.length");
    for (const [body, header] of [
      [body1, test1],
      [body2, head2],
      [body3, test3],
    ]) {
      const at = cols.flatMap((c, k) => (c === body ? [k] : []));
      // Vacuity guard: three iterations.
      expect(at).toHaveLength(3);
      for (let k = 1; k < at.length; k++) {
        expect(cols.slice(at[k - 1] + 1, at[k])).toContain(header);
      }
    }
  });
});
