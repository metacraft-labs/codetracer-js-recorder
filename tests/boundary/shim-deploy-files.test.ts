/**
 * The deploy step's file handling in `@codetracer/boundary-shim`
 * (`packages/boundary-shim/src/index.ts`, `bundle-manifest.ts`): which files
 * of a built site get the bootstrap, which get the dynamic `import()` seam
 * and when, that a page keeps every byte but the bootstrap, and which files
 * the bundle manifest lists and how it hashes them. The CLI step
 * (`codetracer-js-recorder boundary-shim`) and the vite plugin install the
 * shim through these functions; shim-tooling.test.ts drives them end to end.
 *
 * Real files in a temporary directory; no mocks.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import { IMPORT_SEAM_CALLEE } from "../../packages/boundary-shim/src/browser/config.js";
import {
  BOOTSTRAP_MARKER,
  BoundaryShimInjectionError,
  bootstrapScript,
  buildBundleManifest,
  canonicalJson,
  htmlFilesUnder,
  injectBoundaryShimIntoFiles,
  scriptFilesUnder,
} from "../../packages/boundary-shim/src/index.js";

const BUNDLE = "console.log('shim');";
const OPTIONS = { bundleSource: BUNDLE };

const tmpDirs: string[] = [];
function site(files: Record<string, string | Buffer>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-shim-deploy-"));
  tmpDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), content);
  }
  return dir;
}
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

const PAGE = "<html><head></head><body></body></html>";
const DYNAMIC = `import("./m.js").then((m) => m.run());\n`;

describe("the deploy step's files", () => {
  it("finds the .html and .htm pages, in any letter case, in path order", () => {
    const dir = site({
      "a.html": PAGE,
      "b.htm": PAGE,
      "C.HTML": PAGE,
      "sub/d.Htm": PAGE,
      "e.xhtml": PAGE,
      "f.html.txt": PAGE,
      "g.js": DYNAMIC,
    });
    expect(htmlFilesUnder(dir)).toEqual(
      ["C.HTML", "a.html", "b.htm", "sub/d.Htm"].map((f) => path.join(dir, f)),
    );
    // A file named directly is the one page.
    const one = path.join(dir, "e.xhtml");
    expect(htmlFilesUnder(one)).toEqual([one]);
  });

  it("finds the .js and .mjs scripts, in any letter case, and none for a file", () => {
    const dir = site({
      "a.js": DYNAMIC,
      "b.mjs": DYNAMIC,
      "C.JS": DYNAMIC,
      "sub/d.MJS": DYNAMIC,
      "e.cjs": DYNAMIC,
      "f.jsx": DYNAMIC,
      "g.json": "{}",
      "index.html": PAGE,
    });
    expect(scriptFilesUnder(dir)).toEqual(
      ["C.JS", "a.js", "b.mjs", "sub/d.MJS"].map((f) => path.join(dir, f)),
    );
    expect(scriptFilesUnder(path.join(dir, "index.html"))).toEqual([]);
  });

  it("keeps a page's byte order mark and every byte but the bootstrap", () => {
    const page = "\uFEFF<!doctype html><head><title>é</title></head><p>€</p>";
    const dir = site({ "index.html": page });
    const file = path.join(dir, "index.html");
    expect(injectBoundaryShimIntoFiles([file], {}, OPTIONS)).toEqual([file]);
    const written = fs.readFileSync(file);
    expect([...written.subarray(0, 3)]).toEqual([0xef, 0xbb, 0xbf]);
    expect(written.toString("utf-8")).toBe(
      page.replace("<head>", `<head>${bootstrapScript({}, OPTIONS)}`),
    );
  });

  it("rewrites the site's scripts only when the import seam is asked for", () => {
    const dir = site({
      "index.html": `<html><head></head><script>import("./x.js")</script></html>`,
      "app.js": DYNAMIC,
    });
    const page = path.join(dir, "index.html");
    const script = path.join(dir, "app.js");
    // Not asked: the page gets the bootstrap, the scripts stay the page's.
    expect(injectBoundaryShimIntoFiles([page], {}, OPTIONS, [script])).toEqual([
      page,
    ]);
    expect(fs.readFileSync(script, "utf-8")).toBe(DYNAMIC);
    expect(fs.readFileSync(page, "utf-8")).not.toContain(IMPORT_SEAM_CALLEE);
    // Asked: both the inline script and the file get the seam.
    expect(
      injectBoundaryShimIntoFiles([page], { importSeam: true }, OPTIONS, [
        script,
      ]),
    ).toEqual([page, script]);
    expect(fs.readFileSync(script, "utf-8")).toContain(IMPORT_SEAM_CALLEE);
    expect(fs.readFileSync(page, "utf-8")).toContain(IMPORT_SEAM_CALLEE);
    // Done again, nothing changes and nothing is reported.
    expect(
      injectBoundaryShimIntoFiles([page], { importSeam: true }, OPTIONS, [
        script,
      ]),
    ).toEqual([]);
  });

  it("refuses a script that is not UTF-8 before writing any file", () => {
    const latin1 = Buffer.concat([
      Buffer.from(`const s = "caf`, "latin1"),
      Buffer.from([0xe9]),
      Buffer.from(`"; import("./m.js");\n`, "latin1"),
    ]);
    const dir = site({ "index.html": PAGE, "old.js": latin1 });
    const page = path.join(dir, "index.html");
    const script = path.join(dir, "old.js");
    expect(() =>
      injectBoundaryShimIntoFiles([page], { importSeam: true }, OPTIONS, [
        script,
      ]),
    ).toThrow(BoundaryShimInjectionError);
    expect(() =>
      injectBoundaryShimIntoFiles([page], { importSeam: true }, OPTIONS, [
        script,
      ]),
    ).toThrow(/old\.js/);
    expect(fs.readFileSync(page, "utf-8")).toBe(PAGE);
    expect(fs.readFileSync(script)).toEqual(latin1);
  });

  it("escapes `</script` in the bundle in any letter case", () => {
    const tag = bootstrapScript(
      {},
      { bundleSource: "a('</SCRIPT>'); b('</Script >'); c('</script>');" },
    );
    expect(tag.startsWith(`<script ${BOOTSTRAP_MARKER}>`)).toBe(true);
    // One closing tag: the element's own.
    expect(tag.match(/<\/script/gi)).toEqual(["</script"]);
    expect(tag.endsWith("</script>")).toBe(true);
  });
});

describe("the bundle manifest", () => {
  it("lists assets whatever the letter case of their extension", () => {
    const dir = site({
      "APP.JS": "1;",
      "Index.HTML": PAGE,
      "s.Css": "p{}",
      "m.MJS": "export {};",
      "w.WASM": Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0]),
      "readme.TXT": "x",
    });
    expect(buildBundleManifest(dir).manifest.files.map((f) => f.path)).toEqual([
      "APP.JS",
      "Index.HTML",
      "m.MJS",
      "s.Css",
      "w.WASM",
    ]);
  });

  it("hashes .htm pages without their bootstrap, as .html pages", () => {
    const dir = site({ "a.htm": PAGE, "b.HTM": PAGE, "c.html": PAGE });
    const before = buildBundleManifest(dir);
    const pages = htmlFilesUnder(dir);
    expect(pages.length).toBe(3);
    expect(
      injectBoundaryShimIntoFiles(
        pages,
        { buildHash: before.buildHash },
        OPTIONS,
      ),
    ).toEqual(pages);
    for (const p of pages) {
      expect(fs.readFileSync(p, "utf-8")).toContain(BOOTSTRAP_MARKER);
    }
    expect(buildBundleManifest(dir).buildHash).toBe(before.buildHash);
    expect(buildBundleManifest(dir).bytes).toEqual(before.bytes);
  });

  it("serialises canonically, with keys sorted by code point", () => {
    // U+FFFF sorts before U+1F600 by code point, after it by UTF-16 unit.
    expect(
      canonicalJson({ "\u{1F600}": 2, "\uFFFF": 1, b: [3, { d: 4, c: 5 }] }),
    ).toBe(`{"b":[3,{"c":5,"d":4}],"\uFFFF":1,"\u{1F600}":2}`);
    expect(canonicalJson({ é: 1, z: 2, Z: 3 })).toBe(`{"Z":3,"z":2,"é":1}`);
  });
});
