/**
 * Capturing a value must not change what the program does.
 *
 * The encoder reads an object's own properties as property descriptors: a
 * data property is recorded by its value, and an accessor property is
 * recorded as `[getter]` without its getter being called. Calling a getter
 * during capture runs program code the program never ran, so a getter with a
 * side effect (a counter, a lazy initialiser) makes the recorded run differ
 * from the unrecorded one. For the same reason a Proxy is recorded as
 * `[Proxy]` without running any of its traps where the platform can tell one
 * apart (Node's `util.types.isProxy`), no conversion method of the program is
 * called (`toString`, `toJSON`, `valueOf`, `Symbol.toPrimitive`), and the
 * built-ins the encoder reads with (Map and Set iteration among them) are the
 * ones the runtime captured when it loaded, not ones the program replaced.
 *
 * Every `__ct` runtime is held to it (AGENTS.md, "There are THREE
 * implementations of the `__ct` runtime"): the runtime package's encoder and
 * the browser runtime's are called directly here, and the runner `record`
 * generates is recorded end to end. The stub `instrument --browser` writes
 * has its own tests in `tests/cli/browser-runtime-stub.test.ts`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import { createRequire } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

import {
  createRuntime,
  createValueEncoder as createInNode,
  encodeValue as encodeInNode,
  SPAN_STATUS_OK,
  startRecording,
  stringifyBatchJson,
} from "@codetracer/runtime";
import type {
  EncodedValue,
  EventBatch,
  TraceManifest,
  ValueEncodeOptions,
  ValueEncoder,
} from "@codetracer/runtime";
import {
  createBrowserRuntime,
  encodeValue as encodeInBrowser,
  type BrowserTransport,
} from "../../packages/runtime-browser/src/index.js";
import { createValueEncoder as createInBrowser } from "../../packages/runtime-browser/src/value-encoder.js";
import { record, traceDirOf } from "../helpers/cli.js";
import {
  ctPrintFull,
  findCtFile,
  requireCtPrint,
  type CtFullBundle,
  type CtFullValue,
} from "../helpers/ct-print.js";
import { runnerEncoding } from "../cli/recorded-values.js";

type Encode = (value: unknown) => EncodedValue;
type Field = { name: string; value: EncodedValue };

/** The two encoders a test can call: the Node runtime's and the browser's. */
const ENCODERS: Array<[string, Encode]> = [
  ["the runtime package", (value) => encodeInNode(value)],
  ["the browser runtime", (value) => encodeInBrowser(value)],
];

/** The fields of an encoded struct. */
function fieldsOf(encoded: EncodedValue): Field[] {
  expect(encoded.typeKind).toBe("Struct");
  return (encoded.value as { fields: Field[] }).fields;
}

/** Calls of the program's code, by name, while a test watches. */
type Calls = Record<string, number>;

function counter(): { calls: Calls; count: (name: string) => void } {
  const calls: Calls = {};
  return {
    calls,
    count: (name) => {
      calls[name] = (calls[name] ?? 0) + 1;
    },
  };
}

const GETTER: EncodedValue = { value: "[getter]", typeKind: "Raw" };
const PROXY: EncodedValue = { value: "[Proxy]", typeKind: "Raw" };

describe("test_capture_does_not_call_a_getter", () => {
  for (const [where, encode] of ENCODERS) {
    it(`control: a data property is recorded by its value (${where})`, () => {
      expect(fieldsOf(encode({ counted: 42 }))).toEqual([
        { name: "counted", value: { value: 42, typeKind: "Int" } },
      ]);
    });

    it(`capturing an object does not call its getter and records [getter] (${where})`, () => {
      const { calls, count } = counter();
      const obj = {
        get counted(): number {
          count("getter");
          return 42;
        },
      };
      const fields = fieldsOf(encode(obj));
      expect(calls, "the encoder called the getter while capturing").toEqual(
        {},
      );
      expect(fields).toEqual([{ name: "counted", value: GETTER }]);
    });
  }
});

describe("value capture runs no program code", () => {
  for (const [where, encode] of ENCODERS) {
    it(`records accessors in arrays, nested objects and an error's message as [getter] (${where})`, () => {
      const { calls, count } = counter();
      const array = [1, 2];
      Object.defineProperty(array, 1, {
        enumerable: true,
        get() {
          count("element getter");
          return 2;
        },
      });
      class LoudError extends Error {
        get message(): string {
          count("message getter");
          return "loud";
        }
      }
      function named(): void {}
      Object.defineProperty(named, "name", {
        get() {
          count("name getter");
          return "named";
        },
      });
      const encoded = encode({
        array,
        nested: { inner: array },
        error: new LoudError(),
        named,
      });
      expect(calls).toEqual({});
      expect(fieldsOf(encoded)).toEqual([
        {
          name: "array",
          value: {
            value: [{ value: 1, typeKind: "Int" }, GETTER],
            typeKind: "Seq",
          },
        },
        {
          name: "nested",
          value: {
            value: {
              fields: [
                {
                  name: "inner",
                  value: {
                    value: [{ value: 1, typeKind: "Int" }, GETTER],
                    typeKind: "Seq",
                  },
                },
              ],
            },
            typeKind: "Struct",
          },
        },
        { name: "error", value: { value: "[getter]", typeKind: "Error" } },
        {
          name: "named",
          value: { value: "[getter]", typeKind: "FunctionKind" },
        },
      ]);
    });

    it(`calls no conversion method of the program (${where})`, () => {
      const { calls, count } = counter();
      const converting = {
        toString(): string {
          count("toString");
          return "s";
        },
        toJSON(): string {
          count("toJSON");
          return "j";
        },
        valueOf(): number {
          count("valueOf");
          return 1;
        },
        [Symbol.toPrimitive](): string {
          count("Symbol.toPrimitive");
          return "p";
        },
      };
      const date = new Date(0);
      for (const method of ["toISOString", "toString", "toJSON", "valueOf"]) {
        Object.defineProperty(date, method, {
          value: () => {
            count(`date ${method}`);
            return "x";
          },
        });
      }
      const regExp = /a+/gi;
      for (const property of ["source", "flags", "global", "ignoreCase"]) {
        Object.defineProperty(regExp, property, {
          get() {
            count(`regExp ${property}`);
            return "x";
          },
        });
      }
      Object.defineProperty(regExp, "toString", {
        value: () => {
          count("regExp toString");
          return "x";
        },
      });
      const encoded = encode([
        converting,
        new Map([[converting, converting]]),
        new Set([converting]),
        date,
        regExp,
        10n,
        Symbol("s"),
      ]);
      expect(calls).toEqual({});
      const elements = encoded.value as EncodedValue[];
      // The methods are own enumerable data properties, so they are fields,
      // recorded by name; `Symbol.toPrimitive` is a symbol key, not a field.
      const method = (name: string): Field => ({
        name,
        value: { value: name, typeKind: "FunctionKind" },
      });
      expect(fieldsOf(elements[0])).toEqual([
        method("toString"),
        method("toJSON"),
        method("valueOf"),
      ]);
      expect(elements.slice(3)).toEqual([
        { value: "1970-01-01T00:00:00.000Z", typeKind: "Raw" },
        { value: "/a+/gi", typeKind: "Raw" },
        { value: "10", typeKind: "BigInt" },
        { value: "Symbol(s)", typeKind: "Raw" },
      ]);
    });

    it(`reads with the built-ins it captured, not ones the program replaced (${where})`, () => {
      const value = {
        map: new Map<unknown, unknown>([["k", { v: 1 }]]),
        set: new Set([7]),
        date: new Date(0),
        regExp: /b/y,
        error: new Error("boom"),
        text: "y".repeat(1500),
        list: [1.5, [2]],
      };
      const expected = encode(value);
      const { calls, count } = counter();
      const encoded = withReplacedBuiltIns(count, () => encode(value));
      expect(calls, "replaced built-ins the encoder called").toEqual({});
      expect(encoded).toEqual(expected);
      // Fixture: the replacements count calls (the encoder's own result
      // above was made without them).
      const fixture = new Map([[1, 2]]);
      withReplacedBuiltIns(count, () => fixture.forEach(() => {}));
      expect(calls).toEqual({ "Map.prototype.forEach": 1 });
    });
  }

  it("records a Proxy as [Proxy] and runs none of its traps (the runtime package)", () => {
    const { calls, count } = counter();
    const handler = countingHandler(count);
    function target(): void {}
    const proxies = {
      object: new Proxy({ a: 1 }, handler),
      array: new Proxy([1, 2], handler),
      fn: new Proxy(target, handler),
      revoked: (() => {
        const { proxy, revoke } = Proxy.revocable({}, handler);
        revoke();
        return proxy;
      })(),
    };
    // An ordinary object whose prototype is a proxy is read through its own
    // properties; the prototype's `getPrototypeOf` trap is not run.
    const inheriting = Object.create(new Proxy({}, handler)) as object;
    Object.defineProperty(inheriting, "own", { value: 1, enumerable: true });
    const encoded = encodeInNode({ ...proxies, inheriting });
    expect(calls, "the encoder ran proxy traps").toEqual({});
    expect(fieldsOf(encoded)).toEqual([
      { name: "object", value: PROXY },
      { name: "array", value: PROXY },
      { name: "fn", value: PROXY },
      { name: "revoked", value: PROXY },
      {
        name: "inheriting",
        value: {
          value: {
            fields: [{ name: "own", value: { value: 1, typeKind: "Int" } }],
          },
          typeKind: "Struct",
        },
      },
    ]);
  });

  it("reads a Proxy through descriptors, never its get trap, where it cannot tell one apart (the browser runtime)", () => {
    // A browser has no `util.types.isProxy`: the encoder reads a proxy as it
    // reads any object, which runs the proxy's `getPrototypeOf`, `ownKeys`
    // and `getOwnPropertyDescriptor` traps, but a getter behind the proxy is
    // still not called, and neither is its `get` trap.
    const { calls, count } = counter();
    const target = {
      a: 1,
      get b(): number {
        count("getter");
        return 2;
      },
    };
    const proxy = new Proxy(target, {
      get(t, key, receiver) {
        count("get trap");
        return Reflect.get(t, key, receiver);
      },
    });
    expect(fieldsOf(encodeInBrowser(proxy))).toEqual([
      { name: "a", value: { value: 1, typeKind: "Int" } },
      { name: "b", value: GETTER },
    ]);
    expect(calls).toEqual({});
  });
});

/** The two encoder factories: the Node runtime's and the browser's copy. */
const FACTORIES: Array<[string, () => ValueEncoder]> = [
  ["the runtime package", () => createInNode()],
  ["the browser runtime", () => createInBrowser()],
];

const NONE: EncodedValue = { value: null, typeKind: "None" };

/** `value` as an `Int`. */
function int(value: number): EncodedValue {
  return { value, typeKind: "Int" };
}

describe("state the encoder reads through the platform's own getters", () => {
  for (const [where, encode] of ENCODERS) {
    it(`records a DOMException by its message (${where})`, () => {
      // `message` is an accessor of `DOMException.prototype`
      // (https://webidl.spec.whatwg.org/#dom-domexception-message) that
      // reads the exception's internal state: the platform's getter, which
      // runs no program code, is called.
      expect(encode(new DOMException("aborted", "AbortError"))).toEqual({
        value: "aborted",
        typeKind: "Error",
      });
      expect(
        encode({ list: [new DOMException("timed out", "TimeoutError")] }),
      ).toEqual({
        value: {
          fields: [
            {
              name: "list",
              value: {
                value: [{ value: "timed out", typeKind: "Error" }],
                typeKind: "Seq",
              },
            },
          ],
        },
        typeKind: "Struct",
      });
    });

    it(`does not call a message getter the program defines on a DOMException (${where})`, () => {
      const { calls, count } = counter();
      class Defined extends DOMException {}
      Object.defineProperty(Defined.prototype, "message", {
        get() {
          count("subclass getter");
          return "defined";
        },
      });
      const own = new DOMException("aborted");
      Object.defineProperty(own, "message", {
        get() {
          count("own getter");
          return "own";
        },
      });
      const ERROR_GETTER = { value: "[getter]", typeKind: "Error" };
      expect(encode(new Defined("aborted"))).toEqual(ERROR_GETTER);
      expect(encode(own)).toEqual(ERROR_GETTER);
      // The platform's getter replaced after the encoder captured it.
      const original = Object.getOwnPropertyDescriptor(
        DOMException.prototype,
        "message",
      )!;
      Object.defineProperty(DOMException.prototype, "message", {
        get() {
          count("replaced getter");
          return "replaced";
        },
        configurable: true,
      });
      let replaced: EncodedValue;
      try {
        replaced = encode(new DOMException("aborted"));
      } finally {
        Object.defineProperty(DOMException.prototype, "message", original);
      }
      expect(replaced).toEqual(ERROR_GETTER);
      expect(calls).toEqual({});
    });
  }
});

describe("a platform getter is called only on the platform's own error", () => {
  // Node's DOMException getters are JavaScript: on a value that is not a
  // DOMException they throw a TypeError and set its `code` by assignment,
  // which runs a setter the program put on `Object.prototype`. Node tells
  // the encoder which values are errors it made (`util.types.isNativeError`).
  // A browser's getters check their receiver natively, so the browser
  // runtime, which cannot be asked this outside a browser, is not. This
  // case needs a Node whose DOMExceptions are native errors (22.20.0 and
  // 24.3.0 on), as the dev shell's is; the next ones hold on any platform.
  it("records a value that only inherits DOMException's getter as [getter], running no setter (the runtime package)", () => {
    const called: string[] = [];
    Object.defineProperty(Object.prototype, "code", {
      set() {
        called[called.length] = "code setter";
      },
      configurable: true,
    });
    let inherited: EncodedValue;
    let real: EncodedValue;
    try {
      inherited = encodeInNode(Object.create(DOMException.prototype));
      real = encodeInNode(new DOMException("aborted", "AbortError"));
    } finally {
      delete (Object.prototype as Record<string, unknown>).code;
    }
    expect(called).toEqual([]);
    expect(inherited).toEqual({ value: "[getter]", typeKind: "Error" });
    // Control: a DOMException is still recorded by its message.
    expect(real).toEqual({ value: "aborted", typeKind: "Error" });
  });

  const COPIES = [
    ["the runtime package's encoder", createInNode],
    ["the browser runtime's encoder", createInBrowser],
  ] as const;

  for (const [copy, create] of COPIES) {
    it(`asks once, when it is created, whether the platform's own DOMException is a native error (${copy})`, () => {
      const asked: object[] = [];
      create({
        isNativeError: (value) => {
          asked[asked.length] = value;
          return true;
        },
      });
      expect(asked).toHaveLength(1);
      expect(Object.getPrototypeOf(asked[0])).toBe(DOMException.prototype);
    });

    // Node made its DOMExceptions native errors in 22.20.0 and 24.3.0
    // (https://github.com/nodejs/node/pull/58691). Before that, one Node
    // made is an ordinary object, which `util.types.isNativeError` does not
    // count: offering the getter only to native errors there would record
    // every DOMException as [getter]. Such a platform is this one with an
    // `isNativeError` that counts no DOMException.
    it(`records a DOMException by its message where the platform's DOMExceptions are not native errors (${copy})`, () => {
      const encoder = create({ isNativeError: () => false });
      expect(
        encoder.encodeValue(new DOMException("aborted", "AbortError")),
      ).toEqual({ value: "aborted", typeKind: "Error" });
      expect(
        encoder.encodeEventValue(new DOMException("timed out", "TimeoutError")),
      ).toEqual({ value: "timed out", typeKind: "Error" });
    });

    // Where they are, the gate holds, whatever Node runs the test: here the
    // one value the platform did not make is the one forged onto the
    // prototype.
    it(`offers the getter only to the platform's own errors where its DOMExceptions are native errors (${copy})`, () => {
      const forged = Object.create(DOMException.prototype) as object;
      const called: string[] = [];
      const encoder = create({ isNativeError: (value) => value !== forged });
      Object.defineProperty(Object.prototype, "code", {
        set() {
          called[called.length] = "code setter";
        },
        configurable: true,
      });
      let inherited: EncodedValue;
      let real: EncodedValue;
      try {
        inherited = encoder.encodeValue(forged);
        real = encoder.encodeValue(new DOMException("aborted", "AbortError"));
      } finally {
        delete (Object.prototype as Record<string, unknown>).code;
      }
      expect(called).toEqual([]);
      expect(inherited).toEqual({ value: "[getter]", typeKind: "Error" });
      expect(real).toEqual({ value: "aborted", typeKind: "Error" });
    });
  }
});

describe("a typed array is read by its length, never by listing its keys", () => {
  /**
   * An encoder created while `Object.keys` counts its calls: the encoder
   * captures it then, so every listing it makes later is counted.
   */
  function withCountedKeys(create: () => ValueEncoder): {
    encoder: ValueEncoder;
    listed: () => number;
  } {
    const keys = Object.keys;
    let listed = 0;
    Object.keys = ((o: object) => {
      listed++;
      return keys(o);
    }) as typeof Object.keys;
    try {
      return { encoder: create(), listed: () => listed };
    } finally {
      Object.keys = keys;
    }
  }

  for (const [where, create] of FACTORIES) {
    it(`shows a large typed array's first elements without listing its indices (${where})`, () => {
      const { encoder, listed } = withCountedKeys(create);
      // `Object.keys` of it would make a million strings, for every event
      // that captures it.
      const large = new Uint8Array(1_000_000);
      large[0] = 7;
      large[99] = 9;
      const fields = fieldsOf(encoder.encodeValue(large));
      expect(listed(), "Object.keys calls").toBe(0);
      expect(fields).toHaveLength(101);
      expect(fields[0]).toEqual({ name: "0", value: int(7) });
      expect(fields[1]).toEqual({ name: "1", value: int(0) });
      expect(fields[99]).toEqual({ name: "99", value: int(9) });
      expect(fields[100]).toEqual({ name: "[... 999900 more]", value: NONE });

      // Control: an ordinary object is listed with the captured
      // `Object.keys`, so the count above would have seen a listing.
      encoder.encodeValue({ a: 1 });
      expect(listed()).toBe(1);
    });

    it(`shows a typed array, a Buffer and a DataView as it did by their keys (${where})`, () => {
      const { encoder, listed } = withCountedKeys(create);
      expect(fieldsOf(encoder.encodeValue(new Int16Array([1, -2, 3])))).toEqual(
        [
          { name: "0", value: int(1) },
          { name: "1", value: int(-2) },
          { name: "2", value: int(3) },
        ],
      );
      expect(
        fieldsOf(encoder.encodeValue(new Float64Array([0.5, NaN]))),
      ).toEqual([
        { name: "0", value: { value: 0.5, typeKind: "Float" } },
        { name: "1", value: { value: "NaN", typeKind: "Raw" } },
      ]);
      expect(fieldsOf(encoder.encodeValue(new BigInt64Array([5n])))).toEqual([
        { name: "0", value: { value: "5", typeKind: "BigInt" } },
      ]);
      expect(fieldsOf(encoder.encodeValue(Buffer.from("hi")))).toEqual([
        { name: "0", value: int(104) },
        { name: "1", value: int(105) },
      ]);
      expect(listed(), "Object.keys calls").toBe(0);
      // A DataView is a view but not a typed array: an object without
      // fields, listed as it always was.
      expect(
        fieldsOf(encoder.encodeValue(new DataView(new ArrayBuffer(8)))),
      ).toEqual([]);
      expect(listed()).toBe(1);
    });
  }
});

describe("the encoder reads its options as its own", () => {
  for (const [where, create] of FACTORIES) {
    it(`reads no option through Object.prototype (${where})`, () => {
      // A runtime passes `{ maxSize, budget }` for a step's locals: an
      // option it leaves out must not be looked up on `Object.prototype`,
      // where the program can define a getter.
      const encoder = create();
      // Not `counter()`: its record of calls is an ordinary object, which
      // would find the getters installed here.
      const called: string[] = [];
      const names = ["maxDepth", "maxSize", "budget"] as const;
      for (const name of names) {
        Object.defineProperty(Object.prototype, name, {
          get() {
            called[called.length] = name;
            return undefined;
          },
          configurable: true,
        });
      }
      const encoded: EncodedValue[] = [];
      try {
        const nested = { a: { b: { c: { d: { e: { f: 1 } } } } } };
        const options: ValueEncodeOptions[] = [
          {},
          { maxSize: 1 },
          { budget: encoder.createBudget() },
        ];
        for (const o of options) encoded.push(encoder.encodeValue(nested, o));
      } finally {
        for (const name of names) {
          delete (Object.prototype as Record<string, unknown>)[name];
        }
      }
      expect(called, "options read through Object.prototype").toEqual([]);
      // The defaults applied: depth 5 cuts the sixth level.
      const depthLimit = { value: "[depth limit]", typeKind: "Raw" };
      for (const e of encoded) {
        expect(JSON.stringify(e)).toContain(JSON.stringify(depthLimit));
      }
    });

    it(`control: reads the options it is given (${where})`, () => {
      const encoder = create();
      expect(encoder.encodeValue([1, 2, 3], { maxSize: 1 })).toEqual({
        value: [int(1), { value: "[... 2 more]", typeKind: "Raw" }],
        typeKind: "Seq",
      });
      expect(encoder.encodeValue({ a: { b: 1 } }, { maxDepth: 1 })).toEqual({
        value: {
          fields: [
            { name: "a", value: { value: "[depth limit]", typeKind: "Raw" } },
          ],
        },
        typeKind: "Struct",
      });
      const budget = encoder.createBudget(2);
      expect(encoder.encodeValue([1, 2, 3], { budget })).toEqual({
        value: [
          int(1),
          { value: "[budget]", typeKind: "NonExpanded" },
          { value: "[budget]", typeKind: "NonExpanded" },
        ],
        typeKind: "Seq",
      });
      expect(budget.remaining).toBe(0);
    });
  }
});

/** A proxy handler whose every trap counts its calls and forwards them. */
function countingHandler(count: (name: string) => void): ProxyHandler<object> {
  const handler: ProxyHandler<object> = {};
  const traps = [
    "apply",
    "construct",
    "defineProperty",
    "deleteProperty",
    "get",
    "getOwnPropertyDescriptor",
    "getPrototypeOf",
    "has",
    "isExtensible",
    "ownKeys",
    "preventExtensions",
    "set",
    "setPrototypeOf",
  ] as const;
  for (const trap of traps) {
    (handler as Record<string, unknown>)[trap] = (...args: unknown[]) => {
      count(`proxy ${trap}`);
      return (Reflect[trap] as (...a: unknown[]) => unknown)(...args);
    };
  }
  return handler;
}

/**
 * The built-ins {@link withReplacedBuiltIns} itself uses, taken before it
 * replaces any: its setup, its wrappers and its restore must not count as
 * calls the encoder made, or call the wrappers they install.
 */
const apply = Reflect.apply;
const construct = Reflect.construct;
const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
const defineProperty = Reflect.defineProperty;
const deleteProperty = Reflect.deleteProperty;
const setPrototypeOf = Reflect.setPrototypeOf;
const ordinaryHasInstance = Function.prototype[Symbol.hasInstance];
/**
 * `node:async_hooks` as CommonJS sees it: the object the runtime package
 * calls `executionAsyncId` on, which a program can change as it can change
 * any module's exports (an ES module namespace cannot be).
 */
const asyncHooksExports = createRequire(import.meta.url)(
  "node:async_hooks",
) as object;

/**
 * Run `body` with the built-ins an encoder could read values with replaced
 * by wrappers that count their calls and do what the original does, then
 * put the originals back. Only `body` runs while they are replaced, and the
 * helper itself calls none of the replaced ones (no `for...of`, no `push`).
 */
function withReplacedBuiltIns<T>(
  count: (name: string) => void,
  body: () => T,
): T {
  const restore: Array<() => void> = [];
  /** Replace `owner[key]`, a method or an accessor's getter. */
  function wrap(owner: object, ownerName: string, key: PropertyKey): void {
    const descriptor = getOwnPropertyDescriptor(owner, key);
    if (descriptor === undefined) return;
    const name =
      typeof key === "symbol"
        ? `${ownerName}[${key.description}]`
        : `${ownerName}.${key}`;
    const replacement = { ...descriptor };
    if (typeof descriptor.value === "function") {
      const original = descriptor.value as (...a: unknown[]) => unknown;
      replacement.value = function (this: unknown, ...args: unknown[]) {
        count(name);
        return apply(original, this, args);
      };
    } else if (typeof descriptor.get === "function") {
      const original = descriptor.get;
      replacement.get = function (this: unknown) {
        count(name);
        return apply(original, this, []);
      };
    } else {
      return;
    }
    defineProperty(owner, key, replacement);
    restore[restore.length] = () => defineProperty(owner, key, descriptor);
  }
  /**
   * Replace the global constructor `key` (`Array`, `Uint8Array`): what
   * `new Array(n)` finds. The replacement constructs what the original
   * does and inherits its static methods.
   */
  function wrapConstructor(key: string): void {
    const descriptor = getOwnPropertyDescriptor(globalThis, key);
    if (descriptor === undefined || typeof descriptor.value !== "function") {
      return;
    }
    const original = descriptor.value as new (...a: unknown[]) => object;
    const name = `globalThis.${key}`;
    const replacement = function (this: unknown, ...args: unknown[]): unknown {
      count(name);
      return new.target === undefined
        ? apply(original as unknown as (...a: unknown[]) => unknown, this, args)
        : construct(original, args, new.target);
    };
    defineProperty(replacement, "prototype", { value: original.prototype });
    setPrototypeOf(replacement, original);
    defineProperty(globalThis, key, { ...descriptor, value: replacement });
    restore[restore.length] = () => defineProperty(globalThis, key, descriptor);
  }
  const mapIterator = Object.getPrototypeOf(new Map().entries()) as object;
  const setIterator = Object.getPrototypeOf(new Set().values()) as object;
  const arrayIterator = Object.getPrototypeOf([][Symbol.iterator]()) as object;
  const typedArrayPrototype = Object.getPrototypeOf(
    Uint8Array.prototype,
  ) as object;
  const replaced: Array<[object, string, PropertyKey[]]> = [
    [
      Map.prototype,
      "Map.prototype",
      [
        "entries",
        "forEach",
        "keys",
        "values",
        "get",
        "has",
        "size",
        Symbol.iterator,
      ],
    ],
    [
      Set.prototype,
      "Set.prototype",
      [
        "entries",
        "forEach",
        "keys",
        "values",
        "has",
        "add",
        "size",
        Symbol.iterator,
      ],
    ],
    [mapIterator, "%MapIteratorPrototype%", ["next"]],
    [setIterator, "%SetIteratorPrototype%", ["next"]],
    [arrayIterator, "%ArrayIteratorPrototype%", ["next"]],
    [
      Array.prototype,
      "Array.prototype",
      ["push", "slice", "map", "join", "concat", Symbol.iterator],
    ],
    [
      typedArrayPrototype,
      "%TypedArray%.prototype",
      ["slice", "subarray", "length", Symbol.toStringTag],
    ],
    [JSON, "JSON", ["stringify"]],
    [Function.prototype, "Function.prototype", ["call", "apply", "bind"]],
    [asyncHooksExports, "async_hooks", ["executionAsyncId"]],
    [String.prototype, "String.prototype", ["slice", "substring", "toString"]],
    [
      Date.prototype,
      "Date.prototype",
      ["toISOString", "toString", "toJSON", "getTime"],
    ],
    [RegExp.prototype, "RegExp.prototype", ["toString", "source", "flags"]],
    [WeakSet.prototype, "WeakSet.prototype", ["has", "add", "delete"]],
    [
      Object,
      "Object",
      [
        "keys",
        "entries",
        "getOwnPropertyDescriptor",
        "getPrototypeOf",
        "is",
        "hasOwn",
      ],
    ],
    [ArrayBuffer, "ArrayBuffer", ["isView"]],
    [Array, "Array", ["isArray"]],
    [Number, "Number", ["isNaN", "isFinite", "isSafeInteger"]],
    [
      Reflect,
      "Reflect",
      ["apply", "getOwnPropertyDescriptor", "getPrototypeOf", "ownKeys"],
    ],
  ];
  // `instanceof` calls the constructor's `Symbol.hasInstance`.
  const constructors = [Date, RegExp, Error, Map, Set, Array, Object];
  try {
    for (let c = 0; c < constructors.length; c++) {
      const ctor = constructors[c];
      const name = `${ctor.name}[Symbol.hasInstance]`;
      defineProperty(ctor, Symbol.hasInstance, {
        configurable: true,
        value(instance: unknown): boolean {
          count(name);
          return apply(ordinaryHasInstance, ctor, [instance]) as boolean;
        },
      });
      restore[restore.length] = () => deleteProperty(ctor, Symbol.hasInstance);
    }
    for (let r = 0; r < replaced.length; r++) {
      // Indexed, not destructured: destructuring an array iterates it.
      const keys = replaced[r][2];
      for (let k = 0; k < keys.length; k++) {
        wrap(replaced[r][0], replaced[r][1], keys[k]);
      }
    }
    // Last: the loops above find `Array` and its kin through the globals.
    const globalConstructors = ["Array", "Uint8Array", "Uint32Array"];
    for (let c = 0; c < globalConstructors.length; c++) {
      wrapConstructor(globalConstructors[c]);
    }
    return body();
  } finally {
    for (let i = restore.length - 1; i >= 0; i--) restore[i]();
  }
}

describe("the event path outside the encoder calls no built-in the program replaced", () => {
  // Capture does not end at the encoder: each event is queued, the queue
  // is flushed and its values are written as JSON. That path runs inside
  // the program too, so it calls only built-ins the runtime captured when
  // it loaded (and literals, index assignment and string concatenation,
  // which call none).

  it("the runtime package: step, enter, ret, write, a flush and the batch's JSON", () => {
    const { calls, count } = counter();
    const batches: EventBatch[] = [];
    const runtime = createRuntime({
      skipProcessHooks: true,
      onFlush: (batch) => {
        batches[batches.length] = batch;
      },
    });
    // Its context check runs on every event once tracking is on.
    runtime.enableAsyncTracking();
    // Made before the replacement: `new Map(entries)` iterates its array.
    const map = new Map([["k", 1]]);
    let valuesJson = "";
    try {
      withReplacedBuiltIns(count, () => {
        runtime.step(1, [{ a: 1 }, [1, 2]]);
        runtime.enter(2, [1, "x"] as unknown as IArguments);
        runtime.ret(2, -0);
        runtime.write(3, map);
        runtime.flush();
        valuesJson = stringifyBatchJson(batches[0].values);
      });
    } finally {
      runtime.disableAsyncTracking();
    }
    expect(calls, "replaced built-ins the event path called").toEqual({});
    // Control: the one batch holds the thread start and the four events,
    // with their values, and its JSON keeps the sign of -0.
    expect(batches).toHaveLength(1);
    expect(Array.from(batches[0].eventKinds)).toHaveLength(5);
    const values = JSON.parse(valuesJson) as Array<Record<string, unknown>>;
    expect(values.map((v) => v.eventIndex)).toEqual([1, 2, 3, 4]);
    expect(values[2].returnValue).toEqual({ value: "-0", typeKind: "Float" });
  });

  it("the runtime package recording into a trace: events, a web-request span and the flushes", () => {
    // `startRecording` (the bundler plugins' path) flushes into the native
    // addon and forwards span boundaries to it, with their metadata as JSON.
    const { calls, count } = counter();
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-event-path-"));
    const manifest: TraceManifest = {
      formatVersion: 1,
      paths: ["src/main.js"],
      functions: [
        { name: "<module>", pathIndex: 0, line: 1, col: 0 },
        { name: "handle", pathIndex: 0, line: 3, col: 0, params: ["req"] },
      ],
      sites: [
        { kind: "call", pathIndex: 0, line: 1, col: 0, fnId: 0 },
        { kind: "step", pathIndex: 0, line: 4, col: 2 },
      ],
    };
    const manifestPath = path.join(tmp, "codetracer.manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const runtime = createRuntime({
      bufferCapacity: 1024,
      skipProcessHooks: true,
    });
    runtime.init(manifestPath);
    const session = startRecording({
      runtime,
      addonPath: path.resolve(
        __dirname,
        "../../crates/recorder_native/index.node",
      ),
      outDir: path.join(tmp, "traces"),
      program: "app.js",
      skipProcessHooks: true,
    });
    expect(session).not.toBeNull();
    let spanId = 0;
    try {
      withReplacedBuiltIns(count, () => {
        // A span opens and closes with a flush before each mark.
        spanId = runtime.webRequestStart("GET /", { method: "GET" });
        runtime.step(1, [{ a: 1 }]);
        runtime.enter(1, ["x"] as unknown as IArguments);
        runtime.ret(1, 2);
        runtime.webRequestStop(spanId, SPAN_STATUS_OK, { status: 200 });
      });
    } finally {
      session!.stop();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    expect(calls, "replaced built-ins the event path called").toEqual({});
    // Control: the span was opened in the trace.
    expect(spanId).toBeGreaterThan(0);
  });

  it("the browser runtime: step, enter, ret, write and a flush", () => {
    const { calls, count } = counter();
    const sent: string[] = [];
    const transport: BrowserTransport = {
      readyState: 1,
      send(payload: string): void {
        sent[sent.length] = payload;
      },
      close(): void {},
    };
    // A flush deadline, so the first event of a batch arms its timer.
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 60_000,
    });
    // The session's opening events leave first, outside the replacement.
    runtime.flush();
    // Made before the replacement: `new Map(entries)` iterates its array.
    const map = new Map([["k", 1]]);
    withReplacedBuiltIns(count, () => {
      runtime.step(1);
      runtime.enter(2, [1, "x"]);
      runtime.ret(2, 5);
      runtime.write(3, map);
      runtime.flush();
    });
    expect(calls, "replaced built-ins the event path called").toEqual({});
    // Control: the second frame holds the four events, a line each.
    expect(sent).toHaveLength(2);
    expect(sent[1].endsWith("\n")).toBe(true);
    const events = sent[1]
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { kind: string });
    expect(events.map((e) => e.kind)).toEqual([
      "Step",
      "Call",
      "Return",
      "Assignment",
    ]);
  });
});

/**
 * The runner `record` generates, recorded end to end: the program counts
 * every call of its own code the capture could make, prints the counts,
 * and passes each case to `probe`, wrapped in a Map where the trace would
 * otherwise flatten it (see `tests/cli/recorded-values.ts`).
 */
const PROGRAM = `"use strict";
const calls = {};
function count(name) { calls[name] = (calls[name] || 0) + 1; }
function probe(label, value) { return label; }

const withGetter = { get counted() { count("getter"); return 42; } };
probe("getter", new Map([["obj", withGetter]]));
probe("data", new Map([["obj", { counted: 42 }]]));

const handler = {};
for (const trap of ["apply", "construct", "defineProperty", "deleteProperty",
  "get", "getOwnPropertyDescriptor", "getPrototypeOf", "has", "isExtensible",
  "ownKeys", "preventExtensions", "set", "setPrototypeOf"]) {
  handler[trap] = function (...args) {
    count("proxy " + trap);
    return Reflect[trap](...args);
  };
}
probe("proxy", new Proxy({ a: 1 }, handler));
probe("proxy function", new Proxy(function f() {}, handler));

const converting = {
  toString() { count("toString"); return "s"; },
  toJSON() { count("toJSON"); return "j"; },
  valueOf() { count("valueOf"); return 1; },
  [Symbol.toPrimitive]() { count("Symbol.toPrimitive"); return "p"; },
};
probe("conversions", new Map([[converting, converting]]));
class LoudError extends Error {
  get message() { count("message getter"); return "loud"; }
}
probe("error", new LoudError());
// Node's DOMException getters are JavaScript: on a value that is not a
// DOMException they throw a TypeError whose code they set by assignment.
Object.defineProperty(Object.prototype, "code", {
  set(value) { count("code setter"); },
  configurable: true,
});
try {
  probe("not a DOMException", Object.create(DOMException.prototype));
} finally {
  delete Object.prototype.code;
}

function replace(owner, ownerName, key) {
  const descriptor = Object.getOwnPropertyDescriptor(owner, key);
  const name = ownerName + "." + String(key);
  const replacement = Object.assign({}, descriptor);
  if (typeof descriptor.value === "function") {
    const original = descriptor.value;
    replacement.value = function (...args) { count(name); return Reflect.apply(original, this, args); };
  } else {
    const original = descriptor.get;
    replacement.get = function () { count(name); return Reflect.apply(original, this, []); };
  }
  Object.defineProperty(owner, key, replacement);
}
const map = new Map([["k", { v: 1 }]]);
const set = new Set([7]);
const date = new Date(0);
const regExp = /b/y;
const text = "y".repeat(1500);
const restore = [];
for (const [owner, ownerName, keys] of [
  [Map.prototype, "Map.prototype", ["entries", "forEach", "keys", "values", "size", Symbol.iterator]],
  [Set.prototype, "Set.prototype", ["entries", "forEach", "keys", "values", "size", Symbol.iterator]],
  [Object.getPrototypeOf(new Map().entries()), "%MapIteratorPrototype%", ["next"]],
  [Object.getPrototypeOf(new Set().values()), "%SetIteratorPrototype%", ["next"]],
  [String.prototype, "String.prototype", ["slice"]],
  [Date.prototype, "Date.prototype", ["toISOString"]],
  [RegExp.prototype, "RegExp.prototype", ["toString"]],
  [WeakSet.prototype, "WeakSet.prototype", ["has", "add", "delete"]],
]) {
  for (const key of keys) {
    restore.push([owner, key, Object.getOwnPropertyDescriptor(owner, key)]);
    replace(owner, ownerName, key);
  }
}
for (const ctor of [Date, RegExp, Error, Map, Set]) {
  Object.defineProperty(ctor, Symbol.hasInstance, {
    configurable: true,
    value(instance) {
      count(ctor.name + "[Symbol.hasInstance]");
      return Function.prototype[Symbol.hasInstance].call(ctor, instance);
    },
  });
}
try {
  probe("replaced built-ins", new Map([["all", [map, set, date, regExp, text]]]));
} finally {
  for (const ctor of [Date, RegExp, Error, Map, Set]) delete ctor[Symbol.hasInstance];
  for (let i = restore.length - 1; i >= 0; i--) {
    Object.defineProperty(restore[i][0], restore[i][1], restore[i][2]);
  }
}
process.stdout.write("CALLS " + JSON.stringify(calls) + "\\n");
`;

describe("the runner record generates runs no program code while capturing", () => {
  let tmp: string;
  let stdout: string;
  let bundle: CtFullBundle;

  beforeAll(async () => {
    requireCtPrint();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-capture-no-code-"));
    fs.writeFileSync(path.join(tmp, "capture.js"), PROGRAM);
    const recording = await record(["capture.js", "-o", "out"], { cwd: tmp });
    stdout = recording.stdout;
    bundle = ctPrintFull(findCtFile(traceDirOf(recording)));
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** The value `probe(label, value)` recorded for `value`. */
  function probed(label: string): CtFullValue {
    for (const e of bundle.events) {
      if (e.kind !== "call_entry" || e.function !== "probe") continue;
      if (e.args[0]?.value.text === label) return e.args[1].value;
    }
    throw new Error(`no probe("${label}", ...) call was recorded`);
  }

  /** The runner's encoding of the one entry's value of a probed Map. */
  function entryValue(label: string): unknown {
    const entries = runnerEncoding(probed(label)) as Array<{
      value: unknown;
    }>;
    expect(entries).toHaveLength(1);
    return entries[0].value;
  }

  it("calls none of the program's code: getters, traps, conversions, replaced built-ins", () => {
    const line = stdout.split("\n").find((l) => l.startsWith("CALLS "));
    expect(line, stdout).toBeDefined();
    expect(JSON.parse(line!.slice("CALLS ".length))).toEqual({});
  });

  it("control: records a data property by its value", () => {
    expect(entryValue("data")).toEqual({
      typeKind: "Struct",
      value: {
        fields: [{ name: "counted", value: { typeKind: "Int", value: 42 } }],
      },
    });
  });

  it("records an accessor as [getter]", () => {
    expect(entryValue("getter")).toEqual({
      typeKind: "Struct",
      value: {
        fields: [
          { name: "counted", value: { typeKind: "Raw", value: "[getter]" } },
        ],
      },
    });
  });

  it("records a Proxy as [Proxy]", () => {
    expect(probed("proxy")).toMatchObject({ kind: "Raw", r: "[Proxy]" });
    expect(probed("proxy function")).toMatchObject({
      kind: "Raw",
      r: "[Proxy]",
    });
  });

  it("records an error whose message is a getter as [getter]", () => {
    expect(probed("error")).toMatchObject({ kind: "Raw", r: "[getter]" });
  });

  it("does not call the platform's message getter on a value that is not the platform's error", () => {
    expect(probed("not a DOMException")).toMatchObject({
      kind: "Raw",
      r: "[getter]",
    });
  });

  it("records the values the replaced built-ins hold as the originals read them", () => {
    expect(entryValue("replaced built-ins")).toEqual({
      typeKind: "Seq",
      value: [
        {
          typeKind: "TableKind",
          value: [
            {
              key: { typeKind: "String", value: "k" },
              value: {
                typeKind: "Struct",
                value: {
                  fields: [{ name: "v", value: { typeKind: "Int", value: 1 } }],
                },
              },
            },
          ],
        },
        { typeKind: "Set", value: [{ typeKind: "Int", value: 7 }] },
        { typeKind: "Raw", value: "1970-01-01T00:00:00.000Z" },
        { typeKind: "Raw", value: "/b/y" },
        { typeKind: "String", value: "y".repeat(1000) },
      ],
    });
  });
});

/**
 * A program that replaces the built-ins the runner's event path could call
 * (queueing an event, checking its async context, flushing the buffer and
 * writing its values as JSON), plus an `eventIndex` accessor on
 * `Object.prototype` that an assignment to an entry would find, and then
 * makes enough events for the runner to flush while they are replaced.
 *
 * Its wrappers are made with the Function constructor, so they are not
 * instrumented: an instrumented wrapper would report its own call to the
 * runner, which would call it again. They count only the outermost call
 * (`state.inside`) for the same reason: `count` is instrumented.
 */
const EVENT_PATH_PROGRAM = `"use strict";
const calls = Object.create(null);
function count(name) { calls[name] = (calls[name] || 0) + 1; }
const state = { inside: false };
const makeWrapper = new Function("count", "state", "original", "name",
  "return function () {" +
  "  if (!state.inside) { state.inside = true; try { count(name); } finally { state.inside = false; } }" +
  "  return new.target === undefined" +
  "    ? Reflect.apply(original, this, arguments)" +
  "    : Reflect.construct(original, arguments, new.target);" +
  "};");
const makeAccessor = new Function("count", "state",
  "function touched() {" +
  "  if (!state.inside) { state.inside = true; try { count('Object.prototype.eventIndex'); } finally { state.inside = false; } }" +
  "}" +
  "return {" +
  "  configurable: true," +
  "  get: function () { touched(); return undefined; }," +
  "  set: function (v) {" +
  "    touched();" +
  "    Object.defineProperty(this, 'eventIndex', { value: v, writable: true, enumerable: true, configurable: true });" +
  "  }," +
  "};");
const targets = [
  [Array.prototype, "Array.prototype", ["push", "map", "join", "slice", "concat", "forEach"]],
  [JSON, "JSON", ["stringify"]],
  [Object, "Object", ["is"]],
  [Object.getPrototypeOf(Uint8Array.prototype), "%TypedArray%.prototype", ["slice", "subarray"]],
  [require("async_hooks"), "async_hooks", ["executionAsyncId"]],
  [Function.prototype, "Function.prototype", ["call", "apply", "bind"]],
  [globalThis, "globalThis", ["Array", "Uint8Array", "Uint32Array"]],
];
const restore = [];
for (let t = 0; t < targets.length; t++) {
  const keys = targets[t][2];
  for (let k = 0; k < keys.length; k++) {
    const descriptor = Object.getOwnPropertyDescriptor(targets[t][0], keys[k]);
    restore[restore.length] = [targets[t][0], keys[k], descriptor, targets[t][1] + "." + keys[k]];
  }
}
function id(x) { return x; }
let sink = 0;
try {
  Object.defineProperty(Object.prototype, "eventIndex", makeAccessor(count, state));
  for (let r = 0; r < restore.length; r++) {
    const original = restore[r][2].value;
    const wrapper = makeWrapper(count, state, original, restore[r][3]);
    if (original.prototype !== undefined) {
      Object.defineProperty(wrapper, "prototype", { value: original.prototype });
      Object.setPrototypeOf(wrapper, original);
    }
    Object.defineProperty(restore[r][0], restore[r][1],
      Object.assign({}, restore[r][2], { value: wrapper }));
  }
  // Five events a call (a step, the call, the step of its return, the
  // return and the assignment): more than the runner's 4096-event buffer.
  for (let i = 0; i < 1500; i++) {
    sink = id(i);
  }
} finally {
  for (let r = restore.length - 1; r >= 0; r--) {
    Object.defineProperty(restore[r][0], restore[r][1], restore[r][2]);
  }
  delete Object.prototype.eventIndex;
}
process.stdout.write("CALLS " + JSON.stringify(calls) + " SINK " + sink + "\\n");
`;

describe("the runner record generates calls no built-in the program replaced on its event path", () => {
  let tmp: string;
  let stdout: string;
  let bundle: CtFullBundle;

  beforeAll(async () => {
    requireCtPrint();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-event-path-"));
    fs.writeFileSync(path.join(tmp, "events.js"), EVENT_PATH_PROGRAM);
    const recording = await record(["events.js", "-o", "out"], { cwd: tmp });
    stdout = recording.stdout;
    bundle = ctPrintFull(findCtFile(traceDirOf(recording)));
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it("calls none of them while it queues, checks contexts and flushes", () => {
    const line = stdout.split("\n").find((l) => l.startsWith("CALLS "));
    expect(line, stdout).toBeDefined();
    const [, callsJson, sink] = /^CALLS (.*) SINK (\d+)$/.exec(line!)!;
    expect(JSON.parse(callsJson)).toEqual({});
    expect(sink).toBe("1499");
  });

  it("control: records every call the loop made, across the flush", () => {
    let calls = 0;
    for (const e of bundle.events) {
      if (e.kind === "call_entry" && e.function === "id") calls++;
    }
    expect(calls).toBe(1500);
  });
});
