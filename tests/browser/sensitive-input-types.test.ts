/**
 * Which `input` fields are sensitive follows the type the browser renders
 * each one as (`packages/runtime-browser/src/sensitive.ts`), in real
 * headless Chromium.
 * HTML matches the `type` attribute ASCII case-insensitively against its
 * keywords, as written (nothing is trimmed, nothing outside ASCII is
 * folded), and renders anything else as text
 * (https://html.spec.whatwg.org/multipage/input.html#attr-input-type), so a
 * field is classified by the platform's own `type` getter, never by the
 * attribute's text read another way: `type="checkbox "` is a text field
 * that takes what is typed. And an `input` whose `type` the browser does
 * not render as written is sensitive whatever the page declares when what
 * it holds is left open: the attribute is not written as a keyword, or it,
 * the `autocomplete`, the `name` or the `id` names a secret.
 *
 * What is pinned:
 * - for each type value, the browser's own rendering of it (read from the
 *   platform) and the module's decision, with nothing declared, with
 *   `data-ct-public` and after `ct.public`, against a table written from
 *   the rules above;
 * - the decision follows every change of the type after load, both ways;
 * - HTML's rule itself (`inputTypeOf`, the module's reading where the
 *   platform's getter is missing), which must agree with the browser;
 * - falsifiers: the module built with the type read as it was before (the
 *   attribute trimmed and lowercased by JavaScript's Unicode case mapping,
 *   no rule for types the browser does not render as written), and built
 *   without that rule alone, each classify a field the table says is
 *   sensitive as not, which the table must keep catching.
 *
 * The end-to-end counterpart, a recorded session whose log must hold none
 * of what was typed into such fields, is
 * `tests/boundary/sensitive-input-types.test.ts`.
 *
 * Mocks: none. Needs the dev shell's Chromium and playwright-core
 * (`PLAYWRIGHT_CORE_PATH`, `PLAYWRIGHT_BROWSERS_PATH`); without them the
 * test fails, naming the shell, rather than skip.
 */

import * as fs from "node:fs";
import * as path from "node:path";

import type * as esbuild from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  type Browser,
  type Page,
  REPO_ROOT,
  loadPlaywright,
} from "../boundary/harness.js";
import {
  KELVIN,
  LF,
  type Mutation,
  NUL,
  OMICRON,
  TYPE_READ_AS_BEFORE,
  WITHOUT_AMBIGUITY_RULE,
  applyMutations,
} from "./input-type-mutations.js";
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

/** One `type` value and what the rules say of a field that has it. */
interface TypeCase {
  /** What the case is, for the failure message. */
  what: string;
  /** The `type` attribute, `null` for none. */
  type: string | null;
  /** The field's other attributes. */
  attrs?: Record<string, string>;
  /** The type the browser renders the field as (HTML's rule). */
  rendered: string;
  /** Whether the field is sensitive when the page declares nothing. */
  sensitive: boolean;
  /**
   * Whether it is sensitive whatever the page declares: `data-ct-public`
   * is ignored and `ct.public` throws.
   */
  always: boolean;
}

/** The type values: each as the browser renders it, and the decision. */
const CASES: TypeCase[] = [
  // Rendered as a password field: a credential.
  {
    what: "password",
    type: "password",
    rendered: "password",
    sensitive: true,
    always: true,
  },
  {
    what: "PASSWORD in upper case",
    type: "PASSWORD",
    rendered: "password",
    sensitive: true,
    always: true,
  },
  {
    what: "PassWord in mixed case",
    type: "PassWord",
    rendered: "password",
    sensitive: true,
    always: true,
  },
  // Rendered as text, written other than as a keyword: left open.
  {
    what: "password after a space",
    type: " password",
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "password before a space",
    type: "password ",
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "password with a NUL inside",
    type: `pass${NUL}word`,
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "password with a Greek omicron",
    type: `passw${OMICRON}rd`,
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "checkbox before a space",
    type: "checkbox ",
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "number after a space",
    type: " number",
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "number before a line feed",
    type: `number${LF}`,
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "checkbox with a Kelvin sign",
    type: `chec${KELVIN}box`,
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "week with a Kelvin sign",
    type: `wee${KELVIN}`,
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "email before a space",
    type: "email ",
    rendered: "text",
    sensitive: true,
    always: true,
  },
  // An unknown keyword: text, public when declared so, unless a secret is
  // named.
  {
    what: "an unknown type",
    type: "pin",
    rendered: "text",
    sensitive: true,
    always: false,
  },
  {
    what: "an unknown type naming a secret",
    type: "secret",
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "an unknown type on a field named as a password",
    type: "pin",
    attrs: { name: "account_password" },
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "an unknown type on a field whose id names a token",
    type: "code",
    attrs: { id: "resetToken" },
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "an unknown type with an autocomplete naming a secret",
    type: "pin",
    attrs: { autocomplete: "secret-code" },
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "an unknown type with a card autocomplete",
    type: "pin",
    attrs: { autocomplete: "cc-number" },
    rendered: "text",
    sensitive: true,
    always: true,
  },
  // A credential by its autocomplete, whatever its type.
  {
    what: "a text field with autocomplete current-password",
    type: "text",
    attrs: { autocomplete: "current-password" },
    rendered: "text",
    sensitive: true,
    always: true,
  },
  {
    what: "a text field with autocomplete cc-number",
    type: "text",
    attrs: { autocomplete: "cc-number" },
    rendered: "text",
    sensitive: true,
    always: true,
  },
  // Rendered as written: free text is public when declared so.
  {
    what: "text",
    type: "text",
    rendered: "text",
    sensitive: true,
    always: false,
  },
  {
    what: "TEXT in upper case",
    type: "TEXT",
    rendered: "text",
    sensitive: true,
    always: false,
  },
  {
    what: "no type",
    type: null,
    rendered: "text",
    sensitive: true,
    always: false,
  },
  {
    what: "an empty type",
    type: "",
    rendered: "text",
    sensitive: true,
    always: false,
  },
  {
    what: "EMAIL in upper case",
    type: "EMAIL",
    rendered: "email",
    sensitive: true,
    always: false,
  },
  // Rendered as written and not text: not sensitive.
  {
    what: "checkbox",
    type: "checkbox",
    rendered: "checkbox",
    sensitive: false,
    always: false,
  },
  {
    what: "NUMBER in upper case",
    type: "NUMBER",
    rendered: "number",
    sensitive: false,
    always: false,
  },
  {
    what: "hidden",
    type: "hidden",
    rendered: "hidden",
    sensitive: false,
    always: false,
  },
  {
    what: "Datetime-Local in mixed case",
    type: "Datetime-Local",
    rendered: "datetime-local",
    sensitive: false,
    always: false,
  },
];

/** What the page shows of one case. */
interface Observed {
  what: string;
  /** The browser's own `type` getter, read from the platform. */
  rendered: string;
  sensitive: boolean;
  withPublicAttribute: boolean;
  afterPublicCall: boolean;
  publicThrew: boolean;
}

/** What the rules say the page shows of `c`. */
function expected(c: TypeCase): Observed {
  return {
    what: c.what,
    rendered: c.rendered,
    sensitive: c.sensitive,
    withPublicAttribute: c.always,
    afterPublicCall: c.always,
    publicThrew: c.always,
  };
}

/**
 * Each case on `page` (whose script is a bundle of `sensitive.ts`): three
 * fields with its attributes, one left alone, one carrying
 * `data-ct-public`, one passed to `ct.public`, each made with
 * `setAttribute`, which keeps every value as written.
 */
function classify(page: Page, cases: TypeCase[]): Promise<Observed[]> {
  return page.evaluate((list: TypeCase[]) => {
    const m = (globalThis as unknown as Record<string, any>).CtSensitive;
    const s = m.sensitiveState(window);
    const ct = m.makeCtApi(window, s, () => undefined);
    const typeOf = Object.getOwnPropertyDescriptor(
      HTMLInputElement.prototype,
      "type",
    )!.get!;
    const make = (c: TypeCase, declaredPublic: boolean): HTMLInputElement => {
      const el = document.createElement("input");
      if (c.type !== null) el.setAttribute("type", c.type);
      for (const [k, v] of Object.entries(c.attrs ?? {})) {
        el.setAttribute(k, v);
      }
      if (declaredPublic) el.setAttribute("data-ct-public", "");
      document.body.append(el);
      return el;
    };
    return list.map((c) => {
      const plain = make(c, false);
      const declared = make(c, true);
      const called = make(c, false);
      let publicThrew = false;
      try {
        ct.public(called);
      } catch {
        publicThrew = true;
      }
      return {
        what: c.what,
        rendered: typeOf.call(plain) as string,
        sensitive: m.isSensitive(s, plain) as boolean,
        withPublicAttribute: m.isSensitive(s, declared) as boolean,
        afterPublicCall: m.isSensitive(s, called) as boolean,
        publicThrew,
      };
    });
  }, cases);
}

/** A page that loads the bundle served at `/sensitive.js`. */
const PAGE = `<!doctype html>
<meta charset="utf-8">
<title>sensitive input types</title>
<script src="/sensitive.js"></script>
<body>
</body>
`;

/** `bundle` served next to {@link PAGE}. */
function serve(bundle: string): Promise<PageServer> {
  return servePages({
    "/": { contentType: "text/html; charset=utf-8", body: PAGE },
    "/sensitive.js": {
      contentType: "text/javascript; charset=utf-8",
      body: bundle,
    },
  });
}

/**
 * `sensitive.ts` bundled with `mutations` applied to its source (a
 * falsifier; `applyMutations` fails the bundle on a mutation that finds
 * nothing).
 */
function bundleMutated(mutations: Mutation[]): Promise<string> {
  const plugin: esbuild.Plugin = {
    name: "mutate-sensitive",
    setup(build) {
      build.onLoad({ filter: /sensitive.ts$/ }, (args) => {
        if (path.resolve(args.path) !== SENSITIVE_SRC) return undefined;
        const src = fs.readFileSync(args.path, "utf8");
        return {
          contents: applyMutations(src, mutations, args.path),
          loader: "ts",
        };
      });
    },
  };
  return bundleAsGlobal(SENSITIVE_SRC, GLOBAL, [plugin]);
}

let browser: Browser;

beforeAll(async () => {
  browser = await loadPlaywright().chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

/** Open `server`'s page in a new context, run `f` on it, close it. */
async function onPage<T>(
  server: PageServer,
  f: (page: Page) => Promise<T>,
): Promise<T> {
  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    await page.goto(`${server.origin}/`);
    return await f(page);
  } finally {
    await context.close();
  }
}

/** `f` on a page that loads `bundle`; the server is closed after. */
async function withBundle<T>(
  bundle: string,
  f: (page: Page) => Promise<T>,
): Promise<T> {
  const server = await serve(bundle);
  try {
    return await onPage(server, f);
  } finally {
    await server.close();
  }
}

describe("an input's type, as the browser renders it", () => {
  let shipped: string;

  beforeAll(async () => {
    shipped = await bundleAsGlobal(SENSITIVE_SRC, GLOBAL);
  });

  it("each type value is classified as the browser renders it, ambiguous ones as sensitive whatever is declared", async () => {
    const got = await withBundle(shipped, (page) => classify(page, CASES));
    expect(got).toEqual(CASES.map(expected));
  });

  it("the decision follows each change of the type after load", async () => {
    const steps = await withBundle(shipped, (page) =>
      page.evaluate(() => {
        const m = (globalThis as unknown as Record<string, any>).CtSensitive;
        const s = m.sensitiveState(window);
        const typeOf = Object.getOwnPropertyDescriptor(
          HTMLInputElement.prototype,
          "type",
        )!.get!;
        const el = document.createElement("input");
        el.setAttribute("type", "text");
        el.setAttribute("data-ct-public", "");
        document.body.append(el);
        const out: [string, string, boolean][] = [];
        const look = (what: string) =>
          out.push([what, typeOf.call(el) as string, m.isSensitive(s, el)]);
        look("a text field declared public");
        el.type = "password";
        look("made a password field by its type property");
        el.setAttribute("type", "text");
        look("made a text field again");
        el.setAttribute("type", "PASSWORD");
        look("given the type PASSWORD");
        el.setAttribute("type", "checkbox");
        look("made a checkbox");
        el.removeAttribute("data-ct-public");
        look("no longer declared public");
        el.setAttribute("type", "checkbox ");
        look("given the type 'checkbox '");
        el.setAttribute("data-ct-public", "");
        look("declared public again");
        el.removeAttribute("type");
        look("its type removed");
        return out;
      }),
    );
    expect(steps).toEqual([
      ["a text field declared public", "text", false],
      ["made a password field by its type property", "password", true],
      ["made a text field again", "text", false],
      ["given the type PASSWORD", "password", true],
      ["made a checkbox", "checkbox", false],
      ["no longer declared public", "checkbox", false],
      // Rendered as text, written other than as a keyword.
      ["given the type 'checkbox '", "text", true],
      ["declared public again", "text", true],
      ["its type removed", "text", false],
    ]);
  });

  it("HTML's rule on the attribute (inputTypeOf) agrees with the browser", async () => {
    // Imported here, not above: the other cases still run where the module
    // has no such export.
    const { inputTypeOf } =
      (await import("../../packages/runtime-browser/src/sensitive.js")) as {
        inputTypeOf: (value: string | null) => string;
      };
    // The browser's rendering of each case is pinned by the first test.
    for (const c of CASES) expect(inputTypeOf(c.type), c.what).toBe(c.rendered);
    expect(inputTypeOf("frobnicate")).toBe("text");
    expect(inputTypeOf("CHECKBOX")).toBe("checkbox");
    expect(inputTypeOf("week")).toBe("week");
  });
});

describe("falsifiers: the table catches each rule taken out", () => {
  /** The cases on a page that loads `sensitive.ts` with `mutations`. */
  async function classifyMutated(
    mutations: Mutation[],
  ): Promise<Map<string, Observed>> {
    const bundle = await bundleMutated(mutations);
    const got = await withBundle(bundle, (page) => classify(page, CASES));
    return new Map(got.map((o) => [o.what, o]));
  }

  it("falsifier: the type read as before leaves fields the browser renders as text not sensitive", async () => {
    const got = await classifyMutated(TYPE_READ_AS_BEFORE);
    // The browser renders each as a text field; the mutated module takes
    // it for the trimmed or case-mapped keyword, which is no free text.
    for (const what of [
      "checkbox before a space",
      "number after a space",
      "number before a line feed",
      "checkbox with a Kelvin sign",
      "week with a Kelvin sign",
    ]) {
      expect(got.get(what)?.rendered, what).toBe("text");
      expect(got.get(what)?.sensitive, what).toBe(false);
    }
    expect([...got.values()]).not.toEqual(CASES.map(expected));
  });

  it("falsifier: without the rule for types not rendered as written, a declaration makes such a field public", async () => {
    const got = await classifyMutated(WITHOUT_AMBIGUITY_RULE);
    for (const what of [
      "password with a NUL inside",
      "password with a Greek omicron",
      "checkbox before a space",
      "an unknown type on a field named as a password",
    ]) {
      // Still sensitive with nothing declared (it is rendered as text)...
      expect(got.get(what)?.sensitive, what).toBe(true);
      // ...but public as soon as the page says so.
      expect(got.get(what)?.withPublicAttribute, what).toBe(false);
      expect(got.get(what)?.publicThrew, what).toBe(false);
    }
  });
});
