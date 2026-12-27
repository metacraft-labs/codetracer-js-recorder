/**
 * Environment variable configuration for the CodeTracer JS runtime.
 *
 * All values are read once at init() time and cached for the duration
 * of the process.
 *
 * The recorder writes only the CTFS container, as every CodeTracer recorder
 * does — it never reads `CODETRACER_FORMAT` and never writes JSON.
 * Use `ct print` from `codetracer-trace-format-nim` to convert the
 * produced `.ct` bundle to human-readable JSON / text.
 *
 * `CODETRACER_JS_RECORDER_INCLUDE` and `CODETRACER_JS_RECORDER_EXCLUDE`
 * are CLI fallbacks for `--include` / `--exclude`. They select which
 * files are instrumented; the runtime never filters a second time.
 * {@link parseGlobList} is the one parser of those comma-separated lists.
 */

export interface RuntimeConfig {
  /** Output directory for traces. Default: "./ct-traces/" */
  outDir: string;
  /** When true, all runtime methods become no-ops. */
  disabled: boolean;
}

/**
 * Split a comma-separated glob list: trim spaces around each item and
 * drop empty items. An unset or empty value yields no patterns.
 *
 * This is how `CODETRACER_JS_RECORDER_INCLUDE` and
 * `CODETRACER_JS_RECORDER_EXCLUDE` are written (README, "Environment
 * variables").
 */
export function parseGlobList(raw: string | undefined): string[] {
  if (raw === undefined || raw === "") return [];
  return raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

/**
 * Read configuration from environment variables.
 *
 * - CODETRACER_JS_RECORDER_OUT_DIR — output directory (default: "./ct-traces/")
 * - CODETRACER_JS_RECORDER_DISABLED — if "true" / "1", runtime is disabled
 *
 * `CODETRACER_FORMAT` is NOT read — recorders write only CTFS.  The
 * legacy variable is intentionally
 * absent so accidental reliance on it surfaces as missing behaviour.
 */
export function readConfig(): RuntimeConfig {
  const outDir = process.env.CODETRACER_JS_RECORDER_OUT_DIR ?? "./ct-traces/";

  const disabledRaw = process.env.CODETRACER_JS_RECORDER_DISABLED;
  const disabled =
    disabledRaw === "true" || disabledRaw === "1" || disabledRaw === "TRUE";

  return { outDir, disabled };
}
