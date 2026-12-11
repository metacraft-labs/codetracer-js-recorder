/**
 * The record leg's harness around its checks (CodeTracer's
 * JS-Boundary-Recording specification §9.9; `packages/boundary-conformance`
 * `src/harness.ts`, `src/cli.ts`, `src/builds.ts` and the probe
 * `src/browser/probe.ts`): the report's verdict and summary, the
 * `record` command's exit status, what the harness counts as an
 * interaction problem (an element that ends showing another text, an
 * exception the page throws), the suite builds' `leakRawRead` falsifier
 * option, and the probe's own `dom-v1` serialisation.
 *
 * No mocks: real headless Chromium (PLAYWRIGHT_CORE_PATH), the harness's
 * real HTTP server, and the suite's real builds, the generic one installed
 * by the shipped deploy route as `tests/boundary/conformance.test.ts`
 * installs it. That file runs every fixture through the shipped command;
 * this one runs one or two fixtures per case, each against a control.
 */

import { execFileSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runCommand } from "../helpers/run.js";

import { decodeLog } from "../../packages/boundary-format/src/index.js";
import {
  type Browser,
  type GenericFaults,
  type RecordLegReport,
  type ReferenceDefects,
  buildGenericFixtures,
  buildReferenceFixtures,
  DEFAULT_SECRETS,
  fixtureNamed,
  loadPlaywright,
  PROBE_PATH,
  recordPage,
  ROUTES,
  runRecordLeg,
} from "../../packages/boundary-conformance/src/index.js";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const RECORDER_CLI = path.join(REPO_ROOT, "packages/cli/dist/index.js");
const CONFORMANCE_CLI = path.join(
  REPO_ROOT,
  "packages/boundary-conformance/dist/cli.js",
);
const PACKAGE_VERSION = (
  JSON.parse(
    fs.readFileSync(
      path.join(REPO_ROOT, "packages/boundary-conformance/package.json"),
      "utf-8",
    ),
  ) as { version: string }
).version;
const TIMEOUT = 240_000;
/**
 * The harness's limit on each step, wait and stop: a hang guard (the
 * CLI's default), never a judgement of how long anything took.
 */
const STEP_MS = 15_000;

let browser: Browser;
let probeSource: string;
/** The reference framework's build, without defects. */
let reference: string;
const tmpDirs: string[] = [];

function tmp(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(d);
  return d;
}

async function referenceBuild(defects: ReferenceDefects = {}): Promise<string> {
  const site = path.join(tmp("ct-harness-reference-"), "site");
  await buildReferenceFixtures(site, defects);
  return site;
}

/**
 * The generic build with the shim installed by the shipped deploy route,
 * uploading to the harness's ingest.
 */
async function genericShimBuild(faults: GenericFaults = {}): Promise<string> {
  const site = path.join(tmp("ct-harness-generic-"), "site");
  await buildGenericFixtures(site, faults);
  const hash = execFileSync(
    process.execPath,
    [RECORDER_CLI, "bundle-manifest", site],
    { encoding: "utf-8" },
  ).trim();
  execFileSync(
    process.execPath,
    [
      RECORDER_CLI,
      "boundary-shim",
      site,
      "--build-hash",
      hash,
      "--ingest",
      ROUTES.ingest,
    ],
    { stdio: "pipe" },
  );
  return site;
}

beforeAll(async () => {
  browser = await loadPlaywright().chromium.launch({ headless: true });
  probeSource = fs.readFileSync(PROBE_PATH, "utf-8");
  reference = await referenceBuild();
}, TIMEOUT);

afterAll(async () => {
  await browser?.close();
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

/** `ct-boundary-conformance record` on `build` for the counter fixture. */
async function recordCounterWithCli(
  build: string,
  level: 0 | 1,
): Promise<{ status: number | null; report: RecordLegReport; stderr: string }> {
  const out = path.join(tmp("ct-harness-report-"), "report.json");
  const r = await runCommand(
    process.execPath,
    [
      CONFORMANCE_CLI,
      "record",
      "--build",
      build,
      "--level",
      String(level),
      "--fixture",
      "counter",
      "--out",
      out,
    ],
    { timeoutMs: TIMEOUT },
  );
  if (!fs.existsSync(out)) {
    throw new Error(
      `the CLI wrote no report (status ${r.status}): ${r.stderr}`,
    );
  }
  return {
    status: r.status,
    report: JSON.parse(fs.readFileSync(out, "utf-8")) as RecordLegReport,
    stderr: r.stderr,
  };
}

describe("the record leg's report", () => {
  it(
    "passes only when no check failed, and counts every status",
    async () => {
      // One check fails (the defect writes no checkpoint), the others pass.
      const broken = await referenceBuild({ noCheckpoints: true });
      const generic = await genericShimBuild();
      const [clean, failing, levelZero] = await Promise.all([
        runRecordLeg({
          build: reference,
          level: 1,
          fixtures: ["counter"],
          browser,
        }),
        runRecordLeg({
          build: broken,
          level: 1,
          fixtures: ["counter"],
          browser,
        }),
        runRecordLeg({
          build: generic,
          level: 0,
          fixtures: ["counter"],
          browser,
        }),
      ]);
      const verdict = (r: RecordLegReport) => ({
        summary: r.summary,
        passed: r.passed,
        failed: r.fixtures.flatMap((f) =>
          f.checks.filter((c) => c.status === "fail").map((c) => c.name),
        ),
      });
      expect(verdict(clean.report)).toEqual({
        summary: { pass: 9, fail: 0, notApplicable: 0 },
        passed: true,
        failed: [],
      });
      expect(verdict(failing.report)).toEqual({
        summary: { pass: 8, fail: 1, notApplicable: 0 },
        passed: false,
        failed: ["checkpoints"],
      });
      // Level 0: declaration and targets do not apply, and are not failures.
      expect(verdict(levelZero.report)).toEqual({
        summary: { pass: 7, fail: 0, notApplicable: 2 },
        passed: true,
        failed: [],
      });
      // The report names the suite as its package does.
      expect(clean.report).toMatchObject({
        suite: "@codetracer/boundary-conformance",
        suiteVersion: PACKAGE_VERSION,
        protocol: 1,
        leg: "record",
        level: 1,
        build: reference,
      });
    },
    TIMEOUT,
  );

  it(
    "makes the record command exit 1 when a check fails, 0 when none does",
    async () => {
      const failing = await recordCounterWithCli(
        await referenceBuild({ noCheckpoints: true }),
        1,
      );
      expect(failing.report.passed, failing.stderr).toBe(false);
      expect(failing.status, failing.stderr).toBe(1);
      // Negative control: the same command on the clean build.
      const passing = await recordCounterWithCli(reference, 1);
      expect(passing.report.passed, passing.stderr).toBe(true);
      expect(passing.status, passing.stderr).toBe(0);
    },
    TIMEOUT,
  );
});

describe("the harness's interaction problems", () => {
  it(
    "names an element that ends showing a text other than the fixture's",
    async () => {
      const counter = fixtureNamed("counter");
      // The page shows 3 after three clicks; this contract says 4. The
      // harness waits out the step limit for the text, so the limit here is
      // short, and long enough for the session to stop.
      const recording = await recordPage(
        browser,
        reference,
        { ...counter, final: [{ fx: "count", text: "4" }] },
        1,
        false,
        probeSource,
        5000,
      );
      expect(recording.interactionProblems).toEqual([
        'count shows "3" at the end, expected "4"',
      ]);
      // Negative control: the fixture's own contract.
      const control = await recordPage(
        browser,
        reference,
        counter,
        1,
        false,
        probeSource,
        STEP_MS,
      );
      expect(control.interactionProblems).toEqual([]);
    },
    TIMEOUT,
  );

  it(
    "names an exception the page threw",
    async () => {
      // A listener the page's first script registers throws at `load`:
      // uncaught, as an exception of the page's own code would be.
      const recording = await recordPage(
        browser,
        reference,
        fixtureNamed("counter"),
        1,
        false,
        probeSource,
        STEP_MS,
        {
          initScript: `window.addEventListener("load", () => { throw new Error("ct-harness uncaught"); });`,
        },
      );
      expect(recording.interactionProblems).toEqual([
        "the page threw: ct-harness uncaught",
      ]);
    },
    TIMEOUT,
  );
});

describe("the suite builds' leakRawRead falsifier", () => {
  /** The paths of the requests the login fixture's recording logged with `?first=`. */
  async function leakRequests(
    build: string,
    level: 0 | 1,
    secret: string = DEFAULT_SECRETS[0],
  ): Promise<string[]> {
    const recording = await recordPage(
      browser,
      build,
      fixtureNamed("sensitive-login"),
      level,
      false,
      probeSource,
      STEP_MS,
      { secret },
    );
    expect(recording.interactionProblems).toEqual([]);
    expect(recording.log).toBeDefined();
    return decodeLog(recording.log!, { inlineBodies: "batch" }).records.flatMap(
      (r) => {
        if (r.record !== "NetRequest") return [];
        const url = new URL(r.url, "http://unused.invalid");
        return url.search.startsWith("?first=")
          ? [url.pathname + url.search]
          : [];
      },
    );
  }

  it(
    "branches a request on the raw secret only in the builds that ask for it",
    async () => {
      // The default secret starts with "A": the fault asks for first=a.
      const leak = [`${ROUTES.items}?first=a`];
      const [leakyReference, leakyGeneric, generic] = await Promise.all([
        referenceBuild({ leakRawRead: true }),
        genericShimBuild({ leakRawRead: true }),
        genericShimBuild(),
      ]);
      expect(await leakRequests(leakyReference, 1)).toEqual(leak);
      expect(await leakRequests(leakyGeneric, 0)).toEqual(leak);
      // The second secret starts with "a": the request follows the secret,
      // it is not a fixed one.
      const other = [`${ROUTES.items}?first=b`];
      expect(await leakRequests(leakyReference, 1, DEFAULT_SECRETS[1])).toEqual(
        other,
      );
      expect(await leakRequests(leakyGeneric, 0, DEFAULT_SECRETS[1])).toEqual(
        other,
      );
      // Negative controls: the same builds without the option.
      expect(await leakRequests(reference, 1)).toEqual([]);
      expect(await leakRequests(generic, 0)).toEqual([]);
    },
    TIMEOUT,
  );
});

describe("the probe's dom-v1 serialisation", () => {
  /** The hole token (§5.2.1). */
  const HOLE = "﷐ct:hole﷑";
  const E = (name: string, attributes: [string, string][]) =>
    `E${JSON.stringify([name, attributes])}`;
  const V = (value: string, checked: boolean) =>
    `V${JSON.stringify([value, checked])}`;
  const T = (data: string) => `T${JSON.stringify(data)}`;

  it(
    "serialises a document as the scheme states it",
    async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        // A data: URL: the document is exactly this markup, served by no
        // server, with nothing recording it.
        const html =
          "<!doctype html><html><head></head><body>" +
          '<p id="a" class="b">hi</p>' +
          "<script>var ctProbeUnit = 1;</script>" +
          '<input type="number" value="5">' +
          '<input type="text" autocomplete="cc-number" data-ct-public value="4111">' +
          "<textarea>draft</textarea>" +
          '<input type="password" value="pw">' +
          '<input type="checkbox" checked>' +
          '<input type="text" data-ct-public value="seen">' +
          "</body></html>";
        await page.goto(
          `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
          { waitUntil: "load" },
        );
        await page.evaluate(probeSource);
        const text = await page.evaluate(() =>
          (
            globalThis as unknown as {
              __ctConformanceProbe: { domV1Text(): string };
            }
          ).__ctConformanceProbe.domV1Text(),
        );
        expect(text.split("\n")).toEqual([
          E("html", []),
          E("head", []),
          "/",
          E("body", []),
          // Attributes sorted by name.
          E("p", [
            ["class", "b"],
            ["id", "a"],
          ]),
          T("hi"),
          "/",
          // The script is left out whole. A number is not free text.
          E("input", [
            ["type", "number"],
            ["value", "5"],
          ]),
          V("5", false),
          "/",
          // A payment-card field is a credential, declared public or not:
          // its value and its value attribute are holes.
          E("input", [
            ["autocomplete", "cc-number"],
            ["data-ct-public", ""],
            ["type", "text"],
            ["value", HOLE],
          ]),
          V(HOLE, false),
          "/",
          // An undeclared textarea is free text: one hole for its text.
          E("textarea", []),
          V(HOLE, false),
          T(HOLE),
          "/",
          E("input", [
            ["type", "password"],
            ["value", HOLE],
          ]),
          V(HOLE, false),
          "/",
          // A checkbox's checked state is part of its V line.
          E("input", [
            ["checked", ""],
            ["type", "checkbox"],
          ]),
          V("on", true),
          "/",
          E("input", [
            ["data-ct-public", ""],
            ["type", "text"],
            ["value", "seen"],
          ]),
          V("seen", false),
          "/",
          "/",
          "/",
          "",
        ]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );

  it(
    "holes a select with a card's autocomplete and a field named for a credential",
    async () => {
      const context = await browser.newContext();
      try {
        const page = await context.newPage();
        const html =
          "<!doctype html><html><head></head><body>" +
          '<select autocomplete="cc-exp" data-ct-public><option>07/27</option></select>' +
          '<input type="number" name="pin" value="4821">' +
          '<input type="number" id="cardCVV" value="738">' +
          '<input name="user[ssnLast4]" data-ct-public value="2946">' +
          '<select name="ccType" data-ct-public><option>visa</option></select>' +
          '<input type="number" name="pinned" value="3">' +
          '<input type="email" name="cc" data-ct-public value="a@b.c">' +
          '<input type="checkbox" name="pin" checked>' +
          "</body></html>";
        await page.goto(
          `data:text/html;charset=utf-8,${encodeURIComponent(html)}`,
          { waitUntil: "load" },
        );
        await page.evaluate(probeSource);
        const text = await page.evaluate(() =>
          (
            globalThis as unknown as {
              __ctConformanceProbe: { domV1Text(): string };
            }
          ).__ctConformanceProbe.domV1Text(),
        );
        expect(text.split("\n")).toEqual([
          E("html", []),
          E("head", []),
          "/",
          E("body", []),
          // A select with a card's autocomplete token is a credential,
          // declared public or not: its value is a hole. Its options are
          // the page's own markup.
          E("select", [
            ["autocomplete", "cc-exp"],
            ["data-ct-public", ""],
          ]),
          V(HOLE, false),
          E("option", []),
          T("07/27"),
          "/",
          "/",
          // A number field named for a PIN: its value and its value
          // attribute are holes.
          E("input", [
            ["name", "pin"],
            ["type", "number"],
            ["value", HOLE],
          ]),
          V(HOLE, false),
          "/",
          // Named by its id, whose camel-case words hold `cvv`.
          E("input", [
            ["id", "cardCVV"],
            ["type", "number"],
            ["value", HOLE],
          ]),
          V(HOLE, false),
          "/",
          // Named for an SSN (a national identity number): a credential,
          // declared public or not.
          E("input", [
            ["data-ct-public", ""],
            ["name", "user[ssnLast4]"],
            ["value", HOLE],
          ]),
          V(HOLE, false),
          "/",
          // A `cc-type` name on a select is a card's.
          E("select", [
            ["data-ct-public", ""],
            ["name", "ccType"],
          ]),
          V(HOLE, false),
          E("option", []),
          T("visa"),
          "/",
          "/",
          // Words are matched whole: `pinned` names no PIN, and a number is
          // not free text.
          E("input", [
            ["name", "pinned"],
            ["type", "number"],
            ["value", "3"],
          ]),
          V("3", false),
          "/",
          // A lone `cc` (an e-mail's copy recipients) names no card: the
          // page's declaration holds.
          E("input", [
            ["data-ct-public", ""],
            ["name", "cc"],
            ["type", "email"],
            ["value", "a@b.c"],
          ]),
          V("a@b.c", false),
          "/",
          // A check box holds no typed value: its name makes it no
          // credential.
          E("input", [
            ["checked", ""],
            ["name", "pin"],
            ["type", "checkbox"],
          ]),
          V("on", true),
          "/",
          "/",
          "/",
          "",
        ]);
      } finally {
        await context.close();
      }
    },
    TIMEOUT,
  );
});
