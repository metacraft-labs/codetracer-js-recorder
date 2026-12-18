/**
 * The total budget per event (Type-Representation-Guidelines.md §4.5):
 * depth and breadth limits bound one value, but depth 5 with 100 elements
 * per level still allows about 10^10 nodes. Every event the runtime records
 * (a step's locals, a call's arguments, a return value, an assigned value)
 * encodes at most `EVENT_MAX_NODES` nodes across all of its values; past
 * that, the rest is `Raw "[budget]"`, so a reader sees where the capture
 * stopped. `encodeValue` on its own is not bounded.
 */
import { describe, it, expect } from "vitest";

import { createRuntime, encodeValue, EVENT_MAX_NODES } from "@codetracer/runtime";
import type { EncodedValue, EventBatch } from "@codetracer/runtime";

/** A Map of `breadth` entries per level, `depth` levels deep (breadth^depth leaves). */
function wideGraph(breadth: number, depth: number): unknown {
  if (depth === 0) return 1;
  const m = new Map<number, unknown>();
  for (let i = 0; i < breadth; i++) m.set(i, wideGraph(breadth, depth - 1));
  return m;
}

/** Every node of an encoded value (the value, each entry key and value, element, field). */
function nodes(v: EncodedValue): EncodedValue[] {
  const out: EncodedValue[] = [v];
  const inner = v.value as unknown;
  if (Array.isArray(inner)) {
    for (const e of inner as Array<Record<string, unknown>>) {
      if (e && "typeKind" in e) out.push(...nodes(e as unknown as EncodedValue));
      else if (e && "key" in e) {
        out.push(...nodes(e.key as EncodedValue), ...nodes(e.value as EncodedValue));
      }
    }
  } else if (inner && typeof inner === "object" && "fields" in (inner as object)) {
    for (const f of (inner as { fields: Array<{ value: EncodedValue }> }).fields) {
      out.push(...nodes(f.value));
    }
  }
  return out;
}

function recordOne(record: (rt: ReturnType<typeof createRuntime>) => void): EventBatch {
  const rt = createRuntime({ bufferCapacity: 1024, skipProcessHooks: true });
  record(rt);
  rt.flush();
  return rt.buffer.flushedBatches[0];
}

describe("test_event_budget", () => {
  const graph = wideGraph(20, 4); // 20 + 400 + 8000 + 160000 entries, far past the budget

  it("is 10 000 nodes, the guideline's", () => {
    expect(EVENT_MAX_NODES).toBe(10_000);
  });

  it("bounds a step's locals together, and marks where the capture stopped", () => {
    const batch = recordOne((rt) => rt.step(0, [graph, graph, 5]));
    const locals = (batch.values[0] as { locals: EncodedValue[] }).locals;
    const all = locals.flatMap(nodes);
    expect(all.length).toBeLessThanOrEqual(EVENT_MAX_NODES + 1000);
    expect(all.filter((n) => n.value === "[budget]").length).toBeGreaterThan(0);
    // The budget was spent on the first local: the later ones are cut.
    expect(locals[2]).toEqual({ value: "[budget]", typeKind: "Raw" });
  });

  it("bounds a call's arguments, a return value and an assigned value", () => {
    const batch = recordOne((rt) => {
      rt.enter(0, [graph] as unknown as IArguments);
      rt.ret(0, graph);
      rt.write(0, graph);
    });
    for (const entry of batch.values as Array<Record<string, unknown>>) {
      const values = (entry.args as EncodedValue[] | undefined) ??
        [(entry.returnValue ?? entry.assignmentValue) as EncodedValue];
      const all = values.flatMap(nodes);
      expect(all.length).toBeLessThanOrEqual(EVENT_MAX_NODES + 1000);
      expect(all.some((n) => n.value === "[budget]")).toBe(true);
    }
  });

  it("gives each event its own budget", () => {
    const batch = recordOne((rt) => {
      rt.step(0, [graph]);
      rt.step(0, [5]);
    });
    expect((batch.values[1] as { locals: EncodedValue[] }).locals).toEqual([
      { value: 5, typeKind: "Int" },
    ]);
  });

  it("does not bound encodeValue called on its own", () => {
    const all = nodes(encodeValue(wideGraph(10, 4)));
    expect(all.length).toBeGreaterThan(EVENT_MAX_NODES);
    expect(all.some((n) => n.value === "[budget]")).toBe(false);
  });
});
