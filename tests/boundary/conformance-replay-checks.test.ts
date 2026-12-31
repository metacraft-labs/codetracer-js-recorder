/**
 * The checks of the conformance suite's replay leg
 * (`packages/boundary-conformance/src/replay-leg.ts`; CodeTracer's
 * JS-Boundary-Recording specification §9.9) on hand-built recordings and
 * replay reports: the three seeded edits of a recording (`seededFaults`:
 * the first checkpoint's hash altered, a `Refusal` before the first task,
 * the first boundary read removed) and the checks `replay`, `inject` and
 * `divergence` (`runReplayChecks`), of which `inject` does not apply at
 * level 0, where the generic shim injects synthetic events (§10.3).
 *
 * `tests/boundary/replay.test.ts` runs the whole leg on real recordings of
 * the suite's builds, which replay as they must; a real build cannot be
 * made to replay wrongly in each way a check must catch. Both functions are
 * pure functions of the decoded records and the replay runner's reports,
 * so each case here is one departure from an otherwise conforming fixture,
 * written by hand: the records in the shape a level-1 recorder writes
 * them, numbered by the replay package's own `renumber`, and reports that
 * carry only the fields the checks read. No mocks, and no browser.
 */

import { describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  recordToJson,
} from "../../packages/boundary-format/src/index.js";
import {
  type FixtureReplay,
  type FixtureRun,
  fixtureNamed,
  type ProtocolLevel,
  runReplayChecks,
  type SeededFault,
  seededFaults,
} from "../../packages/boundary-conformance/src/index.js";
import {
  renumber,
  type ReplayReport,
} from "../../packages/boundary-replay/src/index.js";

const header = (): BoundaryRecord => ({
  record: "Header",
  vocab: 1,
  protocol_level: 1,
  recorder_id: "test-recorder/1",
  framework: "test/1",
  build_hash: "ab".repeat(32),
  session_id: "0123456789abcdef0123456789abcdef",
  prev_session: "",
  capabilities: '["input","targets","inject","checkpoint"]',
});
const end = (): BoundaryRecord => ({ record: "End", last_seq: 0n, reason: 2 });

/** A clock read; {@link renumber} sets every `seq`. */
const clock = (bits: bigint): BoundaryRecord => ({
  record: "Clock",
  seq: 0n,
  src: 1,
  bits,
});

const checkpoint = (ordinal: number, state_hash: string): BoundaryRecord => ({
  record: "Checkpoint",
  seq: 0n,
  ordinal,
  scheme: "dom-v1",
  state_hash,
  dom_digest: "00",
});

/** An input task: its `Task` (kind 5) and the click the framework injects. */
const click = (task_id: bigint): BoundaryRecord[] => [
  { record: "Task", seq: 0n, task_id, kind: 5 },
  {
    record: "Input",
    seq: 0n,
    task_id,
    type: "click",
    target: "iid:inc",
    props: "{}",
    label: "",
  },
];

/**
 * A level-1 session of the counter fixture whose first checkpoint's hash is
 * `firstHash`. The `Header` has no seq, so every other record's index is
 * its seq:
 *
 * | index  | record |
 * |--------|--------|
 * | 1, 2   | two `Clock` reads |
 * | 3      | a `StorageRead` |
 * | 4      | the first `Checkpoint` |
 * | 5      | a timer's `TaskReg` |
 * | 6 to 9 | two input tasks, each a `Task` (kind 5) and its `Input` |
 * | 10     | the timer's `Task` (kind 1) |
 * | 11     | the final `Checkpoint`, then `End` |
 */
function counterSession(firstHash = "0123abcd"): BoundaryRecord[] {
  return renumber([
    header(),
    clock(1n),
    clock(2n),
    {
      record: "StorageRead",
      seq: 0n,
      area: 1,
      key: "count",
      present: 1,
      value: "0",
    },
    checkpoint(0, firstHash),
    { record: "TaskReg", seq: 0n, task_id: 3n, kind: 1, delay_ms: 100 },
    ...click(1n),
    ...click(2n),
    { record: "Task", seq: 0n, task_id: 3n, kind: 1 },
    checkpoint(1, "0badc0de"),
    end(),
  ]);
}

const SESSION = counterSession();

/** `records` in the canonical JSON form, one string each. */
const lines = (records: readonly BoundaryRecord[]) =>
  records.map((r) => JSON.stringify(recordToJson(r)));

/** The `bits` of the `Clock` reads of `records`, in order. */
const clockBits = (records: readonly BoundaryRecord[]) =>
  records.flatMap((r) => (r.record === "Clock" ? [r.bits] : []));

/** The fault named `name` that {@link seededFaults} seeds in `records`. */
function faultOf(
  records: BoundaryRecord[],
  name: SeededFault["name"],
): SeededFault {
  const fault = seededFaults(records).faults.find((f) => f.name === name);
  if (fault === undefined) throw new Error(`no ${name} fault was seeded`);
  return fault;
}

describe("seededFaults: the edits whose divergences the leg checks (§9.9)", () => {
  it("alters the first checkpoint's hash in its first character, whatever that character is", () => {
    // Writing "0" over a hash that starts with "0" would change nothing:
    // the "edited" log would be the recording, would replay to its End, and
    // the leg would fail the build for missing a divergence never seeded.
    for (const [hash, altered] of [
      ["0123abcd", "1123abcd"],
      ["f00dbeef", "000dbeef"],
    ]) {
      const records = counterSession(hash);
      const fault = faultOf(records, "checkpoint");
      expect(fault.kind).toBe("CheckpointMismatch");
      expect(fault.seq).toBe("4");
      expect(fault.records[4]).toEqual({ ...records[4], state_hash: altered });
      // Nothing else changed: not the final checkpoint, not a seq.
      const before = lines(records);
      const after = lines(fault.records);
      const changed = after.flatMap((l, i) => (l === before[i] ? [] : [i]));
      expect(changed).toEqual([4]);
      expect(after).toHaveLength(before.length);
    }
  });

  it("puts the Refusal immediately before the first Task, at that Task's seq", () => {
    // The first Task is the first input task, at seq 6 (the TaskReg before
    // it is no Task). The Refusal takes its place and its seq, so a replay
    // must refuse there, before the task runs; the Task and every later
    // record move on by one.
    const fault = faultOf(SESSION, "refusal");
    expect(fault.kind).toBe("NonReplayable");
    expect(fault.seq).toBe("6");
    expect(fault.records[6]).toMatchObject({
      record: "Refusal",
      seq: 6n,
      feature: "conformance-seeded-refusal",
    });
    expect(fault.records[7]).toMatchObject({
      record: "Task",
      seq: 7n,
      task_id: 1n,
      kind: 5,
    });
    expect(lines(fault.records.slice(0, 6))).toEqual(
      lines(SESSION.slice(0, 6)),
    );
    expect(fault.records).toHaveLength(SESSION.length + 1);
  });

  it("removes the first page read that a read of the same kind does not follow", () => {
    // The page reads the clock twice, then storage. Without the first
    // Clock, the page's first clock read would take the second's record
    // and the replay would diverge at the StorageRead, past the edit's
    // seq. Without the second, the page's second clock read meets the
    // StorageRead, which now has the removed read's seq: an ExtraRead
    // there.
    const fault = faultOf(SESSION, "extra-read");
    expect(fault.kind).toBe("ExtraRead");
    expect(fault.seq).toBe("2");
    expect(clockBits(fault.records)).toEqual([1n]);
    expect(fault.records[2]).toMatchObject({ record: "StorageRead", seq: 2n });
    expect(fault.records).toHaveLength(SESSION.length - 1);

    // A recording with no page read, Task or Checkpoint offers none of the
    // edits, and says why for each; the session offers all three.
    const idle = renumber([
      header(),
      { record: "Mark", seq: 0n, name: "idle", data: "{}" },
      end(),
    ]);
    expect(seededFaults(idle)).toEqual({
      faults: [],
      problems: [
        "the recording has no Checkpoint to alter",
        "the recording has no Task to put a Refusal before",
        "the recording has no boundary read to remove",
      ],
    });
    expect(seededFaults(SESSION).problems).toEqual([]);
  });
});

/** The run the replays are of; the checks read only what was replayed. */
const RUN: FixtureRun = {
  fixture: fixtureNamed("counter"),
  level: 1,
  buildHash: "ab".repeat(32),
  recording: {
    interactionProblems: [],
    targets: {},
    pageUrl: "http://127.0.0.1/counter/index.html",
  },
};

/**
 * A replay report with the fields the checks read. The runner's report
 * also describes the session, the build and the browser, which no check
 * reads.
 */
function report(fields: {
  status: ReplayReport["status"];
  checkpoints?: number;
  injections?: number;
  dispatchedDuringInject?: string[];
  divergence?: { kind: string; seq: string; detail: string };
  error?: string;
}): ReplayReport {
  return {
    checkpoints: 0,
    injections: 0,
    dispatchedDuringInject: [],
    ...fields,
  } as unknown as ReplayReport;
}

/**
 * A replay that reached `End`, having compared `checkpoints` checkpoints
 * and injected `injections` inputs; the DOM events
 * `dispatchedDuringInject` reached the window while it injected.
 */
function replayed(
  checkpoints: number,
  injections = 0,
  dispatchedDuringInject: string[] = [],
): ReplayReport {
  return report({
    status: "replayed",
    checkpoints,
    injections,
    dispatchedDuringInject,
  });
}

/** A replay that diverged with `kind` at `seq`. */
function diverged(kind: string, seq: string): ReplayReport {
  return report({
    status: "diverged",
    divergence: { kind, seq, detail: "seeded" },
  });
}

/**
 * What the leg found replaying `records`: the clean replay `clean`, and
 * each seeded fault replayed as `faultReport` says, by default diverging
 * as the fault must.
 */
function replaysOf(
  clean: ReplayReport,
  records: BoundaryRecord[] = SESSION,
  faultReport = (f: SeededFault) => diverged(f.kind, f.seq),
): FixtureReplay {
  const { faults, problems } = seededFaults(records);
  return {
    run: RUN,
    records,
    clean,
    faults: faults.map((fault) => ({ fault, report: faultReport(fault) })),
    faultProblems: problems,
  };
}

/** The checks of `f` at `level`, by name. */
const checksOf = (f: FixtureReplay, level: ProtocolLevel) =>
  Object.fromEntries(runReplayChecks(f, level).map((c) => [c.name, c]));

/** Each check's name and status, in report order. */
const statusesOf = (f: FixtureReplay, level: ProtocolLevel) =>
  runReplayChecks(f, level).map((c) => [c.name, c.status]);

describe("runReplayChecks: replay, inject and divergence (§9.9)", () => {
  it("passes a fixture that replays, injects each input task and diverges as seeded", () => {
    // Three tasks, two of them input tasks: a timer's task is no input to
    // inject.
    expect(SESSION.filter((r) => r.record === "Task")).toHaveLength(3);
    expect(runReplayChecks(replaysOf(replayed(2, 2)), 1)).toEqual([
      { name: "replay", status: "pass", detail: [] },
      { name: "inject", status: "pass", detail: [] },
      { name: "divergence", status: "pass", detail: [] },
    ]);
  });

  it("does not apply inject at level 0, whatever the replay found", () => {
    // The generic shim injects synthetic events (§10.3), which `replay`
    // covers; nothing is injected through a framework's handler.
    const replays = replaysOf(replayed(2));
    expect(statusesOf(replays, 0)).toEqual([
      ["replay", "pass"],
      ["inject", "not-applicable-at-level-0"],
      ["divergence", "pass"],
    ]);
    expect(checksOf(replays, 0).inject.detail).toEqual([
      expect.stringMatching(/synthetic events/),
    ]);
    // A recording that could not be replayed fails every check that
    // applies, with the reason; inject still does not apply at level 0.
    const unusable: FixtureReplay = {
      run: RUN,
      unusable: "the recording does not decode: a truncated frame",
      faults: [],
      faultProblems: [],
    };
    expect(statusesOf(unusable, 0)).toEqual([
      ["replay", "fail"],
      ["inject", "not-applicable-at-level-0"],
      ["divergence", "fail"],
    ]);
    expect(checksOf(unusable, 1).inject).toEqual({
      name: "inject",
      status: "fail",
      detail: ["the recording does not decode: a truncated frame"],
    });
  });

  it("fails replay when the clean replay diverged or erred", () => {
    // It matched the first checkpoint and diverged at the second: it did
    // not reach End, which is what replay asks, whatever it compared.
    const mismatch = report({
      status: "diverged",
      checkpoints: 1,
      divergence: {
        kind: "CheckpointMismatch",
        seq: "11",
        detail: "the document differs",
      },
    });
    expect(checksOf(replaysOf(mismatch), 0).replay).toEqual({
      name: "replay",
      status: "fail",
      detail: [
        "the replay ended in CheckpointMismatch at seq 11 (the document differs)",
      ],
    });
    const erred = report({ status: "error", error: "Chromium did not start" });
    expect(checksOf(replaysOf(erred), 0).replay.detail).toEqual([
      "the replay ended in an error: Chromium did not start",
    ]);
    expect(checksOf(replaysOf(replayed(2)), 0).replay.status).toBe("pass");
  });

  it("fails replay unless every logged checkpoint was compared", () => {
    // The session logs two checkpoints; a replay that compared fewer, or
    // more, did not compare the log's.
    expect(checksOf(replaysOf(replayed(1)), 0).replay).toEqual({
      name: "replay",
      status: "fail",
      detail: ["1 of 2 checkpoint(s) were compared"],
    });
    expect(checksOf(replaysOf(replayed(3)), 0).replay.detail).toEqual([
      "3 of 2 checkpoint(s) were compared",
    ]);
    expect(checksOf(replaysOf(replayed(2)), 0).replay.status).toBe("pass");
  });

  it("fails replay on a recording with no Checkpoint to compare", () => {
    // Its replay reaches End having compared nothing, which proves nothing;
    // nor can the checkpoint fault be seeded, which divergence reports.
    const records = renumber(SESSION.filter((r) => r.record !== "Checkpoint"));
    const checks = checksOf(replaysOf(replayed(0, 2), records), 1);
    expect(checks.replay).toEqual({
      name: "replay",
      status: "fail",
      detail: ["the recording has no Checkpoint to compare"],
    });
    expect(checks.divergence).toEqual({
      name: "divergence",
      status: "fail",
      detail: ["the recording has no Checkpoint to alter"],
    });
    expect(checks.inject.status).toBe("pass");
  });

  it("fails inject when the injections do not match the input tasks, fewer or more", () => {
    // Two input tasks: one left out, or one injected twice, is not what was
    // recorded.
    expect(checksOf(replaysOf(replayed(2, 1)), 1).inject).toEqual({
      name: "inject",
      status: "fail",
      detail: ["1 of 2 input task(s) were injected"],
    });
    expect(checksOf(replaysOf(replayed(2, 3)), 1).inject).toEqual({
      name: "inject",
      status: "fail",
      detail: ["3 of 2 input task(s) were injected"],
    });
    expect(checksOf(replaysOf(replayed(2, 2)), 1).inject.status).toBe("pass");
  });

  it("fails inject when a DOM event reached the window while inject ran", () => {
    // The framework dispatched the event instead of calling the handler it
    // registered (§9.5): one event is enough.
    expect(checksOf(replaysOf(replayed(2, 2, ["click"])), 1).inject).toEqual({
      name: "inject",
      status: "fail",
      detail: [
        "inject dispatched DOM events instead of calling the registered handler: click",
      ],
    });
    expect(checksOf(replaysOf(replayed(2, 2)), 1).inject.status).toBe("pass");
  });

  it("fails divergence when a seeded fault diverged at another seq", () => {
    // The altered checkpoint must be found where it was altered, not at a
    // later record.
    const late = replaysOf(replayed(2), SESSION, (f) =>
      diverged(f.kind, f.name === "checkpoint" ? "5" : f.seq),
    );
    expect(checksOf(late, 0).divergence).toEqual({
      name: "divergence",
      status: "fail",
      detail: [
        "checkpoint: expected CheckpointMismatch at seq 4, got CheckpointMismatch at seq 5 (seeded)",
      ],
    });
    expect(checksOf(replaysOf(replayed(2)), 0).divergence.status).toBe("pass");
  });

  it("fails divergence when a seeded fault diverged otherwise, or not at all", () => {
    // The Refusal was met at its seq, but taken for a read.
    const misread = replaysOf(replayed(2), SESSION, (f) =>
      diverged(f.name === "refusal" ? "ExtraRead" : f.kind, f.seq),
    );
    expect(checksOf(misread, 0).divergence.detail).toEqual([
      "refusal: expected NonReplayable at seq 6, got ExtraRead at seq 6 (seeded)",
    ]);
    // An edit the replay did not notice.
    const unnoticed = replaysOf(replayed(2), SESSION, (f) =>
      f.name === "extra-read" ? replayed(2) : diverged(f.kind, f.seq),
    );
    expect(checksOf(unnoticed, 0).divergence.detail).toEqual([
      "extra-read: expected ExtraRead at seq 2, got a complete replay",
    ]);
  });
});
