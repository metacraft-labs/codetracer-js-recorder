/**
 * The merge rules of `mergeManifestSlices` (the single implementation used
 * by `record`, `instrument` and every bundler plugin), beyond the id-space
 * contract `manifest-id-spaces.test.ts` pins with real instrumented files:
 *
 *   * a slice must land exactly at the bases it declares, a base below its
 *     position as much as one above it, each id space checked on its own,
 *     and the error says which space, where and which slice, under its
 *     own name;
 *   * a slice without declared bases (a pre-`idBases` build) counts as
 *     based at 0, so it merges alone and is refused anywhere else;
 *   * `paths` are de-duplicated, first sight winning the index;
 *   * `sourcesContent` and `lineLengths` merge by key, first write wins,
 *     and are left out of the manifest when no slice has any;
 *   * the merged manifest does not share its line-length tables with the
 *     slices it was built from.
 *
 * The slices are written out by hand so that each rule is exercised in
 * isolation; their shape is the instrumenter's public `ManifestSlice`.
 */

import { describe, expect, it } from "vitest";
import {
  ManifestIdBaseMismatchError,
  mergeManifestSlices,
  nextManifestIdBases,
} from "@codetracer/instrumenter";
import type { ManifestSlice } from "@codetracer/instrumenter";

/**
 * A slice of `path` with `fns` functions and `sites` step sites, at the
 * given bases (or none, as a pre-`idBases` build wrote it).
 */
function slice(
  path: string,
  fns: number,
  sites: number,
  bases?: { functionIdBase?: number; siteIdBase?: number },
): ManifestSlice {
  return {
    paths: [path],
    functions: Array.from({ length: fns }, (_, i) => ({
      name: `f${i}`,
      pathIndex: 0,
      line: i + 1,
      col: 0,
    })),
    sites: Array.from({ length: sites }, (_, i) => ({
      kind: "step" as const,
      pathIndex: 0,
      line: i + 1,
      col: 0,
    })),
    ...bases,
  };
}

/** The error `mergeManifestSlices(slices)` throws. */
function mismatch(slices: ManifestSlice[]): ManifestIdBaseMismatchError {
  try {
    mergeManifestSlices(slices);
  } catch (e) {
    expect(e).toBeInstanceOf(ManifestIdBaseMismatchError);
    return e as ManifestIdBaseMismatchError;
  }
  throw new Error("the merge was expected to refuse these slices");
}

describe("mergeManifestSlices", () => {
  it("places slices at the bases nextManifestIdBases gives", () => {
    const slices: ManifestSlice[] = [];
    for (const [path, fns, sites] of [
      ["/a.js", 2, 5],
      ["/b.js", 0, 3],
      ["/c.js", 4, 1],
    ] as const) {
      slices.push(slice(path, fns, sites, nextManifestIdBases(slices)));
    }
    expect(nextManifestIdBases(slices)).toEqual({
      functionIdBase: 6,
      siteIdBase: 9,
    });
    const merged = mergeManifestSlices(slices);
    expect(merged.functions).toHaveLength(6);
    expect(merged.sites).toHaveLength(9);
  });

  it("refuses a base below the slice's position in either id space alone", () => {
    const first = slice("/a.js", 2, 3, { functionIdBase: 0, siteIdBase: 0 });
    // Sites placed correctly, functions declared one too low.
    const fnLow = mismatch([
      first,
      slice("/b.js", 1, 1, { functionIdBase: 1, siteIdBase: 3 }),
    ]);
    expect(fnLow.kind).toBe("function");
    expect(fnLow.expected).toBe(2);
    expect(fnLow.actual).toBe(1);
    expect(fnLow.sliceIndex).toBe(1);
    // Functions placed correctly, sites declared one too low.
    const siteLow = mismatch([
      first,
      slice("/b.js", 1, 1, { functionIdBase: 2, siteIdBase: 2 }),
    ]);
    expect(siteLow.kind).toBe("site");
    expect(siteLow.expected).toBe(3);
    expect(siteLow.actual).toBe(2);
    expect(siteLow.sliceIndex).toBe(1);
    // And one too high, in the third slice.
    const siteHigh = mismatch([
      first,
      slice("/b.js", 1, 1, { functionIdBase: 2, siteIdBase: 3 }),
      slice("/c.js", 0, 1, { functionIdBase: 3, siteIdBase: 5 }),
    ]);
    expect(siteHigh.kind).toBe("site");
    expect(siteHigh.expected).toBe(4);
    expect(siteHigh.actual).toBe(5);
    expect(siteHigh.sliceIndex).toBe(2);
    expect(siteHigh.message).toContain("slice #2");
  });

  it("names its error, so a printed refusal says what refused", () => {
    // A caller that logs the refusal shows `String(error)`, which leads
    // with the name.
    const err = mismatch([
      slice("/a.js", 1, 0, { functionIdBase: 0, siteIdBase: 0 }),
      slice("/b.js", 1, 0, { functionIdBase: 0, siteIdBase: 0 }),
    ]);
    expect(err.name).toBe("ManifestIdBaseMismatchError");
    expect(String(err)).toMatch(
      /^ManifestIdBaseMismatchError: manifest slice #1 /,
    );
  });

  it("treats a slice without bases as based at 0", () => {
    const legacy = slice("/a.js", 2, 3);
    const merged = mergeManifestSlices([legacy]);
    expect(merged.functions).toHaveLength(2);
    expect(merged.sites).toHaveLength(3);
    // Second, its ids would resolve against the first slice: refused.
    const err = mismatch([
      slice("/a.js", 2, 3, { functionIdBase: 0, siteIdBase: 0 }),
      slice("/b.js", 1, 1),
    ]);
    expect(err.kind).toBe("function");
    expect(err.actual).toBe(0);
    // A slice declaring only its function base is checked on its sites.
    const sitesOnly = mismatch([
      slice("/a.js", 0, 3, { functionIdBase: 0, siteIdBase: 0 }),
      slice("/b.js", 1, 1, { functionIdBase: 0 }),
    ]);
    expect(sitesOnly.kind).toBe("site");
    expect(sitesOnly.actual).toBe(0);
  });

  it("de-duplicates paths, the first sight winning the index", () => {
    const a = slice("/a.js", 1, 1, { functionIdBase: 0, siteIdBase: 0 });
    const b = slice("/b.js", 1, 1, { functionIdBase: 1, siteIdBase: 1 });
    const aAgain = slice("/a.js", 1, 1, { functionIdBase: 2, siteIdBase: 2 });
    const merged = mergeManifestSlices([a, b, aAgain]);
    expect(merged.paths).toEqual(["/a.js", "/b.js"]);
    expect(merged.functions.map((f) => f.pathIndex)).toEqual([0, 1, 0]);
    expect(merged.sites.map((s) => s.pathIndex)).toEqual([0, 1, 0]);
  });

  it("merges sourcesContent and lineLengths by key, the first write winning", () => {
    const a: ManifestSlice = {
      ...slice("/a.js", 0, 1, { functionIdBase: 0, siteIdBase: 0 }),
      sourcesContent: { "/src/x.ts": "first x", "/src/y.ts": "first y" },
      lineLengths: { "/a.js": [3, 4] },
    };
    const b: ManifestSlice = {
      ...slice("/b.js", 0, 1, { functionIdBase: 0, siteIdBase: 1 }),
      sourcesContent: { "/src/x.ts": "second x", "/src/z.ts": "z" },
      lineLengths: { "/a.js": [9], "/b.js": [1, 2, 3] },
    };
    const merged = mergeManifestSlices([a, b]);
    expect(merged.sourcesContent).toEqual({
      "/src/x.ts": "first x",
      "/src/y.ts": "first y",
      "/src/z.ts": "z",
    });
    expect(merged.lineLengths).toEqual({
      "/a.js": [3, 4],
      "/b.js": [1, 2, 3],
    });
  });

  it("leaves sourcesContent and lineLengths out when no slice has any", () => {
    const merged = mergeManifestSlices([
      { ...slice("/a.js", 1, 1), sourcesContent: {}, lineLengths: {} },
    ]);
    expect(Object.keys(merged).sort()).toEqual(["functions", "paths", "sites"]);
    expect(Object.keys(mergeManifestSlices([])).sort()).toEqual([
      "functions",
      "paths",
      "sites",
    ]);
  });

  it("does not share line-length tables with the slices", () => {
    const a: ManifestSlice = {
      ...slice("/a.js", 0, 1),
      lineLengths: { "/a.js": [3, 4] },
    };
    const merged = mergeManifestSlices([a]);
    // A caller that reuses or edits its slice afterwards (a bundler's
    // rebuild) must not change a manifest it already merged.
    a.lineLengths!["/a.js"]!.push(5);
    expect(merged.lineLengths).toEqual({ "/a.js": [3, 4] });
  });
});
