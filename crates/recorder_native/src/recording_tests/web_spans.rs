//! What a web-request span records (`docs/web-request-spans.md`): two
//! records per span in the container's span stream -- open, then settled --
//! with its step range, wall-clock times, status, metadata, thread and the
//! structural bits the recorder measures.

use super::*;

/// The current wall clock in UNIX epoch nanoseconds, read independently of
/// the addon's own clock so a test can bound the times the addon records.
fn now_ns() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("the clock is past the epoch")
        .as_nanos() as u64
}

impl Recording {
    /// Open a web-request span, as the Express middleware does when a
    /// request enters the pipeline; returns the id `span_open` hands back.
    fn open_span(&self, label: &str, metadata: Value) -> u32 {
        span_open(
            self.handle,
            "web-request".to_string(),
            label.to_string(),
            metadata.to_string(),
        )
        .expect("span_open accepts the span")
    }

    /// Settle `span` with `status` and the close-time `metadata`, as the
    /// middleware does when the response completes.
    fn close_span(&self, span: u32, status: u32, metadata: Value) {
        span_close(self.handle, span, status, metadata.to_string())
            .expect("span_close accepts the settlement");
    }
}

impl Trace {
    /// The span stream: the settled view (one record per span) or every
    /// record in publication order.
    fn spans(&self, settled: bool) -> Vec<Value> {
        let json = read_span_stream(self.container.to_string_lossy().into_owned(), settled)
            .expect("the span stream decodes");
        serde_json::from_str(&json).expect("the span stream JSON parses")
    }
}

/// One file with a step on each of its first eight lines, and no functions,
/// so a span's step ids are the steps' own.
fn eight_lines() -> Value {
    let sites: Vec<Value> = (1..=8)
        .map(|line| json!({"kind": "step", "pathIndex": 0, "line": line, "col": 0}))
        .collect();
    json!({
        "formatVersion": 1,
        "paths": ["/src/server.js"],
        "functions": [],
        "sites": sites
    })
}

/// The `(key, value)` metadata pairs of a span record.
fn metadata(record: &Value) -> Vec<(String, String)> {
    serde_json::from_value(record["metadata"].clone()).expect("metadata pairs")
}

fn pairs(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(k, v)| (k.to_string(), v.to_string()))
        .collect()
}

/// A request's span is published twice: an open record where the request
/// entered the pipeline, and a settled record where its response completed.
/// The settled record covers exactly the steps recorded in between, carries
/// the recorder's own wall clock at both ends in nanoseconds, the status the
/// middleware reported, and the open metadata with the close metadata
/// merged over it.
#[test]
fn a_request_span_is_published_open_then_settled_with_its_range_times_and_metadata() {
    let recording = Recording::start("span", eight_lines());
    recording.append(Batch::new().step(0, &[]));
    let before_open = now_ns();
    let span = recording.open_span(
        "GET /users",
        json!([["http.method", "GET"], ["http.route", ""]]),
    );
    let after_open = now_ns();
    recording.append(Batch::new().step(1, &[]).step(2, &[]));
    let before_close = now_ns();
    recording.close_span(
        span,
        1,
        json!([["http.route", "/users"], ["http.status_code", "200"]]),
    );
    let after_close = now_ns();
    let trace = recording.finish();

    assert_eq!(span, 1, "span ids are 1-based");
    let published = trace.spans(false);
    assert_eq!(published.len(), 2, "{published:?}");
    let (open, settled) = (&published[0], &published[1]);

    assert_eq!(open["span_id"], 1);
    assert_eq!(open["is_open"], true);
    assert_eq!(open["status"], 0, "an open span's status is unknown");
    assert_eq!(open["end_wall_ns"], 0);
    assert_eq!(open["contiguous_on_one_thread"], false);
    assert_eq!(
        metadata(open),
        pairs(&[("http.method", "GET"), ("http.route", "")])
    );

    assert_eq!(settled["span_id"], 1);
    assert_eq!(settled["is_open"], false);
    assert_eq!(settled["span_type"], "web-request");
    assert_eq!(settled["label"], "GET /users");
    assert_eq!(settled["status"], 1, "the middleware reported OK");
    assert_eq!(settled["contiguous_on_one_thread"], true);
    assert_eq!(settled["concurrent_with_siblings"], false);
    assert_eq!(
        metadata(settled),
        pairs(&[
            ("http.method", "GET"),
            ("http.route", "/users"),
            ("http.status_code", "200"),
        ]),
    );
    let start_wall = settled["start_wall_ns"].as_u64().expect("a start time");
    let end_wall = settled["end_wall_ns"].as_u64().expect("an end time");
    assert!(
        (before_open..=after_open).contains(&start_wall),
        "{start_wall} is not in [{before_open}, {after_open}]"
    );
    assert!(
        (before_close..=after_close).contains(&end_wall),
        "{end_wall} is not in [{before_close}, {after_close}]"
    );
    assert_eq!(open["start_wall_ns"], settled["start_wall_ns"]);

    let start = settled["start_step"].as_u64().expect("a start step");
    let end = settled["end_step"].as_u64().expect("an end step");
    assert_eq!(open["start_step"].as_u64(), Some(start));
    assert_eq!(trace.position_of(start), position("/src/server.js", 2, 1));
    assert_eq!(trace.position_of(end), position("/src/server.js", 3, 1));
    assert_eq!(end, start + 1, "the two steps recorded in between, no more");

    assert_eq!(
        trace.spans(true),
        vec![settled.clone()],
        "the settled view holds the last record of each span",
    );
}

/// A span settles once: a second close, with whatever status, is ignored,
/// and so is closing a span that was never opened.  Status 2 is an error.
#[test]
fn a_span_settles_once_and_reports_an_error_status() {
    let recording = Recording::start("span-twice", eight_lines());
    recording.append(Batch::new().step(0, &[]));
    let span = recording.open_span("POST /orders", json!([["http.method", "POST"]]));
    recording.append(Batch::new().step(1, &[]));
    recording.close_span(span, 2, json!([["error", "boom"]]));
    recording.append(Batch::new().step(2, &[]));
    recording.close_span(span, 1, json!([["late", "yes"]]));
    recording.close_span(99, 1, json!([]));
    let trace = recording.finish();

    let settled = trace.spans(true);
    assert_eq!(settled.len(), 1, "{settled:?}");
    assert_eq!(settled[0]["status"], 2);
    assert_eq!(
        metadata(&settled[0]),
        pairs(&[("http.method", "POST"), ("error", "boom")])
    );
    assert_eq!(
        trace.position_of(settled[0]["end_step"].as_u64().expect("an end step")),
        position("/src/server.js", 2, 1),
        "the range ends where the span first settled",
    );
}

/// A span records the async context it opened in, and is contiguous on one
/// thread exactly when no other context ran inside its range: a switch to
/// another context, or a new context starting, breaks it; a switch after the
/// span settled does not.
#[test]
fn a_span_is_contiguous_unless_another_async_context_runs_inside_it() {
    let recording = Recording::start("span-threads", eight_lines());
    recording.append(
        Batch::new()
            .step(0, &[])
            .thread(THREAD_START, 6)
            .thread(THREAD_SWITCH, 6),
    );
    let uninterrupted = recording.open_span("GET /a", json!([]));
    recording.append(Batch::new().step(1, &[]));
    recording.close_span(uninterrupted, 1, json!([]));
    recording.append(Batch::new().thread(THREAD_SWITCH, 1));

    let awaiting = recording.open_span("GET /b", json!([]));
    recording.append(
        Batch::new()
            .step(2, &[])
            .thread(THREAD_SWITCH, 3)
            .step(3, &[]),
    );
    recording.close_span(awaiting, 1, json!([]));
    recording.append(Batch::new().thread(THREAD_SWITCH, 1));

    let spawning = recording.open_span("GET /c", json!([]));
    recording.append(
        Batch::new()
            .step(4, &[])
            .thread(THREAD_START, 4)
            .step(5, &[]),
    );
    recording.close_span(spawning, 1, json!([]));
    let trace = recording.finish();

    let shape = |records: Vec<Value>| -> Vec<(String, u64, bool)> {
        records
            .iter()
            .map(|r| {
                (
                    r["label"].as_str().expect("a label").to_string(),
                    r["thread_id"].as_u64().expect("a thread"),
                    r["contiguous_on_one_thread"]
                        .as_bool()
                        .expect("a contiguity bit"),
                )
            })
            .collect()
    };
    assert_eq!(
        shape(trace.spans(true)),
        vec![
            ("GET /a".to_string(), 6, true),
            ("GET /b".to_string(), 1, false),
            ("GET /c".to_string(), 1, false),
        ],
    );
    let opened: Vec<(String, u64, bool)> =
        shape(trace.spans(false)).into_iter().step_by(2).collect();
    assert_eq!(
        opened,
        vec![
            ("GET /a".to_string(), 6, false),
            ("GET /b".to_string(), 1, false),
            ("GET /c".to_string(), 1, false),
        ],
        "each open record names the context its request entered on",
    );
}

/// Requests whose step ranges overlap -- here they share one step -- are
/// both concurrent with a sibling; a request after them is not.
#[test]
fn requests_whose_ranges_overlap_are_concurrent_and_a_later_one_is_not() {
    let recording = Recording::start("span-concurrency", eight_lines());
    recording.append(Batch::new().step(0, &[]));
    let first = recording.open_span("GET /first", json!([]));
    recording.append(Batch::new().step(1, &[]));
    let second = recording.open_span("GET /second", json!([]));
    recording.append(Batch::new().step(2, &[]));
    recording.close_span(first, 1, json!([]));
    recording.append(Batch::new().step(3, &[]));
    recording.close_span(second, 1, json!([]));
    let third = recording.open_span("GET /third", json!([]));
    recording.append(Batch::new().step(4, &[]));
    recording.close_span(third, 1, json!([]));
    let trace = recording.finish();

    let settled = trace.spans(true);
    let ranges: Vec<(u64, u64, bool)> = settled
        .iter()
        .map(|r| {
            (
                r["start_step"].as_u64().expect("a start step"),
                r["end_step"].as_u64().expect("an end step"),
                r["concurrent_with_siblings"]
                    .as_bool()
                    .expect("a concurrency bit"),
            )
        })
        .collect();
    assert_eq!(
        ranges,
        vec![(2, 3, true), (3, 4, true), (5, 5, false)],
        "first and second share step 3",
    );
}
