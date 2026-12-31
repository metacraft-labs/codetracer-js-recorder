/**
 * `startRecording` (`packages/runtime/src/runtime.ts`): the library path that
 * connects a runtime to the native addon's trace writer, for programs that
 * embed the recorder rather than run under the `record` command (which
 * generates its own runner, see AGENTS.md "There are THREE implementations of
 * the `__ct` runtime").
 *
 * Nothing here is mocked: the native addon writes the `.ct` container and
 * `ct-print` (codetracer-trace-format-nim) or the addon's span reader decodes
 * it again.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { spawnSync } from "node:child_process";
import { AsyncResource } from "node:async_hooks";

import {
  createRuntime,
  loadNativeAddon,
  startRecording,
  SPAN_STATUS_OK,
} from "@codetracer/runtime";
import type {
  CtRuntime,
  RecordingSession,
  TraceManifest,
} from "@codetracer/runtime";
import {
  requireCtPrint,
  ctPrintJson,
  ctPrintFull,
  findCtFile,
  type CtPrintBundle,
} from "../helpers/ct-print.js";

const ADDON_PATH = path.resolve(
  __dirname,
  "../../crates/recorder_native/index.node",
);
const RUNTIME_ENTRY = path.resolve(
  __dirname,
  "../../packages/runtime/dist/index.js",
);

/** fn 0 `<module>`, fn 1 `greet(name)`; step sites 1 and 2. */
const MANIFEST: TraceManifest = {
  formatVersion: 1,
  paths: ["src/main.js"],
  functions: [
    { name: "<module>", pathIndex: 0, line: 1, col: 0 },
    { name: "greet", pathIndex: 0, line: 3, col: 0, params: ["name"] },
  ],
  sites: [
    { kind: "call", pathIndex: 0, line: 1, col: 0, fnId: 0 },
    { kind: "step", pathIndex: 0, line: 4, col: 2 },
    { kind: "step", pathIndex: 0, line: 5, col: 2 },
  ],
};

/** An `arguments` object holding `values`, as instrumented code passes it. */
function argsOf(...values: unknown[]): IArguments {
  return (function (..._values: unknown[]) {
    return arguments;
  })(...values);
}

// =============================================
// test_start_recording_session
// =============================================
describe("test_start_recording_session", () => {
  let tmpDir: string;
  let manifestPath: string;
  let session: RecordingSession | null;
  const realConsoleLog = console.log;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-start-recording-"));
    manifestPath = path.join(tmpDir, "codetracer.manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(MANIFEST));
    session = null;
  });

  afterEach(() => {
    // A test that failed half-way must not leave console capture installed.
    if (session) {
      try {
        session.stop();
      } catch {
        // already stopped
      }
    }
    console.log = realConsoleLog;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function newRuntime(): CtRuntime {
    const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
    rt.init(manifestPath);
    return rt;
  }

  function start(
    rt: CtRuntime,
    opts: { args?: string[]; columnAware?: boolean } = {},
  ): RecordingSession {
    session = startRecording({
      runtime: rt,
      addonPath: ADDON_PATH,
      outDir: path.join(tmpDir, "traces"),
      program: "app.js",
      skipProcessHooks: true,
      ...opts,
    });
    expect(session).not.toBeNull();
    return session!;
  }

  /** Record steps 1 and 2 in a new session and return the trace directory. */
  function recordTwoSteps(opts: { columnAware?: boolean } = {}): string {
    const rt = newRuntime();
    const s = start(rt, opts);
    rt.step(1);
    rt.step(2);
    return s.stop();
  }

  it("refuses a runtime whose manifest has not been loaded", () => {
    const rt = createRuntime({ bufferCapacity: 16, skipProcessHooks: true });
    expect(() =>
      startRecording({
        runtime: rt,
        addonPath: ADDON_PATH,
        outDir: path.join(tmpDir, "traces"),
        program: "app.js",
        skipProcessHooks: true,
      }),
    ).toThrow(/init/);
  });

  it("loads the addon from a path relative to the working directory", () => {
    const relative = path.relative(process.cwd(), ADDON_PATH);
    expect(path.isAbsolute(relative)).toBe(false);
    const addon = loadNativeAddon(relative);
    expect(addon).not.toBeNull();
    expect(typeof addon!.version()).toBe("string");
  });

  it("refuses to stop twice", () => {
    const s = start(newRuntime());
    s.stop();
    expect(() => s.stop()).toThrow(/already stopped/);
  });

  it("restores the console and stops tracking async contexts when it stops", () => {
    const rt = newRuntime();
    const before = console.log;
    const s = start(rt);
    expect(console.log).not.toBe(before);
    expect(rt.asyncTracker.enabled).toBe(true);
    s.stop();
    expect(console.log).toBe(before);
    expect(rt.asyncTracker.enabled).toBe(false);
  });

  it("records the program's console output as Write events", () => {
    const rt = newRuntime();
    const s = start(rt);
    rt.step(1);
    console.log("hello from the embedded program");
    console.error("trouble in the embedded program");
    rt.step(2);
    const traceDir = s.stop();

    requireCtPrint();
    const bundle = ctPrintJson(findCtFile(traceDir)) as CtPrintBundle;
    const kindOf = (text: string) =>
      (bundle.ioEvents ?? []).find((e) => (e.data ?? "").includes(text))?.kind;
    expect(kindOf("hello from the embedded program")).toBe("elkWrite");
    expect(kindOf("trouble in the embedded program")).toBe("elkWriteStderr");
  });

  it("keeps the sign of a recorded -0", () => {
    const rt = newRuntime();
    const s = start(rt);
    rt.enter(1, argsOf(-0));
    rt.step(1);
    rt.ret(1, -0);
    const traceDir = s.stop();

    requireCtPrint();
    const bundle = ctPrintFull(findCtFile(traceDir));
    const call = bundle.events.find(
      (e) => e.kind === "call_entry" && e.function === "greet",
    );
    expect(call, "no call of greet recorded").toBeDefined();
    const arg = (
      call as { args: Array<{ value: { kind: string; f?: string } }> }
    ).args[0].value;
    expect(arg.kind).toBe("Float");
    expect(Object.is(Number(arg.f), -0), `recorded as ${arg.f}`).toBe(true);
  });

  it("keeps the sign of a -0 an exception unwinds a call with", () => {
    const rt = newRuntime();
    const s = start(rt);
    rt.enter(1, argsOf(1));
    rt.step(1);
    // The value thrown is returned unchanged, for the guard to throw on.
    expect(Object.is(rt.unwind(1, -0), -0)).toBe(true);
    const traceDir = s.stop();

    requireCtPrint();
    const bundle = ctPrintFull(findCtFile(traceDir));
    const exit = bundle.events.find(
      (e) => e.kind === "call_exit" && e.function === "greet",
    ) as { exception?: { kind: string; f?: string } } | undefined;
    expect(exit, "no exit of greet recorded").toBeDefined();
    // Vacuity guard: the exit is the exception's, not a return.
    expect(exit!.exception, "the exit carries no exception").toBeDefined();
    expect(exit!.exception!.kind).toBe("Float");
    expect(
      Object.is(Number(exit!.exception!.f), -0),
      `recorded as ${exit!.exception!.f}`,
    ).toBe(true);
  });

  it("records correlation markers into the trace", () => {
    const rt = newRuntime();
    const s = start(rt);
    rt.step(1);
    rt.markCorrelation("send", "order-flow", "order-17", undefined, "orderId");
    rt.step(2);
    const traceDir = s.stop();

    requireCtPrint();
    const bundle = ctPrintFull(findCtFile(traceDir));
    const marker = bundle.events.find(
      (e) => e.kind === "io" && e.correlation_marker !== undefined,
    );
    expect(marker, "no correlation marker in the trace").toBeDefined();
    expect(marker).toMatchObject({
      boundary_id: "order-flow",
      direction: "send",
      key_value: "order-17",
    });
  });

  it("records the metadata of a web-request span", () => {
    const rt = newRuntime();
    const s = start(rt);
    rt.step(1);
    const id = rt.webRequestStart("GET /api/users/2", [
      ["http.method", "GET"],
      ["http.url", "/api/users/2"],
    ]);
    expect(id).not.toBe(0);
    rt.step(2);
    rt.webRequestStop(id, SPAN_STATUS_OK, [["http.status_code", "200"]]);
    const traceDir = s.stop();

    const spans = JSON.parse(
      s.addon.readSpanStream(findCtFile(traceDir), false),
    ) as Array<{ span_id: number; label: string; metadata: string[][] }>;
    const opened = spans.find((sp) => sp.span_id === id);
    expect(opened, JSON.stringify(spans)).toBeDefined();
    expect(opened!.label).toBe("GET /api/users/2");
    expect(opened!.metadata).toEqual(
      expect.arrayContaining([
        ["http.method", "GET"],
        ["http.url", "/api/users/2"],
      ]),
    );
  });

  it("records each async context the program runs in as a thread", () => {
    const rt = newRuntime();
    const s = start(rt);
    rt.step(1);
    new AsyncResource("CT_TEST_CONTEXT").runInAsyncScope(() => rt.step(2));
    const traceDir = s.stop();

    requireCtPrint();
    const bundle = ctPrintFull(findCtFile(traceDir));
    const kinds = bundle.events.map((e) => e.kind);
    expect(kinds).toContain("thread_start");
    expect(kinds).toContain("thread_switch");
  });

  it("returns null, leaving the program unrecorded, when the trace directory cannot be created", () => {
    // The output directory sits below a regular file, so the addon cannot
    // create it and its startRecording throws.
    const blocker = path.join(tmpDir, "not-a-directory");
    fs.writeFileSync(blocker, "");
    const rt = newRuntime();
    const before = console.log;

    session = startRecording({
      runtime: rt,
      addonPath: ADDON_PATH,
      outDir: path.join(blocker, "traces"),
      program: "app.js",
      skipProcessHooks: true,
    });

    expect(session).toBeNull();
    // Nothing of a session was installed: the console is the program's own
    // and no async context is tracked.
    expect(console.log).toBe(before);
    expect(rt.asyncTracker.enabled).toBe(false);
  });

  /**
   * The column-aware flag of the recording in `traceDir` and the column of
   * each of its step events, as `ct-print --full` shows them (the same view
   * `tests/integration/column-aware.test.ts` reads for the `record` command).
   */
  function columnsOf(traceDir: string): {
    flag: boolean | undefined;
    columns: unknown[];
  } {
    requireCtPrint();
    const full = ctPrintFull(findCtFile(traceDir)) as unknown as {
      metadata?: { flags?: { has_column_aware_steps?: boolean } };
      events: Array<{ kind: string; column?: number }>;
    };
    const steps = full.events.filter((e) => e.kind === "step");
    expect(steps.length).toBeGreaterThan(0);
    return {
      flag: full.metadata?.flags?.has_column_aware_steps,
      columns: steps.map((e) => e.column),
    };
  }

  it("records column-aware steps by default", () => {
    const { flag, columns } = columnsOf(recordTwoSteps());
    expect(flag).toBe(true);
    for (const column of columns) {
      expect(typeof column).toBe("number");
    }
  });

  it("records line-only steps when columnAware is false", () => {
    const { flag, columns } = columnsOf(recordTwoSteps({ columnAware: false }));
    expect(flag).toBe(false);
    for (const column of columns) {
      expect(column).toBeUndefined();
    }
  });

  it("records the arguments it is given, and none by default", () => {
    const withArgs = start(newRuntime(), { args: ["--port", "3000"] });
    const withArgsDir = withArgs.stop();
    const withoutArgs = start(newRuntime());
    const withoutArgsDir = withoutArgs.stop();

    requireCtPrint();
    const given = ctPrintJson(findCtFile(withArgsDir)) as CtPrintBundle;
    const none = ctPrintJson(findCtFile(withoutArgsDir)) as CtPrintBundle;
    expect(given.metadata?.args).toEqual(["--port", "3000"]);
    expect(none.metadata?.args ?? []).toEqual([]);
  });
});

// =============================================
// test_start_recording_exit_hook
// =============================================
describe("test_start_recording_exit_hook", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-start-recording-exit-"));
    fs.writeFileSync(
      path.join(tmpDir, "codetracer.manifest.json"),
      JSON.stringify(MANIFEST),
    );
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  /**
   * Run `script` in a new Node process with the runtime enabled and without
   * `NODE_OPTIONS`, so that Node's defaults decide how a crash ends it.
   */
  function runScript(script: string) {
    const env = { ...process.env };
    delete env.CODETRACER_JS_RECORDER_DISABLED;
    delete env.NODE_OPTIONS;
    return spawnSync(process.execPath, ["-e", script], {
      encoding: "utf-8",
      env,
      timeout: 60_000,
    });
  }

  /** Record in a child process that exits without calling stop(). */
  function recordWithoutStop(skipProcessHooks: boolean): string {
    const outDir = path.join(tmpDir, "traces");
    const script = `
      const path = require("node:path");
      const { createRuntime, startRecording } = require(${JSON.stringify(RUNTIME_ENTRY)});
      const dir = ${JSON.stringify(tmpDir)};
      const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
      rt.init(path.join(dir, "codetracer.manifest.json"));
      const session = startRecording({
        runtime: rt,
        addonPath: ${JSON.stringify(ADDON_PATH)},
        outDir: ${JSON.stringify(outDir)},
        program: "app.js",
        skipProcessHooks: ${skipProcessHooks},
      });
      if (!session) process.exit(3);
      rt.step(1);
      rt.step(2);
    `;
    const child = runScript(script);
    expect(child.status, child.stderr).toBe(0);
    return outDir;
  }

  /**
   * Record in a child process through the `__ct` singleton, whose crash hooks
   * are installed as in any program that embeds the recorder by importing
   * it, and end the program with `crash` before it stops the recording.
   */
  function recordUntilCrash(crash: string): {
    status: number | null;
    stderr: string;
    outDir: string;
  } {
    const outDir = path.join(tmpDir, "traces");
    const script = `
      const path = require("node:path");
      const { __ct, startRecording } = require(${JSON.stringify(RUNTIME_ENTRY)});
      __ct.init(path.join(${JSON.stringify(tmpDir)}, "codetracer.manifest.json"));
      const session = startRecording({
        runtime: __ct,
        addonPath: ${JSON.stringify(ADDON_PATH)},
        outDir: ${JSON.stringify(outDir)},
        program: "app.js",
      });
      if (!session) process.exit(3);
      __ct.step(1);
      __ct.step(2);
      ${crash}
    `;
    const child = runScript(script);
    return { status: child.status, stderr: child.stderr, outDir };
  }

  /** Every `.ct` container written under `dir`. */
  function containers(dir: string): string[] {
    if (!fs.existsSync(dir)) return [];
    return (fs.readdirSync(dir, { recursive: true }) as string[])
      .filter((f) => f.endsWith(".ct"))
      .map((f) => path.join(dir, f));
  }

  it("finalizes a recording the program never stopped when the process exits", () => {
    const outDir = recordWithoutStop(false);
    const written = containers(outDir);
    expect(written).toHaveLength(1);

    requireCtPrint();
    const bundle = ctPrintJson(written[0]) as CtPrintBundle;
    expect(bundle.steps!.length).toBeGreaterThanOrEqual(2);
  });

  it("leaves an unstopped recording alone when skipProcessHooks is set", () => {
    const outDir = recordWithoutStop(true);
    expect(containers(outDir)).toEqual([]);
  });

  // A failing program's trace is usually the one worth reading, and Node's
  // own exit status for the crash is what tells its caller it failed
  // (https://nodejs.org/api/process.html#exit-codes): the runtime's crash
  // hooks must keep both. The `uncaughtException` hook used to re-throw,
  // which ends the process with status 7 without running the exit hook that
  // writes the trace; the `unhandledRejection` hook turned the crash into a
  // normal exit with status 0.
  it.each([
    {
      name: "an uncaught exception",
      crash: `throw new Error("boom after recording");`,
      report: "Error: boom after recording",
    },
    {
      name: "an unhandled rejection",
      crash: `Promise.reject(new Error("rejected after recording"));`,
      report: "Error: rejected after recording",
    },
  ])(
    "finalizes a recording when the program dies of $name, which Node still reports with status 1",
    ({ crash, report }) => {
      const run = recordUntilCrash(crash);
      expect(
        { status: run.status, traces: containers(run.outDir).length },
        run.stderr,
      ).toEqual({ status: 1, traces: 1 });
      expect(run.stderr).toContain(report);

      requireCtPrint();
      const bundle = ctPrintJson(containers(run.outDir)[0]) as CtPrintBundle;
      expect(bundle.steps!.length).toBeGreaterThanOrEqual(2);
    },
  );
});
