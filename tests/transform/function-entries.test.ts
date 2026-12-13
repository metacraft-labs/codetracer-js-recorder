/**
 * What the manifest says about each instrumented function: its name,
 * its parameters, and where it is called and returns.
 *
 * The name is what the call stack shows, and `params` lists the
 * bindings `__ct.enter` records as the call's arguments, so a function
 * whose parameters are recorded as placeholders, or with no name, shows
 * a call stack the program's author cannot read.
 */

import { describe, it, expect } from "vitest";
import { instrument } from "@codetracer/instrumenter";
import type { FunctionEntry } from "@codetracer/instrumenter";

function functionsOf(code: string, filename = "test.js"): FunctionEntry[] {
  return instrument(code, { filename }).manifestSlice.functions;
}

/** The one function named `name`; fails unless there is exactly one. */
function functionNamed(
  code: string,
  name: string,
  filename = "test.js",
): FunctionEntry {
  const fns = functionsOf(code, filename).filter((f) => f.name === name);
  expect(
    fns,
    `one function named ${name} in ${JSON.stringify(functionsOf(code, filename))}`,
  ).toHaveLength(1);
  return fns[0]!;
}

describe("function names", () => {
  it("names a method with a string key by its key", () => {
    const code = `const api = {
  "fetch-user"(id) {
    return id;
  },
};
class Store {
  "save item"(item) {
    return item;
  }
}
`;
    expect(functionNamed(code, "fetch-user").params).toEqual(["id"]);
    expect(functionNamed(code, "save item").params).toEqual(["item"]);
  });

  it("names an object getter and setter after their property", () => {
    const code = `const box = {
  get size() {
    return 1;
  },
  set size(value) {
    this.stored = value;
  },
};
`;
    expect(functionNamed(code, "get size").params).toBeUndefined();
    expect(functionNamed(code, "set size").params).toEqual(["value"]);
  });
});

describe("function parameters", () => {
  it("lists the bindings an arrow's patterns introduce", () => {
    const code = "const f = ({ a, b: renamed }, [c, ...rest], d = 1) => a;\n";
    expect(functionNamed(code, "<arrow>").params).toEqual([
      "a",
      "renamed",
      "c",
      "rest",
      "d",
    ]);
  });

  it("lists a TypeScript parameter property by its name", () => {
    const code = `class Point {
  constructor(public x: number, private readonly y: number, z: number) {}
}
`;
    const ctor = functionsOf(code, "test.ts").find(
      (f) => f.name === "constructor" || f.name.includes("Point"),
    );
    expect(ctor, JSON.stringify(functionsOf(code, "test.ts"))).toBeDefined();
    expect(ctor!.params).toEqual(["x", "y", "z"]);
  });

  it("lists a method's, a class method's and a constructor's parameters", () => {
    const code = `const api = {
  method(a, b) {
    return a + b;
  },
};
class Store {
  constructor(name) {
    this.name = name;
  }
  save(item, options) {
    return item;
  }
}
`;
    const fns = functionsOf(code);
    expect(fns.find((f) => f.name === "method")?.params).toEqual(["a", "b"]);
    expect(fns.find((f) => f.name === "save")?.params).toEqual([
      "item",
      "options",
    ]);
    expect(fns.find((f) => f.name === "constructor")?.params).toEqual(["name"]);
  });
});

describe("parameter writes", () => {
  it("writes each named parameter, but not a rest parameter's spread", () => {
    const code = "function f(first, ...rest) {\n  return rest.length;\n}\n";
    const { code: out, manifestSlice } = instrument(code, {
      filename: "test.js",
    });
    const targets = manifestSlice.sites
      .filter((s) => s.kind === "write")
      .map((s) => s.target);
    expect(targets).toContain("first");
    // `...rest` is not a binding name, and `__ct.write(id, ...rest)`
    // would pass the array's elements instead of the array.
    expect(targets.filter((t) => t?.startsWith("..."))).toEqual([]);
    expect(out).not.toMatch(/__ct\.write\(\d+,\s*\.\.\./);
  });
});

describe("call and return sites", () => {
  it("records a body's implicit return at the end of the body", () => {
    const code = "function f() {\n  work();\n}\nf();\n";
    const { manifestSlice } = instrument(code, { filename: "test.js" });
    const fnId = manifestSlice.functions.findIndex((fn) => fn.name === "f");
    const returns = manifestSlice.sites.filter(
      (s) => s.kind === "return" && s.fnId === fnId,
    );
    // Just past the closing brace on line 3.
    expect(returns.map(({ line, col }) => ({ line, col }))).toEqual([
      { line: 3, col: 1 },
    ]);
  });

  it("records where a concise arrow returns: at its body", () => {
    const code = "const double = (x) =>\n  x * 2;\n";
    const { manifestSlice } = instrument(code, { filename: "test.js" });
    const fnId = manifestSlice.functions.findIndex((f) => f.name === "<arrow>");
    expect(fnId).toBeGreaterThanOrEqual(0);
    const returns = manifestSlice.sites.filter(
      (s) => s.kind === "return" && s.fnId === fnId,
    );
    expect(returns.map(({ line, col }) => ({ line, col }))).toEqual([
      { line: 2, col: 2 },
    ]);
    const calls = manifestSlice.sites.filter(
      (s) => s.kind === "call" && s.fnId === fnId,
    );
    expect(calls.map(({ line, col }) => ({ line, col }))).toEqual([
      { line: 1, col: 15 },
    ]);
  });
});
