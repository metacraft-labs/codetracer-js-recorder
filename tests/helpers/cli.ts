/**
 * Run the built CLI (`packages/cli/dist/index.js`, written by `npm run
 * build`) as a child process, the way a user or a deploy script runs it,
 * and record programs through it.
 *
 * The child runs asynchronously (`runCommand`), so a slow recording never
 * blocks the vitest worker's event loop (see `run.ts`).
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { runCommand, type RunResult } from "./run.js";

export const REPO_ROOT = path.resolve(__dirname, "..", "..");
export const CLI_PATH = path.join(
  REPO_ROOT,
  "packages",
  "cli",
  "dist",
  "index.js",
);

/**
 * The variables the recorder reads (`CODETRACER_JS_RECORDER_*`, the step
 * budget and the autoformat switches). Each run starts with them removed,
 * so a value exported in the shell that runs the suite cannot change what
 * a test observes; a test sets the ones it is about.
 */
const RECORDER_VARIABLES = /^(CODETRACER_JS_|CT_AUTOFORMAT)/;

export interface CliOptions {
  /** Working directory of the CLI (default: the repository root). */
  cwd?: string;
  /** Variables to set in the CLI's environment. */
  env?: Record<string, string>;
  /** Kill the CLI after this long (default: 60 s, a hang guard only). */
  timeoutMs?: number;
}

/** Run `codetracer-js-recorder <args...>` and collect what it printed. */
export async function runCli(
  args: readonly string[],
  options: CliOptions = {},
): Promise<RunResult> {
  if (!fs.existsSync(CLI_PATH)) {
    throw new Error(`CLI not built at ${CLI_PATH}: run \`npm run build\``);
  }
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!RECORDER_VARIABLES.test(name)) env[name] = value;
  }
  Object.assign(env, options.env);
  return runCommand(process.execPath, [CLI_PATH, ...args], {
    timeoutMs: options.timeoutMs ?? 60_000,
    cwd: options.cwd ?? REPO_ROOT,
    env,
  });
}

/** What `record` did, and the trace directory it reported, if any. */
export interface Recording extends RunResult {
  /** The directory after `Trace written to:` on stdout. */
  traceDir?: string;
}

/**
 * Run `record <args...>` and pick the trace directory out of its report.
 * Does not insist on success: tests of failures inspect the result.
 */
export async function record(
  args: readonly string[],
  options: CliOptions = {},
): Promise<Recording> {
  const result = await runCli(["record", ...args], options);
  const match = result.stdout.match(/Trace written to:\s*(.+)/);
  return { ...result, traceDir: match?.[1].trim() };
}

/**
 * The trace directory of a recording that must have succeeded, with the
 * CLI's output in the failure message when it did not.
 */
export function traceDirOf(recording: Recording): string {
  if (recording.status !== 0 || recording.traceDir === undefined) {
    throw new Error(
      `record failed (status ${recording.status}, signal ${recording.signal})\n` +
        `stdout:\n${recording.stdout}\nstderr:\n${recording.stderr}`,
    );
  }
  return recording.traceDir;
}
