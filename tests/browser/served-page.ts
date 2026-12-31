/**
 * What the runtime-browser tests that need a real document share: a module
 * of `packages/runtime-browser/src` bundled by esbuild into one classic
 * script that exposes its exports as a global (as a site's bundler would
 * bundle the package), and a local HTTP server on 127.0.0.1 that serves it
 * next to the page that loads it and records what the page POSTs.
 *
 * Nothing here stands in for the browser: the tests open the page in real
 * headless Chromium through playwright-core (`loadPlaywright` in
 * `tests/boundary/harness.ts`), which fails, naming the dev shell, without it.
 */

import * as http from "node:http";
import type { AddressInfo } from "node:net";

import * as esbuild from "esbuild";

/**
 * `entry` and what it imports, as one classic script that assigns the
 * entry's exports to `globalThis[globalName]`. `plugins` change what is
 * bundled (a falsifier's mutation of a module).
 */
export async function bundleAsGlobal(
  entry: string,
  globalName: string,
  plugins: esbuild.Plugin[] = [],
): Promise<string> {
  const out = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: "iife",
    globalName,
    platform: "browser",
    target: "es2020",
    write: false,
    logLevel: "warning",
    plugins,
  });
  return out.outputFiles[0].text;
}

/** A request body the page POSTed, as the server received it. */
export interface Posted {
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}

/** A file the server answers a `GET` of its path with. */
export interface ServedFile {
  contentType: string;
  body: string;
}

/** The running server. */
export interface PageServer {
  /** `http://127.0.0.1:<port>`. */
  origin: string;
  /** Every POST received so far, in arrival order. */
  posted: Posted[];
  close(): Promise<void>;
}

/**
 * Serve `files` (path → file) to `GET`, answer every `POST` with 204 after
 * recording it, and anything else with 404.
 */
export async function servePages(
  files: Record<string, ServedFile>,
): Promise<PageServer> {
  const posted: Posted[] = [];
  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url ?? "/", "http://127.0.0.1").pathname;
    if (req.method === "POST") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        posted.push({
          path: pathname,
          headers: req.headers,
          body: Buffer.concat(chunks).toString("utf8"),
        });
        res.writeHead(204).end();
      });
      return;
    }
    const file = files[pathname];
    if (req.method !== "GET" || file === undefined) {
      res.writeHead(404).end();
      return;
    }
    res
      .writeHead(200, {
        "Content-Type": file.contentType,
        "Cache-Control": "no-store",
      })
      .end(file.body);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${port}`,
    posted,
    close: () =>
      new Promise<void>((resolve) => {
        // The browser keeps its connections alive; close them, or `close`
        // waits for them.
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
