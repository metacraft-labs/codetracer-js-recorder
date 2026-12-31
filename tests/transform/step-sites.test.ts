/**
 * Which statements get a step site.
 *
 * A step is where the debugger can stop, so every statement that runs
 * gets one, however deeply it is nested in other statements, and only
 * statements that run do (`isExecutableModuleItem` /
 * `isExecutableStatement` in `packages/instrumenter/src/visitor.ts`).
 * An empty statement does nothing. So does every TypeScript construct
 * the compiler erases before the program runs: a step on either would
 * stop the debugger on a line where nothing happens.
 *
 * Erased, whether or not an `export` wraps it: interfaces and type
 * aliases, `import type` and `export type { ... }`, ambient `declare`
 * (including `export declare`, `declare module` and `declare global`),
 * a function overload signature (the declaration with no body),
 * `const enum` and `declare enum`, and a namespace whose members are
 * all erased. An `export const`, an `export function` with a body, and
 * an enum that is neither `declare` nor `const enum` still step.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import type { SiteEntry } from "@codetracer/instrumenter";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";
import ts from "typescript";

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
      // The `for` statement and its test (one header step per round,
      // on the test); the `while` statement and its test; the
      // `do…while` test on its last line.
      [1, 2, 2, 3, 5, 5, 6, 8, 9, 10],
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

describe("erased TypeScript declarations get no step", () => {
  // Each program ends in `const unit = 1`, and that line is the last
  // expected step: the declarations before it are erased, so the only
  // lines listed are statements that actually run.
  const ERASED: [string, string, number[]][] = [
    [
      "an exported interface",
      "export interface Shape {\n  area(): number;\n}\nconst unit = 1;\n",
      [4],
    ],
    [
      "an exported type alias",
      "export type Id = string;\nconst unit = 1;\n",
      [2],
    ],
    [
      "an exported default interface",
      "export default interface Shape {\n  area(): number;\n}\nconst unit = 1;\n",
      [4],
    ],
    ["a type-only export", "export type { Id };\nconst unit = 1;\n", [2]],
    [
      "an inline type-only export",
      "export { type Id };\nconst unit = 1;\n",
      [2],
    ],
    [
      "a type-only import",
      'import type { Id } from "./m";\nconst unit = 1;\n',
      [2],
    ],
    [
      "a type-only import-equals",
      'import type Id = require("./m");\nconst unit = 1;\n',
      [2],
    ],
    [
      "an ambient const",
      "declare const ambient: number;\nconst unit = 1;\n",
      [2],
    ],
    [
      "an ambient function",
      "declare function f(): void;\nconst unit = 1;\n",
      [2],
    ],
    [
      "an ambient class",
      "declare class C {\n  m(): void;\n}\nconst unit = 1;\n",
      [4],
    ],
    [
      "an ambient module",
      'declare module "fs" {\n  export function readFile(p: string): void;\n}\nconst unit = 1;\n',
      [4],
    ],
    [
      "an ambient global",
      "declare global {\n  interface Window {\n    x: number;\n  }\n}\nconst unit = 1;\n",
      [6],
    ],
    [
      "an exported ambient const",
      "export declare const ambient: number;\nconst unit = 1;\n",
      [2],
    ],
    [
      "an exported ambient function",
      "export declare function f(): void;\nconst unit = 1;\n",
      [2],
    ],
    [
      "an exported ambient class",
      "export declare class C {}\nconst unit = 1;\n",
      [2],
    ],
    [
      "an exported ambient namespace",
      "export declare namespace N {\n  export const x: number;\n}\nconst unit = 1;\n",
      [4],
    ],
    [
      "a function overload signature",
      "function f(x: string): void;\nfunction f(x: unknown): void {}\nconst unit = 1;\n",
      [2, 3],
    ],
    [
      "an exported function overload signature",
      "export function f(x: string): void;\nexport function f(x: unknown): void {}\nconst unit = 1;\n",
      [2, 3],
    ],
    [
      // SWC parses a default export's function as a FunctionExpression.
      "a default-export function overload signature",
      "export default function f(x: string): void;\nexport default function f(x: unknown): void {}\nconst unit = 1;\n",
      [2, 3],
    ],
    ["a const enum", "const enum E {\n  A,\n}\nconst unit = 1;\n", [4]],
    [
      "an exported const enum",
      "export const enum E {\n  A,\n}\nconst unit = 1;\n",
      [4],
    ],
    ["an ambient enum", "declare enum E {\n  A,\n}\nconst unit = 1;\n", [4]],
    [
      "a type-only exported namespace",
      "export namespace N {\n  export interface I {}\n}\nconst unit = 1;\n",
      [4],
    ],
    [
      "an exported namespace of only a const enum",
      "export namespace N {\n  export const enum E {\n    A,\n  }\n}\nconst unit = 1;\n",
      [6],
    ],
    [
      "an empty exported namespace",
      "export namespace N {}\nconst unit = 1;\n",
      [2],
    ],
  ];

  for (const [what, code, lines] of ERASED) {
    it(`skips ${what}`, () => {
      expect(stepLines(code, "test.ts")).toEqual(lines);
    });
  }

  it("does not name an erased ambient binding on a later step or write", () => {
    const code = "declare const ambient: number;\nconst unit = 1;\n";
    const { manifestSlice } = instrument(code, { filename: "test.ts" });
    const named = manifestSlice.sites.flatMap((site) => [
      ...(site.vars ?? []),
      ...(site.target !== undefined ? [site.target] : []),
    ]);
    expect(named).not.toContain("ambient");
    expect(stepLines(code, "test.ts")).toEqual([2]);
  });

  it("does not record a write of an ambient initializer", () => {
    const code = "declare const x = 1;\nconst y = 2;\n";
    const { manifestSlice } = instrument(code, { filename: "test.ts" });
    const writes = manifestSlice.sites
      .filter((site) => site.kind === "write")
      .map((site) => site.target);
    expect(writes).toEqual(["y"]);
    expect(stepLines(code, "test.ts")).toEqual([2]);
  });
});

describe("erased declarations nested in functions and blocks get no step", () => {
  it("skips an overload signature in a function body", () => {
    const code = `function outer() {
  function f(x: string): void;
  function f(x: unknown): void {
    return;
  }
  return 1;
}
`;
    // Line 1 is the module step on `outer`. Line 2 is the overload.
    expect(stepLines(code, "test.ts")).toEqual([1, 3, 4, 6]);
  });

  it("skips an overload signature in a nested block", () => {
    const code = `function outer() {
  if (true) {
    function f(x: string): void;
    function f(x: unknown): void {
      return;
    }
  }
  return 1;
}
`;
    expect(stepLines(code, "test.ts")).toEqual([1, 2, 4, 5, 8]);
  });

  it("skips a const enum in a function and still steps a plain enum there", () => {
    const code = `function outer() {
  const enum E { A }
  enum F { B }
  return 1;
}
`;
    expect(stepLines(code, "test.ts")).toEqual([1, 3, 4]);
  });

  it("skips an ambient declaration in a function body", () => {
    const code = `function outer() {
  declare const inner: number;
  return 1;
}
`;
    const { manifestSlice } = instrument(code, { filename: "test.ts" });
    const named = manifestSlice.sites.flatMap((site) => site.vars ?? []);
    expect(named).not.toContain("inner");
    expect(stepLines(code, "test.ts")).toEqual([1, 3]);
  });

  it("skips an ambient declaration in a block", () => {
    const code = `{
  declare const inner: number;
  const y = 1;
}
`;
    const { manifestSlice } = instrument(code, { filename: "test.ts" });
    const named = manifestSlice.sites.flatMap((site) => [
      ...(site.vars ?? []),
      ...(site.target !== undefined ? [site.target] : []),
    ]);
    expect(named).not.toContain("inner");
    expect(stepLines(code, "test.ts")).toEqual([1, 3]);
  });
});

describe("executable exports and enums still get steps", () => {
  const LIVE: [string, string, number[]][] = [
    ["an exported const", "export const unit = 1;\nconst other = 2;\n", [1, 2]],
    [
      "an exported function with a body",
      "export function f() {\n  return 1;\n}\nconst unit = 1;\n",
      [1, 2, 4],
    ],
    [
      "an exported class",
      "export class C {\n  m() {\n    return 1;\n  }\n}\nconst unit = 1;\n",
      [1, 3, 6],
    ],
    ["a plain enum", "enum E { A }\nconst unit = 1;\n", [1, 2]],
    [
      "a default-exported function with a body",
      "export default function f() {\n  return 1;\n}\nconst unit = 1;\n",
      [1, 2, 4],
    ],
    ["an exported enum", "export enum E { A }\nconst unit = 1;\n", [1, 2]],
    [
      "an exported namespace with a value",
      "export namespace N {\n  export const x = 1;\n}\nconst unit = 1;\n",
      [1, 4],
    ],
    [
      "a nested value namespace",
      "export namespace N {\n  export namespace M {\n    export const x = 1;\n  }\n}\nconst unit = 1;\n",
      [1, 6],
    ],
    [
      "a qualified value namespace",
      "export namespace N.M {\n  export const x = 1;\n}\nconst unit = 1;\n",
      [1, 4],
    ],
    [
      "an enum inside an exported namespace",
      "export namespace N {\n  export enum E { A }\n}\nconst unit = 1;\n",
      [1, 4],
    ],
    [
      "a plain enum inside a function",
      "function outer() {\n  enum E { A }\n  return 1;\n}\n",
      [1, 2, 3],
    ],
  ];

  for (const [what, code, lines] of LIVE) {
    it(`steps ${what}`, () => {
      expect(stepLines(code, "test.ts")).toEqual(lines);
    });
  }

  // A bare namespace is not given a step of its own today, value or not.
  // The following statement still is. Exporting the namespace is what
  // makes the namespace line itself a step (see the case above).
  it("keeps the step on the statement after a bare value namespace", () => {
    const code = "namespace N {\n  export const x = 1;\n}\nconst unit = 1;\n";
    expect(stepLines(code, "test.ts")).toEqual([4]);
  });
});

/**
 * TypeScript requires a function's implementation to follow its overload
 * signatures immediately
 * (https://www.typescriptlang.org/docs/handbook/2/functions.html#function-overloads).
 * A `__ct.step` between the last signature and the implementation is
 * `error TS2391: Function implementation is missing or not immediately
 * following the declaration.` The implementation is hoisted, so the
 * step belongs before the first signature of the group and still names
 * the implementation's own line, column and locals.
 */
describe("an overload group's implementation step sits before its first signature", () => {
  const MODULE = `function f(x: string): number;
function f(x: number): number;
function f(x: unknown): number {
  return 1;
}
`;

  it("emits the module-level implementation step before the first signature", () => {
    assertOverloadStepBeforeGroup(MODULE, {
      firstSignature: "function f(x: string): number;",
      implementation: "function f(x: unknown): number",
      implLine: 3,
      implCol: 0,
    });
  });

  it("emits an exported implementation step before the first exported signature", () => {
    const code = `export function f(x: string): number;
export function f(x: unknown): number {
  return 1;
}
`;
    assertOverloadStepBeforeGroup(code, {
      firstSignature: "export function f(x: string): number;",
      implementation: "export function f(x: unknown): number",
      implLine: 2,
      implCol: 0,
    });
  });

  it("emits a default-export implementation step before the first default-export signature", () => {
    const code = `export default function f(x: string): number;
export default function f(x: unknown): number {
  return 1;
}
`;
    assertOverloadStepBeforeGroup(code, {
      firstSignature: "export default function f(x: string): number;",
      implementation: "export default function f(x: unknown): number",
      implLine: 2,
      implCol: 0,
    });
  });

  it("emits the implementation step before the first signature in a function body", () => {
    const code = `function outer() {
  const seen = 1;
  function f(x: string): number;
  function f(x: unknown): number {
    return seen;
  }
  return f("a");
}
`;
    assertOverloadStepBeforeGroup(code, {
      firstSignature: "function f(x: string): number;",
      implementation: "function f(x: unknown): number",
      implLine: 4,
      implCol: 2,
      locals: ["seen"],
    });
  });

  it("emits the implementation step before the first signature in a block", () => {
    const code = `function outer() {
  if (true) {
    function f(x: string): number;
    function f(x: unknown): number {
      return 1;
    }
  }
}
`;
    assertOverloadStepBeforeGroup(code, {
      firstSignature: "function f(x: string): number;",
      implementation: "function f(x: unknown): number",
      implLine: 4,
      implCol: 4,
    });
  });

  it("places each of two overload groups' steps before that group's first signature", () => {
    const code = `function f(x: string): number;
function f(x: unknown): number {
  return 1;
}
function g(x: string): number;
function g(x: unknown): number {
  return 2;
}
`;
    const { code: emitted } = instrument(code, { filename: "test.ts" });
    assertOverloadStepBeforeGroup(code, {
      firstSignature: "function f(x: string): number;",
      implementation: "function f(x: unknown): number",
      implLine: 2,
      implCol: 0,
    });
    assertOverloadStepBeforeGroup(code, {
      firstSignature: "function g(x: string): number;",
      implementation: "function g(x: unknown): number",
      implLine: 6,
      implCol: 0,
    });
    const lines = emittedLines(emitted);
    const fImpl = lines.findIndex((line) =>
      line.startsWith("function f(x: unknown): number"),
    );
    const gSig = lines.findIndex((line) =>
      line.startsWith("function g(x: string): number;"),
    );
    expect(fImpl).toBeGreaterThan(-1);
    expect(gSig).toBeGreaterThan(fImpl);
    expect(
      lines.slice(fImpl, gSig).some((line) => line.startsWith("__ct.step(")),
    ).toBe(true);
  });

  it("places an overload group's step after an ordinary statement and before the first signature", () => {
    const code = `const unit = 1;
function f(x: string): number;
function f(x: unknown): number {
  return unit;
}
`;
    const { code: emitted, manifestSlice } = instrument(code, {
      filename: "test.ts",
    });
    const lines = emittedLines(emitted);
    const unit = lines.findIndex((line) => line.startsWith("const unit"));
    const firstSig = lines.findIndex((line) =>
      line.startsWith("function f(x: string): number;"),
    );
    expect(unit).toBeGreaterThan(-1);
    expect(firstSig).toBeGreaterThan(unit);
    expect(stepCallBefore(lines, unit)).toBeDefined();
    expect(stepCallBefore(lines, firstSig)).toBeDefined();
    const implStep = stepOnLine(manifestSlice.sites, 3);
    expect(implStep.col).toBe(0);
    expect(implStep.vars).toEqual(["unit"]);
  });

  it("type-checks the instrumented overload output with the lockfile typescript package", () => {
    const requireFromRepo = createRequire(
      path.join(path.resolve(__dirname, "..", ".."), "package.json"),
    );
    const tsPackage = requireFromRepo.resolve("typescript/package.json");
    expect(tsPackage).toBe(
      path.join(
        path.resolve(__dirname, "..", ".."),
        "node_modules",
        "typescript",
        "package.json",
      ),
    );

    const source = `function f(x: string): number;
function f(x: number): number;
function f(x: unknown): number {
  return 1;
}
const n: number = f("a");
`;
    expect(
      typecheckDiagnostics(source).map((d) => `${d.code}: ${d.message}`),
    ).toEqual([]);

    const { code } = instrument(source, { filename: "overloads.ts" });
    const diagnostics = typecheckDiagnostics(code);
    expect(diagnostics.filter((d) => d.code === 2391)).toEqual([]);
    expect(diagnostics.map((d) => `${d.code}: ${d.message}`)).toEqual([]);
  });

  it("leaves a declare function and an ordinary function as they are", () => {
    const declared = `declare function f(x: string): number;
const unit = 1;
`;
    const declaredOut = instrument(declared, { filename: "test.ts" }).code;
    const declaredLines = emittedLines(declaredOut);
    const declareIdx = declaredLines.findIndex((line) =>
      line.startsWith("declare function f"),
    );
    expect(declareIdx).toBeGreaterThan(-1);
    expect(stepCallBefore(declaredLines, declareIdx)).toBeUndefined();

    const ordinary = `function f(x: unknown): number {
  return 1;
}
`;
    const ordinaryOut = instrument(ordinary, { filename: "test.ts" }).code;
    const ordinaryLines = emittedLines(ordinaryOut);
    const implIdx = ordinaryLines.findIndex((line) =>
      line.startsWith("function f(x: unknown): number"),
    );
    expect(implIdx).toBeGreaterThan(-1);
    expect(stepCallBefore(ordinaryLines, implIdx)).toBeDefined();
  });
});

/** Non-empty trimmed lines of instrumented output. */
function emittedLines(code: string): string[] {
  return code
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
}

function stepOnLine(sites: SiteEntry[], line: number): SiteEntry {
  const matches = sites.filter(
    (site) => site.kind === "step" && site.line === line,
  );
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

/**
 * The implementation's step is emitted before the group's first
 * signature, nothing stands between the last signature and the
 * implementation, and the site still names the implementation.
 */
function assertOverloadStepBeforeGroup(
  source: string,
  expected: {
    firstSignature: string;
    implementation: string;
    implLine: number;
    implCol: number;
    locals?: string[];
  },
): void {
  const { code, manifestSlice } = instrument(source, { filename: "test.ts" });
  const lines = emittedLines(code);
  const firstSig = lines.findIndex((line) =>
    line.startsWith(expected.firstSignature),
  );
  const impl = lines.findIndex(
    (line, index) =>
      index > firstSig && line.startsWith(expected.implementation),
  );
  expect(firstSig).toBeGreaterThan(-1);
  expect(impl).toBeGreaterThan(firstSig);
  const step = stepCallBefore(lines, firstSig);
  expect(step).toBeDefined();
  expect(
    lines.slice(firstSig, impl).some((line) => line.startsWith("__ct.step(")),
  ).toBe(false);

  const site = stepOnLine(manifestSlice.sites, expected.implLine);
  expect(site.col).toBe(expected.implCol);
  if (expected.locals) {
    expect(site.vars).toEqual(expected.locals);
    expect(step).toContain(expected.locals.join(", "));
  }
}

/**
 * The `__ct.step` call immediately before `lines[index]`. A step that
 * captures locals is printed across several lines, so the call is the
 * nearest preceding line that starts with `__ct.step(`.
 */
function stepCallBefore(lines: string[], index: number): string | undefined {
  for (let i = index - 1; i >= 0; i--) {
    if (lines[i]!.startsWith("__ct.step(")) {
      return lines.slice(i, index).join(" ");
    }
    if (
      !lines[i]!.startsWith("__ct.") &&
      lines[i] !== "]);" &&
      !/^[\w$]+,?$/.test(lines[i]!)
    ) {
      return undefined;
    }
  }
  return undefined;
}

/**
 * Ambient `__ct` declarations matching the calls the instrumenter emits,
 * so a type-check of instrumented output reports only defects in that
 * output. `ret` is `any` because it returns the program's own value; `unwind` is
 * optional because the guard calls it only where the runtime has it.
 */
const CT_STUB = `declare const __ct: {
  step(siteId: number, locals?: readonly unknown[]): void;
  enter(fnId: number, args: IArguments | readonly unknown[]): void;
  ret(fnId: number, value?: unknown): any;
  unwind?(fnId: number, exception: unknown): unknown;
  write(siteId: number, value?: unknown): void;
};
`;

/** Flattened diagnostics from `typescript` (`strict`, `noEmit`) on `source`. */
function typecheckDiagnostics(
  source: string,
): Array<{ code: number; message: string }> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-overload-"));
  try {
    const file = path.join(dir, "overloads.ts");
    const stub = path.join(dir, "ct-runtime.d.ts");
    fs.writeFileSync(file, source);
    fs.writeFileSync(stub, CT_STUB);
    const program = ts.createProgram([file, stub], {
      strict: true,
      noEmit: true,
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.ES2022,
      moduleResolution: ts.ModuleResolutionKind.Node10,
    });
    return ts.getPreEmitDiagnostics(program).map((diagnostic) => ({
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n"),
    }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
