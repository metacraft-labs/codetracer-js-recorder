/**
 * The runtime's process lifecycle hooks (`createRuntime` in
 * `packages/runtime/src/runtime.ts`): unless `skipProcessHooks` is set, a
 * runtime flushes its buffered events when the process exits, when an
 * uncaught exception is about to end it, and when an unhandled promise
 * rejection is reported, so the events recorded before the end of the
 * program reach the trace. The `__ct` singleton the package exports, which is
 * what instrumented code calls, is such a runtime.
 *
 * Each case runs a small program in its own Node process, because the hooks
 * are process-wide: installed in the test runner's process, they would
 * outlive the test. The program prints every batch a runtime flushes as one
 * JSON line, synchronously, so a batch flushed while the process is exiting
 * is still printed.
 */
import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const RUNTIME_ENTRY = path.resolve(
  __dirname,
  "../../packages/runtime/dist/index.js",
);

/**
 * Run `body` in a new Node process after a prelude that loads the runtime
 * package as `runtime` and defines `printBatch`, a flush callback.
 */
function runProgram(body: string): {
  status: number | null;
  lines: string[];
  stderr: string;
} {
  const prelude = `
    const fs = require("node:fs");
    const runtime = require(${JSON.stringify(RUNTIME_ENTRY)});
    function printBatch(batch) {
      fs.writeSync(1, JSON.stringify({ ids: Array.from(batch.ids) }) + "\\n");
    }
  `;
  const env = { ...process.env };
  delete env.CODETRACER_JS_RECORDER_DISABLED;
  const child = spawnSync(process.execPath, ["-e", prelude + body], {
    encoding: "utf-8",
    env,
    timeout: 30_000,
  });
  return {
    status: child.status,
    lines: child.stdout.split("\n").filter((line) => line.length > 0),
    stderr: child.stderr,
  };
}

// =============================================
// test_runtime_process_hooks
// =============================================
describe("test_runtime_process_hooks", () => {
  it("flushes the singleton's buffered events when the process exits", () => {
    const run = runProgram(`
      runtime.__ct.buffer.onFlush = printBatch;
      runtime.__ct.step(1);
      runtime.__ct.step(2);
    `);
    expect(run.status, run.stderr).toBe(0);
    expect(run.lines).toEqual(['{"ids":[1,2]}']);
  });

  it("flushes a created runtime's buffered events when the process exits", () => {
    const run = runProgram(`
      const rt = runtime.createRuntime({ bufferCapacity: 64, onFlush: printBatch });
      rt.step(3);
    `);
    expect(run.status, run.stderr).toBe(0);
    expect(run.lines).toEqual(['{"ids":[3]}']);
  });

  it("installs no hooks when skipProcessHooks is set", () => {
    const run = runProgram(`
      const rt = runtime.createRuntime({
        bufferCapacity: 64,
        skipProcessHooks: true,
        onFlush: printBatch,
      });
      rt.step(1);
    `);
    expect(run.status, run.stderr).toBe(0);
    expect(run.lines).toEqual([]);
  });

  it("flushes the buffered events on an uncaught exception, which still ends the program", () => {
    const run = runProgram(`
      runtime.__ct.buffer.onFlush = printBatch;
      runtime.__ct.step(1);
      runtime.__ct.step(2);
      throw new Error("boom from the recorded program");
    `);
    expect(run.lines).toEqual(['{"ids":[1,2]}']);
    // The exception is not swallowed: the program dies and reports it.
    expect(run.status).not.toBe(0);
    expect(run.stderr).toContain("boom from the recorded program");
  });

  it("flushes the buffered events as soon as an unhandled rejection is reported", () => {
    const run = runProgram(`
      runtime.__ct.buffer.onFlush = printBatch;
      runtime.__ct.step(1);
      Promise.reject(new Error("rejected"));
      // Runs only after the rejection has been reported, and only if the
      // program is still alive by then.
      setTimeout(() => fs.writeSync(1, "later\\n"), 0);
    `);
    expect(run.lines[0], run.stderr).toBe('{"ids":[1]}');
  });
});
