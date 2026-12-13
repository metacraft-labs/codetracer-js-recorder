/**
 * Every call reports its exit, including one that ends by falling off
 * the end of its body.
 *
 * The visitor appends an implicit `__ct.ret(fnId)` wherever control can
 * reach the end of a function body (`completesNormally` in
 * `packages/instrumenter/src/visitor.ts`). Missing it leaves the call
 * open in the trace: every later event is one frame deeper than it ran.
 * `transform.test.ts` pins the early-`return` case; these tests run the
 * instrumented code for the other shapes that fall off the end: an
 * empty body, and an `if` one of whose branches does not return.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";

interface CallLog {
  /** The value of `entry`, evaluated after the program ran. */
  result: unknown;
  /** How many times each function was entered and how often it returned. */
  counts: (name: string) => { enter: number; ret: number };
}

/** Instrument `program`, run it, evaluate `entry` and log `__ct`. */
function run(program: string, entry: string): CallLog {
  const { code, manifestSlice } = instrument(program, { filename: "test.js" });
  const enters = new Map<number, number>();
  const rets = new Map<number, number>();
  const bump = (m: Map<number, number>, id: number) =>
    m.set(id, (m.get(id) ?? 0) + 1);
  const ct = {
    step(_siteId: number, _locals?: unknown[]) {},
    write(_siteId: number, value?: unknown) {
      return value;
    },
    enter(fnId: number, _args: unknown) {
      bump(enters, fnId);
    },
    ret(fnId: number, value?: unknown) {
      bump(rets, fnId);
      return value;
    },
  };
  const result = new Function("__ct", `${code}\nreturn ${entry};`)(ct);
  const counts = (name: string) => {
    const ids = manifestSlice.functions
      .map((fn, id) => ({ fn, id }))
      .filter(({ fn }) => fn.name === name)
      .map(({ id }) => id);
    expect(ids, `one manifest function named ${name}`).toHaveLength(1);
    return { enter: enters.get(ids[0]!) ?? 0, ret: rets.get(ids[0]!) ?? 0 };
  };
  return { result, counts };
}

describe("a return statement reports the call's exit wherever it is", () => {
  const RETURNS: [string, string, string, unknown][] = [
    [
      "a finally block",
      `function f(work) {
  try {
    work();
  } finally {
    return "done";
  }
}
`,
      "f(() => {})",
      "done",
    ],
    [
      "an else branch",
      `function f(x) {
  if (x) {
    x = 1;
  } else {
    return "else";
  }
  return "after";
}
`,
      "f(false)",
      "else",
    ],
    [
      "a switch case",
      `function f(k) {
  switch (k) {
    case 1:
      return "one";
  }
  return "other";
}
`,
      "f(1)",
      "one",
    ],
    [
      "a labelled block",
      `function f(x) {
  done: {
    if (x) break done;
    return "inside";
  }
  return "after";
}
`,
      "f(false)",
      "inside",
    ],
    [
      "a for-of loop",
      `function f(list) {
  for (const item of list) {
    if (item > 1) return item;
  }
  return 0;
}
`,
      "f([1, 2, 3])",
      2,
    ],
    [
      "a for-in loop",
      `function f(obj) {
  for (const key in obj) {
    return key;
  }
  return "none";
}
`,
      "f({ only: 1 })",
      "only",
    ],
    [
      "a bare return",
      `function f(x) {
  if (x) {
    return;
  }
  x = 1;
}
`,
      "f(true)",
      undefined,
    ],
  ];

  for (const [where, program, call, value] of RETURNS) {
    it(`in ${where}`, () => {
      const { result, counts } = run(program, call);
      expect(result).toEqual(value);
      expect(counts("f")).toEqual({ enter: 1, ret: 1 });
    });
  }
});

describe("a call that falls off the end of its body reports its exit", () => {
  it("for an empty body", () => {
    const { counts } = run("function noop() {}\nnoop();\nnoop();\n", "0");
    expect(counts("noop")).toEqual({ enter: 2, ret: 2 });
  });

  it("for an if whose taken branch is an empty block", () => {
    const program = `function f(x) {
  if (x) {
  } else {
    return 1;
  }
}
`;
    const { result, counts } = run(program, "[f(true), f(false)]");
    expect(result).toEqual([undefined, 1]);
    expect(counts("f")).toEqual({ enter: 2, ret: 2 });
  });

  it("for an if/else whose else branch does not return", () => {
    const program = `function f(x) {
  if (x) {
    return 1;
  } else {
    x = 2;
  }
}
`;
    const { result, counts } = run(program, "[f(true), f(false)]");
    expect(result).toEqual([1, undefined]);
    expect(counts("f")).toEqual({ enter: 2, ret: 2 });
  });

  it("for an if/else whose then branch does not return", () => {
    const program = `function f(x) {
  if (x) {
    x = 2;
  } else {
    return 1;
  }
}
`;
    const { result, counts } = run(program, "[f(true), f(false)]");
    expect(result).toEqual([undefined, 1]);
    expect(counts("f")).toEqual({ enter: 2, ret: 2 });
  });

  it("for a try whose catch returns but whose block does not", () => {
    const program = `function f(work) {
  try {
    work();
  } catch (e) {
    return "caught";
  }
}
`;
    const { result, counts } = run(
      program,
      "[f(() => {}), f(() => { throw new Error('x'); })]",
    );
    expect(result).toEqual([undefined, "caught"]);
    expect(counts("f")).toEqual({ enter: 2, ret: 2 });
  });

  it("for a try whose block returns but whose catch does not", () => {
    const program = `function f(work) {
  try {
    return work();
  } catch (e) {
    e.handled = true;
  }
}
`;
    const { result, counts } = run(
      program,
      "[f(() => 7), f(() => { throw new Error('x'); })]",
    );
    expect(result).toEqual([7, undefined]);
    expect(counts("f")).toEqual({ enter: 2, ret: 2 });
  });
});
