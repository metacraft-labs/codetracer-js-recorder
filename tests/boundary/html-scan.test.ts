/**
 * The HTML tokenizer of `@codetracer/boundary-shim`
 * (`packages/boundary-shim/src/html-scan.ts`): the one scanner both sides of
 * a recording read a page with, so that the record bootstrap
 * (`bootstrapPosition`), the stripping of an earlier bootstrap
 * (`bootstrapRanges`), the dynamic `import()` seam of inline scripts
 * (`rewriteHtmlImports`) and the replay runner's document gates (the
 * `boundary` visitor) agree on where things are in a document.
 *
 * Each case is a rule of the HTML tokenizer
 * (https://html.spec.whatwg.org/multipage/parsing.html#tokenization) or of
 * the tree builder modes the boundaries report, checked through what the
 * scanner's callers see. Plain Node, no browser: the browser-side agreement
 * of the same positions is in bootstrap-placement.test.ts and gates.test.ts.
 */

import { describe, expect, it } from "vitest";

import { IMPORT_SEAM_CALLEE } from "../../packages/boundary-shim/src/browser/config.js";
import {
  type Boundary,
  bomLength,
  hasText,
  scanTags,
} from "../../packages/boundary-shim/src/html-scan.js";
import {
  BOOTSTRAP_MARKER,
  bootstrapPosition,
  bootstrapScript,
  injectBoundaryShim,
  rewriteHtmlImports,
  stripBoundaryShim,
} from "../../packages/boundary-shim/src/index.js";

const BUNDLE = "console.log('shim');";
const TAG = bootstrapScript({}, { bundleSource: BUNDLE });
const inject = (html: string) =>
  injectBoundaryShim(html, {}, { bundleSource: BUNDLE });

/** The tags of `html` as `name` (`/name` for an end tag), `*` when nested,
 * `@n` when raw text ends at `n`. */
function tagsOf(html: string): string[] {
  const out: string[] = [];
  scanTags(html, (t) => {
    out.push(
      (t.end ? "/" : "") +
        t.name +
        (t.nested ? "*" : "") +
        (t.rawTextEnd !== undefined ? `@${t.rawTextEnd}` : ""),
    );
  });
  return out;
}

/** Every boundary of `html`, in document order. */
function boundariesOf(html: string): Boundary[] {
  const out: Boundary[] = [];
  scanTags(html, () => undefined, { boundary: (b) => void out.push(b) });
  return out;
}

describe("the boundary shim's HTML scanner", () => {
  it("skips a byte order mark in a decoded page and in a latin1 view of its bytes", () => {
    const page = "\uFEFF<!doctype html>\n<p>x</p>";
    const bytes = Buffer.from(page, "utf-8").toString("latin1");
    expect(bomLength(page)).toBe(1);
    expect(bomLength(bytes)).toBe(3);
    expect(bomLength("<p>")).toBe(0);
    // The mark is not text: the bootstrap goes where the `<p>` implies the
    // head in either view, at the same byte of the page.
    const inText = bootstrapPosition(page);
    expect(page.slice(inText)).toBe("<p>x</p>");
    expect(bootstrapPosition(bytes)).toBe(
      Buffer.byteLength(page.slice(0, inText), "utf-8"),
    );
    // Nor is it character data a gate could stand in.
    const texts: string[] = [];
    scanTags(bytes, () => undefined, {
      text: (from, to) => void texts.push(bytes.slice(from, to)),
    });
    expect(texts).toEqual(["\n", "x"]);
  });

  it("ends an abruptly closed comment at once", () => {
    // `<!-->` and `<!--->` are whole comments ("abrupt-closing-of-empty-
    // comment"): the `<head>` after them is the page's head.
    for (const lead of ["<!-->", "<!--->"]) {
      const page = `${lead}<head><script></script>`;
      expect(inject(page), lead).toBe(`${lead}<head>${TAG}<script></script>`);
      expect(stripBoundaryShim(Buffer.from(inject(page))).toString()).toBe(
        page,
      );
    }
  });

  it("reads `<?` as the start of a bogus comment, not of text", () => {
    // "unexpected-question-mark-instead-of-tag-name": an XML declaration is
    // a comment, so it neither makes the head nor is text.
    const page = `<?xml version="1.0"?>\n<head><script></script>`;
    expect(inject(page)).toBe(
      `<?xml version="1.0"?>\n<head>${TAG}<script></script>`,
    );
  });

  it("ends raw text at its end tag followed by whitespace, `/` or `>`, and only there", () => {
    // Where the first tag's raw text ends (`script@n`).
    const end = (html: string) => Number(tagsOf(html)[0].split("@")[1]);
    expect(end("<script>a</script>b")).toBe(9);
    expect(end("<script>a</script >b")).toBe(9);
    expect(end("<script>a</script\n>b")).toBe(9);
    expect(end("<script>a</script/>b")).toBe(9);
    expect(end("<script>a</SCRIPT>b")).toBe(9);
    // `</scripts>` and `</script-x>` are text of the script.
    expect(end("<script>a</scripts>b</script>")).toBe(20);
    expect(end("<script>a</script-x>b</script>")).toBe(21);
    // No end tag: the text runs to the end of the document.
    expect(end("<script>a")).toBe(9);
    // So an inline script closed by `</script/>` is rewritten alone, and
    // the markup after it is not script.
    const page = `<script>import("./a.js")</script/><p>import("./text.js")</p>`;
    const out = rewriteHtmlImports(page, "p.html");
    expect(out.split(IMPORT_SEAM_CALLEE).length - 1).toBe(1);
    expect(out.endsWith(`</script/><p>import("./text.js")</p>`)).toBe(true);
  });

  it("reads markup inside svg and math, where no element is raw text", () => {
    // In foreign content the tokenizer never switches to RAWTEXT or RCDATA:
    // a `<b>` inside an SVG `<style>` is a tag, nested, and the HTML
    // elements after the foreign subtree are raw text again.
    expect(
      tagsOf("<svg><style>a<b>c</style></svg><style>a<b>c</style>"),
    ).toEqual([
      "svg",
      "style*",
      "b*",
      "/style*",
      "/svg*",
      "style@43",
      "/style",
    ]);
    expect(tagsOf("<math><title>a<i>b</title></math><title>x</title>")).toEqual(
      ["math", "title*", "i*", "/title*", "/math*", "title@41", "/title"],
    );
  });

  it("opens no foreign content at a self-closing <svg/> or <math/>", () => {
    expect(tagsOf("<svg/><style>a<b>c</style>")).toEqual([
      "svg",
      "style@18",
      "/style",
    ]);
    expect(tagsOf("<math/><script>x</script>")).toEqual([
      "math",
      "script@16",
      "/script",
    ]);
    // So the inline script after it is the page's and gets the seam.
    const out = rewriteHtmlImports(
      `<svg/><script>import("./a.js")</script>`,
      "p.html",
    );
    expect(out).toContain(IMPORT_SEAM_CALLEE);
  });

  it("takes a quote as the start of a value only right after `=`", () => {
    // A quote in an attribute's name (`x'y`, `c'd` after a quoted value)
    // or in an unquoted value (`title=it's`) is an ordinary character: the
    // tag ends at its `>`, and the `<head>` after `<html>` is the page's
    // head.
    for (const html of [`<html x'y>`, `<html a="b"c'd>`, `<html title=it's>`]) {
      expect(inject(`${html}<head><script></script>`), html).toBe(
        `${html}<head>${TAG}<script></script>`,
      );
    }
    // Right after `=` and any whitespace, a quote starts a value, which may
    // hold `>`.
    for (const html of [`<html data-x='a>b'>`, `<html data-x= 'a>b'>`]) {
      expect(inject(`${html}<head><script></script>`), html).toBe(
        `${html}<head>${TAG}<script></script>`,
      );
    }
  });

  it("treats what looks like a bootstrap inside a template as the page's", () => {
    // `<template>` contents are not the document's elements: injection
    // and stripping leave a lookalike there, as they do one in a comment.
    const decoy = `<script ${BOOTSTRAP_MARKER}>decoy</script>`;
    const page = `<template>${decoy}</template><p>x</p>`;
    const once = inject(page);
    expect(once).toBe(`${TAG}${page}`);
    expect(inject(once)).toBe(once);
    expect(stripBoundaryShim(Buffer.from(once)).toString()).toBe(page);
    // After the template the scan is outside it again.
    expect(tagsOf(`<template><b></b></template><i>`)).toEqual([
      "template",
      "b*",
      "/b*",
      "/template*",
      "i",
    ]);
  });

  it("reports a boundary at the end of a document that ends right after a token", () => {
    const last = (html: string) => {
      const all = boundariesOf(html);
      return all[all.length - 1];
    };
    expect(last("<p></p>")).toMatchObject({ at: 7, next: "eof" });
    expect(last("<p>x")).toMatchObject({ at: 4, next: "eof" });
    expect(last("<!-- c -->")).toMatchObject({ at: 10, next: "eof" });
    // The end of raw text is inside the text: no boundary there.
    expect(last("<script>x")).toMatchObject({ at: 0, next: "start" });
  });

  it("reports the after-body mode after </body> and </html>, until text or a start tag", () => {
    for (const end of ["</body>", "</html>"]) {
      const html = `<body>${end} \n<p>x`;
      const at = html.indexOf(end) + end.length;
      const marks = boundariesOf(html).map((b) => [b.at, b.next, b.afterBody]);
      expect(marks, end).toEqual([
        [0, "start", false],
        [6, "end", false],
        // Whitespace keeps the mode, and the start tag after it is still
        // read in it; text that is not whitespace leaves it.
        [at, "text", true],
        [at + 2, "start", true],
        [at + 5, "text", false],
        [at + 6, "eof", false],
      ]);
    }
  });

  it("reports the column group mode through a template inside a colgroup", () => {
    const marks = boundariesOf("<colgroup><template></template> x").map((b) => [
      b.at,
      b.next,
      b.inColumnGroup,
    ]);
    expect(marks).toEqual([
      [0, "start", false],
      [10, "start", true],
      [20, "end", true],
      [31, "text", true],
      [33, "eof", false],
    ]);
  });

  it("reports the head as not made by <html> or whitespace", () => {
    const marks = boundariesOf("<html> \n<head>").map((b) => [
      b.at,
      b.next,
      b.headMade,
    ]);
    expect(marks).toEqual([
      [0, "start", false],
      [6, "text", false],
      [8, "start", false],
      [14, "eof", true],
    ]);
  });

  it("finds text only inside the range it is given", () => {
    expect(hasText("  x", 0, 2)).toBe(false);
    expect(hasText("  x", 0, 3)).toBe(true);
    expect(hasText(" \t\n\f\r", 0, 5)).toBe(false);
    expect(hasText("x  ", 1, 3)).toBe(false);
  });

  it("drops every kind of ASCII whitespace before the head", () => {
    // Space, tab, line feed, form feed and carriage return are all
    // whitespace to the tokenizer: none of them makes the head.
    expect(inject("\t\n\f\r <head><script></script>")).toBe(
      `\t\n\f\r <head>${TAG}<script></script>`,
    );
    expect(inject("<html>\f<body>x")).toBe(`<html>\f${TAG}<body>x`);
  });

  it("puts the bootstrap before a tag the document ends inside", () => {
    // "eof-in-tag": the tokenizer drops the tag, so the bootstrap goes
    // before it, never inside it.
    expect(inject("<html><head")).toBe(`<html>${TAG}<head`);
    expect(inject("<!doctype html><p class='x")).toBe(
      `<!doctype html>${TAG}<p class='x`,
    );
    expect(tagsOf("<html><head").length).toBe(2);
    let terminated: boolean | undefined;
    scanTags("<html><head", (t) => {
      if (t.name === "head") terminated = t.terminated;
    });
    expect(terminated).toBe(false);
  });
});
