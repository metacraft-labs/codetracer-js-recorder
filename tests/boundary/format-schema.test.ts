/**
 * The record table's named values (`schema.ts`): each table a producer
 * writes an enumerated field from (`XHR_EVENT`, `LOADING_PHASE`, …) names
 * exactly the values the strict decoder accepts in that field
 * (`ENUM_VALUE_SETS`), so a named value always decodes and every value the
 * decoder accepts has a name. `format.test.ts` holds `ENUM_VALUE_SETS`
 * itself to the shared vectors.
 */

import { describe, expect, it } from "vitest";

import {
  DOC_TASK,
  ENUM_VALUE_SETS,
  LOADING_PHASE,
  PLATFORM_VALUE_SRC,
  RESPONSE_TYPE,
  WS_FRAME,
  XHR_EVENT,
} from "../../packages/boundary-format/src/index.js";

describe("the named value tables", () => {
  it("each names every value of its field's value set once", () => {
    const tables: [string, string, Readonly<Record<string, number>>][] = [
      ["XhrEvent", "target", XHR_EVENT.target],
      ["XhrEvent", "event", XHR_EVENT.event],
      ["Loading", "phase", LOADING_PHASE],
      ["DocTask", "kind", DOC_TASK],
      ["NetResponse", "response_type", RESPONSE_TYPE],
      ["WsMessage", "frame", WS_FRAME],
      ["PlatformValue", "src", PLATFORM_VALUE_SRC],
    ];
    for (const [record, field, table] of tables) {
      const set = ENUM_VALUE_SETS[record]?.[field];
      expect(set, `${record}.${field}`).toBeDefined();
      const [least, greatest] = set!;
      expect(
        Object.values(table).sort((a, b) => a - b),
        `${record}.${field}`,
      ).toEqual(
        Array.from({ length: greatest - least + 1 }, (_, i) => least + i),
      );
    }
  });
});
