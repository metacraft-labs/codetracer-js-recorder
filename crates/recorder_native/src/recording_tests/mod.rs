//! Behaviour tests of whole recordings.
//!
//! Each test drives the addon through the entry points the JavaScript side
//! calls, with batches shaped the way the runtime sends them (`EVENT_*` in
//! `packages/runtime/src/buffer.ts` numbers the events, `encodeValue()` in
//! `packages/runtime/src/runtime.ts` encodes the values), stops the
//! recording with `flush_and_stop`, and reads the `.ct` container back
//! through the readers its consumers use, among them the Nim reader
//! `ct print` uses (`NimTraceReaderHandle`).  Nothing is mocked, so an
//! assertion here is about what a reader of the recording sees.
//!
//! `startRecording` takes a JavaScript options object, which needs a live
//! N-API environment, so [`Recording::start`] does what `start_recording`
//! does once it has read its options: allocate a handle, create
//! `<out>/trace-<handle>` and install the state [`new_recorder_state`]
//! builds.

mod container;
mod events;
mod values;
mod web_spans;

use super::*;
use codetracer_trace_types::{RValue, TraceLowLevelEvent, ValueRecord as Recorded};
use codetracer_trace_writer_nim::{decode_cbor_value_record, NimTraceReaderHandle};
use napi::bindgen_prelude::{Uint32Array, Uint8Array};
use serde_json::{json, Value};

/// Event kinds as the runtime numbers them (`EVENT_*` in
/// `packages/runtime/src/buffer.ts`).
const STEP: u8 = 0;
const ENTER: u8 = 1;
const RET: u8 = 2;
const THREAD_START: u8 = 4;
const THREAD_SWITCH: u8 = 5;
const THREAD_EXIT: u8 = 6;
const ASSIGNMENT: u8 = 7;

/// The program every test recording names.
const PROGRAM: &str = "app.js";

/// The N-API functions the test binary must define in order to link.
///
/// The addon is a Node module: the N-API functions it calls belong to the
/// Node process and are resolved when Node loads it.  A test binary is a
/// plain executable, so it must define every N-API function the code it runs
/// refers to.  `append_events` takes napi's typed arrays and
/// `read_ctfs_member` returns a napi `Buffer`; their `Drop` refers to the
/// functions below, which it calls only for memory borrowed from a
/// JavaScript value.  The tests build arrays that own their data
/// (`Uint8Array::new(vec)`), whose `Drop` frees the vector and calls none of
/// them, so each definition aborts: reaching one means a test touched a
/// JavaScript value, which no test here has.
mod napi_link {
    use napi::sys;
    use std::ffi::{c_char, c_void};

    macro_rules! outside_node {
        ($($name:ident($($arg:ty),*);)*) => {$(
            #[no_mangle]
            extern "C" fn $name($(_: $arg),*) -> sys::napi_status {
                eprintln!(concat!(
                    stringify!($name),
                    " was called outside Node: a test touched a JavaScript value"
                ));
                std::process::abort()
            }
        )*};
    }

    outside_node! {
        napi_call_threadsafe_function(
            sys::napi_threadsafe_function,
            *mut c_void,
            sys::napi_threadsafe_function_call_mode
        );
        napi_create_error(sys::napi_env, sys::napi_value, sys::napi_value, *mut sys::napi_value);
        napi_create_string_utf8(sys::napi_env, *const c_char, usize, *mut sys::napi_value);
        napi_delete_reference(sys::napi_env, sys::napi_ref);
        napi_get_and_clear_last_exception(sys::napi_env, *mut sys::napi_value);
        napi_get_reference_value(sys::napi_env, sys::napi_ref, *mut sys::napi_value);
        napi_is_error(sys::napi_env, sys::napi_value, *mut bool);
        napi_is_exception_pending(sys::napi_env, *mut bool);
        napi_reference_unref(sys::napi_env, sys::napi_ref, *mut u32);
        napi_throw(sys::napi_env, sys::napi_value);
    }
}

/// A fresh directory under the system temp dir, removed when dropped.
struct Scratch(PathBuf);

impl Scratch {
    fn new(name: &str) -> Self {
        static NEXT: AtomicU32 = AtomicU32::new(0);
        let dir = std::env::temp_dir().join(format!(
            "ct-js-recording-{name}-{}-{}",
            std::process::id(),
            NEXT.fetch_add(1, Ordering::SeqCst)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("create the scratch directory");
        Scratch(dir)
    }

    fn path(&self) -> &Path {
        &self.0
    }
}

impl Drop for Scratch {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// An encoded value as `encodeValue()` sends it: `{typeKind, value}`.
fn encoded(type_kind: &str, value: Value) -> Value {
    json!({"typeKind": type_kind, "value": value})
}

/// One `appendEvents` batch: the parallel kind and id arrays, and the side
/// channels that attach values, console writes and markers to an event by
/// its index in the batch.
#[derive(Default)]
struct Batch {
    kinds: Vec<u8>,
    ids: Vec<u32>,
    values: Vec<Value>,
    writes: Vec<Value>,
    markers: Vec<Value>,
}

impl Batch {
    fn new() -> Self {
        Self::default()
    }

    /// Append one event and return its index in the batch.
    fn push(&mut self, kind: u8, id: u32) -> usize {
        self.kinds.push(kind);
        self.ids.push(id);
        self.kinds.len() - 1
    }

    /// A step at `site`, with the values of the locals the site names.
    fn step(mut self, site: u32, locals: &[Value]) -> Self {
        let at = self.push(STEP, site);
        if !locals.is_empty() {
            self.values
                .push(json!({"eventIndex": at, "locals": locals}));
        }
        self
    }

    /// The program entered `function` with `args`.
    fn enter(mut self, function: u32, args: &[Value]) -> Self {
        let at = self.push(ENTER, function);
        if !args.is_empty() {
            self.values.push(json!({"eventIndex": at, "args": args}));
        }
        self
    }

    /// The program returned from `function`, with `value` when the runtime
    /// captured one.
    fn ret(mut self, function: u32, value: Option<Value>) -> Self {
        let at = self.push(RET, function);
        if let Some(value) = value {
            self.values
                .push(json!({"eventIndex": at, "returnValue": value}));
        }
        self
    }

    /// The write site `site` assigned `value`.
    fn assign(mut self, site: u32, value: Value) -> Self {
        let at = self.push(ASSIGNMENT, site);
        self.values
            .push(json!({"eventIndex": at, "assignmentValue": value}));
        self
    }

    /// A thread-lifecycle event (`THREAD_START`, `THREAD_SWITCH` or
    /// `THREAD_EXIT`) for the async context `thread`.
    fn thread(mut self, kind: u8, thread: u32) -> Self {
        self.push(kind, thread);
        self
    }
}

/// A recording in progress.
struct Recording {
    handle: u32,
    scratch: Scratch,
}

impl Recording {
    /// Start a column-aware recording of `manifest` in a fresh directory.
    fn start(name: &str, manifest: Value) -> Self {
        Self::start_in(Scratch::new(name), manifest, true)
    }

    /// Start a recording of `manifest` whose output directory is `scratch`.
    fn start_in(scratch: Scratch, manifest: Value, column_aware: bool) -> Self {
        let manifest: Manifest =
            serde_json::from_value(manifest).expect("the test manifest parses");
        let handle = NEXT_HANDLE.fetch_add(1, Ordering::SeqCst);
        let trace_dir = scratch.path().join(format!("trace-{handle}"));
        fs::create_dir_all(&trace_dir).expect("create the trace directory");
        let state = new_recorder_state(
            trace_dir,
            manifest,
            PROGRAM.to_string(),
            vec!["--port".to_string(), "0".to_string()],
            column_aware,
        );
        recorder_map()
            .lock()
            .expect("the recorder map is not poisoned")
            .insert(handle, state);
        Recording { handle, scratch }
    }

    fn append(&self, batch: Batch) {
        append_events(
            self.handle,
            Uint8Array::new(batch.kinds),
            Uint32Array::new(batch.ids),
            Value::from(batch.values).to_string(),
            Some(Value::from(batch.writes).to_string()),
            Some(Value::from(batch.markers).to_string()),
        )
        .expect("append_events accepts the batch");
    }

    /// Stop the recording and open what it wrote.
    fn finish(self) -> Trace {
        let dir =
            PathBuf::from(flush_and_stop(self.handle).expect("flush_and_stop writes the trace"));
        let container = fs::read_dir(&dir)
            .expect("the trace directory lists")
            .filter_map(|entry| entry.ok().map(|e| e.path()))
            .find(|path| path.extension().is_some_and(|ext| ext == "ct"))
            .expect("the trace directory holds a .ct container");
        let reader = NimTraceReaderHandle::open(container.to_str().expect("a UTF-8 path"))
            .expect("the Nim reader opens the container");
        Trace {
            reader,
            container,
            _scratch: self.scratch,
        }
    }
}

/// One entry of the execution stream: a step, or a thread-lifecycle event.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Exec {
    /// The reader's name for the record (`absolute_step`, `thread_switch`, ...).
    kind: String,
    /// The async context of a thread-lifecycle event.
    thread: Option<u64>,
    path: String,
    line: u64,
    /// 1-based; 0 when the trace holds no column for the position.
    column: u64,
}

/// A source position: file, line and 1-based column (0 for none).
type Position = (String, u64, u64);

fn position(path: &str, line: u64, column: u64) -> Position {
    (path.to_string(), line, column)
}

/// A value the trace holds for a variable: its name, the name of its type
/// and the value as [`shown`] renders it.
type Named = (String, String, String);

fn named(name: &str, type_name: &str, value: &str) -> Named {
    (name.to_string(), type_name.to_string(), value.to_string())
}

/// A recorded value as a test states it: its variant and payload.  The type
/// id is left out; a test checks the type by name alongside.
fn shown(value: &Recorded) -> String {
    match value {
        Recorded::Int { i, .. } => format!("Int({i})"),
        Recorded::Float { f, .. } => format!("Float({f:?})"),
        Recorded::Bool { b, .. } => format!("Bool({b})"),
        Recorded::String { text, .. } => format!("String({text:?})"),
        Recorded::Raw { r, .. } => format!("Raw({r:?})"),
        Recorded::None { .. } => "None".to_string(),
        other => format!("{other:?}"),
    }
}

/// A call as the call table records it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Call {
    function: String,
    entry_step: u64,
    /// `(parameter, value)` as [`shown`] renders it.
    args: Vec<(String, String)>,
    /// The name of each argument's type, in the order of `args`.
    arg_types: Vec<String>,
    /// The return value as [`shown`] renders it, or `void` for none.
    returned: String,
    /// The name of the return value's type, or `void` for none.
    returned_type: String,
}

/// A recording written and opened for reading.
struct Trace {
    reader: NimTraceReaderHandle,
    /// The `.ct` container, in the trace directory `flush_and_stop` returned.
    container: PathBuf,
    /// Removed after the reader above is closed (fields drop in order).
    _scratch: Scratch,
}

impl Trace {
    fn path(&self, id: u64) -> String {
        self.reader.path(id).expect("the path table holds the id")
    }

    fn varname(&self, id: u64) -> String {
        self.reader
            .varname(id)
            .expect("the variable-name table holds the id")
    }

    /// The path table, in id order.
    fn paths(&self) -> Vec<String> {
        (0..self.reader.path_count())
            .map(|id| self.path(id))
            .collect()
    }

    /// The execution stream, in order.
    fn exec(&self) -> Vec<Exec> {
        let count = self.reader.step_count();
        let len = count as usize;
        let (mut paths, mut lines, mut columns) = (vec![0; len], vec![0; len], vec![0; len]);
        self.reader
            .step_locations_with_columns(0, count, &mut paths, &mut lines, &mut columns)
            .expect("every step has a location");
        (0..len)
            .map(|n| {
                let record: Value = serde_json::from_str(
                    &self.reader.step_json(n as u64).expect("the step decodes"),
                )
                .expect("the step JSON parses");
                Exec {
                    kind: record["kind"].as_str().expect("a step kind").to_string(),
                    thread: record["thread_id"].as_u64(),
                    path: self.path(paths[n]),
                    line: lines[n],
                    column: columns[n],
                }
            })
            .collect()
    }

    /// The source positions of the execution stream, thread events left
    /// out.  The first is the writer's entry step, which it opens the
    /// recording with at the line of the program's first step or call.
    fn positions(&self) -> Vec<Position> {
        self.exec()
            .into_iter()
            .filter(|e| e.thread.is_none())
            .map(|e| (e.path, e.line, e.column))
            .collect()
    }

    /// The position of the execution-stream entry `step`.
    fn position_of(&self, step: u64) -> Position {
        let e = &self.exec()[step as usize];
        (e.path.clone(), e.line, e.column)
    }

    /// The values recorded at execution-stream entry `step`.
    fn values_at(&self, step: u64) -> Vec<Named> {
        (0..self.reader.step_value_count(step))
            .map(|i| {
                let (name, type_id, cbor) = self.reader.step_value(step, i).expect("the value");
                (
                    self.varname(name),
                    self.reader.type_name(type_id).expect("the value's type"),
                    shown(&decode_cbor_value_record(&cbor)),
                )
            })
            .collect()
    }

    /// The name of the type a value the call table holds refers to.  The
    /// addon writes only the variants [`shown`] spells out; any other is
    /// named by its variant instead, so a test that meets one says so.
    fn type_of(&self, value: &Recorded) -> String {
        let type_id = match value {
            Recorded::Int { type_id, .. }
            | Recorded::Float { type_id, .. }
            | Recorded::Bool { type_id, .. }
            | Recorded::String { type_id, .. }
            | Recorded::Raw { type_id, .. }
            | Recorded::None { type_id } => type_id.0 as u64,
            other => return format!("<untyped {other:?}>"),
        };
        self.reader
            .type_name(type_id)
            .expect("the type table holds the value's type")
    }

    /// The calls the program made (the writer's `<toplevel>` root left out).
    fn calls(&self) -> Vec<Call> {
        (0..self.reader.call_count())
            .map(|key| {
                let record: Value =
                    serde_json::from_str(&self.reader.call_json(key).expect("the call decodes"))
                        .expect("the call JSON parses");
                let function = self
                    .reader
                    .function(record["function_id"].as_u64().expect("a function id"))
                    .expect("the function table holds the call's function");
                let (args, arg_types) = record["args"]
                    .as_array()
                    .expect("an argument list")
                    .iter()
                    .map(|arg| {
                        let value = decode_cbor_value_record(&bytes(&arg["value"]));
                        (
                            (
                                self.varname(arg["varname_id"].as_u64().expect("a name id")),
                                shown(&value),
                            ),
                            self.type_of(&value),
                        )
                    })
                    .unzip();
                let (returned, returned_type) = match bytes(&record["return_value"]).as_slice() {
                    // `VoidReturnMarker` in codetracer-trace-format-nim's
                    // `call_stream.nim`: the call returned no value.
                    [0xff] => ("void".to_string(), "void".to_string()),
                    value => {
                        let value = decode_cbor_value_record(value);
                        (shown(&value), self.type_of(&value))
                    }
                };
                Call {
                    function,
                    entry_step: record["entry_step"].as_u64().expect("an entry step"),
                    args,
                    arg_types,
                    returned,
                    returned_type,
                }
            })
            .filter(|call| call.function != "<toplevel>")
            .collect()
    }

    /// The whole trace as the Rust split-stream reader reconstructs it.
    fn low_level(&self) -> Vec<TraceLowLevelEvent> {
        let mut ctfs = codetracer_ctfs::CtfsReader::open(&self.container)
            .expect("the CTFS reader opens the container");
        codetracer_trace_reader::split_stream_reader::read_trace_from_split_streams(&mut ctfs)
            .expect("the split-stream reader decodes the trace")
    }

    /// The function table: `(name, path, line)` in id order.
    fn functions(&self) -> Vec<(String, String, i64)> {
        self.low_level()
            .into_iter()
            .filter_map(|event| match event {
                TraceLowLevelEvent::Function(f) => {
                    Some((f.name, self.path(f.path_id.0 as u64), f.line.0))
                }
                _ => None,
            })
            .collect()
    }

    /// The type table: `(kind, name)`, sorted.
    fn types(&self) -> Vec<(String, String)> {
        let mut types: Vec<(String, String)> = self
            .low_level()
            .into_iter()
            .filter_map(|event| match event {
                TraceLowLevelEvent::Type(t) => Some((format!("{:?}", t.kind), t.lang_type)),
                _ => None,
            })
            .collect();
        types.sort();
        types
    }

    /// Every assignment: `(target, pass-by, source)`, the source spelled
    /// with the variables' names.
    fn assignments(&self) -> Vec<(String, String, String)> {
        self.low_level()
            .into_iter()
            .filter_map(|event| match event {
                TraceLowLevelEvent::Assignment(a) => Some((
                    self.varname(a.to.0 as u64),
                    format!("{:?}", a.pass_by),
                    self.rvalue(&a.from),
                )),
                _ => None,
            })
            .collect()
    }

    fn rvalue(&self, rvalue: &RValue) -> String {
        let name = |id: &codetracer_trace_types::VariableId| self.varname(id.0 as u64);
        match rvalue {
            RValue::Simple(id) => format!("Simple({})", name(id)),
            RValue::Compound(ids) => format!(
                "Compound([{}])",
                ids.iter().map(name).collect::<Vec<_>>().join(", ")
            ),
            RValue::FieldAccess { receiver, field } => {
                format!("FieldAccess({}.{field})", name(receiver))
            }
            RValue::IndexAccess { receiver, index } => {
                format!("IndexAccess({}[{index}])", name(receiver))
            }
            RValue::Literal => "Literal".to_string(),
            other => format!("{other:?}"),
        }
    }
}

/// A JSON array of byte values, as the reader's JSON views spell bytes.
fn bytes(value: &Value) -> Vec<u8> {
    value
        .as_array()
        .expect("a byte array")
        .iter()
        .map(|b| b.as_u64().expect("a byte") as u8)
        .collect()
}
