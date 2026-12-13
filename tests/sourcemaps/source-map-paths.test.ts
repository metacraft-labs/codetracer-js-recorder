/**
 * Which path a source named by an input source map is recorded under, and
 * where the recorder puts its copy.
 *
 * A source map names each source by a URL relative to the map, after its
 * `sourceRoot` (https://tc39.es/ecma426/#sec-sources, "Resolving
 * sources"), so the raw `sources` entry is not a path anything can open:
 * `../../outside.ts` means a different file for every directory the map
 * could sit in. The instrumenter therefore removes a URL scheme, applies
 * `sourceRoot`, resolves the entry against the map's own directory and
 * normalises the result to an absolute path with no `.` or `..` segment.
 * That is the path the manifest, and so the trace, records. Post-bundle
 * instrumentation, whose output must not depend on where the bundle sits,
 * names a relative entry relative to the bundle root instead, and keeps the
 * absolute path of an entry the map roots.
 *
 * The recorder copies every recorded source into the trace's `files/`, at
 * the recorded path without its root. A recorded path is absolute and
 * normalised, so its copy cannot land outside `files/`; a path that still
 * carries a `..` (a manifest written by something else) is copied under its
 * file name alone, and a relative path is never read from the recorder's
 * working directory.
 */

import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { pathToFileURL } from "node:url";
import {
  GenMapping,
  addMapping,
  setSourceContent,
  toEncodedMap,
} from "@jridgewell/gen-mapping";
import { instrument } from "@codetracer/instrumenter";
import type { InstrumentResult, ManifestSlice } from "@codetracer/instrumenter";
import { createRuntime, startRecording } from "@codetracer/runtime";
import type { TraceManifest } from "@codetracer/runtime";
import { record, traceDirOf } from "../helpers/cli.js";
import {
  requireCtPrint,
  ctPrintJson,
  findCtFile,
  type CtPrintBundle,
} from "../helpers/ct-print.js";
import { listTree, writeTree } from "../helpers/tree.js";

const ADDON_PATH = path.resolve(
  __dirname,
  "../../crates/recorder_native/index.node",
);

/** The generated file: three statements, one per line. */
const GENERATED = "var a = 1;\nvar b = a + 1;\nvar c = b + 1;\n";

/** What the map says the original source holds. */
const ORIGINAL_CONTENT =
  "const a: number = 1;\nconst b: number = a + 1;\nconst c: number = b + 1;\n";

interface MapOptions {
  /** The `sources` entry naming the original. */
  source: string;
  sourceRoot?: string;
  /** Embed {@link ORIGINAL_CONTENT} as the source's `sourcesContent`. */
  withContent?: boolean;
}

/** A V3 source map sending line N of {@link GENERATED} to line N of `source`. */
function sourceMap(options: MapOptions): string {
  const gen = new GenMapping({ file: "app.js" });
  for (let line = 1; line <= 3; line++) {
    addMapping(gen, {
      generated: { line, column: 0 },
      source: options.source,
      original: { line, column: 0 },
    });
  }
  if (options.withContent ?? true) {
    setSourceContent(gen, options.source, ORIGINAL_CONTENT);
  }
  const map: Record<string, unknown> = { ...toEncodedMap(gen) };
  if (options.sourceRoot !== undefined) map.sourceRoot = options.sourceRoot;
  return JSON.stringify(map);
}

/** {@link GENERATED} with `map` inline, as a bundler writes it. */
function withInlineMap(map: string): string {
  const base64 = Buffer.from(map).toString("base64");
  return `${GENERATED}//# sourceMappingURL=data:application/json;base64,${base64}\n`;
}

/** The step sites' paths, in id order. */
function stepPaths(slice: ManifestSlice): string[] {
  return slice.sites
    .filter((s) => s.kind === "step")
    .map((s) => slice.paths[s.pathIndex]);
}

/** Every path a slice records, the generated file's included. */
function expectAbsoluteAndNormalised(slice: ManifestSlice): void {
  for (const p of slice.paths) {
    expect(path.isAbsolute(p), p).toBe(true);
    expect(path.normalize(p), p).toBe(p);
    expect(p.split(/[\\/]/), p).not.toContain("..");
  }
}

describe("source map sources are recorded as absolute, normalised paths", () => {
  // A directory deep enough that `../..` from it stays below the root.
  const DIST = path.resolve("/work/proj/dist");
  const FILE = path.join(DIST, "app.js");

  function instrumentMapped(options: MapOptions): InstrumentResult {
    return instrument(withInlineMap(sourceMap(options)), { filename: FILE });
  }

  it("resolves a parent-relative source against the map's directory", () => {
    const result = instrumentMapped({ source: "../../outside.ts" });
    const expected = path.resolve(DIST, "../../outside.ts");
    expect(expected).toBe(path.resolve("/work/outside.ts"));

    expect(result.manifestSlice.paths).toEqual([FILE, expected]);
    expect(stepPaths(result.manifestSlice)).toEqual([
      expected,
      expected,
      expected,
    ]);
    // The embedded content and the line table are kept under the path
    // the trace records, which is the key the recorder copies it by.
    expect(result.manifestSlice.sourcesContent).toEqual({
      [expected]: ORIGINAL_CONTENT,
    });
    expect(Object.keys(result.manifestSlice.lineLengths ?? {})).toContain(
      expected,
    );
    expectAbsoluteAndNormalised(result.manifestSlice);
  });

  it("resolves a source inside the map's directory to its absolute path", () => {
    const result = instrumentMapped({ source: "src/x.ts" });
    const expected = path.join(DIST, "src", "x.ts");
    expect(stepPaths(result.manifestSlice)).toEqual([
      expected,
      expected,
      expected,
    ]);
    expectAbsoluteAndNormalised(result.manifestSlice);
  });

  it("removes `.` and `..` segments inside a source", () => {
    const result = instrumentMapped({ source: "./lib/../src/./y.ts" });
    expect(stepPaths(result.manifestSlice)[0]).toBe(
      path.join(DIST, "src", "y.ts"),
    );
    expectAbsoluteAndNormalised(result.manifestSlice);
  });

  it("applies a relative sourceRoot before resolving against the map's directory", () => {
    const result = instrumentMapped({ source: "app.ts", sourceRoot: "../src" });
    expect(stepPaths(result.manifestSlice)[0]).toBe(
      path.resolve(DIST, "../src/app.ts"),
    );
    expectAbsoluteAndNormalised(result.manifestSlice);
  });

  it("applies an absolute sourceRoot", () => {
    const root = path.resolve("/srv/sources");
    const result = instrumentMapped({
      source: "app.ts",
      sourceRoot: `${root}/`,
    });
    expect(stepPaths(result.manifestSlice)[0]).toBe(path.join(root, "app.ts"));
  });

  it("records a file: URL source as the path it names", () => {
    const original = path.resolve("/work/proj/src/with space.ts");
    const result = instrumentMapped({
      source: pathToFileURL(original).href,
    });
    expect(stepPaths(result.manifestSlice)[0]).toBe(original);
    expect(result.manifestSlice.sourcesContent).toEqual({
      [original]: ORIGINAL_CONTENT,
    });
  });

  it("records a source behind another URL scheme by what follows the scheme", () => {
    // `webpack:///./src/app.ts` without its scheme is `///./src/app.ts`, a
    // rooted path: `/src/app.ts`.
    const result = instrumentMapped({ source: "webpack:///./src/app.ts" });
    expect(stepPaths(result.manifestSlice)[0]).toBe(
      path.resolve("/src/app.ts"),
    );
    expectAbsoluteAndNormalised(result.manifestSlice);
  });

  it("resolves an external map's sources against the map's directory, not the file's", () => {
    const tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "ct-map-dir-")),
    );
    try {
      // The map sits two directories away from the file it describes.
      const map = sourceMap({ source: "../src/app.ts", withContent: false });
      writeTree(tmp, { "maps/deep/app.js.map": map });
      const file = path.join(tmp, "dist", "app.js");
      const code = `${GENERATED}//# sourceMappingURL=../maps/deep/app.js.map\n`;
      const result = instrument(code, { filename: file });
      // Against the map's directory: maps/src/app.ts. Against the file's
      // (the wrong base) it would have been src/app.ts.
      expect(stepPaths(result.manifestSlice)[0]).toBe(
        path.join(tmp, "maps", "src", "app.ts"),
      );
      expectAbsoluteAndNormalised(result.manifestSlice);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("names a mapped source relative to the bundle root when the file is recorded relative to it", () => {
    // Post-bundle instrumentation records every file by its path relative
    // to the bundle root, so the output does not depend on where the
    // bundle sits. A mapped source is resolved and normalised the same
    // way, then named relative to that root too.
    for (const bundle of ["/a/bundle", "/elsewhere/b/bundle"]) {
      const root = path.resolve(bundle);
      const result = instrument(
        withInlineMap(sourceMap({ source: "../../src/a.ts" })),
        {
          filename: path.join(root, "assets", "app.js"),
          recordedPath: "assets/app.js",
        },
      );
      expect(result.manifestSlice.paths).toEqual([
        "assets/app.js",
        "../src/a.ts",
      ]);
      expect(Object.keys(result.manifestSlice.sourcesContent ?? {})).toEqual([
        "../src/a.ts",
      ]);
    }
  });

  /**
   * The name a map with the one `sources` entry `source` gives its source,
   * for a bundle at `bundle` instrumented post-bundle (its file recorded as
   * `assets/app.js`, relative to the bundle root).
   */
  function nameInBundleAt(
    bundle: string,
    source: string,
    sourceRoot?: string,
  ): string {
    const root = path.resolve(bundle);
    const result = instrument(
      withInlineMap(
        sourceMap({
          source,
          ...(sourceRoot === undefined ? {} : { sourceRoot }),
        }),
      ),
      {
        filename: path.join(root, "assets", "app.js"),
        recordedPath: "assets/app.js",
      },
    );
    const names = stepPaths(result.manifestSlice);
    expect(new Set(names).size, names.join(", ")).toBe(1);
    return names[0];
  }

  // Bundle roots of different depths: a name taken relative to the root by
  // way of an absolute path would differ between them.
  const BUNDLES = ["/b", "/x/y/z/w/b"];

  it("names a rooted source by its absolute path, wherever the bundle sits", () => {
    // An entry the map itself roots (a scheme's path, an absolute path, a
    // file: URL, an absolute sourceRoot) names the same file wherever the
    // bundle is, so the name must not depend on the bundle either.
    const rooted: { source: string; sourceRoot?: string; named: string }[] = [
      { source: "webpack:///./src/app.ts", named: "/src/app.ts" },
      { source: "webpack:///src/lib/../app.ts", named: "/src/app.ts" },
      { source: "/srv/sources/b.ts", named: "/srv/sources/b.ts" },
      {
        source: pathToFileURL(path.resolve("/srv/sources/c.ts")).href,
        named: "/srv/sources/c.ts",
      },
      {
        source: "d.ts",
        sourceRoot: "/srv/sources/",
        named: "/srv/sources/d.ts",
      },
      { source: "e.ts", sourceRoot: "webpack:///", named: "/e.ts" },
    ];
    for (const { source, sourceRoot, named } of rooted) {
      for (const bundle of BUNDLES) {
        expect(nameInBundleAt(bundle, source, sourceRoot), source).toBe(
          path.resolve(named),
        );
      }
    }
  });

  it("names a source that climbs above the bundle root the same, wherever the bundle sits", () => {
    // From assets/, four levels up is three above the bundle root. A
    // bundle at /b has only one directory above it: resolving the entry
    // to an absolute path first would stop at / and lose the other two.
    for (const bundle of BUNDLES) {
      expect(nameInBundleAt(bundle, "../../../../outside.ts")).toBe(
        "../../../outside.ts",
      );
    }
  });

  it("control: a source inside the bundle is named relative to its root", () => {
    for (const bundle of BUNDLES) {
      expect(nameInBundleAt(bundle, "../src/a.ts")).toBe("src/a.ts");
      expect(nameInBundleAt(bundle, "a.ts", "../src")).toBe("src/a.ts");
    }
  });

  /**
   * The name a bundle rooted at `root` records for `../src/a.ts`, the one
   * entry of a map file at `mapPath`, which `js/app.js` names by `mapUrl`.
   */
  function nameWithMapFileAt(
    root: string,
    mapUrl: string,
    mapPath: string,
  ): string {
    fs.mkdirSync(path.dirname(mapPath), { recursive: true });
    fs.writeFileSync(mapPath, sourceMap({ source: "../src/a.ts" }));
    const result = instrument(`${GENERATED}//# sourceMappingURL=${mapUrl}\n`, {
      filename: path.join(root, "js", "app.js"),
      recordedPath: "js/app.js",
    });
    const names = stepPaths(result.manifestSlice);
    expect(new Set(names).size, names.join(", ")).toBe(1);
    return names[0];
  }

  it("names a relative entry of a map found by an absolute URL by its absolute path, wherever the bundle sits", () => {
    // A map named by an absolute path stays where it is when the bundle
    // moves, and so do the files its relative entries name.
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-map-url-"));
    try {
      const mapPath = path.join(tmp, "srv", "maps", "app.js.map");
      const names = BUNDLES.map((bundle) =>
        nameWithMapFileAt(path.resolve(bundle), mapPath, mapPath),
      );
      const absolute = path.join(tmp, "srv", "src", "a.ts");
      expect(names).toEqual([absolute, absolute]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("control: a map found by a relative URL moves with the bundle, its entries named relative to the root", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-map-url-"));
    try {
      const names = ["b", "x/y/z/w/b"].map((bundle) => {
        const root = path.join(tmp, bundle);
        return nameWithMapFileAt(
          root,
          "../maps/app.js.map",
          path.join(root, "maps", "app.js.map"),
        );
      });
      expect(names).toEqual(["src/a.ts", "src/a.ts"]);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("reads a backslash in a source and in sourceRoot as a separator", () => {
    // A source map names sources by URLs, and a URL parser reads `\` as
    // `/` in the path of a special URL (https://url.spec.whatwg.org/#path-state),
    // the file: and http(s): URLs a map is read from.
    expect(
      stepPaths(
        instrumentMapped({ source: "..\\..\\outside.ts" }).manifestSlice,
      ),
    ).toEqual(Array(3).fill(path.resolve(DIST, "../../outside.ts")));
    expect(
      stepPaths(
        instrumentMapped({ source: "app.ts", sourceRoot: "..\\src" })
          .manifestSlice,
      )[0],
    ).toBe(path.resolve(DIST, "../src/app.ts"));
    expect(
      stepPaths(instrumentMapped({ source: "lib\\.\\x.ts" }).manifestSlice)[0],
    ).toBe(path.join(DIST, "lib", "x.ts"));
  });
});

/** `p` without its root: what follows `/`, or a drive and its separator. */
function withoutRoot(p: string): string {
  return p.replace(/^[a-zA-Z]:/, "").replace(/^[\\/]+/, "");
}

describe("test_source_map_parent_path_stays_in_files", () => {
  let tmp: string;
  beforeEach(() => {
    // Resolved: on macOS the temp directory is a link, and the CLI
    // reports the real path.
    tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "ct-map-files-")),
    );
  });
  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /**
   * Record `proj/dist/app.js`, whose inline map names `source`, from
   * `proj/`, and return the trace directory and the path the trace
   * records for the original.
   */
  async function recordMapped(
    source: string,
  ): Promise<{ traceDir: string; recorded: string }> {
    const proj = path.join(tmp, "proj");
    writeTree(proj, {
      "dist/app.js": withInlineMap(sourceMap({ source })),
    });
    const traceDir = traceDirOf(
      await record(["dist/app.js", "--out-dir", "out"], { cwd: proj }),
    );
    requireCtPrint();
    const bundle = ctPrintJson(findCtFile(traceDir)) as CtPrintBundle;
    const base = path.basename(source);
    const recorded = (bundle.paths ?? []).filter(
      (p) => path.basename(p) === base,
    );
    expect(recorded, `the trace records ${source}`).toHaveLength(1);
    return { traceDir, recorded: recorded[0] };
  }

  /** Every file named `name` under the scratch directory, relative to it. */
  function filesNamed(name: string): string[] {
    return listTree(tmp).filter((p) => path.posix.basename(p) === name);
  }

  it("copies a source named ../../outside.ts into files/ and writes nothing outside files/", async () => {
    const { traceDir, recorded } = await recordMapped("../../outside.ts");
    // The trace records the source at the path the map names relative to
    // its own directory, proj/dist: two levels up is the scratch root.
    expect(recorded).toBe(path.join(tmp, "outside.ts"));

    // Its copy is in files/, at that path without its root ...
    const copy = path.join(traceDir, "files", withoutRoot(recorded));
    expect(fs.readFileSync(copy, "utf-8")).toBe(ORIGINAL_CONTENT);
    // ... and is the only file of that name the recording wrote: nothing
    // landed beside the trace, in out/, or anywhere else outside files/.
    expect(filesNamed("outside.ts")).toEqual([
      path.relative(tmp, copy).split(path.sep).join("/"),
    ]);
  });

  it("control: a source named src/x.ts lands in files/ at its recorded path", async () => {
    // Holds before and after paths were normalised: a source below the
    // map's directory was always copied inside files/, at the path the
    // trace records for it without that path's root.
    const { traceDir, recorded } = await recordMapped("src/x.ts");
    const copy = path.join(traceDir, "files", withoutRoot(recorded));
    expect(fs.readFileSync(copy, "utf-8")).toBe(ORIGINAL_CONTENT);
    expect(filesNamed("x.ts")).toEqual([
      path.relative(tmp, copy).split(path.sep).join("/"),
    ]);
  });
});

describe("the recorder copies only into files/", () => {
  let tmp: string;
  let cwd: string;
  beforeEach(() => {
    tmp = fs.realpathSync.native(
      fs.mkdtempSync(path.join(os.tmpdir(), "ct-files-dir-")),
    );
    cwd = process.cwd();
  });
  afterEach(() => {
    process.chdir(cwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** Record an empty run of `manifest` into `<tmp>/out` and return the trace. */
  function recordManifest(manifest: TraceManifest): string {
    const manifestPath = path.join(tmp, "codetracer.manifest.json");
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const runtime = createRuntime({
      bufferCapacity: 64,
      skipProcessHooks: true,
    });
    runtime.init(manifestPath);
    const session = startRecording({
      runtime,
      addonPath: ADDON_PATH,
      outDir: path.join(tmp, "out"),
      program: "app.js",
      args: [],
      skipProcessHooks: true,
    });
    return session.stop();
  }

  function manifestOf(
    paths: string[],
    sourcesContent: Record<string, string>,
  ): TraceManifest {
    return {
      formatVersion: 1,
      paths,
      functions: [{ name: "<module>", pathIndex: 0, line: 1, col: 0 }],
      sites: [{ kind: "step", pathIndex: 0, line: 1, col: 0 }],
      sourcesContent,
    } as TraceManifest;
  }

  it("copies a recorded path that still carries `..` under its file name", () => {
    const traceDir = recordManifest(
      manifestOf(["../../outside.ts"], { "../../outside.ts": "escaped();\n" }),
    );
    expect(
      fs.readFileSync(path.join(traceDir, "files", "outside.ts"), "utf-8"),
    ).toBe("escaped();\n");
    expect(listTree(tmp).filter((p) => p.endsWith("outside.ts"))).toEqual([
      path.relative(tmp, path.join(traceDir, "files", "outside.ts")),
    ]);
  });

  it("does not read a relative recorded path from the working directory", () => {
    // The file exists relative to the recorder's working directory, but a
    // relative recorded path names no file the recorder can know, so
    // nothing is copied for it.
    writeTree(tmp, { "rel/only.ts": "not the recorded program\n" });
    process.chdir(tmp);
    const traceDir = recordManifest(manifestOf(["rel/only.ts"], {}));
    expect(fs.existsSync(path.join(traceDir, "files", "rel", "only.ts"))).toBe(
      false,
    );
  });

  it("control: an absolute recorded path is read from disk and copied without its root", () => {
    const source = path.join(tmp, "src", "main.ts");
    writeTree(tmp, { "src/main.ts": "main();\n" });
    const traceDir = recordManifest(manifestOf([source], {}));
    expect(
      fs.readFileSync(
        path.join(traceDir, "files", withoutRoot(source)),
        "utf-8",
      ),
    ).toBe("main();\n");
  });
});
