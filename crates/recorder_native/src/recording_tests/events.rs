//! What the program's output, its async contexts and its markers record:
//! console writes, thread-lifecycle events, correlation markers and
//! span-coverage declarations.

use super::*;
use codetracer_trace_writer_nim::MemberAnswer;

/// Event kinds as the runtime numbers them (`EVENT_*` in
/// `packages/runtime/src/buffer.ts`).
const WRITE: u8 = 3;
const MARKER: u8 = 8;

impl Batch {
    /// Console output, tagged as `io-capture.ts` tags it.
    fn write(mut self, kind: &str, content: &str) -> Self {
        let at = self.push(WRITE, 0);
        self.writes
            .push(json!({"eventIndex": at, "kind": kind, "content": content}));
        self
    }

    /// A marker; `marker` is the side-channel entry without its
    /// `eventIndex`, which this fills in.
    fn marker(mut self, mut marker: Value) -> Self {
        let at = self.push(MARKER, 0);
        marker["eventIndex"] = json!(at);
        self.markers.push(marker);
        self
    }
}

/// A program-output (or marker) event as the event table records it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Io {
    kind: u8,
    step: u64,
    metadata: String,
    content: String,
}

impl Trace {
    /// The event table: program output, and the events markers ride.
    fn io(&self) -> Vec<Io> {
        (0..self.reader.event_count())
            .map(|i| {
                let (kind, step, content) = self.reader.event_fields(i).expect("the event");
                let metadata = self.reader.event_metadata(i).expect("the event's metadata");
                Io {
                    kind,
                    step,
                    metadata: String::from_utf8(metadata).expect("UTF-8 metadata"),
                    content: String::from_utf8(content).expect("UTF-8 content"),
                }
            })
            .collect()
    }

    /// The `MarkerPayload` documents the shared writer attached to the
    /// correlation markers' events, in order.
    fn marker_payloads(&self) -> Vec<Value> {
        self.io()
            .into_iter()
            .filter_map(|event| serde_json::from_str::<Value>(&event.metadata).ok())
            .filter(|payload| payload.get("marker_id").is_some())
            .collect()
    }

    /// The correlation index (`corrmark.ns`), entry by entry.
    fn correlation_index(&self) -> Vec<Value> {
        match codetracer_trace_writer_nim::read_correlation_index_json(&self.container) {
            MemberAnswer::Document(json) => {
                serde_json::from_str(&json).expect("the correlation index JSON parses")
            }
            other => panic!("the correlation index is not readable: {other:?}"),
        }
    }
}

/// One file with a step on each of its first four lines.
fn four_lines() -> Value {
    json!({
        "formatVersion": 1,
        "paths": ["/src/main.js"],
        "functions": [],
        "sites": [
            {"kind": "step", "pathIndex": 0, "line": 1, "col": 0},
            {"kind": "step", "pathIndex": 0, "line": 2, "col": 0},
            {"kind": "step", "pathIndex": 0, "line": 3, "col": 0},
            {"kind": "step", "pathIndex": 0, "line": 4, "col": 0}
        ]
    })
}

/// Console output is recorded at the step current when it was written:
/// stdout-style sinks (`console.log`, tagged "stdout" by `io-capture.ts`) as
/// `Write`, stderr-style sinks (tagged "stderr") as `WriteStderr`, each with
/// its tag and its text.
#[test]
fn console_output_is_recorded_as_stdout_and_stderr_at_the_current_step() {
    let recording = Recording::start("console", four_lines());
    recording.append(
        Batch::new()
            .step(0, &[])
            .write("stdout", "listening on 3000\n")
            .step(1, &[])
            .write("stderr", "deprecated option\n"),
    );
    let trace = recording.finish();

    assert_eq!(
        trace.io(),
        vec![
            Io {
                kind: codetracer_trace_types::EventLogKind::Write as u8,
                step: 1,
                metadata: "stdout".to_string(),
                content: "listening on 3000\n".to_string(),
            },
            Io {
                kind: codetracer_trace_types::EventLogKind::WriteStderr as u8,
                step: 2,
                metadata: "stderr".to_string(),
                content: "deprecated option\n".to_string(),
            },
        ],
    );
}

/// The async contexts the runtime maps onto threads start, switch and exit
/// in the execution stream exactly where the program reported them.
#[test]
fn async_context_events_reach_the_execution_stream_in_order() {
    let recording = Recording::start("threads", four_lines());
    recording.append(
        Batch::new()
            .step(0, &[])
            .thread(THREAD_START, 2)
            .thread(THREAD_SWITCH, 2)
            .step(1, &[])
            .thread(THREAD_EXIT, 2)
            .thread(THREAD_SWITCH, 1)
            .step(2, &[]),
    );
    let trace = recording.finish();

    let stream: Vec<String> = trace
        .exec()
        .into_iter()
        .map(|e| match e.thread {
            Some(thread) => format!("{}({thread})", e.kind),
            None => format!("step {}:{}", e.path, e.line),
        })
        .collect();
    assert_eq!(
        stream,
        vec![
            "step /src/main.js:1",
            "step /src/main.js:1",
            "thread_start(2)",
            "thread_switch(2)",
            "step /src/main.js:2",
            "thread_exit(2)",
            "thread_switch(1)",
            "step /src/main.js:3",
        ],
    );
}

/// What a correlation marker's payload says about the crossing.
fn crossing(payload: &Value) -> (String, String, String, String) {
    let field = |name: &str| payload[name].as_str().unwrap_or_default().to_string();
    (
        field("boundary_id"),
        field("direction"),
        field("key_text"),
        field("key_value"),
    )
}

/// A correlation marker records the boundary it crossed, its direction --
/// "receive" spelled as the reader's "recv", and anything unknown as "send"
/// rather than as a marker no reader can pair -- its key, and the value and
/// binding it showed.  Markers on one boundary share its label.
#[test]
fn a_correlation_marker_records_its_boundary_direction_key_and_shown_value() {
    let recording = Recording::start("correlation", four_lines());
    recording.append(
        Batch::new()
            .step(0, &[])
            .marker(json!({
                "kind": "correlation", "direction": "send", "boundary": "http",
                "key": "req-1", "payload": "{\"id\":1}", "showText": "body"
            }))
            .step(1, &[])
            .marker(json!({
                "kind": "correlation", "direction": "receive", "boundary": "http",
                "key": "req-1"
            }))
            .step(2, &[])
            .marker(json!({
                "kind": "correlation", "direction": "sideways", "boundary": "queue",
                "key": "job-9"
            })),
    );
    let trace = recording.finish();

    let payloads = trace.marker_payloads();
    assert_eq!(
        payloads.iter().map(crossing).collect::<Vec<_>>(),
        vec![
            ("http".into(), "send".into(), "key".into(), "req-1".into()),
            ("http".into(), "recv".into(), "key".into(), "req-1".into()),
            ("queue".into(), "send".into(), "key".into(), "job-9".into()),
        ],
        "{payloads:?}",
    );
    assert_eq!(payloads[0]["show_value"], "{\"id\":1}");
    assert_eq!(payloads[0]["show_text"], "body");
    assert_eq!(
        payloads[0]["marker_id"], payloads[1]["marker_id"],
        "one boundary, one label"
    );
    assert_ne!(payloads[0]["marker_id"], payloads[2]["marker_id"]);
    let crossings = trace
        .correlation_index()
        .into_iter()
        .filter(|entry| entry["kind"] == 1)
        .count();
    assert_eq!(crossings, 3, "every crossing is indexed");
}

/// A span-coverage declaration is indexed under its trace and span ids with
/// the clocks it gave; a timestamp that is not a decimal nanosecond count is
/// recorded as 0 rather than dropping the declaration.
#[test]
fn a_span_coverage_declaration_is_indexed_under_its_ids_with_its_clocks() {
    let recording = Recording::start("coverage", four_lines());
    recording.append(
        Batch::new()
            .step(0, &[])
            .marker(json!({
                "kind": "spanCoverage",
                "traceId": "0123456789abcdef0123456789abcdef",
                "spanId": "fedcba9876543210",
                "wallTimeUnixNs": "1700000000000000001",
                "monotonicTimeNs": "42"
            }))
            .step(1, &[])
            .marker(json!({
                "kind": "spanCoverage",
                "traceId": "00000000000000000000000000000abc",
                "spanId": "0000000000000def",
                "wallTimeUnixNs": "soon",
                "monotonicTimeNs": "7"
            })),
    );
    let trace = recording.finish();

    let mut declarations: Vec<(String, u64, u64)> = trace
        .correlation_index()
        .into_iter()
        .filter(|entry| entry["kind"] == 0)
        .map(|entry| {
            (
                entry["identity"].as_str().expect("an identity").to_string(),
                entry["wall_time_unix_ns"].as_u64().expect("a wall time"),
                entry["monotonic_time_ns"]
                    .as_u64()
                    .expect("a monotonic time"),
            )
        })
        .collect();
    declarations.sort();
    assert_eq!(
        declarations,
        vec![
            (
                "00000000000000000000000000000abc0000000000000def".to_string(),
                0,
                7
            ),
            (
                "0123456789abcdef0123456789abcdeffedcba9876543210".to_string(),
                1_700_000_000_000_000_001,
                42
            ),
        ],
    );
}
