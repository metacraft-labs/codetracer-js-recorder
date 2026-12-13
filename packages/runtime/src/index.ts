/**
 * CodeTracer runtime library.
 *
 * Instrumented code calls these functions. Events are buffered in typed arrays
 * and flushed in batches to the Rust N-API trace writer addon.
 *
 * Public surface:
 *   - `__ct`              — the singleton runtime instance
 *   - `createRuntime`     — factory for testing / advanced use
 *   - `startRecording`    — connect runtime to Rust trace writer
 *   - `loadNativeAddon`   — load the native .node addon
 *   - Config / Buffer types for inspection
 */

// ── Re-exports ──────────────────────────────────────────────────────

export { readConfig } from "./config.js";
export type { RuntimeConfig } from "./config.js";

export {
  EventBuffer,
  EVENT_STEP,
  EVENT_ENTER,
  EVENT_RET,
  EVENT_WRITE,
  EVENT_THREAD_START,
  EVENT_THREAD_SWITCH,
  EVENT_THREAD_EXIT,
} from "./buffer.js";
export type {
  EventBatch,
  EventKind,
  FlushCallback,
  EncodedValue,
  ValueEntry,
  WriteEntry,
} from "./buffer.js";

export {
  encodeValue,
  numberTypeKind,
  stringifyBatchJson,
  DEFAULT_STEP_LOCALS_MAX_SIZE,
  DEFAULT_EVENT_NODE_BUDGET,
} from "./runtime.js";
export type { EncodeValueOptions } from "./runtime.js";

// The encoder itself, for the runner `record` generates, which embeds its
// source (`createValueEncoder.toString()`), and for its tests.
export { createValueEncoder } from "./value-encoder.js";
export type {
  NodeBudget,
  ValueEncoder,
  ValueEncoderPlatform,
  ValueEncodeOptions,
} from "./value-encoder.js";

export { installConsoleCapture, removeConsoleCapture } from "./io-capture.js";

export { AsyncContextTracker } from "./async-context.js";

export {
  SPAN_STATUS_UNKNOWN,
  SPAN_STATUS_OK,
  SPAN_STATUS_ERROR,
  SPAN_META_KEYS,
} from "./spans.js";
export type {
  SpanMetadata,
  SpanSink,
  SpanStatus,
  WebRequestSpanSurface,
} from "./spans.js";

export { createRuntime, loadNativeAddon, startRecording } from "./runtime.js";
export type {
  CtRuntime,
  TraceManifest,
  ManifestFunctionEntry,
  ManifestSiteEntry,
  CreateRuntimeOptions,
  NativeAddon,
  StartRecordingOptions,
  RecordingSession,
} from "./runtime.js";

// ── Singleton ───────────────────────────────────────────────────────

import { createRuntime } from "./runtime.js";
import type { CtRuntime } from "./runtime.js";

/**
 * Global runtime instance.
 *
 * Instrumented code references `__ct.step()`, `__ct.enter()`, `__ct.ret()`.
 * The singleton registers process lifecycle hooks (`exit`, and
 * `uncaughtExceptionMonitor` for a crash) to ensure buffered events are
 * flushed. The crash hook only observes: Node keeps its exit status, its
 * report of the crash and its exit listeners.
 */
export const __ct: CtRuntime = createRuntime();
