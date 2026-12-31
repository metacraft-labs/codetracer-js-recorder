/**
 * Step locals in the library runtime: `__ct.step(siteId, locals)`
 * records the values of the locals visible at the step, in the order of the
 * site's `vars` list in the manifest (`CtRuntime.step` in
 * `packages/runtime/src/runtime.ts`).
 *
 * A step snapshot re-encodes every live binding at every step, so each local
 * is encoded within a breadth budget of its own: 32 elements or fields by
 * default (`DEFAULT_STEP_LOCALS_MAX_SIZE`), or
 * `CODETRACER_JS_STEP_LOCALS_MAX_SIZE` when it is a non-negative integer.
 * Nothing is lost from the recording: the write event that assigns the
 * binding still records it at the full budget of 100. A step whose site
 * captures nothing carries no value entry at all.
 */
import { describe, it, expect, afterEach } from "vitest";

import { createRuntime } from "@codetracer/runtime";
import type { EncodedValue, EventBatch } from "@codetracer/runtime";

const ENV = "CODETRACER_JS_STEP_LOCALS_MAX_SIZE";
const origEnv = process.env[ENV];

afterEach(() => {
  if (origEnv === undefined) delete process.env[ENV];
  else process.env[ENV] = origEnv;
});

/** A list of the integers 0 .. n-1. */
function range(n: number): number[] {
  return Array.from({ length: n }, (_, i) => i);
}

/** The encoding of `range(kept)` followed by the "more" marker `encodeValue` adds. */
function truncatedList(kept: number, total: number): EncodedValue {
  const elements: EncodedValue[] = range(kept).map((i) => ({
    value: i,
    typeKind: "Int",
  }));
  elements.push({ value: `[... ${total - kept} more]`, typeKind: "Raw" });
  return { value: elements, typeKind: "Seq" };
}

/** Record `steps` with a runtime made now; return its single batch. */
function recordSteps(
  steps: (rt: ReturnType<typeof createRuntime>) => void,
): EventBatch {
  const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
  steps(rt);
  rt.flush();
  return rt.buffer.flushedBatches[0];
}

// =============================================
// test_step_locals_budget
// =============================================
describe("test_step_locals_budget", () => {
  it("encodes each local within 32 elements, while the write of the same value keeps all of it", () => {
    delete process.env[ENV];
    const list = range(40);
    const batch = recordSteps((rt) => {
      rt.step(5, [list, "x"]);
      rt.write(6, list);
    });

    expect(batch.values[0]).toEqual({
      eventIndex: 0,
      locals: [truncatedList(32, 40), { value: "x", typeKind: "String" }],
    });
    const written = batch.values[1].assignmentValue!;
    expect(written.typeKind).toBe("Seq");
    expect(written.value).toEqual(
      list.map((i) => ({ value: i, typeKind: "Int" })),
    );
  });

  it("attaches no value entry to a step that captures nothing", () => {
    const batch = recordSteps((rt) => {
      rt.step(1);
      rt.step(2, []);
    });
    expect(batch.length).toBe(2);
    expect(batch.values).toEqual([]);
  });

  it("takes the budget from CODETRACER_JS_STEP_LOCALS_MAX_SIZE", () => {
    const list = range(40);
    process.env[ENV] = "3";
    const three = recordSteps((rt) => rt.step(1, [list]));
    expect(three.values[0].locals).toEqual([truncatedList(3, 40)]);

    // 0 is a valid budget: only the count of what was left out remains.
    process.env[ENV] = "0";
    const none = recordSteps((rt) => rt.step(1, [list]));
    expect(none.values[0].locals).toEqual([truncatedList(0, 40)]);
  });

  it.each(["-1", "abc", ""])(
    "ignores CODETRACER_JS_STEP_LOCALS_MAX_SIZE=%j and keeps the default of 32",
    (value) => {
      process.env[ENV] = value;
      const batch = recordSteps((rt) => rt.step(1, [range(40)]));
      expect(batch.values[0].locals).toEqual([truncatedList(32, 40)]);
    },
  );

  it("keeps the default for a budget too large to be a number", () => {
    // 400 digits parse to Infinity. The `record` command's runner resolves
    // the same variable the same way (`resolveStepLocalsMaxSize` in
    // packages/cli/src/record-cmd.ts) and cannot carry Infinity into the
    // runner it generates, so the library must not read it as "no limit"
    // either, or the two recording paths would capture different amounts.
    process.env[ENV] = "9".repeat(400);
    expect(Number.parseInt(process.env[ENV]!, 10)).toBe(Infinity);
    const batch = recordSteps((rt) => rt.step(1, [range(40)]));
    expect(batch.values[0].locals).toEqual([truncatedList(32, 40)]);
  });
});

// =============================================
// test_step_locals_node_budget
// =============================================
describe("test_step_locals_node_budget", () => {
  const NODES = "CODETRACER_JS_STEP_LOCALS_MAX_NODES";
  const orig = process.env[NODES];
  afterEach(() => {
    if (orig === undefined) delete process.env[NODES];
    else process.env[NODES] = orig;
  });

  /** A tree of arrays, `breadth` wide at each of `depth` levels. */
  function tree(breadth: number, depth: number): unknown {
    return depth === 0
      ? 7
      : Array.from({ length: breadth }, () => tree(breadth, depth - 1));
  }

  /** How many values an encoding holds below its root. */
  function nodes(v: EncodedValue): number {
    if (!Array.isArray(v.value)) return 0;
    return (v.value as EncodedValue[])
      .filter((e) => !String(e.value).startsWith("[... "))
      .reduce((sum, e) => sum + 1 + nodes(e), 0);
  }

  it("bounds one step whatever its locals hold, and still shows every local", () => {
    delete process.env[NODES];
    const big = tree(12, 4); // 22,620 values, each level under the breadth cap
    const batch = recordSteps((rt) => rt.step(1, [big, 1, big, "last"]));
    const locals = batch.values[0].locals!;
    const count = locals.reduce((sum, v) => sum + nodes(v), 0);
    // 512 / 4 for the first tree; the number uses none of its share, so the
    // second tree gets half of the 384 left
    expect(count).toBe(128 + 192);
    expect(locals[1]).toEqual({ value: 1, typeKind: "Int" });
    expect(locals[3]).toEqual({ value: "last", typeKind: "String" });
    // both trees keep all 12 of their own elements
    expect(locals[0].value).toHaveLength(12);
    expect(locals[2].value).toHaveLength(12);
  });

  it("takes the budget from the environment, and leaves writes and arguments whole", () => {
    process.env[NODES] = "4";
    const list = range(10);
    const batch = recordSteps((rt) => {
      rt.step(1, [list, list]);
      rt.write(2, list);
    });
    expect(batch.values[0].locals).toEqual([
      truncatedList(2, 10),
      truncatedList(2, 10),
    ]);
    expect(batch.values[1].assignmentValue!.value).toHaveLength(10);
  });
});

// =============================================
// a step that does not pass every local (loop headers)
// =============================================
describe("a step that does not pass every local", () => {
  it("carries the values it passes and the count of the others, which the recorder marks not available", () => {
    const batch = recordSteps((rt) => {
      rt.step(1, [7], 2);
      rt.step(2, [], 3);
      rt.step(3, [8]);
    });
    expect(batch.values).toEqual([
      {
        eventIndex: 0,
        locals: [{ value: 7, typeKind: "Int" }],
        unavailable: 2,
      },
      { eventIndex: 1, locals: [], unavailable: 3 },
      { eventIndex: 2, locals: [{ value: 8, typeKind: "Int" }] },
    ]);
  });

  it("a count of zero is a step like any other", () => {
    const batch = recordSteps((rt) => rt.step(1, [7], 0));
    expect(batch.values).toEqual([
      { eventIndex: 0, locals: [{ value: 7, typeKind: "Int" }] },
    ]);
  });
});
