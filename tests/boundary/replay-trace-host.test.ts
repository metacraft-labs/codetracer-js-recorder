/**
 * The `record-web` host the replay runner starts to write a materialised
 * trace (`packages/boundary-replay/src/runner.ts`, `startTraceHost`;
 * CodeTracer's JS-Boundary-Recording specification §12). The runner binds the
 * host to port 0, so the kernel picks a free port, and learns the port from
 * the line the host prints once its listener holds one:
 * `codetracer browser-stream host listening on ws://<addr><path>`. Port 0 is
 * no port a listener holds: a host that announces it has not said where it
 * listens, so the runner must not stream the trace there. It keeps waiting
 * for the port, and when none comes the replay cannot run: an error that
 * quotes what the host printed, with no page code run.
 *
 * codetracer's own `session-manager` always announces the port it bound, so
 * the host here is a stand-in: an executable that prints the port-0 line and
 * waits to be stopped, which is the one way to make a host say it. The log
 * is a bare one written here (a session whose page read nothing), and the
 * build a one-page build with the session's build hash, so the replay gets
 * as far as starting the host.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  encodeLog,
} from "../../packages/boundary-format/src/index.js";
import {
  type Browser,
  loadPlaywright,
  renumber,
  replaySession,
} from "../../packages/boundary-replay/src/index.js";
import { buildBundleManifest } from "../../packages/boundary-shim/src/index.js";

const TIMEOUT = 120_000;

/** What a host prints before it has bound its listener: no port yet. */
const PORT_0 =
  "codetracer browser-stream host listening on ws://127.0.0.1:0/trace";

let tmp: string;
let log: string;
let build: string;
let host: string;
let browser: Browser;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-replay-trace-host-"));
  build = path.join(tmp, "build");
  fs.mkdirSync(build);
  fs.writeFileSync(
    path.join(build, "index.html"),
    "<!doctype html><title>build</title>",
  );
  const rec = (r: Record<string, unknown>) => r as unknown as BoundaryRecord;
  const records = renumber([
    rec({
      record: "Header",
      vocab: 1,
      protocol_level: 0,
      recorder_id: "test",
      framework: "",
      build_hash: buildBundleManifest(build).buildHash,
      session_id: "07",
      prev_session: "",
      capabilities: "[]",
    }),
    rec({
      record: "Env",
      ua: "test",
      ua_major: 141,
      viewport_w: 800,
      viewport_h: 600,
      dpr: 1,
      locale: "en-US",
      tz: "UTC",
      fonts_digest: "",
      color_scheme: 1,
      reduced_motion: 0,
      arms: "",
      url: "https://site.test/",
      referrer_origin: "",
      traceparent: "",
    }),
    rec({ record: "End", last_seq: 0n, reason: 1 }),
  ]);
  log = path.join(tmp, "jsbound.log");
  fs.writeFileSync(log, encodeLog(records));
  // The stand-in host: whatever it is asked (`record-web --bind
  // 127.0.0.1:0 …`), it announces port 0 and never another, and runs until
  // the runner stops it.
  host = path.join(tmp, "session-manager");
  fs.writeFileSync(
    host,
    `#!${process.execPath}\n` +
      `process.stderr.write(${JSON.stringify(PORT_0 + "\n")});\n` +
      "setInterval(() => {}, 1000);\n",
  );
  fs.chmodSync(host, 0o755);
  browser = await loadPlaywright().chromium.launch({ headless: true });
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true });
});

describe("the record-web host a materialisation starts", () => {
  it(
    "a_host_that_announces_port_0_has_not_said_where_it_listens",
    async () => {
      const out = path.join(tmp, "out", "trace.ct");
      const report = await replaySession({
        log,
        build,
        out,
        sessionManager: host,
        browser,
        timeoutMs: 30_000,
      });
      expect(report.status, report.error).toBe("error");
      // The runner waited for the port and quotes what the host printed.
      expect(report.error).toContain(
        "record-web did not announce its endpoint within 20 s",
      );
      expect(report.error).toContain(PORT_0);
      // The replay never ran: no page code, no trace.
      expect(report.tasks).toBe(0);
      expect(report.traceArgs).toBeUndefined();
      expect(fs.existsSync(out)).toBe(false);
    },
    TIMEOUT,
  );
});
