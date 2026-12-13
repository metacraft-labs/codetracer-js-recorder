/**
 * The replay runtime's cursor and scheduler (`__ctReplay`,
 * `packages/boundary-replay/src/browser/runtime.ts`) at the records the
 * other replay tests do not edit: a task that comes due as another kind
 * than the page registered, an input task followed by another task's
 * `Input`, a page error of another kind than the log's, a checkpoint of
 * another scheme or with a `dom-v1` digest, marks, the session's end at
 * `pagehide`, a read past `End`, a `load` the document already
 * dispatched, a URL the log holds scrubbed, and the sensitive read a
 * divergence names (CodeTracer's JS-Boundary-Recording specification §6,
 * §7.2, §7.3, §11.3).
 *
 * Each case records a page of its own (`scheduler.html?case=<name>`, added
 * to the fixture build) for real, in headless Chromium, with the generic
 * shim, replays the log unedited to `End` (the control), and replays it
 * again with one record edited, which must end in the typed divergence the
 * edit calls for, at its seq (`record-replay.ts`). No mocks.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  BoundaryRecord,
  RecordOf,
} from "../../packages/boundary-format/src/index.js";
import {
  renumber,
  seqAt,
  withRecordBefore,
} from "../../packages/boundary-replay/src/index.js";
import {
  type RecordReplay,
  expectDiverged,
  expectReplayed,
  indexWhere,
  isReady,
  replaced,
  startRecordReplay,
  until,
} from "./record-replay.js";

const TIMEOUT = 120_000;

/** The page each case records: `?case=<name>` picks what it does. */
const PAGE = `<!doctype html>
<html>
  <head>
    <meta charset="utf-8" />
    <title>scheduler</title>
  </head>
  <body>
    <button id="go">Go</button>
    <input id="pin" type="password" />
    <input id="code" type="password" />
    <ul id="out"></ul>
    <script src="scheduler.js"></script>
  </body>
</html>
`;
const SCRIPT = `(function () {
  var out = document.getElementById("out");
  function slot(name, value) {
    var li = document.createElement("li");
    li.textContent = name + "=" + value;
    out.appendChild(li);
  }
  function done() {
    document.body.setAttribute("data-done", "1");
  }
  var cases = {
    // One timer that reads the clock twice.
    timer: function () {
      setTimeout(function () {
        slot("a", Date.now());
        slot("b", Date.now());
        done();
      }, 5);
    },
    // A click the test makes.
    click: function () {
      document.getElementById("go").addEventListener("click", function () {
        slot("click", Date.now());
        done();
      });
      document.body.setAttribute("data-ready", "1");
    },
    // A timer that throws: an uncaught error (Error kind 1).
    error: function () {
      setTimeout(function () {
        slot("before", Date.now());
        throw new Error("boom");
      }, 5);
      setTimeout(function () {
        slot("after", Date.now());
        done();
      }, 50);
    },
    // A click that reads a sensitive field twelve frames deep, then another
    // one, and branches on the first: replay substitutes a placeholder, so
    // it takes the other branch and misses the Random the log has.
    deep: function () {
      var pin = document.getElementById("pin");
      var code = document.getElementById("code");
      function read(n) {
        return n === 0 ? pin.value : read(n - 1);
      }
      document.getElementById("go").addEventListener("click", function () {
        var first = read(12);
        slot("code", code.value.length);
        if (first.charAt(0) === "7") slot("roll", Math.random());
        done();
      });
      document.body.setAttribute("data-ready", "1");
    },
    // A request whose query value has a credential's shape: the recorder
    // logs it scrubbed.
    token: function () {
      fetch("/api/data?k=Zx9Qw2Lm4Np7Rs1Tv3Yb6Hc8")
        .then(function (r) {
          return r.json();
        })
        .then(function (j) {
          slot("value", j.value);
          done();
        });
    },
    // The document's load event runs page code.
    load: function () {
      window.addEventListener("load", function () {
        slot("load", Date.now());
        done();
      });
    },
  };
  cases[new URLSearchParams(location.search).get("case")]();
})();
`;

let rr: RecordReplay;

beforeAll(async () => {
  rr = await startRecordReplay((build) => {
    fs.writeFileSync(path.join(build, "scheduler.html"), PAGE);
    fs.writeFileSync(path.join(build, "scheduler.js"), SCRIPT);
  });
}, TIMEOUT);

afterAll(async () => {
  await rr?.close();
});

const at = (records: BoundaryRecord[], kind: BoundaryRecord["record"]) =>
  records.map((r) => r.record).lastIndexOf(kind);

describe("the replay runtime's scheduler", () => {
  it(
    "a_task_that_comes_due_as_another_kind_than_registered_diverges",
    async () => {
      const rs = await rr.record("scheduler.html?case=timer");
      expectReplayed(await rr.replay(rs), rs);
      // Timers are tasks of kind 1; the page registered this one as such.
      const task = indexWhere(rs, "Task", (r) => r.kind === 1);
      const reg = indexWhere(
        rs,
        "TaskReg",
        (r) => r.task_id === (rs[task] as RecordOf<"Task">).task_id,
      );
      expect((rs[reg] as RecordOf<"TaskReg">).kind).toBe(1);
      expectDiverged(
        await rr.replay(replaced<"Task">(rs, task, { kind: 2 })),
        "TaskOrderMismatch",
        seqAt(rs, task),
      );
    },
    TIMEOUT,
  );

  it(
    "an_input_task_followed_by_another_task_s_input_diverges",
    async () => {
      const rs = await rr.record("scheduler.html?case=click", async (page) => {
        await until(page, isReady, "the click case to be ready");
        await page.click("#go");
      });
      expectReplayed(await rr.replay(rs), rs);
      const input = indexWhere(rs, "Input", (r) => r.type === "click");
      const { task_id } = rs[input] as RecordOf<"Input">;
      // Its input task comes right before it.
      expect(rs[input - 1]).toMatchObject({ record: "Task", task_id });
      expectDiverged(
        await rr.replay(
          replaced<"Input">(rs, input, { task_id: task_id + 1000n }),
        ),
        "MissingRead",
        seqAt(rs, input),
      );
    },
    TIMEOUT,
  );

  it(
    "a_page_error_matches_only_an_error_record_of_its_kind",
    async () => {
      const rs = await rr.record("scheduler.html?case=error");
      // The uncaught error is in the log, and replay raises it there.
      const error = indexWhere(rs, "Error");
      expect(rs[error]).toMatchObject({ kind: 1 });
      expect((rs[error] as RecordOf<"Error">).message).toContain("boom");
      expectReplayed(await rr.replay(rs), rs);
      // The same message as an unhandled rejection (kind 2) is another
      // error than the one the page raises.
      expectDiverged(
        await rr.replay(replaced<"Error">(rs, error, { kind: 2 })),
        "ErrorMismatch",
        seqAt(rs, error),
      );
    },
    TIMEOUT,
  );

  it(
    "a_checkpoint_is_compared_by_its_scheme_and_its_dom_digest",
    async () => {
      const rs = await rr.record("scheduler.html?case=timer");
      const last = at(rs, "Checkpoint");
      const cp = rs[last] as RecordOf<"Checkpoint">;
      // Level 0: dom-v1 is the state hash, and no digest is beside it.
      expect([cp.scheme, cp.dom_digest]).toEqual(["dom-v1", ""]);
      expectDiverged(
        await rr.replay(replaced<"Checkpoint">(rs, last, { scheme: "dom-v2" })),
        "CheckpointMismatch",
        seqAt(rs, last),
      );
      // A dom-v1 digest the log has is compared: the document's own one
      // matches, another does not.
      expectReplayed(
        await rr.replay(
          replaced<"Checkpoint">(rs, last, { dom_digest: cp.state_hash }),
        ),
        rs,
      );
      const other =
        (cp.state_hash[0] === "0" ? "1" : "0") + cp.state_hash.slice(1);
      expectDiverged(
        await rr.replay(
          replaced<"Checkpoint">(rs, last, { dom_digest: other }),
        ),
        "CheckpointMismatch",
        seqAt(rs, last),
      );
    },
    TIMEOUT,
  );

  it(
    "marks_are_skipped_and_pagehide_ends_the_session",
    async () => {
      const rs = await rr.record("scheduler.html?case=timer");
      const task = indexWhere(rs, "Task", (r) => r.kind === 1);
      expect(rs.slice(task + 1, task + 3).map((r) => r.record)).toEqual([
        "Clock",
        "Clock",
      ]);
      // A mark between the timer's two reads, and one before its task:
      // replay skips marks (§10.3).
      const mark = (name: string): BoundaryRecord => ({
        record: "Mark",
        seq: 0n,
        name,
        data: "{}",
      });
      const marked = withRecordBefore(
        withRecordBefore(rs, task + 2, mark("between")),
        task,
        mark("before"),
      );
      expectReplayed(await rr.replay(marked), rs);
      // The document unloaded before End: the session ends there.
      const env = rs[1] as RecordOf<"Env">;
      const hidden = withRecordBefore(rs, rs.length - 1, {
        record: "Navigation",
        seq: 0n,
        kind: 5,
        url: env.url,
      });
      expectReplayed(await rr.replay(hidden), rs);
    },
    TIMEOUT,
  );

  it(
    "a_read_past_end_is_an_extra_read_at_the_seq_after_the_log",
    async () => {
      const rs = await rr.record("scheduler.html?case=timer");
      const task = indexWhere(rs, "Task", (r) => r.kind === 1);
      const second = task + 2;
      expect(rs[second].record).toBe("Clock");
      // The log ends between the timer's two reads.
      const cut = renumber([...rs.slice(0, second), rs[rs.length - 1]]);
      const report = await rr.replay(cut);
      expectDiverged(report, "ExtraRead", seqAt(rs, second));
      expect(report.divergence?.detail).toBe(
        "the page made a read after the log ended",
      );
    },
    TIMEOUT,
  );

  it(
    "a_divergence_names_the_first_sensitive_read_with_its_innermost_frames",
    async () => {
      const rs = await rr.record("scheduler.html?case=deep", async (page) => {
        await until(page, isReady, "the deep case to be ready");
        const typing = page as unknown as {
          type(selector: string, text: string): Promise<void>;
        };
        await typing.type("#pin", "7123");
        await typing.type("#code", "42");
        await page.click("#go");
      });
      const random = indexWhere(rs, "Random");
      const report = await rr.replay(rs);
      expectDiverged(report, "MissingRead", seqAt(rs, random));
      expect(report.divergence?.cause).toBe("substituted-sensitive");
      // The first raw read (of #pin, twelve calls deep), not the later one
      // of #code, with the innermost 8 of its frames.
      const read = report.divergence?.sensitiveRead;
      expect(read).toMatchObject({ target: "path:#pin", what: "value" });
      expect(read?.frames.length).toBe(8);
    },
    TIMEOUT,
  );

  it(
    "a_url_the_log_holds_scrubbed_matches_the_url_the_page_requests",
    async () => {
      const rs = await rr.record("scheduler.html?case=token");
      const request = indexWhere(rs, "NetRequest");
      const { url } = rs[request] as RecordOf<"NetRequest">;
      // The credential-shaped value is not in the log (§11.3.5).
      expect(url.endsWith("/api/data?k=<scrubbed>")).toBe(true);
      // Replay requests it with the value the page has, which the scrubbed
      // one matches.
      expectReplayed(await rr.replay(rs), rs);
      // Only the value is a wildcard: another path is another request.
      expectDiverged(
        await rr.replay(
          replaced<"NetRequest">(rs, request, {
            url: url.replace("/api/data?", "/api/date?"),
          }),
        ),
        "ArgumentMismatch",
        seqAt(rs, request),
      );
    },
    TIMEOUT,
  );

  it(
    "a_load_the_document_already_dispatched_cannot_come_due_again",
    async () => {
      const rs = await rr.record("scheduler.html?case=load");
      const load = indexWhere(rs, "DocTask", (r) => r.kind === 3);
      expectReplayed(await rr.replay(rs), rs);
      // The same load again, after the page handled the first.
      const last = at(rs, "Checkpoint");
      const again = withRecordBefore(rs, last, { ...rs[load] });
      const report = await rr.replay(again, { timeoutMs: 20_000 });
      expectDiverged(report, "TaskOrderMismatch");
      expect(report.divergence?.detail).toBe(
        "the log has the document dispatch load here; the replayed document already did",
      );
    },
    TIMEOUT,
  );
});
