/**
 * The record leg's checks (`runRecordChecks` and the read multiset in
 * `packages/boundary-conformance/src/checks.ts`; CodeTracer's
 * JS-Boundary-Recording specification §9.9) on hand-built recordings: a
 * conforming level-1 run and a conforming level-0 run pass every check, and
 * each rule is met by exactly one departure from them, with the problem the
 * check reports for it.
 *
 * `tests/boundary/conformance.test.ts` runs the checks on what real builds
 * recorded in headless Chromium, where a conforming framework never writes
 * most of these departures and the reference framework's seeded defects
 * reach only a few. Here every log is written by the shared codec
 * (`encodeLog`) and decoded strictly by the checks themselves: no browser
 * and no mocks.
 */

import { describe, expect, it } from "vitest";

import {
  type BoundaryRecord,
  encodeLog,
} from "../../packages/boundary-format/src/index.js";
import {
  type CheckResult,
  type DeclarationSnapshot,
  type EnvelopeResult,
  type Fixture,
  type FixtureRun,
  type ProtocolLevel,
  type Recording,
  type RecordCheckName,
  type TargetResolution,
  RECORD_CHECKS,
  readKeyOf,
  readMultiset,
  runRecordChecks,
} from "../../packages/boundary-conformance/src/index.js";
import { renumber } from "../../packages/boundary-replay/src/index.js";

const BUILD = "ab".repeat(32);
const SESSION = "0123456789abcdef0123456789abcdef";
const PAGE = "http://127.0.0.1:4173/unit/index.html";
const FRAMEWORK = "ct-unit/1.0.0";
const SCHEME = "ct-unit-state-v1";
const CAPS = ["input", "targets", "inject", "checkpoint", "labels"];
const STATE = "5a".repeat(32);
const DOM = "d0".repeat(32);
const OTHER_DOM = "e1".repeat(32);

type Fields = Record<string, unknown>;

/** A seq-bearing record with a placeholder `seq`; {@link renumber} sets it. */
const rec = (record: string, fields: Fields): BoundaryRecord =>
  ({ record, seq: 0n, ...fields }) as unknown as BoundaryRecord;

/** The IEEE-754 bits of `v`, as a recorder writes them into `Clock.bits`. */
function bitsOf(v: number): bigint {
  const d = new DataView(new ArrayBuffer(8));
  d.setFloat64(0, v);
  return d.getBigUint64(0);
}

const header = (fields: Fields = {}): BoundaryRecord =>
  ({
    record: "Header",
    vocab: 1,
    protocol_level: 1,
    recorder_id: "ct-unit-recorder/1",
    framework: FRAMEWORK,
    build_hash: BUILD,
    session_id: SESSION,
    prev_session: "",
    capabilities: JSON.stringify(CAPS),
    ...fields,
  }) as unknown as BoundaryRecord;

const env = (url = PAGE): BoundaryRecord =>
  ({
    record: "Env",
    ua: "",
    ua_major: 0,
    viewport_w: 800,
    viewport_h: 600,
    dpr: 1,
    locale: "en-US",
    tz: "UTC",
    fonts_digest: "",
    color_scheme: 0,
    reduced_motion: 0,
    arms: "",
    url,
    referrer_origin: "",
    traceparent: "",
  }) as unknown as BoundaryRecord;

const END = { record: "End", last_seq: 0n, reason: 1 } as BoundaryRecord;

const task = (task_id: bigint, kind: number) => rec("Task", { task_id, kind });
const clock = (ms: number) => rec("Clock", { src: 1, bits: bitsOf(ms) });
const input = (task_id: bigint, fields: Fields = {}) =>
  rec("Input", {
    task_id,
    type: "click",
    target: "iid:btn",
    props: "{}",
    label: "Increment",
    ...fields,
  });
const domEffect = (fields: Fields = {}) =>
  rec("DomEffect", { target: "iid:out", effect: 1, value: "1", ...fields });
const scrubbed = (target: string) =>
  rec("Scrubbed", { target, class: 1, length: 4 });
const checkpoint = (fields: Fields = {}) =>
  rec("Checkpoint", {
    ordinal: 0,
    scheme: SCHEME,
    state_hash: STATE,
    dom_digest: DOM,
    ...fields,
  });
/** A level-0 checkpoint: `dom-v1`, whose state hash is the document's. */
const domCheckpoint = (fields: Fields = {}) =>
  checkpoint({ scheme: "dom-v1", state_hash: DOM, dom_digest: "", ...fields });

/**
 * The clean session's macrotasks, before its final checkpoint: a timer
 * (`Task{kind: 1}`) reads the wall clock (seqs 1, 2); a click writes the
 * output's value (`DomEffect`, seq 3) and runs its handler (`Task{kind: 5}`
 * and its `Input`, seqs 4, 5).
 */
const interaction = (): BoundaryRecord[] => [
  task(1n, 1),
  clock(1000),
  domEffect(),
  task(2n, 5),
  input(2n),
];

/** A whole log: `Header`, `Env`, `body`, `End`, numbered from seq 1. */
const session = (body: BoundaryRecord[], headerFields: Fields = {}) =>
  renumber([header(headerFields), env(), ...body, END]);

const LEVEL0_HEADER: Fields = {
  protocol_level: 0,
  framework: "",
  capabilities: "[]",
};

/** The level-1 log of the clean session (its final checkpoint is seq 6). */
const levelOneLog = (body = interaction(), headerFields: Fields = {}) =>
  session([...body, checkpoint()], headerFields);

/** The level-0 log of the clean session. */
const levelZeroLog = (body = interaction(), headerFields: Fields = {}) =>
  session([...body, domCheckpoint()], { ...LEVEL0_HEADER, ...headerFields });

const FIXTURE: Fixture = {
  name: "unit",
  title: "A hand-built fixture",
  contract: "A button (btn) whose click writes 1 into an output (out).",
  steps: [{ op: "click", fx: "btn" }],
  final: [{ fx: "out", text: "1" }],
  handlers: [{ type: "click", fx: "btn", count: 1 }],
  domEffects: [{ fx: "out", effect: 1, min: 1 }],
  reads: [
    { key: "Task:1", min: 1 },
    { key: "Clock:1", min: 1 },
  ],
};

const TARGETS: Record<string, TargetResolution> = {
  "iid:btn": { resolved: true, fx: "btn" },
  "iid:out": { resolved: true, fx: "out" },
  "iid:pw": { resolved: true, fx: "pw" },
};

const DECLARATION: DeclarationSnapshot = {
  present: true,
  protocol: 1,
  framework: FRAMEWORK,
  capabilities: CAPS,
  hasStop: true,
  hasResolveTarget: true,
};

/** What the harness collects from a page whose log is `records`. */
function recordingOf(
  records: BoundaryRecord[],
  fields: Partial<Recording> = {},
): Recording {
  return {
    interactionProblems: [],
    log: encodeLog(records),
    envelope: { problems: [], batches: [] },
    declaration: DECLARATION,
    targets: TARGETS,
    finalDomV1: DOM,
    pageUrl: PAGE,
    ...fields,
  };
}

interface RunEdit {
  records?: BoundaryRecord[];
  fixture?: Partial<Fixture>;
  recording?: Partial<Recording>;
  /** The perturbed page's recording; by default the same log as the page's. */
  perturbed?: Recording;
  noPerturbed?: boolean;
}

/** The clean level-1 run, with `edit` applied. */
function levelOne(edit: RunEdit = {}): FixtureRun {
  const records = edit.records ?? levelOneLog();
  return {
    fixture: { ...FIXTURE, ...edit.fixture },
    level: 1,
    buildHash: BUILD,
    recording: recordingOf(records, edit.recording),
    perturbed: edit.noPerturbed
      ? undefined
      : (edit.perturbed ?? recordingOf(records)),
  };
}

/** The clean level-0 run (no declaration, no perturbed page), with `edit`. */
function levelZero(edit: RunEdit = {}): FixtureRun {
  return {
    fixture: { ...FIXTURE, ...edit.fixture },
    level: 0,
    buildHash: BUILD,
    recording: recordingOf(edit.records ?? levelZeroLog(), {
      declaration: undefined,
      ...edit.recording,
    }),
  };
}

const runAt = (level: ProtocolLevel, edit: RunEdit = {}) =>
  level === 1 ? levelOne(edit) : levelZero(edit);

/** The result of the check `name` on `run`. */
function check(run: FixtureRun, name: RecordCheckName): CheckResult {
  const found = runRecordChecks(run).find((r) => r.name === name);
  if (found === undefined) throw new Error(`no ${name} check was run`);
  return found;
}

/** The problems the check `name` finds in `run` (empty when it passes). */
const problems = (run: FixtureRun, name: RecordCheckName): string[] =>
  check(run, name).detail;

describe("the record leg's checks on a conforming run", () => {
  it("pass every check of a conforming level-1 run", () => {
    expect(
      runRecordChecks(levelOne()).map((r) => [r.name, r.status, r.detail]),
    ).toEqual(RECORD_CHECKS.map((name) => [name, "pass", []]));
  });

  it("pass a conforming level-0 run and mark the level-1 checks not applicable", () => {
    expect(
      runRecordChecks(levelZero()).map((r) => [r.name, r.status, r.detail]),
    ).toEqual(
      RECORD_CHECKS.map((name) =>
        name === "declaration" || name === "targets"
          ? [
              name,
              "not-applicable-at-level-0",
              [`${name} is a level-1 property`],
            ]
          : [name, "pass", []],
      ),
    );
  });

  it("report the interaction's problems as the interaction check's", () => {
    const run = levelOne({
      recording: { interactionProblems: ["click btn: no such element"] },
    });
    expect(check(run, "interaction")).toEqual({
      name: "interaction",
      status: "fail",
      detail: ["click btn: no such element"],
    });
  });

  it("report a run whose log could not be collected by its reason", () => {
    const run = levelOne({
      recording: { log: undefined, collectError: "the page closed" },
    });
    expect(problems(run, "decode")).toEqual([
      "the log does not decode: the page closed",
    ]);
    expect(problems(run, "header")).toEqual([
      "the log does not decode (the page closed)",
    ]);
  });
});

describe("the decode check", () => {
  it("fails a log that stops before End at a frame boundary", () => {
    // chk-decode-term: only a log cut inside a frame would fail.
    const records = levelOneLog().filter((r) => r.record !== "End");
    const run = levelOne({ records });
    expect(problems(run, "decode")).toEqual([
      "the log ends TruncatedUnterminated, not with End",
    ]);
  });

  it("fails a log cut inside its End frame", () => {
    const run = levelOne();
    const log = run.recording.log as Uint8Array;
    run.recording.log = log.subarray(0, log.length - 2);
    expect(problems(run, "decode")).toEqual([
      "the log ends TruncatedMidRecord, not with End",
    ]);
  });
});

describe("the header check", () => {
  it("holds Header.protocol_level to the run's level in both directions", () => {
    // chk-hdr-level: a level-0 Header in a level-1 run must not pass.
    expect(
      problems(
        levelOne({ records: levelOneLog(undefined, { protocol_level: 0 }) }),
        "header",
      ),
    ).toEqual(["Header.protocol_level is 0, the run is level 1"]);
    expect(
      problems(
        levelZero({ records: levelZeroLog(undefined, { protocol_level: 1 }) }),
        "header",
      ),
    ).toEqual(["Header.protocol_level is 1, the run is level 0"]);
  });

  it("refuses an empty recorder_id", () => {
    // chk-hdr-recorder
    const run = levelOne({
      records: levelOneLog(undefined, { recorder_id: "" }),
    });
    expect(problems(run, "header")).toEqual(["Header.recorder_id is empty"]);
  });

  it("holds Header.build_hash to the build's hash", () => {
    // chk-hdr-build: any non-empty hash would pass.
    const other = "cd".repeat(32);
    const run = levelOne({
      records: levelOneLog(undefined, { build_hash: other }),
    });
    expect(problems(run, "header")).toEqual([
      `Header.build_hash is "${other}", the build's hash is ${BUILD}`,
    ]);
  });

  it.each([
    ["one digit short", SESSION.slice(1)],
    ["one digit long", `${SESSION}0`],
    ["twice as long", SESSION + SESSION],
    ["uppercase", SESSION.toUpperCase()],
    ["not hex", `${SESSION.slice(1)}g`],
  ])("refuses a session id that is %s", (_what, id) => {
    // chk-hex-len, chk-hex-case
    const run = levelOne({
      records: levelOneLog(undefined, { session_id: id }),
    });
    expect(problems(run, "header")).toEqual([
      `Header.session_id ${JSON.stringify(id)} is not 32 lowercase hex digits`,
    ]);
  });

  it("refuses a framework name at level 0", () => {
    // chk-l0-framework
    const run = levelZero({
      records: levelZeroLog(undefined, { framework: FRAMEWORK }),
    });
    expect(problems(run, "header")).toEqual([
      `Header.framework is "${FRAMEWORK}" at level 0`,
    ]);
  });

  it("takes no capability at level 0 but the import seam, alone", () => {
    // chk-l0-caps: a list that merely includes the seam must not pass.
    const caps = (capabilities: string) =>
      problems(
        levelZero({ records: levelZeroLog(undefined, { capabilities }) }),
        "header",
      );
    expect(caps('["import-seam"]')).toEqual([]);
    expect(caps('["import-seam","input"]')).toEqual([
      'Header.capabilities is ["import-seam","input"] at level 0',
    ]);
    expect(caps('["input"]')).toEqual([
      'Header.capabilities is ["input"] at level 0',
    ]);
    expect(caps("import-seam")).toEqual([
      "Header.capabilities is import-seam at level 0",
    ]);
  });

  it("refuses an empty framework at level 1", () => {
    // chk-l1-framework
    const run = levelOne({
      records: levelOneLog(undefined, { framework: "" }),
    });
    expect(problems(run, "header")).toEqual([
      "Header.framework is empty at level 1",
    ]);
  });

  it.each([
    `${PAGE}?q=1`,
    `${PAGE}x`,
    "http://127.0.0.1:4173/other/index.html",
  ])("refuses Env.url %s, which is not the page", (url) => {
    // chk-env-url: a URL that merely starts with the page's must not pass.
    const records = levelOneLog().map((r) =>
      r.record === "Env" ? env(url) : r,
    );
    expect(problems(levelOne({ records }), "header")).toEqual([
      `Env.url is ${JSON.stringify(url)}, the page is ${PAGE}`,
    ]);
  });
});

describe("the declaration check (level 1)", () => {
  const declared = (
    declaration: Partial<DeclarationSnapshot>,
    headerFields: Fields = {},
  ) =>
    problems(
      levelOne({
        records: levelOneLog(undefined, headerFields),
        recording: { declaration: { ...DECLARATION, ...declaration } },
      }),
      "declaration",
    );

  it("refuses a page that declares nothing", () => {
    for (const declaration of [undefined, { present: false }]) {
      const run = levelOne({ recording: { declaration } });
      expect(problems(run, "declaration")).toEqual([
        "the page declares no globalThis.__ctBoundaryProtocol",
      ]);
    }
  });

  it.each([2, 0, "1"])("refuses protocol %j", (protocol) => {
    // chk-decl-protocol: only protocol 0 would be refused.
    expect(declared({ protocol })).toEqual([
      `protocol is ${JSON.stringify(protocol)}, not 1`,
    ]);
  });

  it("refuses an empty framework name", () => {
    // chk-decl-framework: the Header copies the declaration, so the empty
    // name is the declaration check's only problem.
    expect(declared({ framework: "" }, { framework: "" })).toEqual([
      'framework "" is not a name/version string',
    ]);
  });

  it("refuses capabilities that are not all strings", () => {
    // chk-decl-caps-strings: the Header copies the declaration.
    const caps = [...CAPS, 7];
    expect(
      declared({ capabilities: caps }, { capabilities: JSON.stringify(caps) }),
    ).toEqual([
      `capabilities ${JSON.stringify(caps)} is not an array of strings`,
    ]);
  });

  it("refuses capabilities that lack a required one", () => {
    const caps = ["input", "targets", "checkpoint"];
    expect(
      declared({ capabilities: caps }, { capabilities: JSON.stringify(caps) }),
    ).toEqual(['capabilities lacks "inject"']);
  });

  // The names are literals: a loop over REQUIRED_CAPABILITIES would follow
  // a mutant that drops one of them.
  it.each(["input", "targets", "inject", "checkpoint"])(
    "refuses capabilities without %s",
    (name) => {
      const caps = CAPS.filter((c) => c !== name);
      expect(
        declared(
          { capabilities: caps },
          { capabilities: JSON.stringify(caps) },
        ),
      ).toEqual([`capabilities lacks "${name}"`]);
    },
  );

  it("requires the record hooks stop and resolveTarget", () => {
    // chk-decl-stop, chk-decl-resolve
    expect(declared({ hasStop: false })).toEqual([
      "record.stop is not a function",
    ]);
    expect(declared({ hasResolveTarget: false })).toEqual([
      "record.resolveTarget is not a function",
    ]);
  });

  it("requires the Header to copy the declared framework", () => {
    // chk-decl-hdr-fw
    expect(declared({}, { framework: "ct-unit/2.0.0" })).toEqual([
      `Header.framework "ct-unit/2.0.0" differs from the declaration's "${FRAMEWORK}"`,
    ]);
  });

  it("requires the Header to copy the declared capabilities, in order", () => {
    // chk-decl-hdr-caps
    const reversed = JSON.stringify([...CAPS].reverse());
    expect(declared({}, { capabilities: reversed })).toEqual([
      `Header.capabilities ${reversed} differs from the declaration's ${JSON.stringify(CAPS)}`,
    ]);
    expect(declared({}, { capabilities: "input" })).toEqual([
      `Header.capabilities input differs from the declaration's ${JSON.stringify(CAPS)}`,
    ]);
  });
});

describe("the inputs check", () => {
  it.each([
    ["DomEffect", domEffect({ target: "iid:gone" })],
    ["Scrubbed", scrubbed("iid:gone")],
  ])("refuses a %s whose target resolves to nothing", (kind, record) => {
    // chk-in-resolve: only an Input's target would be held to resolve.
    const body = [
      task(1n, 1),
      clock(1000),
      domEffect(),
      record,
      task(2n, 5),
      input(2n),
    ];
    const run = levelOne({
      records: levelOneLog(body),
      recording: {
        targets: { ...TARGETS, "iid:gone": { resolved: false, fx: null } },
      },
    });
    expect(problems(run, "inputs")).toEqual([
      `${kind} at seq 4: target "iid:gone" resolves to nothing`,
    ]);
  });

  it("refuses an Input that does not follow a Task of its own task_id", () => {
    // chk-in-taskid
    const body = [
      task(1n, 1),
      clock(1000),
      domEffect(),
      task(2n, 5),
      input(3n),
    ];
    expect(
      problems(levelOne({ records: levelOneLog(body) }), "inputs"),
    ).toEqual([
      "Input at seq 5 (task 3) does not follow a Task of its task_id",
    ]);
  });

  it("refuses an Input that is not directly after its Task{kind: 5}", () => {
    // chk-in-direct: a read between the Task and its Input.
    const body = [
      task(1n, 1),
      domEffect(),
      task(2n, 5),
      clock(1000),
      input(2n),
    ];
    expect(
      problems(levelOne({ records: levelOneLog(body) }), "inputs"),
    ).toEqual(["Input at seq 5 is not directly after its Task{kind: 5}"]);
  });

  it("takes every Input of the hydration task as replayed into its handler", () => {
    // chk-in-hydration: two events that arrived before hydration are both
    // Inputs of the one Task{kind: 11} (§9.5), not each after a Task of its own.
    const body = [
      task(1n, 1),
      clock(1000),
      domEffect(),
      task(2n, 11),
      input(2n),
      input(2n),
    ];
    const run = levelOne({
      records: levelOneLog(body),
      fixture: {
        handlers: [{ type: "click", fx: "btn", count: 2, prehydration: 2 }],
      },
    });
    expect(problems(run, "inputs")).toEqual([]);
  });

  it("requires the pre-hydration invocations' Inputs in the hydration task", () => {
    // chk-in-prehydration: too few in the hydration task must not pass.
    const prehydration = (n: number, body?: BoundaryRecord[]) =>
      problems(
        levelOne({
          records: levelOneLog(body),
          fixture: {
            handlers: [{ type: "click", fx: "btn", count: 1, prehydration: n }],
          },
        }),
        "inputs",
      );
    expect(prehydration(1)).toEqual([
      "1 click on btn arrived before hydration, 0 Input(s) were recorded in the hydration task",
    ]);
    const hydrated = [
      task(1n, 1),
      clock(1000),
      domEffect(),
      task(2n, 11),
      input(2n),
    ];
    expect(prehydration(0, hydrated)).toEqual([
      "0 click on btn arrived before hydration, 1 Input(s) were recorded in the hydration task",
    ]);
    expect(prehydration(1, hydrated)).toEqual([]);
  });

  /** The clean interaction with the click's handler run twice. */
  const twice = (secondType = "click") => [
    ...interaction(),
    task(3n, 5),
    input(3n, { type: secondType }),
  ];

  it("takes more than one Input per handler invocation at level 0", () => {
    // chk-in-l0-exact: level 0 asks for at least one.
    expect(
      problems(levelZero({ records: levelZeroLog(twice()) }), "inputs"),
    ).toEqual([]);
  });

  it("takes exactly one Input per handler invocation at level 1", () => {
    // chk-in-l1-atleast: the extra Input must be refused for its handler,
    // not only by the total.
    expect(
      problems(levelOne({ records: levelOneLog(twice()) }), "inputs"),
    ).toEqual([
      "1 click handler invocation(s) on btn, 2 matching Input(s) (exactly one each at level 1)",
      "2 Input record(s), but the interaction invokes 1 handler(s)",
    ]);
  });

  it("refuses at level 1 an Input that no handler invocation accounts for", () => {
    // chk-in-total: an Input of another event type is extra too.
    expect(
      problems(levelOne({ records: levelOneLog(twice("keydown")) }), "inputs"),
    ).toEqual(["2 Input record(s), but the interaction invokes 1 handler(s)"]);
    expect(
      problems(
        levelZero({ records: levelZeroLog(twice("keydown")) }),
        "inputs",
      ),
    ).toEqual([]);
  });

  it("refuses too few Inputs for a handler at either level", () => {
    for (const level of [0, 1] as const) {
      const run = runAt(level, {
        fixture: { handlers: [{ type: "click", fx: "btn", count: 2 }] },
      });
      expect(problems(run, "inputs")).toEqual(
        level === 1
          ? [
              "2 click handler invocation(s) on btn, 1 matching Input(s) (exactly one each at level 1)",
              "1 Input record(s), but the interaction invokes 2 handler(s)",
            ]
          : ["2 click handler invocation(s) on btn, 1 matching Input(s)"],
      );
    }
  });

  it("requires a label on every Input when the framework declares labels", () => {
    // chk-in-labels
    const body = [
      task(1n, 1),
      clock(1000),
      domEffect(),
      task(2n, 5),
      input(2n, { label: "" }),
    ];
    expect(
      problems(levelOne({ records: levelOneLog(body) }), "inputs"),
    ).toEqual([
      'Input at seq 5 has no label, though the framework declares "labels"',
    ]);
    const unlabelled = CAPS.filter((c) => c !== "labels");
    const run = levelOne({
      records: levelOneLog(body, { capabilities: JSON.stringify(unlabelled) }),
      recording: { declaration: { ...DECLARATION, capabilities: unlabelled } },
    });
    expect(problems(run, "inputs")).toEqual([]);
  });

  it("requires the declared number of DomEffects of the declared effect", () => {
    // chk-dom-min: one short must not pass.
    const atLeastTwo = levelOne({
      fixture: { domEffects: [{ fx: "out", effect: 1, min: 2 }] },
    });
    expect(problems(atLeastTwo, "inputs")).toEqual([
      "1 DomEffect{effect: 1} on out, at least 2 expected",
    ]);
    // chk-dom-effectkind: a DomEffect of another effect does not count.
    const body = [
      task(1n, 1),
      clock(1000),
      domEffect({ effect: 2 }),
      task(2n, 5),
      input(2n),
    ];
    expect(
      problems(levelOne({ records: levelOneLog(body) }), "inputs"),
    ).toEqual(["0 DomEffect{effect: 1} on out, at least 1 expected"]);
  });

  describe("at a sensitive field", () => {
    const sensitive = (...preTask: BoundaryRecord[]) =>
      problems(
        levelOne({
          records: levelOneLog([
            task(1n, 1),
            clock(1000),
            ...preTask,
            task(2n, 5),
            input(2n),
          ]),
          fixture: { domEffects: [{ fx: "pw", effect: "scrubbed", min: 1 }] },
        }),
        "inputs",
      );

    it("requires its Scrubbed records", () => {
      expect(sensitive(scrubbed("iid:pw"))).toEqual([]);
      expect(sensitive(domEffect())).toEqual([
        "0 Scrubbed on pw, at least 1 expected",
      ]);
    });

    it("refuses its value in a DomEffect, but not its checked state", () => {
      // chk-dom-leak (§11.3.3)
      expect(
        sensitive(
          scrubbed("iid:pw"),
          domEffect({ target: "iid:pw", value: "hunter2" }),
        ),
      ).toEqual([
        "1 DomEffect{effect: 1} on the sensitive field pw, whose value must be Scrubbed",
      ]);
      expect(
        sensitive(
          scrubbed("iid:pw"),
          domEffect({ target: "iid:pw", effect: 2, value: "true" }),
        ),
      ).toEqual([]);
    });
  });
});

describe("the targets check (level 1)", () => {
  /** The clean session with one more `DomEffect`, at `target`. */
  const withTarget = (target: string) => {
    const body = [
      task(1n, 1),
      clock(1000),
      domEffect(),
      domEffect({ target }),
      task(2n, 5),
      input(2n),
    ];
    return levelOne({
      records: levelOneLog(body),
      recording: {
        targets: { ...TARGETS, [target]: { resolved: true, fx: "out" } },
      },
    });
  };

  it.each(["iid:out-2", "iid:a b", "ord:1", "ord:10", "doc", "win"])(
    "takes the stable target %j",
    (target) => {
      expect(problems(withTarget(target), "targets")).toEqual([]);
    },
  );

  it.each([
    "ord:0",
    "ord:01",
    "ord:",
    "ord:3 ",
    "ord:3x",
    "docx",
    "window",
    "iid:",
    "css:#out",
  ])("refuses the target %j", (target) => {
    // chk-tg-ord (ord:0, ord:01), chk-tg-anchor (a stable prefix and more)
    expect(problems(withTarget(target), "targets")).toEqual([
      `target ${JSON.stringify(target)} is not a stable id, ord:, doc or win`,
    ]);
  });

  it("requires the perturbed page's recording", () => {
    expect(problems(levelOne({ noPerturbed: true }), "targets")).toEqual([
      "the perturbed page was not recorded",
    ]);
  });

  it("refuses a perturbed page whose interaction did not run", () => {
    // chk-tg-perturbed-ran: its log alone would match.
    const perturbed = recordingOf(levelOneLog(), {
      interactionProblems: ["click btn: timed out", "out shows 0"],
    });
    expect(problems(levelOne({ perturbed }), "targets")).toEqual([
      "the perturbed page did not run: click btn: timed out; out shows 0",
    ]);
  });

  it("refuses a perturbed page whose log does not decode", () => {
    const perturbed = recordingOf(levelOneLog(), {
      log: new Uint8Array([1, 2, 3, 4, 5]),
    });
    const found = problems(levelOne({ perturbed }), "targets");
    expect(found).toHaveLength(1);
    expect(found[0]).toMatch(
      /^the perturbed page's log does not decode \(refused: /,
    );
  });

  it("refuses a perturbed log with a target more or less", () => {
    // chk-tg-len: the targets past the shorter sequence's end count too.
    const fewer = recordingOf(
      levelOneLog([task(1n, 1), clock(1000), domEffect(), task(2n, 5)]),
    );
    expect(problems(levelOne({ perturbed: fewer }), "targets")).toEqual([
      "with an unrelated element inserted above, target #1 changed from Input click on iid:btn to (none)",
    ]);
    const more = recordingOf(
      levelOneLog([...interaction(), domEffect({ value: "2" })]),
    );
    expect(problems(levelOne({ perturbed: more }), "targets")).toEqual([
      "with an unrelated element inserted above, target #2 changed from (none) to DomEffect 1 on iid:out",
    ]);
  });

  it("refuses a target the perturbation moved, naming the first only", () => {
    const moved = recordingOf(
      levelOneLog([
        task(1n, 1),
        clock(1000),
        domEffect({ target: "ord:2" }),
        task(2n, 5),
        input(2n, { target: "ord:3" }),
      ]),
    );
    expect(problems(levelOne({ perturbed: moved }), "targets")).toEqual([
      "with an unrelated element inserted above, target #0 changed from DomEffect 1 on iid:out to DomEffect 1 on ord:2",
    ]);
  });
});

describe("the checkpoints check", () => {
  /** The clean level-1 session whose final checkpoint has `fields`. */
  const levelOneCheckpoint = (
    fields: Fields,
    headerFields: Fields = {},
    finalDomV1?: string,
  ) =>
    problems(
      levelOne({
        records: session([...interaction(), checkpoint(fields)], headerFields),
        recording: { finalDomV1 },
      }),
      "checkpoints",
    );

  it("holds a level-0 checkpoint to dom-v1 with no dom_digest", () => {
    // chk-cp-l0-digest
    const at = (fields: Fields) =>
      problems(
        levelZero({
          records: session(
            [...interaction(), domCheckpoint(fields)],
            LEVEL0_HEADER,
          ),
        }),
        "checkpoints",
      );
    expect(at({ dom_digest: DOM })).toEqual([
      `checkpoint 0: scheme dom-v1 with dom_digest "${DOM}", expected dom-v1 and none`,
    ]);
    expect(at({ scheme: SCHEME })).toEqual([
      `checkpoint 0: scheme ${SCHEME} with dom_digest "", expected dom-v1 and none`,
    ]);
  });

  it.each([
    "ct-unit-state-v0",
    "ct-unit-state-v",
    "ct-unit-state-v01",
    "ct-unit-state-v1x",
    "other-state-v1",
    "dom-v1",
  ])("refuses the level-1 scheme %s", (scheme) => {
    // chk-cp-l1-scheme: a version 0, none or a leading zero must not pass.
    expect(levelOneCheckpoint({ scheme }, {}, DOM)).toEqual([
      `checkpoint 0: scheme ${scheme} is not ct-unit-state-v<n>`,
    ]);
  });

  it("takes the framework's name literally in the scheme", () => {
    // chk-cp-escape: the "." of a framework's name is not a wildcard.
    const dotted = { framework: "ct.unit/1.0.0" };
    expect(
      levelOneCheckpoint({ scheme: "ct.unit-state-v12" }, dotted, DOM),
    ).toEqual([]);
    expect(
      levelOneCheckpoint({ scheme: "ctXunit-state-v1" }, dotted, DOM),
    ).toEqual([
      "checkpoint 0: scheme ctXunit-state-v1 is not ct.unit-state-v<n>",
    ]);
  });

  it.each(["d0", DOM.toUpperCase(), `${DOM}00`, ""])(
    "refuses the level-1 dom_digest %j",
    (dom_digest) => {
      // chk-cp-l1-digest: anything but 64 lowercase hex digits.
      expect(levelOneCheckpoint({ dom_digest })).toEqual([
        `checkpoint 0: dom_digest ${JSON.stringify(dom_digest)} is not a dom-v1 hash`,
      ]);
    },
  );

  it.each(["5a", STATE.toUpperCase(), `${STATE}5a`, ""])(
    "refuses the state_hash %j",
    (state_hash) => {
      // chk-cp-state
      expect(levelOneCheckpoint({ state_hash }, {}, DOM)).toEqual([
        `checkpoint 0: state_hash ${JSON.stringify(state_hash)} is not 64 lowercase hex digits`,
      ]);
    },
  );

  it("holds the final checkpoint's dom-v1 to the document's", () => {
    // chk-cp-final-skip: level 1 compares dom_digest, level 0 state_hash.
    expect(levelOneCheckpoint({}, {}, OTHER_DOM)).toEqual([
      `the final checkpoint's dom-v1 is ${DOM}, the document's is ${OTHER_DOM}`,
    ]);
    const levelZeroRun = levelZero({ recording: { finalDomV1: OTHER_DOM } });
    expect(problems(levelZeroRun, "checkpoints")).toEqual([
      `the final checkpoint's dom-v1 is ${DOM}, the document's is ${OTHER_DOM}`,
    ]);
  });

  it("holds the last checkpoint to the document, not the first", () => {
    // chk-cp-final with a mid-session checkpoint, due by time as in the
    // mid-session test below: the final state is the last checkpoint's.
    const longRunning = { midSessionCheckpoint: true };
    const body = (
      cp: (fields?: Fields) => BoundaryRecord,
      first: Fields,
      last: Fields,
    ) => [
      task(1n, 1),
      clock(1000),
      task(3n, 1),
      clock(3000),
      cp(first),
      domEffect(),
      task(2n, 5),
      input(2n),
      cp({ ordinal: 1, ...last }),
    ];
    const atOne = (first: Fields, last: Fields) =>
      problems(
        levelOne({
          records: session(body(checkpoint, first, last)),
          fixture: longRunning,
        }),
        "checkpoints",
      );
    expect(atOne({}, { dom_digest: OTHER_DOM })).toEqual([
      `the final checkpoint's dom-v1 is ${OTHER_DOM}, the document's is ${DOM}`,
    ]);
    // Control: only the mid-session checkpoint differs from the document.
    expect(atOne({ dom_digest: OTHER_DOM }, {})).toEqual([]);
    // Level 0 holds the last checkpoint's state_hash to the document.
    const atZero = (first: Fields, last: Fields) =>
      problems(
        levelZero({
          records: session(body(domCheckpoint, first, last), LEVEL0_HEADER),
          fixture: longRunning,
        }),
        "checkpoints",
      );
    expect(atZero({}, { state_hash: OTHER_DOM })).toEqual([
      `the final checkpoint's dom-v1 is ${OTHER_DOM}, the document's is ${DOM}`,
    ]);
    expect(atZero({ state_hash: OTHER_DOM }, {})).toEqual([]);
  });

  it("refuses a log with no checkpoint", () => {
    // chk-cp-none: the cadence's complaint alone is not the whole verdict.
    const run = levelOne({ records: session(interaction()) });
    expect(problems(run, "checkpoints")).toEqual([
      "no final checkpoint before End: 5 record(s) were written since the last one",
      "the log holds no checkpoint",
    ]);
  });

  it("requires a mid-session checkpoint of a fixture that runs past 2 s", () => {
    // chk-cp-midsession
    const longRunning = { midSessionCheckpoint: true };
    expect(problems(levelOne({ fixture: longRunning }), "checkpoints")).toEqual(
      [
        "no checkpoint fell due before the end, though the fixture runs past §7.3's 2 s",
      ],
    );
    // A timer at 1000 ms, another whose clock reads 3000 ms: the checkpoint
    // is due by time at the click's macrotask start.
    const body = [
      task(1n, 1),
      clock(1000),
      task(3n, 1),
      clock(3000),
      checkpoint(),
      domEffect(),
      task(2n, 5),
      input(2n),
      checkpoint({ ordinal: 1 }),
    ];
    const run = levelOne({ records: session(body), fixture: longRunning });
    expect(problems(run, "checkpoints")).toEqual([]);
  });
});

describe("the reads check and its multiset", () => {
  it("requires each declared read at least the declared number of times", () => {
    // chk-reads-min: one short must not pass.
    const run = levelOne({ fixture: { reads: [{ key: "Clock:1", min: 2 }] } });
    expect(problems(run, "reads")).toEqual([
      "Clock:1: 1 in the log, at least 2 expected",
    ]);
  });

  it("requires the level-1 reads at level 1 only", () => {
    // chk-reads-l1
    const fixture = { readsAtLevel1: [{ key: "Task:11", min: 1 }] };
    expect(problems(levelOne({ fixture }), "reads")).toEqual([
      "Task:11: 0 in the log, at least 1 expected",
    ]);
    expect(problems(levelZero({ fixture }), "reads")).toEqual([]);
  });

  it("does not count an input event's Task as a read", () => {
    // chk-key-task5: input belongs to the inputs check.
    const records = levelOneLog();
    expect(readMultiset(records, TARGETS)).toEqual(
      new Map([
        ["Task:1", 1],
        ["Clock:1", 1],
      ]),
    );
    const run = levelOne({ fixture: { reads: [{ key: "Task:5", min: 1 }] } });
    expect(problems(run, "reads")).toEqual([
      "Task:5: 0 in the log, at least 1 expected",
    ]);
  });

  it("keys every kind of read as the fixtures declare them", () => {
    const records = [
      rec("Random", { src: 2, bytes: new Uint8Array(4) }),
      rec("StorageRead", { area: 1, key: "theme", present: 1, value: "dark" }),
      rec("LayoutRead", {
        target: "iid:out",
        prop: "offsetWidth",
        value: "40",
      }),
      rec("LayoutRead", { target: "ord:9", prop: "offsetWidth", value: "40" }),
      rec("NetRequest", {
        req_id: 7n,
        api: 1,
        method: "GET",
        url: "http://127.0.0.1:4173/ct-conformance/api/items?page=2",
        body_digest: "",
      }),
      rec("NetResponse", { req_id: 7n }),
      rec("NetResponse", { req_id: 8n }),
      rec("NetRequest", {
        req_id: 9n,
        api: 2,
        method: "POST",
        url: "relative/path",
        body_digest: "",
      }),
      rec("TaskReg", { task_id: 4n, kind: 2, delay_ms: 10 }),
      rec("Navigation", { kind: 3, url: PAGE }),
      rec("Refusal", { feature: "canvas-readback", detail: "" }),
      rec("Declassify", { fn_id: "emailKind", output: "personal" }),
      task(5n, 4),
      input(5n),
      domEffect(),
      checkpoint(),
    ];
    expect(Object.fromEntries(readMultiset(records, TARGETS))).toEqual({
      "Random:2": 1,
      "StorageRead:1:theme": 1,
      "LayoutRead:offsetWidth@out": 1,
      "LayoutRead:offsetWidth@?": 1,
      "NetRequest:1:GET:/ct-conformance/api/items": 1,
      "NetResponse:/ct-conformance/api/items": 1,
      "NetResponse:?": 1,
      "NetRequest:2:POST:relative/path": 1,
      "TaskReg:2": 1,
      "Navigation:3": 1,
      "Refusal:canvas-readback": 1,
      "Declassify:emailKind": 1,
      "Task:4": 1,
    });
    expect(readKeyOf(task(5n, 5), new Map(), TARGETS)).toBeUndefined();
  });
});

describe("the envelope check and the checks' runner", () => {
  it("fails a recording whose batches were not collected", () => {
    // chk-envelope-missing
    expect(
      check(levelOne({ recording: { envelope: undefined } }), "envelope"),
    ).toEqual({
      name: "envelope",
      status: "fail",
      detail: ["no batch was collected"],
    });
  });

  it("reports the envelope's problems as its own", () => {
    const envelope: EnvelopeResult = {
      problems: ["batch_seq 1 is final but 1 batch(es) follow it"],
      batches: [],
    };
    expect(problems(levelOne({ recording: { envelope } }), "envelope")).toEqual(
      envelope.problems,
    );
  });

  it("fails a check that throws, and runs the others", () => {
    // chk-run-catch: a check that cannot finish never passes.
    const envelope = {
      get problems(): string[] {
        throw new Error("boom");
      },
      batches: [],
    } as EnvelopeResult;
    const results = runRecordChecks(levelOne({ recording: { envelope } }));
    expect(results.find((r) => r.name === "envelope")).toEqual({
      name: "envelope",
      status: "fail",
      detail: ["the check itself failed: Error: boom"],
    });
    expect(
      results.filter((r) => r.status !== "pass").map((r) => r.name),
    ).toEqual(["envelope"]);
  });
});
