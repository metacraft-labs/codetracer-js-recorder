/**
 * What is typed into an `input` the browser renders as a text field never
 * reaches the log unless the page declared the field public, whatever its
 * `type` attribute says when read another way than the browser reads it
 * (HTML, "the type attribute":
 * https://html.spec.whatwg.org/multipage/input.html#attr-input-type), and
 * an `input` whose `type` the browser does not render as written and that
 * leaves open whether it holds a credential is masked even where the page
 * declared it public. On the record-and-replay route (`record-replay.ts`):
 * a page with such fields is recorded in real headless Chromium with the
 * shim installed by the shipped CLI step, the visitor types into each, and
 * the log is searched for what was typed, then replayed by the real runner.
 *
 * A text field declared public is the negative control: what is typed
 * there is in the log, so the search can find typed text. It is typed in a
 * session of its own, which is not replayed: where a checkpoint falls at
 * the start of an `input` event's task at a field whose value is logged,
 * the replay compares it before it applies the value, a matter of the
 * replay that has nothing to do with how a field is classified. The
 * falsifier, the shim built with the type read as it was before (the
 * attribute's text trimmed and lowercased, `input-type-mutations.ts`), must
 * keep showing typed text in the log.
 *
 * The rules themselves, case by case, are pinned in a page by
 * `tests/browser/sensitive-input-types.test.ts`.
 *
 * No mocks: the browser, the server and the runner are real.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  BoundaryRecord,
  RecordOf,
} from "../../packages/boundary-format/src/index.js";
import {
  KELVIN,
  LF,
  NUL,
  OMICRON,
  TYPE_READ_AS_BEFORE,
  applyMutations,
} from "../browser/input-type-mutations.js";
import {
  type Page,
  type RecordReplay,
  expectReplayed,
  startRecordReplay,
} from "./record-replay.js";

const TIMEOUT = 120_000;
const REPO_ROOT = path.resolve(__dirname, "..", "..");
const SHIM_DIR = path.join(REPO_ROOT, "packages", "boundary-shim");
const SENSITIVE_JS = path.join(
  REPO_ROOT,
  "packages",
  "runtime-browser",
  "dist",
  "sensitive.js",
);

/** The slice of Playwright's page the drive uses. */
interface TypingPage extends Page {
  type(selector: string, text: string): Promise<void>;
}

/** A field of the page and what is typed into it. */
interface TypedField {
  id: string;
  /** Its `type` attribute, `null` for none. */
  type: string | null;
  /** Its other attributes. */
  attrs: Record<string, string>;
  /** What the visitor types into it: letters no other text of the log has. */
  text: string;
  /**
   * The `Scrubbed.class` of its values: 1 a password, 2 a card, 3
   * an e-mail address, 4 any other sensitive field; 0 for a public field,
   * whose values are logged.
   */
  cls: number;
}

const PUBLIC = { "data-ct-public": "" };

const FIELDS: TypedField[] = [
  // Rendered as text fields; read as the keyword trimmed or case-mapped,
  // a checkbox or a number, whose value is no free text.
  { id: "space-checkbox", type: "checkbox ", attrs: {}, text: "qvwzk", cls: 4 },
  {
    id: "kelvin-checkbox",
    type: `chec${KELVIN}box`,
    attrs: {},
    text: "jxrtm",
    cls: 4,
  },
  { id: "lf-number", type: `number${LF}`, attrs: {}, text: "hpyfg", cls: 4 },
  { id: "space-email", type: "email ", attrs: {}, text: "kypmx", cls: 4 },
  // Rendered as text fields, declared public, but what they hold is left open.
  {
    id: "space-password",
    type: " password",
    attrs: PUBLIC,
    text: "bdkfs",
    cls: 4,
  },
  {
    id: "nul-password",
    type: `pass${NUL}word`,
    attrs: PUBLIC,
    text: "gtncv",
    cls: 4,
  },
  {
    id: "omicron-password",
    type: `passw${OMICRON}rd`,
    attrs: PUBLIC,
    text: "zrlsq",
    cls: 4,
  },
  {
    id: "named-password",
    type: "pin",
    attrs: { ...PUBLIC, name: "account_password" },
    text: "hwvdj",
    cls: 4,
  },
  // Rendered as written.
  { id: "upper-email", type: "EMAIL", attrs: {}, text: "fnqxc", cls: 3 },
  { id: "upper-password", type: "PASSWORD", attrs: {}, text: "ctjwb", cls: 1 },
  {
    id: "card-text",
    type: "text",
    attrs: { ...PUBLIC, autocomplete: "cc-number" },
    text: "vygkd",
    cls: 2,
  },
  {
    id: "password-text",
    type: "text",
    attrs: { autocomplete: "current-password" },
    text: "sxhbn",
    cls: 1,
  },
  // A text field declared public that the page makes a password field
  // after load, before anything is typed.
  { id: "late-password", type: "text", attrs: PUBLIC, text: "wqdnm", cls: 1 },
];

/** The negative control: a text field declared public. */
const CONTROL: TypedField = {
  id: "public",
  type: "text",
  attrs: PUBLIC,
  text: "plainly typed",
  cls: 0,
};

const PAGE_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8" />
    <title>input types</title>
  </head>
  <body>
    <main id="fields"></main>
    <button id="arm" type="button">Arm</button>
    <button id="finish" type="button">Finish</button>
    <script src="input-types.js"></script>
  </body>
</html>
`;

/**
 * `v` as JSON with every UTF-16 code unit outside printable ASCII written
 * as a `\uXXXX` sequence, so the script's bytes do not depend on how it is
 * decoded.
 */
function asciiJson(v: unknown): string {
  const backslash = String.fromCharCode(0x5c);
  return JSON.stringify(v)
    .split("")
    .map((ch) => {
      const c = ch.charCodeAt(0);
      return c > 0x7e ? `${backslash}u${c.toString(16).padStart(4, "0")}` : ch;
    })
    .join("");
}

/** The page's script: the fields, the type change, the end. */
function pageScript(): string {
  const fields = [...FIELDS, CONTROL].map(({ id, type, attrs }) => ({
    id,
    type,
    attrs,
  }));
  return `"use strict";
// The fields of tests/boundary/sensitive-input-types.test.ts, each made with
// setAttribute, which keeps its type as written (the HTML parser would
// replace a NUL).
const FIELDS = ${asciiJson(fields)};
const main = document.getElementById("fields");
for (const f of FIELDS) {
  const el = document.createElement("input");
  el.id = f.id;
  if (f.type !== null) el.setAttribute("type", f.type);
  for (const [k, v] of Object.entries(f.attrs)) el.setAttribute(k, v);
  main.append(el);
}
// A type changed after load: a text field declared public made a password
// field.
document.getElementById("arm").addEventListener("click", () => {
  document.getElementById("late-password").type = "password";
});
document.getElementById("finish").addEventListener("click", () => {
  document.body.setAttribute("data-done", "1");
});
`;
}

/** Add the page to a build of the fixtures, before it is hashed. */
function addPage(build: string): void {
  fs.writeFileSync(path.join(build, "input-types.html"), PAGE_HTML);
  fs.writeFileSync(path.join(build, "input-types.js"), pageScript());
}

/**
 * Make the late field a password field, type into every field of
 * `FIELDS`, finish.
 */
async function drive(page: Page): Promise<void> {
  const p = page as TypingPage;
  await p.click("#arm");
  for (const f of FIELDS) await p.type(`#${f.id}`, f.text);
  await p.click("#finish");
}

/** Type into the control, finish. */
async function driveControl(page: Page): Promise<void> {
  const p = page as TypingPage;
  await p.type(`#${CONTROL.id}`, CONTROL.text);
  await p.click("#finish");
}

/** The whole log as text, for searching it. */
function logText(records: BoundaryRecord[]): string {
  return JSON.stringify(records, (_k, v: unknown) =>
    typeof v === "bigint" ? v.toString() : v,
  );
}

const at = (f: TypedField) => `path:#${f.id}`;

const recordsAt = <K extends BoundaryRecord["record"]>(
  records: BoundaryRecord[],
  kind: K,
  target: string,
): RecordOf<K>[] =>
  records.filter(
    (r): r is RecordOf<K> =>
      r.record === kind && (r as { target?: string }).target === target,
  );

/** The `DomEffect`s of `f`'s value (effect 1). */
const valuesAt = (records: BoundaryRecord[], f: TypedField) =>
  recordsAt(records, "DomEffect", at(f)).filter((r) => r.effect === 1);

/**
 * The shim's page bundle, built as `packages/boundary-shim/scripts/bundle.mjs`
 * builds it, with `TYPE_READ_AS_BEFORE` applied to the compiled module it
 * bundles (`runtime-browser/dist/sensitive.js`).
 */
async function shimReadingTypesAsBefore(): Promise<string> {
  const out = await esbuild.build({
    absWorkingDir: SHIM_DIR,
    entryPoints: ["src/browser/entry.ts"],
    bundle: true,
    format: "iife",
    platform: "browser",
    target: "es2020",
    minify: true,
    keepNames: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
    write: false,
    plugins: [
      {
        name: "mutate-sensitive",
        setup(build) {
          build.onLoad({ filter: /sensitive.js$/ }, (args) => {
            if (path.resolve(args.path) !== SENSITIVE_JS) return undefined;
            const src = fs.readFileSync(args.path, "utf8");
            return {
              contents: applyMutations(src, TYPE_READ_AS_BEFORE, args.path),
              loader: "js",
            };
          });
        },
      },
    ],
  });
  return out.outputFiles[0].text;
}

describe("typed text in fields by how the browser renders their type", () => {
  let rr: RecordReplay;

  beforeAll(async () => {
    rr = await startRecordReplay(addPage);
  }, TIMEOUT);

  afterAll(async () => {
    await rr?.close();
  });

  it(
    "nothing typed into a sensitive field reaches the log, and the session replays",
    async () => {
      const records = await rr.record("input-types.html", drive);
      const text = logText(records);
      for (const f of FIELDS) {
        const scrubbed = recordsAt(records, "Scrubbed", at(f));
        const values = valuesAt(records, f);
        // Each value a Scrubbed of the field's class, none a DomEffect.
        expect(scrubbed.length, f.id).toBeGreaterThan(0);
        expect(new Set(scrubbed.map((r) => r.class)), f.id).toEqual(
          new Set([f.cls]),
        );
        expect(values, f.id).toEqual([]);
        // Every key typed there masked, no inserted text logged.
        for (const r of recordsAt(records, "Input", at(f))) {
          const p = JSON.parse(r.props) as Record<string, unknown>;
          const where = `${f.id} ${r.type}`;
          if (typeof p.key === "string" && p.key.length === 1) {
            expect(p.key, where).toBe("*");
          }
          if (typeof p.data === "string") {
            for (const ch of f.text) expect(p.data, where).not.toContain(ch);
          }
        }
        expect(text.includes(f.text), f.id).toBe(false);
      }
      expectReplayed(await rr.replay(records), records);
    },
    TIMEOUT,
  );

  it(
    "the control: what is typed into a text field declared public is in the log",
    async () => {
      const records = await rr.record("input-types.html", driveControl);
      // Its values are logged as typed (a DomEffect's value is JSON).
      expect(recordsAt(records, "Scrubbed", at(CONTROL))).toEqual([]);
      expect(valuesAt(records, CONTROL).at(-1)?.value).toBe(
        JSON.stringify(CONTROL.text),
      );
      expect(logText(records)).toContain(CONTROL.text);
    },
    TIMEOUT,
  );
});

describe("falsifier: the shim reading the type as before", () => {
  let rr: RecordReplay;

  beforeAll(async () => {
    rr = await startRecordReplay(addPage, {
      bundleSource: await shimReadingTypesAsBefore(),
    });
  }, TIMEOUT);

  afterAll(async () => {
    await rr?.close();
  });

  it(
    "falsifier: what is typed into fields the browser renders as text reaches the log",
    async () => {
      const text = logText(await rr.record("input-types.html", drive));
      for (const id of [
        "space-checkbox",
        "kelvin-checkbox",
        "lf-number",
        "nul-password",
        "omicron-password",
        "named-password",
      ]) {
        const f = FIELDS.find((x) => x.id === id)!;
        expect(text, id).toContain(f.text);
      }
    },
    TIMEOUT,
  );
});
