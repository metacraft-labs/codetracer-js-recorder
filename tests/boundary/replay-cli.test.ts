/**
 * The `ct-boundary-replay` command (`packages/boundary-replay/src/cli.ts`):
 * its usage, where its report goes, and its exit status, which is how a
 * worker or a script tells the outcomes apart: 0 replayed, 1 diverged, 2 a
 * usage error or a replay that could not run.
 *
 * Run as built (`dist/cli.js`, as `replay.test.ts` runs it), on a bare log
 * written here. Every outcome checked is decided before a browser is
 * launched: usage before anything is read, a range outside the log before
 * any replay, and a build other than the session's (`BuildMismatch`, a
 * divergence) before any page code. `replay.test.ts` runs the command to a
 * written trace.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  encodeLog,
} from "../../packages/boundary-format/src/index.js";
import {
  type ReplayReport,
  renumber,
} from "../../packages/boundary-replay/src/index.js";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const CLI = path.join(REPO_ROOT, "packages/boundary-replay/dist/cli.js");
const USAGE = "usage: ct-boundary-replay --log <recording.ct|jsbound.log>";
/** The build hash the session claims: no build has it. */
const SESSION_BUILD_HASH = "00".repeat(32);

let tmp: string;
let log: string;
let build: string;
/** `--log <log> --build <build>`, the arguments every run needs. */
let base: string[];

beforeAll(() => {
  expect(fs.existsSync(CLI), `${CLI} is not built: run npm run build`).toBe(
    true,
  );
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-replay-cli-"));
  const rec = (r: Record<string, unknown>) => r as unknown as BoundaryRecord;
  const records = renumber([
    rec({
      record: "Header",
      vocab: 1,
      protocol_level: 0,
      recorder_id: "test",
      framework: "",
      build_hash: SESSION_BUILD_HASH,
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
    ...[1n, 2n, 3n].map((bits) =>
      rec({ record: "Clock", seq: 0n, src: 1, bits }),
    ),
    rec({ record: "End", last_seq: 0n, reason: 1 }),
  ]);
  log = path.join(tmp, "jsbound.log");
  fs.writeFileSync(log, encodeLog(records));
  build = path.join(tmp, "build");
  fs.mkdirSync(build);
  fs.writeFileSync(
    path.join(build, "index.html"),
    "<!doctype html><title>build</title>",
  );
  base = ["--log", log, "--build", build];
});

afterAll(() => {
  if (tmp !== undefined) fs.rmSync(tmp, { recursive: true, force: true });
});

interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the command with `args`. */
function cli(args: string[]): Promise<Run> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (b: Buffer) => (stdout += b.toString("utf-8")));
    child.stderr.on("data", (b: Buffer) => (stderr += b.toString("utf-8")));
    const timer = setTimeout(() => child.kill("SIGKILL"), 50_000);
    child.on("error", reject);
    child.on("close", (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

describe("the ct-boundary-replay command", () => {
  it("refuses_bad_usage_with_exit_2_and_the_usage_line", async () => {
    const notASeq = (flag: string, v: string) =>
      `${flag} ${JSON.stringify(v)} is not a seq (1 to 2^64-1)`;
    const cases: [string[], string][] = [
      [[], "--log is required"],
      [["--log", "a.log"], "--build is required"],
      [["--build", "dir"], "--log is required"],
      [["--log"], "--log needs a value"],
      [[...base, "--timeout-ms"], "--timeout-ms needs a value"],
      [[...base, "--bogus"], 'unknown argument "--bogus"'],
      [[...base, "--seq-from", "0"], notASeq("--seq-from", "0")],
      [[...base, "--seq-from", "01"], notASeq("--seq-from", "01")],
      [[...base, "--seq-to", "-3"], notASeq("--seq-to", "-3")],
      [[...base, "--seq-to", "2.0"], notASeq("--seq-to", "2.0")],
      // 2^64, one past the largest seq (a u64).
      [
        [...base, "--seq-to", "18446744073709551616"],
        notASeq("--seq-to", "18446744073709551616"),
      ],
      [
        [...base, "--timeout-ms", "0"],
        '--timeout-ms "0" is not a positive integer',
      ],
      [
        [...base, "--timeout-ms", "1.5"],
        '--timeout-ms "1.5" is not a positive integer',
      ],
      [
        [...base, "--seq-from", "3", "--seq-to", "2"],
        "--seq-to 2 is before --seq-from 3",
      ],
    ];
    const runs = await Promise.all(cases.map(([args]) => cli(args)));
    runs.forEach((r, i) => {
      const [args, message] = cases[i];
      const what = JSON.stringify(
        args.map((a) => (a === log ? "<log>" : a === build ? "<build>" : a)),
      );
      expect(r.status, `${what}: ${r.stderr}`).toBe(2);
      const [first, usage, ...rest] = r.stderr.split("\n");
      expect(first, what).toBe(message);
      expect(usage.startsWith(`${USAGE} --build <dir> `), what).toBe(true);
      expect(rest, what).toEqual([""]);
      // Nothing was replayed, so there is no report.
      expect(r.stdout, what).toBe("");
    });
  });

  it("exits_1_on_a_divergence_names_it_and_prints_the_report", async () => {
    const r = await cli(base);
    expect(r.status, r.stderr).toBe(1);
    const report = JSON.parse(r.stdout) as ReplayReport;
    expect(report.status).toBe("diverged");
    expect(report.divergence?.kind).toBe("BuildMismatch");
    expect(report.session.buildHash).toBe(SESSION_BUILD_HASH);
    expect(report.build.buildHash).toMatch(/^[0-9a-f]{64}$/);
    expect(report.build.buildHash).not.toBe(SESSION_BUILD_HASH);
    expect(r.stderr).toBe(
      `divergence BuildMismatch at seq 0: ${report.divergence?.detail}\n`,
    );
  });

  it("writes_the_report_to_the_file_report_names", async () => {
    const file = path.join(tmp, "report.json");
    const r = await cli([...base, "--report", file]);
    expect(r.status, r.stderr).toBe(1);
    expect(r.stdout).toBe("");
    const report = JSON.parse(fs.readFileSync(file, "utf-8")) as ReplayReport;
    expect(report.status).toBe("diverged");
    expect(report.divergence?.kind).toBe("BuildMismatch");
    // The same report the command prints without --report.
    expect(report).toEqual(JSON.parse((await cli(base)).stdout));
  });

  it("accepts_a_range_of_one_seq_and_the_largest_seq", async () => {
    // A range of one seq is a range (the replay then diverges on the build).
    const one = await cli([...base, "--seq-from", "2", "--seq-to", "2"]);
    expect(one.status, one.stderr).toBe(1);
    const report = JSON.parse(one.stdout) as ReplayReport;
    expect(report.range).toEqual({
      seqFrom: "2",
      seqTo: "2",
      from: null,
      to: null,
      widened: false,
    });
    // 2^64-1 is a seq; this log does not reach it, which the replay, not
    // the command line, refuses.
    const largest = await cli([...base, "--seq-to", "18446744073709551615"]);
    expect(largest.status, largest.stderr).toBe(2);
    expect(largest.stderr).toBe(
      "the replay could not run: --seq-to 18446744073709551615 is past the log's last seq, 3\n",
    );
  });

  it("exits_2_when_the_replay_could_not_run", async () => {
    const r = await cli([...base, "--seq-from", "2", "--seq-to", "9"]);
    expect(r.status, r.stderr).toBe(2);
    expect(r.stderr).toBe(
      "the replay could not run: --seq-to 9 is past the log's last seq, 3\n",
    );
    const report = JSON.parse(r.stdout) as ReplayReport;
    expect(report.status).toBe("error");
    expect(report.error).toBe("--seq-to 9 is past the log's last seq, 3");
    expect(report.divergence).toBeUndefined();
  });
});
