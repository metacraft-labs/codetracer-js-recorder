/**
 * `HttpBatchTransport` and the helpers it is built from
 * (`packages/runtime-browser/src/batch-transport.ts`), driven step by step:
 * the configuration it reads, the routes it derives, the originals it
 * resolves, and what it sends when, as its module comment documents it.
 *
 * The transport takes the platform functions it calls as `originals` (the
 * timers, `performance.now`, `fetch`, `sendBeacon`, `addEventListener`,
 * `Math.random`), so these tests hand it a clock of their own: time moves
 * only when a test advances it, each timer runs when the clock reaches it,
 * and each request waits until the test answers it with a real `Response`.
 * What a schedule says (a batch at the deadline less the timer lead, a
 * retry after 100 ms) is therefore checked exactly, with no wall-clock
 * time involved. The frames are real `jsbound` frames and every batch is
 * read back with the format's own strict parser (`parseBatch`).
 *
 * The same transport against real Chromium and a stub ingest is
 * `tests/boundary/transport.test.ts`.
 */

import { afterEach, describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  type ParsedBatch,
  encodeFrame,
  parseBatch,
} from "../../packages/boundary-format/src/index.js";
import {
  FLUSH_DEADLINE_MS,
  FLUSH_TIMER_LEAD_MS,
  HttpBatchTransport,
  type HttpBatchTransportOptions,
  MAX_BATCH_BYTES,
  MAX_RING_BYTES,
  MIN_RING_BYTES,
  type TransportOriginals,
  ingestRoutes,
  parseIngestConfig,
  privacySignal,
  resolveTransportOriginals,
} from "../../packages/runtime-browser/src/batch-transport.js";

const SESSION_ID = "0123456789abcdef0123456789abcdef";
const BUILD_HASH = "ab".repeat(32);
const INGEST = "https://ingest.example/api/v1/ingest/js-boundary/site";
const PAGE = "https://app.example/page";

// ── Frames ──────────────────────────────────────────────────────────────

const HEADER = encodeFrame({
  record: "Header",
  vocab: 1,
  protocol_level: 0,
  recorder_id: "batch-transport.test",
  framework: "",
  build_hash: BUILD_HASH,
  session_id: SESSION_ID,
  prev_session: "",
  capabilities: "",
} as unknown as BoundaryRecord);

/** A `Mark` frame of record `seq`, its data a string of `pad` characters. */
function mark(seq: number, pad = 0): Uint8Array {
  return encodeFrame({
    record: "Mark",
    seq: BigInt(seq),
    name: "m",
    data: JSON.stringify("x".repeat(pad)),
  } as unknown as BoundaryRecord);
}

/** The `End` frame of a session whose last record is `lastSeq`. */
function end(lastSeq: number): Uint8Array {
  return encodeFrame({
    record: "End",
    last_seq: BigInt(lastSeq),
    reason: 1,
  } as unknown as BoundaryRecord);
}

/** The `pad` that makes {@link mark} exactly `bytes` long. */
function padFor(bytes: number): number {
  const pad = bytes - mark(1).length;
  if (mark(1, pad).length !== bytes) {
    throw new Error(`no Mark frame is exactly ${bytes} bytes`);
  }
  return pad;
}

// ── The page the transport runs in ─────────────────────────────────────

/** A request the transport made, waiting for the test's answer. */
interface Request {
  url: string;
  init: RequestInit;
  answer(status: number, body?: unknown, headers?: HeadersInit): Promise<void>;
  fail(): Promise<void>;
}

/** A beacon the transport sent. */
interface Beacon {
  url: string;
  bytes: number;
}

/**
 * The page: a clock and its timers, `fetch` and `sendBeacon` that record
 * each call, the listeners the transport adds, and the window it reads.
 */
class Page {
  now = 0;
  readonly requests: Request[] = [];
  readonly beacons: Beacon[] = [];
  private readonly timers = new Map<number, { due: number; run: () => void }>();
  private nextTimer = 1;
  private readonly listeners: { type: string; run: () => void }[] = [];
  randomValue = 0.5;
  navigator: Record<string, unknown> = {};

  readonly originals: Partial<TransportOriginals> = {
    setTimeout: ((run: () => void, delay?: number) => {
      const id = this.nextTimer++;
      this.timers.set(id, { due: this.now + Math.max(0, delay ?? 0), run });
      return id;
    }) as unknown as typeof setTimeout,
    clearTimeout: ((id: number) => {
      this.timers.delete(id);
    }) as unknown as typeof clearTimeout,
    performanceNow: () => this.now,
    mathRandom: () => this.randomValue,
    fetch: ((url: string, init: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        this.requests.push({
          url: String(url),
          init,
          answer: async (status, body, headers) => {
            resolve(
              new Response(body === undefined ? null : JSON.stringify(body), {
                status,
                headers,
              }),
            );
            await settle();
          },
          fail: async () => {
            reject(new TypeError("network error"));
            await settle();
          },
        });
      })) as unknown as typeof fetch,
    sendBeacon: ((url: string, data: Blob) => {
      this.beacons.push({ url, bytes: data.size });
      return true;
    }) as unknown as Navigator["sendBeacon"],
    addEventListener: ((type: string, run: () => void) => {
      this.listeners.push({ type, run });
    }) as unknown as EventTarget["addEventListener"],
  };

  get window(): Window {
    return {
      navigator: this.navigator,
      location: { href: PAGE },
      Request: globalThis.Request,
    } as unknown as Window;
  }

  /** Move the clock `ms` on, running each timer due by then, in order. */
  advance(ms: number): void {
    const until = this.now + ms;
    for (;;) {
      let next: [number, { due: number; run: () => void }] | undefined;
      for (const t of this.timers) {
        if (t[1].due <= until && (next === undefined || t[1].due < next[1].due))
          next = t;
      }
      if (next === undefined) break;
      this.timers.delete(next[0]);
      this.now = next[1].due;
      next[1].run();
    }
    this.now = until;
  }

  /** Dispatch `type` to the listeners the transport added. */
  dispatch(type: string): void {
    for (const l of this.listeners) if (l.type === type) l.run();
  }

  /** The batch requests (not the configuration's), parsed. */
  batches(): ParsedBatch[] {
    return this.batchRequests().map((r) =>
      parseBatch(r.init.body as Uint8Array),
    );
  }

  batchRequests(): Request[] {
    return this.requests.filter((r) => r.url === `${INGEST}/batches`);
  }

  /** The last batch request. */
  last(): Request {
    const all = this.batchRequests();
    if (all.length === 0) throw new Error("no batch was sent");
    return all[all.length - 1];
  }
}

/** Let every promise reaction the answers started run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

/** The `seq`s of a parsed batch's records (`Header` and `End` have none). */
function seqs(batch: ParsedBatch): number[] {
  return batch.records
    .map((r) => (r as { seq?: bigint }).seq)
    .filter((s): s is bigint => s !== undefined)
    .map(Number);
}

/** A transport on `page`, with `options` over the defaults. */
function transport(
  page: Page,
  options: Partial<HttpBatchTransportOptions> = {},
): HttpBatchTransport {
  return new HttpBatchTransport({
    ingest: INGEST,
    sessionId: SESSION_ID,
    buildHash: BUILD_HASH,
    originals: page.originals,
    window: page.window,
    ...options,
  });
}

/**
 * A transport whose configuration (`config`, default `{enabled: true}`)
 * arrived and whose first batch, the `Header`, was accepted, handed back
 * as `{ t }`.
 */
async function opened(
  page: Page,
  options: Partial<HttpBatchTransportOptions> = {},
  config: unknown = { enabled: true },
): Promise<{ t: HttpBatchTransport }> {
  const t = transport(page, options);
  t.append(HEADER, undefined);
  expect(page.requests.map((r) => r.url)).toEqual([`${INGEST}/config`]);
  await page.requests[0].answer(200, config);
  expect(t.status().state).toBe("open");
  await page.last().answer(204);
  expect(t.status().batchesAccepted).toBe(1);
  return { t };
}

// ── Pure helpers ────────────────────────────────────────────────────────

describe("parseIngestConfig", () => {
  it("takes a sampling rate from 0 to 1 and defaults anything else to 1", () => {
    const rate = (v: unknown) =>
      parseIngestConfig({ enabled: true, sampling_rate: v }).samplingRate;
    expect(rate(0)).toBe(0);
    expect(rate(0.25)).toBe(0.25);
    expect(rate(1)).toBe(1);
    expect(rate(-0.1)).toBe(1);
    expect(rate(1.5)).toBe(1);
    expect(rate("0.5")).toBe(1);
    expect(rate(undefined)).toBe(1);
  });

  it("clamps a ring size into its bounds and ignores one that is no integer", () => {
    const ring = (v: unknown) =>
      parseIngestConfig({ enabled: true, ring_bytes: v }).ringBytes;
    expect(ring(10)).toBe(MIN_RING_BYTES);
    expect(ring(0)).toBe(MIN_RING_BYTES);
    expect(ring(-5)).toBe(MIN_RING_BYTES);
    expect(ring(MIN_RING_BYTES)).toBe(MIN_RING_BYTES);
    expect(ring(8192)).toBe(8192);
    expect(ring(MAX_RING_BYTES)).toBe(MAX_RING_BYTES);
    expect(ring(2 ** 40)).toBe(MAX_RING_BYTES);
    expect(ring(1.5)).toBeUndefined();
    expect(ring("8192")).toBeUndefined();
    expect(ring(undefined)).toBeUndefined();
  });

  it("fails closed on anything but an object with enabled: true", () => {
    for (const v of [null, [], "x", 1, {}, { enabled: "true" }]) {
      expect(parseIngestConfig(v).enabled, JSON.stringify(v)).toBe(false);
    }
  });
});

describe("ingestRoutes", () => {
  it("puts the routes under the base without doubling its trailing slashes", () => {
    for (const base of [INGEST, `${INGEST}/`, `${INGEST}///`]) {
      expect(ingestRoutes(base, PAGE), base).toEqual({
        config: `${INGEST}/config`,
        batches: `${INGEST}/batches`,
      });
    }
  });

  it("resolves a relative base against the page", () => {
    expect(ingestRoutes("/ingest/site/", PAGE)).toEqual({
      config: "https://app.example/ingest/site/config",
      batches: "https://app.example/ingest/site/batches",
    });
  });

  it("refuses a base that is not http(s)", () => {
    for (const base of ["ftp://ingest.example/x", "data:,x", "javascript:x"]) {
      expect(() => ingestRoutes(base, PAGE), base).toThrow(/not an http\(s\)/);
    }
  });
});

describe("resolveTransportOriginals", () => {
  const g = globalThis as {
    __ctReplay?: { originals?: Partial<TransportOriginals> };
    __ctBoundaryShim?: { originals?: Partial<TransportOriginals> };
  };
  afterEach(() => {
    delete g.__ctReplay;
    delete g.__ctBoundaryShim;
  });

  it("prefers the given ones, then the replay runner's, then the shim's", () => {
    const fn = (name: string) =>
      Object.defineProperty(() => 0, "name", { value: name });
    g.__ctBoundaryShim = {
      originals: { mathRandom: fn("shim"), performanceNow: fn("shim") },
    };
    expect(
      resolveTransportOriginals({ mathRandom: fn("given") }).mathRandom.name,
    ).toBe("given");
    expect(resolveTransportOriginals().mathRandom.name).toBe("shim");
    g.__ctReplay = { originals: { mathRandom: fn("replay") } };
    expect(resolveTransportOriginals().mathRandom.name).toBe("replay");
    // Entry by entry: the replay runner's has no clock, the module's is used.
    expect(resolveTransportOriginals().performanceNow).toBe(
      globalThis.performance.now,
    );
  });
});

describe("privacySignal", () => {
  it("reads Do Not Track and Global Privacy Control, and nothing else", () => {
    expect(privacySignal({ doNotTrack: "1" })).toBe("dnt");
    expect(privacySignal({ globalPrivacyControl: true })).toBe("gpc");
    expect(
      privacySignal({ doNotTrack: "0", globalPrivacyControl: false }),
    ).toBe(undefined);
    expect(privacySignal({ doNotTrack: null })).toBe(undefined);
    expect(
      privacySignal({ globalPrivacyControl: "true" } as unknown as {
        globalPrivacyControl: boolean;
      }),
    ).toBe(undefined);
    expect(privacySignal(undefined)).toBe(undefined);
    const throwing = Object.defineProperty({}, "doNotTrack", {
      get() {
        throw new Error("no");
      },
    });
    expect(privacySignal(throwing)).toBe(undefined);
  });
});

// ── The transport ───────────────────────────────────────────────────────

describe("what the transport refuses to start with", () => {
  it("a privacy signal: no request at all", () => {
    for (const [nav, reason] of [
      [{ globalPrivacyControl: true }, "privacy signal: gpc"],
      [{ doNotTrack: "1" }, "privacy signal: dnt"],
    ] as const) {
      const page = new Page();
      page.navigator = { ...nav };
      const t = transport(page);
      t.append(HEADER, undefined);
      expect(t.status()).toMatchObject({ state: "off", reason });
      expect(page.requests).toEqual([]);
    }
  });

  it("a session id or build hash that is not lowercase hex", () => {
    const page = new Page();
    const upper = transport(page, { sessionId: SESSION_ID.toUpperCase() });
    expect(upper.status()).toMatchObject({
      state: "off",
      reason: "the session id is not 32 lowercase hex digits",
    });
    const hash = transport(page, { buildHash: BUILD_HASH.toUpperCase() });
    expect(hash.status().state).toBe("off");
    expect(hash.status().reason).toMatch(/^the build hash is not 64 lowercase/);
    expect(page.requests).toEqual([]);
  });

  it("an ingest that is not http(s)", () => {
    const page = new Page();
    const t = transport(page, { ingest: "ftp://ingest.example/site" });
    expect(t.status().state).toBe("off");
    expect(page.requests).toEqual([]);
  });
});

describe("a cooperating framework", () => {
  it("can build the transport in an async function and await it", async () => {
    // A framework uses the transport as the shim does (AGENTS.md), and its
    // setup may be async. An async function's result and the value given
    // to Promise.resolve (or to `await`) are adopted as a thenable when
    // they have a callable `then`, private in TypeScript or not
    // (https://tc39.es/ecma262/#sec-promise-resolve-functions), so the
    // transport must have none.
    const page = new Page();
    const build = async (): Promise<HttpBatchTransport> => {
      const t = transport(page);
      t.append(HEADER, undefined);
      return t;
    };
    const t = await build();
    expect(t).toBeInstanceOf(HttpBatchTransport);
    expect(await Promise.resolve(t)).toBe(t);
    // Awaiting it ran none of its code: it still waits for the one
    // configuration it asked for, and opens with it.
    expect(t.status().state).toBe("configuring");
    expect(page.requests.map((r) => r.url)).toEqual([`${INGEST}/config`]);
    await page.requests[0].answer(200, { enabled: true });
    expect(t.status().state).toBe("open");
    expect(page.batchRequests()).toHaveLength(1);
  });
});

describe("requests", () => {
  it("are made without credentials, a batch as a keepalive octet stream", async () => {
    const page = new Page();
    await opened(page);
    expect(page.requests[0].init).toMatchObject({
      method: "GET",
      credentials: "omit",
      mode: "cors",
    });
    expect(page.last().init).toMatchObject({
      method: "POST",
      credentials: "omit",
      mode: "cors",
      keepalive: true,
      headers: { "content-type": "application/octet-stream" },
    });
  });

  it("release their keepalive budget once answered", async () => {
    const page = new Page();
    const { t } = await opened(page);
    // Four batches of 20 000 bytes, more than the 64 KiB budget together,
    // each answered before the next: each fits the budget again.
    const pad = padFor(20_000);
    for (let seq = 1; seq <= 4; seq++) {
      t.append(mark(seq, pad), seq);
      t.flush();
      expect(page.last().init.keepalive, `batch ${seq}`).toBe(true);
      await page.last().answer(204);
    }
    expect(t.status().batchesAccepted).toBe(5);
  });
});

describe("batches", () => {
  it("go once 256 records wait, whatever larger flushRecords is asked", async () => {
    const page = new Page();
    const { t } = await opened(page, { flushRecords: 1000 });
    for (let seq = 1; seq <= 256; seq++) t.append(mark(seq), seq);
    const batches = page.batches();
    expect(batches).toHaveLength(2);
    expect(seqs(batches[1])).toEqual(
      Array.from({ length: 256 }, (_, i) => i + 1),
    );
  });

  it("carry a frame of the largest size a batch holds, and drop a larger one", async () => {
    const page = new Page();
    const { t } = await opened(page);
    // The batch envelope's prefix and the room kept for its JSON.
    const largest = MAX_BATCH_BYTES - 9 - 1024;
    t.append(mark(1, padFor(largest)), 1);
    t.flush();
    expect(seqs(page.batches()[1])).toEqual([1]);
    await page.last().answer(204);
    t.append(mark(2, padFor(largest + 1)), 2);
    t.append(mark(3), 3);
    t.flush();
    const next = page.batches()[2];
    expect(next.envelope.dropped).toEqual([[2, 2]]);
    expect(seqs(next)).toEqual([3]);
    expect(t.status().droppedRecords).toBe(1);
  });

  it("report the greatest seq the ingest accepted", async () => {
    const page = new Page();
    const { t } = await opened(page);
    for (const seq of [1, 2, 3]) t.append(mark(seq), seq);
    t.flush();
    await page.last().answer(204);
    expect(t.status().lastAcceptedSeq).toBe(3);
    t.append(mark(4), 4);
    t.flush();
    await page.last().answer(204);
    expect(t.status().lastAcceptedSeq).toBe(4);
  });

  it("only the last batch of an ended session is final", async () => {
    const page = new Page();
    const t = transport(page);
    t.append(HEADER, undefined);
    for (let seq = 1; seq <= 299; seq++) t.append(mark(seq), seq);
    const ended = t.end(false, end(299));
    await page.requests[0].answer(200, { enabled: true });
    await page.last().answer(204);
    await page.last().answer(204);
    await ended;
    const batches = page.batches();
    expect(batches.map((b) => b.envelope.final)).toEqual([false, true]);
    expect(batches.map((b) => b.records.length)).toEqual([256, 45]);
    expect(t.status().state).toBe("ended");
  });
});

describe("the flush deadline", () => {
  it("sends a lone record at the deadline less the timer lead", async () => {
    const page = new Page();
    const { t } = await opened(page);
    t.append(mark(1), 1);
    const aim = FLUSH_DEADLINE_MS - FLUSH_TIMER_LEAD_MS;
    page.advance(aim - 1);
    expect(page.batchRequests()).toHaveLength(1);
    page.advance(1);
    expect(page.batchRequests()).toHaveLength(2);
    expect(seqs(page.batches()[1])).toEqual([1]);
  });

  it("doubles from the eighth batch the deadline cut, up to 2 s", async () => {
    const page = new Page();
    const { t } = await opened(page);
    const deadlines: number[] = [];
    for (let seq = 1; seq <= 14; seq++) {
      t.append(mark(seq), seq);
      const before = page.batchRequests().length;
      page.advance(t.status().flushDeadlineMs);
      expect(page.batchRequests()).toHaveLength(before + 1);
      await page.last().answer(204);
      deadlines.push(t.status().flushDeadlineMs);
    }
    // Batches 1 to 6 leave it; batch 7, the eighth, doubles it.
    expect(deadlines).toEqual([
      50, 50, 50, 50, 50, 50, 100, 200, 400, 800, 1600, 2000, 2000, 2000,
    ]);
  });

  it("is left as it is by a batch the record bound cut", async () => {
    const page = new Page();
    const { t } = await opened(page, { flushRecords: 2 });
    let seq = 0;
    // Batches 1 to 8, each cut by the record bound as it filled.
    for (let b = 1; b <= 8; b++) {
      t.append(mark(++seq), seq);
      t.append(mark(++seq), seq);
      if (b < 8) await page.last().answer(204);
    }
    // While batch 8 is in flight three records wait past the deadline; its
    // answer sends two of them, a batch both late and cut by the bound.
    for (let i = 0; i < 3; i++) t.append(mark(++seq), seq);
    page.advance(10 * FLUSH_DEADLINE_MS);
    await page.last().answer(204);
    expect(seqs(page.batches()[9])).toEqual([17, 18]);
    expect(t.status().flushDeadlineMs).toBe(FLUSH_DEADLINE_MS);
  });
});

describe("the ring", () => {
  it("sends rather than drops when it fills and a batch can go", async () => {
    const page = new Page();
    const { t } = await opened(page, { ringBytes: MIN_RING_BYTES });
    const pad = padFor(400);
    for (const seq of [1, 2, 3]) t.append(mark(seq, pad), seq);
    expect(t.status().droppedRecords).toBe(0);
    expect(seqs(page.batches()[1])).toEqual([1, 2, 3]);
    // With that batch in flight, the next overflow drops the oldest.
    for (const seq of [4, 5, 6]) t.append(mark(seq, pad), seq);
    expect(t.status().droppedRecords).toBe(1);
    await page.last().answer(204);
    t.flush();
    expect(page.batches()[2].envelope.dropped).toEqual([[4, 4]]);
  });
});

describe("answers", () => {
  it("a 500 is retried after 100, 200, 400, 800 and 1600 ms, then dropped", async () => {
    const page = new Page();
    const { t } = await opened(page);
    t.append(mark(1), 1);
    t.flush();
    const body = page.last().init.body;
    for (const delay of [100, 200, 400, 800, 1600]) {
      const sent = page.batchRequests().length;
      await page.last().answer(500);
      expect(t.status().state).toBe("open");
      page.advance(delay - 1);
      expect(page.batchRequests(), `before ${delay} ms`).toHaveLength(sent);
      page.advance(1);
      expect(page.batchRequests(), `at ${delay} ms`).toHaveLength(sent + 1);
      // The same batch_seq and bytes: the ingest's idempotent retry.
      expect(page.last().init.body).toEqual(body);
    }
    await page.last().answer(500);
    page.advance(60_000);
    expect(page.batchRequests()).toHaveLength(7);
    expect(t.status()).toMatchObject({ state: "open", droppedRecords: 1 });
    t.append(mark(2), 2);
    t.flush();
    expect(page.batches()[7].envelope.dropped).toEqual([[1, 1]]);
  });

  it("a 429's Retry-After is read in seconds, at most 60", async () => {
    for (const [header, delay] of [
      ["2", 2000],
      ["3600", 60_000],
    ] as const) {
      const page = new Page();
      const { t } = await opened(page);
      t.append(mark(1), 1);
      t.flush();
      await page.last().answer(429, undefined, { "Retry-After": header });
      page.advance(delay - 1);
      expect(page.batchRequests(), header).toHaveLength(2);
      page.advance(1);
      expect(page.batchRequests(), header).toHaveLength(3);
    }
  });

  it("a 413 drops the batch's records and reports them in the next batch", async () => {
    const page = new Page();
    const { t } = await opened(page);
    for (const seq of [1, 2, 3]) t.append(mark(seq), seq);
    t.flush();
    await page.last().answer(413);
    expect(t.status()).toMatchObject({ state: "open", droppedRecords: 3 });
    t.append(mark(4), 4);
    t.flush();
    const next = page.batches()[2];
    expect(next.envelope.dropped).toEqual([[1, 3]]);
    expect(seqs(next)).toEqual([4]);
  });

  it("a refused first batch turns the transport off", async () => {
    const page = new Page();
    const t = transport(page);
    t.append(HEADER, undefined);
    await page.requests[0].answer(200, { enabled: true });
    await page.last().answer(413);
    expect(t.status()).toMatchObject({
      state: "off",
      reason: "the session's first batch was refused",
    });
  });
});

describe("the gates", () => {
  it("the first consent answer is final", async () => {
    const page = new Page();
    const t = transport(page, { consentRequired: true });
    t.append(HEADER, undefined);
    expect(page.requests).toEqual([]);
    let asked = 0;
    t.consent(() => (asked++, true));
    t.consent(() => (asked++, false));
    // Both are called, as a replay calls them; only the first answers.
    expect(asked).toBe(2);
    await page.requests[0].answer(200, { enabled: true });
    expect(t.status().state).toBe("open");
  });

  it("a consent the page gave satisfies a configuration that requires one", async () => {
    const page = new Page();
    const t = transport(page);
    t.append(HEADER, undefined);
    t.consent(() => true);
    await page.requests[0].answer(200, {
      enabled: true,
      consent_required: true,
    });
    expect(t.status().state).toBe("open");
    expect(page.batchRequests()).toHaveLength(1);
  });

  it("a session is sampled when the draw is below the rate", async () => {
    for (const [draw, state] of [
      [0.4999, "open"],
      [0.5, "off"],
    ] as const) {
      const page = new Page();
      page.randomValue = draw;
      const t = transport(page);
      t.append(HEADER, undefined);
      await page.requests[0].answer(200, { enabled: true, sampling_rate: 0.5 });
      expect(t.status().state, String(draw)).toBe(state);
    }
  });

  it("nothing leaves at pagehide before the gates are open", async () => {
    const waiting = new Page();
    const t1 = transport(waiting, { consentRequired: true });
    t1.append(HEADER, undefined);
    t1.append(mark(1), 1);
    waiting.dispatch("pagehide");
    expect(waiting.requests).toEqual([]);
    expect(waiting.beacons).toEqual([]);

    const configuring = new Page();
    const t2 = transport(configuring);
    t2.append(HEADER, undefined);
    t2.append(mark(1), 1);
    configuring.dispatch("pagehide");
    expect(configuring.requests.map((r) => r.url)).toEqual([
      `${INGEST}/config`,
    ]);
    expect(configuring.beacons).toEqual([]);
  });
});

describe("leaving the page", () => {
  it("sends a batch waiting for its retry at once", async () => {
    const page = new Page();
    const { t } = await opened(page);
    t.append(mark(1), 1);
    t.flush();
    const body = page.last().init.body;
    await page.last().answer(503);
    expect(page.batchRequests()).toHaveLength(2);
    page.dispatch("pagehide");
    expect(page.batchRequests()).toHaveLength(3);
    expect(page.last().init).toMatchObject({
      method: "POST",
      credentials: "omit",
      keepalive: true,
    });
    expect(page.last().init.body).toEqual(body);
    expect(t.status().batchesSent).toBe(3);
  });
});
