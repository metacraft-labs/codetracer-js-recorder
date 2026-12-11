/**
 * `codetracer-js-recorder read-spans <trace-dir|container.ct> [--all]`
 * (`packages/cli/src/read-spans-cmd.ts`): which views it prints, which
 * paths it accepts (the container itself, a directory holding exactly one
 * container, such as the `trace-<n>` directory `record` prints, or the
 * output directory `record` wrote, holding exactly one recording), and how
 * it refuses the rest.
 *
 * The spans come from a real recording of a program that opens and closes
 * two web-request spans through the runner's `__ct.webRequestStart` /
 * `webRequestStop` (what `@codetracer/express` calls per request), and are
 * decoded by the CLI's own path, the canonical Nim reader.
 */

import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { record, runCli, traceDirOf } from "../helpers/cli.js";

/** The fields of a decoded span record these cases look at. */
interface Span {
  span_id: number;
  is_open: boolean;
  status: number;
  label: string;
}

const PROGRAM = `const first = globalThis.__ct.webRequestStart("GET /first");
let handled = 1;
globalThis.__ct.webRequestStop(first, 1);
const second = globalThis.__ct.webRequestStart("POST /second");
handled += 1;
globalThis.__ct.webRequestStop(second, 2);
`;

let tmp: string;
/** The `--out-dir` the recording was written to. */
let outDir: string;
/** The `trace-<n>` directory `record` printed. */
let traceDir: string;
/** The one container `record` wrote into it. */
let container: string;

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-cli-read-spans-"));
  const program = path.join(tmp, "spans.js");
  fs.writeFileSync(program, PROGRAM);
  outDir = path.join(tmp, "out");
  traceDir = traceDirOf(await record([program, "--out-dir", outDir]));
  const containers = fs
    .readdirSync(traceDir)
    .filter((name) => name.endsWith(".ct"));
  expect(containers).toHaveLength(1);
  container = path.join(traceDir, containers[0]);
});

afterAll(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** A new directory under the test's temporary directory. */
function freshDir(name: string): string {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Copy the recorded container to each of `targets` (relative to `dir`). */
function placeContainers(dir: string, targets: string[]): void {
  for (const target of targets) {
    const file = path.join(dir, target);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.copyFileSync(container, file);
  }
}

/** Run `read-spans <args...>`, which must succeed, and parse its output. */
async function readSpans(args: string[]): Promise<Span[]> {
  const r = await runCli(["read-spans", ...args]);
  expect(r.status, r.stderr).toBe(0);
  return JSON.parse(r.stdout) as Span[];
}

/** The settled view of the recording: one record per span. */
const SETTLED = [
  { span_id: 1, is_open: false, status: 1, label: "GET /first" },
  { span_id: 2, is_open: false, status: 2, label: "POST /second" },
];

/** What a person can tell the views apart by. */
function summary(spans: Span[]): Span[] {
  return spans.map(({ span_id, is_open, status, label }) => ({
    span_id,
    is_open,
    status,
    label,
  }));
}

describe("read_spans_views", () => {
  it("prints the settled view by default and with --settled", async () => {
    expect(summary(await readSpans([traceDir]))).toEqual(SETTLED);
    expect(summary(await readSpans([traceDir, "--settled"]))).toEqual(SETTLED);
  });

  it("prints every record, the in-flight ones included, with --all", async () => {
    const all = summary(await readSpans(["--all", traceDir]));
    expect(all.map((s) => [s.span_id, s.is_open])).toEqual([
      [1, true],
      [1, false],
      [2, true],
      [2, false],
    ]);
    expect(all.filter((s) => !s.is_open)).toEqual(SETTLED);
  });

  it("lets the last of --all and --settled decide", async () => {
    expect(await readSpans([traceDir, "--all", "--settled"])).toHaveLength(2);
    expect(await readSpans([traceDir, "--settled", "--all"])).toHaveLength(4);
  });
});

describe("read_spans_paths", () => {
  it("reads the container file itself", async () => {
    expect(summary(await readSpans([container]))).toEqual(SETTLED);
  });

  it("reads a directory's only container whatever its name", async () => {
    const dir = freshDir("one-container");
    placeContainers(dir, ["run.ct"]);
    expect(summary(await readSpans([dir]))).toEqual(SETTLED);
  });

  it("reads the output directory record wrote, through its one recording", async () => {
    // `record` writes `<out-dir>/trace-<n>/<program>.ct`: the container is
    // named after the program, here `spans.ct`.
    expect(summary(await readSpans([outDir]))).toEqual(SETTLED);
  });

  it("counts only the output directory's trace directories that hold a container", async () => {
    // `record` creates `trace-<n>` when a recording starts, so one that never
    // finished can leave it without a container. A file, a dangling link and
    // a link to itself are no recordings either, and must not keep the one
    // recording from being read. (A junction is the directory link Windows
    // makes without privileges; elsewhere it is a plain symlink.)
    const dir = freshDir("one-recording");
    placeContainers(dir, ["trace-1/spans.ct"]);
    fs.mkdirSync(path.join(dir, "trace-2"));
    fs.writeFileSync(path.join(dir, "trace-3.log"), "");
    const dangling = path.join(dir, "trace-4");
    fs.symlinkSync(path.join(dir, "missing"), dangling, "junction");
    const looping = path.join(dir, "trace-5");
    fs.symlinkSync(looping, looping, "junction");
    // Only a `trace-*` directory is a recording, and only a regular `.ct`
    // file in it is a container.
    placeContainers(dir, ["other/spans.ct"]);
    fs.mkdirSync(path.join(dir, "trace-6", "x.ct"), { recursive: true });
    expect(summary(await readSpans([dir]))).toEqual(SETTLED);
  });

  it("reads a recording beside a container link that cannot be followed", async () => {
    // A `.ct` link left behind by a deleted recording is no container: it
    // hides neither the trace directory's own container nor, through it, the
    // output directory's one recording. (A junction is used for the same
    // reason as above; a dangling one fails to stat as a dangling symlink
    // does.)
    const dir = freshDir("stale-link");
    placeContainers(dir, ["trace-1/spans.ct"]);
    fs.symlinkSync(
      path.join(dir, "missing"),
      path.join(dir, "trace-1", "stale.ct"),
      "junction",
    );
    expect(summary(await readSpans([path.join(dir, "trace-1")]))).toEqual(
      SETTLED,
    );
    expect(summary(await readSpans([dir]))).toEqual(SETTLED);
  });

  it("prefers a trace directory's trace.ct to its other containers", async () => {
    // A program named `trace` records into `trace.ct`, which wins over any
    // other container beside it; `other.ct` here is not a container at all,
    // so reading it would fail, and counting it would refuse the directory.
    const dir = freshDir("trace-ct");
    placeContainers(dir, ["trace-1/trace.ct"]);
    fs.writeFileSync(path.join(dir, "trace-1", "other.ct"), "not a container");
    expect(summary(await readSpans([path.join(dir, "trace-1")]))).toEqual(
      SETTLED,
    );
    expect(summary(await readSpans([dir]))).toEqual(SETTLED);
  });

  it("reads a directory's own container before looking for recordings in it", async () => {
    const dir = freshDir("own-container");
    placeContainers(dir, ["own.ct"]);
    fs.mkdirSync(path.join(dir, "trace-1"));
    fs.writeFileSync(path.join(dir, "trace-1", "broken.ct"), "not a container");
    expect(summary(await readSpans([dir]))).toEqual(SETTLED);
  });

  it.each([
    [
      "two containers",
      ["a.ct", "b.ct"],
      /holds 2 containers; name the one to read/,
    ],
    [
      "two recordings",
      ["trace-1/spans.ct", "trace-2/spans.ct"],
      /holds 2 recordings; name the one to read/,
    ],
    // What recording two programs into one output directory leaves: every
    // `record` run writes `trace-1`.
    [
      "two containers in its trace directory",
      ["trace-1/a.ct", "trace-1/b.ct"],
      /trace-1 holds 2 containers; name the one to read/,
    ],
    ["no container", [], /no \.ct container found under /],
  ])("refuses a directory holding %s", async (name, containers, message) => {
    const dir = freshDir(`refused-${name.replace(/ /g, "-")}`);
    placeContainers(dir, containers);
    const r = await runCli(["read-spans", dir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(message);
    expect(r.stderr).toMatch(/^Error: /);
    expect(r.stdout).toBe("");
  });

  it("refuses a path that does not exist", async () => {
    const missing = path.join(tmp, "missing");
    const r = await runCli(["read-spans", missing]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(`Error: no such path: ${missing}`);
    expect(r.stdout).toBe("");
  });
});

describe("read_spans_usage", () => {
  const USAGE =
    "Usage: codetracer-js-recorder read-spans <trace-dir|container.ct> [--all]";

  it.each([[[]], [["a", "b"]], [["--all"]]])(
    "refuses %j with its usage",
    async (args) => {
      const r = await runCli(["read-spans", ...args]);
      expect(r.status).toBe(1);
      expect(r.stderr).toContain(USAGE);
      expect(r.stdout).toBe("");
    },
  );

  it("refuses two paths even when both are recordings", async () => {
    const r = await runCli(["read-spans", traceDir, traceDir]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(USAGE);
    expect(r.stdout).toBe("");
  });

  it("refuses an option it does not know", async () => {
    const r = await runCli(["read-spans", traceDir, "--bogus"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Unknown read-spans option '--bogus'.");
    expect(r.stdout).toBe("");
  });
});
