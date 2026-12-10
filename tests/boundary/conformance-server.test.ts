/**
 * The conformance harness's HTTP server (`startHarnessServer` and
 * `openHarnessListener` in `packages/boundary-conformance/src/server.ts`;
 * CodeTracer's JS-Boundary-Recording specification §9.9): the build's files
 * it serves, the routes it answers besides them (`ROUTES`: the fixtures'
 * backend, the hydration gate the harness holds until it releases it, and
 * the ingest a build uploads to, Boundary-Ingest §3 and §4), what it keeps
 * of the batches, and the listener that carries several servers in turn at
 * one origin.
 *
 * No mocks and no browser. Each test starts the real server on a loopback
 * port for a small build written into a temporary directory, and talks to
 * it over real HTTP with Node's `fetch`; the batch bodies are encoded by the
 * boundary format's own codec. A request target with dot segments is sent
 * with `node:http` instead: `fetch` resolves them before it sends (the URL
 * standard's path parsing), and a client that is not a browser need not.
 *
 * Every `fetch` asks for a connection of its own (`Connection: close`). A
 * server on a held listener drops its connections when it closes, and a
 * request the client had sent on one of them as it closed would fail
 * instead of reaching the listener. A promise that must not have resolved
 * yet is checked with a flag its reaction sets, read once the answer that
 * would have followed its resolution has arrived and the event loop has
 * turned once more: never by waiting a while.
 */

import * as fs from "node:fs";
import * as http from "node:http";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  type BatchEnvelope,
  type BoundaryRecord,
  BatchFormatError,
  encodeBatch,
  encodeFrames,
  parseBatch,
  VOCAB,
} from "../../packages/boundary-format/src/index.js";
import {
  type HarnessListener,
  type HarnessServer,
  ITEMS,
  openHarnessListener,
  ROUTES,
  startHarnessServer,
} from "../../packages/boundary-conformance/src/index.js";

/** What the files around the build hold: no server for the build serves it. */
const SENTINEL = "a file outside the build";
const INDEX_HTML = "<!doctype html><title>the build</title>";

/** The build's files, by their path in it. */
const BUILD_FILES: Record<string, string | Uint8Array> = {
  "index.html": INDEX_HTML,
  "page.htm": "<!doctype html><title>htm</title>",
  "app.js": 'console.log("app");\n',
  "module.mjs": "export const m = 1;\n",
  "LOUD.JS": 'console.log("loud");\n',
  "style.css": "body { margin: 0; }\n",
  "nested/deep/sheet.css": "p { margin: 0; }\n",
  "data.json": '{"data":[1,2,3]}',
  // The WebAssembly magic and version.
  "module.wasm": new Uint8Array([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
  // Every byte value.
  "bytes.bin": Uint8Array.from({ length: 256 }, (_, i) => i),
  "with space.html": "<!doctype html><title>with space</title>",
};

const SESSION_ID = "0123456789abcdef".repeat(2);
const BUILD_HASH = "fedcba9876543210".repeat(4);

/** A session's first two records (§5.2): its `Header`, then its `Env`. */
const HEADER: BoundaryRecord = {
  record: "Header",
  vocab: VOCAB,
  protocol_level: 0,
  recorder_id: "conformance-server.test",
  framework: "",
  build_hash: BUILD_HASH,
  session_id: SESSION_ID,
  prev_session: "",
  capabilities: "[]",
};
const ENV: BoundaryRecord = {
  record: "Env",
  ua: "",
  ua_major: 0,
  viewport_w: 800,
  viewport_h: 600,
  dpr: 1,
  locale: "en-US",
  tz: "UTC",
  fonts_digest: "",
  color_scheme: 0,
  reduced_motion: 0,
  arms: "",
  url: "http://127.0.0.1/index.html",
  referrer_origin: "",
  traceparent: "",
};

const mark = (seq: bigint): BoundaryRecord => ({
  record: "Mark",
  seq,
  name: "step",
  data: "{}",
});

/**
 * A batch body of the session (Boundary-Ingest §4): `records`, under an
 * envelope that names the session and has `envelope`'s fields.
 */
function batch(
  envelope: Partial<BatchEnvelope>,
  records: BoundaryRecord[],
): Uint8Array {
  const session: BatchEnvelope = {
    session_id: SESSION_ID,
    batch_seq: 0,
    first_seq: 0,
    last_seq: 0,
    dropped: [],
    build_hash: BUILD_HASH,
    final: false,
  };
  return encodeBatch({ ...session, ...envelope }, encodeFrames(records));
}

/** The session's first batch, not final: `Header`, `Env` and a record. */
const FIRST_BATCH = batch(
  { batch_seq: 0, first_seq: 1, last_seq: 1, final: false },
  [HEADER, ENV, mark(1n)],
);
/** Its last batch, final: a record, then the session's `End`. */
const LAST_BATCH = batch(
  { batch_seq: 1, first_seq: 2, last_seq: 2, final: true },
  [mark(2n), { record: "End", last_seq: 2n, reason: 2 }],
);

/**
 * How long a request that must be answered at once is waited for: only a
 * bound on a wrong server's hold, never a measure of the right one.
 */
const GUARD_MS = 20_000;

const tmpDirs: string[] = [];
/** The servers and listeners the current test opened. */
const opened: { close(): Promise<void> }[] = [];
/** A temporary directory: the build, and the files around it. */
let root = "";
/** The build the tests serve. */
let build = "";

/** Write `files` (contents by relative path) under `dir`. */
function writeFiles(
  dir: string,
  files: Record<string, string | Uint8Array>,
): void {
  for (const [rel, content] of Object.entries(files)) {
    const file = path.join(dir, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "ct-conformance-server-"));
  tmpDirs.push(root);
  build = path.join(root, "build");
  writeFiles(build, BUILD_FILES);
  // Around the build, what an escape from it would reach: a file, a file
  // the build has too, and one in a directory beside the build whose name
  // begins with the build's.
  writeFiles(root, {
    "secret.txt": SENTINEL,
    "index.html": SENTINEL,
    "build-sibling/secret.txt": SENTINEL,
  });
});

afterEach(async () => {
  // The latest first: a server before the listener it took over.
  for (const o of opened.splice(0).reverse()) await o.close();
});

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** Start a harness server for `dir`; it is closed after the test. */
async function serve(
  dir: string,
  listener?: HarnessListener,
): Promise<HarnessServer> {
  const server = await startHarnessServer(dir, { listener });
  opened.push(server);
  return server;
}

/** Open a held listener; it is closed after the test. */
async function listen(): Promise<HarnessListener> {
  const listener = await openHarnessListener();
  opened.push(listener);
  return listener;
}

/** What a test compares of an answer. */
interface Outcome {
  status: number;
  text: string;
}

/** An answer to `fetch`, read whole. */
interface Answer extends Outcome {
  headers: Headers;
  bytes: Uint8Array;
}

/** Send a request on a connection of its own, and read the whole answer. */
async function send(url: string, init: RequestInit = {}): Promise<Answer> {
  const res = await fetch(url, { ...init, headers: { connection: "close" } });
  const bytes = new Uint8Array(await res.arrayBuffer());
  return {
    status: res.status,
    headers: res.headers,
    bytes,
    text: new TextDecoder().decode(bytes),
  };
}

const get = (url: string): Promise<Answer> => send(url);

const post = (url: string, body: string | Uint8Array): Promise<Answer> =>
  // A copy: fetch takes a view of an ArrayBuffer, not of any buffer.
  send(url, {
    method: "POST",
    body: typeof body === "string" ? body : Uint8Array.from(body),
  });

/**
 * GET `target` with the request target sent as it is written, on a
 * connection of its own: `fetch` would resolve its dot segments first
 * (`/../x` is sent as `/x`).
 */
function rawGet(origin: string, target: string): Promise<Outcome> {
  const { hostname, port } = new URL(origin);
  return new Promise((resolve, reject) => {
    const options = { host: hostname, port, path: target, agent: false };
    const req = http.get(options, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("error", reject);
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf-8");
        resolve({ status: res.statusCode ?? 0, text });
      });
    });
    req.on("error", reject);
  });
}

/** `target status "body"`: what a test compares, one line per request. */
function outcome(target: string, answer: Outcome): string {
  return `${target} ${answer.status} ${JSON.stringify(answer.text)}`;
}

/** The `outcome` of each of `targets`, all answered `answer`. */
function expected(targets: string[], answer: Outcome): string[] {
  return targets.map((target) => outcome(target, answer));
}

/** The `outcome` of a GET of each of `targets`, one after the other. */
async function getAll(origin: string, targets: string[]): Promise<string[]> {
  const outcomes: string[] = [];
  for (const target of targets) {
    outcomes.push(outcome(target, await get(origin + target)));
  }
  return outcomes;
}

const NOT_FOUND: Outcome = { status: 404, text: "" };
const BAD_REQUEST: Outcome = { status: 400, text: "" };

/**
 * One turn of the event loop: by then every I/O callback already due has
 * run, and the promise reactions it queued.
 */
const settle = (): Promise<void> =>
  new Promise((resolve) => setImmediate(() => resolve()));

describe("the conformance harness's server: the build's files", () => {
  it("conformance_server_serves_a_build_file_with_its_content_type", async () => {
    const server = await serve(build);
    // A request target, and the type the file it names is served with.
    const cases: [string, string][] = [
      ["/index.html", "text/html; charset=utf-8"],
      ["/page.htm", "text/html; charset=utf-8"],
      ["/app.js", "text/javascript; charset=utf-8"],
      ["/module.mjs", "text/javascript; charset=utf-8"],
      // The extension's case does not matter.
      ["/LOUD.JS", "text/javascript; charset=utf-8"],
      ["/style.css", "text/css; charset=utf-8"],
      ["/nested/deep/sheet.css", "text/css; charset=utf-8"],
      ["/data.json", "application/json"],
      ["/module.wasm", "application/wasm"],
      // Any other extension: bytes, served as they are.
      ["/bytes.bin", "application/octet-stream"],
      // The path is percent-decoded, and the query is no part of it.
      ["/with%20space.html", "text/html; charset=utf-8"],
      ["/index.html?v=2", "text/html; charset=utf-8"],
    ];
    for (const [target, type] of cases) {
      const answer = await get(server.origin + target);
      const { pathname } = new URL(target, server.origin);
      const file = path.join(build, decodeURIComponent(pathname));
      const got = {
        target,
        status: answer.status,
        type: answer.headers.get("content-type"),
        cache: answer.headers.get("cache-control"),
      };
      expect(got).toEqual({ target, status: 200, type, cache: "no-store" });
      expect(answer.bytes).toEqual(new Uint8Array(fs.readFileSync(file)));
    }
  });

  it("conformance_server_answers_404_for_what_is_not_a_file_of_the_build", async () => {
    const server = await serve(build);
    // A missing file; a directory, with or without its slash; and the
    // build's root, a directory too, for which no index is served.
    const targets = ["/missing.html", "/nested", "/nested/", "/"];
    const answers = await getAll(server.origin, targets);
    expect(answers).toEqual(expected(targets, NOT_FOUND));
    // A path that does not percent-decode to UTF-8 names nothing: 400.
    const undecodable = await get(`${server.origin}/%FF.html`);
    expect([undecodable.status, undecodable.text]).toEqual([400, ""]);
    // Negative control: a file in that directory is served.
    const file = await get(`${server.origin}/nested/deep/sheet.css`);
    expect(file.status).toBe(200);
  });

  it("conformance_server_refuses_every_method_but_get_on_a_file_405", async () => {
    const server = await serve(build);
    const file = `${server.origin}/index.html`;
    const methods = ["POST", "PUT", "PATCH", "DELETE", "HEAD"];
    const statuses: string[] = [];
    for (const method of methods) {
      // A body where the method has one.
      const body = method === "DELETE" || method === "HEAD" ? undefined : "x";
      const answer = await send(file, { method, body });
      statuses.push(`${method} ${answer.status}`);
    }
    expect(statuses).toEqual(methods.map((m) => `${m} 405`));
    // Whether the file is there or not: the method is refused first.
    const missing = await post(`${server.origin}/missing.html`, "x");
    expect(missing.status).toBe(405);
    // Negative control: GET serves the file.
    expect((await get(file)).text).toBe(INDEX_HTML);
  });

  it("conformance_server_never_serves_a_file_outside_the_build", async () => {
    const server = await serve(build);
    const secret = path.join(root, "secret.txt");
    // Enough `..` to climb from the build to the root of its file system,
    // and the way down from there to the sentinel.
    const depth = build.split(path.sep).length;
    const fsRoot = path.parse(build).root;
    const down = encodeURIComponent(path.relative(fsRoot, secret));
    // Escapes whose dots and separators are percent-encoded: `fetch` sends
    // them as they are, and the server decodes them.
    const encoded = [
      "/..%2Fsecret.txt",
      "/%2e%2e%2Fsecret.txt",
      "/..%2F..%2F..%2Fsecret.txt",
      // Into the directory beside the build whose name begins with the build's.
      "/..%2Fbuild-sibling%2Fsecret.txt",
      // A backslash, which is a path separator on Windows.
      "/..%5Csecret.txt",
      "/..%5Cbuild-sibling%5Csecret.txt",
      // The sentinel's absolute path, and the climb to the root of the file
      // system and down to the sentinel, with either separator.
      `/${encodeURIComponent(secret)}`,
      `/${"..%2F".repeat(depth)}${down}`,
      `/${"..%5C".repeat(depth)}${down}`,
    ];
    // Dot segments as such, sent as they are written.
    const dotted = [
      "/../secret.txt",
      "/%2e%2e/secret.txt",
      "/nested/../../secret.txt",
    ];
    const answers = await getAll(server.origin, encoded);
    for (const target of dotted) {
      answers.push(outcome(target, await rawGet(server.origin, target)));
    }
    expect(answers).toEqual(expected([...encoded, ...dotted], NOT_FOUND));
    // A `..` above the build's root stays at the root, as in a URL: where
    // the build and the directory around it both have the file, the
    // build's is served.
    const clamped = await get(`${server.origin}/..%2Findex.html`);
    expect([clamped.status, clamped.text]).toEqual([200, INDEX_HTML]);
    // Negative control: each file the escapes aim at is there to be served,
    // as a server for the directory around the build shows.
    const around = await serve(root);
    const aimed = ["/secret.txt", "/build-sibling/secret.txt", "/index.html"];
    const found = await getAll(around.origin, aimed);
    expect(found).toEqual(expected(aimed, { status: 200, text: SENTINEL }));
  });

  it("conformance_server_serves_only_files_strictly_inside_its_root", async () => {
    // A root that is a file has nothing inside it to serve: `/`, which
    // names the root itself, is refused like any other path.
    const server = await serve(path.join(build, "index.html"));
    const targets = ["/", "/index.html"];
    const answers = await getAll(server.origin, targets);
    expect(answers).toEqual(expected(targets, NOT_FOUND));
    // Negative control: served from its directory, the file is there.
    const dir = await serve(build);
    expect((await get(`${dir.origin}/index.html`)).text).toBe(INDEX_HTML);
  });
});

describe("the conformance harness's server: its routes", () => {
  it("conformance_server_answers_the_recorder_configuration_enabled", async () => {
    const server = await serve(build);
    const config = await get(server.origin + ROUTES.config);
    expect(config.status).toBe(200);
    expect(config.headers.get("content-type")).toBe("application/json");
    expect(config.headers.get("cache-control")).toBe("no-store");
    expect(JSON.parse(config.text)).toEqual({ enabled: true });
    // Negative control: the configuration is the answer to a GET alone.
    const posted = await post(server.origin + ROUTES.config, "{}");
    expect(posted.status).toBe(405);
  });

  it("conformance_server_answers_the_items_route_with_ITEMS", async () => {
    const server = await serve(build);
    const items = await get(server.origin + ROUTES.items);
    expect(items.status).toBe(200);
    expect(items.headers.get("content-type")).toBe("application/json");
    expect(items.headers.get("cache-control")).toBe("no-store");
    expect(ITEMS.length).toBeGreaterThan(0);
    expect(JSON.parse(items.text)).toEqual(ITEMS);
  });

  it("conformance_server_answers_a_login_without_a_string_user_400", async () => {
    const server = await serve(build);
    const login = (body: string) => post(server.origin + ROUTES.login, body);
    // A login with a user, the empty string included, is answered with the
    // user, and with nothing else of what was posted.
    for (const user of ["ada", ""]) {
      const answer = await login(JSON.stringify({ user, pass: "hunter22" }));
      expect(answer.status).toBe(200);
      expect(answer.headers.get("content-type")).toBe("application/json");
      expect(JSON.parse(answer.text)).toEqual({ ok: true, user });
    }
    // No user; a user that is not a string; a body that is not a JSON
    // object; no JSON at all: 400, and no body.
    const refused = [
      "{}",
      '{"pass":"hunter22"}',
      '{"user":42}',
      '{"user":null}',
      '{"user":["ada"]}',
      "null",
      '"ada"',
      "not json",
      "",
    ];
    const answers: string[] = [];
    for (const body of refused) {
      answers.push(outcome(body, await login(body)));
    }
    expect(answers).toEqual(expected(refused, BAD_REQUEST));
  });

  it("conformance_server_holds_the_hydration_gate_until_released_then_answers_it_at_once", async () => {
    const server = await serve(build);
    const gate = server.origin + ROUTES.hydrateGate;
    let requested = false;
    void server.gateRequested.then(() => {
      requested = true;
    });
    // Negative control: a request for another route is not the gate's.
    expect((await get(server.origin + ROUTES.items)).status).toBe(200);
    await settle();
    expect(requested).toBe(false);

    // The first request for the gate resolves gateRequested, and is held:
    // the server has it, and has not answered it.
    let answered = false;
    const held = get(gate).then((answer) => {
      answered = true;
      return answer;
    });
    // Awaited below; should the test fail first, its rejection when the
    // server closes must not also go unhandled.
    held.catch(() => undefined);
    await server.gateRequested;
    await settle();
    expect(answered).toBe(false);
    expect(server.activity()).toContain(`GET ${ROUTES.hydrateGate} (open `);

    // The release answers it.
    server.releaseGate();
    const released = await held;
    expect([released.status, released.text]).toEqual([200, "ok"]);

    // A request made after the release is answered at once: the server
    // does not hold it for a release that has already happened. The signal
    // only bounds how long a server that holds it is waited for.
    const later = await send(gate, { signal: AbortSignal.timeout(GUARD_MS) });
    expect([later.status, later.text]).toEqual([200, "ok"]);
    expect(later.headers.get("cache-control")).toBe("no-store");
  });

  it("conformance_server_keeps_every_batch_in_order_and_resolves_finalBatch_on_the_final_one", async () => {
    const server = await serve(build);
    const url = server.origin + ROUTES.batches;
    let final = false;
    void server.finalBatch.then(() => {
      final = true;
    });
    const malformed = new TextEncoder().encode("not a batch");
    // Vacuity guards: the parser takes the first batch, so what must keep
    // finalBatch unresolved is its envelope's `final: false`, not a
    // refusal; and it refuses the malformed body.
    expect(parseBatch(FIRST_BATCH).envelope.final).toBe(false);
    expect(parseBatch(LAST_BATCH).envelope.final).toBe(true);
    expect(() => parseBatch(malformed)).toThrow(BatchFormatError);

    for (const body of [FIRST_BATCH, malformed]) {
      const answer = await post(url, body);
      expect([answer.status, answer.text]).toEqual([202, ""]);
      // The server settles finalBatch, or does not, before it answers, and
      // the reaction runs before the answer can arrive: the extra turn of
      // the event loop is only margin.
      await settle();
      expect(final).toBe(false);
    }
    expect((await post(url, LAST_BATCH)).status).toBe(202);
    await settle();
    expect(final).toBe(true);
    // Every body as it arrived, the malformed one too, in arrival order.
    expect(server.batches).toEqual([FIRST_BATCH, malformed, LAST_BATCH]);
    expect(server.activity()).toMatch(/received 3 batch\(es\)/);
  });

  it("conformance_server_answers_without_a_date_header", async () => {
    // The non-interference leg compares two sessions record for record
    // (§11.3.6): what a page reads of an answer must not differ between
    // them, and a Date would.
    const server = await serve(build);
    const o = server.origin;
    // The gate's answer: held until the release.
    const held = get(o + ROUTES.hydrateGate);
    held.catch(() => undefined);
    await server.gateRequested;
    server.releaseGate();
    // One answer of each kind the server gives.
    const answers: [string, Answer][] = [
      ["gate", await held],
      ["file", await get(`${o}/index.html`)],
      ["missing", await get(`${o}/missing.html`)],
      ["undecodable", await get(`${o}/%FF.html`)],
      ["method", await post(`${o}/index.html`, "x")],
      ["config", await get(o + ROUTES.config)],
      ["items", await get(o + ROUTES.items)],
      ["login", await post(o + ROUTES.login, '{"user":"ada"}')],
      ["no user", await post(o + ROUTES.login, "{}")],
      ["batch", await post(o + ROUTES.batches, FIRST_BATCH)],
    ];
    const dates = answers.map(([what, answer]) => {
      return `${what} ${answer.status} Date: ${answer.headers.get("date")}`;
    });
    expect(dates).toEqual([
      "gate 200 Date: null",
      "file 200 Date: null",
      "missing 404 Date: null",
      "undecodable 400 Date: null",
      "method 405 Date: null",
      "config 200 Date: null",
      "items 200 Date: null",
      "login 200 Date: null",
      "no user 400 Date: null",
      "batch 202 Date: null",
    ]);
    // Negative control: Node's own server dates its answers, and `fetch`
    // shows the header: its absence above is the harness's doing.
    const plain = http.createServer((_req, res) => res.end("plain"));
    opened.push({
      close: async () => {
        plain.closeAllConnections();
        await new Promise((resolve) => plain.close(resolve));
      },
    });
    await new Promise<void>((resolve) => {
      plain.listen(0, "127.0.0.1", () => resolve());
    });
    const { port } = plain.address() as { port: number };
    const dated = await get(`http://127.0.0.1:${port}/`);
    expect(dated.headers.get("date")).toMatch(/ GMT$/);
  });
});

describe("the conformance harness's server: a held listener", () => {
  it("conformance_listener_answers_503_between_the_servers_that_share_its_origin", async () => {
    const listener = await listen();
    // What a request to the origin gets while no server carries it.
    const between = async () => {
      const answer = await get(`${listener.origin}/index.html`);
      expect([answer.status, answer.text]).toEqual([503, ""]);
      expect(answer.headers.get("cache-control")).toBe("no-store");
    };
    await between();
    const a = await serve(build, listener);
    expect(a.origin).toBe(listener.origin);
    expect((await get(`${a.origin}/index.html`)).text).toBe(INDEX_HTML);
    const toA = await post(a.origin + ROUTES.batches, FIRST_BATCH);
    expect(toA.status).toBe(202);
    // Closing the server leaves the listener bound, and the origin served
    // by nothing until the next server takes it over.
    await a.close();
    await between();
    const b = await serve(build, listener);
    expect(b.origin).toBe(listener.origin);
    const toB = await post(b.origin + ROUTES.batches, LAST_BATCH);
    expect(toB.status).toBe(202);
    // Each server kept what reached the origin while it carried it.
    expect(a.batches).toEqual([FIRST_BATCH]);
    expect(b.batches).toEqual([LAST_BATCH]);
  });

  it("conformance_server_refuses_a_listener_openHarnessListener_did_not_open", async () => {
    const listener = await listen();
    // The listener's shape, but not one the module holds open.
    const lookalike: HarnessListener = {
      origin: listener.origin,
      close: () => listener.close(),
    };
    await expect(serve(build, lookalike)).rejects.toThrow(
      "the listener was not opened by openHarnessListener",
    );
    // Negative control: the listener itself is taken.
    expect((await serve(build, listener)).origin).toBe(listener.origin);
  });
});
