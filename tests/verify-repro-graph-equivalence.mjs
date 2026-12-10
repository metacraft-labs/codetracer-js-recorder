#!/usr/bin/env node
// verify-repro-graph-equivalence.mjs -- check that the Repro recipe builds
// and tests what `just build` and `just test` do.
//
// The repository has two front doors: the Justfile (`just build`,
// `just test`) and the Repro recipe in repro.nim (`repro build` builds its
// `default` collection, `repro test` its `test` collection). Both must
// produce the same shipping outputs and run the same tests. This check reads
// both and fails when the recipe leaves out a step the Justfile runs:
//
//   1. It expands `just build` and `just test` from
//      `just --dump --dump-format json` (recipe dependencies and nested
//      `just <recipe>` lines included) into the commands they run.
//   2. It maps every command to the graph edge that must stand for it:
//      `npm install` to an immutable `npm ci` edge, `scripts/build-native.sh`
//      to a direct napi-rs CLI edge with the script's own arguments,
//      `npm run build` to one TypeScript compiler edge per workspace in
//      package.json (plus its bundle script), `npm test` to the root `test`
//      script's steps, and the guard scripts to edges that run them as
//      written. A command it has no mapping for fails the check, so a step
//      added to the Justfile cannot go unnoticed.
//   3. It renders `repro graph default --json` and `repro graph test --json`
//      (this builds and runs nothing) and checks that every expected edge is
//      in its collection, with the arguments, inputs, outputs and ordering
//      the Justfile implies, and that no edge delegates to `just`, `npx`,
//      `npm run` or the build wrapper script.
//
// Usage:
//   node tests/verify-repro-graph-equivalence.mjs [--graph <collection>=<file>]...
//
//   --graph default=<file>  read the `default` graph from <file> (written by
//                           `repro graph default --json`) instead of running
//                           repro; likewise for `test`.
//
// Environment:
//   REPRO  the repro CLI (default: `repro` on PATH)
//   JUST   the just CLI (default: `just` on PATH)
//
// Exit codes:
//   0  every step of `just build` and `just test` has its edge
//   1  at least one edge is missing or wrong (each problem is listed)
//   2  the check could not run (a tool is missing, a graph did not render)
//
// This is deliberately not a Vitest test: `npm test` runs where no repro CLI
// is installed, and what it checks is the recipe, not the packages.
//
// Formats it reads:
//   - `just --dump --dump-format json`: https://just.systems/man/en/
//     (a recipe's `body` is a list of lines, each a list of fragments: a
//     string is text, an array is an `{{interpolation}}`).
//   - `repro graph --json` (schema `reprobuild.graph.build.v1`): `actions`,
//     each with `id`, `deps`, `argv`, `cwd`, `inputs` and `outputs` (an
//     input or output is relative to the action's `cwd` unless absolute).

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GRAPH_SCHEMA = "reprobuild.graph.build.v1";
const COLLECTIONS = ["default", "test"];

/** The check could not run: exit 2, not 1. */
class SetupError extends Error {}

// ---------------------------------------------------------------------------
// Reading the repository
// ---------------------------------------------------------------------------

function readText(rel) {
  try {
    return readFileSync(path.join(ROOT, rel), "utf8");
  } catch (err) {
    throw new SetupError(`cannot read ${rel}: ${err.message}`);
  }
}

function readJson(rel) {
  try {
    return JSON.parse(readText(rel));
  } catch (err) {
    if (err instanceof SetupError) throw err;
    throw new SetupError(`${rel} is not valid JSON: ${err.message}`);
  }
}

/** Runs a tool in the repository root and returns its stdout. */
function runTool(tool, args) {
  const result = spawnSync(tool, args, {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 1024 * 1024 * 1024,
  });
  if (result.error) {
    throw new SetupError(`cannot run '${tool}': ${result.error.message}`);
  }
  if (result.status !== 0) {
    const stderr = (result.stderr ?? "").trim().split("\n").slice(-20);
    throw new SetupError(
      `'${tool} ${args.join(" ")}' exited ${result.status ?? result.signal}:\n` +
        stderr.map((line) => `    ${line}`).join("\n"),
    );
  }
  return result.stdout;
}

/** Splits a script step such as `tsc && node scripts/bundle.mjs`. */
function steps(script) {
  return script
    .split("&&")
    .map((step) => step.trim())
    .filter((step) => step.length > 0);
}

function words(command) {
  return command.trim().split(/\s+/);
}

/**
 * The workspaces of the root package.json, in its order, each with the
 * steps of its `build` script and the workspaces it depends on.
 */
function readWorkspaces(rootPackage) {
  const dirs = rootPackage.workspaces;
  if (!Array.isArray(dirs) || dirs.length === 0) {
    throw new SetupError("package.json declares no workspaces");
  }
  const workspaces = dirs.map((dir) => {
    const manifest = readJson(path.posix.join(dir, "package.json"));
    return {
      dir: path.posix.normalize(dir),
      name: manifest.name,
      build: steps(manifest.scripts?.build ?? ""),
      dependencyNames: Object.keys({
        ...manifest.dependencies,
        ...manifest.devDependencies,
        ...manifest.peerDependencies,
        ...manifest.optionalDependencies,
      }),
    };
  });
  const byName = new Map(workspaces.map((ws) => [ws.name, ws]));
  for (const ws of workspaces) {
    ws.dependencies = ws.dependencyNames
      .filter((name) => byName.has(name))
      .map((name) => byName.get(name));
  }
  return { workspaces, byName };
}

/**
 * The arguments `scripts/build-native.sh` passes to `npx napi`, with its
 * `$crate_dir` substituted. The direct napi edge must pass the same ones.
 */
function readNapiArgs() {
  const script = readText("scripts/build-native.sh");
  const crateDir = /^crate_dir="([^"$]+)"$/m.exec(script)?.[1];
  if (!crateDir) {
    throw new SetupError('scripts/build-native.sh: no crate_dir="..." line');
  }
  const joined = script.replace(/\\\n\s*/g, " ");
  const line = /^npx napi (.+)$/m.exec(joined)?.[1];
  if (!line) {
    throw new SetupError("scripts/build-native.sh: no `npx napi ...` line");
  }
  return words(line.replaceAll('"', "").replaceAll("$crate_dir", crateDir));
}

/** The output files a workspace's bundle script names (`outfile: "..."`). */
function readBundleOutfiles(ws) {
  const rel = path.posix.join(ws.dir, "scripts/bundle.mjs");
  const outfiles = [...readText(rel).matchAll(/outfile:\s*"([^"]+)"/g)].map(
    (match) => path.posix.join(ws.dir, match[1]),
  );
  if (outfiles.length === 0) {
    throw new SetupError(`${rel} names no outfile`);
  }
  return outfiles;
}

/**
 * The commands `just <recipe>` runs, in order: its dependencies first, then
 * its body, with a nested `just <recipe>` line expanded in place.
 * Interpolations (`{{playwright_env}}`) only set variables for a command,
 * on Windows; they are dropped.
 */
function justCommands(dump, recipeName, chain = []) {
  if (chain.includes(recipeName)) {
    throw new SetupError(
      `just recipes call each other in a cycle: ${chain.join(" -> ")}`,
    );
  }
  const recipe = dump.recipes?.[recipeName];
  if (!recipe)
    throw new SetupError(`the Justfile has no recipe '${recipeName}'`);
  const via = [...chain, recipeName];
  if (recipe.shebang) {
    return [{ command: `<script recipe ${recipeName}>`, via }];
  }
  const commands = [];
  for (const dependency of recipe.dependencies ?? []) {
    commands.push(...justCommands(dump, dependency.recipe, via));
  }
  for (const line of recipe.body ?? []) {
    const text = line
      .map((fragment) => (typeof fragment === "string" ? fragment : ""))
      .join("")
      .trim()
      .replace(/^[@-]+/, "")
      .trim();
    if (text.length === 0) continue;
    const nested = /^just\s+([A-Za-z0-9_-]+)$/.exec(text);
    if (nested) {
      commands.push(...justCommands(dump, nested[1], via));
    } else {
      commands.push({ command: text, via });
    }
  }
  return commands;
}

// ---------------------------------------------------------------------------
// Reading a graph
// ---------------------------------------------------------------------------

function loadGraph(collection, files) {
  let text;
  if (files.has(collection)) {
    try {
      text = readFileSync(files.get(collection), "utf8");
    } catch (err) {
      throw new SetupError(
        `cannot read the ${collection} graph: ${err.message}`,
      );
    }
  } else {
    text = runTool(process.env.REPRO || "repro", [
      "graph",
      collection,
      "--json",
    ]);
  }
  let graph;
  try {
    graph = JSON.parse(text);
  } catch (err) {
    throw new SetupError(`the ${collection} graph is not JSON: ${err.message}`);
  }
  if (graph.schemaId !== GRAPH_SCHEMA || !Array.isArray(graph.actions)) {
    throw new SetupError(
      `the ${collection} graph is not a ${GRAPH_SCHEMA} graph (schemaId ${graph.schemaId})`,
    );
  }
  const base = graph.projectRoot || ROOT;
  const actions = graph.actions.map((raw) => new Action(raw, base));
  return { collection, actions, byId: new Map(actions.map((a) => [a.id, a])) };
}

/** One graph edge, with its paths made relative to the project root. */
class Action {
  constructor(raw, base) {
    this.id = raw.id;
    this.deps = raw.deps ?? [];
    this.argv = raw.argv ?? [];
    this.cwd = raw.cwd || base;
    this.base = base;
    this.inputs = new Set((raw.inputs ?? []).map((p) => this.rel(p)));
    this.outputs = new Set((raw.outputs ?? []).map((p) => this.rel(p)));
    this.words = commandWords(this.argv);
    this.viaShell =
      this.words.length > 0 &&
      this.words[0] !== path.basename(this.argv[0] ?? "");
  }

  /** `p` (absolute, or relative to the action's cwd) relative to the root. */
  rel(p) {
    const rel = path.relative(this.base, path.resolve(this.cwd, p));
    return rel.split(path.sep).join("/") || ".";
  }

  /** Whether word `i` of the command names the root-relative path `want`. */
  names(i, want) {
    return i < this.words.length && this.rel(this.words[i]) === want;
  }

  /** The value of `--flag v` / `--flag=v` / `-f v` in the command. */
  option(...flags) {
    for (let i = 0; i < this.words.length; i++) {
      const word = this.words[i];
      if (flags.includes(word)) return this.words[i + 1];
      for (const flag of flags) {
        if (word.startsWith(`${flag}=`)) return word.slice(flag.length + 1);
      }
    }
    return undefined;
  }

  toString() {
    return `${this.id} (${this.words.join(" ")})`;
  }
}

/**
 * The command an edge runs, as words: the program's base name, then its
 * arguments. An `sh -c "<command>"` edge (the stdlib `shell`) counts as the
 * command it runs, so a guard reads the same however it is invoked.
 */
function commandWords(argv) {
  if (argv.length === 0) return [];
  const program = path.basename(argv[0]).replace(/\.(exe|cmd)$/i, "");
  if (
    (program === "sh" || program === "bash") &&
    argv[1] === "-c" &&
    typeof argv[2] === "string"
  ) {
    return [...words(argv[2]), ...argv.slice(3)];
  }
  return [program, ...argv.slice(1)];
}

/** Every edge `action` depends on, directly or not. */
function prerequisites(graph, action) {
  const seen = new Set();
  const stack = [...action.deps];
  while (stack.length > 0) {
    const id = stack.pop();
    if (seen.has(id)) continue;
    seen.add(id);
    stack.push(...(graph.byId.get(id)?.deps ?? []));
  }
  return seen;
}

// ---------------------------------------------------------------------------
// What each Justfile step must be in the graph
// ---------------------------------------------------------------------------

/**
 * An expected edge: `find` picks it out of a graph, `check` lists what is
 * wrong with it, `producer` marks the edges that write shipping outputs
 * (every test gate must come after all of them).
 */
function expectation(
  key,
  describe,
  find,
  check,
  { producer = false, after = [] } = {},
) {
  return { key, describe, find, check, producer, after };
}

function missingIn(set, wanted, what) {
  return wanted
    .filter((p) => !set.has(p))
    .map((p) => `does not declare ${what} ${p}`);
}

function installEdge(workspaces) {
  const manifests = workspaces.map((ws) =>
    path.posix.join(ws.dir, "package.json"),
  );
  return expectation(
    "npm-ci",
    "the npm dependency install (`npm ci`)",
    (a) =>
      a.words[0] === "npm" && (a.words[1] === "ci" || a.words[1] === "install"),
    (a) => [
      ...(a.words[1] === "ci"
        ? []
        : ["installs with `npm install`, not the immutable `npm ci`"]),
      ...(a.words.includes("--ignore-scripts")
        ? ["ignores the packages' lifecycle scripts"]
        : []),
      ...missingIn(
        a.inputs,
        ["package.json", "package-lock.json", ...manifests],
        "the input",
      ),
      ...missingIn(a.outputs, ["node_modules"], "the output"),
    ],
    { producer: true },
  );
}

function napiEdge(install) {
  const napiArgs = readNapiArgs();
  const crateDir = path.posix.dirname(
    napiArgs[napiArgs.indexOf("--manifest-path") + 1] ??
      "crates/recorder_native/Cargo.toml",
  );
  return expectation(
    "napi-build",
    `the napi-rs binding build (\`napi ${napiArgs.join(" ")}\`, run directly)`,
    (a) =>
      a.words[0] === "node" &&
      a.names(1, "node_modules/@napi-rs/cli/dist/cli.js"),
    (a) => {
      const problems = [];
      const args = a.words.slice(2);
      const same =
        args.length === napiArgs.length &&
        args.every(
          (arg, i) =>
            arg === napiArgs[i] ||
            (arg.includes("/") && a.rel(arg) === a.rel(napiArgs[i])),
        );
      if (!same)
        problems.push(
          `runs napi with '${args.join(" ")}', not '${napiArgs.join(" ")}'`,
        );
      problems.push(
        ...missingIn(a.outputs, [`${crateDir}/index.node`], "the output"),
        ...missingIn(
          a.inputs,
          [
            `${crateDir}/Cargo.toml`,
            `${crateDir}/Cargo.lock`,
            `${crateDir}/src`,
          ],
          "the input",
        ),
      );
      return problems;
    },
    { producer: true, after: [install] },
  );
}

function tscEdge(ws, after) {
  return expectation(
    `tsc:${ws.dir}`,
    `the TypeScript compile of ${ws.dir}`,
    (a) =>
      a.words[0] === "node" &&
      a.names(1, "node_modules/typescript/bin/tsc") &&
      [ws.dir, `${ws.dir}/tsconfig.json`].includes(
        a.rel(a.option("-p", "--project") ?? ""),
      ),
    (a) => [
      ...missingIn(a.outputs, [`${ws.dir}/dist`], "the output"),
      ...missingIn(
        a.inputs,
        [`${ws.dir}/src`, `${ws.dir}/tsconfig.json`, `${ws.dir}/package.json`],
        "the input",
      ),
    ],
    { producer: true, after },
  );
}

function bundleEdge(ws, after) {
  const script = path.posix.join(ws.dir, "scripts/bundle.mjs");
  const outfiles = readBundleOutfiles(ws);
  return expectation(
    `bundle:${ws.dir}`,
    `the browser bundle of ${ws.dir} (\`node ${script}\`)`,
    (a) => a.words[0] === "node" && a.names(1, script),
    (a) => [
      ...(a.words.length === 2
        ? []
        : [`passes extra arguments: ${a.words.slice(2).join(" ")}`]),
      ...missingIn(a.outputs, outfiles, "the output"),
    ],
    { producer: true, after },
  );
}

/**
 * The edges `npm run build` stands for, in workspace order. A build step
 * with no mapping is added to `unmapped`.
 */
function workspaceBuildEdges(workspaces, install, unmapped) {
  const edgesOf = new Map();
  const all = [];
  for (const ws of workspaces) {
    const dependencyEdges = ws.dependencies.flatMap((dep) => {
      const edges = edgesOf.get(dep.dir);
      if (!edges) {
        throw new SetupError(
          `${ws.dir} depends on ${dep.dir}, which package.json lists after it: ` +
            "`npm run build --workspaces` would build them in the wrong order",
        );
      }
      return edges;
    });
    const own = [];
    for (const step of ws.build) {
      const after = [install, ...dependencyEdges, ...own];
      if (step === "tsc") {
        own.push(tscEdge(ws, after));
      } else if (step === "node scripts/bundle.mjs") {
        own.push(bundleEdge(ws, after));
      } else {
        unmapped.push(`\`${step}\` (the build script of ${ws.dir})`);
      }
    }
    if (ws.build.length === 0)
      unmapped.push(`the missing build script of ${ws.dir}`);
    edgesOf.set(ws.dir, own);
    all.push(...own);
  }
  return all;
}

/** An edge that runs `command` exactly as written (a guard, a check). */
function commandEdge(command, after) {
  const want = words(command);
  return expectation(
    `run:${command}`,
    `\`${command}\``,
    (a) =>
      a.words.length === want.length &&
      a.words.every(
        (word, i) =>
          word === want[i] ||
          (want[i].includes("/") && a.rel(word) === want[i]),
      ),
    () => [],
    { after },
  );
}

function cargoTestEdge(command) {
  const manifest = path.posix.normalize(
    /--manifest-path[ =](\S+)/.exec(command)?.[1] ?? "Cargo.toml",
  );
  return expectation(
    `cargo-test:${manifest}`,
    `the native tests (\`${command}\`)`,
    (a) =>
      a.words[0] === "cargo" &&
      a.words[1] === "test" &&
      !a.words.includes("--no-run") &&
      a.rel(a.option("--manifest-path") ?? "Cargo.toml") === manifest,
    (a) =>
      a.words.includes("--") ? [`filters the tests: ${a.words.join(" ")}`] : [],
  );
}

function vitestEdge(command) {
  const want = words(command).slice(1);
  return expectation(
    "vitest",
    `the whole Vitest suite (\`${command}\`, run directly)`,
    (a) =>
      a.words[0] === "node" && a.names(1, "node_modules/vitest/vitest.mjs"),
    (a) => {
      const args = a.words.slice(2);
      return args.length === want.length &&
        args.every((arg, i) => arg === want[i])
        ? []
        : [
            `runs vitest with '${args.join(" ")}', not '${want.join(" ")}' (no filters, workers, retries or timeouts)`,
          ];
    },
  );
}

/**
 * Maps the commands `just <recipe>` runs to the edges that must stand for
 * them. Edges are shared by key, so a step reached twice (a guard run by
 * both `npm test` and `just verify-*`) is expected once.
 */
class Inventory {
  constructor(repo) {
    this.repo = repo;
    this.edges = new Map();
    this.unmapped = [];
  }

  add(edge) {
    if (!this.edges.has(edge.key)) this.edges.set(edge.key, edge);
    return this.edges.get(edge.key);
  }

  install() {
    return this.add(installEdge(this.repo.workspaces));
  }

  producers() {
    return [...this.edges.values()].filter((edge) => edge.producer);
  }

  /** Expected edges for one command; `earlier` is what ran before it. */
  map({ command, via }, earlier) {
    const { rootPackage, byName } = this.repo;
    if (command === "npm install" || command === "npm ci")
      return [this.install()];
    if (command === "bash scripts/build-native.sh")
      return [this.add(napiEdge(this.install()))];
    if (command === "npm run build") {
      return workspaceBuildEdges(
        this.repo.workspaces,
        this.install(),
        this.unmapped,
      ).map((edge) => this.add(edge));
    }
    if (command === "npm test") {
      return steps(rootPackage.scripts?.test ?? "").flatMap((step) =>
        this.map({ command: step, via: [...via, "npm test"] }, earlier),
      );
    }
    const npmRun = /^npm run ([\w:-]+)$/.exec(command);
    if (npmRun && rootPackage.scripts?.[npmRun[1]]) {
      return steps(rootPackage.scripts[npmRun[1]]).flatMap((step) =>
        this.map({ command: step, via: [...via, command] }, earlier),
      );
    }
    if (/^vitest run\b/.test(command)) {
      const edge = this.add(vitestEdge(command));
      edge.gate = true;
      return [edge];
    }
    if (/^cargo test\b/.test(command))
      return [this.add(cargoTestEdge(command))];
    const rebuild = /^npm rebuild (?:--ignore-scripts )?(@?[\w./-]+)$/.exec(
      command,
    );
    if (rebuild && byName.has(rebuild[1])) {
      const ws = byName.get(rebuild[1]);
      const compile = [...this.edges.values()].find(
        (edge) => edge.key === `tsc:${ws.dir}`,
      );
      return [
        this.add(
          commandEdge(command, [this.install(), ...(compile ? [compile] : [])]),
        ),
      ];
    }
    if (/^bash \S+(?: --?[\w-]+)*$/.test(command)) {
      const edge = this.add(
        commandEdge(
          command,
          earlier.filter((e) => e !== undefined),
        ),
      );
      edge.gate = via[0] === "test";
      return [edge];
    }
    this.unmapped.push(`\`${command}\` (from just ${via.join(" -> ")})`);
    return [];
  }

  /** The expected edges of `just <recipe>`, in run order. */
  expand(dump, recipe) {
    const ordered = [];
    for (const step of justCommands(dump, recipe)) {
      for (const edge of this.map(
        step,
        recipe === "build" ? [...ordered] : [],
      )) {
        if (!ordered.includes(edge)) ordered.push(edge);
      }
    }
    return ordered;
  }
}

// ---------------------------------------------------------------------------
// Checking
// ---------------------------------------------------------------------------

/** Problems with one expected edge in one graph. */
function checkEdge(graph, edge, inventory, located) {
  const matches = graph.actions.filter((a) => edge.find(a));
  if (matches.length === 0) return [`missing: ${edge.describe}`];
  if (matches.length > 1) {
    return [
      `${edge.describe} matches ${matches.length} edges: ${matches.map(String).join("; ")}`,
    ];
  }
  const [action] = matches;
  located.set(edge.key, action);
  const problems = edge
    .check(action)
    .map((p) => `${edge.describe} [${action.id}] ${p}`);
  const before = prerequisites(graph, action);
  const mustFollow = edge.gate ? inventory.producers() : edge.after;
  for (const earlier of mustFollow) {
    const earlierAction = graph.actions.find((a) => earlier.find(a));
    if (!earlierAction) {
      problems.push(
        `${edge.describe} [${action.id}] does not run after ${earlier.describe}: ` +
          `it is not in the ${graph.collection} graph`,
      );
    } else if (earlierAction !== action && !before.has(earlierAction.id)) {
      problems.push(
        `${edge.describe} [${action.id}] does not run after ${earlier.describe} [${earlierAction.id}]`,
      );
    }
  }
  return problems;
}

/** Edges that hand the build back to the Justfile, npx or npm scripts. */
function delegations(graph) {
  const npmScripts = new Set([
    "run",
    "run-script",
    "rum",
    "urn",
    "test",
    "t",
    "tst",
    "start",
    "exec",
    "x",
  ]);
  const problems = [];
  for (const a of graph.actions) {
    const [program, sub] = a.words;
    const reasons = [];
    // A shell command line can call them anywhere (`cd x && just build`).
    const programs = a.viaShell ? a.words : [program];
    if (programs.includes("just")) reasons.push("runs just");
    if (programs.includes("npx")) reasons.push("runs npx");
    if (program === "npm" && npmScripts.has(sub))
      reasons.push(`runs \`npm ${sub}\``);
    if (a.words.some((word) => /(^|\/)scripts\/build-native\.sh$/.test(word))) {
      reasons.push("delegates to scripts/build-native.sh");
    }
    for (const reason of reasons)
      problems.push(`${graph.collection}: ${a} ${reason}`);
  }
  return problems;
}

function parseArgs(argv) {
  const files = new Map();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const value =
      arg === "--graph"
        ? argv[++i]
        : arg.startsWith("--graph=")
          ? arg.slice(8)
          : undefined;
    const match = /^(\w+)=(.+)$/.exec(value ?? "");
    if (!match || !COLLECTIONS.includes(match[1])) {
      throw new SetupError(
        `unknown argument '${arg}${value && arg === "--graph" ? ` ${value}` : ""}'`,
      );
    }
    files.set(match[1], path.resolve(match[2]));
  }
  return files;
}

function main() {
  const files = parseArgs(process.argv.slice(2));
  const rootPackage = readJson("package.json");
  const { workspaces, byName } = readWorkspaces(rootPackage);
  const dump = JSON.parse(
    runTool(process.env.JUST || "just", ["--dump", "--dump-format", "json"]),
  );

  const inventory = new Inventory({ rootPackage, workspaces, byName });
  const expected = {
    default: inventory.expand(dump, "build"),
    test: inventory.expand(dump, "test"),
  };

  const problems = [...new Set(inventory.unmapped)].map(
    (step) =>
      `no mapping for ${step}; teach this check which edge stands for it`,
  );
  for (const collection of COLLECTIONS) {
    const graph = loadGraph(collection, files);
    const located = new Map();
    const found = [];
    const lines = [];
    let ok = 0;
    for (const edge of expected[collection]) {
      const edgeProblems = checkEdge(graph, edge, inventory, located);
      problems.push(...edgeProblems.map((p) => `${collection}: ${p}`));
      const action = located.get(edge.key);
      const status = !action
        ? "MISSING"
        : edgeProblems.length > 0
          ? "WRONG  "
          : "ok     ";
      if (action && edgeProblems.length === 0) ok++;
      lines.push(
        `  ${status} ${edge.describe}${action ? ` [${action.id}]` : ""}`,
      );
    }
    problems.push(...delegations(graph));
    console.log(
      `repro graph ${collection}: ${graph.actions.length} edges; ${ok} of the ` +
        `${expected[collection].length} that \`just ${collection === "default" ? "build" : "test"}\` implies are right`,
    );
    for (const line of lines) console.log(line);
  }

  if (problems.length > 0) {
    console.error(
      `\nverify-repro-graph-equivalence: ${problems.length} problem(s):`,
    );
    for (const problem of problems) console.error(`  - ${problem}`);
    return 1;
  }
  console.log(
    "\nverify-repro-graph-equivalence: repro build/test cover just build/test",
  );
  return 0;
}

try {
  process.exitCode = main();
} catch (err) {
  if (!(err instanceof SetupError)) throw err;
  console.error(`verify-repro-graph-equivalence: cannot check: ${err.message}`);
  process.exitCode = 2;
}
