/**
 * The identity of a materialised trace (`packages/boundary-replay/src/runner.ts`,
 * `materialisedRecordingId` and `programOf`): the `recording_id` and
 * `program` the replay runner gives the JavaScript trace it writes from a
 * boundary recording.
 *
 * The id must be a function of what the trace is a materialisation of, so
 * that materialising the same session again, after a cached trace was
 * evicted, writes the same bytes; it must never be the boundary recording's
 * own id; and it must sort with the session (its timestamp is the
 * recording's). These are checked as properties, and the derivation itself
 * is pinned by known-answer vectors, computed from the derivation the
 * function documents (the SHA-256 of the newline-ended inputs laid over a
 * UUIDv7 that carries the recording's timestamp), since a derivation that
 * changes gives every cached trace a new id.
 *
 * `replay.test.ts` checks the id a real materialisation writes into its
 * trace; this file checks the function over inputs a single recorded
 * session cannot vary (a bare log, a range, each input on its own). No
 * browser.
 */

import { describe, expect, it } from "vitest";

import {
  isCanonicalUuidV7,
  type MaterialisedIdentity,
  materialisedRecordingId,
  programOf,
} from "../../packages/boundary-replay/src/index.js";

const SOURCE = "01890a5d-ac96-774b-bcce-b302099a8057";

const BASE: MaterialisedIdentity = {
  sourceRecordingId: SOURCE,
  sessionId: "4f1c",
  buildHash: "ab".repeat(32),
  recorderVersion: "0.1.0",
  browserVersion: "141.0.7390.37",
};
const BARE: MaterialisedIdentity = { ...BASE, sourceRecordingId: undefined };

describe("the recording id of a materialised trace", () => {
  it("is_a_canonical_uuid_v7_that_carries_the_recording_s_timestamp", () => {
    const id = materialisedRecordingId(BASE);
    expect(isCanonicalUuidV7(id), id).toBe(true);
    // Every recording has its own id: never the boundary recording's.
    expect(id).not.toBe(SOURCE);
    // The first 48 bits (12 hex digits) are the recording's timestamp, so
    // the trace sorts with the session it was made from.
    expect(id.slice(0, 13)).toBe(SOURCE.slice(0, 13));
    // A bare jsbound.log has no recording id: its timestamp is 0.
    const bare = materialisedRecordingId(BARE);
    expect(isCanonicalUuidV7(bare), bare).toBe(true);
    expect(bare.slice(0, 15)).toBe("00000000-0000-7");
  });

  it("is_the_same_for_the_same_materialisation_and_differs_for_another", () => {
    const id = materialisedRecordingId(BASE);
    expect(materialisedRecordingId({ ...BASE })).toBe(id);
    // Each input it is a function of changes it.
    const others: [string, MaterialisedIdentity][] = [
      [
        "another recording",
        { ...BASE, sourceRecordingId: `${SOURCE.slice(0, 35)}6` },
      ],
      ["another build", { ...BASE, buildHash: "cd".repeat(32) }],
      ["another recorder version", { ...BASE, recorderVersion: "0.1.1" }],
      ["another browser", { ...BASE, browserVersion: "142.0.7444.0" }],
      ["a range", { ...BASE, range: "12..end" }],
    ];
    const ids = new Set([id]);
    for (const [what, other] of others) {
      const otherId = materialisedRecordingId(other);
      expect(otherId, what).not.toBe(id);
      expect(isCanonicalUuidV7(otherId), what).toBe(true);
      // Still the same recording's timestamp.
      expect(otherId.slice(0, 13), what).toBe(
        (other.sourceRecordingId ?? SOURCE).slice(0, 13),
      );
      ids.add(otherId);
    }
    expect(ids.size).toBe(others.length + 1);
    // Two ranges of one session are two traces.
    expect(materialisedRecordingId({ ...BASE, range: "12..40" })).not.toBe(
      materialisedRecordingId({ ...BASE, range: "12..end" }),
    );
    // A full materialisation's id is unchanged by the range field's absence.
    expect(materialisedRecordingId({ ...BASE, range: undefined })).toBe(id);
    // A container's session is named by its recording id; its session id
    // does not enter the id. A bare log's session is named by its session id.
    expect(materialisedRecordingId({ ...BASE, sessionId: "5e2d" })).toBe(id);
    expect(materialisedRecordingId({ ...BARE, sessionId: "5e2d" })).not.toBe(
      materialisedRecordingId(BARE),
    );
  });

  it("is_derived_as_documented", () => {
    // Known answers of the documented derivation (see the module comment).
    expect(materialisedRecordingId(BASE)).toBe(
      "01890a5d-ac96-7373-bb6d-c20aca7d5f14",
    );
    expect(materialisedRecordingId(BARE)).toBe(
      "00000000-0000-7e2b-9540-dadf92d06326",
    );
    expect(materialisedRecordingId({ ...BASE, range: "12..end" })).toBe(
      "01890a5d-ac96-7b9d-911e-70204ef99e83",
    );
  });
});

describe("the program of a materialised trace", () => {
  it("is_the_recorded_url_without_its_query_and_fragment", () => {
    expect(programOf("https://site.test/app/?q=1#top")).toBe(
      "https://site.test/app/",
    );
    expect(programOf("https://site.test/app/index.html#a?b")).toBe(
      "https://site.test/app/index.html",
    );
    expect(programOf("https://site.test/p?x#y")).toBe("https://site.test/p");
    expect(programOf("https://site.test/")).toBe("https://site.test/");
  });
});
