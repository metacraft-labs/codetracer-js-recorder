/**
 * Console capture (`packages/runtime/src/io-capture.ts`): while a recording
 * runs, `console.log` / `info` / `warn` / `error` are wrapped so that every
 * call is also handed to the recorder as a Write event (`log` and `info` as
 * stdout, `warn` and `error` as stderr). The program's own output must not
 * change: each wrapper still calls the method it replaced, a failure of the
 * capture never reaches the program, and removing the capture puts every
 * method back. Removing it (what `session.stop()` does) must not break a
 * wrapper the program kept while it recorded either: a cached method, a
 * bound copy or a logger still prints through the method it replaced.
 *
 * Each test swaps in its own console methods and restores the real ones
 * afterwards, so nothing here depends on how the test runner prints.
 */
import { describe, it, expect, afterEach } from "vitest";

import {
  installConsoleCapture,
  removeConsoleCapture,
} from "@codetracer/runtime";

type Method = "log" | "info" | "warn" | "error";
const METHODS: Method[] = ["log", "info", "warn", "error"];

const realConsole = {
  log: console.log,
  info: console.info,
  warn: console.warn,
  error: console.error,
};

/** Replace the four methods with fakes that record their calls. */
function fakeConsole(): {
  calls: Array<[Method, unknown[]]>;
  fakes: Record<Method, (...args: unknown[]) => void>;
} {
  const calls: Array<[Method, unknown[]]> = [];
  const fakes = {} as Record<Method, (...args: unknown[]) => void>;
  for (const method of METHODS) {
    fakes[method] = (...args: unknown[]) => {
      calls.push([method, args]);
    };
    console[method] = fakes[method];
  }
  return { calls, fakes };
}

afterEach(() => {
  removeConsoleCapture();
  Object.assign(console, realConsole);
});

// =============================================
// test_console_capture_is_transparent
// =============================================
describe("test_console_capture_is_transparent", () => {
  it("still calls the method it replaced, with the same arguments, for each method", () => {
    const { calls } = fakeConsole();
    const writes: Array<[string, string]> = [];
    installConsoleCapture((kind, content) => writes.push([kind, content]));

    console.log("l", 1);
    console.info("i", 2);
    console.warn("w", 3);
    console.error("e", 4);

    expect(calls).toEqual([
      ["log", ["l", 1]],
      ["info", ["i", 2]],
      ["warn", ["w", 3]],
      ["error", ["e", 4]],
    ]);
    expect(writes).toEqual([
      ["stdout", "l 1"],
      ["stdout", "i 2"],
      ["stderr", "w 3"],
      ["stderr", "e 4"],
    ]);
  });

  it("puts every method back when the capture is removed", () => {
    const { fakes } = fakeConsole();
    installConsoleCapture(() => {});
    for (const method of METHODS) {
      expect(console[method], method).not.toBe(fakes[method]);
    }
    removeConsoleCapture();
    for (const method of METHODS) {
      expect(console[method], method).toBe(fakes[method]);
    }
  });

  it("keeps the methods the program kept during recording working after the capture is removed", () => {
    const { calls, fakes } = fakeConsole();
    installConsoleCapture(() => {});
    // While it records, the program takes the console's methods the ways
    // programs do: a cached method, a bound copy, a logger built from them.
    const cachedLog = console.log;
    const boundInfo = console.info.bind(console);
    const logger = { warn: console.warn, error: console.error };
    // What it kept are the capture's wrappers, not the methods they replaced.
    expect(cachedLog).not.toBe(fakes.log);
    expect(logger.warn).not.toBe(fakes.warn);
    expect(logger.error).not.toBe(fakes.error);

    // session.stop() removes the capture (packages/runtime/src/runtime.ts).
    removeConsoleCapture();
    // Then the program installs console methods of its own. What it kept
    // must still reach the methods the capture replaced, as it would have
    // unrecorded, not whatever the console holds now.
    const later = fakeConsole();

    expect(() => cachedLog("l", 1)).not.toThrow();
    expect(() => boundInfo("i", 2)).not.toThrow();
    expect(() => logger.warn("w", 3)).not.toThrow();
    expect(() => logger.error("e", 4)).not.toThrow();
    // The program's output still went out, through the methods it replaced.
    expect(calls).toEqual([
      ["log", ["l", 1]],
      ["info", ["i", 2]],
      ["warn", ["w", 3]],
      ["error", ["e", 4]],
    ]);
    expect(later.calls).toEqual([]);
  });

  it("keeps a failing capture away from the program", () => {
    const { calls } = fakeConsole();
    installConsoleCapture(() => {
      throw new Error("capture failed");
    });
    expect(() => {
      console.log("a");
      console.info("b");
      console.warn("c");
      console.error("d");
    }).not.toThrow();
    // The program's output still went out.
    expect(calls.map(([method]) => method)).toEqual(METHODS);
  });

  it("records a call whose argument has no string form, with a placeholder for it", () => {
    fakeConsole();
    const writes: Array<[string, string]> = [];
    installConsoleCapture((kind, content) => writes.push([kind, content]));
    // String() throws on an object with no prototype and no toString.
    const bare = Object.create(null) as object;
    expect(() => String(bare)).toThrow(TypeError);

    console.log("before", bare, "after");

    expect(writes).toHaveLength(1);
    const [kind, content] = writes[0];
    expect(kind).toBe("stdout");
    expect(content).toMatch(/^before \S+ after$/);
  });
});
