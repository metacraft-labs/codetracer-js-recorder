/**
 * Read the values a `record` run wrote back out of `ct-print --full`.
 *
 * The generated runner (`generateRunner` in `packages/cli/src/record-cmd.ts`)
 * encodes each value as `{ typeKind, value }`. The native addon writes the
 * kinds the trace format has a record for as that record, flattens an
 * object or an array to the placeholder `{...}` / `[...]`, and keeps a
 * value of any other kind (a Map's `TableKind`, a `Set`) as a Raw record
 * whose text is the runner's encoding as JSON. A Map or a Set is therefore
 * where the runner's own limits (string length, depth, breadth, cycles)
 * show in a recording.
 */

import type { CtFullValue } from "../helpers/ct-print.js";

/** One value as the generated runner encodes it. */
export interface RunnerValue {
  typeKind: string;
  value: unknown;
}

/** A Map entry as the generated runner encodes it. */
export interface RunnerEntry {
  key: RunnerValue;
  value: RunnerValue;
}

/** The runner's encoding a Raw record of the trace carries as JSON. */
export function runnerEncoding(recorded: CtFullValue): unknown {
  if (recorded.kind !== "Raw" || recorded.r === undefined) {
    throw new Error(`not a Raw record: ${JSON.stringify(recorded)}`);
  }
  return JSON.parse(recorded.r);
}
