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

/** The 1-based line of `source` holding `marker`. */
function lineOf(source: string, marker: string): number {
  const offset = source.indexOf(marker);
  if (offset < 0)
    throw new Error(`${JSON.stringify(marker)} is not in the source`);
  return source.slice(0, offset).split("\n").length;
}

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
  const line = lineOf(source, marker);
  const { manifestSlice } = instrument(source, { filename, stepLocals: true });
  const steps = manifestSlice.sites.filter(
    (s: SiteEntry) => s.kind === "step" && s.line === line,
  );
  if (steps.length === 0) throw new Error(`no step site on line ${line}`);
  return steps[0]!.vars ?? [];
}

/**
 * Run instrumented code against a `__ct` that records nothing but hands
 * every step's site id and captured values to `onStep`.
 */
function runInstrumented(
  code: string,
  onStep: (siteId: number, locals?: unknown[]) => void = () => {},
): void {
  const ct = {
    step(siteId: number, locals?: unknown[]) {
      onStep(siteId, locals);
    },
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

  // A block's own `let`, `const` or `class` binds its name from the start
  // of the block, in its temporal dead zone: a step before the declaration
  // that named the outer binding of that name would read the inner one and
  // throw, so it names neither.
  const SHADOWED_AHEAD: [string, string, string, string[]][] = [
    [
      "a let in a plain block",
      `function f() {
  let x = 1;
  {
    use(0);
    let x = 2;
    use(x);
  }
  return x;
}
function use() {}
f();
`,
      "use(0);",
      [],
    ],
    [
      "a const in an if branch",
      `function f(x) {
  if (x) {
    use(1);
    const x = 3;
    use(x);
  }
  return x;
}
function use() {}
f(1);
`,
      "use(1);",
      [],
    ],
    [
      "a class in a loop body",
      `function f() {
  let C = 0;
  for (let i = 0; i < 2; i++) {
    use(i);
    class C {}
    use(C);
  }
  return C;
}
function use() {}
f();
`,
      "use(i);",
      ["i"],
    ],
    [
      "a let in a later case of a switch",
      `function f(k) {
  let v = k;
  switch (k) {
    case 1:
      use(k);
      break;
    case 2:
      let v = 2;
      use(v);
  }
  return v;
}
function use() {}
f(1);
f(2);
`,
      "use(k);",
      ["k"],
    ],
    [
      "a let in a catch block",
      `function f() {
  let m = 1;
  try {
    throw 0;
  } catch (e) {
    use(e);
    let m = 2;
    use(m);
  }
  return m;
}
function use() {}
f();
`,
      "use(e);",
      ["e"],
    ],
  ];
  for (const [what, source, marker, names] of SHADOWED_AHEAD) {
    it(`does not name an outer binding ahead of ${what} that shadows it`, () => {
      expect(capturedAt(source, marker)).toEqual(names);
      const { code } = instrument(source, {
        filename: "test.js",
        stepLocals: true,
      });
      expect(() => runInstrumented(code)).not.toThrow();
    });
  }

  it("does not name an outer binding ahead of a using declaration that shadows it", () => {
    // The JavaScript parser does not take `using`, TypeScript does; Node 22
    // cannot run it, so only the captured names are checked.
    const source = `function f(r) {
  {
    use(1);
    using r = open();
    use(r);
  }
  return r;
}
`;
    expect(capturedAt(source, "use(1);", "test.ts")).toEqual([]);
    // After its declaration the step names the block's own binding.
    expect(capturedAt(source, "use(r);", "test.ts")).toEqual(["r"]);
    expect(capturedAt(source, "return r;", "test.ts")).toEqual(["r"]);
  });

  it("names the binding of a using declaration in a for head", () => {
    // TypeScript, as above; captured names only. The parser does not
    // take `for (using r = …; …)`, so only the for…of form is tested.
    const source = `function f(xs: Disposable[]) {
  for (using x of xs) {
    use(x);
  }
}
`;
    expect(capturedAt(source, "use(x);", "test.ts")).toEqual(["xs", "x"]);
  });

  it("does not name an outer binding ahead of a TypeScript enum that shadows it", () => {
    const source = `function f(E: number) {
  {
    use(1);
    enum E { A }
    use(E.A);
  }
  return E;
}
`;
    expect(capturedAt(source, "use(1);", "test.ts")).toEqual([]);
    expect(capturedAt(source, "return E;", "test.ts")).toEqual(["E"]);
  });

  it("does not name a binding of an earlier switch case in a later case", () => {
    // f(2) jumps to case 2 without running case 1's declaration, so `v`
    // is in its temporal dead zone there.
    const source = `function f(k) {
  switch (k) {
    case 1:
      let v = 1;
      use(v);
      break;
    case 2:
      use(0);
  }
  return k;
}
function use() {}
f(2);
f(1);
`;
    expect(capturedAt(source, "use(v);")).toEqual(["k", "v"]);
    expect(capturedAt(source, "use(0);")).toEqual(["k"]);
    const { code } = instrument(source, {
      filename: "test.js",
      stepLocals: true,
    });
    expect(() => runInstrumented(code)).not.toThrow();
  });

  it("names the outer binding again after the block that shadowed it", () => {
    const source = `function f() {
  let x = 1;
  let C = 0;
  {
    let x = 2;
    class C {}
    use(x, C);
  }
  return [x, C];
}
`;
    expect(capturedAt(source, "use(x, C);")).toEqual(["x"]);
    expect(capturedAt(source, "return [x, C];")).toEqual(["x", "C"]);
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

  // JavaScript names are Unicode: an IdentifierName is a code point with
  // the ID_Start property, `$` or `_`, then any of ID_Continue code
  // points, `$`, ZWNJ and ZWJ
  // (https://tc39.es/ecma262/#sec-names-and-keywords). A binding so named
  // is as much a local as `r`; dropping it hides that variable from the
  // State panel on every step.
  const AREA = `function area(r) {
  const π = 3.14159;
  const résultat = π * r * r;
  return résultat;
}
area(2);
`;

  it("captures a binding with a non-ASCII name", () => {
    expect(capturedAt(AREA, "return résultat;")).toEqual([
      "r",
      "π",
      "résultat",
    ]);
  });

  it("hands a non-ASCII binding's value to its step", () => {
    const { code, manifestSlice } = instrument(AREA, {
      filename: "test.js",
      stepLocals: true,
    });
    const line = lineOf(AREA, "return résultat;");
    const index = manifestSlice.sites.findIndex(
      (s: SiteEntry) => s.kind === "step" && s.line === line,
    );
    expect(index).toBeGreaterThanOrEqual(0);
    // A site's id is the slice's first site id (absent means 0, as
    // `mergeManifestSlices` reads it) plus its index in `sites`.
    const siteId = (manifestSlice.siteIdBase ?? 0) + index;
    const stepped: unknown[][] = [];
    runInstrumented(code, (id, locals) => {
      if (id === siteId) stepped.push(locals ?? []);
    });
    expect(stepped).toEqual([[2, 3.14159, 3.14159 * 2 * 2]]);
  });

  // Every binding form reaches the one name check, so each must keep a
  // non-ASCII binder. Each program declares its names in its first
  // function and steps on the line holding the marker.
  const UNICODE_BINDERS: [string, string, string, string[]][] = [
    [
      "a parameter",
      `function f(δ) {
  return δ;
}
`,
      "return δ;",
      ["δ"],
    ],
    [
      "a var, after the block that declared it",
      `function f(k) {
  if (k) {
    var größe = k;
  }
  return größe;
}
`,
      "return größe;",
      ["k", "größe"],
    ],
    [
      "a let",
      `function f() {
  let zähler = 0;
  return zähler;
}
`,
      "return zähler;",
      ["zähler"],
    ],
    [
      "destructuring, rest included",
      `function f(obj) {
  const { ä, b: [ö], ...übrig } = obj;
  return ä;
}
`,
      "return ä;",
      ["obj", "ä", "ö", "übrig"],
    ],
    [
      "a loop binder",
      `function f(xs) {
  for (const ключ of xs) {
    use(ключ);
  }
}
`,
      "use(ключ);",
      ["xs", "ключ"],
    ],
    [
      "a catch parameter",
      `function f() {
  try {
    g();
  } catch (エラー) {
    log(エラー);
  }
}
`,
      "log(エラー);",
      ["エラー"],
    ],
    [
      "a name outside the Basic Multilingual Plane",
      `function f() {
  const 𝑥 = 1;
  return 𝑥;
}
`,
      "return 𝑥;",
      ["𝑥"],
    ],
    [
      // A name is more than a run of letters: ID_Continue also holds the
      // marks a script combines with its letters, here a virama and a
      // vowel sign. A check for letters only would drop this name.
      "a name whose letters carry combining marks",
      `function f() {
  const नमस्ते = 1;
  return नमस्ते;
}
`,
      "return नमस्ते;",
      ["नमस्ते"],
    ],
    [
      "a name joined by a zero-width non-joiner",
      "function f() {\n  const a\u200cb = 1;\n  return a\u200cb;\n}\n",
      "return a\u200cb;",
      ["a\u200cb"],
    ],
    [
      // `$` has neither Unicode property and `_` is no ID_Start: the
      // grammar adds both by name.
      "`$` and `_` anywhere in a name",
      `function f($el, _priv, a$b) {
  return $el;
}
`,
      "return $el;",
      ["$el", "_priv", "a$b"],
    ],
    [
      // An escape spells the same name: SWC hands the analysis the name
      // it spells, which the step can then name directly.
      "names spelled with Unicode escapes",
      `function f(\\u03b4) {
  const caf\\u{e9} = \\u03b4;
  return caf\\u{e9};
}
`,
      "return caf\\u{e9};",
      ["δ", "café"],
    ],
  ];

  for (const [form, source, marker, names] of UNICODE_BINDERS) {
    it(`captures ${form}`, () => {
      expect(capturedAt(source, marker)).toEqual(names);
    });
  }
});
