/**
 * The CLI's top level (`packages/cli/src/index.ts`): `--version` and its
 * `-V` alias, the usage text (`--help`, `-h`, or no command at all), the
 * refusal of an unknown command, and that every documented command reaches
 * its own implementation.
 *
 * Every case runs the built CLI as a child process, as a user does.
 */

import { describe, it, expect } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import { REPO_ROOT, runCli } from "../helpers/cli.js";

const CLI_VERSION = (
  JSON.parse(
    fs.readFileSync(path.join(REPO_ROOT, "packages/cli/package.json"), "utf-8"),
  ) as { version: string }
).version;

/** The commands the usage text documents, in the order it lists them. */
const COMMANDS = [
  "instrument",
  "record",
  "read-spans",
  "boundary-shim",
  "bundle-manifest",
];

describe("cli_version", () => {
  it.each(["--version", "-V"])(
    "%s prints the CLI package's version and exits 0",
    async (flag) => {
      const r = await runCli([flag]);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toBe(`codetracer-js-recorder ${CLI_VERSION}\n`);
      expect(r.stderr).toBe("");
    },
  );
});

describe("cli_usage", () => {
  it.each([[[]], [["--help"]], [["-h"]]])(
    "%j prints the usage of every command and exits 0",
    async (args) => {
      const r = await runCli(args);
      expect(r.status, r.stderr).toBe(0);
      expect(r.stdout).toMatch(/^Usage:\n/);
      for (const command of COMMANDS) {
        expect(r.stdout).toContain(`codetracer-js-recorder ${command} `);
      }
      expect(r.stderr).toBe("");
    },
  );
});

describe("cli_unknown_command", () => {
  it("is refused with exit status 1, naming the command", async () => {
    const r = await runCli(["frobnicate", "x"]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain("Unknown command 'frobnicate'");
    expect(r.stdout).toBe("");
  });
});

describe("cli_dispatch", () => {
  // Each command, run without its required argument, answers with its own
  // usage error: proof that the top level handed it the arguments.
  it.each([
    ["instrument", "Error: <src> argument is required."],
    ["record", "Error: <file> argument is required."],
    ["read-spans", "Usage: codetracer-js-recorder read-spans "],
    ["boundary-shim", "at least one HTML file or directory is required"],
    ["bundle-manifest", "the bundle directory is required"],
  ])("%s reaches its own implementation", async (command, message) => {
    const r = await runCli([command]);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain(message);
    expect(r.stderr).not.toContain("Unknown command");
  });
});
