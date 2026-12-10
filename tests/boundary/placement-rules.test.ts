/**
 * The rules that place the record bootstrap in a page and keep the page's
 * encoding declaration where the encoding prescan finds it
 * (`packages/boundary-shim/src/placement.ts`, `encoding-labels.ts`), checked
 * on the HTML the deploy step writes and strips. The replay runner places
 * its stand-in with the same function, so these positions are the replayed
 * document's too.
 *
 * References: the tree builder's modes before the head
 * (https://html.spec.whatwg.org/multipage/parsing.html#the-before-head-insertion-mode),
 * the encoding prescan
 * (https://html.spec.whatwg.org/multipage/parsing.html#prescan-a-byte-stream-to-determine-its-encoding)
 * and its 1024-byte window
 * (https://html.spec.whatwg.org/multipage/semantics.html#charset), and the
 * Encoding Standard's labels (https://encoding.spec.whatwg.org/#names-and-labels).
 *
 * Plain Node: the same pages in a browser are bootstrap-placement.test.ts.
 */

import { describe, expect, it } from "vitest";

import { encodingLabel } from "../../packages/boundary-shim/src/encoding-labels.js";
import {
  BOOTSTRAP_MARKER,
  bootstrapPlacement,
  bootstrapScript,
  injectBoundaryShim,
  stripBoundaryShim,
} from "../../packages/boundary-shim/src/index.js";

const BUNDLE = "console.log('shim');";
const TAG = bootstrapScript({}, { bundleSource: BUNDLE });
/** The bootstrap whose marker says a copy of the declaration precedes it. */
const TAG_AFTER_COPY = TAG.replace(
  `<script ${BOOTSTRAP_MARKER}>`,
  `<script ${BOOTSTRAP_MARKER}=charset>`,
);
const inject = (html: string) =>
  injectBoundaryShim(html, {}, { bundleSource: BUNDLE });
const strip = (html: string) => stripBoundaryShim(Buffer.from(html)).toString();

/**
 * `html` injected is `expected`, where `|` is the bootstrap and `@` the
 * bootstrap after a copy of the declaration; and it strips back to `html`.
 */
function placed(html: string, expected: string): void {
  const once = inject(html);
  expect(once, html).toBe(
    expected.replace("|", TAG).replace("@", TAG_AFTER_COPY),
  );
  expect(strip(once), html).toBe(html);
}

describe("where the record bootstrap goes", () => {
  it("before an end tag the modes before the head act on", () => {
    // `</head>`, `</body>`, `</html>` and `</br>` imply the head; any other
    // end tag is ignored there.
    placed("</br><p>x", "|</br><p>x");
    placed("<!doctype html></head><p>", "<!doctype html>|</head><p>");
    placed("<html></body>", "<html>|</body>");
    placed("<html></p><p>x", "<html></p>|<p>x");
  });

  it("right after the head's start tag, whatever text follows it", () => {
    // The head is open from its start tag on: the bootstrap is its first
    // child even when whitespace and text come next.
    placed("<head>\n  x<script></script>", "<head>|\n  x<script></script>");
    placed("<head> <p>", "<head>| <p>");
  });

  it("before a comment or doctype the document ends inside", () => {
    // The tokenizer emits that token at the end of the document, so
    // anything after its start would be inside it.
    placed("<!doctype html><!-- x", "<!doctype html>|<!-- x");
    placed("<!doctype html", "|<!doctype html");
    placed("<html><!-- c --> <!-- open", "<html><!-- c --> |<!-- open");
  });
});

describe("the page's encoding declaration and the bootstrap", () => {
  it("reads a <meta> as the prescan does: a charset before a content wins", () => {
    // The attributes in order: `charset` sets the encoding, and a later
    // `content` does not change it.
    placed(
      `<script></script><meta charset=koi8-r content="text/html; charset=utf-8" http-equiv=content-type>`,
      `<meta charset=koi8-r>@<script></script><meta charset=koi8-r content="text/html; charset=utf-8" http-equiv=content-type>`,
    );
    // A `content` before a `charset` gives way to it.
    placed(
      `<script></script><meta http-equiv=content-type content="text/html; charset=utf-8" charset=koi8-r>`,
      `<meta charset=koi8-r>@<script></script><meta http-equiv=content-type content="text/html; charset=utf-8" charset=koi8-r>`,
    );
  });

  it("does not take a content-type <meta> that declares nothing as inert", () => {
    // Only a `<meta>` without `http-equiv` is inert: the bootstrap stays
    // at the start of the head, with a copy of the declaration before it.
    placed(
      `<head><meta http-equiv=content-type content="text/html"><meta charset=utf-8>`,
      `<head><meta charset=utf-8>@<meta http-equiv=content-type content="text/html"><meta charset=utf-8>`,
    );
  });

  it("copies the first declaration naming an encoding, not a later one", () => {
    placed(
      "<head><script></script><meta charset=utf-8><meta charset=koi8-r>",
      "<head><meta charset=utf-8>@<script></script><meta charset=utf-8><meta charset=koi8-r>",
    );
  });

  it("copies any label of the Encoding Standard, a colon in it included", () => {
    placed(
      "<head><script></script><meta charset=iso_8859-2:1987>",
      "<head><meta charset=iso_8859-2:1987>@<script></script><meta charset=iso_8859-2:1987>",
    );
  });

  it("counts the 1024-byte window in UTF-8 bytes, inclusive", () => {
    // `<head><script></script><!--` and `--><meta charset=utf-8>` are 50
    // ASCII bytes; the comment between them fills the rest.
    const page = (filler: string) =>
      `<head><script></script><!--${filler}--><meta charset=utf-8>`;
    const copy = (filler: string) =>
      bootstrapPlacement(page(filler)).declarationCopy;
    expect(Buffer.byteLength(page("é".repeat(487)))).toBe(1024);
    // Ending at byte 1024 is within the window; at 1025 it is not.
    expect(copy("é".repeat(487))).toBe("<meta charset=utf-8>");
    expect(copy("é".repeat(487) + "x")).toBeUndefined();
    // Two-byte characters count two bytes each ...
    expect(copy("é".repeat(488))).toBeUndefined();
    // ... and characters outside the BMP four (two UTF-16 units each).
    expect(Buffer.byteLength(page("😀".repeat(243)))).toBe(1022);
    expect(copy("😀".repeat(243))).toBe("<meta charset=utf-8>");
    expect(copy("😀".repeat(244))).toBeUndefined();
  });

  it("copies a declaration by every label of UTF-8", () => {
    // The deploy step takes UTF-8 pages only, so their declarations name
    // UTF-8, by any of its labels in the Encoding Standard
    // (https://encoding.spec.whatwg.org/#names-and-labels, "UTF-8").
    for (const label of [
      "unicode-1-1-utf-8",
      "unicode11utf8",
      "unicode20utf8",
      "utf-8",
      "utf8",
      "x-unicode20utf8",
    ]) {
      expect(encodingLabel(label), label).toBe(label);
      placed(
        `<head><script></script><meta charset=${label}>`,
        `<head><meta charset=${label}>@<script></script><meta charset=${label}>`,
      );
    }
  });

  it("matches labels ASCII case-insensitively only", () => {
    // "Get an encoding" lower-cases ASCII letters only: the Kelvin sign
    // (U+212A, which Unicode lower-cases to `k`) does not make `koi8-r`.
    expect(encodingLabel("KOI8-R")).toBe("KOI8-R");
    expect(encodingLabel("\u212Aoi8-r")).toBeUndefined();
    // So a `<meta>` naming it declares nothing and is inert.
    placed(
      "<head><meta charset=\u212Aoi8-r><script></script>",
      "<head>|<meta charset=\u212Aoi8-r><script></script>",
    );
  });
});

describe("what stripping removes", () => {
  it("a declaration copy only when it ends where the marked bootstrap starts", () => {
    const marked = `<script ${BOOTSTRAP_MARKER}=charset>x</script>`;
    // Adjacent: the copy is CodeTracer's and goes with the bootstrap.
    expect(strip(`<head><meta charset=utf-8>${marked}<p>`)).toBe("<head><p>");
    // Not adjacent: the `<meta>` is the page's and stays.
    expect(strip(`<head><meta charset=utf-8>\n${marked}<p>`)).toBe(
      "<head><meta charset=utf-8>\n<p>",
    );
  });

  it("a bootstrap only when it is closed by `</script>` exactly as written", () => {
    // `bootstrapScript` always writes `</script>`: an element that looks
    // like a bootstrap but is closed otherwise is the page's.
    for (const close of ["</script >", "</SCRIPT>", "</script/>"]) {
      const page = `<head><script ${BOOTSTRAP_MARKER}>x${close}<p>`;
      expect(strip(page), close).toBe(page);
    }
    expect(strip(`<head><script ${BOOTSTRAP_MARKER}>x</script><p>`)).toBe(
      "<head><p>",
    );
  });
});
