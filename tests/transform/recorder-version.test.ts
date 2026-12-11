/**
 * The recorder version instrumented output declares, and the check that
 * refuses to reuse a build of another version
 * (`packages/instrumenter/src/version.ts`).
 *
 * Instrumented code is only meaningful with the runtime it was made for,
 * so every instrumented file ends with a `/*! @codetracer/recorder-version
 * … *\/` comment, the merged manifest carries `recorderVersion`, and
 * `checkInstrumentedBuild` compares an existing build against both. The
 * version is also a path segment of the bundle archive
 * (`instrumented/{recorder_version}/`), which is what `VERSION_SHAPE`
 * guards.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  instrument,
  mergeManifestSlices,
  nextManifestIdBases,
  checkInstrumentedBuild,
  declaredRecorderVersion,
  manifestDocument,
  manifestFileContents,
  recorderVersionDeclaration,
  MANIFEST_FILE_NAME,
  RECORDER_VERSION,
  VERSION_SHAPE,
} from "@codetracer/instrumenter";
import type { ManifestSlice } from "@codetracer/instrumenter";

/** Instrument `sources` as one build, the way a merging caller must. */
function instrumentBuild(sources: Record<string, string>) {
  const slices: ManifestSlice[] = [];
  const code: Record<string, string> = {};
  for (const [file, source] of Object.entries(sources)) {
    const result = instrument(source, {
      filename: file,
      idBases: nextManifestIdBases(slices),
    });
    slices.push(result.manifestSlice);
    code[file] = result.code;
  }
  return { code, merged: mergeManifestSlices(slices) };
}

describe("VERSION_SHAPE", () => {
  it("accepts semantic versions, this recorder's own included", () => {
    for (const version of [
      RECORDER_VERSION,
      "0.1.0",
      "1.2.3-rc.1+build.5",
      "10.0.0-alpha",
      "v2",
    ]) {
      expect(VERSION_SHAPE.test(version), version).toBe(true);
    }
  });

  it("accepts at most 64 characters", () => {
    expect(VERSION_SHAPE.test("1".repeat(64))).toBe(true);
    expect(VERSION_SHAPE.test("1".repeat(65))).toBe(false);
  });

  it("rejects what is not a plain archive path segment", () => {
    // `..` and `.` would step out of (or stay in) the archive directory;
    // a version must start with a letter or a digit.
    for (const version of [
      "",
      ".",
      "..",
      "../x",
      ".1.0",
      "-1.0",
      "+1.0",
      "1/0",
      "1\\0",
      "1 0",
    ]) {
      expect(VERSION_SHAPE.test(version), JSON.stringify(version)).toBe(false);
    }
  });
});

describe("declaredRecorderVersion", () => {
  it("reads the version an instrumented file declares, and null for none", () => {
    const { code } = instrumentBuild({ "a.js": "var a = 1;\n" });
    expect(declaredRecorderVersion(code["a.js"]!)).toBe(RECORDER_VERSION);
    expect(declaredRecorderVersion("var a = 1;\n")).toBeNull();
  });

  it("reads one version from the files of one build concatenated", () => {
    // What a bundler does with instrumented modules: every module keeps
    // its own declaration.
    const { code } = instrumentBuild({
      "a.js": "var a = 1;\n",
      "b.js": "var b = 2;\n",
    });
    expect(declaredRecorderVersion(code["a.js"]! + code["b.js"]!)).toBe(
      RECORDER_VERSION,
    );
  });

  it("reports two different versions as conflicting, in any order", () => {
    const one = recorderVersionDeclaration("1.0.0");
    const two = recorderVersionDeclaration("2.0.0");
    expect(declaredRecorderVersion(`${one}\nvar a;\n${two}\n`)).toBe(
      "<conflicting>",
    );
    expect(declaredRecorderVersion(`${two}\n${one}\n${two}\n`)).toBe(
      "<conflicting>",
    );
  });
});

describe("manifestDocument and manifestFileContents", () => {
  const { merged } = instrumentBuild({
    "m.js": "function f(a) {\n  return a;\n}\nf(1);\n",
  });

  it("stamps the format version and the recorder version it is given", () => {
    expect(manifestDocument(merged, "9.9.9")).toEqual({
      formatVersion: 1,
      recorderVersion: "9.9.9",
      ...merged,
    });
    expect(manifestDocument(merged).recorderVersion).toBe(RECORDER_VERSION);
  });

  it("serialises the document as JSON indented by two spaces", () => {
    // One serialisation for the CLI and every bundler plugin, so the same
    // build gives the same bytes (and the same build hash).
    const text = manifestFileContents(merged);
    expect(JSON.parse(text)).toEqual(manifestDocument(merged));
    const lines = text.split("\n");
    expect(lines.slice(0, 3)).toEqual([
      "{",
      '  "formatVersion": 1,',
      `  "recorderVersion": "${RECORDER_VERSION}",`,
    ]);
    expect(lines[lines.length - 1]).toBe("}");
  });
});

describe("checkInstrumentedBuild", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-version-check-"));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** Write `files` (relative path → text) under the build directory. */
  function writeFiles(files: Record<string, string>): void {
    for (const [rel, text] of Object.entries(files)) {
      const file = path.join(dir, ...rel.split("/"));
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, text);
    }
  }

  it("accepts a build of this version that also holds plain files", () => {
    // A code file that declares no version is not instrumented output
    // (the caller put it there) and is not a mismatch.
    const { code, merged } = instrumentBuild({ "app.js": "var a = 1;\n" });
    writeFiles({
      [MANIFEST_FILE_NAME]: manifestFileContents(merged),
      "app.js": code["app.js"]!,
      "vendor/plain.js": "console.log('not instrumented');\n",
      "vendor/plain.mjs": "export const x = 1;\n",
    });
    expect(checkInstrumentedBuild(dir)).toEqual([]);
  });

  it("checks .mjs and .cjs files as well as .js", () => {
    const { merged } = instrumentBuild({ "app.js": "var a = 1;\n" });
    writeFiles({
      [MANIFEST_FILE_NAME]: manifestFileContents(merged),
      "app.js": `var a = 1;\n${recorderVersionDeclaration("0.0.0-js")}\n`,
      "esm.mjs": `export const x = 1;\n${recorderVersionDeclaration("0.0.1-esm")}\n`,
      "lib/cjs.cjs": `module.exports = 1;\n${recorderVersionDeclaration("0.0.2-cjs")}\n`,
    });
    expect(checkInstrumentedBuild(dir)).toEqual([
      { file: "app.js", declared: "0.0.0-js" },
      { file: "esm.mjs", declared: "0.0.1-esm" },
      { file: "lib/cjs.cjs", declared: "0.0.2-cjs" },
    ]);
  });

  it("does not check a directory that holds no build", () => {
    writeFiles({
      "esm.mjs": `export const x = 1;\n${recorderVersionDeclaration("0.0.1-esm")}\n`,
    });
    expect(checkInstrumentedBuild(dir)).toEqual([]);
  });
});
