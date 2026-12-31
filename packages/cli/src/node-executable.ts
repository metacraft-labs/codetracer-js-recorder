/**
 * The Node executable to start the recorded program with: the one this
 * process runs on.
 *
 * That is `process.execPath`, except when Node was started through the
 * dynamic loader (`ld-linux-x86-64.so.2 --argv0 <path> … node`), as the
 * `node` wrapper in CodeTracer's Linux package does to use the C library it
 * ships. The kernel then reports the loader as the executable, and starting it
 * with a script fails with "invalid ELF header"; the wrapper's own path is
 * what it passes as `argv0`.
 */

import * as path from "node:path";

/** A dynamic loader's file name: glibc's or musl's. */
const LOADER = /^ld(-linux.*|-musl.*|-[\d.]+|64)?\.so/;

export function nodeExecutable(
  execPath: string = process.execPath,
  argv0: string = process.argv0,
): string {
  const throughLoader = LOADER.test(path.basename(execPath));
  return throughLoader && path.isAbsolute(argv0) ? argv0 : execPath;
}
