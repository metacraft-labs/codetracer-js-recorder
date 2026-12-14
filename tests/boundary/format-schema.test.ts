/**
 * The record table's named values (`schema.ts`): each table a producer
 * writes an enumerated field from (`XHR_EVENT`, `LOADING_PHASE`, …) names
 * exactly the values the strict decoder accepts in that field
 * (`ENUM_VALUE_SETS`), so a named value always decodes and every value the
 * decoder accepts has a name; and the names a swap of two values would
 * exchange keep their wire values. `format.test.ts` holds
 * `ENUM_VALUE_SETS` itself to the shared vectors.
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

  it("gives the names a swap would exchange their wire values", () => {
    // The test above cannot see two names whose values are swapped: the
    // table still names every value of its set once. The values are on
    // the wire (the Rust implementation, codetracer `libs/jsbound`, has
    // its own copy of each table), so a recorder built with a swapped
    // table writes records a replayer reads as the other name. The shared
    // vectors `xhr_events` and `document_loading` carry some of these
    // values in the records their descriptions name.
    expect(XHR_EVENT.target, "XHR_EVENT.target").toMatchObject({
      request: 1,
      upload: 2,
    });
    expect(XHR_EVENT.event, "XHR_EVENT.event").toMatchObject({
      abort: 3,
      error: 4,
    });
    expect(LOADING_PHASE, "LOADING_PHASE").toMatchObject({
      parsed: 2,
      contentLoaded: 3,
    });
    expect(DOC_TASK, "DOC_TASK").toMatchObject({
      domContentLoaded: 2,
      load: 3,
    });
    expect(RESPONSE_TYPE, "RESPONSE_TYPE").toMatchObject({
      cors: 2,
      default: 3,
    });
    expect(WS_FRAME, "WS_FRAME").toMatchObject({ text: 1, binary: 2 });
    expect(PLATFORM_VALUE_SRC, "PLATFORM_VALUE_SRC").toMatchObject({
      intersectionObserver: 1,
      resizeObserver: 2,
    });
  });
});
