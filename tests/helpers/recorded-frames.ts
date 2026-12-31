/**
 * Record a program with the CLI, decode it with `ct-print --full`, and
 * derive each step's frame from the call records alone, as the replay does
 * (each call covers the steps from its `entry_step` to its `exit_step`).
 * Deriving the frames here, rather than reading ct-print's, lets a test
 * rebuild a recording as it would have been without a fix and show that
 * its predicate rejects it.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { spawnSync } from "node:child_process";
import { expect } from "vitest";
import {
  ctPrintFull,
  type CtFullBundle,
  type CtFullEvent,
} from "./ct-print.js";

const PROJECT_ROOT = path.resolve(__dirname, "../..");
const CLI_PATH = path.join(PROJECT_ROOT, "packages/cli/dist/index.js");

export type CallEntry = Extract<CtFullEvent, { kind: "call_entry" }>;
export type CallExit = Extract<CtFullEvent, { kind: "call_exit" }>;
export type Step = Extract<CtFullEvent, { kind: "step" }>;

/** A step with the frame derived from the call records. */
export interface FramedStep {
  index: number;
  line: number;
  column?: number;
  depth: number;
  fn: string;
}

/** Record `source` as `<name>.js` and decode the recording. */
export function record(
  dir: string,
  name: string,
  source: string,
): CtFullBundle {
  const file = path.join(dir, `${name}.js`);
  fs.writeFileSync(file, source);
  const outDir = path.join(dir, `${name}-trace`);
  const run = spawnSync(
    process.execPath,
    [CLI_PATH, "record", file, "--out-dir", outDir],
    { cwd: dir, encoding: "utf-8", timeout: 60000 },
  );
  const found: string[] = [];
  const walk = (d: string) => {
    if (!fs.existsSync(d)) return;
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.name.endsWith(".ct")) found.push(p);
    }
  };
  walk(outDir);
  expect(found, `a .ct recording (${run.stdout}${run.stderr})`).toHaveLength(1);
  return ctPrintFull(found[0]);
}

/**
 * Each step's frame, derived as the replay derives it: the innermost call
 * whose `[entry_step, exit_step]` covers the step. `calls` is the recording's
 * call records, possibly rewritten by a negative control.
 */
export function framedSteps(
  bundle: CtFullBundle,
  calls: CallEntry[],
): FramedStep[] {
  const steps = bundle.events.filter(
    (e): e is Step => e.kind === "step" && e.step_kind !== "sekThreadStart",
  );
  return steps.map((s) => {
    const covering = calls.filter(
      (c) => c.entry_step <= s.step_index && s.step_index <= c.exit_step,
    );
    const innermost = covering.reduce((a, c) => (c.depth > a.depth ? c : a));
    return {
      index: s.step_index,
      line: s.line,
      column: (s as { column?: number }).column,
      depth: innermost.depth,
      fn: innermost.function,
    };
  });
}

export function callsOf(bundle: CtFullBundle): CallEntry[] {
  return bundle.events.filter((e): e is CallEntry => e.kind === "call_entry");
}

/** The calls with those of `unwound` left open to the end of the trace. */
export function leftOpen(bundle: CtFullBundle, unwound: string[]): CallEntry[] {
  const last = Math.max(
    ...bundle.events
      .filter((e): e is Step => e.kind === "step")
      .map((s) => s.step_index),
  );
  return callsOf(bundle).map((c) =>
    unwound.includes(c.function) ? { ...c, exit_step: last } : c,
  );
}

export function firstStepOn(steps: FramedStep[], line: number): FramedStep {
  const step = steps.find((s) => s.line === line);
  expect(step, `a step on line ${line}`).toBeDefined();
  return step!;
}
