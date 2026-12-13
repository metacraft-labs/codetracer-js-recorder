/**
 * The event buffer's contract with the code that consumes its batches
 * (`packages/runtime/src/buffer.ts`): the native addon in a recording, the
 * `onFlush` callback otherwise.
 *
 * A batch is a snapshot: its event arrays are copies, and its side channels
 * (values, console writes, markers) hold exactly the entries attached to the
 * events of that window, indexed by the event's position in the batch. An
 * entry attached in the same `push` as its event travels in the same batch,
 * even when that event fills the buffer and flushes it (AGENTS.md, "Event
 * side channels must be attached in the same `push`").
 */
import { describe, it, expect } from "vitest";

import {
  EventBuffer,
  createRuntime,
  EVENT_STEP,
  EVENT_ENTER,
  EVENT_RET,
  EVENT_WRITE,
  EVENT_THREAD_START,
  EVENT_THREAD_SWITCH,
  EVENT_THREAD_EXIT,
} from "@codetracer/runtime";
import type { EventBatch } from "@codetracer/runtime";

/** The marker event kind `buffer.ts` documents (8) but does not export. */
const EVENT_MARKER = 8 as const;

const LOCALS = [{ value: 1, typeKind: "Int" }];
const CORRELATION = {
  kind: "correlation" as const,
  direction: "send" as const,
  boundary: "orders",
  key: "order-1",
};

// =============================================
// test_event_buffer_batches
// =============================================
describe("test_event_buffer_batches", () => {
  it("numbers the event kinds as the native addon decodes them", () => {
    // `appendEvents` in crates/recorder_native/src/lib.rs dispatches on these
    // numbers, and a consumer of `onFlush` batches reads the kinds through
    // these exports: a kind renumbered on one side only is recorded as
    // another kind of event.
    expect({
      EVENT_STEP,
      EVENT_ENTER,
      EVENT_RET,
      EVENT_WRITE,
      EVENT_THREAD_START,
      EVENT_THREAD_SWITCH,
      EVENT_THREAD_EXIT,
    }).toEqual({
      EVENT_STEP: 0,
      EVENT_ENTER: 1,
      EVENT_RET: 2,
      EVENT_WRITE: 3,
      EVENT_THREAD_START: 4,
      EVENT_THREAD_SWITCH: 5,
      EVENT_THREAD_EXIT: 6,
    });
    // The marker kind (8) is not exported; the correlation-marker tests check
    // that the runtime records markers with it.
  });

  it("flushes by itself once 4096 events are buffered, by default", () => {
    const buffer = new EventBuffer();
    for (let i = 0; i < 4095; i++) buffer.push(EVENT_STEP, i);
    expect(buffer.flushedBatches).toHaveLength(0);
    buffer.push(EVENT_STEP, 4095);
    expect(buffer.flushedBatches).toHaveLength(1);
    expect(buffer.flushedBatches[0].length).toBe(4096);
    expect(buffer.length).toBe(0);
  });

  it("gives the runtime the same 4096-event default", () => {
    const rt = createRuntime({ skipProcessHooks: true });
    for (let i = 0; i < 4095; i++) rt.step(i);
    expect(rt.buffer.flushedBatches).toHaveLength(0);
    rt.step(4095);
    expect(rt.buffer.flushedBatches).toHaveLength(1);
  });

  it("keeps each side-channel entry in the batch of its event, even when that event flushes the buffer", () => {
    const buffer = new EventBuffer(2);
    buffer.push(EVENT_STEP, 1, { value: { locals: LOCALS } });
    // Fills the buffer: flushes with its write attached.
    buffer.push(EVENT_WRITE, 0, { write: { kind: "stdout", content: "hi" } });
    buffer.push(EVENT_MARKER, 0, { marker: CORRELATION });
    // Fills the buffer again.
    buffer.push(EVENT_STEP, 2);

    expect(buffer.flushedBatches).toHaveLength(2);
    const [first, second] = buffer.flushedBatches;
    expect(Array.from(first.eventKinds)).toEqual([EVENT_STEP, EVENT_WRITE]);
    expect(first.values).toEqual([{ eventIndex: 0, locals: LOCALS }]);
    expect(first.writes).toEqual([
      { eventIndex: 1, kind: "stdout", content: "hi" },
    ]);
    expect(first.markers).toEqual([]);

    expect(Array.from(second.eventKinds)).toEqual([EVENT_MARKER, EVENT_STEP]);
    expect(second.values).toEqual([]);
    expect(second.writes).toEqual([]);
    expect(second.markers).toEqual([{ eventIndex: 0, ...CORRELATION }]);
  });

  it("starts every window with empty side channels", () => {
    const buffer = new EventBuffer(16);
    buffer.push(EVENT_STEP, 1, { value: { locals: LOCALS } });
    buffer.push(EVENT_WRITE, 0, { write: { kind: "stderr", content: "e" } });
    buffer.push(EVENT_MARKER, 0, { marker: CORRELATION });
    buffer.flush();
    buffer.push(EVENT_STEP, 2);
    buffer.flush();

    const [first, second] = buffer.flushedBatches;
    expect(second.values).toEqual([]);
    expect(second.writes).toEqual([]);
    expect(second.markers).toEqual([]);
    // ...and the first batch is not changed by the second window either.
    expect(first.values).toHaveLength(1);
    expect(first.writes).toHaveLength(1);
    expect(first.markers).toHaveLength(1);
  });

  it("hands out batches that later events do not overwrite", () => {
    const buffer = new EventBuffer(8);
    buffer.push(EVENT_STEP, 11);
    buffer.push(EVENT_ENTER, 12);
    buffer.flush();
    // Reuses the same slots of the buffer's own arrays.
    buffer.push(EVENT_WRITE, 0);
    buffer.push(EVENT_WRITE, 0);

    const [batch] = buffer.flushedBatches;
    expect(Array.from(batch.eventKinds)).toEqual([EVENT_STEP, EVENT_ENTER]);
    expect(Array.from(batch.ids)).toEqual([11, 12]);
  });

  it("attaches entries given to pushValue, pushWrite and pushMarker to the current window", () => {
    const buffer = new EventBuffer(8);
    buffer.push(EVENT_STEP, 1);
    const value = {
      eventIndex: 0,
      returnValue: { value: "r", typeKind: "String" },
    };
    const write = { eventIndex: 0, kind: "stdout", content: "w" };
    const marker = {
      eventIndex: 0,
      kind: "spanCoverage" as const,
      traceId: "4bf92f3577b34da6a3ce929d0e0e4736",
      spanId: "00f067aa0ba902b7",
      wallTimeUnixNs: "1",
      monotonicTimeNs: "2",
    };
    buffer.pushValue(value);
    buffer.pushWrite(write);
    buffer.pushMarker(marker);
    buffer.flush();

    const [batch] = buffer.flushedBatches;
    expect(batch.values).toEqual([value]);
    expect(batch.writes).toEqual([write]);
    expect(batch.markers).toEqual([marker]);
  });

  it("calls the flush callback that is set, and none once it is cleared", () => {
    const buffer = new EventBuffer(8);
    const seen: EventBatch[] = [];
    const onFlush = (batch: EventBatch) => {
      seen.push(batch);
    };
    buffer.onFlush = onFlush;
    expect(buffer.onFlush).toBe(onFlush);

    buffer.push(EVENT_STEP, 1);
    buffer.flush();
    expect(seen).toEqual([buffer.flushedBatches[0]]);

    buffer.onFlush = null;
    expect(buffer.onFlush).toBeNull();
    buffer.push(EVENT_STEP, 2);
    buffer.flush();
    expect(seen).toHaveLength(1);
    expect(buffer.flushedBatches).toHaveLength(2);
  });

  it("passes every batch of a runtime to its onFlush option", () => {
    const batches: number[][] = [];
    const rt = createRuntime({
      bufferCapacity: 2,
      skipProcessHooks: true,
      onFlush: (batch) => {
        batches.push(Array.from(batch.ids));
      },
    });
    rt.step(1);
    rt.step(2);
    rt.step(3);
    rt.flush();
    expect(batches).toEqual([[1, 2], [3]]);
  });
});
