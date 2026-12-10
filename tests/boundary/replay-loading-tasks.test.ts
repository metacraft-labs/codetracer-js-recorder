/**
 * Page work the replay's scheduler lets run while the document loads
 * (`__ctReplay`, `packages/boundary-replay/src/browser/runtime.ts`;
 * CodeTracer's JS-Boundary-Recording specification §6, "The document's own
 * tasks"):
 *
 * - the records after a `Loading` of the parsing phase ran with the
 *   document at that position, and the parser stayed there while they ran:
 *   the replay takes that `Loading` only once a parser gate holds the
 *   parser there, never merely because the document is there now (a parser
 *   gate is a script, so a style sheet's pending import keeps it from
 *   running, and the parser from being held, until the import arrives);
 * - a script the page inserted that never ran while recorded (a `nomodule`
 *   script, which a browser with modules neither fetches nor runs) does
 *   not hold the parser: only a script the parser inserted does, at level 0;
 * - a platform task that settled inside the task of the script that made
 *   the call is taken there (`takeDueTask`), and only as the kind of task
 *   the page registered;
 * - a `MutationObserver`'s records are handed to its callback at a
 *   quiescent point only where the log has that callback: a read of its
 *   `takeRecords()` there is the page's own call, which the replay waits
 *   for the page to make.
 *
 * Each case records a page of its own for real, in headless Chromium, with
 * the generic shim (`record-replay.ts`; the pages are added to the fixture
 * build), and replays the log with the real runner, unedited, slower than
 * it was recorded (`responseDelayMs`), or edited. Where the page must have
 * run something while the parser waited for the network, the fixture server
 * sends it in two pieces (`chunks`, `hold`) and holds the second until the
 * page has done it, as seen through DevTools, which runs nothing in the
 * page, so the recording has it whatever the host's speed. No mocks.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  BoundaryRecord,
  RecordOf,
} from "../../packages/boundary-format/src/index.js";
import { seqAt } from "../../packages/boundary-replay/src/index.js";
import {
  type Context,
  type DocumentWatch,
  type Page,
  type RecordReplay,
  expectDiverged,
  expectReplayed,
  indexWhere,
  replaced,
  startRecordReplay,
  untilInDocument,
} from "./record-replay.js";

const TIMEOUT = 120_000;

/** `Task.kind` of a timer, of input and of a platform task (§5.2). */
const TIMEOUT_TASK = 1;
const INPUT_TASK = 5;
const PLATFORM_TASK = 13;
/** `PlatformValue.src` of a `MutationObserver`'s records (§5.2). */
const MUTATION_OBSERVER = 3;

/**
 * A page that writes into `<ul id="out">` (`slot`) and is done at the
 * window's `load`. `body` goes after the result list.
 */
const page = (title: string, body: string) =>
  `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>${title}</title>
    <script>
      window.addEventListener("load", function () {
        document.body.setAttribute("data-done", "1");
      });
    </script>
  </head>
  <body>
    <ul id="out"></ul>
    <script>
      function slot(id, text) {
        var li = document.createElement("li");
        li.id = id;
        li.textContent = text;
        document.getElementById("out").appendChild(li);
      }
    </script>
${body}
  </body>
</html>
`;

/**
 * `held-style.html` (and, with a `nomodule` script the page inserts first,
 * `held-style-nomodule.html`): a style element whose sheet imports another,
 * with a `load` handler that writes how many rules the import has (none
 * while it has not arrived). The page is cut right after the element, in
 * an attribute of the next one, so on record the parser waits for the
 * network exactly where, on replay, the pending import stops it: at the
 * parser gate after the style element.
 */
const stylePage = (insertsNomodule: boolean) =>
  page(
    "held style",
    `    <script>
      function importedRules() {
        var sheet = document.getElementById("sheet").sheet;
        var rule = sheet && sheet.cssRules[0];
        var imported = rule && rule.styleSheet;
        return imported ? imported.cssRules.length : -1;
      }${
        insertsNomodule
          ? `
      var legacy = document.createElement("script");
      legacy.noModule = true;
      legacy.src = "held-legacy.js";
      document.head.appendChild(legacy);`
          : ""
      }
    </script>
    <style id="sheet" onload="slot('loaded', 'rules=' + importedRules())">@import url("held-import.css");</style><p id="second" title="<!--ct:chunk-->">second</p>`,
  );
const IMPORT = "held-import.css";
const IMPORTED_SHEET = "#out { color: rgb(1, 2, 3); }\n";
const LEGACY_SCRIPT = 'slot("legacy", "legacy ran");\n';

/**
 * `loading-digest.html`: a script the parser runs digests a string; the
 * continuation writes the digest's first byte, whether the parser had
 * inserted the element after the script yet, and reads the clock. The
 * page is cut right after the script, in an attribute of the next element,
 * so the continuation runs where the parser stands right after the script.
 */
const DIGEST_PAGE = page(
  "loading digest",
  `    <script>
      crypto.subtle
        .digest("SHA-256", new TextEncoder().encode("d"))
        .then(function (b) {
          slot(
            "digest",
            "digest=" + new Uint8Array(b)[0] +
              ",after=" + (document.getElementById("after") !== null) +
              ",clock=" + (Date.now() > 0),
          );
        });
    </script><p id="after" title="<!--ct:chunk-->">after</p>`,
);

/**
 * `held-observer.html`: a script observes an element no one changes and
 * sets a timer, which runs while the parser waits for the second piece; a
 * script there takes the observer's records. The page is cut right after
 * the first script, in an attribute of the next element, so the parser
 * waits right after the script, where the timer runs.
 */
const OBSERVER_PAGE = page(
  "held observer",
  `    <script>
      var watched = document.createElement("div");
      var observer = new MutationObserver(function () {
        slot("callback", "callback ran");
      });
      observer.observe(watched, { attributes: true });
      setTimeout(function () {
        slot("timer", "timer=" + (Date.now() > 0));
      }, 0);
    </script><p id="second" title="<!--ct:chunk-->">second</p>
    <script>
      slot("taken", "taken=" + observer.takeRecords().length);
    </script>`,
);

let rr: RecordReplay;

beforeAll(async () => {
  rr = await startRecordReplay((build) => {
    const write = (file: string, text: string) =>
      fs.writeFileSync(path.join(build, file), text);
    write("held-style.html", stylePage(false));
    write("held-style-nomodule.html", stylePage(true));
    write(IMPORT, IMPORTED_SHEET);
    write("held-legacy.js", LEGACY_SCRIPT);
    write("loading-digest.html", DIGEST_PAGE);
    write("held-observer.html", OBSERVER_PAGE);
  });
}, TIMEOUT);

afterAll(async () => {
  await rr?.close();
});

/**
 * Record `file`, sent in two pieces whose second is held (`hold=<id>`)
 * until `releaseAfter` is in the document.
 */
async function recordHeld(
  file: string,
  releaseAfter: string,
): Promise<{ records: BoundaryRecord[]; slots: string[] }> {
  const id = `${file}-second-piece`;
  let released: Promise<number> = Promise.resolve(0);
  const recorded = await rr.recordPage(
    `${file}?chunks=50&hold=${encodeURIComponent(id)}`,
    undefined,
    async (page: Page, context: Context) => {
      const watch: DocumentWatch = {
        cdp: await context.newCDPSession(page),
        turn: Promise.resolve(),
      };
      // Not awaited here: the page's load, which `recordPage` waits for,
      // is what the release lets happen.
      released = untilInDocument(watch, releaseAfter).then(
        async () =>
          (
            await fetch(
              `${rr.server.origin}/api/release?id=${encodeURIComponent(id)}`,
            )
          ).status,
      );
    },
  );
  // A 404 means nothing was held: the page was not served in held pieces,
  // so the recording is not of the case.
  expect(await released, "the second piece was held and released").toBe(200);
  return recorded;
}

/** The `Loading` right before the record at `i`, which must be one. */
function loadingBefore(rs: BoundaryRecord[], i: number): RecordOf<"Loading"> {
  const r = rs[i - 1];
  expect(r?.record, `a Loading precedes record ${i}`).toBe("Loading");
  return r as RecordOf<"Loading">;
}

/** Answer the style sheet's import a second later than the rest. */
const slowImport = {
  responseDelayMs: (url: string) => (url.endsWith(`/${IMPORT}`) ? 1000 : 0),
};

/**
 * Record `file` (a {@link stylePage}) and check the recording is of the
 * case: the style element's `load` ran while the parser waited for the
 * network, after the import arrived. Returns the log.
 */
async function recordStyleLoad(file: string): Promise<BoundaryRecord[]> {
  const { records: rs, slots } = await recordHeld(file, "#loaded");
  expect(slots).toEqual(["rules=1"]);
  const load = indexWhere(
    rs,
    "DocTask",
    (d) => d.kind === 5 && d.target === "path:#sheet" && d.event === "load",
  );
  expect(loadingBefore(rs, load).phase).toBe(1);
  return rs;
}

describe("page work the replay lets run while the document loads", () => {
  it(
    "a_task_at_the_parsers_position_waits_until_a_gate_holds_the_parser_there",
    async () => {
      const rs = await recordStyleLoad("held-style.html");
      expectReplayed(await rr.replay(rs), rs);
      // The import slower than recorded: the parser stops where the log
      // has the load run, at the gate after the style element, which cannot
      // run (nor hold it) before the import arrives. The load runs once the
      // gate holds the parser, and the page sees the import's rules, as it
      // did on record.
      expectReplayed(await rr.replay(rs, slowImport), rs);
    },
    TIMEOUT,
  );

  it(
    "a_script_the_page_inserted_that_never_ran_does_not_hold_the_parser",
    async () => {
      const rs = await recordStyleLoad("held-style-nomodule.html");
      // Vacuity: the page inserted the script before the style element,
      // and the browser never ran it.
      expect(
        rs.some(
          (r) => r.record === "DocTask" && r.src.endsWith("/held-legacy.js"),
        ),
      ).toBe(false);
      expectReplayed(await rr.replay(rs), rs);
      // While the import holds the parser back, the script is pending and
      // the parser waits at the style element: the replay waits for the
      // gate there, as without the script.
      expectReplayed(await rr.replay(rs, slowImport), rs);
    },
    TIMEOUT,
  );

  it(
    "a_platform_task_settled_inside_its_script_is_taken_there_only_as_the_kind_registered",
    async () => {
      const { records: rs, slots } = await recordHeld(
        "loading-digest.html",
        "#digest",
      );
      const first = createHash("sha256").update("d").digest()[0];
      // Vacuity: the digest settled before the parser went on past its
      // script, while the document parsed.
      expect(slots).toEqual([`digest=${first},after=false,clock=true`]);
      const reg = indexWhere(rs, "TaskReg", (t) => t.kind === PLATFORM_TASK);
      const id = (rs[reg] as RecordOf<"TaskReg">).task_id;
      const task = indexWhere(rs, "Task", (t) => t.task_id === id);
      expect(loadingBefore(rs, task).phase).toBe(1);
      expectReplayed(await rr.replay(rs), rs);
      // The same task logged as a timer: the page registered a platform
      // task, so the replay refuses it where it comes due rather than
      // settle the page's promise there.
      const r = await rr.replay(
        replaced<"Task">(rs, task, { kind: TIMEOUT_TASK }),
      );
      expectDiverged(r, "TaskOrderMismatch", seqAt(rs, task));
      expect(r.divergence?.detail).toContain(
        `but the page registered it as kind ${PLATFORM_TASK}`,
      );
    },
    TIMEOUT,
  );

  it(
    "an_observers_take_records_due_at_a_quiescent_point_waits_for_the_page",
    async () => {
      const { records: rs, slots } = await recordHeld(
        "held-observer.html",
        "#timer",
      );
      expect(slots).toEqual(["timer=true", "taken=0"]);
      // Vacuity: the timer ran while the parser waited for the second
      // piece, and the next thing the page did was the script there taking
      // the observer's records. Nothing of the page's ran in between (input
      // the browser dispatched may have, with the document as the timer
      // left it), so the read is due at a quiescent point, with the parser
      // held where it waited.
      const timer = indexWhere(rs, "Task", (t) => t.kind === TIMEOUT_TASK);
      const waited = loadingBefore(rs, timer);
      expect(waited.phase).toBe(1);
      const take = indexWhere(
        rs,
        "PlatformValue",
        (v) => v.src === MUTATION_OBSERVER && v.query === "takeRecords",
      );
      expect(take).toBeGreaterThan(timer);
      const between = rs.slice(timer + 1, take);
      expect(
        between.filter(
          (r) =>
            r.record === "DocTask" ||
            (r.record === "Task" && r.kind !== INPUT_TASK),
        ),
      ).toEqual([]);
      // The timer's slot is the one change: an element and its text.
      const afterTimer = {
        ...waited,
        seq: 0n,
        elements: waited.elements + 1,
        text: waited.text + "timer=true".length,
      };
      for (const r of between.filter((x) => x.record === "Loading")) {
        expect({ ...r, seq: 0n }).toEqual(afterTimer);
      }
      expect(
        rs.some(
          (r) =>
            r.record === "PlatformValue" &&
            r.src === MUTATION_OBSERVER &&
            r.query === "callback",
        ),
      ).toBe(false);
      expectReplayed(await rr.replay(rs), rs);
    },
    TIMEOUT,
  );
});
