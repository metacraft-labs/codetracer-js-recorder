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

describe("stub_correlation_marker", () => {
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
