/**
 * How the browser error reporter (`installErrorReporter` in
 * `packages/runtime-browser/src/error-report.ts`) applies its options and
 * its consent, in real headless Chromium: the reporter is bundled as a
 * site's bundler would bundle it, loaded into a page served from a local
 * server, and the page raises real uncaught errors and unhandled rejections
 * from a script of its own (`/thrower.js`), so each error event names that
 * script, line and column.
 *
 * What is pinned, each as the module's documentation states it: an endpoint
 * that is not `http(s)` or carries user info turns the reporter off; the
 * report cap (at least one, at most `maxReports`); the same error raised
 * again is one report; `stop()` stops capturing; a privacy signal turned on
 * after install still stops the upload; only a consent of `true` (or a
 * native promise of `true`) uploads; a primitive's class is its type,
 * capitalised; an error without a stack is located by its event.
 *
 * The reporter's counters (`status()`) change synchronously as an error
 * event is dispatched, so each case reads them a task after the event, and
 * the server's record shows what reached it.
 *
 * Mocks: none. Needs the dev shell's Chromium and playwright-core
 * (`PLAYWRIGHT_CORE_PATH`, `PLAYWRIGHT_BROWSERS_PATH`); without them the
 * test fails, naming the shell, rather than skip.
 */

import * as path from "node:path";

import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  type Browser,
  type BrowserContext,
  type Page,
  REPO_ROOT,
  loadPlaywright,
} from "../boundary/harness.js";
import { type PageServer, bundleAsGlobal, servePages } from "./served-page.js";

const ERROR_REPORT_SRC = path.join(
  REPO_ROOT,
  "packages",
  "runtime-browser",
  "src",
  "error-report.ts",
);

/**
 * The page's own script: it raises each kind of error in a task of its
 * own, and `settled(type)` resolves a task after the next event of `type`
 * reached the window (the reporter's listener, registered first, has run).
 */
const THROWER = `"use strict";
window.raise = {
  error: function (message) {
    setTimeout(function () { throw new Error(message); });
  },
  primitive: function (value) {
    setTimeout(function () { throw value; });
  },
  rejection: function (reason) {
    setTimeout(function () { Promise.reject(reason); });
  },
};
window.settled = function (type) {
  return new Promise(function (resolve) {
    window.addEventListener(type, function () { setTimeout(resolve); }, { once: true });
  });
};
`;

/** The line of `/thrower.js` that throws a primitive (1-based). */
const PRIMITIVE_LINE = THROWER.slice(0, THROWER.indexOf("throw value;")).split(
  "\n",
).length;

const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>error reporter</title>
<script src="/reporter.js"></script>
<script src="/thrower.js"></script>
<body>
<p>error reporter fixture</p>
</body>
`;

/** The reporter's status, as `status()` returns it. */
interface Status {
  state: "on" | "off";
  reason: string | undefined;
  captured: number;
  sent: number;
  accepted: number;
  declined: number;
  failed: number;
}

/** What the page under test exposes on its window. */
interface TestWindow {
  CtErrorReporter: {
    installErrorReporter(options: Record<string, unknown>): {
      consent(cb: (report: Record<string, unknown>) => unknown): void;
      status(): Status;
      stop(): void;
    };
  };
  raise: {
    error(message: string): void;
    primitive(value: unknown): void;
    rejection(reason: unknown): void;
  };
  settled(type: string): Promise<void>;
  /** The reporter installed last, and every reporter installed. */
  reporter: ReturnType<TestWindow["CtErrorReporter"]["installErrorReporter"]>;
  reporters: TestWindow["reporter"][];
  /** Every report a consent callback was shown, in order. */
  shown: Record<string, unknown>[];
}

let browser: Browser;
let server: PageServer;
const contexts: BrowserContext[] = [];

beforeAll(async () => {
  const bundle = await bundleAsGlobal(ERROR_REPORT_SRC, "CtErrorReporter");
  server = await servePages({
    "/": { contentType: "text/html; charset=utf-8", body: PAGE },
    "/reporter.js": {
      contentType: "text/javascript; charset=utf-8",
      body: bundle,
    },
    "/thrower.js": {
      contentType: "text/javascript; charset=utf-8",
      body: THROWER,
    },
  });
  browser = await loadPlaywright().chromium.launch({ headless: true });
});

afterEach(async () => {
  for (const c of contexts.splice(0)) await c.close();
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

/** A fresh page (its own window, so no listener of an earlier case). */
async function openPage(): Promise<Page> {
  const context = await browser.newContext();
  contexts.push(context);
  const page = await context.newPage();
  await page.goto(`${server.origin}/`);
  return page;
}

/**
 * Install the reporter on `page` with `options` (`endpoint` relative to the
 * page) and a consent callback that records each report it is shown and
 * answers `answer` (`"true"`: `true`, `"false"`: `false`).
 */
async function install(
  page: Page,
  options: Record<string, unknown>,
  answer: "true" | "false" = "true",
): Promise<Status> {
  return page.evaluate(
    ([opts, yes]) => {
      const w = window as unknown as TestWindow;
      w.shown ??= [];
      w.reporters ??= [];
      w.reporter = w.CtErrorReporter.installErrorReporter({
        enabled: true,
        consent: (report: Record<string, unknown>) => {
          w.shown.push(report);
          return yes === "true";
        },
        ...opts,
      });
      w.reporters.push(w.reporter);
      return w.reporter.status();
    },
    [options, answer] as const,
  );
}

/** The reports the server received at `endpoint`, parsed. */
function received(endpoint: string): Record<string, unknown>[] {
  return server.posted
    .filter((p) => p.path === endpoint)
    .map((p) => JSON.parse(p.body) as Record<string, unknown>);
}

/**
 * Raise an uncaught `Error` of each of `messages`, one task each; the last
 * installed reporter's status after the last one.
 */
async function raiseErrors(
  page: Page,
  messages: readonly string[],
): Promise<Status> {
  return page.evaluate(async (texts: readonly string[]) => {
    const w = window as unknown as TestWindow;
    for (const text of texts) {
      const done = w.settled("error");
      w.raise.error(text);
      await done;
    }
    return w.reporter.status();
  }, messages);
}

describe("the endpoint", () => {
  it("one with user info or of a scheme other than http(s) turns the reporter off", async () => {
    const page = await openPage();
    const port = new URL(server.origin).port;
    for (const endpoint of [
      `http://user:secret@127.0.0.1:${port}/reports/userinfo`,
      `http://user@127.0.0.1:${port}/reports/userinfo`,
      `ftp://127.0.0.1:${port}/reports/ftp`,
      "javascript:void 0",
      "data:text/plain,report",
    ]) {
      const status = await install(page, { endpoint });
      expect(status, endpoint).toMatchObject({
        state: "off",
        reason: "no-endpoint",
      });
    }
    // None of them listens: an error is captured by none.
    await raiseErrors(page, ["after a refused endpoint"]);
    const all = await page.evaluate(() =>
      (window as unknown as TestWindow).reporters.map((r) => r.status()),
    );
    expect(all.map((s) => [s.state, s.captured, s.sent])).toEqual(
      all.map(() => ["off", 0, 0]),
    );
    expect(all).toHaveLength(5);
  });

  it("a path on the page's own origin is used (control)", async () => {
    const page = await openPage();
    const status = await install(page, { endpoint: "/reports/own-origin" });
    expect(status.state).toBe("on");
    expect(status.reason).toBeUndefined();
    expect(await raiseErrors(page, ["reaches the endpoint"])).toMatchObject({
      captured: 1,
      sent: 1,
    });
    await expect
      .poll(() => received("/reports/own-origin").length, { timeout: 10_000 })
      .toBe(1);
  });
});

describe("the report cap", () => {
  it("a maxReports below one still captures one report", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/cap-0", maxReports: 0 });
    expect(await raiseErrors(page, ["first", "second"])).toMatchObject({
      captured: 1,
      sent: 1,
    });
    await expect
      .poll(() => received("/reports/cap-0").length, { timeout: 10_000 })
      .toBe(1);
  });

  it("captures at most maxReports distinct errors", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/cap-2", maxReports: 2 });
    expect(await raiseErrors(page, ["one", "two", "three"])).toMatchObject({
      captured: 2,
      sent: 2,
    });
    await expect
      .poll(() => received("/reports/cap-2").length, { timeout: 10_000 })
      .toBe(2);
    expect(received("/reports/cap-2").map((r) => r.message)).toEqual([
      "Uncaught Error: one",
      "Uncaught Error: two",
    ]);
  });

  it("the same error raised again is one report", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/dedupe" }, "false");
    expect(
      await raiseErrors(page, ["same failure", "same failure", "other"]),
    ).toMatchObject({ captured: 2, declined: 2 });
  });
});

describe("stop()", () => {
  it("stops capturing", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/stopped" });
    await page.evaluate(() =>
      (window as unknown as TestWindow).reporter.stop(),
    );
    expect(await raiseErrors(page, ["after stop"])).toMatchObject({
      state: "off",
      reason: "stopped",
      captured: 0,
      sent: 0,
    });
  });
});

describe("privacy signals", () => {
  it("one turned on after install still stops the upload", async () => {
    for (const [signal, value] of [
      ["globalPrivacyControl", true],
      ["doNotTrack", "1"],
    ] as const) {
      const page = await openPage();
      const endpoint = `/reports/late-${signal}`;
      expect(await install(page, { endpoint })).toMatchObject({ state: "on" });
      await page.evaluate(
        ([name, v]) => {
          Object.defineProperty(navigator, name, {
            value: v,
            configurable: true,
          });
        },
        [signal, value] as const,
      );
      expect(
        await raiseErrors(page, ["after the signal"]),
        signal,
      ).toMatchObject({ captured: 1, sent: 0, declined: 1 });
      expect(received(endpoint), signal).toEqual([]);
    }
  });
});

describe("consent", () => {
  it("only a promise that resolves to true uploads", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/promised" });
    const statuses = await page.evaluate(async () => {
      const w = window as unknown as TestWindow;
      const out: Status[] = [];
      const answers: [string, unknown][] = [
        ["a string", "yes"],
        ["a number", 1],
        ["an object", {}],
        ["true", true],
      ];
      for (const [what, answer] of answers) {
        w.reporter.consent(() => Promise.resolve(answer as boolean));
        const done = w.settled("error");
        w.raise.error(`consent answered ${what}`);
        await done;
        out.push(w.reporter.status());
      }
      return out;
    });
    expect(statuses.map((s) => [s.sent, s.declined])).toEqual([
      [0, 1],
      [0, 2],
      [0, 3],
      [1, 3],
    ]);
    await expect
      .poll(() => received("/reports/promised").length, { timeout: 10_000 })
      .toBe(1);
    expect(received("/reports/promised")[0].message).toBe(
      "Uncaught Error: consent answered true",
    );
  });
});

describe("what a thrown value is reported as", () => {
  it("a primitive's class is its type, capitalised", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/primitives" }, "false");
    const classes = await page.evaluate(async () => {
      const w = window as unknown as TestWindow;
      const thrown = w.settled("error");
      w.raise.primitive(42);
      await thrown;
      for (const reason of ["boom", false, undefined, null, Symbol("s")]) {
        const done = w.settled("unhandledrejection");
        w.raise.rejection(reason);
        await done;
      }
      return w.shown.map((r) => [r.kind, r.error_class]);
    });
    expect(classes).toEqual([
      ["error", "Number"],
      ["unhandledrejection", "String"],
      ["unhandledrejection", "Boolean"],
      ["unhandledrejection", "Undefined"],
      ["unhandledrejection", "Null"],
      ["unhandledrejection", "Symbol"],
    ]);
  });

  it("an error without a stack is located by its event's file and line", async () => {
    const page = await openPage();
    await install(page, { endpoint: "/reports/located" }, "false");
    const frames = await page.evaluate(async () => {
      const w = window as unknown as TestWindow;
      const done = w.settled("error");
      w.raise.primitive("no stack");
      await done;
      return w.shown.map((r) => r.frames);
    });
    expect(frames).toEqual([
      [
        {
          url: `${server.origin}/thrower.js`,
          line: PRIMITIVE_LINE,
          col: expect.any(Number),
          fn: "",
        },
      ],
    ]);
  });
});
