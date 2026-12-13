//! What the container and the trace directory hold besides the program's
//! events: the recording's metadata and capability flags, the member table,
//! the sources copied beside the container, and the formatted source views.

use super::*;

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
/// without the root (a POSIX `/`, or a Windows drive and separator), as
/// `files_dir_entry` places it. Only the path's named components are kept,
/// so the same helper works for a host path on every platform.
fn copied(trace: &Trace, absolute: &Path) -> PathBuf {
    let relative: PathBuf = absolute
        .components()
        .filter(|part| matches!(part, std::path::Component::Normal(_)))
        .collect();
    trace.files().join(relative)
}

/// Every file under `dir`, as `/`-separated paths relative to it, sorted.
fn files_under(dir: &Path) -> Vec<String> {
    fn walk(root: &Path, dir: &Path, out: &mut Vec<String>) {
        let Ok(entries) = fs::read_dir(dir) else {
            return;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            // `symlink_metadata`: a link is listed, never followed.
            let is_dir = fs::symlink_metadata(&path).is_ok_and(|m| m.is_dir());
            if is_dir {
                walk(root, &path, out);
            } else {
                let relative = path.strip_prefix(root).expect("under the root");
                let parts: Vec<String> = relative
                    .components()
                    .map(|part| part.as_os_str().to_string_lossy().into_owned())
                    .collect();
                out.push(parts.join("/"));
            }
        }
    }
    let mut out = Vec::new();
    walk(dir, dir, &mut out);
    out.sort();
    out
}

/// A recorded path that still carries a `..` component is copied under its
/// file name alone, inside `files/`. The instrumenter records absolute,
/// normalised paths, but the manifest is data: joined to `files/` as it
/// stands, such a path would write the copy beside the trace or above it.
/// A `\` separates components too, as it does where the trace is unpacked
/// on Windows.
#[test]
fn a_path_that_climbs_is_copied_under_its_file_name_inside_files() {
    let scratch = Scratch::new("climbing");
    let root = scratch.path().to_path_buf();
    let (relative, absolute, windows) = (
        "../../outside.js",
        "/src/../../../above.js",
        "..\\..\\windows.js",
    );
    let manifest = json!({
        "formatVersion": 1,
        "paths": [relative, absolute, windows],
        "functions": [],
        "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}],
        "sourcesContent": {
            relative: "outside();\n",
            absolute: "above();\n",
            windows: "windows();\n"
        }
    });
    let recording = Recording::start_in(scratch, manifest, true);
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();

    let files = trace.files();
    let read = |name: &str| fs::read_to_string(files.join(name)).ok();
    assert_eq!(read("outside.js").as_deref(), Some("outside();\n"));
    assert_eq!(read("above.js").as_deref(), Some("above();\n"));
    assert_eq!(read("windows.js").as_deref(), Some("windows();\n"));
    // Nothing else was written: not beside the trace, not above it.
    let trace_dir = files
        .parent()
        .and_then(|dir| dir.file_name())
        .expect("files/ is in the trace directory")
        .to_string_lossy()
        .into_owned();
    let sources: Vec<String> = files_under(&root)
        .into_iter()
        .filter(|path| path.ends_with(".js"))
        .collect();
    assert_eq!(
        sources,
        ["above.js", "outside.js", "windows.js"]
            .map(|name| format!("{trace_dir}/files/{name}"))
            .to_vec()
    );
}

/// A relative recorded path does not say what it is relative to, so its copy
/// comes from `sourcesContent` or not at all: the recorder never reads it
/// from its working directory (here the crate's, which has a `Cargo.toml`
/// that is not the recorded program's).
#[test]
fn a_relative_path_is_never_read_from_the_working_directory() {
    assert!(
        Path::new("Cargo.toml").is_file(),
        "fixture: the tests run in the crate's directory"
    );
    let manifest = json!({
        "formatVersion": 1,
        "paths": ["Cargo.toml", "rel/embedded.js"],
        "functions": [],
        "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}],
        "sourcesContent": {"rel/embedded.js": "embedded();\n"}
    });
    let recording = Recording::start("relative", manifest);
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();

    assert_eq!(files_under(&trace.files()), ["rel/embedded.js"]);
    assert_eq!(
        fs::read_to_string(trace.files().join("rel").join("embedded.js"))
            .expect("the embedded source is copied"),
        "embedded();\n"
    );
}

/// Only a regular file is read from disk. A FIFO the manifest names is not
/// opened: opening one waits for a writer, so stopping the recording would
/// hang. A directory and a device are not copied either.
#[cfg(unix)]
#[test]
fn only_a_regular_file_is_read_from_disk() {
    use std::time::{Duration, Instant};

    let scratch = Scratch::new("special-files");
    let fifo = scratch.path().join("pipe.js");
    let made = std::process::Command::new("mkfifo")
        .arg(&fifo)
        .status()
        .expect("run mkfifo");
    assert!(made.success(), "mkfifo {}", fifo.display());
    let directory = scratch.path().join("directory.js");
    fs::create_dir_all(&directory).expect("create the directory");
    let manifest = json!({
        "formatVersion": 1,
        "paths": [fifo, directory, "/dev/null"],
        "functions": [],
        "sites": [{"kind": "step", "pathIndex": 0, "line": 1, "col": 0}]
    });

    // Should the recorder open the FIFO after all, give it a writer after a
    // while, so that the test fails on the time it took instead of hanging.
    // Opening a FIFO for reading and writing does not wait (on Linux and
    // macOS), so the watchdog itself never blocks.
    let (done, finished) = std::sync::mpsc::channel::<()>();
    let writer_end = fifo.clone();
    let watchdog = std::thread::spawn(move || {
        if finished.recv_timeout(Duration::from_secs(10)).is_err() {
            let _ = fs::OpenOptions::new()
                .read(true)
                .write(true)
                .open(&writer_end);
        }
    });
    let started = Instant::now();
    let recording = Recording::start_in(scratch, manifest, true);
    recording.append(Batch::new().step(0, &[]));
    let trace = recording.finish();
    let took = started.elapsed();
    let _ = done.send(());
    watchdog.join().expect("the watchdog ends");

    assert!(
        took < Duration::from_secs(10),
        "stopping the recording waited on the FIFO for {took:?}"
    );
    assert_eq!(files_under(&trace.files()), Vec::<String>::new());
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
    // A Windows path the manifest names only through `sourcesContent`: a
    // made-up drive key, so it is the same on every host (a host path with
    // `C:` put in front is `C:C:\...` on Windows).
    let windows_path = "C:/ct-js-recorder-test/win/app.js".to_string();
    let windows = Path::new("/ct-js-recorder-test/win/app.js");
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
    assert_eq!(read(copied(&trace, windows)).as_deref(), Some("win();\n"));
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
