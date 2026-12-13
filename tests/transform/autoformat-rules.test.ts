/**
 * The rules of the recorder-side autoformat (`packages/instrumenter/src/
 * autoformat.ts`) that `autoformat.test.ts` leaves open:
 *
 *   * `looksMinified` averages whole code points over the non-empty
 *     lines (a CR before the newline is not part of a line) and flags
 *     a source only when the average EXCEEDS the threshold, like the
 *     replay server's `looks_minified`;
 *   * `CT_AUTOFORMAT` and `CT_AUTOFORMAT_THRESHOLD` are read like the
 *     replay server reads them, and `CT_AUTOFORMAT` switches
 *     `tryAutoformat` off unless its caller decides;
 *   * prettier is told the file's name (it picks its parser from it),
 *     and a prettier that fails is reported as failing;
 *   * `tryAutoformat` claims success only when prettier added lines;
 *   * the inverse source map anchors each formatted line on its first
 *     salient identifier (three characters or more, wherever on the
 *     line, never a common keyword), never goes backwards, and decodes
 *     back to the right original line however far down the file it is.
 */

import { describe, it, expect } from "vitest";
import { TraceMap, originalPositionFor } from "@jridgewell/trace-mapping";
import {
  looksMinified,
  generateInverseSourceMap,
  runPrettier,
  tryAutoformat,
  autoformatEnabledByEnv,
  DEFAULT_MINIFIED_THRESHOLD,
} from "@codetracer/instrumenter";

/**
 * Run `body` with the given environment variables set (or removed, for
 * `undefined`), restoring the previous values afterwards.
 */
function withEnv<T>(
  vars: Record<string, string | undefined>,
  body: () => T,
): T {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(vars)) {
    saved.set(name, process.env[name]);
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return body();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/**
 * The 1-based original line each 1-based formatted line maps to
 * (`null` for an unmapped line), read back through a real V3 consumer.
 */
function originalLines(
  map: ReturnType<typeof generateInverseSourceMap>,
  formattedLineCount: number,
): (number | null)[] {
  const consumer = new TraceMap(JSON.stringify(map));
  const lines: (number | null)[] = [];
  for (let line = 1; line <= formattedLineCount; line++) {
    const pos = originalPositionFor(consumer, { line, column: 0 });
    if (pos.line !== null) expect(pos.source).toBe(map.sources[0]);
    lines.push(pos.line);
  }
  return lines;
}

describe("looksMinified", () => {
  it("flags only an average that exceeds the threshold", () => {
    expect(looksMinified("x".repeat(60), 60)).toBe(false);
    expect(looksMinified("x".repeat(61), 60)).toBe(true);
  });

  it("averages in whole characters, like the replay server", () => {
    // 60 and 61 characters: an average of 60.5, which is 60 in whole
    // characters and so does not exceed 60.
    const source = `${"x".repeat(60)}\n${"y".repeat(61)}`;
    expect(looksMinified(source, 60)).toBe(false);
    expect(looksMinified(source, 59)).toBe(true);
  });

  it("leaves blank and whitespace-only lines out of the average", () => {
    const source = `${"x".repeat(80)}\n\n   \n\t\n\n`;
    expect(looksMinified(source, 79)).toBe(true);
  });

  it("counts code points, not UTF-16 code units", () => {
    // 30 emoji: 30 code points, 60 UTF-16 code units.
    const source = "\u{1F600}".repeat(30);
    expect(source.length).toBe(60);
    expect(looksMinified(source, 40)).toBe(false);
    expect(looksMinified(source, 29)).toBe(true);
  });

  it("does not count the CR of a CRLF line ending", () => {
    const line = "x".repeat(60);
    expect(looksMinified(`${line}\r\n${line}\r\n`, 60)).toBe(false);
  });

  it("uses the documented default threshold", () => {
    // 500 characters, as `DEFAULT_MINIFIED_THRESHOLD`'s documentation says.
    expect(DEFAULT_MINIFIED_THRESHOLD).toBe(500);
    expect(looksMinified("x".repeat(500))).toBe(false);
    expect(looksMinified("x".repeat(501))).toBe(true);
  });
});

describe("the CT_AUTOFORMAT switches", () => {
  it("reads CT_AUTOFORMAT with surrounding whitespace", () => {
    for (const value of [" off ", "\tno\n", " 0"]) {
      withEnv({ CT_AUTOFORMAT: value }, () =>
        expect(autoformatEnabledByEnv()).toBe(false),
      );
    }
  });

  it("honours CT_AUTOFORMAT_THRESHOLD", () => {
    // Ten-character lines exceed a threshold of five; prettier then has
    // nothing to break up.
    const source = "var x = 1;\nvar y = 2;\n";
    withEnv({ CT_AUTOFORMAT_THRESHOLD: "5" }, () =>
      expect(tryAutoformat(source, "short.js", { enabled: true }).kind).toBe(
        "no-change",
      ),
    );
  });

  it("ignores a CT_AUTOFORMAT_THRESHOLD that is not a positive number", () => {
    // Short lines: not minified under the default threshold, minified
    // under any threshold below ten characters.
    const source = "var x = 1;\nvar y = 2;\n";
    // A line over the default threshold that prettier cannot break up: with
    // the default threshold in force it is minified, which a threshold read
    // as NaN or as a huge number would hide.
    const long = `// ${"x".repeat(DEFAULT_MINIFIED_THRESHOLD + 50)}`;
    for (const value of ["0", "-5", "many"]) {
      withEnv({ CT_AUTOFORMAT_THRESHOLD: value }, () => {
        expect(tryAutoformat(source, "short.js", { enabled: true }).kind).toBe(
          "not-minified",
        );
        expect(tryAutoformat(long, "long.js", { enabled: true }).kind).toBe(
          "no-change",
        );
      });
    }
  });

  it("lets CT_AUTOFORMAT switch tryAutoformat off unless the caller decides", () => {
    // A short source: when autoformat runs, it stops at "not minified"
    // without starting prettier.
    const source = "var x = 1;\n";
    const unset = { CT_AUTOFORMAT_THRESHOLD: undefined };
    withEnv({ ...unset, CT_AUTOFORMAT: "off" }, () => {
      expect(tryAutoformat(source, "short.js").kind).toBe("skipped");
      expect(tryAutoformat(source, "short.js", { enabled: true }).kind).toBe(
        "not-minified",
      );
    });
    withEnv({ ...unset, CT_AUTOFORMAT: undefined }, () =>
      expect(tryAutoformat(source, "short.js").kind).toBe("not-minified"),
    );
  });
});

describe("runPrettier", () => {
  it("tells prettier the file's name, so a TypeScript file parses", () => {
    // `abstract` members are TypeScript only: prettier's JavaScript
    // parser rejects them.
    const outcome = runPrettier(
      "abstract class Shape{abstract area():number}",
      "shape.ts",
    );
    expect(outcome.kind).toBe("ok");
    if (outcome.kind === "ok") {
      expect(outcome.stdout).toContain("abstract area(): number;");
    }
  });

  it("reports a prettier that fails as an error, not as output", () => {
    const outcome = runPrettier("function (", "broken.js");
    expect(outcome.kind).toBe("error");
    if (outcome.kind === "error") {
      expect(outcome.message).toMatch(/prettier exited with status [1-9]/);
    }
  });
});

describe("tryAutoformat", () => {
  // A line prettier cannot break up: a comment longer than the
  // default threshold.
  const LONG_LINE = `// ${"x".repeat(DEFAULT_MINIFIED_THRESHOLD + 50)}`;

  // Both under the default threshold, whatever the shell exports.
  it("reports no change when prettier adds no line", () => {
    withEnv({ CT_AUTOFORMAT_THRESHOLD: undefined }, () => {
      expect(looksMinified(LONG_LINE)).toBe(true);
      for (const source of [LONG_LINE, `${LONG_LINE}\n`]) {
        expect(tryAutoformat(source, "blob.js", { enabled: true }).kind).toBe(
          "no-change",
        );
      }
    });
  });

  it("reports a source prettier cannot parse as a tool error", () => {
    withEnv({ CT_AUTOFORMAT_THRESHOLD: undefined }, () => {
      const source = `function (${"a,".repeat(DEFAULT_MINIFIED_THRESHOLD)}`;
      const outcome = tryAutoformat(source, "broken.min.js", { enabled: true });
      expect(outcome.kind).toBe("tool-error");
    });
  });
});

describe("generateInverseSourceMap", () => {
  it("anchors on an identifier of exactly three characters", () => {
    const original = "foo(1);\nbar(2);";
    const formatted = "foo(1);\n\nbar(2);\n";
    const map = generateInverseSourceMap(original, formatted, "lib.js");
    expect(originalLines(map, 3)).toEqual([1, null, 2]);
  });

  it("anchors on an identifier that ends its line", () => {
    const original = "alpha\nbravo";
    const formatted = "alpha\n\nbravo\n";
    const map = generateInverseSourceMap(original, formatted, "lib.js");
    expect(originalLines(map, 3)).toEqual([1, null, 2]);
  });

  it("never anchors on a common keyword", () => {
    // Both returns start with `return`; anchoring on it would send the
    // second one back to the first original line.
    const original = "if(a){return 1}\nif(b){return total}";
    const formatted =
      "if (a) {\n  return 1;\n}\nif (b) {\n  return total;\n}\n";
    const map = generateInverseSourceMap(original, formatted, "lib.js");
    expect(originalLines(map, 6)).toEqual([null, null, null, null, 2, null]);
  });

  it("never maps a later formatted line to an earlier original line", () => {
    // `alpha` first occurs on original line 1, so the third formatted
    // line's first identifier points backwards; the map must skip it.
    const original = "var alpha=1;\nvar gamma=alpha+2;\nalpha=gamma;";
    const formatted =
      "var alpha = 1;\nvar gamma = alpha + 2;\nalpha = gamma;\n";
    const map = generateInverseSourceMap(original, formatted, "lib.js");
    const lines = originalLines(map, 3);
    expect(lines[0]).toBe(1);
    expect(lines[1]).toBe(2);
    expect(lines[2]).not.toBeNull();
    expect(lines[2]!).toBeGreaterThanOrEqual(2);
  });

  it("decodes to the right original line far down the file", () => {
    // Original lines 1, 21, 41, ...: line deltas of 20, which take two
    // base64 VLQ digits.
    const count = 100;
    const names = Array.from({ length: count }, (_, i) => `item${i}`);
    const original = names.map((n, i) => `${n}=${i};`).join("\n");
    const picked = names.filter((_, i) => i % 20 === 0);
    const formatted = picked.map((n) => `${n} = 0;\n`).join("");
    const map = generateInverseSourceMap(original, formatted, "lib.js");
    expect(originalLines(map, picked.length)).toEqual([1, 21, 41, 61, 81]);
  });
});
