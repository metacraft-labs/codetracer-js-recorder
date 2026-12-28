/**
 * Resolve `--include` / `--exclude` against their environment-variable
 * fallbacks.
 *
 * README, "Environment variables": each variable is the fallback for its
 * flag, and the flag wins when both are given. The two kinds are
 * independent: `--include` replaces only `CODETRACER_JS_RECORDER_INCLUDE`,
 * `--exclude` only `CODETRACER_JS_RECORDER_EXCLUDE`.
 *
 * The comma-separated lists are parsed by `parseGlobList` from
 * `@codetracer/runtime`, so spaces around commas and empty items are
 * ignored in one place.
 */

import { parseGlobList } from "@codetracer/runtime";

/**
 * The glob patterns for one filter kind: the flag values when any were
 * given, otherwise the parsed environment variable.
 */
export function globsFromFlagOrEnv(
  fromFlag: readonly string[],
  envValue: string | undefined,
): string[] {
  return fromFlag.length > 0 ? [...fromFlag] : parseGlobList(envValue);
}
