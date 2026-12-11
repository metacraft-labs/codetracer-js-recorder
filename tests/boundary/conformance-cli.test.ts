/**
 * The usage handling of the conformance suite's command,
 * `ct-boundary-conformance` (`packages/boundary-conformance/src/cli.ts`, run
 * as shipped in `dist/cli.js`; CodeTracer's JS-Boundary-Recording
 * specification §9.9): which command lines it refuses as usage errors, and
 * with what reason, and what `--version`, `--help` and `fixtures` print.
 *
 * No mocks: every test runs the shipped command as a child process. None
 * launches a browser: each command line either fails in argument parsing or
 * prints and exits at once, and a `--build` that does not exist is given
 * only where parsing fails before the build is looked at. A usage error
 * exits 2, as a harness that could not run does, so it is told apart by
 * what it prints on stderr: the reason, then the usage, which nothing else
 * prints.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { FIXTURES } from "../../packages/boundary-conformance/src/index.js";

const REPO_ROOT = path.resolve(__dirname, "..", "..");
const PACKAGE_DIR = path.join(REPO_ROOT, "packages/boundary-conformance");
const CONFORMANCE_CLI = path.join(PACKAGE_DIR, "dist/cli.js");
/** A hang guard for one run: every command line here ends at once. */
const RUN_TIMEOUT_MS = 30_000;
/** What the command's every line on stderr begins with. */
const PREFIX = "ct-boundary-conformance: ";
/** The commands, in the order the usage lists them. */
const COMMANDS = ["record", "replay", "noninterference", "fixtures"];

const tmpDirs: string[] = [];
/** A build directory that does not exist. */
let missing = "";
/** The usage, as `--help` prints it. */
let usage = "";

/** What a run of the command printed, and its exit status. */
interface Run {
  status: number | null;
  stdout: string;
  stderr: string;
}

/** Run the shipped command with `args`. */
function run(args: readonly string[]): Run {
  const r = spawnSync(process.execPath, [CONFORMANCE_CLI, ...args], {
    encoding: "utf-8",
    timeout: RUN_TIMEOUT_MS,
  });
  // A run that could not start, or was stopped at the timeout.
  if (r.error !== undefined) throw r.error;
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

/**
 * Run `args`, which must be a usage error: exit status 2, nothing on
 * stdout, and on stderr the reason, then the usage. Returns the reason.
 */
function usageError(args: readonly string[]): string {
  const r = run(args);
  const what = `${args.join(" ")}: ${r.stderr}`;
  expect(r.status, what).toBe(2);
  expect(r.stdout, what).toBe("");
  expect(r.stderr.startsWith(PREFIX), what).toBe(true);
  const end = r.stderr.indexOf("\n");
  // Only a usage error prints the usage: a harness that could not run
  // prints its reason alone, with the same exit status.
  expect(r.stderr.slice(end + 1), what).toBe(usage);
  return r.stderr.slice(PREFIX.length, end);
}

/**
 * A complete command line for `command`, then `extra`. Its build does not
 * exist, which argument parsing never looks at.
 */
function line(command: string, ...extra: string[]): string[] {
  return [command, "--build", missing, "--level", "0", ...extra];
}

/** The version `packages/boundary-conformance/package.json` declares. */
function packageVersion(): string {
  const manifest = path.join(PACKAGE_DIR, "package.json");
  const text = fs.readFileSync(manifest, "utf-8");
  return (JSON.parse(text) as { version: string }).version;
}

beforeAll(() => {
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "ct-conformance-cli-"));
  tmpDirs.push(work);
  missing = path.join(work, "no-such-build");
  usage = run(["--help"]).stdout;
  // Every usage error is held to it, so it must be the usage.
  expect(usage).toMatch(/^usage: ct-boundary-conformance /);
});

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("the ct-boundary-conformance command's usage", () => {
  it("conformance_cli_prints_its_version_and_exits_0", () => {
    const version = packageVersion();
    expect(version).toMatch(/^\d+\.\d+\.\d+/);
    expect(run(["--version"])).toEqual({
      status: 0,
      stdout: `${version}\n`,
      stderr: "",
    });
  });

  it("conformance_cli_help_prints_the_usage_of_every_command_and_exits_0", () => {
    const help = run(["--help"]);
    expect(help.status).toBe(0);
    expect(help.stderr).toBe("");
    // A line for each command, then one for --version, each naming the
    // program first.
    const lines = help.stdout.trimEnd().split("\n");
    const named = lines.map((l) => {
      const words = l
        .replace(/^usage:/, "")
        .trim()
        .split(" ");
      expect(words[0], l).toBe("ct-boundary-conformance");
      return words[1];
    });
    expect(named).toEqual([...COMMANDS, "--version"]);
    // -h is --help.
    expect(run(["-h"])).toEqual(help);
  });

  it("conformance_cli_refuses_a_concurrency_or_a_timeout_below_1", () => {
    for (const flag of ["--concurrency", "--timeout-ms"]) {
      // The rest of the line is complete: the value is the reason.
      for (const value of ["0", "-1"]) {
        expect(usageError(line("record", flag, value))).toBe(
          `${flag} "${value}" is not a positive integer`,
        );
      }
      // Negative control: 1 is taken, and parsing goes on to the line's
      // next problem, the missing --level.
      const control = ["record", "--build", missing, flag, "1"];
      expect(usageError(control)).toBe("--level is required");
    }
  });

  it("conformance_cli_refuses_a_concurrency_or_a_timeout_that_is_not_a_safe_integer", () => {
    const refused: [string, string][] = [
      ["--timeout-ms", "1.5"],
      // Infinity.
      ["--concurrency", "1e400"],
      // 2^53 + 1, which a number cannot hold: it reads as 2^53.
      ["--timeout-ms", "9007199254740993"],
      ["--concurrency", "two"],
    ];
    for (const [flag, value] of refused) {
      expect(usageError(line("record", flag, value))).toBe(
        `${flag} "${value}" is not a positive integer`,
      );
    }
    // Negative control: an integer in exponent notation, and the largest
    // safe integer, are taken, and parsing goes on to the line's next
    // problem.
    const taken: [string, string][] = [
      ["--concurrency", "1e3"],
      ["--timeout-ms", "9007199254740991"],
    ];
    for (const [flag, value] of taken) {
      const control = ["record", "--build", missing, flag, value];
      expect(usageError(control)).toBe("--level is required");
    }
  });

  it("conformance_cli_refuses_a_level_other_than_0_or_1", () => {
    expect(usageError(["record", "--build", missing, "--level", "2"])).toBe(
      '--level "2" is not 0 or 1',
    );
    // Negative control: 1 is taken, and parsing goes on to the line's next
    // problem, the unknown fixture.
    const control = ["record", "--build", missing, "--level", "1"];
    expect(usageError([...control, "--fixture", "nope"])).toBe(
      'no fixture named "nope"',
    );
  });

  it("conformance_cli_requires_a_build", () => {
    expect(usageError(["record", "--level", "0"])).toBe("--build is required");
    // Negative control: with a build, parsing goes on to the missing --level.
    expect(usageError(["record", "--build", missing])).toBe(
      "--level is required",
    );
  });

  it("conformance_cli_refuses_an_unknown_fixture", () => {
    expect(usageError(line("record", "--fixture", "nope"))).toBe(
      'no fixture named "nope"',
    );
    // Negative control: a known fixture is taken, and parsing goes on to the
    // line's next problem, the lone secret.
    const known = ["--fixture", "sensitive-login", "--secret-a", "Ab3@ex.com"];
    expect(usageError(line("noninterference", ...known))).toBe(
      "--secret-a and --secret-b go together",
    );
  });

  it("conformance_cli_refuses_one_secret_without_the_other", () => {
    for (const flag of ["--secret-a", "--secret-b"]) {
      const alone = line("noninterference", flag, "Ab3@ex.com");
      expect(usageError(alone)).toBe("--secret-a and --secret-b go together");
    }
    // Negative control: together they pass this check, and parsing goes on
    // to compare them: two of different lengths are refused for that.
    const secrets = ["--secret-a", "Ab3@ex.com", "--secret-b", "ab3@ex.co"];
    expect(usageError(line("noninterference", ...secrets))).toBe(
      "the secrets differ in UTF-16 length (10 and 9)",
    );
  });

  it("conformance_cli_refuses_two_equal_secrets", () => {
    const same = ["--secret-a", "Ab3@ex.com", "--secret-b", "Ab3@ex.com"];
    expect(usageError(line("noninterference", ...same))).toBe(
      "the two secrets are the same",
    );
    // Negative control: two secrets of one shape that differ are taken, and
    // parsing goes on to the line's next problem.
    const differ = ["--secret-a", "Ab3@ex.com", "--secret-b", "ab3@ex.com"];
    const control = line("noninterference", ...differ, "--fixture", "counter");
    expect(usageError(control)).toMatch(
      /^the fixture "counter" has no sensitive fields;/,
    );
  });

  it("conformance_cli_refuses_noninterference_on_a_fixture_without_sensitive_fields", () => {
    const sensitive = FIXTURES.filter((f) => f.sensitive !== undefined);
    const names = sensitive.map((f) => f.name);
    // Vacuity guards: counter is a fixture, without sensitive fields, and
    // some fixtures have them.
    const counter = FIXTURES.find((f) => f.name === "counter");
    expect(counter?.name).toBe("counter");
    expect(counter?.sensitive).toBeUndefined();
    expect(names.length).toBeGreaterThan(0);
    const runs = `the non-interference leg runs ${names.join(", ")}`;
    const why = `the fixture "counter" has no sensitive fields; ${runs}`;
    const alone = line("noninterference", "--fixture", "counter");
    expect(usageError(alone)).toBe(why);
    // Negative control: a fixture with sensitive fields passes the check,
    // which then refuses the one after it.
    const fixtures = ["--fixture", names[0], "--fixture", "counter"];
    expect(usageError(line("noninterference", ...fixtures))).toBe(why);
  });

  it("conformance_cli_refuses_the_secrets_on_a_command_other_than_noninterference", () => {
    // Secrets noninterference would take, on a complete record line: the
    // first secret flag is the reason, whichever it is.
    const ab = ["--secret-a", "Ab3@ex.com", "--secret-b", "ab3@ex.com"];
    const ba = ["--secret-b", "ab3@ex.com", "--secret-a", "Ab3@ex.com"];
    expect(usageError(line("record", ...ab))).toBe(
      "--secret-a is for noninterference",
    );
    expect(usageError(line("record", ...ba))).toBe(
      "--secret-b is for noninterference",
    );
    // So on a replay line. This one has no --build, so that it fails in
    // parsing even were the flag taken: the replay leg launches its browser
    // before it looks at the build.
    expect(usageError(["replay", "--secret-a", "Ab3@ex.com"])).toBe(
      "--secret-a is for noninterference",
    );
    // Negative control: noninterference takes the same flags, and parsing
    // goes on to the line's next problem.
    const control = line("noninterference", ...ab, "--fixture", "counter");
    expect(usageError(control)).toMatch(
      /^the fixture "counter" has no sensitive fields;/,
    );
  });

  it("conformance_cli_fixtures_takes_no_arguments", () => {
    for (const extra of [["extra"], ["--fixture", "counter"]]) {
      expect(usageError(["fixtures", ...extra])).toBe(
        "fixtures takes no arguments",
      );
    }
    // Negative control: alone, it prints the fixtures and exits 0.
    const listed = run(["fixtures"]);
    expect(listed.status).toBe(0);
    expect(listed.stderr).toBe("");
    const fixtures = JSON.parse(listed.stdout) as unknown[];
    expect(fixtures.length).toBe(FIXTURES.length);
  });

  it("conformance_cli_refuses_an_unknown_argument_or_a_flag_without_its_value", () => {
    const cases: [string[], string][] = [
      [line("record", "--verbose"), 'unknown argument "--verbose"'],
      [line("record", "extra"), 'unknown argument "extra"'],
      // A flag last on the line, with no value after it.
      [line("record", "--out"), "--out needs a value"],
      [line("noninterference", "--secret-b"), "--secret-b needs a value"],
      [["record", "--level", "0", "--build"], "--build needs a value"],
      // A command that is not one, and none at all.
      [["recrod", "--build", missing], 'unknown command "recrod"'],
      [[], "no command"],
    ];
    expect(cases.map(([args]) => usageError(args))).toEqual(
      cases.map(([, reason]) => reason),
    );
  });
});
