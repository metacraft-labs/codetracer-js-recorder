/**
 * Reading the recording a replay starts from (`packages/boundary-replay/src/log.ts`):
 * the recording id of a container's `meta.dat`, the body store
 * `jsbound.blb` and the references `jsbound.log` makes into it, a bare
 * `jsbound.log` stream, and the last `seq` a log accounts for.
 *
 * No browser and no sibling binaries: every input is written here, byte by
 * byte where the reader parses bytes (`meta.dat`, `jsbound.blb`), and with
 * the format package's own encoder where it decodes records. The container
 * path (`.ct`, read through the native addon) is exercised end to end by
 * `replay.test.ts` and `seeking.test.ts`; what is checked here is what those
 * readers refuse or accept at their edges, which no recorded session
 * reaches.
 */

import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import { afterAll, describe, expect, it } from "vitest";

import {
  type BlobRef,
  type BoundaryRecord,
  encodeLog,
} from "../../packages/boundary-format/src/index.js";
import {
  isBareLog,
  isCanonicalUuidV7,
  lastSeqOf,
  loadBoundaryLog,
  metaRecordingId,
  parseBlobStore,
  renumber,
  resolveBlobs,
} from "../../packages/boundary-replay/src/index.js";

const ID = "01890a5d-ac96-774b-bcce-b302099a8057";

const tmpDirs: string[] = [];
afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});
function tmpFile(name: string, bytes: Uint8Array): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ct-replay-log-"));
  tmpDirs.push(dir);
  const file = path.join(dir, name);
  fs.writeFileSync(file, bytes);
  return file;
}

/**
 * A `meta.dat` of `version`: `"CTMD"`, the `u16` version, `u16` flags and
 * `u32` flags_ext (all little-endian), then `id` as a LEB128-length-prefixed
 * UTF-8 string, then `trailing` (the fields that follow the id).
 */
function metaDat(
  version: number,
  id: string | Uint8Array,
  trailing: number[] = [],
): Uint8Array {
  const idBytes = typeof id === "string" ? new TextEncoder().encode(id) : id;
  const len: number[] = [];
  let n = idBytes.length;
  do {
    len.push((n & 0x7f) | (n >= 0x80 ? 0x80 : 0));
    n >>>= 7;
  } while (n > 0);
  return new Uint8Array([
    0x43,
    0x54,
    0x4d,
    0x44,
    version & 0xff,
    version >> 8,
    0,
    0,
    0,
    0,
    0,
    0,
    ...len,
    ...idBytes,
    ...trailing,
  ]);
}

describe("the recording id of a container's meta.dat", () => {
  it("reads_the_recording_id_of_meta_dat_versions_6_and_7", () => {
    for (const version of [6, 7]) {
      // With the fields that follow the id, and with the id as the last
      // bytes of the file: both are read whole.
      expect(metaRecordingId(metaDat(version, ID, [3, 0x61, 0x62, 0x63]))).toBe(
        ID,
      );
      expect(metaRecordingId(metaDat(version, ID))).toBe(ID);
    }
  });

  it("refuses_a_meta_dat_that_is_not_one", () => {
    const good = metaDat(7, ID);
    // Every byte of the magic counts.
    for (let i = 0; i < 4; i++) {
      const bad = good.slice();
      bad[i] ^= 0x20;
      expect(() => metaRecordingId(bad), `magic byte ${i}`).toThrow(
        /does not start with CTMD/,
      );
    }
    // Shorter than the fixed header.
    expect(() => metaRecordingId(good.subarray(0, 11))).toThrow(/CTMD/);
    expect(() => metaRecordingId(new Uint8Array())).toThrow(/CTMD/);
  });

  it("refuses_a_meta_dat_version_it_does_not_read", () => {
    for (const version of [0, 5, 8, 0x0106]) {
      expect(() => metaRecordingId(metaDat(version, ID)), `${version}`).toThrow(
        new RegExp(`meta\\.dat version ${version} is not read`),
      );
    }
  });

  it("refuses_a_recording_id_cut_short", () => {
    const whole = metaDat(7, ID);
    // The id itself, one byte short.
    expect(() => metaRecordingId(whole.subarray(0, whole.length - 1))).toThrow(
      /the recording_id is truncated/,
    );
    // Its length prefix, with the continuation bit set and nothing after.
    expect(() =>
      metaRecordingId(
        new Uint8Array([...metaDat(7, "").subarray(0, 12), 0x80]),
      ),
    ).toThrow(/length is truncated/);
    // A length prefix longer than five bytes is refused, never wrapped.
    expect(() =>
      metaRecordingId(
        new Uint8Array([
          ...metaDat(7, "").subarray(0, 12),
          0x80,
          0x80,
          0x80,
          0x80,
          0x80,
          0x00,
        ]),
      ),
    ).toThrow(/length is truncated/);
  });

  it("refuses_a_recording_id_that_is_not_a_canonical_uuid_v7", () => {
    const notV7 = [
      "01890a5d-ac96-474b-bcce-b302099a8057", // version 4
      "01890a5d-ac96-774b-7cce-b302099a8057", // the NCS variant
      "01890a5d-ac96-774b-ccce-b302099a8057", // the Microsoft variant
      "01890A5D-AC96-774B-BCCE-B302099A8057", // not lowercase
      "01890a5dac96774bbcceb302099a8057", // not hyphenated
      `${ID} `,
    ];
    for (const id of notV7) {
      expect(isCanonicalUuidV7(id), id).toBe(false);
      expect(() => metaRecordingId(metaDat(7, id)), id).toThrow(
        /is not a canonical UUIDv7/,
      );
    }
    for (const variant of ["8", "9", "a", "b"]) {
      const id = `01890a5d-ac96-774b-${variant}cce-b302099a8057`;
      expect(isCanonicalUuidV7(id), id).toBe(true);
      expect(metaRecordingId(metaDat(6, id))).toBe(id);
    }
    // An id that is not UTF-8 is refused, never decoded with replacements.
    expect(() =>
      metaRecordingId(metaDat(7, new Uint8Array([0xff, 0xfe]))),
    ).toThrow();
  });
});

/** One `jsbound.blb` record: the body's SHA-256, its `u64` length, the body. */
function blobRecord(body: Uint8Array, hash = sha256(body)): Uint8Array {
  const out = new Uint8Array(40 + body.length);
  out.set(hash, 0);
  new DataView(out.buffer).setBigUint64(32, BigInt(body.length), true);
  out.set(body, 40);
  return out;
}

function sha256(bytes: Uint8Array): Uint8Array {
  return new Uint8Array(createHash("sha256").update(bytes).digest());
}

const hex = (bytes: Uint8Array) => Buffer.from(bytes).toString("hex");
const utf8 = (s: string) => new TextEncoder().encode(s);

function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts));
}

describe("the body store jsbound.blb", () => {
  const first = utf8("a response body");
  const second = new Uint8Array(0);

  it("reads_every_body_by_its_sha256", () => {
    const store = parseBlobStore(concat(blobRecord(first), blobRecord(second)));
    expect([...store.keys()]).toEqual([
      hex(sha256(first)),
      hex(sha256(second)),
    ]);
    expect(Buffer.from(store.get(hex(sha256(first)))!)).toEqual(
      Buffer.from(first),
    );
    expect(store.get(hex(sha256(second)))!.length).toBe(0);
    expect(parseBlobStore(new Uint8Array()).size).toBe(0);
  });

  it("refuses_a_body_that_does_not_hash_to_its_key", () => {
    const wrong = blobRecord(first, sha256(utf8("another body")));
    expect(() => parseBlobStore(concat(blobRecord(second), wrong))).toThrow(
      new RegExp(
        `body ${hex(sha256(utf8("another body")))} hashes to ${hex(sha256(first))}`,
      ),
    );
  });

  it("refuses_a_store_cut_short", () => {
    const whole = concat(blobRecord(second), blobRecord(first));
    const second0 = 40; // where the second record starts
    // Anywhere in a record's 40-byte header.
    for (const keep of [1, 8, 31, 32, 35, 39]) {
      expect(
        () => parseBlobStore(whole.subarray(0, second0 + keep)),
        `${keep} header bytes`,
      ).toThrow(`jsbound.blb is truncated in a record header at ${second0}`);
    }
    // Anywhere in a body.
    for (const short of [1, first.length]) {
      expect(
        () => parseBlobStore(whole.subarray(0, whole.length - short)),
        `${short} body bytes short`,
      ).toThrow(/truncated in the body of /);
    }
  });
});

describe("resolving the log's references into the body store", () => {
  const body = utf8('{"ok":true}');
  const frame = utf8("a socket frame");
  const ref = (bytes: Uint8Array, len = BigInt(bytes.length)): BlobRef => ({
    kind: "ref",
    sha256: sha256(bytes),
    len,
  });
  const store = parseBlobStore(concat(blobRecord(body), blobRecord(frame)));
  const response = (b: BlobRef) =>
    ({
      record: "NetResponse",
      seq: 2n,
      req_id: 1n,
      outcome: 1,
      status: 200,
      status_text: "OK",
      url: "",
      redirected: 0,
      response_type: 1,
      headers: "[]",
      body: b,
    }) as BoundaryRecord;
  const message = (b: BlobRef) =>
    ({
      record: "WsMessage",
      seq: 3n,
      req_id: 1n,
      dir: 1,
      frame: 2,
      event: "",
      last_event_id: "",
      data: b,
    }) as BoundaryRecord;

  it("inlines_a_response_body_and_a_socket_frame_from_the_store", () => {
    const clock = {
      record: "Clock",
      seq: 1n,
      src: 1,
      bits: 7n,
    } as BoundaryRecord;
    const inline: BlobRef = { kind: "inline", bytes: utf8("small") };
    const out = resolveBlobs(
      [clock, response(ref(body)), message(ref(frame)), message(inline)],
      store,
    );
    expect(out[0]).toBe(clock);
    const got = (r: BoundaryRecord) =>
      r.record === "NetResponse"
        ? r.body
        : r.record === "WsMessage"
          ? r.data
          : undefined;
    expect(got(out[1])).toEqual({ kind: "inline", bytes: body });
    expect(got(out[2])).toEqual({ kind: "inline", bytes: frame });
    expect(got(out[3])).toEqual(inline);
  });

  it("refuses_a_reference_the_store_cannot_answer", () => {
    const absent = utf8("never stored");
    for (const r of [response(ref(absent)), message(ref(absent))]) {
      expect(() => resolveBlobs([r], store)).toThrow(
        `jsbound.log references body ${hex(sha256(absent))}, absent from jsbound.blb`,
      );
    }
    // A reference whose length is not its body's names another body.
    for (const r of [
      response(ref(body, BigInt(body.length + 1))),
      message(ref(frame, BigInt(frame.length - 1))),
    ]) {
      expect(() => resolveBlobs([r], store)).toThrow(
        /absent from jsbound\.blb/,
      );
    }
  });
});

/** A record with a placeholder `seq`; {@link renumber} sets every one. */
const rec = (r: Record<string, unknown>): BoundaryRecord =>
  ({ seq: 0n, ...r }) as unknown as BoundaryRecord;
/** A record that has no `seq` (Header, Env, End). */
const unnumbered = (r: Record<string, unknown>): BoundaryRecord =>
  r as unknown as BoundaryRecord;

const HEADER = unnumbered({
  record: "Header",
  vocab: 1,
  protocol_level: 0,
  recorder_id: "test",
  framework: "",
  build_hash: "00",
  session_id: "07",
  prev_session: "",
  capabilities: "[]",
});
const ENV = unnumbered({
  record: "Env",
  ua: "test",
  ua_major: 120,
  viewport_w: 800,
  viewport_h: 600,
  dpr: 1,
  locale: "en-US",
  tz: "UTC",
  fonts_digest: "",
  color_scheme: 1,
  reduced_motion: 0,
  arms: "",
  url: "https://site.test/",
  referrer_origin: "",
  traceparent: "",
});
const clock = (bits: bigint) => rec({ record: "Clock", src: 1, bits });
const checkpoint = (ordinal: number) =>
  rec({
    record: "Checkpoint",
    ordinal,
    scheme: "dom-v1",
    state_hash: "ab",
    dom_digest: "",
  });
const gap = (len: bigint) =>
  ({
    record: "Gap",
    first_seq: 0n,
    last_seq: len - 1n,
    reason: 1,
  }) as BoundaryRecord;
const end = unnumbered({ record: "End", last_seq: 0n, reason: 1 });

describe("a bare jsbound.log stream", () => {
  it("loads_a_bare_stream_whose_bodies_are_inline_whatever_their_size", () => {
    // An uploaded batch inlines every body, so a joined set of batches has
    // bodies over the 1024 bytes a container's log may inline.
    const large = new Uint8Array(5000).fill(0x61);
    const records = renumber([
      HEADER,
      ENV,
      rec({
        record: "NetRequest",
        req_id: 1n,
        api: 1,
        method: "GET",
        url: "/big",
        body_digest: "",
      }),
      rec({
        record: "NetResponse",
        req_id: 1n,
        outcome: 1,
        status: 200,
        status_text: "OK",
        url: "",
        redirected: 0,
        response_type: 1,
        headers: "[]",
        body: { kind: "inline", bytes: large },
      }),
      checkpoint(0),
      end,
    ]);
    const loaded = loadBoundaryLog(tmpFile("big.log", encodeLog(records)));
    expect(loaded.source).toBe("log");
    expect(loaded.recordingId).toBeUndefined();
    expect(loaded.header.session_id).toBe("07");
    expect(loaded.env.url).toBe("https://site.test/");
    const response = loaded.records[3];
    expect(response.record === "NetResponse" && response.body).toEqual({
      kind: "inline",
      bytes: large,
    });
    expect(loaded.lastSeq).toBe(3n);
    // A bare stream's checkpoint index is rebuilt from the stream.
    expect(loaded.checkpoints.map((c) => [c.ordinal, c.seq])).toEqual([
      [0, 3n],
    ]);
    // The stream handed to the page is the log, bodies inline.
    expect(Buffer.from(loaded.stream)).toEqual(Buffer.from(encodeLog(records)));
  });

  it("refuses_a_stream_that_does_not_start_with_header_and_env", () => {
    // A stream cut after its Header decodes (a recording can stop
    // anywhere), but a replay has no environment to start from.
    const headerOnly = encodeLog([HEADER]);
    expect(() =>
      loadBoundaryLog(tmpFile("header-only.log", headerOnly)),
    ).toThrow(/the log does not start with Header and Env/);
    // The magic alone: no Header either.
    expect(() =>
      loadBoundaryLog(tmpFile("magic-only.log", encodeLog([]))),
    ).toThrow(/the log does not start with Header and Env/);
  });

  it("tells_a_bare_stream_from_a_container_by_its_whole_magic", () => {
    expect(isBareLog(encodeLog([HEADER, ENV]))).toBe(true);
    expect(isBareLog(utf8("CTBL"))).toBe(true);
    // Another file that starts like one: meta.dat (`CTMD`), and the magic
    // with any one byte changed.
    expect(isBareLog(metaDat(7, ID))).toBe(false);
    for (let i = 0; i < 4; i++) {
      const bytes = utf8("CTBL\u0001");
      bytes[i] ^= 0x20;
      expect(isBareLog(bytes), `byte ${i}`).toBe(false);
    }
    // Too short to hold the magic.
    expect(isBareLog(utf8("CTB"))).toBe(false);
    expect(isBareLog(new Uint8Array())).toBe(false);
  });
});

describe("the last seq a log accounts for", () => {
  it("is_end_s_last_seq_or_the_last_record_or_gap_without_an_end", () => {
    const ended = renumber([HEADER, ENV, clock(1n), checkpoint(0), end]);
    expect(lastSeqOf(ended)).toBe(2n);
    // A recording that stopped early has no End: its last record counts,
    // and a Gap counts through its last seq.
    expect(lastSeqOf(renumber([HEADER, ENV, clock(1n), clock(2n)]))).toBe(2n);
    const gapped = renumber([HEADER, ENV, clock(1n), gap(4n)]);
    expect(gapped[3]).toMatchObject({ first_seq: 2n, last_seq: 5n });
    expect(lastSeqOf(gapped)).toBe(5n);
    expect(lastSeqOf(renumber([HEADER, ENV, gap(3n), end]))).toBe(3n);
    expect(lastSeqOf([HEADER, ENV])).toBe(0n);
  });
});
