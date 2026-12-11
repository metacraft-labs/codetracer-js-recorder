/**
 * The non-interference leg of the conformance suite
 * (`packages/boundary-conformance/src/noninterference.ts`; CodeTracer's
 * JS-Boundary-Recording specification §11.3.6, §9.9), piece by piece: the
 * secrets a pair of sessions can be recorded with (`secretsProblem`), the
 * forms the secret scan looks for (`encodedForms`, `occursIn`), what the
 * comparison of the two logs reads (`firstDifference`), each check of the
 * module comment's table (`runNoninterferenceChecks`) and the fixtures the
 * leg runs (`noninterferenceFixtures`).
 *
 * `tests/boundary/sensitive.test.ts` runs the whole leg on the suite's
 * builds in headless Chromium, with its falsifier, and
 * `noninterference-compare.test.ts` pins the comparison on the shift a
 * streamed body's optional network task causes. A real build cannot be
 * made to fail each check on demand, and every function here is a pure
 * function of the two sessions' decoded records, uploaded batches,
 * declarations and replay reports, so each case is one departure from an
 * otherwise conforming pair, written by hand: the records in the shape the
 * shim writes them, numbered by the replay package's own `renumber`, and
 * replay reports that carry only the fields the checks read. No mocks, and
 * no browser.
 */

import { describe, expect, it } from "vitest";

import type {
  BlobRef,
  BoundaryRecord,
} from "../../packages/boundary-format/src/index.js";
import {
  DEFAULT_SECRETS,
  encodedForms,
  type FixturePair,
  firstDifference,
  fixtureNamed,
  noninterferenceFixtures,
  occursIn,
  type ProtocolLevel,
  PUBLIC_PROBE,
  type Recording,
  REQUIRED_CAPABILITIES,
  runNoninterferenceChecks,
  secretsProblem,
  SENSITIVE_CAPABILITY,
  SENSITIVE_FIXTURES,
  type Session,
} from "../../packages/boundary-conformance/src/index.js";
import {
  renumber,
  type ReplayReport,
  withRecordBefore,
  withRecordReplaced,
} from "../../packages/boundary-replay/src/index.js";

const utf8 = (s: string) => new TextEncoder().encode(s);
const inline = (s: string): BlobRef => ({ kind: "inline", bytes: utf8(s) });

/** X, the default secret with an uppercase letter, and Y (§11.3.6). */
const [X, Y] = DEFAULT_SECRETS;

/** The capabilities a level-1 framework declares for this leg (§9.2). */
const CAPABILITIES = [...REQUIRED_CAPABILITIES, SENSITIVE_CAPABILITY];

/** The `Header` of a session whose recorder declared `caps`. */
function header(caps: readonly string[] = CAPABILITIES): BoundaryRecord {
  return {
    record: "Header",
    vocab: 1,
    protocol_level: 1,
    recorder_id: "test-recorder/1",
    framework: "test/1",
    build_hash: "ab".repeat(32),
    session_id: "0123456789abcdef0123456789abcdef",
    prev_session: "",
    capabilities: JSON.stringify(caps),
  };
}
const end = (): BoundaryRecord => ({ record: "End", last_seq: 0n, reason: 2 });

/** A task that ran: a network task (kind 4) unless `kind` says otherwise. */
const task = (task_id: bigint, kind = 4): BoundaryRecord => ({
  record: "Task",
  seq: 0n,
  task_id,
  kind,
});

describe("secretsProblem: the secrets a pair can be recorded with (§11.3.6)", () => {
  it("refuses the same secret twice", () => {
    expect(secretsProblem("abcd", "abcd")).toBe("the two secrets are the same");
    expect(secretsProblem("abcd", "abce")).toBeUndefined();
    expect(secretsProblem(...DEFAULT_SECRETS)).toBeUndefined();
  });

  it("refuses secrets of different UTF-16 lengths, whichever is longer", () => {
    expect(secretsProblem("abcde", "abcd")).toBe(
      "the secrets differ in UTF-16 length (5 and 4)",
    );
    expect(secretsProblem("abcd", "abcde")).toBe(
      "the secrets differ in UTF-16 length (4 and 5)",
    );
    expect(secretsProblem("abcd", "abce")).toBeUndefined();
  });

  it("refuses secrets shorter than the 4 code units a recorder holes", () => {
    expect(secretsProblem("abc", "abd")).toMatch(
      /^a secret must be at least 4 UTF-16 code units/,
    );
    expect(secretsProblem("abcd", "abce")).toBeUndefined();
  });

  it("refuses a character that is not one printable key", () => {
    // A control character; DEL; and a character outside the BMP, which is
    // two UTF-16 code units typed as one key: "ab\u{1f600}" is as long as
    // "abcd" but one keystroke shorter.
    for (const odd of ["ab\tc", "abc\u007f", "ab\u{1f600}"]) {
      expect(secretsProblem(odd, "abcd")).toBe(
        `the secret ${JSON.stringify(odd)} holds a character that is not one printable key`,
      );
    }
    // A space and punctuation are printable keys.
    expect(secretsProblem("a b!", "a b?")).toBeUndefined();
  });
});

describe("encodedForms and occursIn: what the secret scan looks for (§5.2.1)", () => {
  it("lists each form a page or a recorder may write a value in, once", () => {
    // Nothing to encode: one form.
    expect(encodedForms("abcd")).toEqual(["abcd"]);
    // A space: URL-encoded as %20, form-encoded as +.
    expect(encodedForms("my pass")).toEqual([
      "my pass",
      "my%20pass",
      "my+pass",
    ]);
    // A quote: URL-encoded as %22 both ways, JSON-escaped with a backslash.
    expect(encodedForms('pa"ss')).toEqual(['pa"ss', "pa%22ss", 'pa\\"ss']);
  });

  it("finds a value in any body, in any one of its forms, and only in the bytes a body views", () => {
    const secret = "my pass";
    // Each form alone is found: a query string, a form body, a JSON body.
    expect(occursIn([utf8("user=me&pass=my%20pass")], secret)).toBe(true);
    expect(occursIn([utf8("user=me&pass=my+pass")], secret)).toBe(true);
    expect(occursIn([utf8('{"pass":"pa\\"ss"}')], 'pa"ss')).toBe(true);
    expect(occursIn([utf8("first"), utf8("then my pass")], secret)).toBe(true);
    expect(occursIn([utf8("my-pass mypass my%2Bpass")], secret)).toBe(false);
    expect(occursIn([], secret)).toBe(false);
    // A body may be a view of a larger buffer: only its own bytes count.
    const whole = utf8("my pass|other");
    expect(occursIn([whole.subarray(7)], secret)).toBe(false);
    expect(occursIn([whole.subarray(0, 7)], secret)).toBe(true);
  });
});

/** The streamed request's ids, and a second request's. */
const REQ = 1n;
const TASK = 118n;
const OTHER_REQ = 2n;
const OTHER_TASK = 119n;

/**
 * A `fetch` whose response body is streamed: its `NetRequest` and, right
 * after it, the `TaskReg{kind 4}` of the network task the body's pieces may
 * arrive in (§6). {@link renumber} sets every `seq`.
 */
const request = (req_id: bigint, task_id: bigint): BoundaryRecord[] => [
  {
    record: "NetRequest",
    seq: 0n,
    req_id,
    api: 1,
    method: "GET",
    url: `/ct-conformance/stream/${req_id}`,
    body_digest: "",
  },
  { record: "TaskReg", seq: 0n, task_id, kind: 4, delay_ms: 0 },
];

/**
 * A `WsMessage` of request `req_id`: a piece (`dir` 1) or the end (`dir`
 * 4) of its streamed body, which is no message (`frame` 0), or with `frame`
 * 1 a text message.
 */
const message = (req_id: bigint, dir: number, frame = 0): BoundaryRecord => ({
  record: "WsMessage",
  seq: 0n,
  req_id,
  dir,
  frame,
  event: "",
  last_event_id: "",
  data: inline("{}"),
});

/** Whether a record is request `req`'s `WsMessage` in direction `dir`. */
const messageOf =
  (req: bigint, dir = 1) =>
  (r: BoundaryRecord) =>
    r.record === "WsMessage" && r.req_id === req && r.dir === dir;

/** `Header`, `records` and `End`, numbered as a recorder numbers them. */
const log = (...records: BoundaryRecord[]) =>
  renumber([header(), ...records, end()]);

/** `records` with `record` inserted before the first record `p` accepts. */
function insertBefore(
  records: readonly BoundaryRecord[],
  p: (r: BoundaryRecord) => boolean,
  record: BoundaryRecord,
): BoundaryRecord[] {
  const at = records.findIndex(p);
  if (at < 0) throw new Error("no record to insert before");
  return withRecordBefore(records, at, record);
}

/** The `End.last_seq` of a log. */
function lastSeq(records: readonly BoundaryRecord[]): bigint {
  const last = records[records.length - 1];
  if (last?.record !== "End") throw new Error("the log does not end in End");
  return last.last_seq;
}

describe("firstDifference: what the comparison of two logs reads (§11.3.6 step 2, §6)", () => {
  /** A streamed body whose piece and end were there when the page read them. */
  const STREAMED = log(...request(REQ, TASK), message(REQ, 1), message(REQ, 4));

  it("leaves out the network task before a streamed body's piece or end, and the positions it shifts", () => {
    // The same body where the end, or the piece, came in a network task of
    // its own: the browser's timing decides that, not the secret.
    const endTask = insertBefore(STREAMED, messageOf(REQ, 4), task(TASK));
    const pieceTask = insertBefore(STREAMED, messageOf(REQ), task(TASK));
    // Not vacuous: a record more, and End.last_seq moved on by one.
    expect(endTask).toHaveLength(STREAMED.length + 1);
    expect(lastSeq(endTask)).toBe(lastSeq(STREAMED) + 1n);
    expect(firstDifference(endTask, STREAMED)).toBeUndefined();
    expect(firstDifference(STREAMED, endTask)).toBeUndefined();
    expect(firstDifference(pieceTask, STREAMED)).toBeUndefined();
    expect(firstDifference(pieceTask, endTask)).toBeUndefined();
  });

  it("compares a network task before a message that is no body's piece or end", () => {
    // A text message (frame 1) is never a body's piece, so a task before
    // one is not the optional task, even with the request's own task id.
    const messages = log(...request(REQ, TASK), message(REQ, 1, 1));
    const withTask = insertBefore(messages, messageOf(REQ), task(TASK));
    expect(firstDifference(withTask, messages)).toMatch(
      /^record 3 differs beyond Declassify\.output: with X \{"record":"Task","task_id":"118","kind":4\} at seq 3, with Y \{"record":"WsMessage","req_id":"1","dir":1,"frame":1,.*\} at seq 3$/,
    );
    // The same task before a piece (frame 0) is left out.
    const pieces = log(...request(REQ, TASK), message(REQ, 1, 0));
    const pieceTask = insertBefore(pieces, messageOf(REQ), task(TASK));
    expect(firstDifference(pieceTask, pieces)).toBeUndefined();
  });

  it("compares a task of another kind before a body's piece", () => {
    // A timer's task (kind 1) is no network task, even with the request's
    // task id: it is compared like any other record.
    const timer = insertBefore(STREAMED, messageOf(REQ), task(TASK, 1));
    expect(firstDifference(timer, STREAMED)).toMatch(
      /with X \{"record":"Task","task_id":"118","kind":1\} at seq 3, with Y \{"record":"WsMessage"/,
    );
    const network = insertBefore(STREAMED, messageOf(REQ), task(TASK));
    expect(firstDifference(network, STREAMED)).toBeUndefined();
  });

  it("compares the task one request registered before another request's piece", () => {
    // Only the task the piece's own request registered is the optional one.
    const two = log(
      ...request(REQ, TASK),
      ...request(OTHER_REQ, OTHER_TASK),
      message(OTHER_REQ, 1),
    );
    const foreign = insertBefore(two, messageOf(OTHER_REQ), task(TASK));
    expect(firstDifference(foreign, two)).toMatch(
      /with X \{"record":"Task","task_id":"118","kind":4\} at seq 5, with Y \{"record":"WsMessage","req_id":"2"/,
    );
    const own = insertBefore(two, messageOf(OTHER_REQ), task(OTHER_TASK));
    expect(firstDifference(own, two)).toBeUndefined();
  });

  it("compares how many records a Gap stands for and why End ended, not where they are", () => {
    const gap = (records: number): BoundaryRecord => ({
      record: "Gap",
      first_seq: 1n,
      last_seq: BigInt(records),
      reason: 1,
    });
    const gapped = (records: number) =>
      log(
        ...request(REQ, TASK),
        message(REQ, 1),
        gap(records),
        message(REQ, 4),
      );
    // A Gap of 3 records and one of 5, at the same place.
    expect(firstDifference(gapped(3), gapped(5))).toMatch(
      /^record 4 differs beyond Declassify\.output: with X \{"record":"Gap","reason":1,"records":"3"\} at seq 4\.\.6, with Y \{"record":"Gap","reason":1,"records":"5"\} at seq 4\.\.8$/,
    );
    // The Gap of 3, moved on by the optional task before the piece.
    const moved = insertBefore(gapped(3), messageOf(REQ), task(TASK));
    expect(firstDifference(moved, gapped(3))).toBeUndefined();
    // End.last_seq says where End is; its reason, why the session ended.
    const base = gapped(3);
    const at = base.length - 1;
    const later = withRecordReplaced(base, at, {
      record: "End",
      last_seq: lastSeq(base) + 10n,
      reason: 2,
    });
    expect(firstDifference(later, base)).toBeUndefined();
    const otherReason = withRecordReplaced(base, at, {
      record: "End",
      last_seq: lastSeq(base),
      reason: 3,
    });
    expect(firstDifference(otherReason, base)).toMatch(
      /with X \{"record":"End","reason":3\}, with Y \{"record":"End","reason":2\}$/,
    );
  });
});

const FIXTURE = fixtureNamed("sensitive-login");

/** The leg's checks, in the report order of the module comment's table. */
const CHECKS = [
  "recordings",
  "declaration",
  "vacuity",
  "differs-only-in-declassify",
  "no-secret-in-batches",
  "replay-a",
  "replay-b",
];

const checkpoint = (ordinal: number): BoundaryRecord => ({
  record: "Checkpoint",
  seq: 0n,
  ordinal,
  scheme: "dom-v1",
  state_hash: "00",
  dom_digest: "00",
});

/**
 * One session of the login: the page submitted the form and called the
 * declassifier `passwordStrength`, which answered `output`; `extra` records
 * follow that call. A checkpoint before the task, and the final one before
 * `End`.
 */
function sessionLog(output: string, ...extra: BoundaryRecord[]) {
  return renumber([
    header(),
    checkpoint(0),
    task(1n, 5),
    {
      record: "Input",
      seq: 0n,
      task_id: 1n,
      type: "submit",
      target: "iid:form",
      props: "{}",
      label: "",
    },
    { record: "Declassify", seq: 0n, fn_id: "passwordStrength", output },
    ...extra,
    checkpoint(1),
    end(),
  ]);
}

/** What a session uploads: the public probe and the strength, no secret. */
const upload = (output: string) =>
  utf8(`{"user":"${PUBLIC_PROBE}","strength":${output}}`);

/** A replay report with only the fields the checks read. */
function report(fields: {
  status: ReplayReport["status"];
  checkpoints: number;
  divergence?: { kind: string; seq: string; cause: string; detail: string };
}): ReplayReport {
  return {
    injections: 0,
    dispatchedDuringInject: [],
    ...fields,
  } as unknown as ReplayReport;
}

/** A replay with placeholders that reached `End`, comparing `checkpoints`. */
const replayed = (checkpoints: number) =>
  report({ status: "replayed", checkpoints });

/**
 * The session typing `secret` whose declassifier answered `output`: it ran
 * its interaction, its log decoded and replayed to `End` with every
 * checkpoint compared, and its framework declared `sensitive`.
 */
function session(
  secret: string,
  output: string,
  records = sessionLog(output),
): Session {
  return {
    secret,
    records,
    recording: {
      interactionProblems: [],
      targets: {},
      pageUrl: "http://127.0.0.1/sensitive-login/index.html",
      batches: [upload(output)],
      declaration: {
        present: true,
        protocol: 1,
        framework: "test/1",
        capabilities: CAPABILITIES,
      },
    },
    replay: replayed(records.filter((r) => r.record === "Checkpoint").length),
  };
}

/**
 * A conforming pair: X holds an uppercase letter, so the declassifier counts
 * 4 character classes in it and 3 in Y; nothing else differs.
 */
const conforming = (): FixturePair => ({
  fixture: FIXTURE,
  a: session(X, "4"),
  b: session(Y, "3"),
  discarded: [],
  earlier: [],
});

/** `s` with the `fields` of its recording replaced. */
const withRecording = (s: Session, fields: Partial<Recording>): Session => ({
  ...s,
  recording: { ...s.recording, ...fields },
});

/** The checks of `pair` at `level`, by name. */
const checksOf = (pair: FixturePair, level: ProtocolLevel = 1) =>
  Object.fromEntries(
    runNoninterferenceChecks(pair, level).map((c) => [c.name, c]),
  );

/** Each check's name and status, in report order. */
const statusesOf = (pair: FixturePair, level: ProtocolLevel) =>
  runNoninterferenceChecks(pair, level).map((c) => [c.name, c.status]);

describe("runNoninterferenceChecks: the checks of one fixture's pair (§11.3.6, §9.9)", () => {
  it("passes a conforming pair, and checks declaration at level 1 only", () => {
    expect(runNoninterferenceChecks(conforming(), 1)).toEqual(
      CHECKS.map((name) => ({ name, status: "pass", detail: [] })),
    );
    // The generic shim declares nothing (§11.3.1).
    expect(statusesOf(conforming(), 0)).toEqual([
      ["recordings", "pass"],
      ["declaration", "not-applicable-at-level-0"],
      ["vacuity", "pass"],
      ["differs-only-in-declassify", "pass"],
      ["no-secret-in-batches", "pass"],
      ["replay-a", "pass"],
      ["replay-b", "pass"],
    ]);
  });

  it("fails recordings when a session did not run or its log does not decode", () => {
    const p = conforming();
    const stalled = withRecording(p.a, {
      interactionProblems: ["waitFor status: timed out"],
    });
    expect(checksOf({ ...p, a: stalled }).recordings).toEqual({
      name: "recordings",
      status: "fail",
      detail: ["the session typing X did not run: waitFor status: timed out"],
    });
    const truncated: Session = {
      ...p.b,
      decodeError: "the log ends TruncatedMidRecord, not with End",
    };
    const checks = checksOf({ ...p, b: truncated });
    expect(checks.recordings).toEqual({
      name: "recordings",
      status: "fail",
      detail: [
        "the session typing Y: the log ends TruncatedMidRecord, not with End",
      ],
    });
    // The checks that read the logs say the same, and read nothing more.
    expect(checks.vacuity.detail).toEqual(checks.recordings.detail);
    expect(checks["replay-b"].detail).toEqual(checks.recordings.detail);
  });

  it("fails declaration unless the framework declares sensitive and the Header carries it", () => {
    const p = conforming();
    // The framework's declaration leaves sensitive out; the Header has it.
    const undeclared = withRecording(p.a, {
      declaration: {
        present: true,
        protocol: 1,
        framework: "test/1",
        capabilities: [...REQUIRED_CAPABILITIES],
      },
    });
    expect(checksOf({ ...p, a: undeclared }).declaration).toEqual({
      name: "declaration",
      status: "fail",
      detail: [
        'the framework does not declare the "sensitive" capability (§9.2)',
      ],
    });
    // The framework declares it, but the Header the recorder wrote does not
    // carry it.
    const records = [header(REQUIRED_CAPABILITIES), ...p.b.records!.slice(1)];
    expect(checksOf({ ...p, b: { ...p.b, records } }).declaration).toEqual({
      name: "declaration",
      status: "fail",
      detail: ['Header.capabilities does not carry "sensitive"'],
    });
  });

  it("fails vacuity when no declassifier output differs between the sessions", () => {
    // Both secrets rate the same: nothing either session records depends
    // on which was typed, and the two upload the same bytes.
    const p = conforming();
    expect(checksOf({ ...p, b: session(Y, "4") }).vacuity).toEqual({
      name: "vacuity",
      status: "fail",
      detail: [
        expect.stringMatching(/^no Declassify\.output differs/),
        "the two sessions' batches are byte-identical",
      ],
    });
    expect(checksOf(p).vacuity.status).toBe("pass");
  });

  it("fails vacuity when the sessions' batches, joined, are the same bytes", () => {
    // The decoded logs' outputs differ, but the uploads do not, however
    // they were cut into batches.
    const p = conforming();
    const bytes = upload("4");
    for (const batches of [
      [bytes],
      [bytes.subarray(0, 9), bytes.subarray(9)],
    ]) {
      const b = withRecording(p.b, { batches });
      expect(checksOf({ ...p, b }).vacuity).toEqual({
        name: "vacuity",
        status: "fail",
        detail: ["the two sessions' batches are byte-identical"],
      });
    }
    expect(checksOf(p).vacuity.status).toBe("pass");
  });

  it("fails vacuity when the public probe is not in a session's batches", () => {
    // The scan must be shown to read what the recorder uploads.
    const p = conforming();
    const b = withRecording(p.b, { batches: [utf8('{"strength":3}')] });
    expect(checksOf({ ...p, b }).vacuity).toEqual({
      name: "vacuity",
      status: "fail",
      detail: [
        expect.stringContaining(
          `the public probe ${JSON.stringify(PUBLIC_PROBE)} typed into user is not in the batches of the session typing Y`,
        ),
      ],
    });
    expect(checksOf(p).vacuity.status).toBe("pass");
  });

  it("names the last pair's first difference, then each discarded pair's", () => {
    // Y's page wrote a mark X's did not: a difference beyond the
    // declassifier's output, and one that depends on the secret would be
    // in every pair recorded.
    const mark: BoundaryRecord = {
      record: "Mark",
      seq: 0n,
      name: "strength-shown",
      data: "{}",
    };
    const p = conforming();
    const b = session(Y, "3", sessionLog("3", mark));
    const discarded = ["the first pair's difference", "the second pair's"];
    const got = checksOf({ ...p, b, discarded })["differs-only-in-declassify"];
    expect(got.status).toBe("fail");
    expect(got.detail).toEqual([
      firstDifference(p.a.records!, b.records!),
      "(pair 1 of 3) the first pair's difference",
      "(pair 2 of 3) the second pair's",
    ]);
    expect(got.detail[0]).toMatch(/, with Y \{"record":"Mark"/);
    // When the last pair agrees, the check passes, whatever the earlier
    // pairs did: their differences did not depend on the secret.
    const agreed = checksOf({ ...p, discarded })["differs-only-in-declassify"];
    expect(agreed).toEqual({
      name: "differs-only-in-declassify",
      status: "pass",
      detail: [],
    });
  });

  it("scans every session's batches for both secrets, the earlier pairs' too", () => {
    const p = conforming();
    // Y's batches carry X, which Y never typed: say the server echoed the
    // first session's password to the second, and the page uploaded it.
    const echoed = withRecording(p.b, {
      batches: [upload("3"), utf8(`{"previous":"${X}"}`)],
    });
    expect(checksOf({ ...p, b: echoed })["no-secret-in-batches"]).toEqual({
      name: "no-secret-in-batches",
      status: "fail",
      detail: ["a secret occurs in the batches of the session typing Y"],
    });
    // A session of a pair that was recorded again uploaded too.
    const leaked = withRecording(session(X, "4"), {
      batches: [utf8(`{"pass":"${X}"}`)],
    });
    const again: FixturePair = {
      ...p,
      discarded: ["the first pair's difference"],
      earlier: [leaked, session(Y, "3")],
    };
    const got = checksOf(again)["no-secret-in-batches"];
    expect(got.status).toBe("fail");
    // Only the prefix: the check labels an earlier pair's session by
    // identity with this pair's X session (`s === a`), so this session,
    // which typed X, is reported as typing Y. That mislabel is a separate
    // fix in noninterference.ts.
    expect(got.detail).toEqual([
      expect.stringMatching(/^a secret occurs in the batches of the session/),
    ]);
    expect(checksOf(p)["no-secret-in-batches"].status).toBe("pass");
  });

  it("finds a session's own secret in its batches, for either secret", () => {
    // The likeliest leak: a session uploads the password it typed itself.
    const p = conforming();
    const ownX = withRecording(p.a, {
      batches: [upload("4"), utf8(`{"pass":"${X}"}`)],
    });
    expect(checksOf({ ...p, a: ownX })["no-secret-in-batches"]).toEqual({
      name: "no-secret-in-batches",
      status: "fail",
      detail: ["a secret occurs in the batches of the session typing X"],
    });
    const ownY = withRecording(p.b, {
      batches: [upload("3"), utf8(`{"pass":"${Y}"}`)],
    });
    expect(checksOf({ ...p, b: ownY })["no-secret-in-batches"]).toEqual({
      name: "no-secret-in-batches",
      status: "fail",
      detail: ["a secret occurs in the batches of the session typing Y"],
    });
  });

  it("scans every session of the earlier pairs, not only the first", () => {
    const p = conforming();
    const leaked = withRecording(session(Y, "3"), {
      batches: [upload("3"), utf8(`{"pass":"${Y}"}`)],
    });
    const again: FixturePair = {
      ...p,
      discarded: ["the first pair's difference"],
      earlier: [session(X, "4"), leaked],
    };
    expect(checksOf(again)["no-secret-in-batches"]).toEqual({
      name: "no-secret-in-batches",
      status: "fail",
      detail: ["a secret occurs in the batches of the session typing Y"],
    });
  });

  it("names a session whose batches carry a secret by the secret it typed, an earlier pair's too", () => {
    // Every pair is recorded typing X in its first session and Y in its
    // second (the module comment), and the message names a session by what
    // it typed. An earlier pair's sessions are neither the last pair's `a`
    // nor its `b`, so naming a session by which of those it is called the
    // earlier session that typed X "the session typing Y".
    const p = conforming();
    // The session uploaded the secret it typed, as a page that sends its
    // password field's value would.
    const leaky = (s: Session) =>
      withRecording(s, {
        batches: [...s.recording.batches!, utf8(`{"pass":"${s.secret}"}`)],
      });
    const scan = (pair: FixturePair) => checksOf(pair)["no-secret-in-batches"];
    // The two pairs recorded before the last (at most MAX_ATTEMPTS, 3, are
    // recorded), in the order the leg keeps them: each pair's X, then its Y.
    const earlier = [
      session(X, "4"),
      session(Y, "3"),
      session(X, "4"),
      session(Y, "3"),
    ];
    const twice: FixturePair = {
      ...p,
      discarded: ["the first pair's difference", "the second pair's"],
      earlier,
    };
    for (const [i, typed] of ["X", "Y", "X", "Y"].entries()) {
      const one = earlier.map((s, j) => (j === i ? leaky(s) : s));
      expect(scan({ ...twice, earlier: one }), `earlier[${i}]`).toEqual({
        name: "no-secret-in-batches",
        status: "fail",
        detail: [
          `a secret occurs in the batches of the session typing ${typed}`,
        ],
      });
    }
    // The last pair's sessions are named the same way.
    expect(scan({ ...twice, a: leaky(p.a) }).detail).toEqual([
      "a secret occurs in the batches of the session typing X",
    ]);
    expect(scan({ ...twice, b: leaky(p.b) }).detail).toEqual([
      "a secret occurs in the batches of the session typing Y",
    ]);
    expect(scan(twice).status).toBe("pass");
  });

  it("fails no-secret-in-batches when a session uploaded no batch to scan", () => {
    // Finding no secret in nothing would prove nothing.
    const p = conforming();
    for (const batches of [[], undefined]) {
      const b = withRecording(p.b, { batches });
      expect(checksOf({ ...p, b })["no-secret-in-batches"]).toEqual({
        name: "no-secret-in-batches",
        status: "fail",
        detail: ["a session uploaded no batch to scan"],
      });
    }
    expect(checksOf(p)["no-secret-in-batches"].status).toBe("pass");
  });

  it("fails replay-a or replay-b when a log does not replay to its End", () => {
    const p = conforming();
    // The page branched on the password outside a declassifier, and replay
    // gave it a placeholder: the replay diverged after the first
    // checkpoint. The detail names the divergence, not the checkpoint the
    // replay never reached.
    const diverged = report({
      status: "diverged",
      checkpoints: 1,
      divergence: {
        kind: "ExtraRead",
        seq: "4",
        cause: "substituted-sensitive",
        detail: "a Clock read where the log has Declassify",
      },
    });
    const checks = checksOf({ ...p, a: { ...p.a, replay: diverged } });
    expect(checks["replay-a"]).toEqual({
      name: "replay-a",
      status: "fail",
      detail: [
        "replaying the session typing X ended in ExtraRead at seq 4 (cause substituted-sensitive: a Clock read where the log has Declassify)",
      ],
    });
    expect(checks["replay-b"].status).toBe("pass");
    const unreplayed = checksOf({ ...p, b: { ...p.b, replay: undefined } });
    expect(unreplayed["replay-b"].detail).toEqual([
      "the session typing Y was not replayed",
    ]);
  });

  it("fails replay-a or replay-b unless every logged checkpoint was compared, and there was one", () => {
    const p = conforming();
    const partial = checksOf({ ...p, b: { ...p.b, replay: replayed(1) } });
    expect(partial["replay-b"]).toEqual({
      name: "replay-b",
      status: "fail",
      detail: ["1 of 2 checkpoint(s) were compared"],
    });
    // A log with no Checkpoint replays to End having compared nothing.
    const records = renumber(
      p.b.records!.filter((r) => r.record !== "Checkpoint"),
    );
    const blind = checksOf({
      ...p,
      b: { ...p.b, records, replay: replayed(0) },
    });
    expect(blind["replay-b"]).toEqual({
      name: "replay-b",
      status: "fail",
      detail: ["the session typing Y has no Checkpoint"],
    });
    expect(checksOf(p)["replay-b"].status).toBe("pass");
  });
});

describe("noninterferenceFixtures: the fixtures the leg runs", () => {
  it("runs every fixture with sensitive fields, or the named ones, and refuses one without", () => {
    const names = SENSITIVE_FIXTURES.map((f) => f.name);
    expect(noninterferenceFixtures()).toEqual([...SENSITIVE_FIXTURES]);
    const named = noninterferenceFixtures(["sensitive-pin", "sensitive-login"]);
    expect(named.map((f) => f.name)).toEqual([
      "sensitive-pin",
      "sensitive-login",
    ]);
    // A password field is not enough: the fixture declares the fields the
    // secret and the public probe are typed into.
    const refused = () =>
      noninterferenceFixtures(["sensitive-login", "password-form"]);
    expect(refused).toThrow(
      `the fixture "password-form" has no sensitive fields; the non-interference leg runs ${names.join(", ")}`,
    );
    expect(() => noninterferenceFixtures(["no-such-fixture"])).toThrow(
      /no fixture named "no-such-fixture"/,
    );
  });
});
