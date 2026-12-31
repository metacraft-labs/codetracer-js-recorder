import { describe, it, expect } from "vitest";
import {
  instrument,
  recorderVersionDeclaration,
} from "@codetracer/instrumenter";
import type { ManifestSlice } from "@codetracer/instrumenter";

/**
 * Helper: instrument code and return the result.
 */
function inst(code: string, filename = "test.js") {
  return instrument(code, { filename });
}

/**
 * Create a no-op __ct mock for semantic equivalence testing.
 *
 * Mirrors the runtime API the SWC visitor injects calls against —
 * `step`, `enter`, `ret`, `unwind`, and (M16a) `write`.  Any new method the
 * runtime exposes must be added here, otherwise the instrumented
 * sample programs throw at `__ct.<method> is not a function` when
 * the semantic-equivalence harness runs them.
 */
function createNoopCt() {
  return {
    step(_siteId: number) {},
    enter(_fnId: number, _args: IArguments) {},
    ret(_fnId: number, value?: unknown) {
      return value;
    },
    unwind(_fnId: number, exception: unknown) {
      return exception;
    },
    write(_siteId: number) {},
  };
}

// =============================================
// test_step_insertion_basic
// =============================================
/**
 * Collapse whitespace so an assertion can name the emitted call without
 * also pinning the code generator's line breaking, which is free to
 * change without the instrumentation being any different.
 */
function normalised(code: string): string {
  return code.replace(/\s+/g, " ");
}

describe("test_step_insertion_basic", () => {
  it("inserts __ct.step calls before statements in a function", () => {
    const result = inst(`
function foo() {
  let x = 1;
  let y = 2;
  return x + y;
}
`);
    const code = result.code;

    // Should have step calls before each statement.
    // A step site that captures visible locals (M37) takes a second
    // argument — `__ct.step(7, [x])` — so the match is on the call head
    // rather than on the one-argument form.
    const stepMatches = code.match(/__ct\.step\(\d+[,)]/g);
    expect(stepMatches).not.toBeNull();
    // At least 3 step calls inside the function (let x, let y, return)
    // plus 1 for the function declaration itself at module level
    expect(stepMatches!.length).toBeGreaterThanOrEqual(4);

    // Steps should appear before the statements
    const lines = code.split("\n").map((l) => l.trim());
    const letXIdx = lines.findIndex((l) => l.startsWith("let x"));
    const stepBeforeLetX = lines.findIndex(
      (l, i) => l.startsWith("__ct.step(") && i < letXIdx && i > 0,
    );
    expect(stepBeforeLetX).toBeGreaterThan(-1);
  });

  it("does not insert step before empty statements", () => {
    const result = inst(`
function foo() {
  ;
  let x = 1;
}
`);
    const code = result.code;
    // The empty statement should not get a step call
    // Count steps inside function — should be 1 for `let x`
    const fnBody = code.split("__ct.enter(1, arguments);")[1];
    const stepsInFn = (fnBody?.match(/__ct\.step\(\d+\)/g) || []).length;
    expect(stepsInFn).toBe(1);
  });
});

// =============================================
// test_enter_return_rewrite
// =============================================
describe("test_enter_return_rewrite", () => {
  it("inserts __ct.enter at the beginning of function body", () => {
    const result = inst(`
function foo(a, b) {
  return a + b;
}
`);
    const code = result.code;
    // The function body should start with __ct.enter(fnId, arguments)
    expect(code).toContain("__ct.enter(1, arguments)");
  });

  it("rewrites return statements to use __ct.ret", () => {
    const result = inst(`
function add(a, b) {
  return a + b;
}
`);
    const code = result.code;
    expect(code).toContain("return __ct.ret(1, a + b)");
  });

  it("rewrites void return to __ct.ret(fnId)", () => {
    const result = inst(`
function doSomething() {
  if (true) return;
  console.log("hi");
}
`);
    const code = result.code;
    expect(code).toContain("return __ct.ret(1)");
  });

  it("adds implicit __ct.ret for functions without explicit return", () => {
    const result = inst(`
function greet(name) {
  console.log("Hello " + name);
}
`);
    const code = result.code;
    // Should have __ct.ret(1) at the end of the function
    const fnBodyMatch = code.match(/function greet\(name\)\s*\{([\s\S]*?)\n\}/);
    expect(fnBodyMatch).not.toBeNull();
    expect(fnBodyMatch![1]).toContain("__ct.ret(1)");
  });

  it("records the exit of a call that falls off its end after an early return", () => {
    // Every path through each function, run with a `__ct` that only counts
    // entries and exits per function (the same stand-in as the semantic
    // equivalence tests below: these tests check the instrumented code's
    // calls, not a recorder): each call that ends, by `return`, by falling
    // off its end, or by a `return` inside `try`/`finally`, must report its
    // exit, so the trace closes every call it opened.
    const original = `
function early(x) {
  if (x) {
    return 1;
  }
  side.push(x);
}
function bare(x) {
  if (x) return;
  side.push(x);
}
function nested(x) {
  for (let i = 0; i < 3; i++) {
    if (i === x) return i;
  }
}
function tryFinally(x) {
  try {
    if (x) return "t";
  } finally {
    side.push("f");
  }
}
function bothBranches(x) {
  if (x) return 1;
  else return 2;
}
function main() {
  return [true, false, 1, 9].map((x) => [
    early(x), bare(x), nested(x), tryFinally(x), bothBranches(x),
  ]);
}
`;
    const { code } = inst(original);
    const run = new Function(
      "side",
      `
      const counts = {};
      const at = (id) => (counts[id] = counts[id] || { enter: 0, ret: 0 });
      const __ct = {
        step: function(_siteId) {},
        enter: function(fnId, _args) { at(fnId).enter++; },
        ret: function(fnId, value) { at(fnId).ret++; return value; },
        write: function(_siteId) {},
      };
      ${code}
      const result = main();
      return { result, counts };
    `,
    );
    const { result, counts } = run([]) as {
      result: unknown[];
      counts: Record<string, { enter: number; ret: number }>;
    };
    // The instrumented program still computes what the original does.
    expect(result).toEqual(
      new Function("side", original + "\nreturn main();")([]),
    );
    // Vacuity guard: every function ran (the six above, the arrow and the
    // module-level frame).
    expect(Object.keys(counts).length).toBe(8);
    for (const [fnId, c] of Object.entries(counts)) {
      expect(c.enter, `function ${fnId}`).toBeGreaterThan(0);
      expect(c.ret, `function ${fnId}`).toBe(c.enter);
    }
  });

  // A call reports exactly one completion. The `__ct` here logs every
  // runtime call in order; any method other than `step`, `enter` and
  // `write` counts as a completion of the function id it is given, so a fix
  // may close an unwound frame with `ret` or with a new method.
  //
  // A function whose body has a `try…finally` is wrapped so its one
  // `__ct.ret` runs once the function's own `finally` blocks have run: a
  // `finally` can replace the value a `return` is carrying (by returning
  // itself) or discard it (by `break`, `continue` or `throw`).
  //
  // Known defect, held as a strict expected failure
  // (tests/helpers/expected-failure.ts): no instrumentation closes a frame an
  // exception leaves.
  function runLoggingCompletions(original: string, entry: string) {
    const { code, manifestSlice } = inst(original);
    const idOf = (name: string) => {
      const ids = manifestSlice.functions
        .map((fn, id) => ({ fn, id }))
        .filter(({ fn }) => fn.name === name)
        .map(({ id }) => id);
      expect(ids, `one manifest function named ${name}`).toHaveLength(1);
      return ids[0];
    };
    const run = new Function(
      "makeCt",
      `
      const { __ct, log } = makeCt();
      ${code}
      return { result: ${entry}, log };
    `,
    );
    const makeCt = () => {
      const log: { method: string; fnId: number; value?: unknown }[] = [];
      const base: Record<string, unknown> = {
        step(_siteId: number) {},
        write(_siteId: number) {},
        enter(fnId: number, _args: unknown) {
          log.push({ method: "enter", fnId });
        },
        // Not a completion: an async generator's return turns its value
        // into a promise with it.
        resolve: (value: unknown) => Promise.resolve(value),
      };
      const __ct = new Proxy(base, {
        get(target, prop) {
          if (typeof prop === "string" && !(prop in target)) {
            return (fnId: number, value?: unknown) => {
              log.push({ method: prop, fnId, value });
              return value;
            };
          }
          return target[prop as string];
        },
      });
      return { __ct, log };
    };
    const { result, log } = run(makeCt) as {
      result: unknown;
      log: { method: string; fnId: number; value?: unknown }[];
    };
    const completions = (fnId: number) =>
      log.filter((e) => e.fnId === fnId && e.method !== "enter");
    return { result, log, idOf, completions };
  }

  it("a call whose finally returns records one completion, with the finally's value", () => {
    const original = `
function f() {
  try {
    return 1;
  } finally {
    return 2;
  }
}
`;
    const { result, log, idOf, completions } = runLoggingCompletions(
      original,
      "f()",
    );
    // Fixture: the program's own result is unchanged and f was entered once.
    expect(result).toBe(2);
    const f = idOf("f");
    expect(
      log.filter((e) => e.method === "enter" && e.fnId === f),
    ).toHaveLength(1);
    expect(
      completions(f).map((e) => e.value),
      "f records exactly one completion, the value 2",
    ).toEqual([2]);
  });

  // Each case: a function `f` whose body has a `try…finally`, the value the
  // uninstrumented program returns, and the one completion f must record.
  const finallyCases: {
    name: string;
    original: string;
    entry?: string;
    completion: unknown;
    /**
     * Functions nested in f, by manifest name, and the values each must
     * record, one completion per call: a nested function stays instrumented.
     */
    nested?: Record<string, unknown[]>;
  }[] = [
    {
      name: "a finally that completes normally keeps the try's return value",
      original: `
function f() {
  let x = "t";
  try {
    return x;
  } finally {
    x = "changed";
  }
}
`,
      completion: "t",
    },
    {
      name: "a catch's return passes through the finally",
      original: `
function f() {
  try {
    throw new Error("x");
  } catch (e) {
    return "c";
  } finally {
    void 0;
  }
}
`,
      completion: "c",
    },
    {
      name: "a return the finally discards with continue is not recorded",
      original: `
function f() {
  for (let i = 0; i < 2; i++) {
    try {
      return i;
    } finally {
      if (i === 0) continue;
    }
  }
}
`,
      completion: 1,
    },
    {
      name: "a return discarded inside a finally does not replace the one it carries",
      original: `
function f() {
  try {
    return "outer";
  } finally {
    for (;;) {
      try {
        return "inner";
      } finally {
        break;
      }
    }
  }
}
`,
      completion: "outer",
    },
    {
      name: "a call that falls off its end after a discarded return completes with undefined",
      original: `
function f() {
  for (let i = 0; i < 1; i++) {
    try {
      return "discarded";
    } finally {
      continue;
    }
  }
}
`,
      completion: undefined,
    },
    {
      name: "a try…finally nested in a block and a loop",
      original: `
function f() {
  let n = 0;
  while (true) {
    if (n < 3) {
      try {
        n++;
        if (n === 3) return n * 10;
      } finally {
        n += 0;
      }
    }
  }
}
`,
      completion: 30,
    },
    {
      name: "a return with no value inside the try",
      original: `
function f() {
  try {
    return;
  } finally {
    void 0;
  }
}
`,
      completion: undefined,
    },
    {
      name: "a returned sequence expression keeps its last value",
      original: `
function f() {
  let a = 1, b = 2;
  try {
    return a, b;
  } finally {
    a = 3;
  }
}
`,
      completion: 2,
    },
    // The wrapper moves no declaration: the body's top-level declarations
    // keep their scope. In a block a function declaration would be a
    // lexical declaration, which a `var` of the same name anywhere in the
    // function, or a second declaration of the same name in strict code,
    // turns into a SyntaxError; and a function declaration moved out of the
    // block that holds the body's `let`, `const` and `class` would no
    // longer see them.
    {
      name: "a var and a function declaration of the same name",
      original: `
function f() {
  var g = 1;
  try {
    return g;
  } finally {
    g = 2;
  }
  function g() {
    return "fn";
  }
}
`,
      completion: 1,
    },
    {
      name: "a var in a nested block and a function declaration of the same name",
      original: `
function f() {
  if (true) {
    var g = 2;
  }
  try {
    return g;
  } finally {
    void 0;
  }
  function g() {}
}
`,
      completion: 2,
    },
    {
      name: "two declarations of one function in strict code",
      original: `
function f() {
  "use strict";
  try {
    return g();
  } finally {
    void 0;
  }
  function g() {
    return 1;
  }
  function g() {
    return 2;
  }
}
`,
      completion: 2,
    },
    {
      name: "a function declaration called before it, in the try and in the finally",
      original: `
function f() {
  "use strict";
  let r = h(1);
  try {
    return r + h(2);
  } finally {
    h(3);
  }
  function h(x) {
    return x * 10;
  }
}
`,
      completion: 30,
      nested: { h: [10, 20, 30] },
    },
    {
      name: "a function parameter and a function declaration of the same name",
      original: `
function f(g) {
  try {
    return g();
  } finally {
    void 0;
  }
  function g() {
    return "fn";
  }
}
`,
      entry: "f(1)",
      completion: "fn",
    },
    {
      name: "a function declaration that reads a top-level const",
      original: `
function f() {
  try {
    void 0;
  } finally {
    void 0;
  }
  const K = 1;
  function g() {
    return K;
  }
  return g();
}
`,
      completion: 1,
      nested: { g: [1] },
    },
    {
      name: "a function declaration that reads a top-level const an outer const shadows",
      original: `
const K = "outer";
function f() {
  try {
    void 0;
  } finally {
    void 0;
  }
  const K = 1;
  function g() {
    return K;
  }
  return g();
}
`,
      completion: 1,
      nested: { g: [1] },
    },
    {
      name: "a function declaration that uses a top-level class",
      original: `
function f() {
  class C {
    v() {
      return 7;
    }
  }
  function mk() {
    return new C();
  }
  try {
    return mk().v();
  } finally {
    void 0;
  }
}
`,
      completion: 7,
      nested: { v: [7] },
    },
  ];
  for (const c of finallyCases) {
    it(`a try…finally call records one completion: ${c.name}`, () => {
      const entry = c.entry ?? "f()";
      const { result, log, idOf, completions } = runLoggingCompletions(
        c.original,
        entry,
      );
      // Fixture: the program computes what the uninstrumented one does.
      expect(result).toEqual(
        new Function(c.original + "\nreturn " + entry + ";")(),
      );
      expect(result).toEqual(c.completion);
      const f = idOf("f");
      expect(
        log.filter((e) => e.method === "enter" && e.fnId === f),
      ).toHaveLength(1);
      expect(completions(f).map((e) => e.value)).toEqual([c.completion]);
      for (const [name, values] of Object.entries(c.nested ?? {})) {
        const id = idOf(name);
        expect(
          log.filter((e) => e.method === "enter" && e.fnId === id),
          `${name} entered once per call`,
        ).toHaveLength(values.length);
        expect(
          completions(id).map((e) => e.value),
          `${name} completes once per call`,
        ).toEqual(values);
      }
    });
  }

  it("an async generator whose returned promise rejects records no return", async () => {
    // `return` in an async generator awaits its value
    // (https://tc39.es/ecma262/#sec-return-statement-runtime-semantics-evaluation),
    // so a rejection leaves the frame by an exception: the instrumenter
    // awaits the value before reporting the return, and the exit is the
    // unwind.
    const original = `
async function* f() {
  try {
    return Promise.reject(new Error("r"));
  } finally {
    void 0;
  }
}
`;
    const { result, log, idOf, completions } = runLoggingCompletions(
      original,
      "f().next()",
    );
    // Fixture: the program rejects as the uninstrumented one does, and f was
    // entered once.
    await expect(result as Promise<unknown>).rejects.toThrow("r");
    await expect(
      new Function(original + "\nreturn f().next();")(),
    ).rejects.toThrow("r");
    const f = idOf("f");
    expect(
      log.filter((e) => e.method === "enter" && e.fnId === f),
    ).toHaveLength(1);
    expect(
      completions(f).filter(
        (e) => e.method === "ret" && e.value instanceof Promise,
      ),
    ).toEqual([]);
    expect(completions(f).map((e) => e.method)).toEqual(["unwind"]);
  });

  it("a try…finally call records one completion in every kind of function", async () => {
    const original = `
class Base {}
class Derived extends Base {
  constructor() {
    super();
    try {
      return;
    } finally {
      this.done = true;
    }
  }
  method() {
    try {
      return "m1";
    } finally {
      return "m2";
    }
  }
}
const arrow = () => {
  try {
    return "a1";
  } finally {
    return "a2";
  }
};
async function asyncFn() {
  try {
    return await Promise.resolve("s1");
  } finally {
    return "s2";
  }
}
function* gen() {
  try {
    yield "g";
    return "g1";
  } finally {
    return "g2";
  }
}
`;
    const entry = `[new Derived().done, new Derived().method(), arrow(), asyncFn(), [...gen()]]`;
    const { result, log, idOf, completions } = runLoggingCompletions(
      original,
      entry,
    );
    const [done, m, a, s, g] = result as [
      boolean,
      string,
      string,
      Promise<string>,
      string[],
    ];
    expect([done, m, a, await s, g]).toEqual([true, "m2", "a2", "s2", ["g"]]);
    // Every function entered completes exactly once (the async function's
    // completion is recorded when its body returns, so after the await).
    const entered = [
      ...new Set(log.filter((e) => e.method === "enter").map((e) => e.fnId)),
    ];
    expect(entered.length).toBeGreaterThanOrEqual(6);
    for (const fnId of entered) {
      const enters = log.filter(
        (e) => e.method === "enter" && e.fnId === fnId,
      ).length;
      expect(completions(fnId), `function ${fnId}`).toHaveLength(enters);
    }
    const values = (name: string) =>
      completions(idOf(name)).map((e) => e.value);
    expect(values("method")).toEqual(["m2"]);
    expect(values("<arrow>")).toEqual(["a2"]);
    expect(values("asyncFn")).toEqual(["s2"]);
    expect(values("gen")).toEqual(["g2"]);
  });

  /**
   * The check of the exception defect: `h` calls `g`, which an exception
   * leaves, catches it and returns 3. Asserts the fixture (both entered once,
   * h completes once with 3) and requires that g records exactly one
   * completion before h's next event.
   */
  function expectUnwoundFrameCompletes(original: string) {
    const { result, log, idOf, completions } = runLoggingCompletions(
      original,
      "h()",
    );
    // Fixture: the program's own result is unchanged, both functions were
    // entered once, and h completed once with 3 (h itself is not affected).
    expect(result).toBe(3);
    const g = idOf("g");
    const h = idOf("h");
    expect(
      log.filter((e) => e.method === "enter" && e.fnId === g),
    ).toHaveLength(1);
    expect(completions(h).map((e) => e.value)).toEqual([3]);
    const gEnter = log.findIndex((e) => e.method === "enter" && e.fnId === g);
    const hNext = log.findIndex(
      (e, i) => i > gEnter && e.fnId === h && e.method !== "enter",
    );
    expect(hNext, "h records an event after g was entered").toBeGreaterThan(
      gEnter,
    );
    const gCompletions = log
      .map((e, i) => ({ e, i }))
      .filter(({ e }) => e.fnId === g && e.method !== "enter");
    expect(gCompletions.map(({ i }) => i < hNext)).toEqual([true]);
    expect(completions(g)).toHaveLength(1);
    expect(gCompletions[0].e.method).toBe("unwind");
  }

  it("a call an exception leaves records its completion before the catching caller's next event", () => {
    expectUnwoundFrameCompletes(`
function g() {
  throw new Error("x");
}
function h() {
  try {
    g();
  } catch (e) {
    return 3;
  }
}
`);
  });

  it("a call whose finally throws away its return by throwing records its completion before the catching caller's next event", () => {
    // The return in progress is discarded, and the call is left by the
    // finally's exception: the same defect as above.
    expectUnwoundFrameCompletes(`
function g() {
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
`);
  });

  it("instruments module-level code as a top-level function", () => {
    const result = inst(`
const x = 1;
console.log(x);
`);
    const code = result.code;
    // Module-level enter passes an empty argument list, not `arguments`:
    // an ES module body is not a function body, so `arguments` is not in
    // scope there and referencing it throws on the very first
    // instrumented line.
    expect(code).toContain("__ct.enter(0, [])");
    // Module-level ret at the end of the code, followed only by the
    // recorder-version declaration every instrumented file ends with.
    const lines = code.trim().split("\n");
    expect(lines[lines.length - 1]).toBe(recorderVersionDeclaration());
    const lastLine = lines[lines.length - 2].trim();
    expect(lastLine).toMatch(/__ct\.ret\(0\)/);
  });
});

// =============================================
// test_arrow_function_instrumentation
// =============================================
describe("test_arrow_function_instrumentation", () => {
  it("transforms arrow function with expression body", () => {
    const result = inst(`const add = (a, b) => a + b;`);
    const code = result.code;
    // Arrow should be expanded to block body. Arrows have no `arguments`
    // binding of their own, so the entry event names the declared
    // parameters instead — which is also more accurate, since a lexical
    // `arguments` would report the *enclosing* function's arguments.
    expect(normalised(code)).toContain("__ct.enter(1, [ a, b ]);");
    expect(code).toContain("return __ct.ret(1, a + b)");
  });

  it("transforms arrow function with block body", () => {
    const result = inst(`
const add = (a, b) => {
  return a + b;
};
`);
    const code = result.code;
    expect(normalised(code)).toContain("__ct.enter(1, [ a, b ]);");
    expect(code).toContain("return __ct.ret(1, a + b)");
  });

  it("handles arrow with no return in block body", () => {
    const result = inst(`
const log = (msg) => {
  console.log(msg);
};
`);
    const code = result.code;
    expect(normalised(code)).toContain("__ct.enter(1, [ msg ]);");
    // Should have implicit ret at end
    expect(code).toContain("__ct.ret(1)");
  });
});

// =============================================
// test_manifest_generation
// =============================================
describe("test_manifest_generation", () => {
  it("generates manifest with correct paths, functions, and sites", () => {
    const result = inst(
      `
function greet(name) {
  return "Hello, " + name;
}
greet("World");
`,
      "src/main.js",
    );

    const m: ManifestSlice = result.manifestSlice;

    // Should have the file path
    expect(m.paths).toEqual(["src/main.js"]);

    // Should have at least 2 functions: <module> and greet
    expect(m.functions.length).toBeGreaterThanOrEqual(2);
    expect(m.functions[0].name).toBe("<module>");
    expect(m.functions[1].name).toBe("greet");

    // All functions should reference pathIndex 0
    for (const fn of m.functions) {
      expect(fn.pathIndex).toBe(0);
    }

    // Should have call, return, and step sites
    const callSites = m.sites.filter((s) => s.kind === "call");
    const returnSites = m.sites.filter((s) => s.kind === "return");
    const stepSites = m.sites.filter((s) => s.kind === "step");

    expect(callSites.length).toBeGreaterThanOrEqual(2); // module + greet
    expect(returnSites.length).toBeGreaterThanOrEqual(2); // module + greet
    expect(stepSites.length).toBeGreaterThanOrEqual(1);

    // call sites should have fnId
    for (const site of callSites) {
      expect(site.fnId).toBeDefined();
      expect(typeof site.fnId).toBe("number");
    }

    // return sites should have fnId
    for (const site of returnSites) {
      expect(site.fnId).toBeDefined();
      expect(typeof site.fnId).toBe("number");
    }
  });

  it("assigns sequential siteIds (indices)", () => {
    const result = inst(`
function foo() { return 1; }
function bar() { return 2; }
`);

    // Sites should be a flat array with sequential indices
    const m = result.manifestSlice;
    expect(m.sites.length).toBeGreaterThan(0);

    // Each site's implicit index (its position in the array) is its siteId
    // Verify all sites have valid fields
    for (const site of m.sites) {
      expect(["step", "call", "return"]).toContain(site.kind);
      expect(typeof site.pathIndex).toBe("number");
      expect(typeof site.line).toBe("number");
      expect(typeof site.col).toBe("number");
    }
  });
});

// =============================================
// test_use_strict_preserved
// =============================================
describe("test_use_strict_preserved", () => {
  it("does not insert instrumentation before module-level directive", () => {
    const result = inst(`"use strict";
var x = 1;`);
    const code = result.code;
    const lines = code
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0);

    // "use strict" should be the first line
    expect(lines[0]).toMatch(/^["']use strict["']/);

    // No __ct call should precede it
    const useStrictIdx = code.indexOf("use strict");
    const firstCtCall = code.indexOf("__ct.");
    expect(firstCtCall).toBeGreaterThan(useStrictIdx);
  });

  it("does not insert instrumentation before function-level directive", () => {
    const result = inst(`
function foo() {
  "use strict";
  return 1;
}
`);
    const code = result.code;

    // Inside the function body, "use strict" should come before __ct.enter
    const fnBody = code.split(/function foo\(\)\s*\{/)[1];
    expect(fnBody).toBeDefined();

    const useStrictPos = fnBody!.indexOf('"use strict"');
    const enterPos = fnBody!.indexOf("__ct.enter(");
    expect(useStrictPos).toBeLessThan(enterPos);
  });
});

// =============================================
// test_super_call_ordering
// =============================================
describe("test_super_call_ordering", () => {
  // A derived constructor's frame opens before anything in its body runs.
  // A step emitted before `__ct.enter` is recorded in the CALLER's frame, so
  // the instrumenter used to put every statement up to `super()` (and the
  // parent constructor's frame) one level too shallow, and Step Over from
  // the `new` expression stopped inside the constructor.
  it("opens a derived constructor's frame before super() and before any statement step", () => {
    const result = inst(`
class Base {}
class Child extends Base {
  constructor(a) {
    const b = a + 1;
    super();
    this.x = b;
  }
}
`);
    const code = result.code;

    const ctorMatch = code.match(/constructor\(a\)\s*\{([\s\S]*?)\n\s{4}\}/);
    expect(ctorMatch).not.toBeNull();

    const ctorBody = ctorMatch![1];
    const enterPos = ctorBody.indexOf("__ct.enter(");
    const superPos = ctorBody.indexOf("super()");
    const firstStepPos = ctorBody.indexOf("__ct.step(");
    const preSuperStmtPos = ctorBody.indexOf("const b");

    // Vacuity guard: everything the ordering is asserted over is present.
    expect(enterPos).toBeGreaterThan(-1);
    expect(superPos).toBeGreaterThan(-1);
    expect(firstStepPos).toBeGreaterThan(-1);
    expect(preSuperStmtPos).toBeGreaterThan(-1);

    expect(enterPos).toBeLessThan(firstStepPos);
    expect(enterPos).toBeLessThan(preSuperStmtPos);
    expect(enterPos).toBeLessThan(superPos);
    // `__ct.enter` must not touch `this` before `super()` (a ReferenceError).
    expect(ctorBody.slice(0, superPos)).not.toMatch(/\bthis\b/);
  });

  it("places __ct.enter at the start for base class constructors", () => {
    const result = inst(`
class Base {
  constructor() {
    this.x = 1;
  }
}
`);
    const code = result.code;

    // In base class, __ct.enter should be at the start
    const ctorMatch = code.match(/constructor\(\)\s*\{([\s\S]*?)\n\s{4}\}/);
    expect(ctorMatch).not.toBeNull();

    const ctorBody = ctorMatch![1];
    const enterPos = ctorBody.indexOf("__ct.enter(");
    const thisAssignPos = ctorBody.indexOf("this.x");

    expect(enterPos).toBeGreaterThan(-1);
    expect(enterPos).toBeLessThan(thisAssignPos);
  });
});

// =============================================
// test_semantic_equivalence
// =============================================
describe("test_semantic_equivalence", () => {
  it("instrumented code produces same output with no-op __ct", () => {
    const original = `
function factorial(n) {
  if (n <= 1) return 1;
  return n * factorial(n - 1);
}

function main() {
  const results = [];
  for (let i = 0; i <= 5; i++) {
    results.push(factorial(i));
  }
  return results;
}
`;

    // Run original
    const originalFn = new Function(original + "\nreturn main();");
    const originalResult = originalFn();

    // Instrument
    const { code: instrumentedCode } = inst(original);

    // Run instrumented with no-op __ct
    const wrappedCode = `
      const __ct = {
        step: function(_siteId) {},
        enter: function(_fnId, _args) {},
        ret: function(_fnId, value) { return value; },
        write: function(_siteId) {},
      };
      ${instrumentedCode}
      return main();
    `;
    const instrumentedFn = new Function(wrappedCode);
    const instrumentedResult = instrumentedFn();

    expect(instrumentedResult).toEqual(originalResult);
    expect(instrumentedResult).toEqual([1, 1, 2, 6, 24, 120]);
  });

  it("instrumented arrow functions produce same output", () => {
    const original = `
const double = (x) => x * 2;
const add = (a, b) => { return a + b; };
`;

    // Run original — use Function body for the original
    const originalFn = new Function(
      original + "\nreturn [double(5), add(3, 4)];",
    );
    const originalResult = originalFn();

    // Instrument only the function definitions (no top-level return)
    const { code: instrumentedCode } = inst(original);

    const wrappedCode = `
      const __ct = {
        step: function(_siteId) {},
        enter: function(_fnId, _args) {},
        ret: function(_fnId, value) { return value; },
        write: function(_siteId) {},
      };
      ${instrumentedCode}
      return [double(5), add(3, 4)];
    `;

    const instrumentedFn = new Function(wrappedCode);
    const instrumentedResult = instrumentedFn();

    expect(instrumentedResult).toEqual(originalResult);
    expect(instrumentedResult).toEqual([10, 7]);
  });

  /**
   * A `return` whose argument is a comma expression returns its LAST
   * operand. The instrumenter moves the argument into a call,
   * `__ct.ret(fnId, <argument>)`, where an unparenthesised comma would
   * split it into two call arguments and return the first operand
   * instead. Bundlers emit exactly this shape in their module wrappers:
   * esbuild's `__commonJS` (`return mod || cb(...), mod.exports`) and
   * `__esm`, so before the fix every `require` of an instrumented esbuild
   * bundle returned `undefined`.
   */
  it("a returned comma expression yields its last operand", () => {
    const original = `
var __commonJS = (cb, mod) => function __require() {
  return mod || (0, cb[Object.getOwnPropertyNames(cb)[0]])((mod = { exports: {} }).exports, mod), mod.exports;
};
var __esm = (fn, res) => function __init() {
  return fn && (res = (0, fn[Object.getOwnPropertyNames(fn)[0]])(fn = 0)), res;
};
var requireA = __commonJS({ "a.js"(exports) { exports.x = 41; } });
var initB = __esm({ "b.js"() { return "b"; } });
function seq(n) {
  if (n) return n++, n * 2;
  return 0, -1;
}
const arrow = (a) => (a += 1, a * 3);
`;
    const call =
      "\nreturn [requireA().x, requireA() === requireA(), initB(), initB(), seq(4), seq(0), arrow(1)];";
    const originalResult = new Function(original + call)();
    expect(originalResult).toEqual([41, true, "b", "b", 10, -1, 6]);

    const { code } = inst(original);
    const instrumentedResult = new Function(
      `
      const __ct = {
        step: function(_siteId) {},
        enter: function(_fnId, _args) {},
        ret: function(_fnId, value) { return value; },
        write: function(_siteId) {},
      };
      ${code}${call}`,
    )();
    expect(instrumentedResult).toEqual(originalResult);
  });

  /**
   * The instrumenter moves a returned expression (and an arrow's concise
   * body) into `__ct.ret(fnId, <expression>)`, an argument position. Every
   * expression that can stand there must keep its meaning: the lowest
   * precedences (`yield`, assignment, conditional, arrow), `in` (which a
   * `for` head would forbid), `await`, `new` without arguments, an
   * optional chain, and an object literal body, which needs its
   * parentheses in a concise body but not as an argument.
   */
  it("returned expressions of every precedence keep their meaning", () => {
    const original = `
function* gen() { const got = yield 1; return yield got, 7; }
function inOp(o) { return "a" in o; }
function cond(n) { return n ? n > 1 ? "big" : "one" : "zero"; }
function assign(o) { var x; return x = o.v, x += 1; }
function arrowRet() { return (a) => a + 1; }
function newNoArgs() { return new Date instanceof Date; }
function chain(o) { return o?.a?.b ?? "none"; }
const obj = () => ({ k: [1, 2] });
const seqBody = (a) => (a.n++, a.n);
async function aw(p) { return await p, 3; }
function forIn(o) { var r = []; for (var k = ("a" in o) ? 1 : 0; k < 3; k++) r.push(k); return r; }
`;
    const call = `
const g = gen(); g.next(); const y1 = g.next(5).value; const y2 = g.next(6);
return Promise.resolve(aw(Promise.resolve(1))).then((a) => [
  y1, y2.value, y2.done, inOp({ a: 1 }), inOp({}), cond(0), cond(1), cond(2),
  assign({ v: 4 }), arrowRet()(1), newNoArgs(), chain({ a: { b: 0 } }),
  chain(undefined), obj().k[1], seqBody({ n: 1 }), a, forIn({ a: 1 }),
]);`;
    return (async () => {
      const originalResult = await new Function(original + call)();
      expect(originalResult).toEqual([
        5,
        7,
        true,
        true,
        false,
        "zero",
        "one",
        "big",
        5,
        2,
        true,
        0,
        "none",
        2,
        2,
        3,
        [1, 2],
      ]);
      const { code } = inst(original);
      const instrumentedResult = await new Function(
        `
      const __ct = {
        step: function(_siteId) {},
        enter: function(_fnId, _args) {},
        ret: function(_fnId, value) { return value; },
        write: function(_siteId) {},
      };
      ${code}${call}`,
      )();
      expect(instrumentedResult).toEqual(originalResult);
    })();
  });

  it("instrumented code handles complex control flow", () => {
    const original = `
function classify(n) {
  if (n < 0) return "negative";
  if (n === 0) return "zero";
  if (n % 2 === 0) return "even";
  return "odd";
}
`;
    const originalFn = new Function(
      original +
        "\nreturn [classify(-5), classify(0), classify(4), classify(7)];",
    );
    const originalResult = originalFn();

    // Instrument only the function definition (no top-level return)
    const { code } = inst(original);

    const wrappedCode = `
      const __ct = {
        step: function(_siteId) {},
        enter: function(_fnId, _args) {},
        ret: function(_fnId, value) { return value; },
        write: function(_siteId) {},
      };
      ${code}
      return [classify(-5), classify(0), classify(4), classify(7)];
    `;

    const instrumentedFn = new Function(wrappedCode);
    const instrumentedResult = instrumentedFn();

    expect(instrumentedResult).toEqual(originalResult);
    expect(instrumentedResult).toEqual(["negative", "zero", "even", "odd"]);
  });
});

// =============================================
// Additional edge case tests
// =============================================
describe("edge cases", () => {
  it("handles nested functions", () => {
    const result = inst(`
function outer() {
  function inner() {
    return 42;
  }
  return inner();
}
`);
    const code = result.code;

    // Both outer and inner should get enter/ret
    expect(code).toContain("__ct.enter(1, arguments)"); // outer
    expect(code).toContain("__ct.enter(2, arguments)"); // inner

    // Both should have returns wrapped
    expect(code).toMatch(/__ct\.ret\(2, 42\)/);
  });

  it("handles class methods", () => {
    const result = inst(`
class Calculator {
  add(a, b) {
    return a + b;
  }
  subtract(a, b) {
    return a - b;
  }
}
`);
    const code = result.code;
    const m = result.manifestSlice;

    // Should have functions for both methods
    const fnNames = m.functions.map((f) => f.name);
    expect(fnNames).toContain("add");
    expect(fnNames).toContain("subtract");
  });

  it("handles while loop without braces", () => {
    const result = inst(`
function countdown(n) {
  while (n > 0) n--;
  return n;
}
`);
    const code = result.code;

    // The while body should be wrapped in a block with step, and the
    // condition preceded by its own step on every evaluation
    expect(code).toMatch(/while\s*\(\(__ct\.step\([^)]*\),\s*n > 0\)\)\s*\{/);
    expect(code).toContain("__ct.step(");
  });

  it("handles switch statements", () => {
    const result = inst(`
function describe(x) {
  switch (x) {
    case 1: return "one";
    case 2: return "two";
    default: return "other";
  }
}
`);
    const code = result.code;
    expect(code).toContain("__ct.ret(1,");
  });

  it("handles try/catch/finally", () => {
    const result = inst(`
function safe(fn) {
  try {
    return fn();
  } catch (e) {
    return null;
  } finally {
    console.log("done");
  }
}
`);
    const code = result.code;

    // Should have steps in try, catch, and finally blocks
    expect(code).toContain("__ct.step(");
    // Return in try should be wrapped
    expect(code).toContain("__ct.ret(1,");
  });

  it("handles TypeScript files", () => {
    const result = inst(
      `
function greet(name: string): string {
  return "Hello, " + name;
}
`,
      "test.ts",
    );
    const code = result.code;
    // Should produce valid output (TypeScript annotations preserved)
    expect(code).toContain("__ct.enter(1, arguments)");
    expect(code).toContain("__ct.ret(1,");
  });

  it("handles import and export statements", () => {
    // Imports should not get step calls
    const result = inst(
      `
import { foo } from "./foo";
export const bar = foo();
`,
      "test.ts",
    );
    const code = result.code;
    // Import should not be preceded by __ct.step
    const importIdx = code.indexOf("import");
    const codeBeforeImport = code.substring(0, importIdx);
    // There should be no __ct.step call between the enter and the import
    const enterIdx = codeBeforeImport.indexOf("__ct.enter(");
    const stepsBeforeImport = codeBeforeImport
      .substring(enterIdx)
      .match(/__ct\.step/g);
    expect(stepsBeforeImport).toBeNull();
  });

  it("handles object methods (method shorthand)", () => {
    const result = inst(`
const obj = {
  greet(name) {
    return "Hi " + name;
  }
};
`);
    const code = result.code;
    const m = result.manifestSlice;

    // Should have a function entry for "greet"
    const fnNames = m.functions.map((f) => f.name);
    expect(fnNames).toContain("greet");
  });
});
