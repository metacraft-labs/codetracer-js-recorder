/**
 * The size limits of a browser error report
 * (`packages/runtime-browser/src/error-report.ts`), at their boundaries: the
 * longest error class, function name and URL a report carries, and the
 * UTF-8 length the `keepalive` budget is counted in, where the encoding
 * changes length (https://www.rfc-editor.org/rfc/rfc3629#section-3).
 *
 * Plain unit tests of the exported functions: no browser, no mocks.
 */

import { describe, expect, it } from "vitest";

import {
  type RawErrorReport,
  scrubErrorReport,
  utf8Bytes,
} from "../../packages/runtime-browser/src/error-report.js";
import { NO_SCRUB_LISTS } from "../../packages/runtime-browser/src/scrub.js";

function raw(over: Partial<RawErrorReport>): RawErrorReport {
  return {
    kind: "error",
    errorClass: "Error",
    message: "failed",
    frames: [],
    pageUrl: "https://app.example/",
    traceparent: null,
    occurredAtUnixMs: 1,
    ...over,
  };
}

const scrub = (r: RawErrorReport) => scrubErrorReport(r, NO_SCRUB_LISTS, []);

describe("utf8Bytes where UTF-8 changes length", () => {
  it("counts one, two, three and four bytes on each side of every boundary", () => {
    const cases: [string, number][] = [
      ["\u007f", 1],
      ["\u0080", 2],
      ["߿", 2],
      ["ࠀ", 3],
      ["퟿", 3],
      ["", 3],
      ["￿", 3],
      ["\u{10000}", 4],
      ["\u{10ffff}", 4],
    ];
    for (const [text, bytes] of cases) {
      const name = `U+${text.codePointAt(0)!.toString(16)}`;
      expect(utf8Bytes(text), name).toBe(bytes);
      expect(utf8Bytes(text), name).toBe(
        new TextEncoder().encode(text).byteLength,
      );
    }
  });
});

describe("scrubErrorReport's limits", () => {
  it("keeps an error class of 128 characters and replaces a longer one by Error", () => {
    const at = "E".repeat(128);
    expect(scrub(raw({ errorClass: at })).error_class).toBe(at);
    expect(scrub(raw({ errorClass: at + "E" })).error_class).toBe("Error");
  });

  it("cuts a frame's function name to 256 characters", () => {
    const frame = { url: "https://app.example/app.js", line: 1, col: 2 };
    const at = "f".repeat(256);
    const report = scrub(
      raw({
        frames: [
          { ...frame, fn: at },
          { ...frame, fn: at + "g".repeat(44) },
        ],
      }),
    );
    expect(report.frames.map((f) => f.fn)).toEqual([at, at]);
  });

  it("cuts the page's URL and every frame's URL to 2048 characters", () => {
    const base = "https://app.example/";
    const at = base + "p".repeat(2048 - base.length);
    const long = at + "q".repeat(500);
    const report = scrub(
      raw({
        pageUrl: long,
        frames: [
          { url: at, line: 1, col: 1, fn: "" },
          { url: long, line: 2, col: 1, fn: "" },
        ],
      }),
    );
    expect(report.page_url).toBe(at);
    expect(report.frames.map((f) => f.url)).toEqual([at, at]);
  });
});
