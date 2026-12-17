/**
 * Which statements get a step site.
 *
 * A step is where the debugger can stop, so every statement that runs
 * gets one, however deeply it is nested in other statements, and only
 * statements that run do (`isExecutableModuleItem` /
 * `isExecutableStatement` in `packages/instrumenter/src/visitor.ts`):
 * an empty statement does nothing, and a TypeScript interface or type
 * alias is erased before the program runs. A step on either would stop
 * the debugger on a line where nothing happens. That holds for the forms
 * pinned below; an exported interface or type alias, an ambient
 * declaration and a function overload signature are erased too but still
 * get a module-level step (the EXPECTED FAILURE tests at the end).
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import { expectedFailure } from "../helpers/expected-failure";

/** The lines holding a step site, ascending. */
function stepLines(code: string, filename = "test.js"): number[] {
  const { manifestSlice } = instrument(code, { filename });
  return manifestSlice.sites
    .filter((s) => s.kind === "step")
    .map((s) => s.line)
    .sort((a, b) => a - b);
}

describe("statements that do not run get no step", () => {
  it("skips a module-level empty statement", () => {
    expect(stepLines("var a = 1;\n;\nvar b = 2;\n")).toEqual([1, 3]);
  });

  it("skips an empty statement in a function body", () => {
    // Line 1 is the module's own step over the declaration.
    expect(stepLines("function f() {\n  ;\n  return 1;\n}\n")).toEqual([1, 3]);
  });

  it("skips module-level interfaces and type aliases", () => {
    const code = `interface Shape {
  area(): number;
}
type Id = string;
const unit: Id = "m";
`;
    expect(stepLines(code, "test.ts")).toEqual([5]);
  });

  it("skips interfaces and type aliases declared in a function body", () => {
    const code = `function f(): number {
  interface Local {
    n: number;
  }
  type Alias = Local;
  const v: Alias = { n: 1 };
  return v.n;
}
`;
    expect(stepLines(code, "test.ts")).toEqual([1, 6, 7]);
  });
});

describe("statements nested in other statements get steps", () => {
  // In each program line 1 is the module's own step over the function
  // declaration; the rest are the function's.
  const NESTED: [string, string, number[]][] = [
    [
      "a labelled loop",
      `function f(list) {
  outer: for (const x of list) {
    if (x) break outer;
  }
}
`,
      // The loop and its iteration head are both steps on line 2, and the
      // `if` and the `break` it guards both on line 3.
      [1, 2, 2, 3, 3],
    ],
    [
      "switch cases",
      `function f(k) {
  switch (k) {
    case 1:
      k = 2;
      break;
    default:
      k = 3;
  }
  return k;
}
`,
      [1, 2, 4, 5, 7, 9],
    ],
    [
      "try, catch and finally blocks",
      `function f() {
  try {
    a();
  } catch (e) {
    b(e);
  } finally {
    c();
  }
}
`,
      [1, 2, 3, 5, 7],
    ],
    [
      "for-in and for-of loops",
      `function f(o) {
  for (const k in o) {
    use(k);
  }
  for (const v of o) {
    use(v);
  }
}
`,
      // Each loop and its iteration head are both steps on its first line.
      [1, 2, 2, 3, 5, 5, 6],
    ],
    [
      "for, while and do-while loops",
      `function f(n) {
  for (let i = 0; i < n; i++) {
    use(i);
  }
  while (n > 0) {
    n--;
  }
  do {
    n++;
  } while (n < 2);
}
`,
      // The `for` statement, its test and its update; the `while`
      // statement and its test; the `do…while` test on its last line.
      [1, 2, 2, 2, 3, 5, 5, 6, 8, 9, 10],
    ],
    [
      "an else-if chain",
      `function f(n) {
  if (n === 1) {
    use(1);
  } else if (n === 2) {
    use(2);
  } else {
    use(3);
  }
}
`,
      // The `else if` itself gets no step of its own.
      [1, 2, 3, 5, 7],
    ],
  ];

  for (const [what, code, lines] of NESTED) {
    it(`steps the statements of ${what}`, () => {
      expect(stepLines(code)).toEqual(lines);
    });
  }

  it("steps a function written in a throw statement's argument", () => {
    const code = `function f() {
  throw wrap(function (p) {
    return p;
  });
}
`;
    expect(stepLines(code)).toEqual([1, 2, 3]);
  });
});

describe("statements inside module-level loops get steps", () => {
  // Each loop's test is a step of its own, on the line it is written on.
  for (const [what, code, lines] of [
    ["while", "let i = 0;\nwhile (i < 3) {\n  i++;\n}\n", [1, 2, 2, 3]],
    ["do-while", "let i = 0;\ndo {\n  i++;\n} while (i < 3);\n", [1, 2, 3, 4]],
    ["for", "let i = 0;\nfor (; i < 3; ) {\n  i++;\n}\n", [1, 2, 2, 3]],
  ] as const) {
    it(`instruments the body of a module-level ${what} loop`, () => {
      expect(stepLines(code)).toEqual(lines);
    });
  }
});

describe("statements inside a default export get steps", () => {
  it("instruments a default-exported function", () => {
    const code = `export default function (p) {
  const q = p + 1;
  return q;
}
`;
    expect(stepLines(code)).toEqual([1, 2, 3]);
  });

  it("instruments a function in a default-exported expression", () => {
    const code = `export default (p) => {
  const q = p + 1;
  return q;
};
`;
    expect(stepLines(code)).toEqual([1, 2, 3]);
  });
});

describe("erased TypeScript forms that still get a module-level step", () => {
  // `isExecutableModuleItem` looks only at a module item's own type, so an
  // `export` wrapper, `declare` or a body-less overload hides the erased
  // declaration from it.
  const FORMS: [string, string, number[]][] = [
    [
      "an exported interface",
      "export interface Shape {\n  area(): number;\n}\n",
      [4],
    ],
    ["an exported type alias", "export type Id = string;\n", [2]],
    ["an ambient declaration", "declare const ambient: number;\n", [2]],
    [
      "a function overload signature",
      "function f(x: string): void;\nfunction f(x: unknown): void {}\n",
      [2, 3],
    ],
  ];
  for (const [what, declaration, expected] of FORMS) {
    it(`EXPECTED FAILURE: skips ${what}`, () => {
      const code = `${declaration}const unit = 1;\n`;
      const lines = stepLines(code, "test.ts");
      // Fixture: the statement after the declaration gets its step.
      expect(lines).toContain(expected[expected.length - 1]);
      expectedFailure(`${what} gets no step`, () => {
        expect(lines).toEqual(expected);
      });
    });
  }
});
