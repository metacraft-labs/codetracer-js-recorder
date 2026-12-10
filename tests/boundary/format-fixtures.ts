/**
 * Shared fixtures of the `@codetracer/boundary-format` behaviour tests
 * (`tests/boundary/format-*.test.ts`): the shared byte vectors, the
 * smallest well-formed record of each kind those tests build logs from, and
 * a way to observe a refusal.
 *
 * The vectors are the ones `tests/boundary/format.test.ts` holds both
 * implementations to (vendored from codetracer `libs/jsbound` by
 * `scripts/vendor-jsbound-vectors.sh`); here they are read as committed.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  BoundaryFormatError,
  type BlobRef,
  type BoundaryRecord,
  type DecodeErrorCode,
  type Json,
  type RecordOf,
  encodeLog,
} from "../../packages/boundary-format/src/index.js";

/** The vendored vector directory. */
export const VECTORS = join(dirname(fileURLToPath(import.meta.url)), "vectors");

/** One vector of `vectors/manifest.json`, with its bytes and expectation. */
export interface SharedVector {
  name: string;
  class: "valid" | "truncation" | "refusal";
  /** For a refusal: the valid vector it is one edit away from. */
  base?: string;
  data: Uint8Array;
  want: { termination?: string; records?: Json[]; error?: string };
}

/** Every vector of `vectors/manifest.json`. */
export function sharedVectors(): SharedVector[] {
  const manifest = JSON.parse(
    readFileSync(join(VECTORS, "manifest.json"), "utf8"),
  ) as {
    vectors: {
      name: string;
      class: SharedVector["class"];
      base?: string;
      bytes: string;
      expected: string;
    }[];
  };
  return manifest.vectors.map((v) => ({
    name: v.name,
    class: v.class,
    base: v.base,
    data: new Uint8Array(readFileSync(join(VECTORS, v.bytes))),
    want: JSON.parse(readFileSync(join(VECTORS, v.expected), "utf8")),
  }));
}

/** One record of each kind the tests need, its varying fields parameters. */
export const header = (): RecordOf<"Header"> => ({
  record: "Header",
  vocab: 1,
  protocol_level: 0,
  recorder_id: "boundary-format-test",
  framework: "",
  build_hash: "",
  session_id: "",
  prev_session: "",
  capabilities: "[]",
});

export const env = (): RecordOf<"Env"> => ({
  record: "Env",
  ua: "test",
  ua_major: 1,
  viewport_w: 1280,
  viewport_h: 800,
  dpr: 1,
  locale: "en",
  tz: "UTC",
  fonts_digest: "",
  color_scheme: 0,
  reduced_motion: 0,
  arms: "",
  url: "https://shop.example/",
  referrer_origin: "",
  traceparent: "",
});

export const clock = (seq: bigint): RecordOf<"Clock"> => ({
  record: "Clock",
  seq,
  src: 1,
  bits: 0n,
});

export const gap = (first_seq: bigint, last_seq: bigint): RecordOf<"Gap"> => ({
  record: "Gap",
  first_seq,
  last_seq,
  reason: 1,
});

export const end = (last_seq: bigint): RecordOf<"End"> => ({
  record: "End",
  last_seq,
  reason: 1,
});

export const checkpoint = (
  seq: bigint,
  ordinal: number,
): RecordOf<"Checkpoint"> => ({
  record: "Checkpoint",
  seq,
  ordinal,
  scheme: "dom-v1",
  state_hash: `state-${ordinal}`,
  dom_digest: "",
});

export const netResponse = (
  seq: bigint,
  body: BlobRef,
): RecordOf<"NetResponse"> => ({
  record: "NetResponse",
  seq,
  req_id: 1n,
  outcome: 1,
  status: 200,
  status_text: "OK",
  url: "https://shop.example/api",
  redirected: 0,
  response_type: 1,
  headers: "{}",
  body,
});

export const wsMessage = (
  seq: bigint,
  data: BlobRef,
): RecordOf<"WsMessage"> => ({
  record: "WsMessage",
  seq,
  req_id: 1n,
  dir: 1,
  frame: 1,
  event: "",
  last_event_id: "",
  data,
});

/** An inline body of `length` bytes. */
export const inline = (length: number): BlobRef => ({
  kind: "inline",
  bytes: new Uint8Array(length).fill(0x61),
});

/** The log of a Header, an Env and then `body`, as one `jsbound.log`. */
export const logOf = (...body: BoundaryRecord[]): Uint8Array =>
  encodeLog([header(), env(), ...body]);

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

/** The bytes of `parts`, one after another. */
export function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

/** A little-endian `u32`, as the frame length prefix writes it. */
export function u32le(v: number): Uint8Array {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, v, true);
  return out;
}
