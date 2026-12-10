/**
 * M37 per-step locals for functions nested anywhere in an expression or
 * statement.
 *
 * The scope analysis (`packages/instrumenter/src/scopes.ts`) must reach
 * every function the visitor instruments: a step it never analysed
 * degrades to capturing nothing, so a function written inside a call's
 * argument, an object literal, a class body or a loop would show an
 * empty State panel on every line. `step-locals.test.ts` pins the
 * scoping rules on direct function bodies; this file pins that every
 * nesting position is analysed, and the block-scope rules that decide
 * which names a step may name at all (a name out of scope at the step
 * would throw a `ReferenceError` from the instrumentation).
 *
 * No mocks: every assertion runs the real SWC parse, scope analysis,
 * transform and print.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import type { SiteEntry } from "@codetracer/instrumenter";
import { expectedFailure } from "../helpers/expected-failure";

/**
 * The names captured by the step site of the statement on the line
 * holding `marker`. Throws when there is no step site on that line, so
 * a mis-identified line cannot pass as "captures nothing".
 */
function capturedAt(
  source: string,
  marker: string,
  filename = "test.js",
): string[] {
  const offset = source.indexOf(marker);
  if (offset < 0)
    throw new Error(`${JSON.stringify(marker)} is not in the source`);
  const line = source.slice(0, offset).split("\n").length;
  const { manifestSlice } = instrument(source, { filename, stepLocals: true });
  const steps = manifestSlice.sites.filter(
    (s: SiteEntry) => s.kind === "step" && s.line === line,
  );
  if (steps.length === 0) throw new Error(`no step site on line ${line}`);
  return steps[0]!.vars ?? [];
}

/** Run instrumented code against a `__ct` that records nothing. */
function runInstrumented(code: string): void {
  const ct = {
    step(_siteId: number, _locals?: unknown[]) {},
    enter(_fnId: number, _args: IArguments) {},
    ret(_fnId: number, value?: unknown) {
      return value;
    },
    write(_siteId: number, value?: unknown) {
      return value;
    },
  };
  new Function("__ct", code)(ct);
}

describe("a function's own locals, wherever the function is written", () => {
  // Each program nests one function taking `p` and declaring `q`; the
  // step on its `return q;` line must capture both.
  const NESTED: [string, string][] = [
    [
      "an assignment's right-hand side",
      `let g;
g = function (p) {
  const q = p;
  return q;
};
`,
    ],
    [
      "a call's argument",
      `run(function (p) {
  const q = p;
  return q;
});
`,
    ],
    [
      "an optional call's argument",
      `maybe?.run(function (p) {
  const q = p;
  return q;
});
`,
    ],
    [
      "a conditional's consequent",
      `const h = flag ? (p) => {
  const q = p;
  return q;
} : null;
`,
    ],
    [
      "a conditional's alternate",
      `const h = flag ? null : (p) => {
  const q = p;
  return q;
};
`,
    ],
    [
      "a binary expression's left operand",
      `const pick = function (p) {
  const q = p;
  return q;
} || fallback;
`,
    ],
    [
      "a return statement's argument",
      `function outer() {
  return function (p) {
    const q = p;
    return q;
  };
}
`,
    ],
    [
      "a yield's argument",
      `function* gen() {
  yield function (p) {
    const q = p;
    return q;
  };
}
`,
    ],
    [
      "a sequence expression",
      `0, function (p) {
  const q = p;
  return q;
};
`,
    ],
    [
      "a template literal",
      "const s = `${function (p) {\n  const q = p;\n  return q;\n}}`;\n",
    ],
    [
      "an array literal",
      `const handlers = [
  function (p) {
    const q = p;
    return q;
  },
];
`,
    ],
    [
      "an object spread",
      `const merged = {
  ...wrap(function (p) {
    const q = p;
    return q;
  }),
};
`,
    ],
    [
      "parentheses",
      `const f = (function (p) {
  const q = p;
  return q;
});
`,
    ],
    [
      "a member expression's object",
      `(function (p) {
  const q = p;
  return q;
}).call(null, 1);
`,
    ],
    [
      "an object method",
      `const api = {
  method(p) {
    const q = p;
    return q;
  },
};
`,
    ],
    [
      "a class field initialiser",
      `class Widget {
  handler = (p) => {
    const q = p;
    return q;
  };
}
`,
    ],
    [
      "an exported function declaration",
      `export function f(p) {
  const q = p;
  return q;
}
`,
    ],
    [
      "an exported variable's initialiser",
      `export const g = (p) => {
  const q = p;
  return q;
};
`,
    ],
    [
      "a default-exported function",
      `export default function (p) {
  const q = p;
  return q;
}
`,
    ],
    [
      "a default-exported expression",
      `export default (p) => {
  const q = p;
  return q;
};
`,
    ],
    [
      "a tagged template's tag",
      `(function (p) {
  const q = p;
  return q;
})\`hello\`;
`,
    ],
    [
      "a unary expression's argument",
      `void function (p) {
  const q = p;
  return q;
};
`,
    ],
    [
      "an object property's value",
      `const handlers = {
  onClick: function (p) {
    const q = p;
    return q;
  },
};
`,
    ],
    [
      "a class expression's method",
      `const Widget = class {
  render(p) {
    const q = p;
    return q;
  }
};
`,
    ],
    [
      "a private method",
      `class Widget {
  #render(p) {
    const q = p;
    return q;
  }
}
`,
    ],
    [
      "a concise arrow's body",
      `const outer = (x) => run(function (p) {
  const q = p;
  return q;
});
`,
    ],
    [
      "a for loop's initialiser",
      `for (let step = function (p) {
  const q = p;
  return q;
}, i = 0; i < 1; i++) {
  step(i);
}
`,
    ],
  ];

  for (const [position, source] of NESTED) {
    it(`analyses a function in ${position}`, () => {
      expect(capturedAt(source, "return q;")).toEqual(["p", "q"]);
    });
  }

  it("analyses a function in a TypeScript `as` expression", () => {
    const source = `const f = function (p: number) {
  const q = p;
  return q;
} as Handler;
`;
    expect(capturedAt(source, "return q;", "test.ts")).toEqual(["p", "q"]);
  });

  it("analyses an object getter", () => {
    const source = `const api = {
  get value() {
    const q = 1;
    return q;
  },
};
`;
    expect(capturedAt(source, "return q;")).toEqual(["q"]);
  });

  it("analyses an object setter, parameter included", () => {
    const source = `const api = {
  set value(p) {
    const q = p;
    this.stored = q;
  },
};
`;
    expect(capturedAt(source, "this.stored = q;")).toEqual(["p", "q"]);
  });

  it("analyses a class static block as a frame of its own", () => {
    const source = `class Registry {
  static {
    const q = 1;
    use(q);
  }
}
`;
    expect(capturedAt(source, "use(q);")).toEqual(["q"]);
  });
});

describe("statements nested in other statements", () => {
  it("analyses a labelled loop's body", () => {
    const source = `function scan(list) {
  outer: for (const item of list) {
    const q = item;
    if (q) break outer;
  }
}
`;
    expect(capturedAt(source, "if (q) break outer;")).toEqual([
      "list",
      "item",
      "q",
    ]);
  });

  it("analyses a while loop's body", () => {
    const source = `function countdown(p) {
  while (p > 0) {
    const q = p - 1;
    p = q;
  }
}
`;
    expect(capturedAt(source, "p = q;")).toEqual(["p", "q"]);
  });

  it("analyses a finally block", () => {
    const source = `function guarded(p) {
  try {
    work();
  } finally {
    const q = p;
    log(q);
  }
}
`;
    expect(capturedAt(source, "log(q);")).toEqual(["p", "q"]);
  });

  it("analyses a body whose string statement is not a leading directive", () => {
    const source = `function f(p) {
  const q = p;
  "not a directive";
  return q;
}
`;
    expect(capturedAt(source, "return q;")).toEqual(["p", "q"]);
  });
});

describe("which names a step may capture", () => {
  it("names a shadowed binding once", () => {
    const source = `function f() {
  let x = 1;
  {
    let x = 2;
    use(x);
  }
}
`;
    expect(capturedAt(source, "use(x);")).toEqual(["x"]);
  });

  it("captures an object pattern's rest binding", () => {
    const source = `function f(obj) {
  const { a, ...others } = obj;
  return others;
}
`;
    expect(capturedAt(source, "return others;")).toEqual([
      "obj",
      "a",
      "others",
    ]);
  });

  it("drops a switch's block-scoped bindings after the switch", () => {
    const source = `function f(k) {
  switch (k) {
    case 1:
      let inCase = k;
      use(inCase);
      break;
  }
  return k;
}
function use() {}
f(1);
f(2);
`;
    expect(capturedAt(source, "use(inCase);")).toEqual(["k", "inCase"]);
    expect(capturedAt(source, "return k;")).toEqual(["k"]);
    // Naming `inCase` after the switch would throw a ReferenceError.
    const { code } = instrument(source, { filename: "test.js" });
    expect(() => runInstrumented(code)).not.toThrow();
  });

  it("EXPECTED FAILURE: a binding with a non-ASCII name is captured", () => {
    const source = `function area(r) {
  const π = 3.14159;
  const résultat = π * r * r;
  return résultat;
}
`;
    // Fixture: the ASCII parameter is captured and the program runs.
    const captured = capturedAt(source, "return résultat;");
    expect(captured).toContain("r");
    expectedFailure("π and résultat are captured on the return line", () => {
      expect(captured).toEqual(["r", "π", "résultat"]);
    });
  });
});
