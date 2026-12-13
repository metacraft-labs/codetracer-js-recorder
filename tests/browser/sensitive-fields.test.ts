/**
 * Which fields are sensitive, the values remembered for holing, and the
 * registration rules of the page's `ct` API
 * (`packages/runtime-browser/src/sensitive.ts`), in real headless Chromium:
 * the rules read a real document through the platform's own getters, so
 * they are checked against one. The module is bundled as a site's bundler
 * would bundle it and loaded into a page served from a local server.
 *
 * What is pinned, each as the module's documentation states it:
 * - a credential field (any `cc-*` autocomplete token is a card, a
 *   `one-time-code` is a password) is sensitive whatever the page declares,
 *   and `ct.public` refuses it;
 * - `data-ct-sensitive` wins over `data-ct-public`;
 * - an `input` whose `type` HTML does not define is in the Text state, so
 *   it is free text and sensitive;
 * - a remembered value is held from four UTF-16 code units on;
 * - `ct.mark` takes a name of at most 256 characters and data whose JSON is
 *   at most 4096; a declassifier id registers once.
 *
 * Mocks: none. Needs the dev shell's Chromium and playwright-core
 * (`PLAYWRIGHT_CORE_PATH`, `PLAYWRIGHT_BROWSERS_PATH`); without them the
 * test fails, naming the shell, rather than skip.
 */

import * as path from "node:path";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from "vitest";

import {
  type Browser,
  type BrowserContext,
  type Page,
  REPO_ROOT,
  loadPlaywright,
} from "../boundary/harness.js";
import { type PageServer, bundleAsGlobal, servePages } from "./served-page.js";

const SENSITIVE_SRC = path.join(
  REPO_ROOT,
  "packages",
  "runtime-browser",
  "src",
  "sensitive.ts",
);

/** The global the page's bundle of `sensitive.ts` is exposed as. */
const GLOBAL = "CtSensitive";

/** The fields under test, each named by its `id`. */
const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>sensitive fields</title>
<script src="/sensitive.js"></script>
<body>
<input id="plain">
<input id="card" autocomplete="cc-number">
<input id="card-exp" autocomplete="billing cc-exp">
<input id="card-public" autocomplete="cc-number" data-ct-public>
<textarea id="card-notes" autocomplete="cc-name"></textarea>
<input id="otp" autocomplete="one-time-code">
<input id="otp-public" autocomplete="one-time-code" data-ct-public>
<input id="both" data-ct-sensitive data-ct-public>
<div id="both-div" data-ct-sensitive data-ct-public></div>
<input id="public" data-ct-public>
<input id="unknown-type" type="frobnicate">
<input id="unknown-type-spaced" type=" Frobnicate ">
<input id="number" type="number">
<input id="checkbox" type="checkbox">
</body>
`;

/** What the page's `ct` API calls and the classification of each field show. */
interface FieldView {
  sensitive: boolean;
  credentialClass: number | null;
  sensitiveClass: number | null;
}

let browser: Browser;
let server: PageServer;
let context: BrowserContext | undefined;
let page: Page;

beforeAll(async () => {
  const bundle = await bundleAsGlobal(SENSITIVE_SRC, GLOBAL);
  server = await servePages({
    "/": { contentType: "text/html; charset=utf-8", body: PAGE },
    "/sensitive.js": {
      contentType: "text/javascript; charset=utf-8",
      body: bundle,
    },
  });
  browser = await loadPlaywright().chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
  await server?.close();
});

beforeEach(async () => {
  // A new page each time: the state lives on the window, so every test
  // starts from none.
  context = await browser.newContext();
  page = await context.newPage();
  await page.goto(`${server.origin}/`);
});

afterEach(async () => {
  await context?.close();
  context = undefined;
});

/** How the module classifies the field with `id`, on a fresh state. */
function field(id: string): Promise<FieldView> {
  return page.evaluate((fieldId: string) => {
    const m = (globalThis as unknown as Record<string, any>).CtSensitive;
    const s = m.sensitiveState(window);
    const el = document.getElementById(fieldId);
    if (el === null) throw new Error(`no field ${fieldId}`);
    return {
      sensitive: m.isSensitive(s, el) as boolean,
      credentialClass: (m.credentialClass(s, el) ?? null) as number | null,
      sensitiveClass: m.isSensitive(s, el)
        ? (m.sensitiveClass(s, el) as number)
        : null,
    };
  }, id);
}

/** What `ct.public(el)` does to the field with `id`: throws, or not. */
function makePublic(
  id: string,
): Promise<{ threw: string | null; sensitive: boolean }> {
  return page.evaluate((fieldId: string) => {
    const m = (globalThis as unknown as Record<string, any>).CtSensitive;
    const s = m.sensitiveState(window);
    const ct = m.makeCtApi(window, s, () => undefined);
    const el = document.getElementById(fieldId);
    let threw: string | null = null;
    try {
      ct.public(el);
    } catch (e) {
      threw = (e as Error).name;
    }
    return { threw, sensitive: ct.isSensitive(el) as boolean };
  }, id);
}

describe("credential fields", () => {
  it("any cc-* autocomplete token makes a card field, which ct.public refuses", async () => {
    for (const id of ["card", "card-exp", "card-notes"]) {
      expect(await field(id), id).toEqual({
        sensitive: true,
        credentialClass: 2,
        sensitiveClass: 2,
      });
      expect(await makePublic(id), id).toEqual({
        threw: "TypeError",
        sensitive: true,
      });
    }
    // The page's attribute does not make a credential public either.
    expect((await field("card-public")).sensitive).toBe(true);
  });

  it("a one-time code is a password-class credential, which ct.public refuses", async () => {
    expect(await field("otp")).toEqual({
      sensitive: true,
      credentialClass: 1,
      sensitiveClass: 1,
    });
    expect(await makePublic("otp")).toEqual({
      threw: "TypeError",
      sensitive: true,
    });
    expect((await field("otp-public")).sensitive).toBe(true);
  });

  it("a free-text field that is no credential can be made public", async () => {
    expect(await field("plain")).toEqual({
      sensitive: true,
      credentialClass: null,
      sensitiveClass: 4,
    });
    expect(await makePublic("plain")).toEqual({
      threw: null,
      sensitive: false,
    });
  });
});

describe("the page's declarations", () => {
  it("data-ct-sensitive wins over data-ct-public", async () => {
    expect((await field("both")).sensitive).toBe(true);
    expect((await field("both-div")).sensitive).toBe(true);
    // Each attribute alone does what it says.
    expect((await field("public")).sensitive).toBe(false);
  });
});

describe("free-text inputs", () => {
  it("an input of a type HTML does not define is free text, so sensitive", async () => {
    expect((await field("unknown-type")).sensitive).toBe(true);
    expect((await field("unknown-type-spaced")).sensitive).toBe(true);
    // The types HTML defines that are not text are not.
    expect((await field("number")).sensitive).toBe(false);
    expect((await field("checkbox")).sensitive).toBe(false);
  });
});

describe("rememberSensitive", () => {
  it("remembers a value of four UTF-16 code units, not one of three", async () => {
    const values = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const s = m.sensitiveState(window);
      m.rememberSensitive(s, "abc");
      m.rememberSensitive(s, "wxyz");
      m.rememberSensitive(s, "wxyz");
      m.rememberSensitive(s, "longer value");
      return m.currentSensitiveValues(window, s) as string[];
    });
    // Longest first, each once; the fields of the page are all empty.
    expect(values).toEqual(["longer value", "wxyz"]);
  });
});

describe("the ct API's registration rules", () => {
  it("ct.mark takes a name of at most 256 characters and data of at most 4096", async () => {
    const out = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const marks: [string, number][] = [];
      const ct = m.makeCtApi(
        window,
        m.sensitiveState(window),
        () => undefined,
        (name: string, data: string) => marks.push([name, data.length]),
      );
      const tries: [string, () => void][] = [
        ["name 256", () => ct.mark("n".repeat(256))],
        ["name 257", () => ct.mark("n".repeat(257))],
        ["name empty", () => ct.mark("")],
        // A string's JSON is its text and two quotes.
        ["data 4096", () => ct.mark("d", "x".repeat(4094))],
        ["data 4097", () => ct.mark("d", "x".repeat(4095))],
      ];
      const threw: Record<string, string | null> = {};
      for (const [what, f] of tries) {
        try {
          f();
          threw[what] = null;
        } catch (e) {
          threw[what] = (e as Error).name;
        }
      }
      return { threw, marks };
    });
    expect(out.threw).toEqual({
      "name 256": null,
      "name 257": "TypeError",
      "name empty": "TypeError",
      "data 4096": null,
      "data 4097": "TypeError",
    });
    expect(out.marks).toEqual([
      ["n".repeat(256), "null".length],
      ["d", 4096],
    ]);
  });

  it("a declassifier id registers once, and an anonymous function needs one", async () => {
    const out = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const calls: string[] = [];
      const ct = m.makeCtApi(
        window,
        m.sensitiveState(window),
        (
          id: string,
          fn: (...a: unknown[]) => unknown,
          self: unknown,
          args: unknown[],
        ) => {
          calls.push(id);
          return fn.apply(self, args);
        },
      );
      const attempt = (f: () => unknown): string | null => {
        try {
          f();
          return null;
        } catch (e) {
          return (e as Error).name;
        }
      };
      const length = ct.declassify((s: string) => s.length, { id: "length" });
      const first = attempt(() => ct.declassify((s: string) => s, { id: "x" }));
      const again = attempt(() => ct.declassify((s: string) => s, { id: "x" }));
      const byName = attempt(() =>
        ct.declassify(function initial(s: string) {
          return s.charAt(0);
        }),
      );
      const nameTaken = attempt(() =>
        ct.declassify(function initial(s: string) {
          return s;
        }),
      );
      const anonymous = attempt(() => ct.declassify((s: string) => s));
      return {
        first,
        again,
        byName,
        nameTaken,
        anonymous,
        result: length("secret") as number,
        calls,
      };
    });
    expect(out).toEqual({
      first: null,
      again: "TypeError",
      byName: null,
      nameTaken: "TypeError",
      anonymous: "TypeError",
      result: 6,
      calls: ["length"],
    });
  });
});
