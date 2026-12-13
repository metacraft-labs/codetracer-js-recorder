/**
 * The browser runtime stub `instrument --browser` writes next to an
 * ahead-of-time instrumented bundle (`codetracer-runtime.js`, built by
 * `buildBrowserRuntimeStub` in `packages/cli/src/instrument-cmd.ts`).
 *
 * The stub is the third implementation of the `__ct` runtime (see
 * AGENTS.md): it speaks the daemon's message protocol, newline-delimited
 * JSON over a WebSocket, and mirrors `@codetracer/runtime-browser`'s
 * queue-and-flush semantics and value encoding. These cases run the stub
 * the CLI really wrote in a fresh V8 context standing in for the page
 * (`stub-harness.ts`) and check what it sends.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import * as vm from "node:vm";
import { runCli } from "../helpers/cli.js";
import {
  ctOf,
  eventsSent,
  loadStub,
  socketClass,
  type RecordingSocket,
} from "./stub-harness.js";

let tmp: string;
/** The stub's source, as `instrument --browser` wrote it. */
let stub: string;
/** The merged manifest `instrument` wrote beside it. */
let manifest: unknown;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-stub-"));
  const src = path.join(tmp, "src");
  fs.mkdirSync(src);
  fs.writeFileSync(
    path.join(src, "app.js"),
    "function add(a, b) {\n  const sum = a + b;\n  return sum;\n}\nadd(1, 2);\n",
  );
  const out = path.join(tmp, "out");
  const r = await runCli(["instrument", src, "--out", out, "--browser"]);
  expect(r.status, r.stderr).toBe(0);
  stub = fs.readFileSync(path.join(out, "codetracer-runtime.js"), "utf-8");
  manifest = JSON.parse(
    fs.readFileSync(path.join(out, "codetracer.manifest.json"), "utf-8"),
  );
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** The only socket a page opened. */
function onlySocket(sockets: RecordingSocket[]): RecordingSocket {
  expect(sockets).toHaveLength(1);
  return sockets[0];
}

describe("stub_session_start", () => {
  it("opens the session with the page's title and the manifest", () => {
    const { page, sockets } = loadStub(stub, {
      document: { title: "Checkout" },
    });
    ctOf(page).flush();
    expect(eventsSent(onlySocket(sockets))).toEqual([
      { kind: "SessionStart", program: "Checkout", args: [] },
      { kind: "Manifest", manifest },
    ]);
  });

  it('names the program "browser" on a page without a title', () => {
    const { page, sockets } = loadStub(stub);
    ctOf(page).flush();
    expect(eventsSent(onlySocket(sockets))[0]).toEqual({
      kind: "SessionStart",
      program: "browser",
      args: [],
    });
  });

  it("takes the program and args the page set, args as strings", () => {
    // A replay runner records a materialised trace's provenance this way.
    const { page, sockets } = loadStub(stub, {
      document: { title: "Checkout" },
      __codetracer_program: "replay of session 7",
      __codetracer_args: ["--seq-from", 3],
    });
    ctOf(page).flush();
    expect(eventsSent(onlySocket(sockets))[0]).toEqual({
      kind: "SessionStart",
      program: "replay of session 7",
      args: ["--seq-from", "3"],
    });
  });

  it("connects to the endpoint the page set over the baked-in one", () => {
    const { sockets } = loadStub(stub, {
      __codetracer_endpoint: "ws://127.0.0.1:9999/elsewhere",
    });
    expect(onlySocket(sockets).url).toBe("ws://127.0.0.1:9999/elsewhere");
  });
});

describe("stub_existing_runtime", () => {
  it("leaves a __ct the page already has in place and opens no socket", () => {
    const existing = { step() {} };
    const { page, sockets } = loadStub(stub, { __ct: existing });
    expect(page.__ct).toBe(existing);
    expect(sockets).toEqual([]);
  });
});

describe("stub_daemon_socket", () => {
  // The daemon socket is the recorder's: it must be opened with the
  // WebSocket constructor as it was before a boundary shim patched it, or
  // it is recorded as a socket the page opened.
  it("opens it with the boundary shim's original WebSocket", () => {
    const sockets: RecordingSocket[] = [];
    loadStub(stub, {
      WebSocket: socketClass(sockets, "page"),
      __ctBoundaryShim: {
        originals: { WebSocket: socketClass(sockets, "shim original") },
      },
    });
    expect(onlySocket(sockets).madeBy).toBe("shim original");
  });

  it("prefers the replay runner's original WebSocket", () => {
    const sockets: RecordingSocket[] = [];
    loadStub(stub, {
      WebSocket: socketClass(sockets, "page"),
      __ctReplay: {
        originals: { WebSocket: socketClass(sockets, "replay original") },
      },
      __ctBoundaryShim: {
        originals: { WebSocket: socketClass(sockets, "shim original") },
      },
    });
    expect(onlySocket(sockets).madeBy).toBe("replay original");
  });

  it("uses the page's WebSocket when nothing is published", () => {
    const sockets: RecordingSocket[] = [];
    loadStub(stub, { WebSocket: socketClass(sockets, "page") });
    expect(onlySocket(sockets).madeBy).toBe("page");
  });
});

describe("stub_flush", () => {
  it("sends one frame when 256 events are queued, not before", () => {
    const { page, sockets } = loadStub(stub);
    const socket = onlySocket(sockets);
    const ct = ctOf(page);
    // SessionStart and Manifest are queued already: 2 + 253 = 255.
    for (let i = 0; i < 253; i++) ct.step(i);
    expect(socket.frames).toEqual([]);
    ct.step(253);
    expect(socket.frames).toHaveLength(1);
    const events = eventsSent(socket);
    expect(events).toHaveLength(256);
    expect(events[255]).toEqual({ kind: "Step", siteId: 253 });
  });

  it("sends nothing on an explicit flush with an empty queue", () => {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    ct.flush();
    ct.flush();
    expect(onlySocket(sockets).frames).toHaveLength(1);
  });

  it("sends no frame when no event it holds can be written", () => {
    // A BigInt key cannot be written as JSON: the marker is left out, and
    // its batch, now empty, is not sent.
    const { page, sockets } = loadStub(stub);
    const socket = onlySocket(sockets);
    const ct = ctOf(page);
    ct.flush();
    expect(socket.frames).toHaveLength(1);
    ct.markCorrelation("send", "http", 10n);
    ct.flush();
    expect(socket.frames).toHaveLength(1);
    ct.step(1);
    ct.flush();
    expect(socket.frames).toHaveLength(2);
    expect(eventsSent(socket).slice(2)).toEqual([{ kind: "Step", siteId: 1 }]);
  });

  it("leaves out an event JSON writes as nothing, as when the page's toJSON answers undefined", () => {
    // The JSON.stringify the stub captured still calls a `toJSON` the page
    // puts on Object.prototype; one that answers undefined makes it return
    // undefined, which is no line of an event.
    const { page, sockets } = loadStub(stub);
    const socket = onlySocket(sockets);
    const ct = ctOf(page);
    ct.flush();
    expect(socket.frames).toHaveLength(1);
    vm.runInContext(
      "Object.prototype.toJSON = function () { return undefined; };",
      page,
    );
    try {
      ct.step(1);
      ct.flush();
    } finally {
      vm.runInContext("delete Object.prototype.toJSON;", page);
    }
    expect(socket.frames).toHaveLength(1);
    ct.step(2);
    ct.flush();
    expect(socket.frames).toHaveLength(2);
    expect(eventsSent(socket).slice(2)).toEqual([{ kind: "Step", siteId: 2 }]);
  });
});

describe("stub_value_encoding", () => {
  /** The `args` of the Call event `enter` sends for `values`. */
  function encoded(values: unknown[]): unknown[] {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    ct.enter(1, values);
    ct.flush();
    const call = eventsSent(onlySocket(sockets)).find((e) => e.kind === "Call");
    expect(call?.fnId).toBe(1);
    return call?.args as unknown[];
  }

  it("encodes numbers as the Node runtime does", () => {
    // numberTypeKind() in packages/runtime/src/runtime.ts: an Int only when
    // a safe integer and not -0; every other finite number a Float.
    expect(encoded([7, -0, 1.5, 2 ** 53, NaN, Infinity, -Infinity])).toEqual([
      { value: 7, typeKind: "Int" },
      { value: 0, typeKind: "Float" },
      { value: 1.5, typeKind: "Float" },
      { value: 2 ** 53, typeKind: "Float" },
      { value: "NaN", typeKind: "Raw" },
      { value: "Infinity", typeKind: "Raw" },
      { value: "-Infinity", typeKind: "Raw" },
    ]);
  });

  it("cuts strings at 1000 characters", () => {
    const [atLimit, overLimit] = encoded(["a".repeat(1000), "b".repeat(1001)]);
    expect(atLimit).toEqual({ value: "a".repeat(1000), typeKind: "String" });
    expect(overLimit).toEqual({ value: "b".repeat(1000), typeKind: "String" });
  });

  it("encodes the other kinds of value", () => {
    function named(): void {}
    expect(
      encoded([true, null, undefined, named, () => {}, { a: 1 }, [1]]),
    ).toEqual([
      { value: true, typeKind: "Bool" },
      { value: null, typeKind: "None" },
      { value: null, typeKind: "None" },
      { value: "named", typeKind: "FunctionKind" },
      { value: "anonymous", typeKind: "FunctionKind" },
      { value: "[object]", typeKind: "Raw" },
      { value: "[object]", typeKind: "Raw" },
    ]);
  });

  it("reports a return value and hands it back", () => {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    const value = { kept: true };
    expect(ct.ret(4, value)).toBe(value);
    ct.write(9, 1);
    ct.flush();
    expect(eventsSent(onlySocket(sockets)).slice(2)).toEqual([
      {
        kind: "Return",
        fnId: 4,
        returnValue: { value: "[object]", typeKind: "Raw" },
      },
      { kind: "Assignment", siteId: 9 },
    ]);
  });
});

describe("stub_value_capture_runs_no_program_code", () => {
  // The stub reads no property of an object (it sends `[object]`), but it
  // reads a function's name and calls built-ins to encode primitives: the
  // name is read through its descriptor, and the built-ins are the ones the
  // stub captured when it loaded, not ones the page replaced since.

  it("reads a function's name through its descriptor, never its getter", () => {
    const { page, sockets } = loadStub(stub);
    let calls = 0;
    function named(): void {}
    Object.defineProperty(named, "name", {
      get() {
        calls += 1;
        return "named";
      },
    });
    const ct = ctOf(page);
    ct.enter(1, [named]);
    ct.flush();
    const call = eventsSent(onlySocket(sockets)).find((e) => e.kind === "Call");
    expect(calls, "the stub called the name getter").toBe(0);
    expect(call?.args).toEqual([
      { value: "[getter]", typeKind: "FunctionKind" },
    ]);
  });

  it("calls none of the built-ins the page replaced after the stub loaded", () => {
    const { page, sockets } = loadStub(stub);
    // Replace, in the page's own realm, every built-in the stub could
    // encode a primitive with, with one that counts its calls.
    vm.runInContext(
      `globalThis.calls = {};
      function wrap(owner, ownerName, key) {
        const original = owner[key];
        owner[key] = function (...args) {
          calls[ownerName + "." + key] = (calls[ownerName + "." + key] || 0) + 1;
          return Reflect.apply(original, this, args);
        };
      }
      wrap(String.prototype, "String.prototype", "slice");
      wrap(Number, "Number", "isSafeInteger");
      wrap(Number, "Number", "isNaN");
      wrap(Number, "Number", "isFinite");
      wrap(Object, "Object", "is");
      wrap(globalThis, "globalThis", "isNaN");
      wrap(globalThis, "globalThis", "isFinite");`,
      page,
    );
    const ct = ctOf(page);
    ct.enter(1, ["s".repeat(1500), 7, -0, NaN, Infinity]);
    ct.flush();
    const call = eventsSent(onlySocket(sockets)).find((e) => e.kind === "Call");
    expect(page.calls, "replaced built-ins the stub called").toEqual({});
    expect(call?.args).toEqual([
      { value: "s".repeat(1000), typeKind: "String" },
      { value: 7, typeKind: "Int" },
      { value: 0, typeKind: "Float" },
      { value: "NaN", typeKind: "Raw" },
      { value: "Infinity", typeKind: "Raw" },
    ]);
  });

  it("queues and sends its events through none of the built-ins the page replaced", () => {
    const { page, sockets } = loadStub(stub);
    // The queue and its frame: what the stub could push, join or
    // stringify them with, and call its own functions through.
    vm.runInContext(
      `globalThis.calls = {};
      function wrap(owner, ownerName, key) {
        const original = owner[key];
        owner[key] = function (...args) {
          calls[ownerName + "." + key] = (calls[ownerName + "." + key] || 0) + 1;
          return Reflect.apply(original, this, args);
        };
      }
      wrap(Array.prototype, "Array.prototype", "push");
      wrap(Array.prototype, "Array.prototype", "join");
      wrap(Array.prototype, "Array.prototype", "map");
      wrap(JSON, "JSON", "stringify");
      wrap(Function.prototype, "Function.prototype", "call");
      wrap(Function.prototype, "Function.prototype", "apply");`,
      page,
    );
    const ct = ctOf(page);
    ct.step(1);
    ct.enter(1, [1]);
    ct.ret(1, 2);
    ct.write(2);
    ct.flush();
    expect(page.calls, "replaced built-ins the stub called").toEqual({});
    // Control: one frame, a line for each event, the session's own first.
    const socket = onlySocket(sockets);
    expect(socket.frames).toHaveLength(1);
    expect(eventsSent(socket).map((e) => e.kind)).toEqual([
      "SessionStart",
      "Manifest",
      "Step",
      "Call",
      "Return",
      "Assignment",
    ]);
  });
});

describe("stub_event_capture_stops_at_its_budget", () => {
  // The stub encodes each value as one node (an object is `[object]`), so
  // the node budget of an event (10 000, as in the other runtimes) bounds
  // how many of a call's arguments it encodes; the rest are `[budget]`,
  // tagged NonExpanded, and are not read.

  it("encodes a call's arguments up to the budget and marks the rest [budget]", () => {
    const { page, sockets } = loadStub(stub);
    let reads = 0;
    const args: unknown[] = new Array(10_002).fill(1);
    Object.defineProperty(args, 10_001, {
      enumerable: true,
      get() {
        reads += 1;
        return 1;
      },
    });
    const ct = ctOf(page);
    ct.enter(1, args);
    ct.flush();
    const call = eventsSent(onlySocket(sockets)).find((e) => e.kind === "Call");
    const sent = call?.args as Array<{ value: unknown; typeKind: string }>;
    expect(sent).toHaveLength(10_002);
    expect(sent[9_999]).toEqual({ value: 1, typeKind: "Int" });
    expect(sent.slice(10_000)).toEqual([
      { value: "[budget]", typeKind: "NonExpanded" },
      { value: "[budget]", typeKind: "NonExpanded" },
    ]);
    expect(reads, "the stub read an argument past the budget").toBe(0);
  });

  it("control: a call with exactly the budget's worth of arguments is encoded whole", () => {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    ct.enter(1, new Array(10_000).fill(2));
    ct.flush();
    const call = eventsSent(onlySocket(sockets)).find((e) => e.kind === "Call");
    const sent = call?.args as Array<{ value: unknown; typeKind: string }>;
    expect(sent).toHaveLength(10_000);
    expect(sent.every((a) => a.typeKind === "Int")).toBe(true);
  });
});

describe("stub_correlation_marker", () => {
  it("runs no setter the page put on Object.prototype", () => {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    vm.runInContext(
      `var ran = [];
      ["payload", "showText"].forEach(function (name) {
        Object.defineProperty(Object.prototype, name, {
          set: function () { ran[ran.length] = name; },
          configurable: true,
        });
      });`,
      page,
    );
    try {
      ct.markCorrelation("send", "http", "req-1", { id: 1 }, "body");
    } finally {
      vm.runInContext(
        "delete Object.prototype.payload; delete Object.prototype.showText;",
        page,
      );
    }
    ct.flush();
    expect(JSON.parse(JSON.stringify(page.ran))).toEqual([]);
    expect(
      eventsSent(onlySocket(sockets)).filter(
        (e) => e.kind === "CorrelationMarker",
      ),
    ).toEqual([
      {
        kind: "CorrelationMarker",
        direction: "send",
        boundary: "http",
        key: "req-1",
        payload: { id: 1 },
        showText: "body",
      },
    ]);
  });

  it("sends the payload and the binding to show when given", () => {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    ct.markCorrelation("send", "http", "req-1", { id: 1 }, "body");
    ct.markCorrelation("receive", "http", "req-2");
    ct.flush();
    expect(eventsSent(onlySocket(sockets)).slice(2)).toEqual([
      {
        kind: "CorrelationMarker",
        direction: "send",
        boundary: "http",
        key: "req-1",
        payload: { id: 1 },
        showText: "body",
      },
      {
        kind: "CorrelationMarker",
        direction: "receive",
        boundary: "http",
        key: "req-2",
      },
    ]);
  });

  it("accepts span coverage and sends nothing for it", () => {
    const { page, sockets } = loadStub(stub);
    const ct = ctOf(page);
    ct.markSpanCoverage(1, 2, 3);
    ct.flush();
    expect(eventsSent(onlySocket(sockets)).map((e) => e.kind)).toEqual([
      "SessionStart",
      "Manifest",
    ]);
  });
});

describe("stub_stop", () => {
  it("ends the session, closes the socket and sends nothing after", () => {
    const { page, sockets } = loadStub(stub);
    const socket = onlySocket(sockets);
    const ct = ctOf(page);
    ct.step(1);
    ct.stop();
    expect(socket.closed).toBe(true);
    expect(eventsSent(socket).map((e) => e.kind)).toEqual([
      "SessionStart",
      "Manifest",
      "Step",
      "SessionEnd",
    ]);
    ct.step(2);
    ct.flush();
    ct.stop();
    expect(eventsSent(socket)).toHaveLength(4);
  });
});
