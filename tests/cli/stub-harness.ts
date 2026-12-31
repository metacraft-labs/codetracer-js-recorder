/**
 * Run the browser runtime stub that `instrument --browser` writes
 * (`codetracer-runtime.js`) in a fresh V8 context standing in for the
 * page, with a WebSocket double that keeps every frame the stub sends.
 *
 * The stub's contract is its wire output: newline-delimited JSON over the
 * WebSocket it opens, one trace event per line (the daemon's message
 * protocol, the same one `@codetracer/runtime-browser` speaks). The double
 * is the same kind of in-memory transport `tests/browser/browser-runtime.test.ts`
 * uses for that package: it starts OPEN, so a flush sends at once.
 */

import * as vm from "node:vm";

/** A socket the stub opened, and what it was sent. */
export interface RecordingSocket {
  /** The URL the stub connected to. */
  url: string;
  /** Which constructor made it (see {@link socketClass}). */
  madeBy: string;
  /** 1 (OPEN) until closed, then 3 (CLOSED). */
  readyState: number;
  /** The `send` payloads, in order. */
  frames: string[];
  closed: boolean;
  onopen?: () => void;
  send(data: string): void;
  close(): void;
}

/**
 * A WebSocket constructor whose instances record their frames and are
 * appended to `sockets`; `madeBy` tells instances of different
 * constructors apart.
 */
export function socketClass(
  sockets: RecordingSocket[],
  madeBy: string,
): new (url: string) => RecordingSocket {
  return class implements RecordingSocket {
    url: string;
    madeBy = madeBy;
    readyState = 1;
    frames: string[] = [];
    closed = false;
    onopen?: () => void;
    constructor(url: string) {
      this.url = url;
      sockets.push(this);
    }
    send(data: string): void {
      if (this.closed) throw new Error("send on a closed socket");
      this.frames.push(data);
    }
    close(): void {
      this.closed = true;
      this.readyState = 3;
    }
  };
}

/** The stub, run in a page of its own. */
export interface LoadedStub {
  /** The page's global object (`globalThis` as the stub sees it). */
  page: Record<string, unknown>;
  /** Every socket the stub opened, in order. */
  sockets: RecordingSocket[];
}

/**
 * Run `source` in a new context whose globals are a recording `WebSocket`
 * (unless `globals` replaces it) and `globals`.
 */
export function loadStub(
  source: string,
  globals: Record<string, unknown> = {},
): LoadedStub {
  const sockets: RecordingSocket[] = [];
  const page = vm.createContext({
    WebSocket: socketClass(sockets, "WebSocket"),
    ...globals,
  }) as Record<string, unknown>;
  vm.runInContext(source, page, { filename: "codetracer-runtime.js" });
  return { page, sockets };
}

/** One event as the stub sends it. */
export type StubEvent = Record<string, unknown> & { kind: string };

/** Every event `socket` was sent, in order. */
export function eventsSent(socket: RecordingSocket): StubEvent[] {
  return socket.frames.flatMap((frame) => {
    // Each frame is a batch: one JSON document per line, newline-terminated.
    if (!frame.endsWith("\n")) {
      throw new Error(`frame is not newline-terminated: ${frame}`);
    }
    return frame
      .slice(0, -1)
      .split("\n")
      .map((line) => JSON.parse(line) as StubEvent);
  });
}

/** The page's `__ct`, typed loosely for calling. */
export interface StubCt {
  step(siteId: number, locals?: unknown[]): void;
  enter(fnId: number, args: ArrayLike<unknown>): void;
  ret(fnId: number, value: unknown): unknown;
  write(siteId: number, value?: unknown): void;
  markCorrelation(
    direction: string,
    boundary: string,
    key: unknown,
    payload?: unknown,
    showText?: string,
  ): void;
  markSpanCoverage(...args: unknown[]): void;
  flush(): void;
  stop(): void;
}

/** The `__ct` the stub installed in `page`. */
export function ctOf(page: Record<string, unknown>): StubCt {
  const ct = page.__ct as StubCt | undefined;
  if (ct === undefined) throw new Error("the stub installed no __ct");
  return ct;
}
