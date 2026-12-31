# codetracer-js-recorder

CodeTracer JavaScript / TypeScript recorder — full-state recording via
compile-time SWC instrumentation.

## Quick start

```bash
just build       # builds the Rust N-API addon + TypeScript packages
just test        # runs vitest + the CLI-convention shell guard
```

## Usage

```bash
# Instrument source files (no execution)
codetracer-js-recorder instrument <src> --out <dir>

# Instrument and run a program, producing a CTFS trace
codetracer-js-recorder record <file> [-o|--out-dir <dir>] [-- app-args...]
```

Examples:

```bash
# Record hello.js into ./ct-traces/ (the default)
codetracer-js-recorder record examples/hello.js

# Record into a specific output directory using the short flag
codetracer-js-recorder record examples/hello.js -o /tmp/my-traces

# Record an entry directory and pass app args after `--`
codetracer-js-recorder record ./src --out-dir ./traces -- --port 3000
```

## Exceptions

Every instrumented function body runs inside a guard,
`try { … } catch (e) { throw __ct.unwind ? __ct.unwind(fnId, e) : e; }`, so a
call that an exception leaves records its exit, with the exception, and the
steps after the `catch` are in the frame that runs them. The exception is
thrown on unchanged: the same object, with the stack it was created with. In
a browser recording the exit carries no value, because the browser runtime's
message has no field for an exception. A runtime older than the instrumenter,
which has no `unwind`, gets the exception unchanged and records no exit.

Two differences are visible:

- For an exception nobody catches, Node prints the line of the outermost
  guard's `throw __ct.unwind(…)` above the stack, not the program's `throw`.
  The stack below it is the error's own.
- WebKit's inspector report of an uncaught error (what Web Inspector and
  Playwright's `pageerror` show) names only the outermost frame. Chromium and
  Firefox are unchanged, and so is the error's `stack` in every engine.

Cost, measured on four real programs (a parser, a library's test fixtures, a
YAML round trip, a Markdown renderer) in Node 22: recorded, 0 to 4 % slower
(at most about 9 %), with 0.4 to 1.8 % more instructions. Instrumented code
run without recording costs about +3 % instructions, and up to about +12 %
for a program made of one-line functions.

## Output format: CTFS

The recorder always writes the canonical CodeTracer multi-stream
container — the `.ct` CTFS bundle — into `--out-dir`.  Like every
CodeTracer recorder, it writes no other trace format: there is **no
`--format` flag** and **no `CODETRACER_FORMAT` environment variable**.

For human-readable conversion of a recorded `.ct` bundle (debugging,
golden-snapshot fixtures, interop with non-CodeTracer tools), use
`ct print` shipped with [codetracer-trace-format-nim][trace-format-nim]:

```bash
# JSON view (high-level summary)
ct-print --json /path/to/traces/trace-1/<program>.ct

# Per-event JSON stream
ct-print --json-events /path/to/traces/trace-1/<program>.ct

# Plain-text summary
ct-print --summary /path/to/traces/trace-1/<program>.ct
```

## Output directory structure

Each recording is written to a `trace-<N>` directory of its own, `N` one
past the highest `trace-<N>` already in `<out-dir>`; earlier recordings are
kept. `record` prints the directory after "Trace written to:" (a plain
listing sorts `trace-10` before `trace-9`).

```
<out-dir>/
  trace-<N>/
    <program>.ct                  # canonical CTFS multi-stream container
    trace_metadata.json           # operational metadata for the `ct` CLI
    trace_paths.json              # operational paths sidecar
    files/                        # copied source files
```

The `trace_metadata.json` and `trace_paths.json` files are
**operational** sidecars consumed by the `ct` CLI to register the
trace; they are not duplicates of the trace event content.

## CLI flags

| Flag                   | Description                                         |
| ---------------------- | --------------------------------------------------- |
| `-o`, `--out-dir <dir>` | Trace output directory (default: `./ct-traces/`).  |
| `--include <glob>`     | Include only matching source files (repeatable).   |
| `--exclude <glob>`     | Exclude matching source files (repeatable).        |
| `--help`, `-h`         | Print help and exit.                               |
| `--version`, `-V`      | Print version and exit.                            |

Unknown flags (including the legacy `--format`) are rejected with an
"unexpected argument" diagnostic.

## Environment variables

Every CodeTracer recorder reads the same set of variables, each the
fallback for a CLI flag (the flag wins when both are given):

| Variable                              | CLI equivalent | Description                              |
| ------------------------------------- | -------------- | ---------------------------------------- |
| `CODETRACER_JS_RECORDER_OUT_DIR`      | `--out-dir`    | Trace output directory.                  |
| `CODETRACER_JS_RECORDER_DISABLED`     | —              | Set to `1` or `true` to skip recording.  |
| `CODETRACER_JS_RECORDER_INCLUDE`      | `--include`    | Comma-separated include glob patterns.   |
| `CODETRACER_JS_RECORDER_EXCLUDE`      | `--exclude`    | Comma-separated exclude glob patterns.   |

CLI flags always take precedence over environment variables.  When
`CODETRACER_JS_RECORDER_DISABLED` is truthy at the CLI layer, the
recorder writes no trace artefacts but still runs the target,
uninstrumented, with plain `node`, and exits with the target's exit
status, as it does when recording: 128+N when signal N kills the
target.  A CI pipeline that opts out of recording therefore still sees
the target fail.

## Repository layout

* `packages/cli` — CLI entry point.
* `packages/instrumenter` — Babel-based source-to-source
  instrumentation.
* `packages/runtime` — Runtime library injected into instrumented
  programs (event buffer, encoder, async-context tracker).
* `crates/recorder_native` — Rust N-API addon that consumes the
  runtime's event buffer and writes the CTFS container via
  `NimTraceWriter`.
* `tests/` — End-to-end + integration + benchmark tests.

## Convention compliance

This recorder implements the CodeTracer recorder conventions: CTFS-only
output (above), the environment-variable fallbacks listed under
"Environment variables", and a no-silent-skip shell guard at
`tests/verify-cli-convention-no-silent-skip.sh`, which `just test` and
`just lint` run (`just verify-cli-convention`): every assertion in it either
passes or fails loudly.

[trace-format-nim]: ../codetracer-trace-format-nim

## Direct-storage upload (Enterprise on-prem)

For Enterprise on-prem deployments, the recorder produces a
materialized CTFS bundle on the local filesystem and a separate
`codetracer-managed-upload direct-materialized-finalize` invocation
PUTs it directly to the customer's storage server, then posts a
metadata-only finalize to codetracer-ci. Trace bytes never traverse
the codetracer-ci control plane.

After the recorder produces the materialized artifact set:

```bash
codetracer-managed-upload direct-materialized-finalize \
  --storage-config /etc/codetracer/trace-storage.json \
  --recording-id "${SESSION_ID}" \
  --object-key-prefix "traces/${TENANT_ID}/${SESSION_ID}/javascript-direct" \
  --idempotency-key "${SESSION_ID}-javascript" \
  --artifact-dir "${RECORDER_OUT_DIR}" \
  --language javascript
```

`--storage-config` names the static storage configuration of the
deployment (where the customer's storage server is and how to authenticate to
it); the trace bytes go there, and the CodeTracer CI server receives only the metadata
of the finalized recording.

End-to-end coverage:
`StoragePolicyModelTests.e2e_js_recorder_materialized_direct_upload_with_static_config`
and the NixOS test
`codetracer-ci-rewrite-multitenant-infra-materialized-recorders-incus`
(live recorder running inside an Incus container per tenant).
