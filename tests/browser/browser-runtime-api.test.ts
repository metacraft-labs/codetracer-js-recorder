/**
 * The `__ct` browser runtime's public surface
 * (`packages/runtime-browser/src/index.ts`) at its edges: how values are
 * encoded at each limit, what the lookups of the manifest and of the
 * platform originals prefer, what `ret` hands back, what a correlation
 * marker carries, and how the buffer behaves while the socket connects.
 *
 * The transport is an in-memory `BrowserTransport` (the runtime's own
 * `transportFactory` seam), and the flush timer, where a case needs one,
 * is a timer of the test's own published as the boundary shim publishes
 * its originals (`__ctBoundaryShim.originals`), which the runtime reads
 * by design: so each case runs one step at a time, with no wall-clock
 * time involved.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  type BrowserEvent,
  type BrowserTransport,
  type RuntimeOriginals,
  createBrowserRuntime,
  encodeValue,
  installBrowserRuntime,
  resolveManifest,
  resolveOriginals,
} from "../../packages/runtime-browser/src/index.js";

/** A transport that keeps what it is sent; OPEN unless told otherwise. */
class MemoryTransport implements BrowserTransport {
  readonly sent: string[] = [];
  readyState: number;
  constructor(readyState = 1) {
    this.readyState = readyState;
  }
  send(payload: string): void {
    if (this.readyState !== 1) {
      throw new Error(`send() while readyState is ${this.readyState}`);
    }
    this.sent.push(payload);
  }
  close(): void {
    this.readyState = 3;
  }
  events(): BrowserEvent[] {
    return this.sent
      .flatMap((batch) => batch.split("\n"))
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as BrowserEvent);
  }
}

const g = globalThis as {
  __ctReplay?: { originals?: Partial<RuntimeOriginals> };
  __ctBoundaryShim?: { originals?: Partial<RuntimeOriginals> };
  __codetracer_manifest?: unknown;
  __ct?: unknown;
};

afterEach(() => {
  delete g.__ctReplay;
  delete g.__ctBoundaryShim;
  delete g.__codetracer_manifest;
  delete g.__ct;
});

describe("encodeValue at its limits", () => {
  it("keeps a string of 1000 characters and cuts a longer one to 1000", () => {
    const at = "s".repeat(1000);
    expect(encodeValue(at)).toEqual({ value: at, typeKind: "String" });
    expect(encodeValue(at + "t")).toEqual({ value: at, typeKind: "String" });
  });

  it("encodes a number as Int only when it is a safe integer and not -0", () => {
    expect(encodeValue(Number.MAX_SAFE_INTEGER).typeKind).toBe("Int");
    expect(encodeValue(-Number.MAX_SAFE_INTEGER).typeKind).toBe("Int");
    expect(encodeValue(2 ** 53).typeKind).toBe("Float");
    expect(encodeValue(-(2 ** 53)).typeKind).toBe("Float");
    expect(encodeValue(0).typeKind).toBe("Int");
    expect(encodeValue(-0)).toEqual({ value: -0, typeKind: "Float" });
    expect(encodeValue(1.5).typeKind).toBe("Float");
  });

  it("names each non-finite number by its sign", () => {
    expect(encodeValue(Infinity)).toEqual({
      value: "Infinity",
      typeKind: "Raw",
    });
    expect(encodeValue(-Infinity)).toEqual({
      value: "-Infinity",
      typeKind: "Raw",
    });
    expect(encodeValue(NaN)).toEqual({ value: "NaN", typeKind: "Raw" });
  });

  it("stops at maxDepth levels of nesting", () => {
    expect(encodeValue([[[1]]], { maxDepth: 2 })).toEqual({
      typeKind: "Seq",
      value: [
        {
          typeKind: "Seq",
          value: [{ value: "[depth limit]", typeKind: "Raw" }],
        },
      ],
    });
    expect(encodeValue([[[1]]], { maxDepth: 3 })).toEqual({
      typeKind: "Seq",
      value: [
        {
          typeKind: "Seq",
          value: [{ typeKind: "Seq", value: [{ value: 1, typeKind: "Int" }] }],
        },
      ],
    });
  });

  it("marks only the elements past maxSize", () => {
    const ints = (n: number) =>
      Array.from({ length: n }, (_, i) => ({ value: i, typeKind: "Int" }));
    expect(encodeValue([0, 1, 2], { maxSize: 3 })).toEqual({
      typeKind: "Seq",
      value: ints(3),
    });
    expect(encodeValue([0, 1, 2, 3, 4], { maxSize: 3 })).toEqual({
      typeKind: "Seq",
      value: [...ints(3), { value: "[... 2 more]", typeKind: "Raw" }],
    });
  });

  it("encodes an object reached twice without a cycle both times", () => {
    const shared = { a: 1 };
    const struct = {
      typeKind: "Struct",
      value: { fields: [{ name: "a", value: { value: 1, typeKind: "Int" } }] },
    };
    expect(encodeValue([shared, shared])).toEqual({
      typeKind: "Seq",
      value: [struct, struct],
    });
    const cyclic: unknown[] = [];
    cyclic.push(cyclic);
    expect(encodeValue(cyclic)).toEqual({
      typeKind: "Seq",
      value: [{ value: "[circular]", typeKind: "Raw" }],
    });
  });

  it("encodes an error by its message", () => {
    expect(encodeValue(new TypeError("boom"))).toEqual({
      value: "boom",
      typeKind: "Error",
    });
  });
});

describe("resolveManifest", () => {
  it("falls back to the page's manifest when the option is null or absent", () => {
    const fromPage = { formatVersion: 1, paths: ["page.js"] };
    const page = { __codetracer_manifest: fromPage };
    expect(resolveManifest(null, page)).toBe(fromPage);
    expect(resolveManifest(undefined, page)).toBe(fromPage);
    const given = { formatVersion: 1, paths: [] };
    expect(resolveManifest(given, page)).toBe(given);
  });

  it("is what a runtime given a null manifest ships", () => {
    const manifest = { formatVersion: 1, paths: ["page.js"] };
    g.__codetracer_manifest = manifest;
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      manifest: null,
      flushIntervalMs: 0,
    });
    runtime.flush();
    expect(transport.events()[1]).toEqual({ kind: "Manifest", manifest });
  });
});

describe("resolveOriginals", () => {
  it("prefers the replay runner's originals to the shim's, entry by entry", () => {
    const named = (name: string) =>
      Object.defineProperty(() => 0, "name", { value: name });
    g.__ctBoundaryShim = {
      originals: { dateNow: named("shim"), performanceNow: named("shim") },
    };
    expect(resolveOriginals().dateNow.name).toBe("shim");
    g.__ctReplay = { originals: { dateNow: named("replay") } };
    expect(resolveOriginals().dateNow.name).toBe("replay");
    // The replay runner's has no clock: the module's own, not the shim's.
    expect(resolveOriginals().performanceNow).not.toBe(
      g.__ctBoundaryShim.originals!.performanceNow,
    );
  });
});

describe("the runtime's calls", () => {
  it("ret hands back the value it was given, enabled or not", () => {
    const value = { result: 42 };
    const runtime = createBrowserRuntime({
      transportFactory: () => new MemoryTransport(),
      flushIntervalMs: 0,
    });
    expect(runtime.ret(0, value)).toBe(value);
    expect(createBrowserRuntime({ disabled: true }).ret(0, value)).toBe(value);
  });

  it("a correlation marker carries its payload and text only when given", () => {
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
    });
    runtime.markCorrelation("send", "http", "k1", { id: 7 }, "order 7");
    runtime.markCorrelation("recv", "http", "k1");
    runtime.flush();
    const markers = transport
      .events()
      .filter((e) => e.kind === "CorrelationMarker");
    expect(markers).toEqual([
      {
        kind: "CorrelationMarker",
        direction: "send",
        boundary: "http",
        key: "k1",
        payload: { id: 7 },
        showText: "order 7",
      },
      {
        kind: "CorrelationMarker",
        direction: "recv",
        boundary: "http",
        key: "k1",
      },
    ]);
  });

  it("a correlation marker runs no setter the page put on Object.prototype", () => {
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
    });
    const names = ["payload", "showText"];
    const ran: string[] = [];
    for (const name of names) {
      Object.defineProperty(Object.prototype, name, {
        set() {
          ran[ran.length] = name;
        },
        configurable: true,
      });
    }
    try {
      runtime.markCorrelation("send", "http", "k1", { id: 7 }, "order 7");
    } finally {
      for (const name of names) {
        delete (Object.prototype as Record<string, unknown>)[name];
      }
    }
    runtime.flush();
    expect(ran).toEqual([]);
    expect(
      transport.events().filter((e) => e.kind === "CorrelationMarker"),
    ).toEqual([
      {
        kind: "CorrelationMarker",
        direction: "send",
        boundary: "http",
        key: "k1",
        payload: { id: 7 },
        showText: "order 7",
      },
    ]);
  });

  it("an event JSON cannot write is left out, and the page's later calls do not throw", () => {
    // A marker's key is the page's value: a BigInt (or a cycle) cannot be
    // written as JSON. That must cost the marker, not every later flush.
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
      flushThreshold: 4,
    });
    runtime.flush();
    runtime.markCorrelation("send", "http", 10n);
    expect(() => {
      for (let i = 0; i < 12; i++) runtime.step(i);
      runtime.flush();
    }).not.toThrow();
    const kinds = transport.events().map((e) => e.kind);
    expect(kinds.filter((k) => k === "Step")).toHaveLength(12);
    expect(kinds).not.toContain("CorrelationMarker");
  });

  it("sends no frame when no event it holds can be written", () => {
    // Its only event left out, the batch is empty: nothing is sent, and
    // the next batch goes out as usual.
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
    });
    runtime.flush();
    const frames = transport.sent.length;
    runtime.markCorrelation("send", "http", 10n);
    runtime.flush();
    expect(transport.sent).toHaveLength(frames);
    runtime.step(1);
    runtime.flush();
    expect(transport.sent).toHaveLength(frames + 1);
    expect(transport.events().map((e) => e.kind)).toContain("Step");
  });

  it("leaves out an event JSON writes as nothing, as when the page's toJSON answers undefined", () => {
    // The captured JSON.stringify still calls a `toJSON` the page puts on
    // Object.prototype; one that answers undefined makes it return
    // undefined, which is no line of an event.
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
    });
    runtime.flush();
    const frames = transport.sent.length;
    Object.defineProperty(Object.prototype, "toJSON", {
      value: () => undefined,
      configurable: true,
      writable: true,
    });
    try {
      runtime.step(1);
      runtime.flush();
    } finally {
      delete (Object.prototype as Record<string, unknown>).toJSON;
    }
    expect(transport.sent).toHaveLength(frames);
    runtime.step(2);
    runtime.flush();
    expect(transport.sent).toHaveLength(frames + 1);
    expect(transport.events().slice(-1)).toEqual([{ kind: "Step", siteId: 2 }]);
  });

  it("installBrowserRuntime installs one runtime, however often it is called", () => {
    let built = 0;
    const options = {
      transportFactory: () => (built++, new MemoryTransport()),
      flushIntervalMs: 0,
    };
    const first = installBrowserRuntime(options);
    expect(installBrowserRuntime(options)).toBe(first);
    expect(g.__ct).toBe(first);
    expect(built).toBe(1);
  });
});

describe("the buffer", () => {
  it("flushes when it reaches flushThreshold events, not one later", () => {
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushThreshold: 3,
      flushIntervalMs: 0,
    });
    // SessionStart is the first event.
    runtime.step(1);
    expect(transport.sent).toEqual([]);
    runtime.step(2);
    expect(transport.events().map((e) => e.kind)).toEqual([
      "SessionStart",
      "Step",
      "Step",
    ]);
  });

  it("is held while the socket connects and sent once it is open", () => {
    const transport = new MemoryTransport(0);
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushThreshold: 2,
      flushIntervalMs: 0,
    });
    runtime.step(1);
    runtime.step(2);
    runtime.flush();
    expect(transport.sent).toEqual([]);
    expect(runtime.bufferedCount).toBe(3);
    transport.readyState = 1;
    (transport as unknown as { onopen: () => void }).onopen();
    expect(transport.events().map((e) => e.kind)).toEqual([
      "SessionStart",
      "Step",
      "Step",
    ]);
  });

  it("renews its deadline while the socket connects, and no longer", () => {
    const timers: (() => void)[] = [];
    g.__ctBoundaryShim = {
      originals: {
        setTimeout: ((run: () => void) =>
          timers.push(run)) as unknown as typeof setTimeout,
        clearTimeout: (() => undefined) as unknown as typeof clearTimeout,
      },
    };
    // A transport that never reports its opening (no onopen): only the
    // renewed deadline can send what waits.
    const transport = new MemoryTransport(0);
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 50,
    });
    runtime.step(1);
    expect(timers).toHaveLength(1);
    timers.shift()!();
    // Still connecting: nothing sent, the deadline armed again.
    expect(transport.sent).toEqual([]);
    expect(timers).toHaveLength(1);
    transport.readyState = 1;
    timers.shift()!();
    expect(transport.events().map((e) => e.kind)).toEqual([
      "SessionStart",
      "Step",
    ]);
    // Sent: no deadline is left armed.
    expect(timers).toHaveLength(0);
    // A socket that closes while events wait is not polled.
    runtime.step(2);
    transport.readyState = 3;
    timers.shift()!();
    expect(timers).toHaveLength(0);
  });
});
