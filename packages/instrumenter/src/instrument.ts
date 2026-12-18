import { parseSync, printSync } from "@swc/core";
import type { ParserConfig } from "@swc/types";
import type { InstrumentOptions, InstrumentResult } from "./index.js";
import { DEFAULT_MAX_STEP_LOCALS } from "./index.js";
import { ManifestBuilder } from "./manifest.js";
import { recorderVersionDeclaration } from "./version.js";
import {
  LineColMapper,
  transformModule,
  setDeferredStepLocals,
  inlineDeferredStepLocals,
  STEP_LOCALS_PLACEHOLDER,
} from "./visitor.js";
import type { DeferredStepLocals, TransformContext } from "./visitor.js";
import { computeStepLocals } from "./scopes.js";
import {
  detectAndLoadSourceMap,
  SourceMapResolver,
  composeSourceMaps,
  stripSourceMappingURL,
  encodedMappingsOf,
} from "./sourcemap.js";

/**
 * Compute the SWC global base offset for this source code.
 *
 * SWC uses a global byte offset counter across parseSync calls.
 * When `comments: false`, module.span.start points to the first
 * non-comment token, not byte 0 of the source. We find where
 * that first token is in the source to compute the base offset
 * for byte 0.
 *
 * @param source The source code string
 * @param moduleSpanStart The module.span.start value from SWC
 * @returns The SWC offset value that corresponds to byte 0 of the source
 */
function computeSwcBaseOffset(source: string, moduleSpanStart: number): number {
  // Skip leading whitespace and line comments to find where SWC's
  // module.span.start points to in the source.
  //
  // Start after a leading byte order mark (U+FEFF): SWC leaves it out of
  // its spans, but the line starts the mapper indexes count its 3 UTF-8
  // bytes, so the base must subtract them too. The CLI reads files with
  // `fs.readFileSync(file, "utf-8")`, which keeps the mark. See
  // https://tc39.es/ecma262/#sec-white-space (U+FEFF is ZWNBSP).
  let pos = source.charCodeAt(0) === 0xfeff ? 1 : 0;
  const len = source.length;
  while (pos < len) {
    // Skip whitespace
    if (
      source[pos] === " " ||
      source[pos] === "\t" ||
      source[pos] === "\n" ||
      source[pos] === "\r"
    ) {
      pos++;
      continue;
    }
    // Skip line comments
    if (source[pos] === "/" && pos + 1 < len && source[pos + 1] === "/") {
      pos += 2;
      while (pos < len && source[pos] !== "\n") pos++;
      continue;
    }
    // Skip block comments
    if (source[pos] === "/" && pos + 1 < len && source[pos + 1] === "*") {
      pos += 2;
      while (pos < len - 1 && !(source[pos] === "*" && source[pos + 1] === "/"))
        pos++;
      if (pos < len - 1) pos += 2;
      continue;
    }
    // Found first non-comment, non-whitespace character
    break;
  }

  // pos is now the 0-based position of the first non-comment content, in
  // UTF-16 code units. module.span.start is the SWC offset for this
  // position, and SWC offsets count UTF-8 bytes (a comment before it may
  // hold multi-byte characters).
  // So: base = module.span.start - (the byte offset of pos)
  return moduleSpanStart - Buffer.byteLength(source.slice(0, pos), "utf-8");
}

/**
 * P2.3: compute the per-line byte-length table from a source string.
 *
 * `lineLengths[i]` is the byte count of source line `i+1` (1-based
 * line numbering matching the CTFS spec), excluding the trailing
 * `\n`.  An `\r\n` terminator contributes its `\r` to the line's
 * byte count, which keeps the table consistent with the column
 * offsets the SWC instrumenter emits (also byte offsets).  A file
 * that doesn't end with `\n` still has its final line counted.
 *
 * The output unit is "UTF-8 code units" (the JS `string.length`
 * counts UTF-16 code units, so we encode through `Buffer.byteLength`
 * to get the byte count the column-aware reader expects).
 *
 * See `codetracer-trace-format-spec/trace-events.md` §"paths.dat
 * per-line offset table — Layout A" for the on-wire layout these
 * counts populate.
 */
export function computeLineLengths(source: string): number[] {
  const lengths: number[] = [];
  let lineStart = 0;
  for (let i = 0; i < source.length; i++) {
    if (source.charCodeAt(i) === 0x0a /* '\n' */) {
      const line = source.slice(lineStart, i);
      lengths.push(Buffer.byteLength(line, "utf-8"));
      lineStart = i + 1;
    }
  }
  if (lineStart < source.length) {
    const line = source.slice(lineStart);
    lengths.push(Buffer.byteLength(line, "utf-8"));
  }
  return lengths;
}

/**
 * Resolve whether per-step local capture (M37) is enabled.
 *
 * The explicit option wins; otherwise `CODETRACER_JS_STEP_LOCALS` acts
 * as a process-wide kill switch (`0` / `false` / `off` disable it).  The
 * feature is on by default because a State panel that shows nothing on
 * a `return` line is the failure this exists to prevent.
 */
function resolveStepLocalsEnabled(explicit: boolean | undefined): boolean {
  if (explicit !== undefined) return explicit;
  const raw = process.env.CODETRACER_JS_STEP_LOCALS;
  if (raw === undefined) return true;
  const normalized = raw.trim().toLowerCase();
  return !(
    normalized === "0" ||
    normalized === "false" ||
    normalized === "off"
  );
}

/**
 * Resolve the per-step capture cap.
 *
 * A malformed or non-positive `CODETRACER_JS_MAX_STEP_LOCALS` falls back
 * to the default rather than disabling capture silently — an operator
 * typo should not quietly turn the feature off.
 */
function resolveMaxStepLocals(explicit: number | undefined): number {
  if (explicit !== undefined && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const raw = process.env.CODETRACER_JS_MAX_STEP_LOCALS;
  if (raw !== undefined) {
    const parsed = Number.parseInt(raw, 10);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return DEFAULT_MAX_STEP_LOCALS;
}

/**
 * Determine the SWC parser config based on the filename extension.
 */
function getParserConfig(filename: string): ParserConfig {
  if (filename.endsWith(".ts") || filename.endsWith(".tsx")) {
    return {
      syntax: "typescript",
      tsx: filename.endsWith(".tsx"),
    };
  }
  return {
    syntax: "ecmascript",
    jsx: filename.endsWith(".jsx"),
  };
}

/**
 * Write each deferred step-locals list in the place of the placeholder its
 * step call was printed with: `__ct.step(7, <placeholder>);` becomes
 * `__ct.step(7, [a, b]);`.
 *
 * The source map stays exact only if nothing the map describes follows a
 * placeholder on its line, so every placeholder must end its call
 * statement and its line, and every call must have been printed once.
 * When that does not hold, returns `null` and the caller prints the module
 * again with the lists inline.
 */
function printDeferredStepLocals(
  code: string,
  deferred: DeferredStepLocals,
): string | null {
  const pattern = new RegExp(
    `__ct\\.step\\((\\d+), ${STEP_LOCALS_PLACEHOLDER}\\);(?=\\r?\\n|$)`,
    "g",
  );
  let replaced = 0;
  let missing = false;
  const out = code.replace(pattern, (_match, id: string) => {
    const names = deferred.lists.get(Number(id));
    if (names === undefined) {
      missing = true;
      return _match;
    }
    replaced++;
    return `__ct.step(${id}, [${names.join(", ")}]);`;
  });
  if (missing || replaced !== deferred.calls.length) return null;
  if (out.includes(STEP_LOCALS_PLACEHOLDER)) return null;
  return out;
}

/**
 * Instrument a JavaScript/TypeScript source file by inserting
 * __ct.step/enter/ret calls via SWC transformation.
 */
export function instrument(
  code: string,
  options: InstrumentOptions,
): InstrumentResult {
  const { filename } = options;
  // The path this file is known by in the manifest and the output source
  // map. `filename` stays the path it is READ by (an external input
  // source map is found relative to it); the two differ when the caller
  // records paths relative to a bundle root, so the output does not
  // depend on where the bundle sits on disk.
  const recordedPath = options.recordedPath ?? filename;

  // Detect and load input source map (if any)
  const inputTraceMap = detectAndLoadSourceMap(
    code,
    filename,
    options.inputSourceMap,
  );
  const resolver = inputTraceMap ? new SourceMapResolver(inputTraceMap) : null;

  // Strip sourceMappingURL comment from source before parsing
  // (SWC doesn't need it and it would appear in the output)
  const cleanCode = inputTraceMap ? stripSourceMappingURL(code) : code;

  // Parse the source code into an SWC AST
  const parserConfig = getParserConfig(filename);
  const module = parseSync(cleanCode, {
    ...parserConfig,
    target: "es2022",
    comments: false,
  });

  // Build the line/col mapper for the (possibly cleaned) source.
  // SWC uses a global span offset counter across parseSync calls,
  // so we need to compute the base offset for this parse.
  //
  // The base offset is the SWC span value for byte 0 of the source.
  // We compute it from module.span.start and the position of the
  // first non-comment content in the source, since comments: false
  // causes module.span.start to skip leading comments.
  const baseOffset = computeSwcBaseOffset(cleanCode, module.span.start);
  const mapper = new LineColMapper(cleanCode, baseOffset);

  // Create manifest builder.  `idBases` places this file's ids inside
  // the manifest the caller will merge the slice into; the ids the
  // builder mints are baked into the emitted `__ct.*` calls below and
  // cannot be renumbered afterwards.
  const manifest = new ManifestBuilder(options.idBases);
  const pathIndex = manifest.addPath(recordedPath);
  // P2.3: register the per-line byte-length table for the source
  // we're instrumenting.  The native addon forwards this through
  // `register_path_with_line_lengths` so the CTFS writer's `paths.dat`
  // ships the Layout A line-length record the column-aware reader
  // needs to resolve `(line, column)` ↔ `global_position_index`
  // round-trips.  We use the cleaned source (sourceMappingURL
  // stripped) so the byte offsets match what SWC saw.
  manifest.setLineLengths(recordedPath, computeLineLengths(cleanCode));

  // If we have a source map resolver, register original source paths
  // and store sourcesContent
  if (resolver) {
    const sources = resolver.sources;
    const sourcesContent = resolver.sourcesContent;
    for (let i = 0; i < sources.length; i++) {
      const src = sources[i];
      if (src != null) {
        manifest.addPath(src);
        if (sourcesContent[i] != null) {
          manifest.setSourceContent(src, sourcesContent[i]!);
          // P2.3: derive a line-length table from the embedded
          // sourcesContent so column-aware decoding works even when
          // the original source isn't on disk (typical for bundled /
          // minified JS shipped with an inline sourceMap).
          manifest.setLineLengths(src, computeLineLengths(sourcesContent[i]!));
        }
      }
    }
  }

  // Build the resolveLocation function for the context
  const resolveLocation = (
    line: number,
    col: number,
  ): { pathIndex: number; line: number; col: number } => {
    if (resolver) {
      const orig = resolver.resolve(line, col);
      if (orig) {
        // Look up or register the original source path
        const origPathIndex = manifest.addPath(orig.source);
        return {
          pathIndex: origPathIndex,
          line: orig.line,
          col: orig.col,
        };
      }
    }
    // Fall back to generated-JS path and location
    return { pathIndex, line, col };
  };

  // M37: compute the per-step visible-locals map BEFORE any rewriting.
  // The analysis is keyed on original AST node identity and reads the
  // program's own declaration order, so it must see the untouched tree —
  // once `transformModule` has spliced `__ct.*` statements in, the
  // textual order it depends on no longer describes the user's code.
  const stepLocalsEnabled = resolveStepLocalsEnabled(options.stepLocals);
  const stepLocals =
    module.type === "Module" && stepLocalsEnabled
      ? computeStepLocals(module)
      : undefined;

  // Build transform context
  const ctx: TransformContext = {
    manifest,
    pathIndex,
    mapper,
    sourceMapResolver: resolver ?? undefined,
    resolveLocation,
    stepLocals,
    maxStepLocals: resolveMaxStepLocals(options.maxStepLocals),
  };

  // Transform the AST. The step calls' locals lists are printed after
  // codegen (`DeferredStepLocals` in visitor.ts) unless the source itself
  // names the placeholder they carry meanwhile.
  const deferred: DeferredStepLocals | null = cleanCode.includes(
    STEP_LOCALS_PLACEHOLDER,
  )
    ? null
    : { lists: new Map(), calls: [] };
  if (module.type === "Module") {
    setDeferredStepLocals(deferred);
    try {
      transformModule(module, ctx);
    } finally {
      setDeferredStepLocals(null);
    }
  } else {
    // Script mode — wrap body similar to module
    // For now, handle as module (SWC parseSync returns Module by default)
    throw new Error("Script mode not yet supported; use module mode.");
  }

  // Generate output code
  let output = printSync(module, {
    sourceMaps: true,
    filename: recordedPath,
  });
  if (deferred && deferred.calls.length > 0) {
    const code = printDeferredStepLocals(output.code, deferred);
    if (code !== null) {
      output = { ...output, code };
    } else {
      inlineDeferredStepLocals(deferred);
      output = printSync(module, { sourceMaps: true, filename: recordedPath });
    }
  }

  // Chain source maps if we had an input source map
  let finalMap = output.map;
  if (inputTraceMap && finalMap) {
    try {
      // The input map's raw JSON is needed for composition.
      // TraceMap doesn't expose the original JSON, so we reconstruct it
      // by passing the inputTraceMap's data through a re-serialization.
      // Build a raw source map object from the TraceMap
      const rawInputMap: Record<string, unknown> = {
        version: 3,
        sources: Array.from(inputTraceMap.sources),
        names: Array.from(inputTraceMap.names),
        mappings: encodedMappingsOf(inputTraceMap),
      };
      if (inputTraceMap.file) rawInputMap.file = inputTraceMap.file;
      if (inputTraceMap.sourcesContent) {
        rawInputMap.sourcesContent = Array.from(inputTraceMap.sourcesContent);
      }
      if (inputTraceMap.sourceRoot) {
        rawInputMap.sourceRoot = inputTraceMap.sourceRoot;
      }

      finalMap = composeSourceMaps(rawInputMap, finalMap);
    } catch {
      // If composition fails, fall back to just the output map
    }
  }

  // Declare the recorder version (see version.ts).
  // Appended after the last line, so no generated position the source
  // map describes moves.
  const body = output.code.endsWith("\n") ? output.code : `${output.code}\n`;
  return {
    code: `${body}${recorderVersionDeclaration()}\n`,
    map: finalMap,
    manifestSlice: manifest.build(),
  };
}
