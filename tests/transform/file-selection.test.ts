/**
 * Which files the instrumenter takes, and in which order.
 *
 * `shouldInstrument` decides what is recorded (README "CLI flags":
 * `--include` / `--exclude`; by default every `.js`, `.ts`, `.jsx` and
 * `.tsx` file outside a `node_modules` directory), and `sortedFilesUnder`
 * fixes the order files are instrumented in, which is part of a build's
 * identity: manifest id blocks are minted in that order
 * (`packages/instrumenter/src/files.ts`).
 *
 * No mocks: the walk runs over a real directory tree.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  compareUtf8,
  shouldInstrument,
  sortedFilesUnder,
} from "@codetracer/instrumenter";

// U+FF5E is a single UTF-16 code unit (0xFF5E); U+1F600 is a surrogate
// pair whose first unit is 0xD83D. JavaScript's own string order (UTF-16
// code units) therefore puts the emoji first, while UTF-8 byte order
// (EF BD 9E vs F0 9F 98 80), which is code point order, puts it last.
const FULLWIDTH_TILDE = "～";
const EMOJI = "\u{1F600}";

describe("compareUtf8", () => {
  it("orders strings by their UTF-8 bytes, not by UTF-16 code units", () => {
    // Vacuity guard: the two orders really disagree on this pair.
    expect(EMOJI < FULLWIDTH_TILDE).toBe(true);

    expect(compareUtf8(FULLWIDTH_TILDE, EMOJI)).toBeLessThan(0);
    expect(compareUtf8(EMOJI, FULLWIDTH_TILDE)).toBeGreaterThan(0);
    expect(compareUtf8(EMOJI, EMOJI)).toBe(0);
  });
});

describe("sortedFilesUnder", () => {
  let root: string;

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-sorted-files-"));
    for (const rel of [
      `${EMOJI}.js`,
      `${FULLWIDTH_TILDE}.js`,
      "src/main.js",
      "src/node_modules/inner/index.js",
      "node_modules/dep/index.js",
      "a/x.js",
      "a.js",
      "README.md",
    ]) {
      const file = path.join(root, ...rel.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `// ${rel}\n`);
    }
  });

  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("lists the files by the UTF-8 bytes of their relative paths", () => {
    expect(sortedFilesUnder(root, () => true)).toEqual([
      "README.md",
      "a.js",
      "a/x.js",
      "node_modules/dep/index.js",
      "src/main.js",
      "src/node_modules/inner/index.js",
      `${FULLWIDTH_TILDE}.js`,
      `${EMOJI}.js`,
    ]);
  });

  it("does not descend into a skipped directory name, at any depth", () => {
    expect(
      sortedFilesUnder(root, () => true, {
        skipDirectories: ["node_modules"],
      }),
    ).toEqual([
      "README.md",
      "a.js",
      "a/x.js",
      "src/main.js",
      `${FULLWIDTH_TILDE}.js`,
      `${EMOJI}.js`,
    ]);
  });
});

describe("shouldInstrument", () => {
  it("includes sources under dot directories", () => {
    expect(shouldInstrument(".config/app.js")).toBe(true);
    expect(shouldInstrument("src/.generated/types.ts")).toBe(true);
  });

  it("excludes node_modules reached through dot directories", () => {
    // pnpm keeps every package under `node_modules/.pnpm/`, and Yarn's
    // cache lives under `.yarn/`: both are still dependencies.
    expect(
      shouldInstrument(
        "node_modules/.pnpm/lodash@4.17.21/node_modules/lodash/lodash.js",
      ),
    ).toBe(false);
    expect(shouldInstrument(".yarn/cache/node_modules/pkg/index.js")).toBe(
      false,
    );
  });

  it("matches a Windows path by its forward-slash form", () => {
    expect(shouldInstrument("node_modules\\pkg\\index.js")).toBe(false);
    expect(shouldInstrument("src\\app.ts", { include: ["src/**/*.ts"] })).toBe(
      true,
    );
    expect(shouldInstrument("lib\\app.ts", { include: ["src/**/*.ts"] })).toBe(
      false,
    );
  });

  // The patterns people write for `--include` and `--exclude`, each with the
  // exact files it takes: an update of the glob library must not change them.
  const FILES = [
    "app.js",
    "app.test.js",
    "app.ts",
    "data.json",
    "lib/x1.js",
    "lib/x2.mjs",
    "src/.hidden/h.js",
    "src/app.jsx",
    "src/app.test.ts",
    "src/generated/types.d.ts",
    "src/pages/[id].tsx",
    "src/pages/a b.ts",
    "test/deep/case.js",
    "vendor/node_modules/dep/index.js",
  ];
  const selected = (options: { include?: string[]; exclude?: string[] }) =>
    FILES.filter((file) => shouldInstrument(file, options));

  it.each<[string, string[]]>([
    ["*.js", ["app.js", "app.test.js"]],
    ["src/*", ["src/app.jsx", "src/app.test.ts"]],
    [
      "src/**",
      [
        "src/.hidden/h.js",
        "src/app.jsx",
        "src/app.test.ts",
        "src/generated/types.d.ts",
        "src/pages/[id].tsx",
        "src/pages/a b.ts",
      ],
    ],
    [
      "{src,lib}/**/*.{js,jsx}",
      ["lib/x1.js", "src/.hidden/h.js", "src/app.jsx"],
    ],
    ["lib/x[0-9].@(js|mjs)", ["lib/x1.js", "lib/x2.mjs"]],
    ["lib/x?.js", ["lib/x1.js"]],
    ["*.!(json|ts)", ["app.js", "app.test.js"]],
    ["@(src|test)/**/*.js", ["src/.hidden/h.js", "test/deep/case.js"]],
    ["+(app|test|.)*(js)", ["app.js", "app.test.js"]],
    ["src/pages/\\[id\\].tsx", ["src/pages/[id].tsx"]],
    ["src/pages/a b.ts", ["src/pages/a b.ts"]],
    ["./src/*.jsx", ["src/app.jsx"]],
  ])("--include %s", (pattern, expected) => {
    expect(selected({ include: [pattern], exclude: [] })).toEqual(expected);
  });

  it.each<[string, string[]]>([
    ["**/*.test.*", ["app.test.js", "src/app.test.ts"]],
    ["**/*.d.ts", ["src/generated/types.d.ts"]],
    [
      "**/{test,generated}/**",
      ["src/generated/types.d.ts", "test/deep/case.js"],
    ],
    ["**/.*/**", ["src/.hidden/h.js"]],
    ["**/node_modules/**", ["vendor/node_modules/dep/index.js"]],
    [
      "src/!(pages)/**",
      [
        "src/.hidden/h.js",
        "src/app.jsx",
        "src/app.test.ts",
        "src/generated/types.d.ts",
      ],
    ],
    ["{app,app.test}.{js,ts}", ["app.js", "app.test.js", "app.ts"]],
  ])("--exclude %s", (pattern, removed) => {
    const all = selected({ exclude: [] });
    expect(all).toEqual(FILES.filter((f) => !/\.(json|mjs)$/.test(f)));
    expect(selected({ exclude: [pattern] })).toEqual(
      all.filter((file) => !removed.includes(file)),
    );
  });

  it("takes a file that one of several includes and no exclude matches", () => {
    expect(
      selected({
        include: ["src/**/*.ts", "lib/**"],
        exclude: ["**/generated/**", "**/*.test.ts"],
      }),
    ).toEqual(["lib/x1.js", "lib/x2.mjs", "src/pages/a b.ts"]);
  });
});
