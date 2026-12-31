/**
 * `record` starts the program with the Node it runs on, also when that Node
 * was started through the dynamic loader, as the `node` wrapper in
 * CodeTracer's Linux package starts it.
 */

import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { nodeExecutable } from "../../packages/cli/src/node-executable.js";

const CLI = path.resolve(__dirname, "../../packages/cli/dist/index.js");

/** The loader an ELF executable asks for (its PT_INTERP segment). */
function loaderOf(executable: string): string {
  const elf = fs.readFileSync(executable);
  const headers = Number(elf.readBigUInt64LE(32));
  for (let i = 0; i < elf.readUInt16LE(56); i++) {
    const at = headers + i * elf.readUInt16LE(54);
    if (elf.readUInt32LE(at) !== 3) continue;
    const start = Number(elf.readBigUInt64LE(at + 8));
    const size = Number(elf.readBigUInt64LE(at + 32));
    return elf.toString("utf-8", start, start + size - 1);
  }
  throw new Error(`${executable} names no loader`);
}

describe("nodeExecutable", () => {
  it("is this process's executable", () => {
    expect(nodeExecutable()).toBe(process.execPath);
    expect(nodeExecutable("/usr/bin/node", "node")).toBe("/usr/bin/node");
  });

  it("is argv0 when the loader is the executable", () => {
    for (const loader of [
      "/opt/app/bin/ld-linux-x86-64.so.2",
      "/lib/ld-linux-aarch64.so.1",
      "/lib/ld-musl-x86_64.so.1",
    ]) {
      expect(nodeExecutable(loader, "/opt/app/bin/node")).toBe(
        "/opt/app/bin/node",
      );
      // Nothing better is known.
      expect(nodeExecutable(loader, "node")).toBe(loader);
    }
  });
});

describe.runIf(process.platform === "linux")("record", () => {
  it("records under a Node started through the loader", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-loader-"));
    try {
      const program = path.join(dir, "hello.js");
      fs.writeFileSync(program, 'console.log("ran " + (40 + 2));\n');
      const run = spawnSync(
        loaderOf(process.execPath),
        [
          ...["--argv0", process.execPath, process.execPath],
          ...[CLI, "record", program, "-o", path.join(dir, "out")],
        ],
        { encoding: "utf-8", timeout: 60_000 },
      );
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain("ran 42");
      expect(fs.existsSync(path.join(dir, "out", "trace-1", "hello.ct"))).toBe(
        true,
      );
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
