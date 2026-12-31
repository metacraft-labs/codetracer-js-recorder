/**
 * The runtime's environment configuration (`packages/runtime/src/config.ts`)
 * and what the disabled runtime does with it.
 *
 * The variables are the ones the README lists under "Environment variables":
 * the output directory, defaulting to
 * `./ct-traces/`; and `CODETRACER_JS_RECORDER_DISABLED`, which turns the runtime
 * into a no-op when it is `true` or `1` (`TRUE` too, as the `record` command
 * reads the value case-insensitively). Include and exclude glob lists are
 * CLI fallbacks, parsed by `parseGlobList`; the runtime does not filter.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { parseGlobList, readConfig, createRuntime } from "@codetracer/runtime";

const VARS = [
  "CODETRACER_JS_RECORDER_OUT_DIR",
  "CODETRACER_JS_RECORDER_DISABLED",
] as const;

/** Clear the recorder's variables for each test and restore them after. */
function isolateEnvironment(): void {
  let saved: Record<string, string | undefined> = {};
  beforeEach(() => {
    saved = {};
    for (const name of VARS) {
      saved[name] = process.env[name];
      delete process.env[name];
    }
  });
  afterEach(() => {
    for (const name of VARS) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
  });
}

// =============================================
// test_read_config
// =============================================
describe("test_read_config", () => {
  isolateEnvironment();

  it("defaults to ./ct-traces/ and recording enabled", () => {
    expect(readConfig()).toEqual({
      outDir: "./ct-traces/",
      disabled: false,
    });
  });

  it("takes the output directory from CODETRACER_JS_RECORDER_OUT_DIR", () => {
    process.env.CODETRACER_JS_RECORDER_OUT_DIR = "/srv/traces";
    expect(readConfig().outDir).toBe("/srv/traces");
  });

  it.each(["true", "1", "TRUE"])(
    "CODETRACER_JS_RECORDER_DISABLED=%s disables recording",
    (value) => {
      process.env.CODETRACER_JS_RECORDER_DISABLED = value;
      expect(readConfig().disabled).toBe(true);
    },
  );

  it.each(["false", "0", ""])(
    "CODETRACER_JS_RECORDER_DISABLED=%j leaves recording enabled",
    (value) => {
      process.env.CODETRACER_JS_RECORDER_DISABLED = value;
      expect(readConfig().disabled).toBe(false);
    },
  );

  it("does not expose include or exclude patterns: the runtime does not filter", () => {
    expect(readConfig()).not.toHaveProperty("include");
    expect(readConfig()).not.toHaveProperty("exclude");
  });
});

describe("test_parse_glob_list", () => {
  it("splits on commas, trimming and dropping empty entries", () => {
    expect(parseGlobList(" src/**/*.js , ,lib/*.ts,")).toEqual([
      "src/**/*.js",
      "lib/*.ts",
    ]);
    expect(parseGlobList("**/*.test.js,, dist/** ")).toEqual([
      "**/*.test.js",
      "dist/**",
    ]);
  });

  it("yields no patterns for an unset or empty value", () => {
    expect(parseGlobList(undefined)).toEqual([]);
    expect(parseGlobList("")).toEqual([]);
  });
});

// =============================================
// test_runtime_disabled_by_environment
// =============================================
describe("test_runtime_disabled_by_environment", () => {
  isolateEnvironment();
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-config-test-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it("does not load the manifest: the runtime stays uninitialised", () => {
    process.env.CODETRACER_JS_RECORDER_DISABLED = "1";
    const manifestPath = path.join(tmpDir, "codetracer.manifest.json");
    fs.writeFileSync(
      manifestPath,
      JSON.stringify({ formatVersion: 1, paths: [], functions: [], sites: [] }),
    );

    const rt = createRuntime({ bufferCapacity: 16, skipProcessHooks: true });
    rt.init(manifestPath);

    expect(rt.config.disabled).toBe(true);
    expect(rt.initialized).toBe(false);
    expect(rt.manifest).toBeNull();
  });
});
