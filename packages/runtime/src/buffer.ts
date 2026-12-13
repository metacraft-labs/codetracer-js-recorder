/**
 * Typed-array event buffer for CodeTracer runtime.
 *
 * Events are stored in compact typed arrays to avoid per-event object
 * allocation. When the buffer reaches the configured threshold, it is
 * flushed via a configurable callback.
 *
 * Event kind codes:
 *   0 = step
 *   1 = enter
 *   2 = ret
 *   3 = write (console output capture — `process.stdout.write` etc.)
 *   4 = thread_start
 *   5 = thread_switch
 *   6 = thread_exit
 *   7 = assignment (M16a: synthetic `__ct.write(siteId)` event for a
 *                   recognised simple-assignment shape; the native
 *                   addon resolves it to the manifest's write-site
 *                   metadata and synthesises a `BindVariable +
 *                   Assignment` pair into the trace stream)
 *   8 = marker (M25 declaration placed by user code — either a
 *               correlation marker at a boundary crossing or a
 *               span-coverage declaration; the native addon forwards
 *               both to the shared CTFS writer, which builds the
 *               `MarkerPayload` and indexes them into `corrmark.ns`)
 */

/** Numeric event kind codes matching the instrumenter output. */
export const EVENT_STEP = 0 as const;
export const EVENT_ENTER = 1 as const;
export const EVENT_RET = 2 as const;
export const EVENT_WRITE = 3 as const;
export const EVENT_THREAD_START = 4 as const;
export const EVENT_THREAD_SWITCH = 5 as const;
export const EVENT_THREAD_EXIT = 6 as const;
export const EVENT_ASSIGNMENT = 7 as const;
export const EVENT_MARKER = 8 as const;

export type EventKind =
  | typeof EVENT_STEP
  | typeof EVENT_ENTER
  | typeof EVENT_RET
  | typeof EVENT_WRITE
  | typeof EVENT_THREAD_START
  | typeof EVENT_THREAD_SWITCH
  | typeof EVENT_THREAD_EXIT
  | typeof EVENT_ASSIGNMENT
  | typeof EVENT_MARKER;

/** Encoded representation of a JS value for tracing. */
export interface EncodedValue {
  value: unknown;
  typeKind: string;
}

/** A value entry associated with a specific event in a batch. */
export interface ValueEntry {
  /** Index of the event in the batch this value belongs to. */
  eventIndex: number;
  /** Encoded argument values (for enter events). */
  args?: EncodedValue[];
  /** Encoded return value (for ret events). */
  returnValue?: EncodedValue;
  /** Encoded assignment target value (for assignment events). */
  assignmentValue?: EncodedValue;
  /**
   * M37: encoded values of the locals visible at a step event.
   *
   * Positionally aligned with the step site's `vars` list in the
   * manifest — the names live there, not on the wire, so a step costs
   * one array of encoded values and no string traffic.  Absent when the
   * site captures nothing.
   */
  locals?: EncodedValue[];
}

/** A write entry associated with a Write event (console output). */
export interface WriteEntry {
  /** Index of the event in the batch this write belongs to. */
  eventIndex: number;
  /** Write kind: "stdout" or "stderr". */
  kind: string;
  /** The written content. */
  content: string;
}

/**
 * A correlation-marker entry associated with an `EVENT_MARKER` event.
 *
 * Markers are how a value's journey across a process boundary becomes
 * traceable: the sending process records one at the point the value
 * leaves, the receiving process records one where it arrives, and the
 * debugger pairs them by `(boundary, key)`. The pairing is string
 * equality on the key, so the *same* logical identifier must be passed
 * on both sides.
 */
export interface CorrelationMarkerEntry {
  /** Discriminates the two kinds the correlation index holds. */
  kind: "correlation";
  /** Index of the event in the batch this marker belongs to. */
  eventIndex: number;
  /** `"send"` at the point the value leaves, `"recv"` where it arrives. */
  direction: "send" | "recv";
  /** Boundary identifier shared by both sides of the crossing. */
  boundary: string;
  /** Correlation key, stringified — pairing is string equality. */
  key: string;
  /** Optional human-readable value shown on the boundary hop. */
  payload?: string;
  /**
   * Name of the binding the value came from on this side of the
   * boundary.
   *
   * This is load-bearing for cross-process origin: when a chain crosses
   * here, the debugger continues the walk on *this* name in the sending
   * recording. Without it the walk resumes on a placeholder and finds
   * nothing, so the chain shows the boundary but no history beyond it.
   */
  showText?: string;
}

/**
 * A span-coverage declaration associated with an `EVENT_MARKER` event.
 *
 * It says "this recording covers that OTel span", so a consumer holding a
 * `(trace_id, span_id)` pair can decide whether to fetch the recording
 * with one index lookup instead of decoding the event stream.
 *
 * It deliberately shares the marker side channel with
 * {@link CorrelationMarkerEntry} but NOT its shape: a span has no
 * send/recv sense and no pairing domain, so forcing it into a
 * `MarkerPayload` would make the pair index try to pair spans with each
 * other. Both kinds share one namespace in the container's correlation
 * index, told apart by `kind`.
 */
export interface SpanCoverageMarkerEntry {
  /** Discriminates the two kinds the correlation index holds. */
  kind: "spanCoverage";
  /** Index of the event in the batch this declaration belongs to. */
  eventIndex: number;
  /** 32 hex characters, either case (the OTel wire rendering). */
  traceId: string;
  /** 16 hex characters, either case. */
  spanId: string;
  /**
   * Wall-clock nanoseconds since the Unix epoch, as a DECIMAL STRING.
   *
   * Not a number: that count is ~1.8e18 today, well past
   * `Number.MAX_SAFE_INTEGER` (9.0e15), so carrying it as a JSON number
   * would silently corrupt the low digits of every timestamp on the way
   * to the addon.
   */
  wallTimeUnixNs: string;
  /** Monotonic-clock nanoseconds, as a decimal string (see above). */
  monotonicTimeNs: string;
}

/** Either kind of entry carried by the `EVENT_MARKER` side channel. */
export type MarkerEntry = CorrelationMarkerEntry | SpanCoverageMarkerEntry;

/**
 * A marker attachment as the caller supplies it — the same union with
 * `eventIndex` removed from each member.
 *
 * Spelled member-by-member rather than as `Omit<MarkerEntry,
 * "eventIndex">`: `Omit` over a union collapses it to the keys the
 * members share, which would erase every field that distinguishes the
 * two kinds.
 */
export type MarkerAttachment =
  | Omit<CorrelationMarkerEntry, "eventIndex">
  | Omit<SpanCoverageMarkerEntry, "eventIndex">;

/** A flushed batch — a snapshot of the typed arrays at flush time. */
export interface EventBatch {
  /** Event kind per slot (0=step, 1=enter, 2=ret, 3=write, 4=thread_start, 5=thread_switch, 6=thread_exit). */
  eventKinds: Uint8Array;
  /** siteId (for step) or fnId (for enter/ret) per slot. Id is unused for write events (set to 0). */
  ids: Uint32Array;
  /** Number of valid events in this batch. */
  length: number;
  /** Captured values for enter/ret events. */
  values: ValueEntry[];
  /** Captured writes for write events (console output). */
  writes: WriteEntry[];
  /** Captured correlation / span-coverage markers for marker events. */
  markers: MarkerEntry[];
}

/** Callback invoked when the buffer is flushed. */
export type FlushCallback = (batch: EventBatch) => void;

/**
 * Side-channel data to attach to an event as part of the same push.
 *
 * The `eventIndex` is filled in by {@link EventBuffer.push}, which is
 * the point of this type: an event that reaches the buffer's capacity is
 * flushed the moment it is written, so attaching its side channel in a
 * *separate* call would land the entry in the next (empty) window with a
 * stale index, silently losing the values for one event out of every
 * `capacity`. Passing the attachment in with the event makes the pair
 * atomic.
 */
export interface EventAttachments {
  /** Values for step / enter / ret / assignment events. */
  value?: Omit<ValueEntry, "eventIndex">;
  /** Console output for write events. */
  write?: Omit<WriteEntry, "eventIndex">;
  /** Correlation / span-coverage payload for marker events. */
  marker?: MarkerAttachment;
}

/**
 * Fixed-capacity ring buffer backed by typed arrays.
 *
 * Usage:
 *   const buf = new EventBuffer();
 *   buf.push(EVENT_STEP, siteId);
 *   // ... when full, flush callback fires automatically
 */
/**
 * The typed array constructors the buffer copies a batch with, captured
 * when the runtime loads: a flush runs inside the program, which can
 * replace the global ones, and `%TypedArray%.prototype.slice` with them.
 */
const Uint8ArrayOf = Uint8Array;
const Uint32ArrayOf = Uint32Array;

/**
 * The first `length` elements of `source`, in a new array made by
 * `Constructor`: an element-by-element copy, which calls no method of the
 * arrays (`slice` would, and would look up the array's `constructor` and
 * its `Symbol.species`, which the program can replace).
 */
function copyPrefix<T extends Uint8Array | Uint32Array>(
  source: T,
  length: number,
  Constructor: new (length: number) => T,
): T {
  const copy = new Constructor(length);
  for (let i = 0; i < length; i++) copy[i] = source[i];
  return copy;
}

export class EventBuffer {
  /** Configurable capacity (default 4096). */
  readonly capacity: number;

  /** Event kind per slot. */
  readonly eventKinds: Uint8Array;
  /** siteId or fnId per slot. */
  readonly ids: Uint32Array;

  /** Current number of buffered events. */
  private _length: number = 0;

  /** Pending value entries for the current buffer window. */
  private _values: ValueEntry[] = [];

  /** Pending write entries for the current buffer window. */
  private _writes: WriteEntry[] = [];

  /** Pending correlation-marker entries for the current buffer window. */
  private _markers: MarkerEntry[] = [];

  /** User-provided flush callback. */
  private _onFlush: FlushCallback | null = null;

  /** Accumulated flushed batches (for testing / inspection). */
  readonly flushedBatches: EventBatch[] = [];

  constructor(capacity: number = 4096) {
    this.capacity = capacity;
    this.eventKinds = new Uint8Array(capacity);
    this.ids = new Uint32Array(capacity);
  }

  /** Current number of buffered (unflushed) events. */
  get length(): number {
    return this._length;
  }

  /** Register a callback to be invoked on each flush. */
  set onFlush(cb: FlushCallback | null) {
    this._onFlush = cb;
  }

  get onFlush(): FlushCallback | null {
    return this._onFlush;
  }

  /**
   * Append one event to the buffer, optionally with its side-channel
   * data.
   *
   * If the buffer is full after this push, it is automatically flushed —
   * which is exactly why `attachments` exists rather than a follow-up
   * `pushValue` call: the attachment is recorded against the event's
   * index *before* that flush can fire, so the two always travel in the
   * same batch.
   */
  push(kind: EventKind, id: number, attachments?: EventAttachments): void {
    const idx = this._length;
    this.eventKinds[idx] = kind;
    this.ids[idx] = id;
    this._length = idx + 1;

    // Index assignment, not `push`, here and below: an event is queued
    // inside the program, which can replace `Array.prototype.push`. A
    // literal defines its properties, so no setter the program put on
    // `Object.prototype` is found either.
    if (attachments !== undefined) {
      if (attachments.value !== undefined) {
        const values = this._values;
        values[values.length] = { eventIndex: idx, ...attachments.value };
      }
      if (attachments.write !== undefined) {
        const writes = this._writes;
        writes[writes.length] = { eventIndex: idx, ...attachments.write };
      }
      if (attachments.marker !== undefined) {
        const markers = this._markers;
        markers[markers.length] = { eventIndex: idx, ...attachments.marker };
      }
    }

    if (this._length >= this.capacity) {
      this.flush();
    }
  }

  /**
   * Attach a value entry to the current buffer window.
   *
   * Prefer passing the entry to {@link push} instead: a standalone call
   * cannot see whether the event it describes was just flushed away, so
   * it is only safe when the caller knows the buffer did not reach
   * capacity. Retained for callers outside this package.
   */
  pushValue(entry: ValueEntry): void {
    this._values[this._values.length] = entry;
  }

  /**
   * Attach a write entry to the current buffer window.
   *
   * Same caveat as {@link pushValue} — prefer {@link push}.
   */
  pushWrite(entry: WriteEntry): void {
    this._writes[this._writes.length] = entry;
  }

  /**
   * Attach a correlation-marker entry to the current buffer window.
   *
   * Same caveat as {@link pushValue} — prefer {@link push}.
   */
  pushMarker(entry: MarkerEntry): void {
    this._markers[this._markers.length] = entry;
  }

  /**
   * Flush all buffered events.
   *
   * Creates a snapshot batch (copies of the typed arrays up to _length),
   * invokes the flush callback if set, stores the batch in flushedBatches,
   * and resets the write cursor to 0.
   *
   * No-op if the buffer is empty.
   */
  flush(): void {
    if (this._length === 0) return;

    const batch: EventBatch = {
      eventKinds: copyPrefix(this.eventKinds, this._length, Uint8ArrayOf),
      ids: copyPrefix(this.ids, this._length, Uint32ArrayOf),
      length: this._length,
      values: this._values,
      writes: this._writes,
      markers: this._markers,
    };

    const flushed = this.flushedBatches;
    flushed[flushed.length] = batch;

    if (this._onFlush) {
      this._onFlush(batch);
    }

    // Reset write cursor, values, and writes — we reuse the same backing arrays.
    this._length = 0;
    this._values = [];
    this._writes = [];
    this._markers = [];
  }
}
