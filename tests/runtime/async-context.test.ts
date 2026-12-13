/**
 * Async context tracking in the library runtime, with the contexts chosen by
 * the test.
 *
 * The runtime maps each Node async context (`executionAsyncId()`) onto a
 * thread of the trace (`packages/runtime/src/async-context.ts`): the first
 * event it sees in a context is preceded by a ThreadStart for that context,
 * and an event that runs in a different context from the event before it is
 * preceded by a ThreadSwitch. The web-request span ranges depend on this
 * mapping (`docs/web-request-spans.md`, "The structural bits, for Node").
 *
 * Whether a real `await` resumes in a new context depends on how Node
 * schedules it, so most tests here enter contexts with
 * `AsyncResource.runInAsyncScope`, which runs a callback synchronously inside
 * the resource's own context
 * (https://nodejs.org/api/async_context.html#asyncresourceruninasyncscopefn-thisarg-args).
 * Every event sequence below is therefore exact. The one test that needs real
 * continuations runs in a child process, where nothing but the tracker can
 * have enabled an async hook.
 */
import { describe, it, expect } from "vitest";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { AsyncResource, executionAsyncId } from "node:async_hooks";

import {
  AsyncContextTracker,
  EventBuffer,
  createRuntime,
  EVENT_STEP,
  EVENT_ENTER,
  EVENT_RET,
  EVENT_THREAD_START,
  EVENT_THREAD_SWITCH,
} from "@codetracer/runtime";

/** Event kinds `packages/runtime/src/buffer.ts` documents but does not export. */
const EVENT_ASSIGNMENT = 7;
const EVENT_MARKER = 8;

const RUNTIME_ENTRY = path.resolve(
  __dirname,
  "../../packages/runtime/dist/index.js",
);

/** The buffered (unflushed) events as `[kind, id]` pairs, oldest first. */
function buffered(buffer: EventBuffer): Array<[number, number]> {
  const out: Array<[number, number]> = [];
  for (let i = 0; i < buffer.length; i++) {
    out.push([buffer.eventKinds[i], buffer.ids[i]]);
  }
  return out;
}

/** Run `fn` inside a fresh async context; return that context's id. */
function inNewContext(fn: () => void): number {
  const resource = new AsyncResource("CT_TEST_CONTEXT");
  resource.runInAsyncScope(fn);
  return resource.asyncId();
}

// =============================================
// test_async_context_threads
// =============================================
describe("test_async_context_threads", () => {
  it("starts the current context once, however often tracking is enabled", () => {
    const buffer = new EventBuffer(64);
    const tracker = new AsyncContextTracker();
    const main = executionAsyncId();
    try {
      tracker.enable(buffer);
      tracker.enable(buffer);
      // The second enable is a no-op: one ThreadStart, for the context
      // enable() ran in, which is now the current one.
      expect(buffered(buffer)).toEqual([[EVENT_THREAD_START, main]]);
      expect(tracker.lastCtxId).toBe(main);

      // Still in that context: nothing to record.
      tracker.checkContext(buffer);
      expect(buffered(buffer)).toEqual([[EVENT_THREAD_START, main]]);
    } finally {
      tracker.disable();
    }
  });

  it("starts a context the first time it is seen and switches to it every time execution moves there", () => {
    const buffer = new EventBuffer(64);
    const tracker = new AsyncContextTracker();
    const main = executionAsyncId();
    const a = new AsyncResource("CT_TEST_A");
    const b = new AsyncResource("CT_TEST_B");
    const check = () => tracker.checkContext(buffer);
    try {
      tracker.enable(buffer);
      a.runInAsyncScope(check); // new context: ThreadStart + ThreadSwitch
      a.runInAsyncScope(check); // still in a: nothing
      check(); // back to the context enable() started: a switch only
      b.runInAsyncScope(check); // new context
      a.runInAsyncScope(check); // known context: a switch only

      expect(buffered(buffer)).toEqual([
        [EVENT_THREAD_START, main],
        [EVENT_THREAD_START, a.asyncId()],
        [EVENT_THREAD_SWITCH, a.asyncId()],
        [EVENT_THREAD_SWITCH, main],
        [EVENT_THREAD_START, b.asyncId()],
        [EVENT_THREAD_SWITCH, b.asyncId()],
        [EVENT_THREAD_SWITCH, a.asyncId()],
      ]);
      expect([...tracker.knownContexts].sort((x, y) => x - y)).toEqual(
        [main, a.asyncId(), b.asyncId()].sort((x, y) => x - y),
      );
      expect(tracker.lastCtxId).toBe(a.asyncId());
    } finally {
      tracker.disable();
    }
  });

  it("records nothing after disable, and forgets every context on reset", () => {
    const buffer = new EventBuffer(64);
    const tracker = new AsyncContextTracker();
    const main = executionAsyncId();
    const a = new AsyncResource("CT_TEST_A");
    const check = () => tracker.checkContext(buffer);
    try {
      tracker.enable(buffer);
      a.runInAsyncScope(check);
      expect(buffer.length).toBe(3);

      tracker.disable();
      expect(tracker.enabled).toBe(false);
      check();
      a.runInAsyncScope(check);
      expect(buffer.length).toBe(3);

      tracker.reset();
      expect(tracker.enabled).toBe(false);
      expect(tracker.knownContexts.size).toBe(0);
      expect(tracker.lastCtxId).toBe(0);

      // A context seen before the reset is new again afterwards.
      tracker.enable(buffer);
      a.runInAsyncScope(check);
      expect(buffered(buffer).slice(3)).toEqual([
        [EVENT_THREAD_START, main],
        [EVENT_THREAD_START, a.asyncId()],
        [EVENT_THREAD_SWITCH, a.asyncId()],
      ]);
    } finally {
      tracker.disable();
    }
  });

  it("reset stops tracking", () => {
    const buffer = new EventBuffer(64);
    const tracker = new AsyncContextTracker();
    try {
      tracker.enable(buffer);
      tracker.reset();
      expect(tracker.enabled).toBe(false);
      inNewContext(() => tracker.checkContext(buffer));
      expect(buffer.length).toBe(1);
    } finally {
      tracker.disable();
    }
  });

  it("puts every recorded event on the thread of the context it ran in", () => {
    const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
    const fakeArgs = (function (..._args: unknown[]) {
      return arguments;
    })(1, 2);
    const traceId = "4bf92f3577b34da6a3ce929d0e0e4736";
    const spanId = "00f067aa0ba902b7";
    const cases: Array<[string, () => void, [number, number]]> = [
      ["step", () => rt.step(1), [EVENT_STEP, 1]],
      ["enter", () => rt.enter(2, fakeArgs), [EVENT_ENTER, 2]],
      ["ret", () => void rt.ret(2, "done"), [EVENT_RET, 2]],
      ["write", () => rt.write(3, 42), [EVENT_ASSIGNMENT, 3]],
      [
        "markCorrelation",
        () => rt.markCorrelation("send", "orders", "order-1"),
        [EVENT_MARKER, 0],
      ],
      [
        "markSpanCoverage",
        () => rt.markSpanCoverage(traceId, spanId, 1n, 2n),
        [EVENT_MARKER, 0],
      ],
    ];
    rt.enableAsyncTracking();
    try {
      for (const [name, call, event] of cases) {
        const before = rt.buffer.length;
        const ctx = inNewContext(call);
        expect(buffered(rt.buffer).slice(before), name).toEqual([
          [EVENT_THREAD_START, ctx],
          [EVENT_THREAD_SWITCH, ctx],
          event,
        ]);
      }
    } finally {
      rt.disableAsyncTracking();
    }
  });

  it("removes its async hook on disable, leaving continuations as untracked as before enable", () => {
    // `disable()` documents that it removes the async hook. While the hook is
    // installed Node assigns every promise continuation an async id (the
    // tracker needs that); without it a continuation reports the same id as
    // before `enable()`. A hook left installed would make every promise of
    // the program pay for that tracking after the recording stopped. In a
    // child process, so that no other hook of the test runner interferes.
    const script = `
      const { AsyncContextTracker, EventBuffer } = require(${JSON.stringify(RUNTIME_ENTRY)});
      const { executionAsyncId } = require("node:async_hooks");
      const tracker = new AsyncContextTracker();
      (async () => {
        await null;
        const before = executionAsyncId();
        tracker.enable(new EventBuffer(16));
        await null;
        const during = executionAsyncId();
        tracker.disable();
        await null;
        const after = executionAsyncId();
        process.stdout.write(JSON.stringify({ before, during, after }));
      })();
    `;
    const child = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(0);
    const { before, during, after } = JSON.parse(child.stdout) as {
      before: number;
      during: number;
      after: number;
    };
    expect(during, "the hook gives continuations ids of their own").not.toBe(
      before,
    );
    expect(after).toBe(before);
  });

  it("tells concurrent await continuations apart", () => {
    // Without an enabled async hook Node reports every promise continuation
    // as context 0, so two requests interleaving over `await` would share a
    // thread. Run in a child process: a hook enabled by anything else in the
    // test runner's process would hide that.
    const script = `
      const { createRuntime } = require(${JSON.stringify(RUNTIME_ENTRY)});
      const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
      rt.enableAsyncTracking();
      async function work(site) {
        rt.step(site);
        await null;
        rt.step(site + 1);
      }
      Promise.all([work(10), work(20)]).then(() => {
        const n = rt.buffer.length;
        process.stdout.write(JSON.stringify({
          kinds: Array.from(rt.buffer.eventKinds.slice(0, n)),
          ids: Array.from(rt.buffer.ids.slice(0, n)),
        }));
      });
    `;
    const child = spawnSync(process.execPath, ["-e", script], {
      encoding: "utf-8",
      timeout: 30_000,
    });
    expect(child.status, child.stderr).toBe(0);
    const { kinds, ids } = JSON.parse(child.stdout) as {
      kinds: number[];
      ids: number[];
    };

    // The thread each step ran on: the id of the latest ThreadSwitch before
    // it, or the context enable() started.
    const threadOf = new Map<number, number>();
    let current = ids[0];
    expect(kinds[0]).toBe(EVENT_THREAD_START);
    for (let i = 0; i < kinds.length; i++) {
      if (kinds[i] === EVENT_THREAD_SWITCH) current = ids[i];
      if (kinds[i] === EVENT_STEP) threadOf.set(ids[i], current);
    }
    expect([...threadOf.keys()].sort((x, y) => x - y)).toEqual([
      10, 11, 20, 21,
    ]);
    // Both calls start synchronously, on the thread enable() started; each
    // continuation runs in a context of its own.
    expect(threadOf.get(10)).toBe(ids[0]);
    expect(threadOf.get(20)).toBe(ids[0]);
    const continuations = new Set([threadOf.get(11), threadOf.get(21)]);
    expect(continuations.size).toBe(2);
    expect(continuations.has(ids[0])).toBe(false);
  });
});
