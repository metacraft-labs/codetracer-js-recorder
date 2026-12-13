#[macro_use]
extern crate napi_derive;

use napi::{bindgen_prelude::*, JsObject};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Mutex;

// Nim-backed binary trace writer (produces .ct files).
// We alias the upstream types to avoid name clashes with the local mirror types.
use codetracer_trace_writer_nim::{NimTraceWriter, TraceEventsFileFormat as NimTraceFormat};

// RS-M9: web-request spans written straight into the `.ct` container's
// `spans.dat` stream (no `codetracer_spans.jsonl` sidecar).  See
// `spans.rs` for why the JS recorder resolves a span's step range during
// the trace-flush replay rather than at request time.
mod spans;
use spans::{build_span_records, parse_metadata, PendingSpan, SpanResolver};

#[cfg(test)]
mod shared_trace_storage_adapter_tests {
    use codetracer_ctfs::trace_storage::{
        ManagedTraceSender, ManagedUploadKind, ManagedUploadObject, ManagedUploadReceipt,
        SenderError, SenderHealth, SharedSenderBackend, TraceStorageConfig, TRACE_STORAGE_SCHEMA,
    };

    #[test]
    fn javascript_recorder_binds_shared_trace_storage_config() {
        let config = TraceStorageConfig::from_json(include_str!(
            "../../../../codetracer-trace-format/codetracer_ctfs/tests/fixtures/trace_storage/storage_config.full.json"
        ))
        .expect("shared trace-storage fixture parses through codetracer_ctfs");

        assert_eq!(config.schema, TRACE_STORAGE_SCHEMA);
        assert_eq!(config.storage_servers.len(), 2);
        assert_eq!(config.retention.delete_after_days, 90);
    }

    #[derive(Default)]
    struct JavascriptBindingBackend {
        uploaded: Vec<String>,
    }

    impl SharedSenderBackend for JavascriptBindingBackend {
        fn upload_slice(
            &mut self,
            object: &ManagedUploadObject,
        ) -> Result<ManagedUploadReceipt, SenderError> {
            self.upload(object)
        }

        fn upload_materialized_artifact(
            &mut self,
            object: &ManagedUploadObject,
        ) -> Result<ManagedUploadReceipt, SenderError> {
            self.upload(object)
        }

        fn upload_manifest(
            &mut self,
            object: &ManagedUploadObject,
        ) -> Result<ManagedUploadReceipt, SenderError> {
            self.upload(object)
        }

        fn finalize(
            &mut self,
            _request: &codetracer_ctfs::trace_storage::ManagedFinalizeRequest,
        ) -> Result<(), SenderError> {
            Ok(())
        }

        fn health(&self) -> SenderHealth {
            SenderHealth {
                healthy: true,
                message: "javascript binding backend".to_string(),
            }
        }
    }

    impl JavascriptBindingBackend {
        fn upload(
            &mut self,
            object: &ManagedUploadObject,
        ) -> Result<ManagedUploadReceipt, SenderError> {
            self.uploaded.push(object.object_key.clone());
            Ok(ManagedUploadReceipt {
                object_key: object.object_key.clone(),
                storage_pool_id: "shared-local".to_string(),
                storage_server_id: "local-storage-1".to_string(),
                storage_endpoint_uri: "local://codetracer-ci/storage-service".to_string(),
            })
        }
    }

    #[test]
    fn javascript_recorder_uses_shared_managed_sender_for_materialized_artifacts() {
        let mut sender =
            ManagedTraceSender::new(JavascriptBindingBackend::default(), "javascript-finalize");
        sender
            .upload_materialized_artifact(ManagedUploadObject {
                object_key: "traces/tenant/javascript/materialized-trace-v1.json".to_string(),
                local_path: "/tmp/javascript/materialized-trace-v1.json".to_string(),
                content_length: 256,
                sha256: "cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc"
                    .to_string(),
                kind: ManagedUploadKind::MaterializedArtifact {
                    artifact_kind: "materialized_trace_v1".to_string(),
                },
            })
            .unwrap();
        assert_eq!(sender.backend().uploaded.len(), 1);
    }
}

// Historical note: this file used to define `#[no_mangle]` stub
// implementations of `trace_writer_register_return_cbor`,
// `trace_writer_register_variable_cbor` and `ct_value_write_error` because
// the upstream Nim library did not yet export those symbols.  They are now
// real exports of `libcodetracer_trace_writer.a` (see
// codetracer-trace-format-nim `multi_stream_writer.nim`), so the stubs
// would collide with the canonical implementations at link time and were
// removed.  The Nim implementations are the canonical CBOR-encoded value
// path used by `register_call_arg`, `register_variable_with_full_value`,
// and `register_return` for compound values.

// ── Manifest types (deserialized from JSON) ─────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestFunction {
    name: String,
    path_index: usize,
    line: u32,
    #[allow(dead_code)]
    col: u32,
    #[serde(default)]
    params: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ManifestSite {
    kind: String,
    path_index: usize,
    line: u32,
    /// P2.1: column offset for this site.  Sourced from
    /// `loc.start.column` (SWC byte offset within the line, 0-based).
    /// Read by the column-aware step-emission cursor in
    /// `append_events` to fold into `DeltaColumn` events.  When the
    /// manifest predates P2 the field defaults to `0` (the canonical
    /// "no column information available" sentinel).
    #[serde(default)]
    col: u32,
    #[allow(dead_code)]
    fn_id: Option<usize>,
    #[serde(default)]
    target: Option<String>,
    #[serde(default)]
    rvalue_kind: Option<String>,
    #[serde(default)]
    rvalue_source: Option<String>,
    #[serde(default)]
    rvalue_field: Option<String>,
    #[serde(default)]
    rvalue_index: Option<i64>,
    /// M37: names of the locals a `step` site captures, in the same
    /// order as the `locals` array the runtime sends for that event.
    ///
    /// The names live here rather than on the wire so a step costs one
    /// array of encoded values and no string traffic.  Empty for sites
    /// with nothing in scope and for manifests produced before M37, in
    /// which case the step emits no `Value` events and the trace keeps
    /// its previous shape.
    #[serde(default)]
    vars: Vec<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    #[allow(dead_code)]
    format_version: u32,
    paths: Vec<String>,
    functions: Vec<ManifestFunction>,
    sites: Vec<ManifestSite>,
    #[serde(default)]
    sources_content: HashMap<String, String>,
    /// P2.3: per-source line-length tables keyed by source path.  Each
    /// entry is the byte-length-per-line array used to populate the
    /// CTFS `paths.dat` Layout A line-length record (see
    /// `codetracer-trace-format-spec/trace-events.md` §"paths.dat
    /// per-line offset table — Layout A").  Defaults to empty when
    /// the manifest predates P2 — the writer falls back to the
    /// bare-path `register_path` record and the column-aware reader
    /// surfaces `column = None` for those files.
    #[serde(default)]
    line_lengths: HashMap<String, Vec<u32>>,
    /// P6.2: additional files to materialise under `<trace>/files/`
    /// beyond the entries in `paths`.  Keyed by absolute virtual
    /// path (same encoding as `paths`), value is the file contents.
    ///
    /// Populated by `packages/cli/src/record-cmd.ts` when the
    /// recorder-side autoformat pass produces a formatted sibling
    /// (`<file>.fmt.js`) and its V3 sourcemap (`<file>.fmt.js.map`).
    /// Replay-server's existing P3 sourcemap discovery (sibling
    /// `.map` lookup) picks these up at trace-open time — no
    /// replay-time subprocess.
    ///
    /// Defaults to empty when the manifest predates P6.2 — the
    /// addon falls through to the legacy copy-only behaviour.
    #[serde(default)]
    extra_files: HashMap<String, String>,
}

// ── Value types (deserialized from JS) ───────────────────────────────

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct EncodedValue {
    value: serde_json::Value,
    type_kind: String,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ValueEntry {
    event_index: usize,
    #[serde(default)]
    args: Option<Vec<EncodedValue>>,
    #[serde(default)]
    return_value: Option<EncodedValue>,
    #[serde(default)]
    assignment_value: Option<EncodedValue>,
    /// M37: values of the locals visible at a step event, positionally
    /// aligned with the step site's `vars` list in the manifest.
    #[serde(default)]
    locals: Option<Vec<EncodedValue>>,
}

/// A write entry deserialized from the JS side (console output).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
struct WriteEntryInput {
    event_index: usize,
    kind: String,
    content: String,
}

/// A marker-side-channel entry deserialized from the JS side.
///
/// Mirrors `MarkerEntry` in `packages/runtime/src/buffer.ts`, and is
/// internally tagged by `kind` so the one side channel carries both
/// marker kinds the correlation index knows about. Both kinds share one
/// namespace in the container: a boundary crossing has a pairing
/// domain and a direction, a span-coverage declaration has neither.
///
/// The tag is REQUIRED rather than defaulted. Both producers of this
/// JSON (`packages/runtime/src/runtime.ts` and the runner
/// `packages/cli/src/record-cmd.ts` emits) ship in the same package as
/// this addon, so a missing tag can only mean a version skew — and a
/// skew that silently decoded as "correlation" would write markers with
/// an empty boundary, which is invisible rather than broken.
#[derive(Debug, Clone, Deserialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
enum MarkerEntryInput {
    /// A value crossed a process boundary (sent to, or received from,
    /// another recorded process), so a reader can pair the two ends.
    #[serde(rename_all = "camelCase")]
    Correlation {
        /// Index of the event in the batch this marker belongs to.
        event_index: usize,
        direction: String,
        boundary: String,
        key: String,
        #[serde(default)]
        payload: Option<String>,
        /// Name of the binding the value came from on this side of the
        /// boundary. A cross-process origin chain resumes its walk on this
        /// name in the sending recording.
        #[serde(default)]
        show_text: Option<String>,
    },
    /// This recording covers a distributed-trace span.
    #[serde(rename_all = "camelCase")]
    SpanCoverage {
        /// Index of the event in the batch this declaration belongs to.
        event_index: usize,
        /// 32 hex characters, either case (the OTel wire rendering).
        trace_id: String,
        /// 16 hex characters, either case.
        span_id: String,
        /// Decimal-string nanoseconds. NOT a JSON number: nanoseconds
        /// since the Unix epoch are ~1.8e18, well past JavaScript's
        /// `Number.MAX_SAFE_INTEGER` (9.0e15), so a numeric round-trip
        /// would silently corrupt the low digits of every timestamp.
        wall_time_unix_ns: String,
        /// Decimal-string nanoseconds, as above.
        monotonic_time_ns: String,
    },
}

impl MarkerEntryInput {
    /// The batch-relative event index this entry attaches to.
    fn event_index(&self) -> usize {
        match self {
            MarkerEntryInput::Correlation { event_index, .. } => *event_index,
            MarkerEntryInput::SpanCoverage { event_index, .. } => *event_index,
        }
    }
}

/// Parse a decimal nanosecond timestamp handed over as a string.
///
/// Returns 0 (and warns) on anything unparseable rather than dropping the
/// declaration: the `(trace_id, span_id)` pair is what the correlation
/// index keys on, so a recording whose coverage entry is present with a
/// zero timestamp is still findable, while a dropped entry is a recording
/// that silently claims to cover nothing.
fn parse_nanos(field: &str, raw: &str) -> u64 {
    match raw.parse::<u64>() {
        Ok(v) => v,
        Err(_) => {
            eprintln!(
                "[codetracer-js-recorder] span coverage: {field} is not a decimal \
                 nanosecond count ({raw:?}); recording it as 0",
            );
            0
        }
    }
}

// ── TraceLowLevelEvent-compatible types (serialized to JSON) ─────────
//
// These types mirror the `codetracer_trace_types` crate's serialization
// format exactly, so the db-backend can deserialize traces produced by
// the JS recorder without any conversion layer.

/// Mirrors `codetracer_trace_types::TypeKind` — serialized as `repr(u8)`.
///
/// We only define the variants the JS recorder can produce.
/// Values match the discriminants in the upstream enum.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
#[repr(u8)]
enum TypeKind {
    Seq = 0,
    Struct = 6,
    Int = 7,
    Float = 8,
    String = 9,
    Bool = 11,
    Raw = 15,
    FunctionKind = 22,
    None = 27,
    /// A value the runtime did not encode: what an event's values hold past
    /// its node budget (`Raw "[budget]"`). Recorded as `Raw` text under a
    /// type of its own kind, registered on first use only, so a recording
    /// that stays within its budgets declares the same types as before.
    NonExpanded = 31,
}

impl Serialize for TypeKind {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_u8(*self as u8)
    }
}

/// The `lang_type` of the non-expanded type: a value the runtime did not
/// read has no JavaScript type, so the name says what the value is instead,
/// lowercase like the JavaScript names (`typeof`'s).
const NON_EXPANDED_LANG_TYPE: &str = "non-expanded";

impl TypeKind {
    fn from_str(s: &str) -> Self {
        match s {
            "Int" => TypeKind::Int,
            "Float" => TypeKind::Float,
            "String" => TypeKind::String,
            "Bool" => TypeKind::Bool,
            "Seq" => TypeKind::Seq,
            "Struct" => TypeKind::Struct,
            "FunctionKind" => TypeKind::FunctionKind,
            "None" => TypeKind::None,
            "NonExpanded" => TypeKind::NonExpanded,
            _ => TypeKind::Raw,
        }
    }
}

/// Mirrors `codetracer_trace_types::EventLogKind` — serialized as `repr(u8)`.
///
/// Only the variants the JS recorder actually emits are listed.  Discriminants
/// match the upstream `codetracer_trace_types::EventLogKind` so the JSON
/// trace's numeric `kind` survives round-tripping through db-backend.
///
/// Correlation markers used to ride a third variant (`TraceLogEvent`) here,
/// because this recorder built their `MarkerPayload` itself. They now go
/// through the shared writer's `mark_correlation_by_id`, which owns both
/// the payload and the event kind it rides — so program output is all that
/// is left on this path.
#[derive(Debug, Clone, Copy)]
#[repr(u8)]
enum EventLogKind {
    /// `Write` — stdout-style program output (console.log / console.info).
    Write = 0,
    /// `WriteStderr` — stderr-style program output (console.warn / console.error).
    WriteStderr = 14,
}

impl Serialize for EventLogKind {
    fn serialize<S: serde::Serializer>(
        &self,
        serializer: S,
    ) -> std::result::Result<S::Ok, S::Error> {
        serializer.serialize_u8(*self as u8)
    }
}

/// Mirrors `codetracer_trace_types::TypeSpecificInfo`.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind")]
enum TypeSpecificInfo {
    None,
    // The Struct variant mirrors upstream `codetracer_trace_types::TypeSpecificInfo`
    // for serialization-shape completeness. The JS recorder doesn't currently emit
    // it because its type registry encodes struct shapes via the parent
    // `TypeKind::Struct` discriminator + the value record's own `field_values` array,
    // but the variant is kept so the on-disk enum tag layout matches the canonical
    // crate byte-for-byte (consumers may serde-deserialize through this enum).
    #[allow(dead_code)]
    Struct {
        fields: Vec<FieldTypeRecord>,
    },
}

/// Mirrors `codetracer_trace_types::FieldTypeRecord`.
#[derive(Debug, Clone, Serialize)]
struct FieldTypeRecord {
    name: String,
    type_id: usize,
}

/// Mirrors `codetracer_trace_types::TypeRecord`.
#[derive(Debug, Clone, Serialize)]
struct TypeRecord {
    kind: TypeKind,
    lang_type: String,
    specific_info: TypeSpecificInfo,
}

/// Mirrors `codetracer_trace_types::StepRecord`.
///
/// P2.2: `column` is `Some(c)` when the upstream Babel/SWC manifest
/// carried a column offset for this site, `None` otherwise.  Column
/// numbering is 1-based on the wire (the canonical CTFS
/// `DeltaColumn` writer applies the +1 conversion); the manifest
/// stores SWC's 0-based offset.  When `column_aware` mode is off
/// the field is ignored by `write_binary_trace` and the writer takes
/// the legacy `register_step` path.
#[derive(Debug, Clone, Serialize)]
struct StepRecord {
    path_id: usize,
    line: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    column: Option<i64>,
}

/// Mirrors `codetracer_trace_types::FunctionRecord`.
#[derive(Debug, Clone, Serialize)]
struct FunctionRecord {
    path_id: usize,
    line: i64,
    name: String,
}

/// Mirrors `codetracer_trace_types::CallRecord`.
#[derive(Debug, Clone, Serialize)]
struct CallRecord {
    function_id: usize,
    #[serde(default)]
    args: Vec<FullValueRecord>,
}

/// Mirrors `codetracer_trace_types::ReturnRecord`.
#[derive(Debug, Clone, Serialize)]
struct ReturnRecord {
    return_value: ValueRecord,
}

/// Mirrors `codetracer_trace_types::RecordEvent`.
#[derive(Debug, Clone, Serialize)]
struct RecordEvent {
    kind: EventLogKind,
    metadata: String,
    content: String,
}

/// Mirrors `codetracer_trace_types::FullValueRecord`.
#[derive(Debug, Clone, Serialize)]
struct FullValueRecord {
    variable_id: usize,
    value: ValueRecord,
}

/// Mirrors `codetracer_trace_types::ValueRecord`.
///
/// Uses `#[serde(tag = "kind")]` internally tagged, matching upstream.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind")]
enum ValueRecord {
    Int {
        i: i64,
        type_id: usize,
    },
    Float {
        f: String,
        type_id: usize,
    },
    Bool {
        b: bool,
        type_id: usize,
    },
    String {
        text: String,
        type_id: usize,
    },
    Struct {
        field_values: Vec<ValueRecord>,
        field_names: Vec<String>,
        type_id: usize,
    },
    Sequence {
        elements: Vec<ValueRecord>,
        is_slice: bool,
        type_id: usize,
    },
    Raw {
        r: String,
        type_id: usize,
    },
    None {
        type_id: usize,
    },
}

/// Mirrors `codetracer_trace_types::TraceLowLevelEvent`.
///
/// Uses serde's default externally-tagged enum representation, matching upstream.
#[derive(Debug, Clone, Serialize)]
enum TraceEvent {
    VariableName(String),
    Type(TypeRecord),
    Function(FunctionRecord),
    Step(StepRecord),
    Call(CallRecord),
    Return(ReturnRecord),
    Event(RecordEvent),
    // The Value variant mirrors upstream `codetracer_trace_types::TraceEvent`
    // for tag-discriminator completeness. The JS recorder doesn't emit standalone
    // Value events because every step bundles its values inline; the variant is
    // kept so a serde-deserialiser walking this enum sees the canonical tag layout.
    #[allow(dead_code)]
    Value(FullValueRecord),
    Assignment(codetracer_trace_types::AssignmentRecord),
    ThreadStart(u64),
    ThreadSwitch(u64),
    ThreadExit(u64),
    /// M25 correlation marker, buffered until replay.
    ///
    /// It is a first-class buffered event rather than a pre-rendered
    /// `Event(RecordEvent)` because the payload is no longer this
    /// recorder's to build: replay forwards the fields to the shared
    /// writer's `mark_correlation_by_id`, which constructs the
    /// `MarkerPayload` and indexes the marker into `corrmark.ns`.
    CorrelationMarker(CorrelationMarkerRecord),
    /// A declaration that this recording covers a distributed-trace span.
    SpanCoverage(SpanCoverageRecord),
}

/// A boundary crossing, normalised and ready to hand to the shared writer.
///
/// Every field is already-stringified UTF-8: the shared library never
/// calls back into the host to render a value, so the conversion has
/// happened on the JS side, before any writer lock is taken.
#[derive(Debug, Clone, Serialize)]
struct CorrelationMarkerRecord {
    /// The pairing domain both sides of the crossing name.
    boundary: String,
    /// Already normalised to `"send"` or `"recv"` (see `append_events`).
    direction: String,
    /// The correlation key; pairing is string equality on this.
    key_value: String,
    /// The shown value, or empty when the caller supplied none.
    show_value: String,
    /// The NAME the key was read under.
    key_text: String,
    /// The NAME the shown value's binding had on this side. Load-bearing:
    /// a cross-process origin chain resumes its walk on this name in the
    /// sending recording, so a marker that drops it is visible with its
    /// history unreachable.
    show_text: String,
    /// Optional human-readable description of the hop; empty when absent.
    description: String,
}

/// A span-coverage declaration, buffered until replay.
///
/// The ids stay in their hex rendering all the way to
/// `mark_span_coverage_hex`: the hex→bytes conversion lives in the shared
/// library so it has one implementation rather than one per recorder.
#[derive(Debug, Clone, Serialize)]
struct SpanCoverageRecord {
    trace_id_hex: String,
    span_id_hex: String,
    wall_time_unix_ns: u64,
    monotonic_time_ns: u64,
}

// Trace metadata previously serialised to `trace_metadata.json` is now
// embedded in `meta.dat` by the CTFS writer; the sidecar struct was
// retired with the v3 rollout.

// ── Type registry ───────────────────────────────────────────────────

/// Tracks registered types so we emit each TypeKind only once and reuse
/// the type_id for value records.
struct TypeRegistry {
    /// Maps TypeKind discriminant -> type_id (index into the type table).
    map: HashMap<u8, usize>,
    next_id: usize,
}

impl TypeRegistry {
    fn new() -> Self {
        TypeRegistry {
            map: HashMap::new(),
            next_id: 0,
        }
    }

    /// Get or register a type, returning (type_id, optional TraceEvent::Type to emit).
    fn get_or_register(&mut self, kind: TypeKind) -> (usize, Option<TraceEvent>) {
        let disc = kind as u8;
        if let Some(&id) = self.map.get(&disc) {
            (id, None)
        } else {
            let id = self.next_id;
            self.next_id += 1;
            self.map.insert(disc, id);
            let lang_type = match kind {
                TypeKind::Int => "number",
                TypeKind::Float => "number",
                TypeKind::String => "string",
                TypeKind::Bool => "boolean",
                TypeKind::Seq => "array",
                TypeKind::Struct => "object",
                TypeKind::FunctionKind => "function",
                TypeKind::Raw => "raw",
                TypeKind::None => "undefined",
                TypeKind::NonExpanded => NON_EXPANDED_LANG_TYPE,
            };
            let event = TraceEvent::Type(TypeRecord {
                kind,
                lang_type: lang_type.to_string(),
                specific_info: TypeSpecificInfo::None,
            });
            (id, Some(event))
        }
    }

    /// The type id `kind` is registered under, or `None` before it is.
    fn id_of(&self, kind: TypeKind) -> Option<usize> {
        self.map.get(&(kind as u8)).copied()
    }
}

/// Tracks registered variable names so we emit VariableName events and
/// map names to variable_id indices.
struct VariableNameRegistry {
    map: HashMap<String, usize>,
    next_id: usize,
}

impl VariableNameRegistry {
    fn new() -> Self {
        VariableNameRegistry {
            map: HashMap::new(),
            next_id: 0,
        }
    }

    /// Get or register a variable name, returning (variable_id, optional TraceEvent::VariableName to emit).
    fn get_or_register(&mut self, name: &str) -> (usize, Option<TraceEvent>) {
        if let Some(&id) = self.map.get(name) {
            (id, None)
        } else {
            let id = self.next_id;
            self.next_id += 1;
            self.map.insert(name.to_string(), id);
            (id, Some(TraceEvent::VariableName(name.to_string())))
        }
    }
}

fn assignment_rvalue_from_site(
    site: &ManifestSite,
    registry: &mut VariableNameRegistry,
    pending_events: &mut Vec<TraceEvent>,
) -> codetracer_trace_types::RValue {
    let mut variable_id_for = |name: &str| {
        let (id, var_event) = registry.get_or_register(name);
        if let Some(ve) = var_event {
            pending_events.push(ve);
        }
        codetracer_trace_types::VariableId(id)
    };

    match site.rvalue_kind.as_deref().unwrap_or("Compound") {
        "Literal" => codetracer_trace_types::RValue::Literal,
        "Simple" => site
            .rvalue_source
            .as_deref()
            .map(&mut variable_id_for)
            .map(codetracer_trace_types::RValue::Simple)
            .unwrap_or_else(|| codetracer_trace_types::RValue::Compound(Vec::new())),
        "FieldAccess" => match (site.rvalue_source.as_deref(), site.rvalue_field.as_ref()) {
            (Some(source), Some(field)) => codetracer_trace_types::RValue::FieldAccess {
                receiver: variable_id_for(source),
                field: field.clone(),
            },
            _ => codetracer_trace_types::RValue::Compound(Vec::new()),
        },
        "IndexAccess" => match (site.rvalue_source.as_deref(), site.rvalue_index) {
            (Some(source), Some(index)) => codetracer_trace_types::RValue::IndexAccess {
                receiver: variable_id_for(source),
                index,
            },
            _ => codetracer_trace_types::RValue::Compound(Vec::new()),
        },
        "FunctionReturn" => {
            // The JS runtime currently reports assignment writes as
            // `EVENT_ASSIGNMENT(site_id, target_value)` with no link to the
            // immediately preceding/underlying call event.  Call keys are
            // allocated inside the Nim trace writer when `register_call` is
            // replayed, so this native buffering layer cannot safely name the
            // call record whose return value flowed into this assignment.
            // Emitting `FunctionReturn { CallKey(0) }` is therefore actively
            // misleading: it points every call/new/tagged-template assignment
            // at the same synthetic call.  Until the runtime carries a stable
            // call-event identity through the assignment side channel, keep the
            // rvalue conservative and let the captured target Value event carry
            // the concrete result.
            codetracer_trace_types::RValue::Compound(Vec::new())
        }
        _ => site
            .rvalue_source
            .as_deref()
            .map(&mut variable_id_for)
            .map(|id| codetracer_trace_types::RValue::Compound(vec![id]))
            .unwrap_or_else(|| codetracer_trace_types::RValue::Compound(Vec::new())),
    }
}

#[cfg(test)]
mod assignment_rvalue_tests {
    use super::*;

    fn write_site(target: &str, rvalue_kind: &str) -> ManifestSite {
        ManifestSite {
            kind: "write".to_string(),
            path_index: 0,
            line: 1,
            col: 0,
            fn_id: None,
            target: Some(target.to_string()),
            rvalue_kind: Some(rvalue_kind.to_string()),
            rvalue_source: None,
            rvalue_field: None,
            rvalue_index: None,
            vars: Vec::new(),
        }
    }

    #[test]
    fn function_return_assignment_rvalue_does_not_fabricate_call_key_zero() {
        let site = write_site("result", "FunctionReturn");
        let mut registry = VariableNameRegistry::new();
        let mut pending_events = Vec::new();

        let rvalue = assignment_rvalue_from_site(&site, &mut registry, &mut pending_events);

        match rvalue {
            codetracer_trace_types::RValue::Compound(ids) => assert!(ids.is_empty()),
            codetracer_trace_types::RValue::FunctionReturn { call_key } => {
                panic!("function-return assignment used bogus call key {call_key:?}")
            }
            other => panic!("unexpected conservative function-return rvalue: {other:?}"),
        }
        assert!(pending_events.is_empty());
    }

    #[test]
    fn simple_assignment_rvalue_registers_source_variable() {
        let mut site = write_site("b", "Simple");
        site.rvalue_source = Some("a".to_string());
        let mut registry = VariableNameRegistry::new();
        let mut pending_events = Vec::new();

        let rvalue = assignment_rvalue_from_site(&site, &mut registry, &mut pending_events);

        match rvalue {
            codetracer_trace_types::RValue::Simple(codetracer_trace_types::VariableId(id)) => {
                assert_eq!(id, 0);
            }
            other => panic!("expected Simple rvalue for direct assignment, got {other:?}"),
        }
        assert_eq!(pending_events.len(), 1);
        match &pending_events[0] {
            TraceEvent::VariableName(name) => assert_eq!(name, "a"),
            other => panic!("expected source VariableName event, got {other:?}"),
        }
    }
}

// ── Recorder state ──────────────────────────────────────────────────

struct RecorderState {
    trace_dir: PathBuf,
    manifest: Manifest,
    events: Vec<TraceEvent>,
    program: String,
    /// Original command-line arguments.  Kept for diagnostic purposes;
    /// the trace itself ships argv through the CTFS `meta.dat` block.
    #[allow(dead_code)]
    args: Vec<String>,
    type_registry: TypeRegistry,
    var_name_registry: VariableNameRegistry,
    /// P2.6: when true, the writer is opted into column-aware step
    /// encoding at trace-flush time.  Defaults to true; gated by the
    /// `columnAware` field of the `startRecording` options object
    /// (which itself is wired through the runtime's
    /// `StartRecordingOptions.columnAware` flag and the CLI's
    /// `--column-aware` / `--no-column-aware` toggle).
    column_aware: bool,
    /// RS-M9: web-request spans opened through `span_open` / `span_close`,
    /// in open order.  Each carries marks into `events` rather than step
    /// ids; `write_binary_trace` resolves the marks against the writer's
    /// own `next_step_index()` while it replays the events.
    spans: Vec<PendingSpan>,
}

// Global handle counter.  A handle names a recording in this process's
// calls (`append_events`, `flush_and_stop`, ...); it is not the number of
// the recording's `trace-<n>` directory, which `create_trace_dir` picks.
static NEXT_HANDLE: AtomicU32 = AtomicU32::new(1);

// We use a simple global mutex-protected HashMap for handle management.
// This is fine for the expected usage pattern (one recorder per process).
fn recorder_map() -> &'static Mutex<HashMap<u32, RecorderState>> {
    use std::sync::OnceLock;
    static MAP: OnceLock<Mutex<HashMap<u32, RecorderState>>> = OnceLock::new();
    MAP.get_or_init(|| Mutex::new(HashMap::new()))
}

/// A JavaScript number as the addon decodes it from an `Int` or `Float`
/// encoded value.
#[derive(Debug, Clone, Copy, PartialEq)]
enum JsNumber {
    Int(i64),
    Float(f64),
}

/// Decode the payload of an `Int` or `Float` encoded value.
///
/// The runtimes send an `Int` only for a safe integer that is not `-0`
/// (`numberTypeKind()` in `packages/runtime/src/runtime.ts`), but this is the
/// last place a wrong payload can be caught, so it never invents a value:
///
/// - an `Int` whose payload is not a JSON integer within `i64` (a whole
///   number past 2^63, a fraction, `-0`) is decoded as the `Float` it is;
/// - a `Float` of negative zero arrives as the string `"-0"`, because
///   `JSON.stringify` writes `-0` as `0` (`stringifyBatchJson()` in the
///   runtime), so a string spelling a finite number is accepted;
/// - anything else is not a number, and the caller records it as `Raw`
///   rather than as a made-up `0`.
fn decode_js_number(kind: TypeKind, value: &serde_json::Value) -> Option<JsNumber> {
    if kind == TypeKind::Int {
        if let Some(i) = value.as_i64() {
            return Some(JsNumber::Int(i));
        }
    }
    let f = match value {
        serde_json::Value::Number(n) => n.as_f64(),
        serde_json::Value::String(s) => s.trim().parse::<f64>().ok(),
        _ => None,
    }?;
    f.is_finite().then_some(JsNumber::Float(f))
}

/// Convert an EncodedValue (from JS) to a ValueRecord (TraceLowLevelEvent-compatible).
fn encoded_to_value_record(
    ev: &EncodedValue,
    type_registry: &mut TypeRegistry,
    pending_events: &mut Vec<TraceEvent>,
) -> ValueRecord {
    let mut kind = TypeKind::from_str(&ev.type_kind);
    // Numbers are decoded before the type is registered: the payload decides
    // whether this is an `Int`, a `Float` or (not a number at all) `Raw`.
    let number = match kind {
        TypeKind::Int | TypeKind::Float => {
            let number = decode_js_number(kind, &ev.value);
            kind = match number {
                Some(JsNumber::Int(_)) => TypeKind::Int,
                Some(JsNumber::Float(_)) => TypeKind::Float,
                None => TypeKind::Raw,
            };
            number
        }
        _ => None,
    };
    let (type_id, type_event) = type_registry.get_or_register(kind);
    if let Some(te) = type_event {
        pending_events.push(te);
    }

    match kind {
        TypeKind::Int | TypeKind::Float => match number {
            Some(JsNumber::Int(i)) => ValueRecord::Int { i, type_id },
            // `f64`'s `Display` is the shortest text that parses back to the
            // same value, `-0` included, so `local_value_to_upstream`
            // recovers it exactly.
            Some(JsNumber::Float(f)) => ValueRecord::Float {
                f: f.to_string(),
                type_id,
            },
            // Not reached: a payload that is not a number set `kind` to
            // `Raw` above. Kept total so the addon cannot panic here.
            None => ValueRecord::Raw {
                r: ev.value.to_string(),
                type_id,
            },
        },
        TypeKind::Bool => {
            let b = ev.value.as_bool().unwrap_or(false);
            ValueRecord::Bool { b, type_id }
        }
        TypeKind::String => {
            let text = ev.value.as_str().unwrap_or("").to_string();
            ValueRecord::String { text, type_id }
        }
        TypeKind::Seq => {
            let elements = if let Some(arr) = ev.value.as_array() {
                arr.iter()
                    .map(|item| {
                        // Each item in a sequence should have typeKind + value
                        if let Some(obj) = item.as_object() {
                            let inner_kind = obj
                                .get("typeKind")
                                .and_then(|v| v.as_str())
                                .unwrap_or("Raw");
                            let inner_value =
                                obj.get("value").cloned().unwrap_or(serde_json::Value::Null);
                            let inner_ev = EncodedValue {
                                value: inner_value,
                                type_kind: inner_kind.to_string(),
                            };
                            encoded_to_value_record(&inner_ev, type_registry, pending_events)
                        } else {
                            // Bare value - treat as raw
                            let (raw_tid, raw_te) = type_registry.get_or_register(TypeKind::Raw);
                            if let Some(te) = raw_te {
                                pending_events.push(te);
                            }
                            ValueRecord::Raw {
                                r: item.to_string(),
                                type_id: raw_tid,
                            }
                        }
                    })
                    .collect()
            } else {
                vec![]
            };
            ValueRecord::Sequence {
                elements,
                is_slice: false,
                type_id,
            }
        }
        TypeKind::Struct => {
            let mut field_values: Vec<ValueRecord> = Vec::new();
            let mut field_names: Vec<String> = Vec::new();
            if let Some(obj) = ev.value.as_object() {
                if let Some(fields) = obj.get("fields").and_then(|f| f.as_array()) {
                    for field in fields {
                        if let Some(field_obj) = field.as_object() {
                            let name = field_obj
                                .get("name")
                                .and_then(|n| n.as_str())
                                .unwrap_or("")
                                .to_string();
                            let value = match field_obj.get("value") {
                                Some(v) => v,
                                None => continue,
                            };
                            // For nested structs/sequences, the value contains
                            // {typeKind, value} structure; for simple types it's
                            // just a plain JSON value.
                            let record = if let Some(inner_obj) = value.as_object() {
                                if inner_obj.contains_key("typeKind") {
                                    // It's a nested encoded value
                                    let nested_ev = EncodedValue {
                                        value: inner_obj
                                            .get("value")
                                            .cloned()
                                            .unwrap_or(serde_json::Value::Null),
                                        type_kind: inner_obj
                                            .get("typeKind")
                                            .and_then(|v| v.as_str())
                                            .unwrap_or("Raw")
                                            .to_string(),
                                    };
                                    encoded_to_value_record(
                                        &nested_ev,
                                        type_registry,
                                        pending_events,
                                    )
                                } else {
                                    // Regular object value -- serialize as raw
                                    let (raw_tid, raw_te) =
                                        type_registry.get_or_register(TypeKind::Raw);
                                    if let Some(te) = raw_te {
                                        pending_events.push(te);
                                    }
                                    ValueRecord::Raw {
                                        r: value.to_string(),
                                        type_id: raw_tid,
                                    }
                                }
                            } else {
                                let inner_kind = field_obj
                                    .get("typeKind")
                                    .and_then(|v| v.as_str())
                                    .unwrap_or("Raw");
                                let field_ev = EncodedValue {
                                    value: value.clone(),
                                    type_kind: inner_kind.to_string(),
                                };
                                encoded_to_value_record(&field_ev, type_registry, pending_events)
                            };
                            field_names.push(name);
                            field_values.push(record);
                        }
                    }
                }
            }
            ValueRecord::Struct {
                field_values,
                field_names,
                type_id,
            }
        }
        // A function is recorded by its name.  The trace format has no
        // function value, so it is `Raw` text; its `type_id`, the declared
        // `function` type, is what `local_value_to_upstream` records it as.
        TypeKind::FunctionKind => {
            let text = match &ev.value {
                serde_json::Value::String(s) => s.clone(),
                other => other.to_string(),
            };
            ValueRecord::Raw { r: text, type_id }
        }
        TypeKind::None => ValueRecord::None { type_id },
        // A value the runtime did not encode keeps its marker text
        // (`[budget]`); its `type_id`, the non-expanded type, is what
        // `local_value_to_upstream` records it as.
        TypeKind::Raw | TypeKind::NonExpanded => {
            let r = match &ev.value {
                serde_json::Value::String(s) => s.clone(),
                serde_json::Value::Null => "<null>".to_string(),
                other => other.to_string(),
            };
            ValueRecord::Raw { r, type_id }
        }
    }
}

// ── N-API exports ───────────────────────────────────────────────────

#[napi]
pub fn version() -> String {
    env!("CARGO_PKG_VERSION").to_string()
}

/// The state a recording starts from: the manifest's paths, the
/// pre-registered types and the manifest's functions, ahead of any event
/// the program reports.
fn new_recorder_state(
    trace_dir: PathBuf,
    manifest: Manifest,
    program: String,
    args: Vec<String>,
    column_aware: bool,
) -> RecorderState {
    let mut type_registry = TypeRegistry::new();
    let var_name_registry = VariableNameRegistry::new();

    // Pre-register types and functions as initial events.  The manifest's
    // paths are not events: `write_binary_trace` registers every one of
    // them, with its line table, before it replays anything.
    let mut events: Vec<TraceEvent> = Vec::new();

    // Register types that functions may reference — emit Type events
    // before Function events so the db-backend has them available.
    // We pre-register a few common types.
    for kind in [
        TypeKind::None,
        TypeKind::Int,
        TypeKind::Float,
        TypeKind::String,
        TypeKind::Bool,
        TypeKind::Raw,
        TypeKind::Seq,
        TypeKind::Struct,
        TypeKind::FunctionKind,
    ] {
        let (_id, type_event) = type_registry.get_or_register(kind);
        if let Some(te) = type_event {
            events.push(te);
        }
    }

    for f in &manifest.functions {
        events.push(TraceEvent::Function(FunctionRecord {
            path_id: f.path_index,
            line: f.line as i64,
            name: f.name.clone(),
        }));
    }

    RecorderState {
        trace_dir,
        manifest,
        events,
        program,
        args,
        type_registry,
        var_name_registry,
        column_aware,
        spans: Vec::new(),
    }
}

/// Create the directory a new recording is written to, `<out_dir>/trace-<n>`,
/// numbered one past the highest `trace-<n>` already in `out_dir`.
///
/// Each recording has a directory of its own (the README's
/// `<out-dir>/trace-<N>/`): one that reused an earlier recording's
/// directory would write its container over the earlier one.  The number
/// cannot be the recorder handle, which counts only this process's
/// recordings: every `record` run is a new process, whose first handle is 1.
/// Numbering past the highest entry, not into the first gap, keeps the
/// numbers in the order the recordings were made when an earlier one has
/// been deleted.  `create_dir` fails when the name is taken (an atomic
/// `mkdir`: https://doc.rust-lang.org/std/fs/fn.create_dir.html,
/// https://pubs.opengroup.org/onlinepubs/9799919799/functions/mkdir.html),
/// so two recorders that start at once in the same output directory each
/// claim a number of their own.
fn create_trace_dir(out_dir: &Path) -> std::io::Result<PathBuf> {
    fs::create_dir_all(out_dir)
        .map_err(|e| io_context(e, "cannot create the output directory", out_dir))?;
    // An empty `out_dir` is the working directory, where `join` below puts
    // the trace directory, so that is the directory to look in.
    let listed = if out_dir.as_os_str().is_empty() {
        Path::new(".")
    } else {
        out_dir
    };
    // The scan only picks where the search starts. A listing that fails (an
    // output directory the recorder may write into but not list, such as a
    // drop box) or ends early at an entry it cannot read (std stops a
    // listing at its first error) starts it lower, never at a taken name:
    // `create_dir` below never takes a name that exists, and moves on.
    let mut names = Vec::new();
    if let Ok(entries) = fs::read_dir(listed) {
        for entry in entries {
            match entry {
                Ok(entry) => names.push(entry.file_name()),
                Err(_) => break,
            }
        }
    }
    let mut n = highest_trace_number(&names);
    loop {
        n = n.checked_add(1).ok_or_else(|| {
            std::io::Error::other(format!(
                "no trace-<n> number is left above the highest in {}",
                out_dir.display()
            ))
        })?;
        let trace_dir = out_dir.join(format!("trace-{n}"));
        match fs::create_dir(&trace_dir) {
            Ok(()) => return Ok(trace_dir),
            // Another recorder claimed this number after the scan, or the
            // scan did not see it.
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(io_context(e, "cannot create", &trace_dir)),
        }
    }
}

/// The highest `n` among `names` of the form `trace-<n>`, directories and
/// files alike (either takes the name), or 0 when there is none.
fn highest_trace_number(names: &[std::ffi::OsString]) -> u64 {
    names
        .iter()
        .filter_map(|name| {
            name.to_str()
                .and_then(|name| name.strip_prefix("trace-"))
                .and_then(|number| number.parse::<u64>().ok())
        })
        .max()
        .unwrap_or(0)
}

/// `e`, of the same kind, with what failed and where in front of its message.
fn io_context(e: std::io::Error, failed: &str, path: &Path) -> std::io::Error {
    std::io::Error::new(e.kind(), format!("{failed} {}: {e}", path.display()))
}

#[napi]
pub fn start_recording(opts: JsObject) -> Result<u32> {
    // Extract fields from the options object
    let out_dir: String = opts
        .get_named_property::<napi::JsString>("outDir")?
        .into_utf8()?
        .as_str()?
        .to_string();
    let program: String = opts
        .get_named_property::<napi::JsString>("program")?
        .into_utf8()?
        .as_str()?
        .to_string();

    let args_obj: napi::JsObject = opts.get_named_property("args")?;
    let args_len = args_obj.get_array_length().unwrap_or(0);
    let mut args: Vec<String> = Vec::with_capacity(args_len as usize);
    for i in 0..args_len {
        let val: napi::JsString = args_obj.get_element(i)?;
        args.push(val.into_utf8()?.as_str()?.to_string());
    }

    let manifest_json: String = opts
        .get_named_property::<napi::JsString>("manifestJson")?
        .into_utf8()?
        .as_str()?
        .to_string();
    // The recorder writes only the CTFS `.ct` container — there is
    // no `format` parameter on the addon's `startRecording` call.

    // P2.6: column-aware opt-in.  Defaults to `true` per the milestone
    // spec.  The TypeScript runtime (`StartRecordingOptions`) passes
    // the resolved boolean unconditionally, but JS callers that bypass
    // the runtime (custom integrations) can omit the field — we
    // honour the spec default in that case.
    let column_aware: bool = opts
        .get_named_property::<napi::JsUnknown>("columnAware")
        .ok()
        .and_then(|v| v.coerce_to_bool().ok())
        .map(|b| b.get_value().unwrap_or(true))
        .unwrap_or(true);

    // Parse manifest
    let manifest: Manifest = serde_json::from_str(&manifest_json).map_err(|e| {
        Error::new(
            Status::InvalidArg,
            format!("Failed to parse manifest JSON: {e}"),
        )
    })?;

    // Allocate a handle
    let handle = NEXT_HANDLE.fetch_add(1, Ordering::SeqCst);

    // Create this recording's own trace directory
    let trace_dir = create_trace_dir(Path::new(&out_dir)).map_err(|e| {
        Error::new(
            Status::GenericFailure,
            format!("Failed to create a trace directory in {out_dir}: {e}"),
        )
    })?;

    let state = new_recorder_state(trace_dir, manifest, program, args, column_aware);

    recorder_map()
        .lock()
        .map_err(|e| Error::new(Status::GenericFailure, format!("Lock poisoned: {e}")))?
        .insert(handle, state);

    Ok(handle)
}

/// Current wall clock in UNIX epoch nanoseconds.
///
/// Taken on the Rust side rather than passed in from JS: `Date.now()` is
/// millisecond-resolution and `performance.now()` is not epoch-based, so a
/// caller-supplied "nanosecond" timestamp would be a fiction the panel then
/// renders as fact.
fn wall_clock_ns() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos() as u64)
        .unwrap_or(0)
}

/// RS-M9: open a span at the current position of the buffered event stream.
///
/// The caller (the runner's `__ct.webRequestStart`, or the runtime package's
/// equivalent) MUST have flushed its event buffer immediately before calling
/// this, so `state.events.len()` really is "everything recorded so far".
///
/// `metadata_json` is a `[[key, value], ...]` array — see
/// [`spans::parse_metadata`] for why it is not an object.  Returns the new
/// span's id, which the caller passes back to [`span_close`].
#[napi]
pub fn span_open(
    handle: u32,
    span_type: String,
    label: String,
    metadata_json: String,
) -> Result<u32> {
    let mut map = recorder_map()
        .lock()
        .map_err(|e| Error::new(Status::GenericFailure, format!("Lock poisoned: {e}")))?;
    let state = map.get_mut(&handle).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            format!("Invalid recorder handle: {handle}"),
        )
    })?;

    // 1-based and monotonic within the container, per the record model.
    let span_id = state.spans.len() as u64 + 1;
    let start_event_index = state.events.len();
    state.spans.push(PendingSpan {
        span_id,
        span_type,
        label,
        start_wall_ns: wall_clock_ns(),
        end_wall_ns: 0,
        status: spans::status_from_u32(0),
        open_metadata: parse_metadata(&metadata_json),
        close_metadata: Vec::new(),
        start_event_index,
        end_event_index: None,
    });
    Ok(span_id as u32)
}

/// RS-M9: settle a span opened by [`span_open`].
///
/// As with `span_open`, the caller must flush its event buffer first.  Closing
/// an unknown or already-closed span is a no-op rather than an error: a
/// middleware that double-settles (e.g. both `res.end` and a `finish`
/// fallback fired) must not take down the recording.
#[napi]
pub fn span_close(handle: u32, span_id: u32, status: u32, metadata_json: String) -> Result<()> {
    let mut map = recorder_map()
        .lock()
        .map_err(|e| Error::new(Status::GenericFailure, format!("Lock poisoned: {e}")))?;
    let state = map.get_mut(&handle).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            format!("Invalid recorder handle: {handle}"),
        )
    })?;

    let end_event_index = state.events.len();
    let Some(span) = state
        .spans
        .iter_mut()
        .find(|s| s.span_id == u64::from(span_id))
    else {
        return Ok(());
    };
    if span.end_event_index.is_some() {
        return Ok(());
    }
    span.end_event_index = Some(end_event_index);
    span.end_wall_ns = wall_clock_ns();
    span.status = spans::status_from_u32(status);
    span.close_metadata = parse_metadata(&metadata_json);
    Ok(())
}

/// Decode a recorded container's span stream to JSON through the canonical
/// Nim reader (`initSpanStreamReader`), the same decoder `ct print -f http`
/// uses.
///
/// Exposed so the recorder's own tests can assert on what it wrote without a
/// second, drifting decoder implementation.  `settled` applies
/// last-record-wins per span id and sorts by span id (what a panel displays);
/// `false` returns every record in append order, open records included.
#[napi]
pub fn read_span_stream(container_path: String, settled: bool) -> Result<String> {
    codetracer_trace_writer_nim::read_span_stream_json(Path::new(&container_path), settled)
        .map_err(|e| Error::new(Status::GenericFailure, format!("{e}")))
}

#[napi]
pub fn append_events(
    handle: u32,
    event_kinds: napi::bindgen_prelude::Uint8Array,
    ids: napi::bindgen_prelude::Uint32Array,
    values_json: String,
    writes_json: Option<String>,
    markers_json: Option<String>,
) -> Result<()> {
    let mut map = recorder_map()
        .lock()
        .map_err(|e| Error::new(Status::GenericFailure, format!("Lock poisoned: {e}")))?;

    let state = map.get_mut(&handle).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            format!("Invalid recorder handle: {handle}"),
        )
    })?;

    // Parse values JSON — an array of ValueEntry objects
    let value_entries: Vec<ValueEntry> = if values_json.is_empty() || values_json == "[]" {
        vec![]
    } else {
        serde_json::from_str(&values_json).unwrap_or_default()
    };

    // Parse writes JSON — an array of WriteEntryInput objects
    let write_entries: Vec<WriteEntryInput> = match &writes_json {
        Some(json) if !json.is_empty() && json != "[]" => {
            serde_json::from_str(json).unwrap_or_default()
        }
        _ => vec![],
    };

    // Build a lookup: event_index -> ValueEntry for quick access
    let mut value_map: HashMap<usize, &ValueEntry> = HashMap::new();
    for entry in &value_entries {
        value_map.insert(entry.event_index, entry);
    }

    // Build a lookup: event_index -> WriteEntryInput for quick access
    let mut write_map: HashMap<usize, &WriteEntryInput> = HashMap::new();
    for entry in &write_entries {
        write_map.insert(entry.event_index, entry);
    }

    // Parse markers JSON — an array of MarkerEntryInput objects.
    //
    // Unlike the value / write side channels above this reports a parse
    // failure instead of defaulting to an empty batch: a marker is a
    // deliberate declaration by user code, and dropping the whole batch
    // in silence is exactly the "invisible rather than broken" failure
    // the shared marker API exists to prevent.
    let marker_entries: Vec<MarkerEntryInput> = match &markers_json {
        Some(json) if !json.is_empty() && json != "[]" => match serde_json::from_str(json) {
            Ok(entries) => entries,
            Err(err) => {
                eprintln!(
                    "[codetracer-js-recorder] could not decode the correlation-marker \
                     side channel ({err}); {} bytes of markers were dropped from this batch",
                    json.len(),
                );
                vec![]
            }
        },
        _ => vec![],
    };
    let mut marker_map: HashMap<usize, &MarkerEntryInput> = HashMap::new();
    for entry in &marker_entries {
        marker_map.insert(entry.event_index(), entry);
    }

    let kinds = event_kinds.as_ref();
    let id_vals = ids.as_ref();
    let len = kinds.len().min(id_vals.len());

    for i in 0..len {
        let kind = kinds[i];
        let id = id_vals[i] as usize;

        match kind {
            // step
            0 => {
                // Cloned rather than borrowed: emitting the step's
                // captured locals below mutates the variable-name and
                // type registries, which live in the same `state`.
                let Some(site) = state.manifest.sites.get(id).cloned() else {
                    continue;
                };

                // P2.2: forward the SWC byte offset (0-based) to the
                // step record.  The column-aware writer pass below
                // converts the offset to a 1-based column when it
                // emits the canonical `DeltaColumn` event (tag 0x07).
                // The manifest's `col` is `0` when the site predates
                // P2 — we surface that as `None` to preserve the
                // line-only step shape downstream readers expect from
                // pre-P2 traces.
                let column = if state.column_aware {
                    Some(site.col as i64)
                } else {
                    None
                };
                state.events.push(TraceEvent::Step(StepRecord {
                    path_id: site.path_index,
                    line: site.line as i64,
                    column,
                }));

                // M37: emit one `Value` event per local visible at this
                // step, so the trace is point-in-time queryable — asking
                // "what is in scope on this line" no longer requires
                // replaying every assignment in the frame.  The names
                // come from the manifest and the values from the runtime
                // side channel; they are zipped positionally, and `zip`
                // stops at the shorter of the two so a manifest/runtime
                // version skew truncates rather than misattributing a
                // value to the wrong name.
                //
                // These are pushed AFTER the Step so the CTFS writer
                // attributes them to it — `register_step` resets the
                // current step's value list on every call.
                if site.vars.is_empty() {
                    continue;
                }
                let Some(locals) = value_map.get(&i).and_then(|e| e.locals.as_ref()) else {
                    continue;
                };

                let mut pending_events: Vec<TraceEvent> = Vec::new();
                let mut values: Vec<FullValueRecord> = Vec::with_capacity(locals.len());
                for (name, encoded) in site.vars.iter().zip(locals.iter()) {
                    let (variable_id, var_event) = state.var_name_registry.get_or_register(name);
                    if let Some(ve) = var_event {
                        pending_events.push(ve);
                    }
                    let value = encoded_to_value_record(
                        encoded,
                        &mut state.type_registry,
                        &mut pending_events,
                    );
                    values.push(FullValueRecord { variable_id, value });
                }
                state.events.extend(pending_events);
                for value in values {
                    state.events.push(TraceEvent::Value(value));
                }
            }
            // enter (call)
            1 => {
                let mut pending_events: Vec<TraceEvent> = Vec::new();
                let args = if let Some(entry) = value_map.get(&i) {
                    if let Some(ref encoded_args) = entry.args {
                        // Get parameter names from manifest
                        let param_names = state
                            .manifest
                            .functions
                            .get(id)
                            .map(|f| &f.params)
                            .cloned()
                            .unwrap_or_default();

                        encoded_args
                            .iter()
                            .enumerate()
                            .map(|(j, ev)| {
                                let name = param_names
                                    .get(j)
                                    .cloned()
                                    .unwrap_or_else(|| format!("_param{j}"));
                                let (var_id, var_event) =
                                    state.var_name_registry.get_or_register(&name);
                                if let Some(ve) = var_event {
                                    pending_events.push(ve);
                                }
                                let value = encoded_to_value_record(
                                    ev,
                                    &mut state.type_registry,
                                    &mut pending_events,
                                );
                                FullValueRecord {
                                    variable_id: var_id,
                                    value,
                                }
                            })
                            .collect()
                    } else {
                        vec![]
                    }
                } else {
                    vec![]
                };

                // Emit any pending type/variable-name events before the Call event
                state.events.extend(pending_events);

                // Anchor the call entry on the function's DEFINITION line.
                //
                // The trace-format `entryStep` convention (see
                // `codetracer-trace-format-nim`, MultiStreamTraceWriter.registerCall)
                // is the NEXT-STEP semantic: `entryStep` is `w.stepCount` at the
                // moment of `registerCall`, i.e. the index of the first step the
                // writer emits AFTER the call opens.  `registerReturn` then
                // applies a LEAF CLAMP: a callee that emitted no body step at all
                // (`stepCount == entryStep`) has its `entryStep` clamped back to
                // the step flushed just BEFORE the call, so the call entry still
                // surfaces.  ct-print resolves whichever index results back to a
                // source line to populate the call record's `entry_step`.
                //
                // (An earlier version of this comment said the convention "records
                // a call entry at `stepCount - 1`".  That describes only the leaf
                // clamp, and the mistake propagated into the db-backend's flow
                // documentation before being corrected on 2026-09-11.)
                //
                // The SWC instrumenter emits `__ct.step(callSite)` at the *call
                // site* and only emits the callee's first body step AFTER
                // `__ct.enter`.  Without an intervening step, the call entry would
                // therefore anchor on the caller's line, not the callee's
                // definition — the same defect previously seen in the Python
                // recorder.  Downstream consumers (e.g. function-level incremental
                // rebuild) expect the call's recorded line to be the function
                // DEFINITION line, matching the Ruby recorder, whose `:call`
                // tracepoint fires at the method-definition line and emits
                // `register_step(def_line)` immediately before `register_call`
                // (see codetracer-ruby-recorder ext/native_tracer/src/lib.rs).
                //
                // Mirror that contract here: emit a Step at the callee's
                // definition line/col right before the Call so `entryStep`
                // resolves to the definition line for every callee, including
                // leaf functions with no further body steps.
                if let Some(func) = state.manifest.functions.get(id) {
                    let column = if state.column_aware {
                        Some(func.col as i64)
                    } else {
                        None
                    };
                    state.events.push(TraceEvent::Step(StepRecord {
                        path_id: func.path_index,
                        line: func.line as i64,
                        column,
                    }));
                }

                state.events.push(TraceEvent::Call(CallRecord {
                    function_id: id,
                    args,
                }));
            }
            // ret (return)
            2 => {
                let mut pending_events: Vec<TraceEvent> = Vec::new();
                let return_value = if let Some(entry) = value_map.get(&i) {
                    if let Some(rv) = &entry.return_value {
                        encoded_to_value_record(rv, &mut state.type_registry, &mut pending_events)
                    } else {
                        let (none_tid, none_te) =
                            state.type_registry.get_or_register(TypeKind::None);
                        if let Some(te) = none_te {
                            pending_events.push(te);
                        }
                        ValueRecord::None { type_id: none_tid }
                    }
                } else {
                    let (none_tid, none_te) = state.type_registry.get_or_register(TypeKind::None);
                    if let Some(te) = none_te {
                        pending_events.push(te);
                    }
                    ValueRecord::None { type_id: none_tid }
                };

                state.events.extend(pending_events);
                state
                    .events
                    .push(TraceEvent::Return(ReturnRecord { return_value }));
            }
            // write (console output) -> Event(RecordEvent)
            3 => {
                if let Some(write_entry) = write_map.get(&i) {
                    // Map JS console-write kinds to EventLogKind.  stdout-style
                    // sinks (`console.log`, `console.info` — tagged "stdout"
                    // by io-capture.ts) become `Write`; stderr-style sinks
                    // (`console.warn`, `console.error` — tagged "stderr")
                    // become `WriteStderr`.
                    let kind = match write_entry.kind.as_str() {
                        "stderr" | "warn" | "error" => EventLogKind::WriteStderr,
                        _ => EventLogKind::Write,
                    };
                    state.events.push(TraceEvent::Event(RecordEvent {
                        kind,
                        metadata: write_entry.kind.clone(),
                        content: write_entry.content.clone(),
                    }));
                }
            }
            // thread_start (new async context)
            4 => {
                state.events.push(TraceEvent::ThreadStart(id as u64));
            }
            // thread_switch (execution moved to a different async context)
            5 => {
                state.events.push(TraceEvent::ThreadSwitch(id as u64));
            }
            // thread_exit (async context completed)
            6 => {
                state.events.push(TraceEvent::ThreadExit(id as u64));
            }
            // assignment write site
            7 => {
                let Some(site) = state.manifest.sites.get(id).cloned() else {
                    continue;
                };
                if site.kind != "write" {
                    continue;
                }
                let Some(target) = site.target.as_deref() else {
                    continue;
                };

                let mut pending_events: Vec<TraceEvent> = Vec::new();
                let (target_id, var_event) = state.var_name_registry.get_or_register(target);
                if let Some(ve) = var_event {
                    pending_events.push(ve);
                }

                let value = value_map
                    .get(&i)
                    .and_then(|entry| entry.assignment_value.as_ref())
                    .map(|encoded| {
                        encoded_to_value_record(
                            encoded,
                            &mut state.type_registry,
                            &mut pending_events,
                        )
                    });

                let rvalue = assignment_rvalue_from_site(
                    &site,
                    &mut state.var_name_registry,
                    &mut pending_events,
                );

                state.events.extend(pending_events);
                if let Some(value) = value {
                    state.events.push(TraceEvent::Value(FullValueRecord {
                        variable_id: target_id,
                        value,
                    }));
                }
                state.events.push(TraceEvent::Assignment(
                    codetracer_trace_types::AssignmentRecord {
                        to: codetracer_trace_types::VariableId(target_id),
                        pass_by: codetracer_trace_types::PassBy::Value,
                        from: rvalue,
                    },
                ));
            }
            // M25 marker slot — a correlation marker or a span-coverage
            // declaration, buffered for the shared writer to lower at
            // replay.  Nothing here constructs a payload: that moved into
            // the CTFS writer library so the ~20 recorders cannot drift
            // (every recorder writes markers through that one API).
            8 => {
                let Some(marker) = marker_map.get(&i) else {
                    continue;
                };
                match marker {
                    MarkerEntryInput::Correlation {
                        direction,
                        boundary,
                        key,
                        payload,
                        show_text,
                        ..
                    } => {
                        // Normalise the direction to the two tokens the
                        // db-backend's `MarkerDirection` deserialises.
                        // Anything else would decode to `None` and silently
                        // vanish from the pair index, so we default to
                        // "send" rather than writing an unpairable marker.
                        // The shared writer normalises identically, so this
                        // is belt-and-braces rather than a second policy.
                        let direction = match direction.as_str() {
                            "recv" | "receive" => "recv",
                            _ => "send",
                        };
                        state
                            .events
                            .push(TraceEvent::CorrelationMarker(CorrelationMarkerRecord {
                                boundary: boundary.clone(),
                                direction: direction.to_string(),
                                key_value: key.clone(),
                                show_value: payload.clone().unwrap_or_default(),
                                key_text: "key".to_string(),
                                // The name the shown value's binding had on
                                // this side.  The shared writer would
                                // substitute the literal "show" for an empty
                                // string; passing the real binding name is
                                // why `show_text` exists as a parameter at
                                // all (the binding name is what the reader shows).
                                show_text: show_text.clone().unwrap_or_default(),
                                description: String::new(),
                            }));
                    }
                    MarkerEntryInput::SpanCoverage {
                        trace_id,
                        span_id,
                        wall_time_unix_ns,
                        monotonic_time_ns,
                        ..
                    } => {
                        state
                            .events
                            .push(TraceEvent::SpanCoverage(SpanCoverageRecord {
                                trace_id_hex: trace_id.clone(),
                                span_id_hex: span_id.clone(),
                                wall_time_unix_ns: parse_nanos("wallTimeUnixNs", wall_time_unix_ns),
                                monotonic_time_ns: parse_nanos(
                                    "monotonicTimeNs",
                                    monotonic_time_ns,
                                ),
                            }));
                    }
                }
            }
            _ => {
                // Unknown event kind — skip
            }
        }
    }

    Ok(())
}

// ── Nim trace writer integration ────────────────────────────────────
//
// These helpers convert the JS recorder's local mirror types to the
// upstream `codetracer_trace_types` types consumed by `NimTraceWriter`.

/// Map the local `TypeKind` discriminant to the upstream `codetracer_trace_types::TypeKind`.
///
/// The local enum uses explicit `repr(u8)` discriminants that were intended
/// to match upstream, but some values diverge (Bool, Raw, FunctionKind, None).
/// This function maps by *semantic meaning*, not by numeric value.
fn local_type_kind_to_upstream(k: TypeKind) -> codetracer_trace_types::TypeKind {
    match k {
        TypeKind::Seq => codetracer_trace_types::TypeKind::Seq,
        TypeKind::Struct => codetracer_trace_types::TypeKind::Struct,
        TypeKind::Int => codetracer_trace_types::TypeKind::Int,
        TypeKind::Float => codetracer_trace_types::TypeKind::Float,
        TypeKind::String => codetracer_trace_types::TypeKind::String,
        TypeKind::Bool => codetracer_trace_types::TypeKind::Bool,
        TypeKind::Raw => codetracer_trace_types::TypeKind::Raw,
        TypeKind::FunctionKind => codetracer_trace_types::TypeKind::FunctionKind,
        TypeKind::None => codetracer_trace_types::TypeKind::None,
        TypeKind::NonExpanded => codetracer_trace_types::TypeKind::NonExpanded,
    }
}

/// Convert a local `ValueRecord` to an upstream `codetracer_trace_types::ValueRecord`,
/// using the `NimTraceWriter` to allocate type IDs on the fly.
///
/// `types` is the registry the local value's `type_id` comes from: `Raw` is
/// the one local variant more than one kind is recorded as, and only its
/// `type_id` tells which.
fn local_value_to_upstream(
    local: &ValueRecord,
    types: &TypeRegistry,
    writer: &mut NimTraceWriter,
) -> codetracer_trace_types::ValueRecord {
    match local {
        ValueRecord::Int { i, type_id: _ } => {
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::Int, "number");
            codetracer_trace_types::ValueRecord::Int {
                i: *i,
                type_id: tid,
            }
        }
        ValueRecord::Float { f, type_id: _ } => {
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::Float, "number");
            // Parse back to f64 — the local type stores the float as a String
            let fval = f.parse::<f64>().unwrap_or(0.0);
            codetracer_trace_types::ValueRecord::Float {
                f: fval,
                type_id: tid,
            }
        }
        ValueRecord::Bool { b, type_id: _ } => {
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::Bool, "boolean");
            codetracer_trace_types::ValueRecord::Bool {
                b: *b,
                type_id: tid,
            }
        }
        ValueRecord::String { text, type_id: _ } => {
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::String, "string");
            codetracer_trace_types::ValueRecord::String {
                text: text.clone(),
                type_id: tid,
            }
        }
        ValueRecord::Struct {
            field_values: _,
            field_names: _,
            type_id: _,
        } => {
            // The Nim C library does not yet export CBOR-based compound value
            // registration functions (trace_writer_register_*_cbor). Until
            // those are available, we flatten compound types to a Raw string
            // representation. This loses structural detail but is safe and
            // matches the `_raw` FFI path.
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::Struct, "object");
            codetracer_trace_types::ValueRecord::Raw {
                r: "{...}".to_string(),
                type_id: tid,
            }
        }
        ValueRecord::Sequence {
            elements: _,
            is_slice: _,
            type_id: _,
        } => {
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::Seq, "array");
            codetracer_trace_types::ValueRecord::Raw {
                r: "[...]".to_string(),
                type_id: tid,
            }
        }
        ValueRecord::Raw { r, type_id } => {
            // A function is `Raw` text like a value the addon does not
            // model (`encoded_to_value_record`), but it keeps the `function`
            // type the recording declares (`new_recorder_state`).
            let tid = if types.id_of(TypeKind::FunctionKind) == Some(*type_id) {
                writer.ensure_type_id(codetracer_trace_types::TypeKind::FunctionKind, "function")
            } else if types.id_of(TypeKind::NonExpanded) == Some(*type_id) {
                writer.ensure_type_id(
                    codetracer_trace_types::TypeKind::NonExpanded,
                    NON_EXPANDED_LANG_TYPE,
                )
            } else {
                writer.ensure_type_id(codetracer_trace_types::TypeKind::Raw, "raw")
            };
            codetracer_trace_types::ValueRecord::Raw {
                r: r.clone(),
                type_id: tid,
            }
        }
        ValueRecord::None { type_id: _ } => {
            let tid = writer.ensure_type_id(codetracer_trace_types::TypeKind::None, "undefined");
            codetracer_trace_types::ValueRecord::None { type_id: tid }
        }
    }
}

/// Replay the collected `TraceEvent` list through a `NimTraceWriter` to
/// produce a CTFS multi-stream `.ct` container in the given output
/// directory.
///
/// This writes three stream files (metadata, events, paths) plus the
/// final `.ct` container via `writer.close()`.  The writer is hard-pinned
/// to `NimTraceFormat::Binary` (the underlying Nim writer treats this as
/// CTFS — see `codetracer_trace_writer_nim/src/lib.rs:297`).  The
/// recorder writes only the CTFS container — there is no JSON output
/// dispatch.
///
/// Returns the set of `manifest.extra_files` keys that were successfully
/// migrated into the canonical CTFS `srcviews.dat` stream (P6.2 →
/// canonical migration).  Callers MUST skip materialising these keys
/// under `<trace>/files/` so the sidecar and the srcviews record don't
/// fight over the same content.  Other `extra_files` entries (anything
/// not part of the autoformat pair) remain caller-owned and still need
/// to be written to `<trace>/files/`.
/// The `(path, line)` of the recording's first step or call — the entry
/// point handed to the writer's `start()`.  `None` when the recording holds
/// neither.
fn recording_entry_point(state: &RecorderState) -> Option<(PathBuf, i64)> {
    state.events.iter().find_map(|event| match event {
        TraceEvent::Step(sr) => Some((manifest_path(state, sr.path_id), sr.line)),
        TraceEvent::Call(cr) => Some(match state.manifest.functions.get(cr.function_id) {
            Some(f) => (manifest_path(state, f.path_index), f.line as i64),
            None => (PathBuf::from(UNKNOWN_PATH), 0),
        }),
        _ => None,
    })
}

/// The path recorded for a site, function or call whose path the manifest
/// does not hold.
const UNKNOWN_PATH: &str = "<unknown>";

/// The path the manifest gives `index`, or [`UNKNOWN_PATH`].
fn manifest_path(state: &RecorderState, index: usize) -> PathBuf {
    state
        .manifest
        .paths
        .get(index)
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(UNKNOWN_PATH))
}

/// Whether the replay will name [`UNKNOWN_PATH`]: a function, step or call
/// refers to a path index (or a function id) the manifest does not hold.
fn recording_names_unknown_path(state: &RecorderState) -> bool {
    let paths = state.manifest.paths.len();
    let function_path_missing = |function_id: usize| match state.manifest.functions.get(function_id)
    {
        Some(f) => f.path_index >= paths,
        None => true,
    };
    state
        .manifest
        .functions
        .iter()
        .any(|f| f.path_index >= paths)
        || state.events.iter().any(|event| match event {
            TraceEvent::Function(fr) => fr.path_id >= paths,
            TraceEvent::Step(sr) => sr.path_id >= paths,
            TraceEvent::Call(cr) => function_path_missing(cr.function_id),
            _ => false,
        })
}

/// Register every path the replay will name, before it names any.
///
/// In a column-aware trace a file's line table is fixed by the file's first
/// mention -- a registration, or a step, function or call that names it --
/// and a table offered after that is not the file's table.  So the
/// manifest's paths are registered here, each with the table the manifest
/// carries for it, ahead of `start()` and of every replayed event, and
/// nothing later offers a table.  They are registered in manifest order, so
/// a path's id is its manifest index (`register_source_view` relies on
/// that).  [`UNKNOWN_PATH`], when some event needs it, comes after them; it
/// has no source and so no table.
fn register_recording_paths(state: &RecorderState, writer: &mut NimTraceWriter) {
    let unknown = recording_names_unknown_path(state).then(|| UNKNOWN_PATH.to_string());
    for path in state.manifest.paths.iter().chain(unknown.iter()) {
        let p = Path::new(path);
        if !state.column_aware {
            writer.register_path(p);
            continue;
        }
        let line_lengths: &[u32] = state
            .manifest
            .line_lengths
            .get(path)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        if let Err(err) = writer.register_path_with_line_lengths(p, line_lengths) {
            // Soft failure: the trace is still usable without per-line
            // column counts (column resolution falls back to None at
            // read time).
            eprintln!(
                "[codetracer-js-recorder] register_path_with_line_lengths failed for {}: {} \
                 (column resolution will fall back to None for this file)",
                p.display(),
                err,
            );
        }
    }
}

fn write_binary_trace(
    state: &RecorderState,
    trace_dir: &Path,
) -> std::result::Result<std::collections::HashSet<String>, Box<dyn std::error::Error>> {
    let mut writer = NimTraceWriter::new(&state.program, &state.args, NimTraceFormat::Binary);

    // Set the working directory for the trace metadata.
    let workdir = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));
    writer.set_workdir(&workdir);

    // Begin writing the events stream — the Nim multi-stream writer
    // derives the `.ct` container path from the events path and emits
    // metadata + paths streams into the container on close.
    writer.begin_writing_trace_events(&trace_dir.join("trace.ct"))?;

    // P2.6: opt the canonical CTFS writer into column-aware step
    // encoding *before* the first `register_step` / `start` call.
    // `enable_column_aware_steps` is sticky for the lifetime of the
    // trace and gates the writer's `DeltaColumn` (tag 0x07) emission
    // path.  On legacy CBOR backends this is a trait-default no-op
    // (see `codetracer_trace_writer_nim/src/lib.rs:1135-1137`), but
    // the JS recorder is pinned to the Nim multi-stream writer so
    // the call lands on the real implementation.
    if state.column_aware {
        writer.enable_column_aware_steps();
        // Advertise that this trace's columns are sharp enough for
        // both per-column breakpoints and per-column motions — V8's
        // source-position table gives per-statement columns and the
        // instrumenter emits distinct columns for multi-statement-
        // per-line code, so both capabilities hold.  Sets meta.dat
        // bits 6 and 7 (FLAG_SUPPORTS_COLUMN_BREAKPOINTS,
        // FLAG_SUPPORTS_COLUMN_MOTIONS); see
        // `codetracer-trace-format-spec/internal-files.md`
        // §"Column-Aware Capability Flags".
        writer.enable_column_breakpoints_support();
        writer.enable_column_motions_support();
    }

    // `start()` must precede every function registration, not only the
    // first step or call: it interns `<toplevel>`, which must receive
    // function_id 0 (trace-events.md §"`<toplevel>` is the call tree's
    // root and its id is fixed").  The entry point it is given is the
    // position of the recording's first step or call.
    let mut started = false;
    let entry_point = recording_entry_point(state);

    // P2.2: column-aware step emission.  Every `TraceEvent::Step`
    // produces one `register_step(path, line)` call on the Nim writer,
    // which always sets the writer-side column cursor to column 1 of
    // the named line (see
    // `codetracer-trace-format-nim/src/codetracer_trace_writer/multi_stream_writer.nim:494`).
    // A subsequent `write_delta_column(new_col - 1)` then lands the
    // cursor at the desired 1-based column.  The recorder doesn't need
    // to track a previous-step cursor because the reset is
    // unconditional.

    register_recording_paths(state, &mut writer);

    // M25: interned correlation-boundary label ids, hoisted out of the
    // replay loop.  `ensure_marker_id` is the primary operation of the
    // shared marker API and is meant to be called once per boundary, not
    // once per crossing — a program that marks the same
    // boundary in a loop therefore pays for one interning call, and the
    // per-crossing call does no string lookup.
    let mut marker_ids: HashMap<String, u64> = HashMap::new();

    // RS-M9: translate the span marks (positions in `state.events`) into real
    // step ids by sampling the writer's own exec-event counter as the replay
    // passes each marked position.  See `spans.rs` for why this is the only
    // correct source for a step id in a batch-writing recorder.
    let mut span_resolver = SpanResolver::new(&state.spans);
    let track_spans = !span_resolver.is_empty();

    for (event_index, event) in state.events.iter().enumerate() {
        if track_spans {
            span_resolver.at_event_index(event_index, writer.next_step_index());
        }
        match event {
            TraceEvent::Type(tr) => {
                let upstream_kind = local_type_kind_to_upstream(tr.kind);
                writer.register_type(upstream_kind, &tr.lang_type);
            }
            TraceEvent::VariableName(name) => {
                writer.register_variable_name(name);
            }
            TraceEvent::Function(fr) => {
                if !started {
                    if let Some((entry_path, entry_line)) = &entry_point {
                        writer.start(entry_path, codetracer_trace_types::Line(*entry_line));
                        started = true;
                    }
                }
                let path = manifest_path(state, fr.path_id);
                writer.register_function(&fr.name, &path, codetracer_trace_types::Line(fr.line));
            }
            TraceEvent::Step(sr) => {
                let path = manifest_path(state, sr.path_id);

                // The Nim writer requires a start() call before the first step.
                if !started {
                    writer.start(&path, codetracer_trace_types::Line(sr.line));
                    started = true;
                }

                // P2.2: column-aware step emission.  Mirrors the
                // Python recorder's cursor pattern (see
                // `codetracer-python-recorder/src/runtime/tracer/events.rs:443-488`):
                //
                //   * Same-line move with a known previous column:
                //     emit one `DeltaColumn(new - prev)` event (a
                //     no-op when delta is 0; the cursor still updates).
                //
                //   * Line change OR first step: emit a fresh
                //     `register_step(path, line)` — the writer resets
                //     its column cursor to 1 per the CTFS spec — then
                //     a `DeltaColumn(new - 1)` when `new > 1` to land
                //     at the desired column.
                //
                //   * `column_aware` disabled OR no column info on the
                //     site: fall back to plain `register_step` (no
                //     `DeltaColumn` events).
                //
                // The manifest's `col` is the SWC byte offset on the
                // line (0-based).  The CTFS spec uses 1-based column
                // numbering, so the on-wire target column is
                // `manifest_col + 1`.
                let new_line = sr.line;
                let new_column_1based: Option<i64> = sr.column.map(|c| c + 1);

                // Every `TraceEvent::Step` is a logical step in the
                // user's mental model — record one `register_step` per
                // invocation so the user-facing step count matches the
                // number of times the runtime emitted a step (the
                // pre-column-aware semantic).  Column nudges layer on
                // top as optional refinements.
                writer.register_step(&path, codetracer_trace_types::Line(new_line));

                if let (true, Some(new_col)) = (state.column_aware, new_column_1based) {
                    // The Nim multi-stream writer's `registerStep`
                    // unconditionally sets `lastGlobalLineIndex = gli`,
                    // where `gli` is "column 1 of the target line" (see
                    // `codetracer-trace-format-nim/src/codetracer_trace_writer/multi_stream_writer.nim:467,494`).
                    // The reset happens on EVERY `register_step` call,
                    // not only on line transitions — the writer treats
                    // every absolute / delta step as "the cursor now
                    // sits at column 1 of the named line".
                    //
                    // Therefore the DeltaColumn delta the JS recorder
                    // must emit to land at `new_col` is always
                    // `new_col - 1`, regardless of whether the previous
                    // step was on the same line.  Modelling the cursor
                    // as sticky across same-line repeats (the pre-fix
                    // behaviour) caused the third (and subsequent)
                    // statements on a multi-statement line to collapse
                    // onto the *previous* statement's column because
                    // the delta was computed against the wrong base.
                    let delta = new_col - 1;
                    if delta != 0 {
                        writer.write_delta_column(delta);
                    }
                }
            }
            TraceEvent::Call(cr) => {
                // Look up function info from the manifest to ensure the function
                // is registered in the Nim writer.
                let func = state.manifest.functions.get(cr.function_id);
                let (func_path, func_line, func_name) = match func {
                    Some(f) => (
                        manifest_path(state, f.path_index),
                        f.line as i64,
                        f.name.as_str(),
                    ),
                    None => (PathBuf::from(UNKNOWN_PATH), 0, "<unknown>"),
                };

                if !started {
                    writer.start(&func_path, codetracer_trace_types::Line(func_line));
                    started = true;
                }

                let fid = writer.ensure_function_id(
                    func_name,
                    &func_path,
                    codetracer_trace_types::Line(func_line),
                );

                // Stage each call argument via `writer.arg(name, value)` BEFORE
                // calling `register_call`.  The Nim multi-stream writer pairs
                // each `register_call_arg` (which `arg` invokes internally)
                // with the *next* `register_call` — the staged args are
                // consumed and cleared from the writer's pending-args buffer.
                //
                // Passing `args` as the second positional argument to
                // `register_call` is a no-op on the Nim backend (the parameter
                // is named `_args`); the Ruby recorder hit exactly this gap
                // (handoff entry 1.22).  We resolve the variable_id back into
                // its registered name so `arg()` can stage a (name, CBOR) pair.
                for a in &cr.args {
                    let var_name = state
                        .var_name_registry
                        .map
                        .iter()
                        .find(|(_, &id)| id == a.variable_id)
                        .map(|(name, _)| name.clone())
                        .unwrap_or_else(|| format!("_param{}", a.variable_id));
                    let v = local_value_to_upstream(&a.value, &state.type_registry, &mut writer);
                    // `arg` registers the variable on the current step AND
                    // stages it for the upcoming call record's args field.
                    writer.arg(&var_name, v);
                }

                // The second parameter is intentionally empty: the Nim writer
                // consumes the pending-args buffer staged via `arg()` above.
                writer.register_call(fid, Vec::new());
            }
            TraceEvent::Return(rr) => {
                let v =
                    local_value_to_upstream(&rr.return_value, &state.type_registry, &mut writer);
                writer.register_return(v);
            }
            TraceEvent::Value(fvr) => {
                // Look up variable name — we need the name string, not just the ID.
                // The var_name_registry maps name->id; we need the reverse lookup.
                // Since we don't have the reverse map readily available during
                // replay, we store the variable name as "var_{id}". A more precise
                // approach would be to store a reverse map, but the Nim writer
                // handles variable IDs internally.
                let var_name = state
                    .var_name_registry
                    .map
                    .iter()
                    .find(|(_, &id)| id == fvr.variable_id)
                    .map(|(name, _)| name.clone())
                    .unwrap_or_else(|| format!("var_{}", fvr.variable_id));
                let v = local_value_to_upstream(&fvr.value, &state.type_registry, &mut writer);
                writer.register_variable_with_full_value(&var_name, v);
            }
            TraceEvent::Assignment(ar) => {
                // Resolve the TARGET's name exactly as the `Value` arm above
                // does, and call `assign` directly rather than routing through
                // `add_event`.
                //
                // `add_event`'s `Assignment` arm resolves the target through
                // the upstream writer's own `variable_table`, which is only
                // populated by `add_event(TraceLowLevelEvent::VariableName)`.
                // This recorder registers names via `register_variable_name`
                // instead (see the `TraceEvent::VariableName` arm), so that
                // table is empty here and every assignment target came out as
                // the placeholder `var_<id>` — invisible while assignments
                // were being discarded outright, and wrong the moment they
                // started reaching the trace.
                let var_name = state
                    .var_name_registry
                    .map
                    .iter()
                    .find(|(_, &id)| id == ar.to.0)
                    .map(|(name, _)| name.clone())
                    .unwrap_or_else(|| format!("var_{}", ar.to.0));
                writer.assign(&var_name, ar.from.clone(), ar.pass_by.clone());
            }
            TraceEvent::Event(re) => {
                // Map local EventLogKind to upstream.  We produce Write
                // (stdout) and WriteStderr (stderr) — see append_events
                // case 3 above for the JS console-method classification.
                let upstream_kind = match re.kind {
                    EventLogKind::Write => codetracer_trace_types::EventLogKind::Write,
                    EventLogKind::WriteStderr => codetracer_trace_types::EventLogKind::WriteStderr,
                };
                writer.register_special_event(upstream_kind, &re.metadata, &re.content);
            }
            // M25 correlation marker — forwarded to the shared CTFS
            // writer, which owns the `MarkerPayload` document AND indexes
            // the marker into `corrmark.ns`.  This recorder deliberately
            // builds neither: a payload whose field names drift from
            // `db-backend/src/correlation_markers.rs` produces markers
            // that are invisible rather than broken, with no error
            // anywhere, which is why the API lives in the writer library
            // and every recorder calls it.
            //
            // Step attribution is the shared writer's job and needs no
            // argument from here: its C ABI derives the enclosing step
            // itself (`enclosingStepId` in
            // `codetracer_trace_writer_ffi.nim`) and feeds that one number
            // to both the `MarkerPayload` event's `step_id` and the
            // index entry's `geid`, so the two coordinates for a marker
            // cannot disagree.
            //
            // Worth knowing WHY that is not simply `stepCount - 1`, since
            // it is what this binding depends on: `register_step` only
            // BUFFERS its step so that values registered afterwards still
            // attach to it, so at the moment a marker is declared the step
            // for the marker's own line has not been emitted yet.
            // Subtracting one names the PREVIOUS step — issue #601, the
            // flow view rendering output a source line too high. Pinned
            // from this side by
            // `tests/e2e/correlation-markers-recording.test.ts`.
            TraceEvent::CorrelationMarker(cm) => {
                // The numeric-id call is the primary one: the
                // label is interned ONCE per distinct boundary and the
                // per-crossing call then does no string lookup.  The cache
                // is hoisted out of this loop for exactly that reason.
                let marker_id = match marker_ids.get(&cm.boundary) {
                    Some(id) => Some(*id),
                    None => match writer.ensure_marker_id(&cm.boundary) {
                        Ok(id) => {
                            marker_ids.insert(cm.boundary.clone(), id);
                            Some(id)
                        }
                        Err(err) => {
                            eprintln!(
                                "[codetracer-js-recorder] ensure_marker_id failed for boundary {:?}: {} \
                                 (this marker will be missing from the trace)",
                                cm.boundary, err,
                            );
                            None
                        }
                    },
                };
                if let Some(marker_id) = marker_id {
                    if let Err(err) = writer.mark_correlation_by_id(
                        marker_id,
                        &cm.boundary,
                        &cm.direction,
                        &cm.key_value,
                        &cm.show_value,
                        &cm.description,
                        &cm.key_text,
                        &cm.show_text,
                    ) {
                        eprintln!(
                            "[codetracer-js-recorder] mark_correlation_by_id failed for boundary {:?}: {} \
                             (this marker will be missing from the trace)",
                            cm.boundary, err,
                        );
                    }
                }
            }
            // A span-coverage declaration: this recording covers the named
            // OTel span.  `corrmark.ns` kind 0 — no `MarkerPayload`, no
            // direction and no pairing domain.
            TraceEvent::SpanCoverage(sc) => {
                if let Err(err) = writer.mark_span_coverage_hex(
                    &sc.trace_id_hex,
                    &sc.span_id_hex,
                    sc.wall_time_unix_ns,
                    sc.monotonic_time_ns,
                ) {
                    eprintln!(
                        "[codetracer-js-recorder] mark_span_coverage_hex failed for \
                         trace {:?} span {:?}: {} (this recording will not advertise \
                         that it covers the span)",
                        sc.trace_id_hex, sc.span_id_hex, err,
                    );
                }
            }
            // Thread-lifecycle events route through the dedicated FFI entry
            // points added in handoff entry 1.30 (codetracer-trace-format-nim
            // commit bc560ea + codetracer-trace-format commit fa444d8).  The
            // JS recorder uses async-context tracking (executionAsyncId) to
            // synthesize per-async-context thread IDs (see
            // packages/runtime/src/async-context.ts).
            TraceEvent::ThreadStart(tid) => {
                writer.register_thread_start(*tid);
                // RS-M9: a Node async context IS the container thread here, so
                // this is where a span learns that execution left the context
                // it opened on (an `await`, or a sibling request taking the
                // event loop).
                if track_spans {
                    span_resolver.observe_thread(*tid);
                }
            }
            TraceEvent::ThreadSwitch(tid) => {
                writer.register_thread_switch(*tid);
                if track_spans {
                    span_resolver.observe_thread(*tid);
                }
            }
            TraceEvent::ThreadExit(tid) => {
                writer.register_thread_exit(*tid);
            }
        }
    }

    // RS-M9: a span that settled after the last buffered event marks
    // `events.len()`, so the resolver needs one final sample.
    if track_spans {
        span_resolver.at_event_index(state.events.len(), writer.next_step_index());
        let resolved = span_resolver.finish();
        for record in build_span_records(&state.spans, &resolved) {
            // A span-registration failure must be loud but must not lose the
            // recording: the exec stream is already complete and is far more
            // valuable than the request index.
            if let Err(err) = writer.register_span(&record) {
                eprintln!(
                    "[codetracer-js-recorder] register_span(span_id={}) failed: {} \
                     (the trace is written without this request's span record)",
                    record.span_id, err,
                );
            }
        }
    }

    // ── Alternate source views (Deminification Support) ──────────────
    //
    // Migrate the P6.2 autoformat sidecar (`<trace>/files/<name>.fmt.js`
    // + `.fmt.js.map`) into the canonical CTFS `srcviews.dat` /
    // `srcviews.off` stream.  See
    // `codetracer-trace-format-spec/internal-files.md` §"Alternate
    // Source Views (Deminification Support)" for the wire format and
    // discovery contract — replay-server walks `srcviews.dat` at
    // trace-open time (commit `483c9f7e`).
    //
    // The recorder-side autoformat pass (see
    // `packages/cli/src/record-cmd.ts`) stages two `extra_files`
    // entries per formatted source:
    //
    //   * key = `<abs>/lib.min.js.fmt.js`        → formatted bytes
    //   * key = `<abs>/lib.min.js.fmt.js.map`    → V3 sourcemap (JSON)
    //
    // The `<abs>/lib.min.js.fmt.js` virtual path is ALSO present in
    // `manifest.paths` (the instrumenter routed the SWC pass through
    // the formatted view), so its index there is the writer's
    // `path_id` for the registration.
    //
    // `view_kind = 1` is `prettier_format` per the spec enum.  The
    // `view_name` is the basename of the virtual path (e.g.
    // `"lib.min.js.fmt.js"`) — the user-facing label surfaced in the
    // DAP `stackTrace` response by the replay-server.
    //
    // We track which `extra_files` keys we successfully consumed so
    // the caller (flush_and_stop) can skip the corresponding
    // `<trace>/files/` sidecar write — the canonical srcviews record
    // is authoritative once present.  Entries that fail to migrate
    // (e.g. virtual path missing from `manifest.paths`, sourcemap
    // missing) fall through to the legacy sidecar path so the trace
    // still carries the formatted view in some form.
    let mut consumed_extra_files: std::collections::HashSet<String> =
        std::collections::HashSet::new();
    for (virtual_path, content) in &state.manifest.extra_files {
        // Only migrate the formatted-source entries; `.fmt.js.map`
        // entries are picked up implicitly as the sibling sourcemap.
        if !virtual_path.ends_with(".fmt.js") {
            continue;
        }
        let map_key = format!("{virtual_path}.map");
        let Some(path_id) = state.manifest.paths.iter().position(|p| p == virtual_path) else {
            // Virtual path didn't make it into manifest.paths — leave
            // the sidecar fallback in place so the formatted view is
            // still discoverable by older replay-servers.
            continue;
        };
        let sourcemap_bytes: &[u8] = state
            .manifest
            .extra_files
            .get(&map_key)
            .map(|s| s.as_bytes())
            .unwrap_or(&[]);
        let view_name = Path::new(virtual_path)
            .file_name()
            .map(|os| os.to_string_lossy().into_owned())
            .unwrap_or_else(|| virtual_path.clone());
        match writer.register_source_view(
            codetracer_trace_types::PathId(path_id),
            1, // prettier_format per the spec enum
            &view_name,
            content.as_bytes(),
            sourcemap_bytes,
        ) {
            Ok(_idx) => {
                consumed_extra_files.insert(virtual_path.clone());
                if !sourcemap_bytes.is_empty() {
                    consumed_extra_files.insert(map_key);
                }
            }
            Err(err) => {
                // Soft failure: log and fall through to the sidecar
                // path.  The trace stays usable — the formatted view
                // just won't appear in the canonical srcviews stream
                // for this file.
                eprintln!(
                    "[codetracer-js-recorder] register_source_view failed for {virtual_path}: {err} \
                     (falling back to <trace>/files/ sidecar)",
                );
            }
        }
    }

    // Finish writing streams and close the writer to produce the final output.
    writer.finish_writing_trace_events()?;

    // Write binary meta.dat
    writer.write_meta_dat("codetracer-js-recorder")?;

    writer.close()?;

    Ok(consumed_extra_files)
}

#[napi]
pub fn flush_and_stop(handle: u32) -> Result<String> {
    let mut map = recorder_map()
        .lock()
        .map_err(|e| Error::new(Status::GenericFailure, format!("Lock poisoned: {e}")))?;

    let state = map.remove(&handle).ok_or_else(|| {
        Error::new(
            Status::InvalidArg,
            format!("Invalid recorder handle: {handle}"),
        )
    })?;

    // Write the canonical CTFS multi-stream `.ct` container via the
    // Nim-backed writer.  This is the only on-disk shape produced by the
    // recorder, as for every CodeTracer recorder — the legacy
    // `trace.json` events sidecar (kept during the binary-output
    // transition) was removed on 2026-05-08 along with the `--format` /
    // `CODETRACER_FORMAT` surface area.  Use `ct print` from
    // `codetracer-trace-format-nim` to convert the produced `.ct` bundle
    // to JSON / text.
    let consumed_extra_files =
        write_binary_trace(&state, &state.trace_dir.clone()).map_err(|e| {
            Error::new(
                Status::GenericFailure,
                format!("Failed to write CTFS trace: {e}"),
            )
        })?;

    if std::env::var("CODETRACER_MANAGED_UPLOAD_URL")
        .ok()
        .filter(|value| !value.trim().is_empty())
        .is_some()
    {
        codetracer_ctfs::trace_storage::upload_materialized_artifacts_from_env(
            &state.trace_dir,
            "javascript",
        )
        .map_err(|error| {
            Error::new(
                Status::GenericFailure,
                format!("Failed to upload materialized trace: {}", error.message),
            )
        })?;
    }

    // trace_metadata.json and trace_paths.json sidecars retired with the
    // v3 CTFS rollout — that information now lives in `meta.dat` inside
    // the `.ct` container produced by `write_binary_trace` above.

    // Copy source files to files/ directory
    let files_dir = state.trace_dir.join("files");
    fs::create_dir_all(&files_dir).map_err(|e| {
        Error::new(
            Status::GenericFailure,
            format!("Failed to create files directory: {e}"),
        )
    })?;
    copy_sources_into_files_dir(&state.manifest, &files_dir, &consumed_extra_files);

    Ok(state.trace_dir.to_string_lossy().to_string())
}

/// Materialise the recording's sources under `<trace>/files/`.
///
/// Each `manifest.paths` entry is written where [`files_dir_entry`] places
/// it: from `manifest.sourcesContent` when the manifest carries its content
/// (a source map embedded it, which keeps the copy reproducible), and
/// otherwise read from disk. Only an absolute recorded path is read: a
/// relative one does not say what it is relative to, so it is never read
/// from the recorder's working directory, which may hold an unrelated file
/// of that name. Only a regular file is read, never a directory, a device
/// or a FIFO (opening a FIFO would block the recorder until something
/// writes to it).
///
/// P6.2 → canonical CTFS migration: then each `manifest.extraFiles` entry
/// (the autoformat pass's formatted source and its V3 source map) is
/// written the same way, ONLY when it did NOT migrate into the canonical
/// `srcviews.dat` stream (`consumed`). The replay-server serves the pair
/// from `srcviews.dat` (commit `483c9f7e`); writing it again under
/// `<trace>/files/` would duplicate the formatted view's bytes on disk and
/// confuse newer readers that discover it through CTFS. An entry that
/// failed the canonical registration (logged by `write_binary_trace`)
/// falls through to here, so the trace still carries the view in the
/// legacy P6.2 location. An extra file may overwrite a `paths` entry's
/// copy: when the autoformat pass replaced the original source with the
/// formatted view, both name the same virtual path, and the manifest's
/// `extraFiles` value is authoritative.
///
/// Copying is best effort, as it always was: a source that cannot be read
/// or written is left out, and the trace stays usable without it.
fn copy_sources_into_files_dir(
    manifest: &Manifest,
    files_dir: &Path,
    consumed: &std::collections::HashSet<String>,
) {
    for source_path in &manifest.paths {
        let Some(entry) = files_dir_entry(source_path) else {
            continue;
        };
        let dest = files_dir.join(entry);
        if let Some(content) = manifest.sources_content.get(source_path) {
            write_into_files_dir(&dest, content.as_bytes());
            continue;
        }
        let src = Path::new(source_path);
        // `metadata` follows a symbolic link, so a link to a regular file
        // is copied, and does not open the file, so a FIFO is not waited on.
        let is_regular_file = fs::metadata(src).map(|m| m.is_file()).unwrap_or(false);
        if src.is_absolute() && is_regular_file {
            if let Some(parent) = dest.parent() {
                let _ = fs::create_dir_all(parent);
            }
            let _ = fs::copy(src, &dest);
        }
    }

    for (virtual_path, content) in &manifest.extra_files {
        if consumed.contains(virtual_path) {
            continue;
        }
        if let Some(entry) = files_dir_entry(virtual_path) {
            write_into_files_dir(&files_dir.join(entry), content.as_bytes());
        }
    }
}

/// Write `content` at `dest` under `files/`, creating its directories.
/// Best effort, like the rest of the copy (see
/// [`copy_sources_into_files_dir`]).
fn write_into_files_dir(dest: &Path, content: &[u8]) {
    if let Some(parent) = dest.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(dest, content);
}

/// Where the copy of a recorded path goes, relative to `<trace>/files/`, or
/// `None` when the path gets no copy.
///
/// The copy sits at the recorded path without its root: its leading
/// separators, and a Windows drive (`C:`) with the separators after it.
/// `.` components and empty ones (`a//b`) are dropped.
///
/// The instrumenter records absolute, normalised paths, so the copy of a
/// path it recorded cannot land outside `files/`. The manifest is data all
/// the same, so a path that still carries a `..` component, or any other
/// component that is not a plain name (a drive or a prefix in its middle,
/// which `join` would read as a new root on Windows), is placed under its
/// file name alone: the rule `ct` applies when it unpacks a container.
/// Both `/` and `\` separate components here, on every platform, because a
/// trace recorded on one platform may be unpacked on the other.
///
/// A path that names no file (empty, a root alone, or one ending in `..`)
/// gets no copy.
fn files_dir_entry(recorded: &str) -> Option<PathBuf> {
    let is_separator = |c: char| c == '/' || c == '\\';
    let mut entry = PathBuf::new();
    for component in strip_root(recorded).split(is_separator) {
        if component.is_empty() || component == "." {
            continue;
        }
        if !is_plain_name(component) {
            // The file name alone, if the path ends in one.
            let name = recorded.rsplit(is_separator).next().unwrap_or("");
            return is_plain_name(name).then(|| PathBuf::from(name));
        }
        entry.push(component);
    }
    (!entry.as_os_str().is_empty()).then_some(entry)
}

/// `path` without its root: its leading separators, then a Windows drive
/// (`C:`) and the separators that follow it.
fn strip_root(path: &str) -> &str {
    let is_separator = |c: char| c == '/' || c == '\\';
    let trimmed = path.trim_start_matches(is_separator);
    // Dropping only the letter (`D:\path` → `:\path`) would leave an
    // invalid Windows component, and the write would silently fail.
    match trimmed.as_bytes() {
        [letter, b':', ..] if letter.is_ascii_alphabetic() => {
            trimmed[2..].trim_start_matches(is_separator)
        }
        _ => trimmed,
    }
}

/// Whether `component` is exactly one plain name on this platform: not
/// `.` or `..`, not empty, and nothing `Path::join` would treat as a root
/// (a separator, or on Windows a drive or a prefix such as `C:`), so that
/// joining it to a directory stays inside that directory.
fn is_plain_name(component: &str) -> bool {
    let mut components = Path::new(component).components();
    matches!(
        (components.next(), components.next()),
        (Some(std::path::Component::Normal(_)), None)
    )
}

/// Where `files_dir_entry` places a recorded path's copy. The recordings
/// that copy through it are in `recording_tests/container.rs`.
#[cfg(test)]
mod files_dir_entry_tests {
    use super::*;

    fn entry(parts: &[&str]) -> Option<PathBuf> {
        Some(parts.iter().collect())
    }

    #[test]
    fn an_absolute_path_is_placed_without_its_root() {
        assert_eq!(
            files_dir_entry("/home/u/proj/src/app.ts"),
            entry(&["home", "u", "proj", "src", "app.ts"])
        );
        // A Windows path loses its drive and the separator after it.
        assert_eq!(
            files_dir_entry("C:\\proj\\src\\app.ts"),
            entry(&["proj", "src", "app.ts"])
        );
        assert_eq!(
            files_dir_entry("/C:/proj/app.ts"),
            entry(&["proj", "app.ts"])
        );
        // Every leading separator is root: `//etc/x` joined as `/etc/x`
        // would replace `files/` instead of landing in it.
        assert_eq!(files_dir_entry("//etc/x.ts"), entry(&["etc", "x.ts"]));
        assert_eq!(
            files_dir_entry("\\\\server\\share\\x.ts"),
            entry(&["server", "share", "x.ts"])
        );
        // `.` and empty components are dropped.
        assert_eq!(files_dir_entry("/a/./b//c.ts"), entry(&["a", "b", "c.ts"]));
    }

    #[test]
    fn a_relative_path_is_placed_as_it_is() {
        assert_eq!(files_dir_entry("src/app.ts"), entry(&["src", "app.ts"]));
        assert_eq!(files_dir_entry("./src/app.ts"), entry(&["src", "app.ts"]));
    }

    #[test]
    fn a_path_with_a_dot_dot_component_is_placed_under_its_file_name() {
        for path in [
            "../../outside.ts",
            "/proj/../../outside.ts",
            "src/../outside.ts",
            "..\\..\\outside.ts",
            "/a/b\\..\\..\\..\\outside.ts",
            "C:\\proj\\..\\..\\outside.ts",
        ] {
            assert_eq!(files_dir_entry(path), entry(&["outside.ts"]), "{path}");
        }
    }

    #[test]
    fn a_path_that_names_no_file_gets_no_copy() {
        for path in [
            "", "/", "\\", ".", "..", "/a/..", "../", "C:", "C:\\", "/./",
        ] {
            assert_eq!(files_dir_entry(path), None, "{path:?}");
        }
    }

    /// Whatever the manifest holds, the copy lands inside `files/`.
    #[test]
    fn every_entry_stays_inside_files() {
        let files = Path::new("/trace/files");
        for path in [
            "../../outside.ts",
            "//etc/passwd",
            "/../../../etc/passwd",
            "\\\\?\\C:\\x.ts",
            "C:..\\x.ts",
            "a/C:/b.ts",
            "a/C:x.ts",
            "/a/../../b/../../c.ts",
            "....//x.ts",
        ] {
            if let Some(entry) = files_dir_entry(path) {
                let dest = files.join(&entry);
                assert!(
                    dest.starts_with(files)
                        && dest
                            .components()
                            .all(|c| !matches!(c, std::path::Component::ParentDir)),
                    "{path:?} -> {}",
                    dest.display()
                );
            }
        }
    }
}

/// What a recording's `paths.dat` says about each file: in a column-aware
/// trace a file's line table is fixed by its first mention, so every file
/// whose table the recorder knows must arrive with it, ahead of any step,
/// function or call that names the file.
///
/// No mocks: each test records through the real Nim-backed writer and reads
/// the container back with `codetracer_trace_reader`.
#[cfg(test)]
mod path_table_tests {
    use super::*;

    fn manifest(json: &str) -> Manifest {
        serde_json::from_str(json).expect("test manifest parses")
    }

    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ct-js-path-table-{name}-{}-{}",
            std::process::id(),
            wall_clock_ns()
        ));
        fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    fn step(path_id: usize, line: i64, column: i64) -> TraceEvent {
        TraceEvent::Step(StepRecord {
            path_id,
            line,
            column: Some(column),
        })
    }

    fn state_for(dir: &Path, manifest: Manifest) -> RecorderState {
        new_recorder_state(
            dir.to_path_buf(),
            manifest,
            "prog.js".to_string(),
            Vec::new(),
            true,
        )
    }

    /// Write `state` and return each `paths.dat` record of the container as
    /// `(path, line table)`, in path-id order.
    fn write_and_read_paths(dir: &Path, state: &RecorderState) -> Vec<(String, Vec<u32>)> {
        write_binary_trace(state, dir).expect("the recording is written");
        let container = fs::read_dir(dir)
            .expect("the trace dir lists")
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .find(|p| p.extension().is_some_and(|ext| ext == "ct"))
            .expect("the recording wrote a .ct container");
        let tables =
            codetracer_trace_reader::interning_tables_reader::open_interning_tables(&container)
                .expect("the container opens")
                .expect("the container has interning tables");
        assert!(tables.is_column_aware(), "the recording is column-aware");
        let records = (0..tables.path_count() as u64)
            .map(|id| {
                (
                    tables.path_str(id).expect("path record"),
                    tables.path_line_lengths(id).expect("line table"),
                )
            })
            .collect();
        let _ = fs::remove_dir_all(dir);
        records
    }

    /// Record `events` after the recording's preamble.
    fn record(name: &str, manifest: Manifest, events: Vec<TraceEvent>) -> Vec<(String, Vec<u32>)> {
        let dir = scratch_dir(name);
        let mut state = state_for(&dir, manifest);
        state.events.extend(events);
        write_and_read_paths(&dir, &state)
    }

    /// The table the writer records for a file first named without one.
    fn conventional_table() -> Vec<u32> {
        vec![1024; 100_000]
    }

    const TWO_FILES: &str = r#"{
        "formatVersion": 1,
        "paths": ["/src/main.js", "/src/lib.js"],
        "functions": [
            {"name": "helper", "pathIndex": 1, "line": 2, "col": 0}
        ],
        "sites": [],
        "lineLengths": {
            "/src/main.js": [12, 30, 7, 19],
            "/src/lib.js": [21, 15, 1]
        }
    }"#;

    #[test]
    fn each_file_carries_its_own_table_at_the_id_the_manifest_gives_it() {
        let records = record(
            "manifest-order",
            manifest(TWO_FILES),
            vec![
                step(1, 2, 2),
                step(0, 1, 0),
                TraceEvent::Call(CallRecord {
                    function_id: 0,
                    args: Vec::new(),
                }),
                step(1, 3, 0),
                step(0, 4, 5),
            ],
        );
        assert_eq!(
            records,
            vec![
                ("/src/main.js".to_string(), vec![12, 30, 7, 19]),
                ("/src/lib.js".to_string(), vec![21, 15, 1]),
            ],
        );
    }

    /// A site or function whose path index the manifest does not hold is
    /// recorded against `<unknown>`.  That file has no source, so the
    /// recorder offers no table for it and the writer records the
    /// conventional one: 100000 lines of 1024 positions.  It must not be
    /// named before the files the manifest lists, which would move them off
    /// the ids the manifest gave them, and naming it must not disturb their
    /// tables.
    #[test]
    fn a_path_the_manifest_lacks_is_registered_after_the_manifest_files_with_the_conventional_table(
    ) {
        let json = r#"{
            "formatVersion": 1,
            "paths": ["/src/main.js", "/src/lib.js"],
            "functions": [
                {"name": "lost", "pathIndex": 9, "line": 1, "col": 0},
                {"name": "helper", "pathIndex": 1, "line": 2, "col": 0}
            ],
            "sites": [],
            "lineLengths": {
                "/src/main.js": [12, 30, 7, 19],
                "/src/lib.js": [21, 15, 1]
            }
        }"#;
        let records = record(
            "unknown-path",
            manifest(json),
            vec![
                step(7, 1, 0),
                step(0, 2, 3),
                TraceEvent::Call(CallRecord {
                    function_id: 1,
                    args: Vec::new(),
                }),
                step(1, 1, 0),
                TraceEvent::Call(CallRecord {
                    function_id: 0,
                    args: Vec::new(),
                }),
            ],
        );
        assert_eq!(
            records,
            vec![
                ("/src/main.js".to_string(), vec![12, 30, 7, 19]),
                ("/src/lib.js".to_string(), vec![21, 15, 1]),
                ("<unknown>".to_string(), conventional_table()),
            ],
        );
    }

    /// The replay must not depend on the order the buffered events happen
    /// to be in: a file's table is registered before the first event that
    /// names it even when that event comes ahead of every other one.
    #[test]
    fn a_file_named_by_the_first_step_still_gets_its_table() {
        let dir = scratch_dir("first-step");
        let mut state = state_for(&dir, manifest(TWO_FILES));
        // A step ahead of the recording's preamble: the first thing the
        // replay sees names `/src/lib.js`.
        state.events.insert(0, step(1, 3, 0));
        state.events.push(step(0, 1, 0));
        let mut by_path = write_and_read_paths(&dir, &state);
        by_path.sort();
        assert_eq!(
            by_path,
            vec![
                ("/src/lib.js".to_string(), vec![21, 15, 1]),
                ("/src/main.js".to_string(), vec![12, 30, 7, 19]),
            ],
        );
    }
}

/// Read one member of a CTFS container (`<file>.ct`) whole, through the
/// canonical reader (`codetracer_ctfs::CtfsReader`), so a TypeScript
/// consumer never needs a second, drifting container decoder.
///
/// The browser boundary replay runner (`@codetracer/boundary-replay`) reads
/// a boundary recording's `jsbound.log` and `jsbound.blb` this way.
/// Errors name the container and the member: a missing member, or a
/// container the reader refuses.
#[napi]
pub fn read_ctfs_member(container_path: String, name: String) -> Result<Buffer> {
    let mut reader =
        codetracer_ctfs::CtfsReader::open(Path::new(&container_path)).map_err(|e| {
            Error::new(
                Status::GenericFailure,
                format!("cannot open the CTFS container {container_path}: {e}"),
            )
        })?;
    let bytes = reader.read_file(&name).map_err(|e| {
        Error::new(
            Status::GenericFailure,
            format!("cannot read member {name} of {container_path}: {e}"),
        )
    })?;
    Ok(bytes.into())
}

/// The names of a CTFS container's members, in the container's order.
#[napi]
pub fn list_ctfs_members(container_path: String) -> Result<Vec<String>> {
    let reader = codetracer_ctfs::CtfsReader::open(Path::new(&container_path)).map_err(|e| {
        Error::new(
            Status::GenericFailure,
            format!("cannot open the CTFS container {container_path}: {e}"),
        )
    })?;
    Ok(reader.list_files())
}

#[cfg(test)]
mod number_value_tests {
    use super::*;

    fn record(type_kind: &str, value: serde_json::Value) -> ValueRecord {
        let ev = EncodedValue {
            value,
            type_kind: type_kind.to_string(),
        };
        encoded_to_value_record(&ev, &mut TypeRegistry::new(), &mut Vec::new())
    }

    fn float_of(record: ValueRecord) -> f64 {
        match record {
            ValueRecord::Float { f, .. } => f.parse::<f64>().expect("a Float's text parses"),
            other => panic!("expected a Float, got {other:?}"),
        }
    }

    #[test]
    fn safe_integer_int_stays_int() {
        match record("Int", serde_json::json!(5)) {
            ValueRecord::Int { i, .. } => assert_eq!(i, 5),
            other => panic!("expected Int 5, got {other:?}"),
        }
    }

    #[test]
    fn negative_zero_float_keeps_its_sign() {
        // As the runtime sends it (`stringifyBatchJson`)...
        let f = float_of(record("Float", serde_json::json!("-0")));
        assert!(f == 0.0 && f.is_sign_negative(), "decoded {f}");
        // ...and as a JSON `-0` token, which serde_json reads as -0.0.
        let parsed: serde_json::Value = serde_json::from_str("-0").unwrap();
        let f = float_of(record("Float", parsed));
        assert!(f == 0.0 && f.is_sign_negative(), "decoded {f}");
    }

    #[test]
    fn float_is_decoded_exactly() {
        // `JSON.stringify` writes the shortest text that round-trips; the
        // addon must read it back to the same double, not a neighbour.
        let x: serde_json::Value = serde_json::from_str("1.1805916207174113e+21").unwrap();
        assert_eq!(float_of(record("Float", x)), 2f64.powi(70));
        let x: serde_json::Value = serde_json::from_str("0.30000000000000004").unwrap();
        assert_eq!(float_of(record("Float", x)), 0.1 + 0.2);
    }

    #[test]
    fn int_past_i64_falls_back_to_float_not_zero() {
        // 2^70 as JSON.stringify writes it, and 2^64 as an exact integer
        // token that does not fit an i64.
        let big: serde_json::Value = serde_json::from_str("1.1805916207174113e+21").unwrap();
        assert_eq!(float_of(record("Int", big)), 2f64.powi(70));
        let past_i64: serde_json::Value = serde_json::from_str("18446744073709551616").unwrap();
        assert_eq!(float_of(record("Int", past_i64)), 2f64.powi(64));
        let past_i64_max: serde_json::Value = serde_json::from_str("9223372036854775808").unwrap();
        assert_eq!(float_of(record("Int", past_i64_max)), 2f64.powi(63));
    }

    #[test]
    fn non_number_payload_is_raw_not_zero() {
        match record("Int", serde_json::json!("not a number")) {
            ValueRecord::Raw { r, .. } => assert_eq!(r, "not a number"),
            other => panic!("expected Raw, got {other:?}"),
        }
        match record("Float", serde_json::json!(null)) {
            ValueRecord::Raw { .. } => {}
            other => panic!("expected Raw, got {other:?}"),
        }
        match record("Float", serde_json::json!("Infinity")) {
            ValueRecord::Raw { .. } => {}
            other => panic!("expected Raw, got {other:?}"),
        }
    }
}

/// `create_trace_dir`: each recording claims a `trace-<n>` directory of its
/// own, numbered past every `trace-<n>` already in its output directory.
#[cfg(test)]
mod trace_dir_tests {
    use super::*;

    /// A fresh directory under the system temp dir for one test.
    fn scratch_dir(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "ct-js-trace-dir-{name}-{}-{}",
            std::process::id(),
            wall_clock_ns()
        ));
        fs::create_dir_all(&dir).expect("scratch dir");
        dir
    }

    #[test]
    fn creates_the_output_directory_and_numbers_from_one() {
        let root = scratch_dir("fresh");
        let out = root.join("nested").join("out");
        assert_eq!(create_trace_dir(&out).unwrap(), out.join("trace-1"));
        assert_eq!(create_trace_dir(&out).unwrap(), out.join("trace-2"));
        assert!(out.join("trace-1").is_dir() && out.join("trace-2").is_dir());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn numbers_past_every_trace_entry_and_takes_none_of_them() {
        let out = scratch_dir("existing");
        fs::create_dir(out.join("trace-1")).unwrap();
        fs::create_dir(out.join("trace-3")).unwrap();
        // A file of that name counts too, and is left as it is.
        fs::write(out.join("trace-4"), b"not a recording").unwrap();
        // Names that are not `trace-<n>` do not count.
        for name in ["trace-x", "trace-", "traces-9", "9"] {
            fs::create_dir(out.join(name)).unwrap();
        }
        assert_eq!(create_trace_dir(&out).unwrap(), out.join("trace-5"));
        assert_eq!(fs::read(out.join("trace-4")).unwrap(), b"not a recording");
        fs::remove_dir_all(&out).unwrap();
    }

    #[test]
    fn counts_a_file_and_leaves_gaps_below_the_highest() {
        // Every entry has a gap above it, so no later `create_dir` retry can
        // make up for a scan that missed one; the highest is a file.
        let out = scratch_dir("gaps");
        fs::create_dir(out.join("trace-1")).unwrap();
        fs::create_dir(out.join("trace-3")).unwrap();
        fs::write(out.join("trace-7"), b"not a recording").unwrap();
        assert_eq!(create_trace_dir(&out).unwrap(), out.join("trace-8"));
        fs::remove_dir_all(&out).unwrap();
    }

    #[test]
    fn takes_the_highest_number_wherever_it_is_listed() {
        let names = |list: &[&str]| -> Vec<std::ffi::OsString> {
            list.iter().map(std::ffi::OsString::from).collect()
        };
        for order in [
            ["trace-7", "trace-2", "trace-x", "trace-3"],
            ["trace-2", "trace-7", "trace-x", "trace-3"],
            ["trace-2", "trace-3", "trace-x", "trace-7"],
        ] {
            assert_eq!(highest_trace_number(&names(&order)), 7, "{order:?}");
        }
        assert_eq!(
            highest_trace_number(&names(&["9", "trace-", "traces-4"])),
            0
        );
    }

    #[test]
    fn gives_recorders_that_start_at_once_a_directory_each() {
        const RECORDERS: usize = 8;
        for round in 0..50 {
            let out = scratch_dir(&format!("race-{round}"));
            let start = std::sync::Arc::new(std::sync::Barrier::new(RECORDERS));
            let claimed: Vec<PathBuf> = (0..RECORDERS)
                .map(|_| {
                    let (out, start) = (out.clone(), start.clone());
                    std::thread::spawn(move || {
                        start.wait();
                        create_trace_dir(&out).expect("a trace directory")
                    })
                })
                .collect::<Vec<_>>()
                .into_iter()
                .map(|recorder| recorder.join().expect("the recorder thread"))
                .collect();
            let mut got: Vec<PathBuf> = claimed.clone();
            got.sort();
            got.dedup();
            assert_eq!(got.len(), RECORDERS, "round {round}: {claimed:?}");
            let mut want: Vec<PathBuf> = (1..=RECORDERS)
                .map(|n| out.join(format!("trace-{n}")))
                .collect();
            want.sort();
            assert_eq!(got, want, "round {round}");
            fs::remove_dir_all(&out).unwrap();
        }
    }

    #[cfg(unix)]
    #[test]
    fn numbers_into_an_output_directory_it_cannot_list() {
        use std::os::unix::fs::PermissionsExt;
        let out = scratch_dir("unlistable");
        fs::create_dir(out.join("trace-1")).unwrap();
        // Writable and searchable but not readable, like a drop box.
        fs::set_permissions(&out, fs::Permissions::from_mode(0o300)).unwrap();
        // A user who ignores permissions (root) can still list it: nothing
        // to check then.
        if fs::read_dir(&out).is_err() {
            assert_eq!(create_trace_dir(&out).unwrap(), out.join("trace-2"));
        }
        fs::set_permissions(&out, fs::Permissions::from_mode(0o700)).unwrap();
        fs::remove_dir_all(&out).unwrap();
    }

    #[test]
    fn refuses_an_output_directory_that_is_a_file() {
        let root = scratch_dir("file");
        let out = root.join("out");
        fs::write(&out, b"").unwrap();
        assert!(create_trace_dir(&out).is_err());
        fs::remove_dir_all(&root).unwrap();
    }

    #[test]
    fn refuses_when_no_number_is_left_above_the_highest() {
        let out = scratch_dir("exhausted");
        fs::create_dir(out.join(format!("trace-{}", u64::MAX))).unwrap();
        let err = create_trace_dir(&out).unwrap_err();
        assert!(
            err.to_string().contains("no trace-<n> number is left"),
            "{err}"
        );
        fs::remove_dir_all(&out).unwrap();
    }
}

#[cfg(test)]
mod recording_tests;
