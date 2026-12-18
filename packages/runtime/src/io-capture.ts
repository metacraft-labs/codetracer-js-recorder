/**
 * Output capture for IO recording.
 *
 * Under Node the recording captures output at the stream
 * ({@link installStreamCapture}): every write to `process.stdout` and
 * `process.stderr` is recorded with the text that was written, so the
 * trace's Write events concatenate to the program's output byte for byte —
 * console.* output (formatted, with its newline: Node's console writes
 * through these streams), `process.stdout.write` and
 * `process.stderr.write` alike.
 *
 * {@link installConsoleCapture} wraps the console methods instead, for a
 * host without those streams. It records each call's arguments joined by
 * spaces, which is not exactly what a console prints.
 *
 * Either way the original methods are always called so that program
 * output is not affected.
 */

type WriteCallback = (kind: string, content: string) => void;

/** Saved original console methods for restoration. */
let savedLog: typeof console.log | null = null;
let savedWarn: typeof console.warn | null = null;
let savedError: typeof console.error | null = null;
let savedInfo: typeof console.info | null = null;

/**
 * Format console arguments to a single string, similar to how Node.js
 * formats console.log output.
 */
function formatArgs(args: unknown[]): string {
  return args
    .map((arg) => {
      if (typeof arg === "string") return arg;
      try {
        return String(arg);
      } catch {
        return "[object]";
      }
    })
    .join(" ");
}

/**
 * Install console capture.
 *
 * Replaces console.log/warn/error/info with wrappers that call the
 * original method AND invoke `onWrite` with the output kind and content.
 *
 * - console.log, console.info -> kind = "stdout"
 * - console.warn, console.error -> kind = "stderr"
 *
 * @param onWrite Callback invoked for each console write with (kind, content)
 */
export function installConsoleCapture(onWrite: WriteCallback): void {
  // Save originals
  savedLog = console.log;
  savedWarn = console.warn;
  savedError = console.error;
  savedInfo = console.info;

  console.log = (...args: unknown[]) => {
    savedLog!.apply(console, args);
    try {
      onWrite("stdout", formatArgs(args));
    } catch {
      // Never let capture errors affect the program
    }
  };

  console.info = (...args: unknown[]) => {
    savedInfo!.apply(console, args);
    try {
      onWrite("stdout", formatArgs(args));
    } catch {
      // Never let capture errors affect the program
    }
  };

  console.warn = (...args: unknown[]) => {
    savedWarn!.apply(console, args);
    try {
      onWrite("stderr", formatArgs(args));
    } catch {
      // Never let capture errors affect the program
    }
  };

  console.error = (...args: unknown[]) => {
    savedError!.apply(console, args);
    try {
      onWrite("stderr", formatArgs(args));
    } catch {
      // Never let capture errors affect the program
    }
  };
}

/**
 * Remove console capture, restoring original console methods.
 */
export function removeConsoleCapture(): void {
  if (savedLog) console.log = savedLog;
  if (savedWarn) console.warn = savedWarn;
  if (savedError) console.error = savedError;
  if (savedInfo) console.info = savedInfo;

  savedLog = null;
  savedWarn = null;
  savedError = null;
  savedInfo = null;
}

/** A writable stream as far as the capture is concerned. */
export interface CapturedStream {
  write: (...args: never[]) => unknown;
}

/** The streams {@link installStreamCapture} wraps, with their own methods. */
let capturedStreams: Array<{
  stream: CapturedStream;
  write: CapturedStream["write"];
}> = [];

/**
 * The text a `write(chunk, encoding)` call writes: a string as it is (or,
 * written with an encoding other than UTF-8, the UTF-8 text of the bytes
 * that encoding gives), a Buffer / Uint8Array as its UTF-8 text. Anything
 * else (which the stream itself rejects) gives `undefined`.
 */
export function chunkText(chunk: unknown, encoding?: unknown): string | undefined {
  if (typeof chunk === "string") {
    if (
      typeof encoding === "string" &&
      !/^utf-?8$/i.test(encoding) &&
      Buffer.isEncoding(encoding)
    ) {
      return Buffer.from(chunk, encoding).toString("utf8");
    }
    return chunk;
  }
  if (chunk instanceof Uint8Array) {
    return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength).toString(
      "utf8",
    );
  }
  return undefined;
}

/**
 * Install output capture at the streams.
 *
 * Wraps `stdout.write` and `stderr.write` (by default `process.stdout` and
 * `process.stderr`) with methods that hand `onWrite` the kind ("stdout" /
 * "stderr") and the text of each non-empty write, then call the method
 * they replaced with the same arguments and return what it returns. A
 * failure of `onWrite` never reaches the program.
 */
export function installStreamCapture(
  onWrite: WriteCallback,
  streams: { stdout: CapturedStream; stderr: CapturedStream } = {
    stdout: process.stdout as unknown as CapturedStream,
    stderr: process.stderr as unknown as CapturedStream,
  },
): void {
  removeStreamCapture();
  for (const [kind, stream] of [
    ["stdout", streams.stdout],
    ["stderr", streams.stderr],
  ] as const) {
    const write = stream.write;
    capturedStreams.push({ stream, write });
    stream.write = function (this: unknown, ...args: unknown[]) {
      try {
        const text = chunkText(args[0], args[1]);
        if (text) onWrite(kind, text);
      } catch {
        // Never let capture errors affect the program
      }
      return (write as (...a: unknown[]) => unknown).apply(this, args);
    } as CapturedStream["write"];
  }
}

/**
 * Remove stream capture, putting each stream's own `write` back.
 */
export function removeStreamCapture(): void {
  for (const { stream, write } of capturedStreams) stream.write = write;
  capturedStreams = [];
}
