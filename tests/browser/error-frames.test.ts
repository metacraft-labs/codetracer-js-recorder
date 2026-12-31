/**
 * `framesOf` (`packages/runtime-browser/src/error-frames.ts`), the one parser
 * of V8 stack traces that both the boundary log's `Error` record and the
 * browser error report use: `{url, line, col, fn}` per frame, innermost
 * first, at most `MAX_FRAMES`, so a report and a log name the same frames for
 * the same error. The stacks are written as V8 writes them
 * (https://v8.dev/docs/stack-trace-api).
 */

import { describe, expect, it } from "vitest";

import {
  MAX_FRAMES,
  framesOf,
} from "../../packages/runtime-browser/src/error-frames.js";

describe("framesOf", () => {
  it("reads each frame's url, line, column and function, innermost first", () => {
    const stack = [
      "TypeError: x is undefined",
      "    at render (https://a.test/app.js:10:5)",
      "    at new Widget (https://a.test/widget.js:3:9)",
      "    at async load (https://a.test/load.js:21:14)",
      "    at https://a.test/main.js:1:2",
    ].join("\n");
    expect(framesOf(stack)).toEqual([
      { url: "https://a.test/app.js", line: 10, col: 5, fn: "render" },
      { url: "https://a.test/widget.js", line: 3, col: 9, fn: "Widget" },
      { url: "https://a.test/load.js", line: 21, col: 14, fn: "load" },
      { url: "https://a.test/main.js", line: 1, col: 2, fn: "" },
    ]);
  });

  it(`keeps at most ${MAX_FRAMES} frames, the innermost`, () => {
    const lines = Array.from(
      { length: MAX_FRAMES + 8 },
      (_, i) => `    at f${i} (https://a.test/deep.js:${i + 1}:1)`,
    );
    const frames = framesOf(["RangeError: deep", ...lines].join("\n"));
    expect(MAX_FRAMES).toBe(32);
    expect(frames).toHaveLength(MAX_FRAMES);
    expect(frames[0].fn).toBe("f0");
    expect(frames[MAX_FRAMES - 1].fn).toBe(`f${MAX_FRAMES - 1}`);
  });

  it("has no frames for what is not a V8 stack", () => {
    expect(framesOf(undefined)).toEqual([]);
    expect(framesOf(42)).toEqual([]);
    expect(framesOf("Error: no frames here\n    at nowhere")).toEqual([]);
  });
});
