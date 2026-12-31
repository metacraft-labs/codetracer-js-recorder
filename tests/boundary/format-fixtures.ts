/**
 * Shared fixtures of the `@codetracer/boundary-format` tests
 * (`tests/boundary/format*.test.ts`): the one loader of the shared byte
 * vectors, and a way to observe a refusal.
 *
 * The vectors are the ones the Rust implementation (codetracer
 * `libs/jsbound`) writes and is tested against, vendored in
 * `tests/boundary/vectors/` by `scripts/vendor-jsbound-vectors.sh`; here
 * they are read as committed. `manifest.json` lists the `jsbound.log`
 * vectors and `batches.json` the uploaded batch bodies, each vector as the
 * file of its bytes and the file of what reading them must give.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BoundaryFormatError,
  type DecodeErrorCode,
  type Json,
} from "../../packages/boundary-format/src/index.js";

/** The vendored vector directory. */
export const VECTORS = join(dirname(fileURLToPath(import.meta.url)), "vectors");

/** What decoding a `jsbound.log` vector gives, as its expectation spells it. */
export interface LogExpectation {
  termination?: string;
  records?: Json[];
  error?: string;
}

/** What parsing a batch body vector gives, as its expectation spells it. */
export interface BatchExpectation {
  envelope?: Json;
  records?: Json[];
  /** Whether `encodeBatch` gives the vector's bytes back. */
  canonical?: boolean;
  error?: string;
}

/** One vector of a manifest, with its bytes and expectation. */
export interface SharedVector<Want = LogExpectation> {
  name: string;
  class: "valid" | "truncation" | "refusal";
  /** For a refusal: the valid vector it is one edit away from. */
  base?: string;
  data: Uint8Array;
  want: Want;
}

/** Every vector the manifest file `manifest` of {@link VECTORS} lists. */
function loadManifest<Want>(manifest: string): SharedVector<Want>[] {
  const { vectors } = JSON.parse(
    readFileSync(join(VECTORS, manifest), "utf8"),
  ) as {
    vectors: {
      name: string;
      class: SharedVector["class"];
      base?: string;
      bytes: string;
      expected: string;
    }[];
  };
  return vectors.map((v) => ({
    name: v.name,
    class: v.class,
    base: v.base,
    data: new Uint8Array(readFileSync(join(VECTORS, v.bytes))),
    want: JSON.parse(readFileSync(join(VECTORS, v.expected), "utf8")) as Want,
  }));
}

/** Every `jsbound.log` vector (`vectors/manifest.json`). */
export const sharedVectors = (): SharedVector<LogExpectation>[] =>
  loadManifest("manifest.json");

/** Every batch body vector (`vectors/batches.json`). */
export const sharedBatchVectors = (): SharedVector<BatchExpectation>[] =>
  loadManifest("batches.json");

/**
 * The refusal `f` throws, as its code and offset. Fails the test if `f`
 * throws anything but a {@link BoundaryFormatError}, or nothing at all.
 */
export function refusal(f: () => unknown): {
  code: DecodeErrorCode;
  offset: number;
} {
  try {
    f();
  } catch (e) {
    if (e instanceof BoundaryFormatError) {
      return { code: e.code, offset: e.offset };
    }
    throw e;
  }
  throw new Error("expected a BoundaryFormatError, but nothing was thrown");
}
