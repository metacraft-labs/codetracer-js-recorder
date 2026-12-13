/**
 * One event's values are bounded as a whole. The limits of one value (depth
 * 5, 100 elements a level) still allow about 10^10 nodes, so each event (a
 * step's locals, a call's arguments, a return value, an assigned value)
 * encodes at most 10 000 nodes across all of its values: every scalar,
 * container, element and field counts. Each value or element the budget
 * does not reach is `Raw "[budget]"` tagged `NonExpanded`, so a reader sees
 * where the capture stopped, and nothing past the budget is read.
 *
 * Every `__ct` runtime is held to it (AGENTS.md, "There are THREE
 * implementations of the `__ct` runtime"): the runtime package's (the
 * batches it flushes), the browser runtime's (the events it sends), and
 * the runner `record` generates, recorded end to end through the native
 * addon, which records a `[budget]` value under a `NonExpanded` type. The
 * stub `instrument --browser` writes has its own test in
 * `tests/cli/browser-runtime-stub.test.ts`.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

import {
  createRuntime,
  createValueEncoder as createInNode,
  encodeValue,
} from "@codetracer/runtime";
import type {
  EncodedValue,
  EventBatch,
  NodeBudget,
  ValueEncoder,
} from "@codetracer/runtime";
import { createValueEncoder as createInBrowser } from "../../packages/runtime-browser/src/value-encoder.js";
import {
  type BrowserEvent,
  type BrowserTransport,
  createBrowserRuntime,
} from "../../packages/runtime-browser/src/index.js";
import { record, traceDirOf } from "../helpers/cli.js";
import {
  ctPrintFull,
  findCtFile,
  requireCtPrint,
  type CtFullBundle,
  type CtFullValue,
} from "../helpers/ct-print.js";
import { runnerEncoding } from "../cli/recorded-values.js";

/** The nodes one event may encode. */
const BUDGET = 10_000;

/** What a value or element past the budget is encoded as. */
const PAST_BUDGET: EncodedValue = {
  value: "[budget]",
  typeKind: "NonExpanded",
};

/**
 * A value that encodes to exactly {@link BUDGET} nodes under the default
 * limits: a Map (1) of one entry, its key (1) and a list (1) of 99 rows
 * (99), 98 of 100 numbers and one of 98 (9 898). No container holds more
 * than 100 elements, so none is cut by the breadth limit.
 */
function budgetSized(): Map<number, number[][]> {
  const rows: number[][] = [];
  for (let r = 0; r < 99; r++) {
    rows.push(new Array<number>(r < 98 ? 100 : 98).fill(r));
  }
  return new Map([[0, rows]]);
}

/** The same value, built by a recorded program. */
const BUDGET_SIZED_SOURCE = `function budgetSized() {
  const row = new Array(100).fill(1);
  const rows = new Array(99).fill(row);
  rows[98] = new Array(98).fill(1);
  return new Map([[0, rows]]);
}`;

/** The nodes of an encoding, and the `[budget]` markers among them. */
interface Census {
  nodes: number;
  pastBudget: number;
}

function census(encoded: EncodedValue | EncodedValue[]): Census {
  const counted: Census = { nodes: 0, pastBudget: 0 };
  const visit = (value: EncodedValue): void => {
    if (value.typeKind === "NonExpanded") {
      expect(value).toEqual(PAST_BUDGET);
      counted.pastBudget++;
      return;
    }
    counted.nodes++;
    switch (value.typeKind) {
      case "Seq":
      case "Set":
        for (const element of value.value as EncodedValue[]) visit(element);
        break;
      case "TableKind":
        for (const entry of value.value as Array<{
          key: EncodedValue;
          value: EncodedValue;
        }>) {
          visit(entry.key);
          visit(entry.value);
        }
        break;
      case "Struct":
        for (const field of (
          value.value as { fields: Array<{ value: EncodedValue }> }
        ).fields) {
          visit(field.value);
        }
        break;
    }
  };
  for (const value of Array.isArray(encoded) ? encoded : [encoded]) {
    visit(value);
  }
  return counted;
}

/** The values the runtime package flushed for its events, in order. */
function runtimePackageEvents(
  emit: (runtime: ReturnType<typeof createRuntime>) => void,
): Array<Record<string, unknown>> {
  const batches: EventBatch[] = [];
  const runtime = createRuntime({
    skipProcessHooks: true,
    onFlush: (batch) => {
      batches.push(batch);
    },
  });
  emit(runtime);
  runtime.flush();
  return batches.flatMap(
    (batch) => batch.values as unknown as Array<Record<string, unknown>>,
  );
}

/** Call arguments as the instrumented code hands them over. */
function argumentsOf(...values: unknown[]): IArguments {
  return values as unknown as IArguments;
}

/** A transport that keeps what the browser runtime sends. */
class MemoryTransport implements BrowserTransport {
  readonly sent: string[] = [];
  readyState = 1;
  send(payload: string): void {
    this.sent.push(payload);
  }
  close(): void {
    this.readyState = 3;
  }
  events(): BrowserEvent[] {
    return this.sent
      .flatMap((batch) => batch.split("\n"))
      .filter((line) => line.trim() !== "")
      .map((line) => JSON.parse(line) as BrowserEvent);
  }
}

describe("test_event_capture_stops_at_its_budget", () => {
  const fiveFold = (): unknown[] => [
    budgetSized(),
    budgetSized(),
    budgetSized(),
    budgetSized(),
    budgetSized(),
  ];

  it("fixture: the value holds as many nodes as the budget", () => {
    expect(census(encodeValue(budgetSized()))).toEqual({
      nodes: BUDGET,
      pastBudget: 0,
    });
  });

  it("the runtime package: a call whose arguments hold 50 000 nodes encodes the budget and marks the rest [budget]", () => {
    const [call] = runtimePackageEvents((runtime) =>
      runtime.enter(1, argumentsOf(...fiveFold())),
    );
    const args = call.args as EncodedValue[];
    expect(census(args)).toEqual({ nodes: BUDGET, pastBudget: 4 });
    expect(census(args[0])).toEqual({ nodes: BUDGET, pastBudget: 0 });
    expect(args.slice(1)).toEqual([
      PAST_BUDGET,
      PAST_BUDGET,
      PAST_BUDGET,
      PAST_BUDGET,
    ]);
  });

  it("the runtime package: a value past the budget is cut where the budget ends, element by element", () => {
    // One number more than the budget: the call's second argument is
    // the one node it does not reach.
    const [call] = runtimePackageEvents((runtime) =>
      runtime.enter(1, argumentsOf(budgetSized(), 7)),
    );
    expect((call.args as EncodedValue[])[1]).toEqual(PAST_BUDGET);
    // Inside one value, two numbers more than the budget: the last row's
    // last two elements are each marked, and the ones before them are
    // encoded.
    const value = budgetSized();
    value.get(0)![98].push(-1, -1);
    const [ret] = runtimePackageEvents((runtime) => runtime.ret(1, value));
    const encoded = ret.returnValue as EncodedValue;
    expect(census(encoded)).toEqual({ nodes: BUDGET, pastBudget: 2 });
    const [entry] = encoded.value as Array<{ value: EncodedValue }>;
    const rows = entry.value.value as EncodedValue[];
    const lastRow = rows[98].value as EncodedValue[];
    expect(lastRow).toHaveLength(100);
    expect(lastRow.slice(96)).toEqual([
      { value: 98, typeKind: "Int" },
      { value: 98, typeKind: "Int" },
      PAST_BUDGET,
      PAST_BUDGET,
    ]);
  });

  it("the runtime package: a step's locals share one budget", () => {
    // A step snapshot keeps 32 elements a level and marks the rest with
    // `[... N more]`, an element like any other. So each of these locals is
    // the Map, its key and the list of rows (3), 32 rows of 32 numbers and
    // a marker each (32 * 34), and the list's marker (1): 1 092 nodes. Nine
    // fit; the tenth is cut.
    const perLocal = 3 + 32 * 34 + 1;
    const locals = new Array(10).fill(0).map(() => budgetSized());
    const [step] = runtimePackageEvents((runtime) => runtime.step(1, locals));
    const encoded = step.locals as EncodedValue[];
    expect(census(encoded.slice(0, 9))).toEqual({
      nodes: 9 * perLocal,
      pastBudget: 0,
    });
    const last = census(encoded[9]);
    expect(last.nodes).toBe(BUDGET - 9 * perLocal);
    expect(last.pastBudget).toBeGreaterThan(0);
  });

  it("control: an event that holds exactly the budget is encoded whole", () => {
    const [call] = runtimePackageEvents((runtime) =>
      runtime.enter(1, argumentsOf(budgetSized())),
    );
    expect(census(call.args as EncodedValue[])).toEqual({
      nodes: BUDGET,
      pastBudget: 0,
    });
    // Each event has its own budget: a second call is encoded whole too.
    const calls = runtimePackageEvents((runtime) => {
      runtime.enter(1, argumentsOf(budgetSized()));
      runtime.enter(1, argumentsOf(budgetSized()));
    });
    expect(calls.map((c) => census(c.args as EncodedValue[]))).toEqual([
      { nodes: BUDGET, pastBudget: 0 },
      { nodes: BUDGET, pastBudget: 0 },
    ]);
  });

  it("the browser runtime: a call whose arguments hold 50 000 nodes encodes the budget and marks the rest [budget]", () => {
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
    });
    runtime.enter(1, fiveFold());
    runtime.enter(2, [budgetSized()]);
    runtime.flush();
    const calls = transport.events().filter((e) => e.kind === "Call") as Array<{
      args: EncodedValue[];
    }>;
    expect(calls).toHaveLength(2);
    expect(census(calls[0].args)).toEqual({ nodes: BUDGET, pastBudget: 4 });
    expect(calls[0].args.slice(1)).toEqual([
      PAST_BUDGET,
      PAST_BUDGET,
      PAST_BUDGET,
      PAST_BUDGET,
    ]);
    // Control: the next event has a budget of its own.
    expect(census(calls[1].args)).toEqual({ nodes: BUDGET, pastBudget: 0 });
  });

  it("nothing past the budget is read", () => {
    // Elements past the budget are not even read: a proxy (which a browser
    // reads through its traps) whose traps count their calls sits in the
    // call's second argument, past the budget.
    let trapCalls = 0;
    const counting = new Proxy(
      { a: 1 },
      {
        ownKeys(target) {
          trapCalls++;
          return Reflect.ownKeys(target);
        },
        getOwnPropertyDescriptor(target, key) {
          trapCalls++;
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
        getPrototypeOf(target) {
          trapCalls++;
          return Reflect.getPrototypeOf(target);
        },
      },
    );
    const transport = new MemoryTransport();
    const runtime = createBrowserRuntime({
      transportFactory: () => transport,
      flushIntervalMs: 0,
    });
    runtime.enter(1, [budgetSized(), [counting]]);
    runtime.flush();
    const [call] = transport
      .events()
      .filter((e) => e.kind === "Call") as Array<{ args: EncodedValue[] }>;
    expect(call.args[1]).toEqual(PAST_BUDGET);
    expect(trapCalls, "the encoder read a value past the budget").toBe(0);
  });
});

/**
 * The runner `record` generates, recorded end to end: the call's
 * arguments hold 50 000 nodes. The first argument is a Map, which the trace
 * keeps as the runner's encoding (see `tests/cli/recorded-values.ts`).
 */
const PROGRAM = `"use strict";
${BUDGET_SIZED_SOURCE}
function consume(a, b, c, d, e) { return 0; }
function single(a) { return 0; }
consume(budgetSized(), budgetSized(), budgetSized(), budgetSized(), budgetSized());
single(budgetSized());
`;

describe("the event path's entry encodes with the event's budget alone", () => {
  // The runtimes' step, call, return and assignment events encode their
  // values with `encodeEventValue`, which takes the event's budget and
  // size limit as arguments: no options object is read per value.
  const ENCODERS: Array<[string, () => ValueEncoder]> = [
    ["the runtime package", () => createInNode()],
    ["the browser runtime", () => createInBrowser()],
  ];
  const int = (value: number): EncodedValue => ({ value, typeKind: "Int" });
  for (const [where, create] of ENCODERS) {
    it(`shares one budget across an event's values (${where})`, () => {
      const encoder = create();
      const budget = encoder.createBudget(3);
      expect(encoder.encodeEventValue([1, 2], budget)).toEqual({
        value: [int(1), int(2)],
        typeKind: "Seq",
      });
      expect(budget.remaining).toBe(0);
      expect(encoder.encodeEventValue(3, budget)).toEqual(PAST_BUDGET);
    });

    it(`shows as many elements as the size limit it is given (${where})`, () => {
      const encoder = create();
      expect(encoder.encodeEventValue([1, 2, 3], undefined, 1)).toEqual({
        value: [int(1), { value: "[... 2 more]", typeKind: "Raw" }],
        typeKind: "Seq",
      });
      // The default depth: the sixth level is cut.
      expect(
        JSON.stringify(
          encoder.encodeEventValue({ a: { b: { c: { d: { e: { f: 1 } } } } } }),
        ),
      ).toContain(JSON.stringify({ value: "[depth limit]", typeKind: "Raw" }));
    });

    it(`takes a budget of the default size when the event gives none (${where})`, () => {
      const encoder = create();
      const counted = census(encoder.encodeEventValue([budgetSized(), 1]));
      expect(counted.nodes).toBe(BUDGET);
      expect(counted.pastBudget).toBeGreaterThan(0);
      expect(census(encoder.encodeEventValue(budgetSized()))).toEqual({
        nodes: BUDGET,
        pastBudget: 0,
      });
    });

    it(`treats a budget that is not an object as spent (${where})`, () => {
      const encoder = create();
      for (const broken of [5, null, "10"]) {
        expect(
          encoder.encodeEventValue(1, broken as unknown as NodeBudget),
        ).toEqual(PAST_BUDGET);
      }
    });

    it(`looks nothing up on Object.prototype (${where})`, () => {
      const encoder = create();
      const called: string[] = [];
      const names = ["maxDepth", "maxSize", "budget", "remaining"] as const;
      for (const name of names) {
        Object.defineProperty(Object.prototype, name, {
          get() {
            called[called.length] = name;
            return undefined;
          },
          configurable: true,
        });
      }
      let encoded: EncodedValue;
      try {
        encoded = encoder.encodeEventValue(
          { a: [1, 2], b: { c: 3 } },
          encoder.createBudget(),
          1,
        );
      } finally {
        for (const name of names) {
          delete (Object.prototype as Record<string, unknown>)[name];
        }
      }
      expect(called).toEqual([]);
      expect(encoded).toEqual({
        value: {
          fields: [
            {
              name: "a",
              value: {
                value: [int(1), { value: "[... 1 more]", typeKind: "Raw" }],
                typeKind: "Seq",
              },
            },
            { name: "[... 1 more]", value: { value: null, typeKind: "None" } },
          ],
        },
        typeKind: "Struct",
      });
    });
  }
});

describe("test_event_capture_stops_at_its_budget: the runner record generates", () => {
  let tmp: string;
  let bundle: CtFullBundle;

  beforeAll(async () => {
    requireCtPrint();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ct-event-budget-"));
    fs.writeFileSync(path.join(tmp, "budget.js"), PROGRAM);
    const recording = await record(["budget.js", "-o", "out"], { cwd: tmp });
    bundle = ctPrintFull(findCtFile(traceDirOf(recording)));
  });

  afterAll(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  /** The arguments the call of `fn` recorded. */
  function argumentsOfCall(fn: string): CtFullValue[] {
    for (const e of bundle.events) {
      if (e.kind === "call_entry" && e.function === fn) {
        return e.args.map((arg) => arg.value);
      }
    }
    throw new Error(`no call of ${fn} was recorded`);
  }

  /** The name of the type a recorded value has. */
  function typeOf(value: CtFullValue): string | undefined {
    return value.type_id === undefined
      ? undefined
      : bundle.types[value.type_id];
  }

  it("records the budget's worth of the call's arguments and marks the rest [budget], typed non-expanded", () => {
    const args = argumentsOfCall("consume");
    expect(args).toHaveLength(5);
    const first = {
      typeKind: "TableKind",
      value: runnerEncoding(args[0]),
    } as EncodedValue;
    expect(census(first)).toEqual({ nodes: BUDGET, pastBudget: 0 });
    for (const rest of args.slice(1)) {
      expect(rest).toMatchObject({ kind: "Raw", r: "[budget]" });
      expect(typeOf(rest)).toBe("non-expanded");
    }
  });

  it("control: a call whose argument holds exactly the budget records it whole", () => {
    const [only] = argumentsOfCall("single");
    const encoded = {
      typeKind: "TableKind",
      value: runnerEncoding(only),
    } as EncodedValue;
    expect(census(encoded)).toEqual({ nodes: BUDGET, pastBudget: 0 });
  });
});
