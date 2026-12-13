/**
 * Source map utilities for the instrumenter.
 *
 * Handles detection, loading, and querying of input source maps,
 * and composing (chaining) with the instrumentation source map.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import {
  TraceMap,
  originalPositionFor,
  decodedMappings,
  encodedMappings,
  GREATEST_LOWER_BOUND,
} from "@jridgewell/trace-mapping";
import type {
  DecodedSourceMap,
  EncodedSourceMap,
  SourceMapSegment,
} from "@jridgewell/trace-mapping";

// Re-export TraceMap for use in instrument.ts
export { TraceMap };

/**
 * Get encoded mappings string from a TraceMap.
 */
export function encodedMappingsOf(map: TraceMap): string {
  return encodedMappings(map);
}

export interface OriginalLocation {
  source: string;
  line: number;
  col: number;
}

/**
 * An input source map, and the directory its `sources` are relative to.
 *
 * A source map names each source by a URL resolved against the map's own
 * URL (https://tc39.es/ecma426/#sec-sources), so the directory is part of
 * what a `sources` entry means: the map file's own directory for an
 * external map, and the generated file's for a map embedded in it or
 * handed over with it.
 */
export interface LoadedSourceMap {
  map: TraceMap;
  /** The absolute directory the map's `sources` are resolved against. */
  directory: string;
  /**
   * Whether {@link directory} is found from the generated file's own
   * directory, so that it moves with the file: an inline or handed-over
   * map, or a map file named by a relative URL. A map file named by an
   * absolute path stays where it is when the file moves, and so do the
   * files its relative entries name (see {@link SourceMapResolver}).
   */
  movesWithFile: boolean;
}

/**
 * A URL scheme (`file:`, `webpack:`, `http:`), per
 * https://url.spec.whatwg.org/#url-scheme-string. A one-letter "scheme" is
 * not one: it is a Windows drive letter (`C:\src\app.ts`).
 */
const URL_SCHEME = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;

/**
 * `reference` without its URL scheme, as a path whose separator is `/`.
 *
 * A `file:` URL becomes the path it names (percent-decoded, and on Windows
 * with its drive). Any other scheme (`webpack:///./src/app.ts`) is removed
 * and what follows it is read as a path, its leading slashes as one root
 * (`/./src/app.ts`). A reference without a scheme is read as a path as it
 * is.
 *
 * A backslash is a separator, as a URL parser reads it in the path of the
 * `file:` and `http(s):` URLs a map is read from
 * (https://url.spec.whatwg.org/#path-state): `..\..\x.ts` climbs two
 * directories on every platform. A backslash written escaped (`%5C`) in a
 * `file:` URL is not one; it is part of a file name.
 */
function withoutUrlScheme(reference: string): string {
  const scheme = URL_SCHEME.exec(reference);
  if (scheme !== null && scheme[1].length > 1) {
    if (scheme[1].toLowerCase() === "file") {
      try {
        return fileURLToPath(reference);
      } catch {
        // Not a valid file URL (a host on POSIX, say): fall through and
        // read what follows the scheme as a path, like any other scheme.
      }
    }
    return reference
      .slice(scheme[0].length)
      .replace(/\\/g, "/")
      .replace(/^\/+/, "/");
  }
  return reference.replace(/\\/g, "/");
}

/**
 * A source map's `sources` entry as a path, before it is resolved: its URL
 * scheme removed and its `sourceRoot` applied (see {@link withoutUrlScheme}).
 *
 * The `sourceRoot` is prepended to the entry, as a source map does to every
 * entry (ECMA-426 §9.3.1, DecodeSourceMapSources), except to an entry that
 * is already a rooted path, which the source map libraries leave as it is
 * (`@jridgewell/trace-mapping`, `source-map`). The result is rooted (an
 * absolute path, which names the same file wherever the map sits) when the
 * entry or the `sourceRoot` is, and relative to the map's directory
 * otherwise.
 */
function mapSourcePath(source: string, sourceRoot: string | undefined): string {
  const entry = withoutUrlScheme(source);
  // An empty `sourceRoot` is the absence of one, as the source map
  // libraries read it.
  const root =
    sourceRoot === undefined || sourceRoot === ""
      ? ""
      : withoutUrlScheme(sourceRoot);
  return root === "" || path.isAbsolute(entry) ? entry : path.join(root, entry);
}

/** `p` with `/` as its separator, whatever the platform's is. */
function toPosix(p: string): string {
  return p.split(path.sep).join("/");
}

/**
 * The absolute, normalised path of a source map's `sources` entry.
 *
 * In this order: a URL scheme is removed (from the entry and from the
 * map's `sourceRoot`); the `sourceRoot` is applied ({@link mapSourcePath});
 * the result is resolved against `mapDirectory`, the map's own directory;
 * and it is normalised, so it has no `.` or `..` segment. An entry that
 * climbs above the root stops there, as a URL path does.
 *
 * This is the path the manifest records (see {@link recordedMapSource} for
 * post-bundle instrumentation), and the trace's `files/` holds the source's
 * copy at that path without its root, so the copy can never land outside
 * `files/`.
 */
export function normaliseMapSource(
  source: string,
  sourceRoot: string | undefined,
  mapDirectory: string,
): string {
  return path.resolve(mapDirectory, mapSourcePath(source, sourceRoot));
}

/**
 * The path the manifest records for a source map's `sources` entry.
 *
 * Without a `recordingRoot`, the entry's absolute, normalised path
 * ({@link normaliseMapSource}).
 *
 * With one (post-bundle instrumentation, whose output must not depend on
 * where the bundle sits; see {@link recordingRootOf}), an entry the map
 * roots (`webpack:///./src/app.ts`, an absolute path or `sourceRoot`, a
 * `file:` URL) keeps that absolute path, since it names the same file
 * wherever the bundle is. A relative entry moves with the bundle, so it is
 * named relative to the root: the map directory's path from the root,
 * joined with the entry and normalised as a relative path. Never by way of
 * an absolute path, which stops at the filesystem root: an entry that
 * climbs above the bundle would then be named by how deep the bundle sits.
 * A relative name keeps its leading `..` segments, and the recorder copies
 * such a source under its file name alone.
 */
export function recordedMapSource(
  source: string,
  sourceRoot: string | undefined,
  mapDirectory: string,
  recordingRoot: string | undefined,
): string {
  const entry = mapSourcePath(source, sourceRoot);
  if (recordingRoot === undefined || path.isAbsolute(entry)) {
    return path.resolve(mapDirectory, entry);
  }
  const directory = path.relative(recordingRoot, path.resolve(mapDirectory));
  if (path.isAbsolute(directory)) {
    // The map is on another drive than the root (Windows): it has no path
    // from the root, so it does not move with the bundle either.
    return path.resolve(mapDirectory, entry);
  }
  return path.posix.normalize(
    path.posix.join(toPosix(directory), toPosix(entry)),
  );
}

/**
 * Where a file recorded under `recordedPath` (rather than under its own
 * `filename`) has its root: the directory `recordedPath` is relative to.
 *
 * Post-bundle instrumentation records each file by its path relative to
 * the bundle root, so the output does not depend on where the bundle
 * sits; a mapped source is then named relative to the same root, unless
 * the map roots it ({@link recordedMapSource}). Returns `undefined`, and
 * mapped sources are recorded by their absolute paths, when the file is
 * recorded under its own `filename` or an absolute path, and when
 * `recordedPath` is not a plain relative path that ends `filename` (it has
 * no such root).
 */
export function recordingRootOf(
  filename: string,
  recordedPath: string,
): string | undefined {
  if (recordedPath === filename || path.isAbsolute(recordedPath)) {
    return undefined;
  }
  const segments = recordedPath.split(/[\\/]/);
  if (segments.some((s) => s === "" || s === "." || s === "..")) {
    return undefined;
  }
  const file = path.resolve(filename);
  let root = file;
  for (let i = 0; i < segments.length; i++) root = path.dirname(root);
  return path.join(root, ...segments) === file ? root : undefined;
}

/**
 * Detect and load a source map for a given source file.
 *
 * Detection order:
 * 1. If `explicitSourceMap` is provided, use it directly
 * 2. Check for inline source map (data: URL in sourceMappingURL comment)
 * 3. Check for external source map (.map file referenced by sourceMappingURL comment)
 *
 * Returns the map and the directory its sources are relative to (see
 * {@link LoadedSourceMap}), or null when no map is found.
 */
export function detectAndLoadSourceMap(
  sourceCode: string,
  filename: string,
  explicitSourceMap?: string | object,
): LoadedSourceMap | null {
  // A map that is not a file of its own (handed over, or a data: URL)
  // is resolved against the generated file's directory, as a browser
  // resolves an inline map's sources against the script's URL.
  const fileDirectory = path.dirname(path.resolve(filename));
  const loaded = (map: TraceMap | null): LoadedSourceMap | null =>
    map === null
      ? null
      : { map, directory: fileDirectory, movesWithFile: true };

  // 1. Explicit source map provided
  if (explicitSourceMap) {
    try {
      const raw =
        typeof explicitSourceMap === "string"
          ? explicitSourceMap
          : JSON.stringify(explicitSourceMap);
      return loaded(new TraceMap(raw, filename));
    } catch {
      // Invalid source map; fall back to detection
    }
  }

  // 2. Check for sourceMappingURL comment
  const sourceMappingURLMatch = sourceCode.match(
    /\/\/[#@]\s*sourceMappingURL=(.+?)(?:\s*)$/m,
  );
  if (!sourceMappingURLMatch) {
    return null;
  }

  const url = sourceMappingURLMatch[1].trim();

  // 2a. Inline source map (data: URL)
  if (url.startsWith("data:")) {
    return loaded(loadInlineSourceMap(url, filename));
  }

  // 2b. External source map file
  return loadExternalSourceMap(url, filename);
}

/**
 * Load an inline source map from a data: URL.
 */
function loadInlineSourceMap(
  dataUrl: string,
  filename: string,
): TraceMap | null {
  try {
    // Expected format: data:application/json;base64,<base64-encoded-json>
    // or: data:application/json;charset=utf-8;base64,<base64-encoded-json>
    const base64Match = dataUrl.match(
      /^data:application\/json[^,]*;base64,(.+)$/,
    );
    if (base64Match) {
      const decoded = Buffer.from(base64Match[1], "base64").toString("utf-8");
      return new TraceMap(decoded, filename);
    }

    // Also support non-base64 data URLs (URL-encoded)
    const plainMatch = dataUrl.match(/^data:application\/json[^,]*,(.+)$/);
    if (plainMatch) {
      const decoded = decodeURIComponent(plainMatch[1]);
      return new TraceMap(decoded, filename);
    }

    return null;
  } catch {
    return null;
  }
}

/**
 * Load an external source map from a .map file. Its sources are relative
 * to the map file's own directory, wherever that is. A relative `mapUrl`
 * is resolved against the generated file's directory, so the map moves
 * with the file; an absolute one is a file of its own, which does not.
 */
function loadExternalSourceMap(
  mapUrl: string,
  filename: string,
): LoadedSourceMap | null {
  try {
    // Resolve the map URL relative to the source file
    const sourceDir = path.dirname(filename);
    const mapPath = path.resolve(sourceDir, mapUrl);

    if (!fs.existsSync(mapPath)) {
      return null;
    }

    const mapContent = fs.readFileSync(mapPath, "utf-8");
    return {
      map: new TraceMap(mapContent, mapPath),
      directory: path.dirname(mapPath),
      movesWithFile: !path.isAbsolute(mapUrl),
    };
  } catch {
    return null;
  }
}

/**
 * Create a SourceMapResolver that can resolve generated-JS positions to
 * original source positions using a TraceMap.
 */
export class SourceMapResolver {
  private traceMap: TraceMap;
  /**
   * The path recorded for each entry of the map's `sources` (null where
   * the entry is): {@link recordedMapSource}'s.
   */
  private recordedSources: (string | null)[];
  /**
   * Map from resolved source URLs (as returned by originalPositionFor,
   * which resolves them its own way) to the recorded paths of the
   * entries they came from.
   */
  private resolvedToRecorded: Map<string, string>;

  /**
   * @param loaded The map and the directory its sources are relative to.
   * @param recordingRoot The root the instrumented file is recorded
   *   relative to ({@link recordingRootOf}), if it is: its sources are then
   *   named relative to it too, unless the map roots them or stays where
   *   it is when the file moves ({@link LoadedSourceMap.movesWithFile}),
   *   which names them by their absolute paths.
   */
  constructor(loaded: LoadedSourceMap, recordingRoot?: string) {
    const traceMap = loaded.map;
    this.traceMap = traceMap;
    const sourceRoot = traceMap.sourceRoot ?? undefined;
    // A map that stays where it is names the same files wherever the
    // bundle sits: named from the root, they would differ by its depth.
    const root = loaded.movesWithFile ? recordingRoot : undefined;
    this.recordedSources = traceMap.sources.map((source) =>
      source == null
        ? null
        : recordedMapSource(source, sourceRoot, loaded.directory, root),
    );

    // TraceMap.resolvedSources is parallel to TraceMap.sources, and
    // originalPositionFor returns the resolved entry: index it back.
    this.resolvedToRecorded = new Map();
    const resolved = traceMap.resolvedSources;
    for (let i = 0; i < resolved.length; i++) {
      const r = resolved[i];
      const recorded = this.recordedSources[i];
      if (r != null && recorded != null && !this.resolvedToRecorded.has(r)) {
        this.resolvedToRecorded.set(r, recorded);
      }
    }
  }

  /**
   * Resolve a generated-code position (1-based line, 0-based col) to
   * the original source position.
   *
   * Returns the original location or null if resolution fails. The
   * returned source is the path the trace records for it (see
   * {@link normaliseMapSource}), never the map's raw entry.
   */
  resolve(genLine: number, genCol: number): OriginalLocation | null {
    const result = originalPositionFor(this.traceMap, {
      line: genLine,
      column: genCol,
    });

    if (result.source == null || result.line == null) {
      return null;
    }

    const recorded = this.resolvedToRecorded.get(result.source);
    if (recorded === undefined) {
      // Not one of the map's own entries (cannot happen: the library
      // only returns those); keep the generated position instead of
      // recording a path that was never resolved.
      return null;
    }

    return {
      source: recorded,
      line: result.line,
      col: result.column ?? 0,
    };
  }

  /**
   * The path recorded for each entry of the map's `sources`, null where
   * the entry is null.
   */
  get sources(): readonly (string | null)[] {
    return this.recordedSources;
  }

  /**
   * Get sourcesContent from the source map, if available.
   * Returns an array parallel to `sources`, with null for entries without content.
   */
  get sourcesContent(): readonly (string | null)[] {
    return this.traceMap.sourcesContent ?? [];
  }
}

/**
 * Compose (chain) an input source map with an output source map.
 *
 * Given:
 * - inputMap: maps generated-JS -> original source
 * - outputMap: maps instrumented-JS -> generated-JS
 *
 * Returns a composed map: instrumented-JS -> original source
 *
 * This is implemented by taking each mapping in the output map,
 * looking up its generated-JS position in the input map,
 * and replacing it with the original source position.
 * A position the input map gives no original source (code a bundler
 * or compiler added) maps to no original source in the composed map.
 */
export function composeSourceMaps(
  inputMapJson: string | object,
  outputMapJson: string,
): string {
  const inputMap = new TraceMap(
    typeof inputMapJson === "string"
      ? inputMapJson
      : JSON.stringify(inputMapJson),
  );
  const outputMap = new TraceMap(outputMapJson);

  // We'll build the composed map using @jridgewell/gen-mapping
  // Since we depend on it transitively, import dynamically
  // Actually, let's do it manually to avoid extra deps issues.
  // We'll modify the decoded output map segments in place.

  const outputDecoded = decodedMappings(outputMap);

  // A segment is a tuple: [genCol] or [genCol, sourceIdx, origLine, origCol] or with nameIdx
  type Segment =
    | [number]
    | [number, number, number, number]
    | [number, number, number, number, number];
  const composedMappings: Segment[][] = [];

  // Build composed sources list from the input map
  const inputSources = inputMap.sources;
  const inputSourcesContent = inputMap.sourcesContent ?? [];

  // Map from composed source index to source name
  const composedSources: string[] = [];
  const composedSourcesContent: (string | null)[] = [];
  const sourceIndexMap = new Map<string, number>();

  function getSourceIndex(source: string): number {
    let idx = sourceIndexMap.get(source);
    if (idx === undefined) {
      idx = composedSources.length;
      composedSources.push(source);
      // Try to find the content from the input map
      const inputIdx = inputSources.indexOf(source);
      composedSourcesContent.push(
        inputIdx >= 0 ? (inputSourcesContent[inputIdx] ?? null) : null,
      );
      sourceIndexMap.set(source, idx);
    }
    return idx;
  }

  for (const line of outputDecoded) {
    const composedLine: Segment[] = [];
    for (const segment of line) {
      if (segment.length === 1) {
        // No source mapping, just column offset
        composedLine.push([segment[0]]);
        continue;
      }

      // segment: [genCol, sourceIdx, origLine, origCol, nameIdx?]
      const genCol = segment.length >= 4 ? segment[3] : 0;
      const genLine = segment.length >= 3 ? segment[2] : 0;

      // Look up this position in the input map
      // The output map's "original" positions are generated-JS positions
      // relative to the input source (which has a source map).
      // genLine is 0-based in decoded mappings, but originalPositionFor expects 1-based.
      const origPos = originalPositionFor(inputMap, {
        line: genLine + 1,
        column: genCol,
      });

      if (origPos.source != null && origPos.line != null) {
        const srcIdx = getSourceIndex(origPos.source);
        const composed: [number, number, number, number] = [
          segment[0], // generated column (in the instrumented output)
          srcIdx,
          origPos.line - 1, // back to 0-based for decoded mappings
          origPos.column ?? 0,
        ];
        composedLine.push(composed);
      } else {
        // The input map gives this position no original source (it does
        // not cover it, or covers it with a one-field segment): code with
        // no original source, such as a bundler's footer. Keep only the
        // generated column, the segment that says so (Note 2 of
        // https://tc39.es/ecma426/#sec-mappings). The segment as it was
        // would attribute the code to an unrelated original file: its
        // source index counts in the output map's `sources`, but is read
        // below as an index into `composedSources`. Dropping it would
        // not do either: a lookup would then take the segment before it
        // on the line, and attribute the code to that segment's source.
        composedLine.push([segment[0]]);
      }
    }
    composedMappings.push(composedLine);
  }

  // Build the composed source map object
  // We need to encode the decoded mappings back to VLQ.
  // Use @jridgewell/gen-mapping for this.
  // Since we have @jridgewell/source-map as a dependency, we can use it.
  // Actually, let's just build the raw source map and use @jridgewell/source-map to encode.

  // For simplicity, use the SourceMapGenerator approach
  const {
    GenMapping,
    toEncodedMap,
    addMapping,
    setSourceContent,
  } = require("@jridgewell/gen-mapping");
  const gen = new GenMapping({ file: outputMap.file ?? undefined });

  for (let lineIdx = 0; lineIdx < composedMappings.length; lineIdx++) {
    const line = composedMappings[lineIdx];
    for (const segment of line) {
      if (segment.length === 1) {
        addMapping(gen, {
          generated: { line: lineIdx + 1, column: segment[0] },
        });
      } else {
        const source = composedSources[segment[1] as number];
        addMapping(gen, {
          generated: { line: lineIdx + 1, column: segment[0] },
          source: source,
          original: {
            line: (segment[2] as number) + 1,
            column: segment[3] as number,
          },
        });
      }
    }
  }

  // Set sources content
  for (let i = 0; i < composedSources.length; i++) {
    if (composedSourcesContent[i] != null) {
      setSourceContent(gen, composedSources[i], composedSourcesContent[i]);
    }
  }

  const encoded = toEncodedMap(gen);
  return JSON.stringify(encoded);
}

/**
 * Strip the sourceMappingURL comment from source code so it doesn't
 * interfere with the instrumented output.
 */
export function stripSourceMappingURL(code: string): string {
  return code.replace(/\/\/[#@]\s*sourceMappingURL=.+$/m, "").trimEnd();
}
