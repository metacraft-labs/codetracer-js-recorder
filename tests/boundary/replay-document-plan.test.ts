/**
 * What the replay runner decides about a replayed document before the page
 * loads (`packages/boundary-replay/src/gates.ts`): which external scripts
 * the parser will request (`parserScriptUrls`), what a log asks the runner
 * to hold of the document's loading (`documentPlan`), how a held request is
 * let go (`HeldResources`), and the documents the gates are never put into
 * (`insertGates`).
 *
 * `gates.test.ts` holds the gated documents to the trees real Chromium
 * builds, and `replay-resources.test.ts` and `replay-script-start.test.ts`
 * replay sessions through these decisions. These are the decisions
 * themselves, without a browser, at the inputs those sessions do not reach.
 */

import { describe, expect, it } from "vitest";

import type { BoundaryRecord } from "../../packages/boundary-format/src/index.js";
import { bootstrapPosition } from "../../packages/boundary-shim/src/index.js";
import {
  DCL_GATE,
  documentPlan,
  HeldResources,
  insertGates,
  LOAD_GATE,
  PARSER_GATE,
  parserScriptUrls,
} from "../../packages/boundary-replay/src/gates.js";

const PAGE = "https://site.test/app/index.html";

describe("the scripts the parser of a replayed document requests", () => {
  it("reads_attribute_names_in_any_case", () => {
    // HTML attribute names are case-insensitive: SRC is src, HREF is href.
    const html = `<BASE HREF="/lib/"><SCRIPT SRC="a.js"></SCRIPT><script Src=b.js></script>`;
    expect(parserScriptUrls(html, PAGE)).toEqual([
      "https://site.test/lib/a.js",
      "https://site.test/lib/b.js",
    ]);
  });

  it("decodes_the_character_references_of_a_url", () => {
    const html = [
      // Hexadecimal, in either case, and decimal: "/" each time.
      `<script src="&#x2F;hex.js"></script>`,
      `<script src="&#X2f;upper.js"></script>`,
      `<script src="&#47;decimal.js"></script>`,
      `<script src="q.js?a=1&amp;b=2"></script>`,
    ].join("");
    expect(parserScriptUrls(html, PAGE)).toEqual([
      "https://site.test/hex.js",
      "https://site.test/upper.js",
      "https://site.test/decimal.js",
      "https://site.test/app/q.js?a=1&b=2",
    ]);
  });

  it("resolves_against_the_first_base_with_an_href", () => {
    // The document's base URL is the first <base> that has an href
    // (https://html.spec.whatwg.org/multipage/semantics.html#frozen-base-url):
    // a <base target> before it sets none, and a later <base href> changes
    // nothing.
    const html = `<base target="_blank"><base href="/one/"><base href="/two/"><script src="a.js"></script>`;
    expect(parserScriptUrls(html, PAGE)).toEqual([
      "https://site.test/one/a.js",
    ]);
    // Without any href, the document's own URL.
    expect(
      parserScriptUrls(`<base target=x><script src="a.js"></script>`, PAGE),
    ).toEqual(["https://site.test/app/a.js"]);
  });
});

describe("the documents gates never go into", () => {
  const all = { parser: true, domContentLoaded: true, load: true };

  it("leaves_a_frameset_document_as_it_is", () => {
    const html = `<!doctype html><html><head><title>t</title></head><frameset><frame src="a.html"></frameset></html>`;
    expect(insertGates(html, all)).toEqual({
      html,
      parserGates: 0,
      skipped: "a frameset document has no body for the gates",
    });
  });

  it("puts_no_gate_before_the_first_newline_of_a_pre_or_a_listing", () => {
    // The parser drops a newline right after `<pre>` or `<listing>` only
    // when it is the next token: a gate there would keep it in the text.
    for (const tag of ["pre", "listing"]) {
      const html = `<!doctype html><html><head><title>t</title></head><body><${tag}>\nx</${tag}></body></html>`;
      const gated = insertGates(html, {
        parser: true,
        domContentLoaded: false,
        load: false,
      });
      expect(gated.parserGates).toBeGreaterThan(0);
      expect(gated.html).toContain(`<${tag}>\nx`);
      expect(gated.html.split(PARSER_GATE).join("")).toBe(html);
    }
  });

  it("gates_a_column_group_only_where_a_script_would_not_end_it", () => {
    // A `<script>` in a column group ends the group ("in column group",
    // anything else), so no gate goes before what is still in it: a
    // `<col>`, or a `<template>`
    // (https://html.spec.whatwg.org/multipage/parsing.html#parsing-main-incolgroup).
    // At the end of the document the group ends anyway, so one goes there.
    const head = `<!doctype html><html><head><title>t</title></head><body><table>`;
    const gates = { parser: true, domContentLoaded: false, load: false };
    const ending = `${head}<colgroup><col>`;
    const ended = insertGates(ending, gates);
    expect(ended.html.endsWith(`<col>${PARSER_GATE}`)).toBe(true);
    expect(ended.html.split(PARSER_GATE).join("")).toBe(ending);
    const templated = `${head}<colgroup><template><col></template><col></colgroup><tr><td>x</td></tr></table></body></html>`;
    const gated = insertGates(templated, gates);
    expect(gated.html).toContain("<colgroup><template>");
    expect(gated.html.split(PARSER_GATE).join("")).toBe(templated);
  });

  it("puts_no_gate_after_plaintext", () => {
    const tail = `<plaintext><p>not a tag</p>`;
    const html = `<!doctype html><title>t</title><p>a</p>${tail}`;
    const gated = insertGates(html, all);
    expect(gated.skipped).toBe(
      "<plaintext> makes the rest of the document text",
    );
    // The gates before it, and none in the text it makes of the rest: not
    // even the event gates, which would be text too.
    expect(gated.parserGates).toBeGreaterThan(0);
    expect(gated.html.split(PARSER_GATE).length - 1).toBe(gated.parserGates);
    expect(gated.html.endsWith(tail)).toBe(true);
    expect(gated.html.slice(0, -tail.length)).toContain(PARSER_GATE);
    expect(gated.html).not.toContain(DCL_GATE);
    expect(gated.html).not.toContain(LOAD_GATE);
  });
});

describe("the level-0 stand-in for the record bootstrap", () => {
  const html = `<!doctype html><html><head><title>t</title></head><body><p>x</p></body></html>`;
  // The start of the head, where the record bootstrap stood.
  const at = html.indexOf("<title>");

  it("is_one_gate_where_a_parser_gate_already_is", () => {
    const gates = { parser: true, domContentLoaded: false, load: false };
    const plain = insertGates(html, gates);
    // A parser gate goes at the start of the head anyway.
    expect(plain.html).toContain(`<head>${PARSER_GATE}<title>`);
    expect(insertGates(html, { ...gates, bootstrapAt: at })).toEqual(plain);
  });

  it("has_the_encoding_declaration_copy_before_it_and_nowhere_else", () => {
    const copy = `<meta charset="utf-8">`;
    const gated = insertGates(html, {
      parser: true,
      domContentLoaded: true,
      load: true,
      bootstrapAt: at,
      declarationCopy: copy,
    });
    expect(gated.html.split(copy).length - 1).toBe(1);
    expect(gated.html).toContain(`<head>${copy}${PARSER_GATE}<title>`);
    // The other gates are where they are without the copy.
    expect(gated.html.replace(copy, "")).toBe(
      insertGates(html, {
        parser: true,
        domContentLoaded: true,
        load: true,
        bootstrapAt: at,
      }).html,
    );
  });

  it("goes_in_document_order_where_no_parser_gate_goes", () => {
    // A second `<head>` tag (a templating slip) right after the first: no
    // parser gate goes before a `<head>` start tag, but the bootstrap stood
    // there, after the first one, so the stand-in does, ahead of the parser
    // gates that follow it.
    const doubled = `<!doctype html><head><head><title>t</title></head><body><p>x</p></body>`;
    const bootstrapAt = bootstrapPosition(doubled);
    expect(bootstrapAt).toBe(doubled.indexOf("<head>") + "<head>".length);
    const gates = { parser: true, domContentLoaded: false, load: false };
    const plain = insertGates(doubled, gates);
    expect(plain.html).not.toContain(`<head>${PARSER_GATE}<head>`);
    const gated = insertGates(doubled, { ...gates, bootstrapAt });
    // The parser gates, and one more: the stand-in.
    expect(gated.parserGates).toBe(plain.parserGates + 1);
    expect(gated.html.split(PARSER_GATE).length - 1).toBe(gated.parserGates);
    // Each gate between the document's own tokens, the document unchanged.
    expect(gated.html.split(PARSER_GATE).join("")).toBe(doubled);
    expect(
      gated.html.replace(`<head>${PARSER_GATE}<head>`, "<head><head>"),
    ).toBe(plain.html);
  });
});

/** A record of the document's loading; `documentPlan` reads no `seq`. */
const loading = (phase: number): BoundaryRecord =>
  ({
    record: "Loading",
    seq: 1n,
    phase,
    elements: 1,
    scripts: 0,
    text: 0,
  }) as BoundaryRecord;
const docTask = (kind: number, src: string, event = ""): BoundaryRecord =>
  ({
    record: "DocTask",
    seq: 1n,
    kind,
    src,
    target: kind === 5 ? "path:#x" : "",
    event,
  }) as BoundaryRecord;

describe("what a log asks the runner to hold", () => {
  it("holds_nothing_for_a_log_without_the_document_s_tasks", () => {
    const plan = documentPlan([]);
    expect(plan.holds).toBe(false);
    expect(plan.gates).toEqual({
      parser: false,
      domContentLoaded: false,
      load: false,
    });
    expect(plan.takeScript("https://site.test/a.js")).toBe(false);
    expect(plan.takeResource("https://site.test/a.png")).toBe(false);
  });

  it("asks_for_parser_gates_only_where_a_task_ran_while_the_document_parsed", () => {
    // Loading phases 2 (parsed) and 3 (DOMContentLoaded dispatched) are
    // after the parser: there is nothing of it to hold.
    const after = documentPlan([loading(2), loading(3)]);
    expect(after.gates.parser).toBe(false);
    expect(after.holds).toBe(false);
    const parsing = documentPlan([loading(2), loading(1)]);
    expect(parsing.gates.parser).toBe(true);
    expect(parsing.holds).toBe(true);
  });

  it("asks_for_each_event_gate_its_doc_task_has", () => {
    expect(documentPlan([docTask(2, "")]).gates).toEqual({
      parser: false,
      domContentLoaded: true,
      load: false,
    });
    expect(documentPlan([docTask(3, "")]).gates).toEqual({
      parser: false,
      domContentLoaded: false,
      load: true,
    });
  });

  it("holds_a_script_as_many_times_as_the_log_has_it_run", () => {
    const a = "https://site.test/a.js";
    const m = "https://site.test/m.mjs";
    // `a` ran twice; the module `m` ran once and wrote no record while it
    // ran, so the log has it where it settled (DocTask 4).
    const plan = documentPlan([docTask(1, a), docTask(4, m), docTask(1, a)]);
    expect(plan.holds).toBe(true);
    expect([
      plan.takeScript(a),
      plan.takeScript(a),
      plan.takeScript(a),
    ]).toEqual([true, true, false]);
    expect([plan.takeScript(m), plan.takeScript(m)]).toEqual([true, false]);
    // A script the log does not have runs as it arrives.
    expect(plan.takeScript("https://site.test/other.js")).toBe(false);
    // A script is not a resource.
    expect(plan.takeResource(a)).toBe(false);
  });

  it("holds_a_resource_as_many_times_as_the_log_has_its_events", () => {
    const img = "https://site.test/i.png";
    const plan = documentPlan([
      docTask(5, img, "load"),
      // A media element's event: replay dispatches it from the log, and
      // holds no request for it.
      docTask(5, "", "play"),
      docTask(5, img, "error"),
    ]);
    expect(plan.holds).toBe(true);
    expect([
      plan.takeResource(img),
      plan.takeResource(img),
      plan.takeResource(img),
    ]).toEqual([true, true, false]);
    expect(plan.takeResource("")).toBe(false);
    expect(plan.takeScript(img)).toBe(false);
    // Media events alone hold nothing.
    expect(documentPlan([docTask(5, "", "play")]).holds).toBe(false);
  });

  it("names_a_request_by_the_logged_url_it_matches", () => {
    const logged = "https://site.test/a.js?token=<scrubbed>";
    const plan = documentPlan([docTask(1, logged)]);
    const actual = "https://site.test/a.js?token=abc";
    expect(plan.loggedUrl(actual)).toBe(logged);
    expect(plan.takeScript(plan.loggedUrl(actual))).toBe(true);
    // A URL the log does not hold is its own name.
    expect(plan.loggedUrl("https://site.test/b.js")).toBe(
      "https://site.test/b.js",
    );
  });
});

/** Let every pending promise reaction run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("the runner's held requests", () => {
  it("lets_every_request_held_under_a_key_go_at_once", async () => {
    const held = new HeldResources();
    const done: string[] = [];
    // A script's preload and its element's request are one execution.
    void held.hold("script:a").then(() => done.push("preload"));
    void held.hold("script:a").then(() => done.push("element"));
    void held.hold("script:b").then(() => done.push("b"));
    await settle();
    expect(done).toEqual([]);
    held.open("script:a");
    await settle();
    expect(done).toEqual(["preload", "element"]);
    // A request that comes after the key was let go waits for the next.
    void held.hold("script:a").then(() => done.push("next"));
    await settle();
    expect(done).toEqual(["preload", "element"]);
    held.open("script:a");
    await settle();
    expect(done).toEqual(["preload", "element", "next"]);
  });

  it("answers_a_key_let_go_before_its_request_at_once", async () => {
    const held = new HeldResources();
    const done: string[] = [];
    // The page let the gate go twice before either request arrived.
    held.open("gate/1");
    held.open("gate/1");
    void held.hold("gate/1").then(() => done.push("first"));
    void held.hold("gate/1").then(() => done.push("second"));
    await settle();
    expect(done).toEqual(["first", "second"]);
    // Each let-go answers one request: a third waits.
    void held.hold("gate/1").then(() => done.push("third"));
    await settle();
    expect(done).toEqual(["first", "second"]);
  });
});
