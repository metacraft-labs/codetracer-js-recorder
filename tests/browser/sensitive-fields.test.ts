/**
 * Which fields are sensitive, the values remembered for holing, and the
 * registration rules of the page's `ct` API
 * (`packages/runtime-browser/src/sensitive.ts`), in real headless Chromium:
 * the rules read a real document through the platform's own getters, so
 * they are checked against one. The module is bundled as a site's bundler
 * would bundle it and loaded into a page served from a local server.
 *
 * What is pinned, each as the module's documentation states it:
 * - a credential field (any `cc-*` autocomplete token is a card, on an
 *   `input`, a `textarea` or a `select`; a `one-time-code` is a password; a
 *   field whose value is typed or picked and whose `name` or `id` has the
 *   whole word `pin`, `otp`, `ssn` or `cvv`, or a `cc-*` name, is one too,
 *   whatever its type) is sensitive whatever the page declares, and
 *   `ct.public` refuses it;
 * - a credential field that held an entered value (`noteScrubbed`) stays
 *   sensitive once its type or autocomplete no longer makes it one;
 * - a `select`'s value is its selected option's;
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
<select id="exp" autocomplete="cc-exp"><option value="">MM/YY</option><option>07/27</option></select>
<select id="exp-month-public" autocomplete="billing cc-exp-month" data-ct-public><option>07</option></select>
<select id="plain-select"><option>a</option></select>
<input id="num-pin" type="number" name="pin">
<input id="num-otp" type="number" name="otp">
<input id="num-ssn" type="number" name="ssn">
<input id="num-cvv" type="number" name="cvv">
<input id="cvv" type="number">
<input id="num-card" type="number" name="cc-number">
<input id="num-pin-public" type="number" name="user[pinCode]" data-ct-public>
<input id="text-ssn-public" name="ssn_last4" data-ct-public>
<select id="card-type" name="ccType"><option value="">-</option><option>visa</option></select>
<input id="cc-copy" type="email" name="cc" data-ct-public>
<input id="pin-check" type="checkbox" name="pin">
<input id="pinned" type="number" name="pinned">
<input id="shipping" type="number" name="shipping">
<input id="spinner" type="number" name="spinner">
<input id="class-name" type="number" name="classname">
<input id="hotpot" type="number" name="hotpot">
<input id="toggle-pw" type="password" data-ct-public>
<input id="toggle-pw-empty" type="password" data-ct-public>
<input id="toggle-card" autocomplete="cc-number" data-ct-public>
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

  it("a select with a cc-* autocomplete is a card field, which ct.public refuses", async () => {
    expect(await field("exp")).toEqual({
      sensitive: true,
      credentialClass: 2,
      sensitiveClass: 2,
    });
    expect(await makePublic("exp")).toEqual({
      threw: "TypeError",
      sensitive: true,
    });
    // The page's attribute does not make it public either.
    expect((await field("exp-month-public")).sensitive).toBe(true);
    // A select is no free text: with no credential's autocomplete or name
    // it is not sensitive.
    expect(await field("plain-select")).toEqual({
      sensitive: false,
      credentialClass: null,
      sensitiveClass: null,
    });
  });

  it("a field named for a PIN, a one-time password, an SSN, a card's verification value or a cc-* field is a credential, whatever its type", async () => {
    const expected: [string, number][] = [
      ["num-pin", 1],
      ["num-otp", 1],
      ["num-ssn", 1],
      ["num-cvv", 2],
      ["cvv", 2],
      ["num-card", 2],
      ["num-pin-public", 1],
      ["text-ssn-public", 1],
      ["card-type", 2],
    ];
    for (const [id, cls] of expected) {
      expect(await field(id), id).toEqual({
        sensitive: true,
        credentialClass: cls,
        sensitiveClass: cls,
      });
      expect(await makePublic(id), id).toEqual({
        threw: "TypeError",
        sensitive: true,
      });
    }
  });

  it("a credential's name is matched by whole words, and only at a field whose value is typed or picked", async () => {
    for (const id of [
      "pinned",
      "shipping",
      "spinner",
      "class-name",
      "hotpot",
    ]) {
      expect(await field(id), id).toEqual({
        sensitive: false,
        credentialClass: null,
        sensitiveClass: null,
      });
    }
    // A `cc` that no word of a card's autofill field name follows (an
    // e-mail's copy recipients: `name="cc"`, `id="cc-copy"`) names no card:
    // the page's public declaration holds.
    expect(await field("cc-copy")).toEqual({
      sensitive: false,
      credentialClass: null,
      sensitiveClass: null,
    });
    // A check box named `pin` holds no typed value: its name makes it no
    // credential.
    expect((await field("pin-check")).credentialClass).toBeNull();
    const words = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      return [
        "CVVCode",
        "pinCode",
        "user[ssn]",
        "ssn_last4",
        "otp-1",
        "PIN",
        "cc-exp-month",
        "Pinned",
      ].map((n) => m.nameWords(n) as string[]);
    });
    expect(words).toEqual([
      ["cvv", "code"],
      ["pin", "code"],
      ["user", "ssn"],
      ["ssn", "last", "4"],
      ["otp", "1"],
      ["pin"],
      ["cc", "exp", "month"],
      ["pinned"],
    ]);
    const classes = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const names = [
        "pin",
        "user[pinCode]",
        "OTP",
        "otp_code",
        "ssn",
        "CVV2",
        "cc-number",
        "cc_given_name",
        "ccExpMonth",
        "card[cc][csc]",
        "ccType",
        "cc",
        "cc-copy",
        "cc_list",
        "ccEmails",
        "pinned",
        "spinner",
        "shipping",
        "cvvs",
      ];
      return names.map((n) => [n, m.nameCredentialClass(n) ?? null]);
    });
    expect(Object.fromEntries(classes)).toEqual({
      pin: 1,
      "user[pinCode]": 1,
      OTP: 1,
      otp_code: 1,
      ssn: 1,
      CVV2: 2,
      "cc-number": 2,
      cc_given_name: 2,
      ccExpMonth: 2,
      "card[cc][csc]": 2,
      ccType: 2,
      cc: null,
      "cc-copy": null,
      cc_list: null,
      ccEmails: null,
      pinned: null,
      spinner: null,
      shipping: null,
      cvvs: null,
    });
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

describe("credential fields that held an entered value", () => {
  it("stay sensitive once their type or autocomplete stops making them credentials", async () => {
    const out = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const s = m.sensitiveState(window);
      const ct = m.makeCtApi(window, s, () => undefined);
      const pw = document.getElementById("toggle-pw") as HTMLInputElement;
      const card = document.getElementById("toggle-card") as HTMLInputElement;
      pw.value = "hunter22";
      card.value = "4111111111111111";
      // Where the recorder writes (and replay applies) a `Scrubbed` of
      // their values.
      m.noteScrubbed(s, pw);
      m.noteScrubbed(s, card);
      const out: Record<string, unknown> = {};
      // A "show password" toggle; the page's `data-ct-public` then reads
      // as a declaration of a text field.
      pw.type = "text";
      out.shown = m.isSensitive(s, pw);
      // No longer a credential, so `ct.public` does not throw, and does
      // not make it public.
      let threw = false;
      try {
        ct.public(pw);
      } catch {
        threw = true;
      }
      out.publicThrew = threw;
      out.declaredPublic = m.isSensitive(s, pw);
      // Its value is still one to hole wherever the page sends it.
      out.holed = (m.currentSensitiveValues(window, s) as string[]).includes(
        "hunter22",
      );
      pw.type = "number";
      out.number = m.isSensitive(s, pw);
      card.removeAttribute("autocomplete");
      out.card = m.isSensitive(s, card);
      return out;
    });
    expect(out).toEqual({
      shown: true,
      publicThrew: false,
      declaredPublic: true,
      number: true,
      card: true,
      holed: true,
    });
  });

  it("are the only fields a Scrubbed taints", async () => {
    const out = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const s = m.sensitiveState(window);
      // A field that is no credential keeps the page's declaration.
      const plain = document.getElementById("public") as HTMLInputElement;
      m.noteScrubbed(s, plain);
      // Vacuity guard of the test above: without an entered value, the
      // same toggle leaves the page's declaration to decide.
      const empty = document.getElementById(
        "toggle-pw-empty",
      ) as HTMLInputElement;
      empty.type = "text";
      return {
        plain: m.isSensitive(s, plain) as boolean,
        empty: m.isSensitive(s, empty) as boolean,
      };
    });
    expect(out).toEqual({ plain: false, empty: false });
  });
});

describe("select fields", () => {
  it("a select's value is its selected option's, and a sensitive select's is holed", async () => {
    const out = await page.evaluate(() => {
      const m = (globalThis as unknown as Record<string, any>).CtSensitive;
      const s = m.sensitiveState(window);
      const exp = document.getElementById("exp") as HTMLSelectElement;
      const before = m.fieldValue(s, exp) as string;
      exp.value = "07/27";
      return {
        before,
        after: m.fieldValue(s, exp) as string,
        holed: (m.currentSensitiveValues(window, s) as string[]).includes(
          "07/27",
        ),
      };
    });
    expect(out).toEqual({ before: "", after: "07/27", holed: true });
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
