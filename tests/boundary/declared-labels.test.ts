/**
 * The label an `Input` record carries: the `data-ct-label` of the element
 * the visitor acted on, or of its nearest labelled ancestor, as
 * `declaredLabel` (`packages/boundary-shim/src/browser/declarations.ts`)
 * writes it: trimmed, every run of whitespace one space, and cut at
 * `MAX_LABEL` (128) UTF-16 code units, in that order. The labels of a page
 * with short, plain labels are in declarations.test.ts.
 *
 * No mocks: a page added to the fixtures' build, recorded in real headless
 * Chromium with the shim installed by the shipped CLI step
 * (`record-replay.ts`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { RecordOf } from "../../packages/boundary-format/src/index.js";
import { MAX_LABEL } from "../../packages/boundary-shim/src/browser/declarations.js";

import { type RecordReplay, startRecordReplay } from "./record-replay.js";

const TIMEOUT = 120_000;

/** Each button's `data-ct-label` and the label its click is logged with. */
const BUTTONS = [
  { id: "spaced", raw: "  Pay\n\t now  ", label: "Pay now" },
  { id: "exact", raw: "E".repeat(MAX_LABEL), label: "E".repeat(MAX_LABEL) },
  {
    id: "long",
    raw: "L".repeat(MAX_LABEL + 2),
    label: "L".repeat(MAX_LABEL),
  },
  // Collapsed before it is cut: the label is not its first 128 units.
  {
    id: "wide",
    raw: `Total${" ".repeat(MAX_LABEL)}due`,
    label: "Total due",
  },
];

const PAGE = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>declared labels</title>
  </head>
  <body>
    <main>
${BUTTONS.map(
  (b) =>
    `      <button id="${b.id}" type="button" data-ct-label="${b.raw}">${b.id}</button>`,
).join("\n")}
      <button id="finish" type="button">Finish</button>
    </main>
    <script src="declared-labels.js"></script>
  </body>
</html>
`;

const SCRIPT = `document.getElementById("finish").addEventListener("click", function () {
  document.body.setAttribute("data-done", "1");
});
`;

let rr: RecordReplay;

beforeAll(async () => {
  rr = await startRecordReplay((build) => {
    fs.writeFileSync(path.join(build, "declared-labels.html"), PAGE);
    fs.writeFileSync(path.join(build, "declared-labels.js"), SCRIPT);
  });
}, TIMEOUT);

afterAll(async () => {
  await rr?.close();
});

describe("the label an input is logged with", () => {
  it(
    "is the declared label trimmed, its whitespace collapsed, cut at 128 units",
    async () => {
      const records = await rr.record("declared-labels.html", async (page) => {
        for (const b of BUTTONS) await page.click(`#${b.id}`);
        await page.click("#finish");
      });
      const clicks = records.filter(
        (r): r is RecordOf<"Input"> =>
          r.record === "Input" && r.type === "click",
      );
      // Vacuity guard: every click is in the log, in order.
      expect(clicks.map((c) => c.target)).toEqual([
        ...BUTTONS.map((b) => `path:#${b.id}`),
        "path:#finish",
      ]);
      expect(clicks.map((c) => c.label)).toEqual([
        ...BUTTONS.map((b) => b.label),
        "",
      ]);
    },
    TIMEOUT,
  );
});
