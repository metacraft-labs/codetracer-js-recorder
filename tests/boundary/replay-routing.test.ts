/**
 * What the replay runner answers a replayed page's requests with
 * (`packages/boundary-replay/src/runner.ts`, its request routing; CodeTracer's
 * JS-Boundary-Recording specification §6, §7.4, §8.1): the build's files at
 * the recorded origin, so a URL that names a directory is answered with its
 * `index.html`, as the site's server answered it; a frame's document only
 * when the build holds it, however its path is spelled (a path that climbs
 * out of the build names no file of it); and a script the runner cannot give
 * the dynamic `import()` seam (one that is not UTF-8) refused, typed, rather
 * than served with calls the replay cannot see; and a module script in an
 * `.mjs` file served as JavaScript, which the browser requires of a module
 * script (HTML, "fetch a single module script": a response whose MIME type is
 * not a JavaScript MIME type is refused,
 * https://html.spec.whatwg.org/multipage/webappapis.html#fetch-a-single-module-script).
 *
 * Each case records a page for real, in headless Chromium, with the generic
 * shim (`record-replay.ts`; the pages are added to the fixture build), and
 * replays its log with the real runner. No mocks. The fixture server types a
 * file by a short list of extensions, without `.mjs`, so the module case
 * records with its `.mjs` responses given the JavaScript MIME type a site
 * serves them with (RFC 9239 §6: `text/javascript` for `.js` and `.mjs`,
 * https://www.rfc-editor.org/rfc/rfc9239#section-6), the server's own bytes
 * otherwise.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { RecordOf } from "../../packages/boundary-format/src/index.js";
import {
  type Page,
  type RecordReplay,
  expectDiverged,
  expectReplayed,
  replaced,
  startRecordReplay,
} from "./record-replay.js";

const TIMEOUT = 120_000;

/** A page whose script reads the clock in a timer, then is done. */
const page = (title: string, script: string) => `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
  </head>
  <body>
    <ul id="out"></ul>
    <script src="${script}"></script>
  </body>
</html>
`;
const TIMER = `setTimeout(function () {
  var li = document.createElement("li");
  li.textContent = "now=" + Date.now();
  document.getElementById("out").appendChild(li);
  document.body.setAttribute("data-done", "1");
}, 5);
`;

/**
 * A page whose one script is a module in an `.mjs` file, which imports
 * another `.mjs` module and writes what it exports once the clock is read.
 */
const MODULE_PAGE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>module</title>
  </head>
  <body>
    <ul id="out"></ul>
    <script type="module" src="module.mjs"></script>
  </body>
</html>
`;
const MODULE = `import { label } from "./module-dep.mjs";
setTimeout(function () {
  var li = document.createElement("li");
  li.textContent = label + "=" + Date.now();
  document.getElementById("out").appendChild(li);
  document.body.setAttribute("data-done", "1");
}, 5);
`;
const MODULE_DEP = `export const label = "module";\n`;

/** The slice of Playwright's route the module case uses. */
interface FetchingRoute {
  fetch(): Promise<{ headers(): Record<string, string> }>;
  fulfill(options: {
    response: unknown;
    headers: Record<string, string>;
  }): Promise<void>;
}

/**
 * Before the page navigates: answer its `.mjs` requests with the fixture
 * server's response, typed `text/javascript` as a site types them.
 */
async function serveModulesAsJavaScript(page: Page): Promise<void> {
  await page.route("**/*.mjs", async (route) => {
    const r = route as unknown as FetchingRoute;
    const response = await r.fetch();
    await r.fulfill({
      response,
      headers: {
        ...response.headers(),
        "content-type": "text/javascript; charset=utf-8",
      },
    });
  });
}

let rr: RecordReplay;

beforeAll(async () => {
  rr = await startRecordReplay((build) => {
    fs.writeFileSync(path.join(build, "index.html"), page("index", "timer.js"));
    fs.writeFileSync(path.join(build, "timer.js"), TIMER);
    fs.writeFileSync(path.join(build, "module.html"), MODULE_PAGE);
    fs.writeFileSync(path.join(build, "module.mjs"), MODULE);
    fs.writeFileSync(path.join(build, "module-dep.mjs"), MODULE_DEP);
    // A script in windows-1252, not UTF-8 (the "é" of its comment), that
    // names import() (in that comment), so the runner must look for calls
    // to give the seam.
    fs.writeFileSync(
      path.join(build, "latin1.html"),
      page("latin1", "latin1.js"),
    );
    fs.writeFileSync(
      path.join(build, "latin1.js"),
      Buffer.concat([
        Buffer.from("// caf", "latin1"),
        Buffer.from([0xe9]),
        Buffer.from(": not UTF-8. It makes no import() call.\n", "latin1"),
        Buffer.from(TIMER, "latin1"),
      ]),
    );
    // A document beside the build, not in it.
    fs.writeFileSync(
      path.join(path.dirname(build), "outside-frame.html"),
      "<!doctype html><title>outside the build</title>",
    );
  });
}, TIMEOUT);

afterAll(async () => {
  await rr?.close();
});

describe("the replay runner's answers to the page's requests", () => {
  it(
    "a_url_that_names_a_directory_is_answered_with_its_index_html",
    async () => {
      const rs = await rr.record("index.html");
      const env = rs[1] as RecordOf<"Env">;
      expect(env.url).toBe(`${rr.server.origin}/index.html`);
      expectReplayed(await rr.replay(rs), rs);
      // The same session, as the visitor reached the page: at the site's
      // root.
      const atRoot = replaced<"Env">(rs, 1, { url: `${rr.server.origin}/` });
      expectReplayed(await rr.replay(atRoot, { timeoutMs: 30_000 }), rs);
    },
    TIMEOUT,
  );

  it(
    "a_frame_document_the_build_does_not_hold_is_refused_typed",
    async () => {
      for (const frame of [
        // Not in the build at all.
        "/missing-frame.html",
        // In the build's parent directory: a path that climbs out of the
        // build with an encoded slash, which the browser does not resolve.
        "/..%2Foutside-frame.html",
      ]) {
        const rs = await rr.record(
          `resources.html?case=frame&frame=${encodeURIComponent(frame)}`,
        );
        const r = await rr.replay(rs);
        expectDiverged(r, "NonReplayable");
        expect(r.divergence?.detail, frame).toContain(
          `navigates to ${rr.server.origin}${frame}, which the build does not hold`,
        );
      }
    },
    TIMEOUT,
  );

  it(
    "a_script_that_is_not_utf_8_and_names_import_is_refused_typed",
    async () => {
      const rs = await rr.record("latin1.html");
      const r = await rr.replay(rs);
      expectDiverged(r, "NonReplayable");
      expect(r.divergence?.detail).toContain(
        `the runner cannot serve ${rr.server.origin}/latin1.js`,
      );
      expect(r.divergence?.detail).toContain(
        "is not UTF-8, so the replay cannot give its dynamic import() calls their seam",
      );
    },
    TIMEOUT,
  );

  it(
    "a_module_script_in_an_mjs_file_is_served_as_javascript",
    async () => {
      const { records: rs, slots } = await rr.recordPage(
        "module.html",
        undefined,
        serveModulesAsJavaScript,
      );
      // Vacuity guard: the module and its dependency ran on record.
      expect(slots).toHaveLength(1);
      expect(slots[0]).toMatch(/^module=\d+$/);
      // The replay serves both from the build; the browser runs them only
      // when they come typed as JavaScript.
      expectReplayed(await rr.replay(rs, { timeoutMs: 30_000 }), rs);
    },
    TIMEOUT,
  );
});
