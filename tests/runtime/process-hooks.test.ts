/**
 * The runtime's process lifecycle hooks (`createRuntime` in
 * `packages/runtime/src/runtime.ts`): unless `skipProcessHooks` is set, a
 * runtime flushes its buffered events when the process exits and when an
 * uncaught exception is reported (by default Node raises an unhandled promise
 * rejection as one), so the events recorded before the end of the program
 * reach the trace. The `__ct` singleton the package exports, which is what
 * instrumented code calls, is such a runtime.
 *
 * The hooks only observe: how a program dies stays Node's business, its exit
 * status, its report on stderr and the exit listeners it runs (where
 * `startRecording` finalises the trace) included
 * (`test_runtime_process_hooks_leave_crashes_to_node`).
 *
 * Each case runs a small program in its own Node process, because the hooks
 * are process-wide: installed in the test runner's process, they would
 * outlive the test. The program prints every batch a runtime flushes as one
 * JSON line, synchronously, so a batch flushed while the process is exiting
 * is still printed.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { spawnSync } from "node:child_process";

const RUNTIME_ENTRY = path.resolve(
  __dirname,
  "../../packages/runtime/dist/index.js",
);

/** What a program did in its own Node process. */
interface Run {
  /** The exit status, or null when a signal (or the timeout) ended it. */
  status: number | null;
  /** The non-empty lines it wrote to stdout. */
  lines: string[];
  stderr: string;
}

/**
 * Run Node with `args`. The child gets the test runner's environment without
 * the variable that disables the runtime, without `NODE_OPTIONS`, so that
 * Node's defaults (`--unhandled-rejections=throw` among them) decide how a
 * program dies, and without Node's debug logging, whose lines carry the
 * process id and would make two runs' stderr differ.
 */
function runNode(args: string[]): Run {
  const env = { ...process.env };
  delete env.CODETRACER_JS_RECORDER_DISABLED;
  delete env.NODE_OPTIONS;
  delete env.NODE_DEBUG;
  delete env.NODE_DEBUG_NATIVE;
  const child = spawnSync(process.execPath, args, {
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

/**
 * Run `body` in a new Node process after a prelude that loads the runtime
 * package as `runtime` and defines `printBatch`, a flush callback.
 */
function runProgram(body: string): Run {
  const prelude = `
    const fs = require("node:fs");
    const runtime = require(${JSON.stringify(RUNTIME_ENTRY)});
    function printBatch(batch) {
      fs.writeSync(1, JSON.stringify({ ids: Array.from(batch.ids) }) + "\\n");
    }
  `;
  return runNode(["-e", prelude + body]);
}

/**
 * Run the program saved in `file` in a new Node process: as it is, or with
 * the runtime package loaded first (`--require`), which installs the `__ct`
 * singleton's hooks exactly as a program that imports the runtime does.
 * Both runs execute the same file, so Node's report of a crash quotes the
 * same source lines and stack in both.
 */
function runFile(file: string, withRuntime: boolean): Run {
  return runNode(withRuntime ? ["--require", RUNTIME_ENTRY, file] : [file]);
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
    // The exception is not swallowed: the program dies and reports it, with
    // Node's own status for an uncaught exception.
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr).toContain("boom from the recorded program");
  });

  it("flushes the buffered events by the time an unhandled rejection ends the program", () => {
    const run = runProgram(`
      runtime.__ct.buffer.onFlush = printBatch;
      runtime.__ct.step(1);
      Promise.reject(new Error("rejected"));
      // Runs only after the rejection has been reported, and only if the
      // program is still alive by then: Node ends it at the rejection.
      setTimeout(() => fs.writeSync(1, "later\\n"), 0);
    `);
    // The exit hook flushes at the latest. That the crash hook flushes
    // earlier, as soon as the rejection is reported, is pinned by
    // test_runtime_process_hooks_leave_crashes_to_node.
    expect(run.lines, run.stderr).toEqual(['{"ids":[1]}']);
    expect(run.status).toBe(1);
  });
});

// =============================================
// test_runtime_process_hooks_leave_crashes_to_node
// =============================================
/**
 * Loading the runtime must not change how a program dies. Node decides that:
 * an uncaught exception, or a promise rejection nothing handles, ends the
 * process with status 1 and a report of the error on stderr, after the exit
 * listeners have run, unless the program handles it itself
 * (https://nodejs.org/api/process.html#event-uncaughtexception,
 * https://nodejs.org/api/cli.html#--unhandled-rejectionsmode,
 * https://nodejs.org/api/process.html#exit-codes). The exit listeners include
 * the one `startRecording` finalises the trace in, so a crash must run them.
 *
 * The runtime used to break all of it. Its `uncaughtException` listener
 * flushed and then re-threw, which Node takes for a failure of its own
 * fatal-exception handler: status 7, no exit listeners (so no `.ct`), and no
 * later `uncaughtException` listener, another runtime's or the program's own.
 * Its `unhandledRejection` listener counted every rejection as handled, so a
 * program Node ends with status 1 ran on and exited 0, with nothing on stderr.
 */
describe("test_runtime_process_hooks_leave_crashes_to_node", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-process-hooks-"));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /** Each program reports, from an exit listener, the status Node gives it. */
  const EXIT_LISTENER = `
    const fs = require("node:fs");
    process.on("exit", (code) => {
      fs.writeSync(1, "exit listeners ran, status " + code + "\\n");
    });
  `;

  /** Ways a program dies, and the status Node itself ends it with. */
  const CRASHES = [
    {
      name: "an uncaught exception",
      crash: `throw new Error("boom from the recorded program");`,
      status: 1,
    },
    {
      name: "an unhandled rejection",
      crash: `Promise.reject(new Error("rejected by the recorded program"));`,
      status: 1,
    },
    {
      name: "an unhandled rejection whose reason is not an Error",
      crash: `Promise.reject("not an Error");`,
      status: 1,
    },
    {
      name: "an uncaught exception the program handles itself",
      crash: `
        process.on("uncaughtException", (err) => {
          fs.writeSync(1, "the program handled: " + err.message + "\\n");
        });
        throw new Error("boom the program survives");
      `,
      status: 0,
    },
  ];

  it.each(CRASHES)(
    "leaves $name to Node: the status, report and exit listeners it has without the runtime",
    ({ crash, status }) => {
      const file = path.join(tmpDir, "program.js");
      fs.writeFileSync(file, EXIT_LISTENER + crash);

      // What Node does with the program on its own...
      const plain = runFile(file, false);
      expect(plain.status, plain.stderr).toBe(status);
      expect(plain.lines).toContain(`exit listeners ran, status ${status}`);

      // ...and the runtime, loaded first, changes none of it.
      expect(runFile(file, true)).toEqual(plain);
    },
  );

  it.each([
    {
      name: "an exception thrown in a later task",
      crash: `setTimeout(() => { throw new Error("boom in a timer"); }, 0);`,
      message: "boom in a timer",
    },
    {
      name: "a rejection nothing handles",
      crash: `Promise.reject(new Error("rejected without a handler"));`,
      message: "rejected without a handler",
    },
  ])(
    "flushes as soon as $name is reported, before the program's own handler, which keeps the program running",
    ({ crash, message }) => {
      const run = runProgram(`
        runtime.__ct.buffer.onFlush = printBatch;
        runtime.__ct.step(1);
        process.on("uncaughtException", (err) => {
          fs.writeSync(1, "the program handled: " + err.message + "\\n");
        });
        ${crash}
      `);
      expect(run.lines, run.stderr).toEqual([
        '{"ids":[1]}',
        `the program handled: ${message}`,
      ]);
      expect(run.status, run.stderr).toBe(0);
    },
  );

  it("flushes every runtime in the process when an uncaught exception ends it", () => {
    const run = runProgram(`
      const first = runtime.createRuntime({ bufferCapacity: 64, onFlush: printBatch });
      const second = runtime.createRuntime({ bufferCapacity: 64, onFlush: printBatch });
      first.step(1);
      second.step(2);
      throw new Error("boom with two runtimes");
    `);
    expect(run.lines, run.stderr).toEqual(['{"ids":[1]}', '{"ids":[2]}']);
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("Error: boom with two runtimes");
  });

  it("keeps Node's status, report and exit listeners when the crash hook's flush fails", () => {
    const run = runProgram(`
      let flushes = 0;
      const rt = runtime.createRuntime({
        bufferCapacity: 64,
        onFlush(batch) {
          // Only the crash hook's flush, the first, fails: the batch stays
          // in the buffer for the exit hook's.
          if (flushes++ === 0) throw new Error("the flush failed");
          printBatch(batch);
        },
      });
      process.on("exit", (code) => {
        fs.writeSync(1, "exit listeners ran, status " + code + "\\n");
      });
      rt.step(1);
      throw new Error("boom from the recorded program");
    `);
    expect(run.status, run.stderr).toBe(1);
    expect(run.stderr).toContain("Error: boom from the recorded program");
    expect(run.stderr).not.toContain("the flush failed");
    expect(run.lines).toEqual(['{"ids":[1]}', "exit listeners ran, status 1"]);
  });
});
