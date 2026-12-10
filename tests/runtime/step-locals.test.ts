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
