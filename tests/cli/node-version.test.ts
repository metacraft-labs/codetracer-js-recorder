/**
 * `record` refuses a Node older than the recorder supports at once, in one
 * sentence that names the version it needs and the one it found.
 *
 * Ubuntu 24.04's own `nodejs` package is 18.19. The recording would fail
 * later there, a TypeScript program on its first type annotation, with an
 * error that does not name the cause.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import {
  NODE_VERSIONS,
  nodeVersionProblem,
} from "../../packages/cli/src/node-version.js";

const ROOT = path.resolve(__dirname, "../..");
const CLI = path.join(ROOT, "packages/cli/dist/index.js");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "ct-node-version-"));
afterAll(() => fs.rmSync(work, { recursive: true, force: true }));

const program = path.join(work, "hello.js");
fs.writeFileSync(program, 'console.log("program ran");\n');

/** Run the CLI in a Node that says it is `version`. */
function cli(version: string, args: string[], env: NodeJS.ProcessEnv = {}) {
  const preload = path.join(work, `node-${version}.cjs`);
  fs.writeFileSync(
    preload,
    `Object.defineProperty(process, "version", { value: "${version}" });\n`,
  );
  return spawnSync(process.execPath, ["--require", preload, CLI, ...args], {
    encoding: "utf-8",
    timeout: 60_000,
    env: { ...process.env, ...env },
  });
}

describe("the Node versions the recorder supports", () => {
  it("are those that strip types by default", () => {
    for (const old of ["v18.19.1", "v20.20.2", "v22.17.1", "v23.5.0"]) {
      expect(nodeVersionProblem(old), old).toContain(old.slice(1));
    }
    for (const good of [
      "v22.18.0",
      "v22.24.0",
      "v23.6.0",
      "v24.0.0",
      "v26.15.1",
    ]) {
      expect(nodeVersionProblem(good), good).toBeUndefined();
    }
  });

  it("are named the same in the README and the changelog", () => {
    for (const file of ["README.md", "CHANGELOG.md"]) {
      const text = fs.readFileSync(
        path.join(ROOT, "packages/cli", file),
        "utf-8",
      );
      expect(text, file).toContain(NODE_VERSIONS);
    }
  });
});

describe("codetracer-js-recorder on an old Node", () => {
  it("refuses to record, in one sentence, and does not run the program", () => {
    const out = path.join(work, "out");
    const run = cli("v18.19.1", ["record", program, "-o", out]);
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr.trim().split("\n")).toEqual([
      `Error: codetracer-js-recorder needs ${NODE_VERSIONS}, but this is Node.js 18.19.1.`,
    ]);
    expect(run.stdout).toBe("");
    expect(fs.existsSync(out)).toBe(false);
  });

  it("still prints its version, and runs the program when recording is off", () => {
    expect(cli("v18.19.1", ["--version"]).status).toBe(0);
    const run = cli("v18.19.1", ["record", program], {
      CODETRACER_JS_RECORDER_DISABLED: "1",
    });
    expect(run.status, run.stderr).toBe(0);
    expect(run.stdout).toContain("program ran");
  });
});
