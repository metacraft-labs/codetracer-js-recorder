## Reprobuild dev env + build recipe for codetracer-js-recorder.
##
## Ships an npm package whose native addon is implemented in Rust +
## napi-rs. The recipe expresses the cargo build + test edges
## natively — no ``shell(command = "just ..."")`` delegations — so the
## engine sees each edge's inputs and outputs and can cache and invalidate
## them, which a delegated ``just`` call would hide from it.
##
## **Tool provisioning.** The engine refuses ``uses:`` declarations
## without a provisioning mode (it will not fall back to PATH
## implicitly), so the recipe declares one:
##
## * Linux / macOS: ``path``. The tools come from this repository's
##   flake dev shell (``useFlakeDevShell()`` below), the same Nix
##   toolchain ``nix develop`` and ``just`` use, so ``repro build``
##   and the Justfile build with one set of tools.
## * Windows: ``tarball``. There is no Nix; every tool in ``uses:``
##   has a Windows tarball entry in reprobuild's stdlib
##   (``repro_dsl_stdlib/packages/{rustc,cargo,gcc,nim,nimble,git,capnp,
##   zstd,zstd_dev,node,npm,just,sh,bash}.nim``), which the engine downloads
##   and verifies.
##
## ``--tool-provisioning=<mode>`` or ``REPRO_TOOL_PROVISIONING``
## overrides the default for one invocation.
##
## **ct-print.** The vitest suite ``just test`` runs decodes its recordings
## with ``ct-print`` from the sibling ``../codetracer-trace-format-nim``
## checkout (``tests/helpers/ct-print.ts``) and fails without it. The
## ``test`` collection builds it there through the sibling's own
## ``buildCtPrint`` constructor, so the compile flags stay in the
## repository that owns them and the engine supplies the declared C
## compiler and ``zstd-dev`` to the compile on every host. The ``test``
## collection's Vitest edge runs after it, and CI's ``just test
## (cross-check)`` step reads the same binary.
##
## **Same outputs and tests as the Justfile.** ``repro build`` must leave
## what ``just build`` leaves and ``repro test`` must run what ``just test``
## runs. So besides the cargo edges, ``default`` holds the npm install, the
## napi-rs binding (``crates/recorder_native/index.node``), one TypeScript
## compile per npm workspace (and each workspace's browser bundle) and the
## CLI's bin link, and ``test`` holds the whole Vitest suite and the
## convention guards, and builds the codetracer binaries the suite runs
## (``just build-codetracer-test-bins``, which ``just test`` leaves to its
## caller). Each is a direct edge with its own inputs and outputs, never
## ``npm run``, ``npx`` or a ``just`` recipe. ``just verify-repro-graph``
## (``tests/verify-repro-graph-equivalence.mjs``) compares the Justfile with
## this host's ``repro graph`` in both directions: a step either side lacks,
## a program, argument, input, output or variable that differs, and an order
## the Justfile implies. It builds and runs nothing, so it cannot see another
## platform's graph or whether an edge works.

import std/[os, tables]
import repro_project_dsl
import repro_dsl_stdlib/foreign_env

# The owning constructor of ``ct-print``. It lives in the sibling checkout
# this repository's cargo ``path`` dependencies already resolve at
# ``../codetracer-trace-format-nim``, and the tests read the binary it
# builds there.
import "../codetracer-trace-format-nim/build_writer_artifacts"

const traceFormatNimRoot = "../codetracer-trace-format-nim"

# The sibling checkouts of the Nim packages the trace format's ``.nimble``
# requires (``stew``, ``results``). ``ct-print`` is compiled against them and
# against nothing else: reprobuild runs every Nim compile without access to
# the host's ``~/.nimble``, so a compile that is not told where its packages
# are fails with ``cannot open file: results``. Both are pinned in
# ``repro.lock`` through the ``pinned:`` block below, so the compile reads
# fixed revisions of them.
const ctPrintNimDependencyRoots = ["../nim-stew", "../nim-results"]

type JsWorkspace = object
  ## One npm workspace (``packages/<name>``) and what its ``build`` script
  ## does: ``tsc``, then ``node scripts/bundle.mjs`` when ``bundles`` names
  ## the files that script writes (its ``outfile`` values, relative to the
  ## workspace).
  name: string
  deps: seq[string]  ## the workspaces its package.json depends on
  bundles: seq[string]

# The workspaces of the root package.json, in its order: ``npm run build
# --workspaces`` builds them one after another in this order, each after
# the workspaces it depends on. A workspace is listed after its
# dependencies, so the edges below can be built in one pass.
# ``tests/verify-repro-graph-equivalence.mjs`` checks this table against
# the package.json files and the bundle scripts.
const jsWorkspaces = [
  JsWorkspace(name: "instrumenter"),
  JsWorkspace(name: "instrumenter-core", deps: @["instrumenter"]),
  JsWorkspace(name: "runtime"),
  JsWorkspace(name: "boundary-format"),
  JsWorkspace(name: "runtime-browser", deps: @["boundary-format"]),
  JsWorkspace(name: "boundary-shim",
    deps: @["boundary-format", "instrumenter", "runtime-browser"],
    bundles: @["dist/boundary-shim.iife.js",
               "dist/boundary-shim-replay.iife.js"]),
  JsWorkspace(name: "cli", deps: @["boundary-shim", "instrumenter", "runtime"]),
  JsWorkspace(name: "boundary-replay",
    deps: @["boundary-format", "boundary-shim", "cli", "instrumenter"],
    bundles: @["dist/replay-runtime.iife.js"]),
  JsWorkspace(name: "boundary-conformance",
    deps: @["boundary-format", "boundary-shim", "boundary-replay"],
    bundles: @["dist/probe.iife.js"]),
  JsWorkspace(name: "express"),
  JsWorkspace(name: "vite-plugin", deps: @["boundary-shim", "instrumenter-core"]),
  JsWorkspace(name: "webpack-plugin", deps: @["instrumenter-core"]),
  JsWorkspace(name: "esbuild-plugin", deps: @["instrumenter-core"]),
  JsWorkspace(name: "rollup-plugin", deps: @["instrumenter-core"]),
]

# The variables the Vitest suite finds playwright-core, its browsers and the
# OpenTelemetry Python through (``tests/boundary/harness.ts``
# ``loadPlaywright``, ``tests/browser/error-report.test.ts``).
const testSuiteVariables = ["PLAYWRIGHT_CORE_PATH",
                            "PLAYWRIGHT_BROWSERS_PATH", "CT_OTEL_PYTHON"]

# Windows only (see the Vitest edge): the prefixes the reprobuild dev env
# publishes for the packages that supply them, and the assignments the
# Justfile's ``playwright_env`` and ``otel_env`` make from them, word for
# word; ``just verify-repro-graph`` compares the two on Windows. A value
# already set in the caller's environment wins, and an unset prefix fails
# the command, naming the cause.
const testSuitePrefixVariables = ["REPRO_PREFIX_PLAYWRIGHT",
                                  "REPRO_PREFIX_PYTHON3_OPENTELEMETRY"]
const windowsTestSuiteAssignments =
  "PLAYWRIGHT_CORE_PATH=\"${PLAYWRIGHT_CORE_PATH:-${REPRO_PREFIX_PLAYWRIGHT:?" &
  "is unset: run inside the reprobuild dev env (repro exec), whose " &
  "repro.nim declares playwright}}\" " &
  "PLAYWRIGHT_BROWSERS_PATH=\"${PLAYWRIGHT_BROWSERS_PATH:-0}\" " &
  "CT_OTEL_PYTHON=\"${CT_OTEL_PYTHON:-${REPRO_PREFIX_PYTHON3_OPENTELEMETRY:?" &
  "is unset: run inside the reprobuild dev env (repro exec), whose " &
  "repro.nim declares python3-opentelemetry}/python.exe}\""

package codetracer_js_recorder:
  defaultToolProvisioning (when defined(windows): tarball else: path)

  uses:
    "rustc >=1.85"
    "cargo >=1.85"
    # C compiler driver — rustc links through `cc`, and build scripts
    # (cc-rs, the Nim FFI) compile C. The stdlib's `cargo` lists `gcc` /
    # `clang` as sub-tools, so declaring it here puts it on every cargo
    # edge's PATH; a `uses:` entry for a tool that no edge lists puts it
    # on none.
    #
    # Windows links with MSVC, and still declares ``gcc``: the ct-print
    # edge ``build_writer_artifacts.buildCtPrint`` constructs compiles with
    # ``nim c``'s gcc back-end on every host but macOS and names ``gcc`` on
    # its edge, and the constructor refuses a package that does not declare
    # it (the module's "Native tool contract"). On the cargo edges it is
    # inert there: rustc and cc-rs drive MSVC for the ``*-windows-msvc``
    # target, and the Nim FFI build script passes ``--cc:vcc`` for it.
    when defined(macosx):
      "clang"
    else:
      "gcc"
    # Run by the build scripts of the dependency tree, not by cargo; the
    # cargo edges attach them explicitly (see "Build-script tools" below).
    "nim >=2.2 <3.0"
    "nimble"
    "git"
    "capnp"
    # At least the release the trace format's Windows build is held to, so
    # the lock records a version every platform's realization meets.
    "zstd >=1.5.6"
    # zstd.h + libzstd for the sibling ct-print edge
    # (``build_writer_artifacts.buildCtPrint`` compiles and links against
    # them; ``zstd`` is the CLI only). The constructor cannot provision a
    # tool from inside ``build:`` and refuses a recipe that omits it, on
    # every host: on Windows ``zstd-dev`` is a MinGW static ``libzstd.a``
    # for the ct-print edge's gcc back-end, beside the ``gcc`` above.
    "zstd-dev"
    # ``node`` + ``npm`` drive the napi-rs binding step. With MR2's
    # stdlib tarball entries the engine materialises a content-
    # addressed Node 20.x LTS prefix and surfaces ``node`` / ``npm``
    # from that prefix to the build edge.
    "node >=20"
    "npm"
    when not defined(windows):
      "pkg-config"
      "openssl"
    # Workspace siblings, resolved BY PATH: the addon's Cargo.toml
    # path-depends on codetracer-trace-format's crates (types, ctfs,
    # reader and the Nim-backed codetracer_trace_writer_nim, whose build
    # script compiles codetracer-trace-format-nim's Nim library). The
    # storage-contract conformance
    # test calls codetracer_ctfs::recorder_conformance. Naming them here
    # is what puts their pinned revisions in this repo's repro.lock.
    "codetracer-trace-format"
    "codetracer-trace-format-nim"
    # playwright-core and the headless Chromium the vitest suite drives
    # (``tests/boundary/harness.ts`` ``loadPlaywright``). On Linux and macOS
    # the flake dev shell supplies both from nixpkgs' ``playwright-driver``
    # and exports ``PLAYWRIGHT_CORE_PATH`` / ``PLAYWRIGHT_BROWSERS_PATH``.
    # On Windows the stdlib ``playwright`` package realizes playwright-core
    # with its pinned browser builds under ``<prefix>/.local-browsers/``,
    # Playwright's own hermetic layout, and sets no variables; the dev env
    # publishes the prefix as ``REPRO_PREFIX_PLAYWRIGHT`` and the Justfile
    # ``test`` recipe points the two variables at it (see there).
    # https://playwright.dev/docs/browsers#hermetic-install
    when defined(windows):
      "playwright"
    # A Python that imports the OpenTelemetry SDK, for the traced backend of
    # ``tests/browser/error-report.test.ts`` (``CT_OTEL_PYTHON``). On Linux
    # and macOS the flake dev shell exports it from nixpkgs'
    # ``python3.withPackages``. On Windows the stdlib ``python3-opentelemetry``
    # package realizes python.org's embeddable CPython with the SDK's pinned
    # wheels on its own search path (the same SDK version as the nixpkgs
    # one); the dev env publishes the prefix as
    # ``REPRO_PREFIX_PYTHON3_OPENTELEMETRY`` and the Justfile ``test`` recipe
    # points ``CT_OTEL_PYTHON`` at its ``python.exe`` (see there).
    when defined(windows):
      "python3-opentelemetry"
    # ``just`` and the shells its recipes run. CI's cross-check steps run
    # ``dev-exec just build`` and ``dev-exec just test`` on every leg
    # (``.github/workflows/ci-reprobuild.yml``). On Linux and macOS the
    # flake dev shell provides all three; on Windows there is no dev shell,
    # so the environment holds only what this block declares. ``just`` runs
    # each recipe line with ``sh``, and the recipes call ``bash`` scripts.
    "just"
    "sh"
    "bash"

  library codetracerJsRecorder

  # The sibling checkouts CI clones next to this one (``.github/sibling-repos``),
  # each at the revision this commit's ``repro.lock`` pins, refusing one the
  # lock does not pin. ``codetracer-trace-format`` and
  # ``codetracer-trace-format-nim`` are pinned through ``uses:`` above. The
  # rest are read by path and none is a producer the build consumes, so
  # ``pinned:`` records each in the lock at a fixed revision instead. A
  # sibling left out here is dropped from the lock by the next refresh, and
  # CI then has no revision to clone it at.
  pinned:
    # The Nim packages ct-print compiles against
    # (``ctPrintNimDependencyRoots``).
    "nim-stew"
    "nim-results"
    # The boundary replay tests run codetracer's ``ct-jsbound`` and
    # ``session-manager`` (``just build-codetracer-test-bins``), and
    # ``just verify-jsbound-vectors`` compares this repo's vendored jsbound
    # vectors with codetracer's.
    "codetracer"

  devEnv:
    when not defined(windows):
      useFlakeDevShell()

    activity "default"

  build:
    # ---- Native cargo build of the napi-rs addon ---------------------
    #
    # The Rust crate produces a cdylib that napi-rs renames to
    # `<addon>.<platform-suffix>.node` at packaging time. For the
    # `default` collection we materialise the cargo cdylib output;
    # the platform-suffix rename happens at gem-packing time (the
    # `package` collection's job, declared elsewhere).
    #
    # Path-mode caveat: the JS recorder's cargo crate lives at
    # ``crates/recorder_native/Cargo.toml`` (there is no workspace
    # ``Cargo.toml`` at the repo root). Pin the manifest path so cargo
    # finds it from the recipe's CWD (the repo root).
    #
    # Cargo names a cdylib after the platform's shared-library
    # convention: `lib<crate>.so` / `lib<crate>.dylib` on Linux and
    # macOS, `<crate>.dll` (no `lib` prefix) on Windows. The declared
    # output must match that file exactly, or the engine fails the
    # action for not producing what it declared.
    # https://doc.rust-lang.org/reference/linkage.html
    const addonFile =
      when defined(windows): "codetracer_js_recorder_native.dll"
      elif defined(macosx): "libcodetracer_js_recorder_native.dylib"
      else: "libcodetracer_js_recorder_native.so"
    const addonBinary = "crates/recorder_native/target/release/" & addonFile
    const cargoManifest = "crates/recorder_native/Cargo.toml"
    const cargoLockfile = "crates/recorder_native/Cargo.lock"

    let addonBuild = cargo.build(
      release = true,
      manifestPath = cargoManifest,
      actionId = "codetracer-js-recorder.cargo-build",
      extraInputs = @[
        cargoManifest, cargoLockfile,
        "crates/recorder_native/src"
      ],
      extraOutputs = @[addonBinary])

    # ---- Rust-side cargo tests ---------------------------------------

    let cargoTestsBuild = cargo.test(
      noRun = true,
      manifestPath = cargoManifest,
      actionId = "codetracer-js-recorder.cargo-test-build",
      extraInputs = @[cargoManifest, cargoLockfile,
                      "crates/recorder_native/src",
                      "crates/recorder_native/tests"],
      extraOutputs = @["crates/recorder_native/target/debug/deps"])

    let cargoTestsRun = cargo.test(
      manifestPath = cargoManifest,
      actionId = "codetracer-js-recorder.cargo-test-run",
      after = @[cargoTestsBuild.action],
      extraInputs = @[
        cargoManifest, cargoLockfile,
        "crates/recorder_native/src",
        "crates/recorder_native/tests",
        "crates/recorder_native/target/debug/deps"
      ])

    # ---- Build-script tools --------------------------------------------
    #
    # A cargo edge gets ``cargo``, ``rustc`` and the C compiler on its PATH
    # because the stdlib's ``cargo`` declares them as sub-tools. The tools a
    # crate's BUILD SCRIPT runs are not cargo's: the stdlib leaves them to
    # the recipe to attach at the call site
    # (``repro_dsl_stdlib/packages/cargo.nim``, ``executable cargo``), and
    # a ``uses:`` entry alone resolves a tool without putting it on any
    # edge. On Linux and macOS the dev shell's PATH masks a missing
    # attachment; on Windows (tarball provisioning) the build script fails
    # with "program not found". The build scripts of this crate's
    # dependency tree run:
    #
    # * ``codetracer_trace_writer_nim`` (a normal dependency, so every
    #   edge): ``nimble install --depsOnly``, which runs ``nim`` and clones
    #   the packages it lacks with ``git``, then ``nim e build_ffi.nims``,
    #   which runs ``nim c`` and through it the C compiler.
    # * ``codetracer_trace_format_capnp`` (reached only through the
    #   dev-dependency ``codetracer_trace_reader``, so the test edges
    #   only): ``capnpc`` runs ``capnp compile``.
    #
    # ``zstd-sys``, ``ring`` and ``napi-build`` need only the C compiler
    # (``cc-rs``), which cargo's sub-tools cover. ``cargo test`` without
    # ``--no-run`` first rebuilds whatever is stale, so the test-run edge
    # carries the test-build edge's tools.
    const nimFfiTools = ["nim", "nimble", "git"]
    appendRegisteredActionToolIdentityRefs(addonBuild.id, nimFfiTools)
    for action in [cargoTestsBuild.action, cargoTestsRun.action]:
      appendRegisteredActionToolIdentityRefs(action.id, nimFfiTools)
      appendRegisteredActionToolIdentityRefs(action.id, ["capnp"])

    # ---- ``ct-print`` for the vitest suite ---------------------------
    #
    # Its Nim packages come from the sibling checkouts named by
    # ``ctPrintNimDependencyRoots``, not from a nimble directory, so it reads
    # nothing the cargo build installs and needs no ordering after it.
    # Absolute and normalized, as ``buildCtPrint`` requires; it passes each
    # as a ``--path:`` and declares it an input of the compile. The provider
    # also runs this body once while it starts up, with no project root to
    # resolve them against; nothing that pass registers is kept, so it gets
    # no directories instead of relative ones the constructor would refuse.
    var ctPrintNimDependencyDirs: seq[string] = @[]
    if not providerStartupBodyActive():
      for dependencyRoot in ctPrintNimDependencyRoots:
        ctPrintNimDependencyDirs.add(
          normalizedPath(activeProviderProjectRoot() / dependencyRoot))
    let ctPrintBuild = buildCtPrint(traceFormatNimRoot,
      nimDependencyDirs = ctPrintNimDependencyDirs)

    # ---- npm dependencies ----------------------------------------------
    #
    # ``npm ci`` installs exactly what the committed package-lock.json
    # pins and refuses a lock that disagrees with a package.json, so a
    # build never rewrites the lock (``npm install`` may). It runs the
    # packages' lifecycle scripts: ``@swc/core`` and ``esbuild`` check or
    # fetch their native binaries in them. It owns ``node_modules``: it
    # deletes the directory first and every later edge reads it. The
    # stdlib's ``npm`` package has no typed CLI, so this is a shell edge. It
    # installs from the registry with the invoking user's npm configuration,
    # as ``just build`` does; the stdlib's ``node_package`` constructor
    # instead installs offline from a private cache it fills first, in a
    # copied work tree, which does not fit a workspace whose ``node_modules``
    # the later edges read in place.
    # https://docs.npmjs.com/cli/commands/npm-ci
    #
    # NO NODE EDGE IS EVER UP TO DATE. ``repro build`` runs this edge and
    # every edge after it again on each build, even with nothing changed. The
    # build report (``repro build --write-report``) gives the engine's
    # reasons, and no input that changes between runs is among them: this
    # edge publishes no cache record, so the next build finds none. Its
    # monitor fails closed on every Node process, because V8 maps writable
    # and executable memory for its compiled code ("linux anonymous
    # executable mprotect is writable"); on esbuild's postinstall check,
    # which runs a statically linked binary it cannot inject; and on the
    # connection to the registry. The engine also publishes no record for a
    # process that read entropy unless that tool is blessed, which ``node``
    # is not and a recipe may not declare, and its determinism probe never
    # admits an edge with a monitor loss. A monitor loss then turns off cache
    # hits for the rest of the session, so the edges after this one re-run
    # too; only an edge that runs before it, such as the cargo build, can be
    # found up to date. Isolating npm's cache, logs and configuration would
    # not change any of that, and the ``tsc`` edges, which never run npm,
    # would re-run for the same reasons.
    var npmManifests = @["package.json", "package-lock.json"]
    for ws in jsWorkspaces:
      npmManifests.add("packages/" & ws.name & "/package.json")
    let npmCi = shell(
      command = "npm ci",
      actionId = "codetracer-js-recorder.npm-ci",
      extraInputs = npmManifests,
      extraOutputs = @["node_modules"])

    # ---- napi-rs binding ------------------------------------------------
    #
    # What ``scripts/build-native.sh`` runs through ``npx``, run directly:
    # the installed napi-rs CLI through the declared ``node``. It builds the
    # crate with cargo and copies the cdylib to ``index.node``, the file
    # the runtime ``require``s. The ``default`` cargo edge above builds the
    # bare cdylib; this edge is the binding ``just build`` ships. cargo
    # runs the crate's build scripts, so the edge carries cargo's tools and
    # the build-script tools the cargo edges carry.
    # https://napi.rs/docs/cli/build
    #
    # It writes two more things it does not declare. napi rewrites the
    # committed ``crates/recorder_native/index.d.ts`` from the crate's
    # exports, a source file and not a build output, which a build of
    # unchanged sources leaves byte-identical. And cargo builds into
    # ``crates/recorder_native/target`` like the cargo edges above:
    # ``<host triple>/release`` for the binding (napi passes ``--target``),
    # ``release`` for the build scripts. cargo locks that directory while it
    # builds, so the edges never write it at the same time.
    const cCompiler = when defined(macosx): "clang" else: "gcc"
    let napiBuild = node(
      args = @["node_modules/@napi-rs/cli/dist/cli.js", "build", "--release",
               "--manifest-path", cargoManifest,
               "--output-dir", "crates/recorder_native/"],
      actionId = "codetracer-js-recorder.napi-build",
      after = @[npmCi],
      extraInputs = @["package.json", cargoManifest, cargoLockfile,
                      "crates/recorder_native/build.rs",
                      "crates/recorder_native/src"],
      extraOutputs = @["crates/recorder_native/index.node"])
    appendRegisteredActionToolIdentityRefs(napiBuild.id,
      ["cargo", "rustc", cCompiler])
    appendRegisteredActionToolIdentityRefs(napiBuild.id, nimFfiTools)

    # ---- TypeScript workspaces --------------------------------------------
    #
    # ``npm run build --workspaces`` as one edge per step of each
    # workspace's ``build`` script: the installed TypeScript compiler on
    # the workspace's tsconfig, which writes its ``dist``, then the bundle
    # script where there is one. Each step runs after the whole build of
    # every workspace it depends on, the order npm builds them in.
    # https://www.typescriptlang.org/docs/handbook/compiler-options.html
    var workspaceBuilds = initTable[string, seq[BuildActionDef]]()
    var shippingProducers = @[npmCi, napiBuild]
    for ws in jsWorkspaces:
      let dir = "packages/" & ws.name
      var after = @[npmCi]
      for dep in ws.deps:
        after.add(workspaceBuilds[dep])
      let compile = node(
        args = @["node_modules/typescript/bin/tsc", "-p", dir],
        actionId = "codetracer-js-recorder.tsc." & ws.name,
        after = after,
        extraInputs = @[dir & "/src", dir & "/tsconfig.json",
                        dir & "/package.json"],
        extraOutputs = @[dir & "/dist"])
      var edges = @[compile]
      if ws.bundles.len > 0:
        var outfiles: seq[string] = @[]
        for outfile in ws.bundles:
          outfiles.add(dir & "/" & outfile)
        edges.add(node(
          args = @[dir & "/scripts/bundle.mjs"],
          actionId = "codetracer-js-recorder.bundle." & ws.name,
          after = after & @[compile],
          extraInputs = @[dir & "/scripts/bundle.mjs", dir & "/src"],
          extraOutputs = outfiles))
      # An edge that names no tool gets the caller's whole PATH; naming
      # ``node`` gives it the declared Node and nothing else, as on the
      # edges that name their tools.
      for edge in edges:
        appendRegisteredActionToolIdentityRefs(edge.id, ["node"])
      workspaceBuilds[ws.name] = edges
      shippingProducers.add(edges)

    # ---- The CLI on node_modules/.bin -------------------------------------
    #
    # ``npm ci`` runs before the CLI is compiled, finds no
    # ``packages/cli/dist/index.js`` and links no bin for it, so ``just
    # build`` links it again once it is built and then checks the link
    # (``tests/verify-cli-bin-linked.sh`` says why it matters). The link is
    # declared as this edge's output although it lies inside ``npm ci``'s
    # ``node_modules``: this edge is what writes it, and it runs after every
    # run of ``npm ci``, which deletes the directory first.
    let cliBinLink = shell(
      command = "npm rebuild --ignore-scripts @codetracer/cli",
      actionId = "codetracer-js-recorder.cli-bin-link",
      after = @[npmCi] & workspaceBuilds["cli"],
      extraInputs = @["packages/cli/package.json"],
      extraOutputs = @["node_modules/.bin/codetracer-js-recorder"])
    let cliBinCheck = shell(
      command = "bash tests/verify-cli-bin-linked.sh",
      actionId = "codetracer-js-recorder.verify-cli-bin-linked",
      after = shippingProducers & @[cliBinLink],
      extraInputs = @["tests/verify-cli-bin-linked.sh"])

    discard collect("default",
      @[addonBuild] & shippingProducers & @[cliBinLink, cliBinCheck])

    # ---- codetracer's test binaries ---------------------------------------
    #
    # The boundary replay tests run two binaries from the codetracer sibling
    # checkout (``tests/boundary/siblings.ts``): ``session-manager``, whose
    # ``record-web`` writes a materialised trace, and ``ct-jsbound``, which
    # assembles uploaded batches into a recording. A test that finds neither
    # the binary nor its variable fails, naming the build command. ``just
    # test`` expects them built beforehand (CI runs ``just
    # build-codetracer-test-bins`` first); ``repro test`` builds them itself,
    # with that recipe's arguments and at the paths the tests look in, before
    # the Vitest suite. Both crates path-depend on the codetracer-trace-format
    # sibling, whose writer and reader compile a Cap'n Proto schema at build
    # time, so the edges carry ``capnp`` as the cargo test edges do.
    # https://doc.rust-lang.org/cargo/commands/cargo-build.html
    const exeSuffix = when defined(windows): ".exe" else: ""
    var codetracerTestBins: seq[BuildActionDef] = @[]
    for (bin, crate) in [
        ("ct-jsbound", "../codetracer/libs/jsbound"),
        ("session-manager", "../codetracer/src/backend-manager")]:
      let binBuild = cargo.build(
        locked = true,
        bin = bin,
        manifestPath = crate & "/Cargo.toml",
        targetDir = crate & "/target",
        actionId = "codetracer-js-recorder.codetracer-test-bin." & bin,
        extraInputs = @[crate & "/Cargo.toml", crate & "/Cargo.lock",
                        crate & "/src"],
        extraOutputs = @[crate & "/target/debug/" & bin & exeSuffix])
      appendRegisteredActionToolIdentityRefs(binBuild.id, ["capnp"])
      codetracerTestBins.add(binBuild)

    # ---- Vitest and the convention guards ---------------------------------
    #
    # ``npm test``: the whole Vitest suite, run directly with no filter,
    # worker, retry or timeout change, then the guards its ``test:verify-*``
    # scripts run (``just test`` runs them again as ``just verify-*``). Each
    # runs after every shipping output it tests: the tests load
    # ``index.node`` and the workspaces' ``dist``, run the CLI, decode
    # recordings with ct-print and replay them with the codetracer binaries.
    # https://vitest.dev/guide/cli
    #
    # The suite finds playwright-core, its browsers and the OpenTelemetry
    # Python through ``testSuiteVariables`` (see the Justfile's
    # ``playwright_env`` and ``otel_env``). On Linux and macOS the flake dev
    # shell exports them and ``just test`` takes them from its caller; so does
    # this edge, which names them as passed through: an edge inherits the
    # caller's environment unless the engine launches it hermetically (as
    # with the portable cache), and then it gets only the host variables it
    # names. On Windows ``just test`` sets them itself, from the
    # prefixes the reprobuild dev env publishes as ``REPRO_PREFIX_PLAYWRIGHT``
    # and ``REPRO_PREFIX_PYTHON3_OPENTELEMETRY``. A typed edge cannot: the
    # engine hands an edge a tool's bin directory on PATH, never its prefix,
    # and has no accessor for one (reprobuild's own ``openssl_layout`` names
    # the missing ``toolPrefix``). So on Windows the edge runs the same
    # command through ``sh`` with the Justfile's assignments
    # (``windowsTestSuiteAssignments``), passing the two prefix variables
    # through from the dev env as ``just test`` reads them, and failing as it
    # does when they are unset. ``just verify-repro-graph`` holds the
    # assignments to the Justfile's on Windows and the passed-through names
    # on every host.
    const vitestArgs = ["node_modules/vitest/vitest.mjs", "run"]
    let vitestAfter = shippingProducers & @[cliBinLink, ctPrintBuild] &
      codetracerTestBins
    let vitestInputs = @["vitest.config.ts", "tests", "test-programs"]
    when defined(windows):
      let vitestRun = shell(
        command = windowsTestSuiteAssignments & " node " & vitestArgs[0] &
          " " & vitestArgs[1],
        actionId = "codetracer-js-recorder.vitest",
        after = vitestAfter,
        extraInputs = vitestInputs)
      appendRegisteredActionEnvPassthrough(vitestRun.id,
        @testSuiteVariables & @testSuitePrefixVariables)
    else:
      let vitestRun = node(
        args = @vitestArgs,
        actionId = "codetracer-js-recorder.vitest",
        after = vitestAfter,
        extraInputs = vitestInputs)
      appendRegisteredActionToolIdentityRefs(vitestRun.id,
        ["npm", "sh", "bash", "git"])
      appendRegisteredActionEnvPassthrough(vitestRun.id, testSuiteVariables)

    var testGates = @[cargoTestsRun.action, ctPrintBuild] &
      codetracerTestBins & @[vitestRun]
    for guard in [
        ("verify-cli-convention", "tests/verify-cli-convention-no-silent-skip.sh", ""),
        ("verify-request-spans", "tests/verify-request-spans-no-silent-skip.sh", ""),
        ("verify-jsbound-vectors", "scripts/vendor-jsbound-vectors.sh", " --check")]:
      testGates.add(shell(
        command = "bash " & guard[1] & guard[2],
        actionId = "codetracer-js-recorder." & guard[0],
        after = shippingProducers,
        extraInputs = @[guard[1]]))

    discard collect("test", testGates)
