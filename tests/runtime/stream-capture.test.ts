/**
 * Stream capture (`packages/runtime/src/io-capture.ts`): under Node a
 * recording captures the program's output at `process.stdout` /
 * `process.stderr`, so a Write event holds exactly the text written —
 * console output with its newline and formatting, and the writes that
 * bypass the console (`process.stdout.write`). The program's own output
 * must not change: each wrapper calls the method it replaced with the same
 * arguments and returns what it returns, a failure of the capture never
 * reaches the program, and removing the capture puts every method back.
 *
 * Each test captures a pair of fake streams, so nothing here depends on
 * how the test runner prints.
 */
import { describe, it, expect, afterEach } from "vitest";
import { Console } from "node:console";
import { EventEmitter } from "node:events";

import {
  chunkText,
  installStreamCapture,
  removeStreamCapture,
  type CapturedStream,
} from "@codetracer/runtime";

/** A stream whose `write` keeps the text of every chunk and returns `true`. */
function fakeStream(): CapturedStream & { written: string[]; calls: unknown[][] } {
  // An EventEmitter, as a stream is: a Console listens for its errors.
  const s = Object.assign(new EventEmitter(), {
    written: [] as string[],
    calls: [] as unknown[][],
    write(...args: unknown[]) {
      s.calls.push(args);
      s.written.push(chunkText(args[0], args[1]) ?? "");
      const cb = args.find((a) => typeof a === "function") as
        | (() => void)
        | undefined;
      cb?.();
      return true;
    },
  });
  return s as unknown as CapturedStream & { written: string[]; calls: unknown[][] };
}

afterEach(() => {
  removeStreamCapture();
});

describe("test_stream_capture_records_what_is_written", () => {
  it("records console output as the console writes it, and writes that bypass the console", () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    const writes: Array<[string, string]> = [];
    installStreamCapture((kind, text) => writes.push([kind, text]), {
      stdout,
      stderr,
    });
    // A console over the captured streams, as Node's global console is
    // over process.stdout / process.stderr.
    const con = new Console({
      stdout: stdout as unknown as NodeJS.WritableStream,
      stderr: stderr as unknown as NodeJS.WritableStream,
    });

    con.log("line one");
    (stdout.write as (c: unknown) => boolean)("two\n");
    con.log("%d items in", 3, { a: 1 });
    con.error("to stderr");
    (stderr.write as (c: unknown) => boolean)(Buffer.from("raw bytes\n"));
    (stdout.write as (c: unknown, e: string) => boolean)("6869210a", "hex");

    const stdoutText = writes
      .filter(([k]) => k === "stdout")
      .map(([, t]) => t)
      .join("");
    const stderrText = writes
      .filter(([k]) => k === "stderr")
      .map(([, t]) => t)
      .join("");
    expect(stdoutText).toBe(stdout.written.join(""));
    expect(stdoutText).toBe("line one\ntwo\n3 items in { a: 1 }\nhi!\n");
    expect(stderrText).toBe(stderr.written.join(""));
    expect(stderrText).toBe("to stderr\nraw bytes\n");
  });

  it("calls the method it replaced with the same arguments and returns its result", () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    installStreamCapture(() => {}, { stdout, stderr });
    const cb = () => {};
    const result = (stdout.write as (...a: unknown[]) => unknown)("x", "utf8", cb);
    expect(result).toBe(true);
    expect(stdout.calls).toEqual([["x", "utf8", cb]]);
  });

  it("never lets a capture failure reach the program", () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    installStreamCapture(
      () => {
        throw new Error("capture failed");
      },
      { stdout, stderr },
    );
    expect(() => (stdout.write as (c: unknown) => boolean)("still written\n")).not.toThrow();
    expect(stdout.written).toEqual(["still written\n"]);
  });

  it("removeStreamCapture puts each stream's own write back", () => {
    const stdout = fakeStream();
    const stderr = fakeStream();
    const ownOut = stdout.write;
    const ownErr = stderr.write;
    installStreamCapture(() => {}, { stdout, stderr });
    expect(stdout.write).not.toBe(ownOut);
    removeStreamCapture();
    expect(stdout.write).toBe(ownOut);
    expect(stderr.write).toBe(ownErr);
  });
});
