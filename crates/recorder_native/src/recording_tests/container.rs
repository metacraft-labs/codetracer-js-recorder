//! What the container and the trace directory hold besides the program's
//! events: the recording's metadata and capability flags, the member table,
//! the sources copied beside the container, and the formatted source views.

use super::*;
use codetracer_trace_writer::meta_dat::decode_meta_dat;
use codetracer_trace_writer_nim::MetaDatReader;

/// One file and one step at byte offset 4 of its first line.
fn one_step() -> Value {
    json!({
        "formatVersion": 1,
        "paths": ["/src/main.js"],
        "functions": [],
        "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 4}],
        "lineLengths": {"/src/main.js": [20]}
    })
}

/// The container names the recorded program and the working directory it
/// ran in, and a column-aware recording advertises column-aware steps,
/// column breakpoints and column motions.
#[test]
fn the_container_names_the_program_and_working_directory_and_advertises_columns() {
    let recording = Recording::start("meta", one_step());
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();

    assert_eq!(trace.reader.program(), PROGRAM);
    assert_eq!(
        PathBuf::from(trace.reader.workdir()),
        std::env::current_dir().expect("the working directory"),
    );
    assert!(trace.reader.has_column_aware_steps());
    assert!(trace.reader.supports_column_breakpoints());
    assert!(trace.reader.supports_column_motions());
    assert_eq!(
        trace.positions().last(),
        Some(&position("/src/main.js", 1, 5))
    );
}

/// The container names the recorder that wrote it: `meta.dat`'s
/// `recorder_id`, the field that names a recording's producer, is
/// `codetracer-js-recorder`.  So it is in a recording with events, whose
/// `meta.dat` the writer commits at the first record and never rewrites, and
/// in one without, whose `meta.dat` it writes at close.
///
/// `meta.dat` is read through the canonical CTFS reader (`read_ctfs_member`)
/// and decoded by the trace format's Rust decoder, then by the Nim reader
/// `ct print` uses.  In that order: for an empty field the Nim reader returns
/// a null pointer, on which `MetaDatReader::recorder_id` aborts.
#[test]
fn the_container_names_the_recorder_that_wrote_it() {
    let with_events = Recording::start("recorder-id", one_step());
    with_events.append(Batch::new().step(0, &[]));
    let without_events = Recording::start("recorder-id-empty", one_step());

    for trace in [with_events.finish(), without_events.finish()] {
        let container = trace.container.to_string_lossy().into_owned();
        let meta = read_ctfs_member(container, "meta.dat".to_string()).expect("meta.dat reads");
        let decoded = decode_meta_dat(&meta).expect("meta.dat decodes");
        assert_eq!(decoded.recorder_id, "codetracer-js-recorder");
        let nim = MetaDatReader::parse(&meta).expect("the Nim reader decodes meta.dat");
        assert_eq!(nim.recorder_id(), "codetracer-js-recorder");
    }
}

/// A recording made without column awareness (`columnAware: false`) records
/// lines only and advertises no column capability.
#[test]
fn a_recording_without_column_awareness_records_lines_only() {
    let recording = Recording::start_in(Scratch::new("lines-only"), one_step(), false);
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();

    assert!(!trace.reader.has_column_aware_steps());
    assert!(!trace.reader.supports_column_breakpoints());
    assert!(!trace.reader.supports_column_motions());
    assert_eq!(
        trace.positions(),
        vec![
            position("/src/main.js", 1, 0),
            position("/src/main.js", 1, 0)
        ],
    );
}

/// `list_ctfs_members` names every member of the container and
/// `read_ctfs_member` reads the one it is asked for, refusing -- by name --
/// one the container does not hold.
#[test]
fn the_member_api_lists_and_reads_the_containers_members() {
    let recording = Recording::start("members", one_step());
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();
    let container = trace.container.to_string_lossy().into_owned();

    let members = list_ctfs_members(container.clone()).expect("the members list");
    for expected in [
        "meta.dat",
        "paths.dat",
        "paths.off",
        "steps.dat",
        "values.dat",
        "calls.dat",
        "events.dat",
    ] {
        assert!(
            members.iter().any(|m| m == expected),
            "{expected} is missing from {members:?}"
        );
    }
    for member in &members {
        read_ctfs_member(container.clone(), member.clone())
            .unwrap_or_else(|e| panic!("{member} does not read: {e}"));
    }
    let paths =
        read_ctfs_member(container.clone(), "paths.dat".to_string()).expect("paths.dat reads");
    assert!(
        paths.windows(12).any(|w| w == b"/src/main.js"),
        "paths.dat names the recorded file"
    );
    let Err(refusal) = read_ctfs_member(container, "no-such-member.dat".to_string()) else {
        panic!("a member the container lacks is refused");
    };
    assert!(
        refusal.reason.contains("no-such-member.dat"),
        "{}",
        refusal.reason
    );
}

impl Trace {
    /// The sidecar directory `flush_and_stop` copies the sources into: the
    /// `files/` directory beside the container, in the trace directory.
    fn files(&self) -> PathBuf {
        self.container
            .parent()
            .expect("the container is in the trace directory")
            .join("files")
    }
}

/// The `files/` path a source at `absolute` is copied to: its absolute path
/// without the root (a POSIX `/`, or a Windows drive and separator).
fn copied(trace: &Trace, absolute: &Path) -> PathBuf {
    trace
        .files()
        .join(absolute.strip_prefix("/").expect("an absolute path"))
}

/// Each source the manifest lists is copied under the trace's `files/`
/// directory at its absolute path without the root: from the manifest's
/// `sourcesContent` when it has the file (even over what is on disk), else
/// from disk, else not at all.  A Windows path loses its drive the same way.
#[test]
fn sources_are_copied_beside_the_container_under_their_absolute_paths() {
    let scratch = Scratch::new("sources");
    let root = scratch.path().to_path_buf();
    let src = root.join("src");
    fs::create_dir_all(&src).expect("create the sources");
    fs::write(src.join("inline.js"), "stale();\n").expect("write a source");
    fs::write(src.join("disk.js"), "disk();\n").expect("write a source");
    let (inline, disk, gone) = (
        src.join("inline.js"),
        src.join("disk.js"),
        src.join("gone.js"),
    );
    let windows = root.join("win").join("app.js");
    let windows_path = format!("C:{}", windows.display());
    let manifest = json!({
        "formatVersion": 1,
        "paths": [inline, disk, gone, windows_path],
        "functions": [],
        "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}],
        "sourcesContent": {
            inline.to_string_lossy(): "inline();\n",
            windows_path.clone(): "win();\n"
        }
    });
    let recording = Recording::start_in(scratch, manifest, true);
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();

    let read = |path: PathBuf| fs::read_to_string(path).ok();
    assert_eq!(
        read(copied(&trace, &inline)).as_deref(),
        Some("inline();\n")
    );
    assert_eq!(read(copied(&trace, &disk)).as_deref(), Some("disk();\n"));
    assert!(!copied(&trace, &gone).exists());
    assert_eq!(read(copied(&trace, &windows)).as_deref(), Some("win();\n"));
    assert_eq!(
        fs::read_to_string(&inline).expect("the source is still there"),
        "stale();\n",
        "copying never writes over a source",
    );
}

/// One record of the container's alternate source-view table.
#[derive(Debug, PartialEq, Eq)]
struct SourceView {
    path_id: u64,
    /// `0` raw, `1` prettier_format, `2` black_format.
    view_kind: u8,
    view_name: String,
    content: String,
    sourcemap: String,
}

/// The container's source views, decoded as the trace format lays the table
/// out (`internal-files.md` §"Alternate Source Views"): a variable-size
/// record table, `srcviews.dat` holding the records and `srcviews.off` their
/// little-endian `u64` offsets (the first 0); each record a varint
/// `path_id`, a `u8` `view_kind`, then the view name, the content and the
/// source map, each a varint length and that many bytes.
///
/// No reader this crate links decodes the table, so the test decodes the
/// records itself; the members are read through the canonical CTFS reader
/// (`read_ctfs_member`).
fn source_views(trace: &Trace) -> Vec<SourceView> {
    let container = trace.container.to_string_lossy().into_owned();
    let member = |name: &str| -> Vec<u8> {
        read_ctfs_member(container.clone(), name.to_string())
            .unwrap_or_else(|e| panic!("{name}: {e}"))
            .to_vec()
    };
    let (data, offsets) = (member("srcviews.dat"), member("srcviews.off"));
    let offsets: Vec<usize> = offsets
        .chunks_exact(8)
        .map(|o| u64::from_le_bytes(o.try_into().expect("8 bytes")) as usize)
        .collect();
    offsets
        .windows(2)
        .map(|bounds| {
            let record = &data[bounds[0]..bounds[1]];
            let mut at = 0;
            let path_id = varint(record, &mut at);
            let view_kind = record[at];
            at += 1;
            SourceView {
                path_id,
                view_kind,
                view_name: text(record, &mut at),
                content: text(record, &mut at),
                sourcemap: text(record, &mut at),
            }
        })
        .collect()
}

/// An unsigned LEB128 varint at `*at`, which it advances past.
fn varint(record: &[u8], at: &mut usize) -> u64 {
    let mut value = 0u64;
    for shift in (0..64).step_by(7) {
        let byte = record[*at];
        *at += 1;
        value |= u64::from(byte & 0x7f) << shift;
        if byte & 0x80 == 0 {
            break;
        }
    }
    value
}

/// A varint length and that many bytes of UTF-8 text at `*at`, which it
/// advances past.
fn text(record: &[u8], at: &mut usize) -> String {
    let length = varint(record, at) as usize;
    let bytes = &record[*at..*at + length];
    *at += length;
    String::from_utf8(bytes.to_vec()).expect("UTF-8 text")
}

/// A formatted view the recorder's autoformat pass produced
/// (`<file>.fmt.js`, with its `<file>.fmt.js.map` source map, both in the
/// manifest's `extraFiles`) moves into the container's source-view table,
/// under the id of its path in the manifest, as a `prettier_format` view
/// named by its basename -- and is not written to `files/` as well.  Any
/// other extra file, a formatted view of a path the manifest does not list
/// included, is written to `files/`.
#[test]
fn a_formatted_view_moves_into_the_source_view_table_and_other_extra_files_stay_beside_it() {
    let scratch = Scratch::new("source-views");
    let root = scratch.path().to_path_buf();
    let (app, formatted) = (root.join("app.js"), root.join("lib.min.js.fmt.js"));
    let (sourcemap, notes, stray) = (
        root.join("lib.min.js.fmt.js.map"),
        root.join("notes.txt"),
        root.join("other.fmt.js"),
    );
    let map_text = r#"{"version":3,"sources":["lib.min.js"],"mappings":"AAAA"}"#;
    let manifest = json!({
        "formatVersion": 1,
        "paths": [app, formatted],
        "functions": [],
        "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}],
        "extraFiles": {
            formatted.to_string_lossy(): "formatted();\n",
            sourcemap.to_string_lossy(): map_text,
            notes.to_string_lossy(): "keep me\n",
            stray.to_string_lossy(): "other();\n"
        }
    });
    let recording = Recording::start_in(scratch, manifest, true);
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();

    assert_eq!(
        source_views(&trace),
        vec![SourceView {
            path_id: 1,
            view_kind: 1,
            view_name: "lib.min.js.fmt.js".to_string(),
            content: "formatted();\n".to_string(),
            sourcemap: map_text.to_string(),
        }],
    );
    assert!(
        !copied(&trace, &formatted).exists(),
        "the view is in the container"
    );
    assert!(
        !copied(&trace, &sourcemap).exists(),
        "its map is in the container"
    );
    assert_eq!(
        fs::read_to_string(copied(&trace, &notes)).ok().as_deref(),
        Some("keep me\n"),
    );
    assert_eq!(
        fs::read_to_string(copied(&trace, &stray)).ok().as_deref(),
        Some("other();\n"),
    );
}
