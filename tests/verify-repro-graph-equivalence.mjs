#!/usr/bin/env node
// verify-repro-graph-equivalence.mjs -- check that the Repro recipe builds
// and tests what `just build` and `just test` do.
//
// The repository has two front doors: the Justfile (`just build`,
// `just test`) and the Repro recipe in repro.nim (`repro build` builds its
// `default` collection, `repro test` its `test` collection). Both must
// produce the same shipping outputs and run the same tests. This check reads
// both, builds and runs nothing, and compares them in both directions:
//
//   1. It expands `just build` and `just test` from
//      `just --dump --dump-format json` (recipe dependencies, nested
//      `just <recipe>` lines and continued lines included) into the commands
//      they run, each with the environment variables its recipe line sets
//      through an interpolation such as `{{playwright_env}}`. The Vitest
//      suite also runs the binaries `just build-codetracer-test-bins` builds,
//      a recipe the Justfile keeps out of `just test` (developers build them
//      once, CI runs it first), so its commands count as part of `just test`
//      (`TEST_PREREQUISITE_RECIPES`).
//   2. It maps every command to the graph edge that must stand for it:
//      `npm install` to an immutable `npm ci` edge, `scripts/build-native.sh`
//      to a direct napi-rs CLI edge with the script's own arguments,
//      `npm run build` to one TypeScript compiler edge per workspace in
//      package.json (plus its bundle script), `npm test` to the root `test`
//      script's steps, a `cargo` command to a cargo edge with the same
//      options, and the guard scripts to edges that run them as written. A
//      command it has no mapping for fails the check, so a step added to the
//      Justfile cannot go unnoticed.
//   3. It renders `repro graph default --json` and `repro graph test --json`
//      and checks, for each command, that exactly one edge stands for it with
//      the same program and arguments (nothing added or left out; cargo
//      options compared as options, paths after resolving them), the inputs
//      and outputs the command implies, each variable the Justfile sets for
//      the command (see `envProblems`), and the order the Justfile implies:
//      each workspace after the workspaces it depends on, every test after
//      every shipping output, and the Vitest suite also after the test
//      binaries and after every tool the graph builds in a sibling checkout
//      (such as ct-print).
//   4. In the other direction, every edge of a graph must stand for one of
//      those commands or be one of the few edges the recipe adds on purpose
//      (`ownEdgeReason` lists them and why), and no edge may hand the work
//      back to `just`, `npx`, `npm run` or the build wrapper script.
//
// What it cannot see: it reads the graphs of the host it runs on, so a step
// only another platform's graph has (a `when defined(windows)` branch of
// repro.nim) is checked on that platform; it does not run the edges
// (`repro build` and `repro test` show whether they work); and it knows the
// tools the tests need only through the Justfile, so it requires the Vitest
// suite to wait for a sibling's tool the graph builds but cannot require the
// graph to build one the Justfile never mentions.
//
// Usage:
//   node tests/verify-repro-graph-equivalence.mjs [--graph <collection>=<file>]...
//   just verify-repro-graph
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
//   0  the graphs and the Justfile agree
//   1  at least one edge is missing, wrong or unexplained (each is listed)
//   2  the check could not run (a tool is missing, a graph did not render,
//      the Justfile uses a construct this check does not read)
//
// This is deliberately not a Vitest test: `npm test` runs where no repro CLI
// is installed, and what it checks is the recipe, not the packages.
//
// Formats it reads:
//   - `just --dump --dump-format json`: https://just.systems/man/en/
//     (a recipe's `body` is a list of lines, each a list of fragments: a
//     string is text, an array holds an `{{interpolation}}` expression such
//     as `["variable", "<name>"]`; `assignments` holds each variable's
//     expression, an `if` as `["if", <condition>, <then>, <else>]`).
//   - `repro graph --json` (schema `reprobuild.graph.build.v1`): `actions`,
//     each with `id`, `deps`, `argv`, `cwd`, `env` (`NAME=value` strings),
//     `envPassthrough` (the names it takes from the caller), `inputs` and
//     `outputs` (relative to the action's `cwd` unless absolute).
//   - Shell words: https://pubs.opengroup.org/onlinepubs/9799919799/utilities/V3_chap02.html
//   - Cargo options: https://doc.rust-lang.org/cargo/commands/cargo-build.html

import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import * as path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const GRAPH_SCHEMA = "reprobuild.graph.build.v1";
const COLLECTIONS = ["default", "test"];

/**
 * Recipes whose binaries the Vitest suite runs but which `just test` does
 * not run itself (see the recipe's own comment in the Justfile). Their
 * commands count as part of `just test`, and the suite must wait for them.
 */
const TEST_PREREQUISITE_RECIPES = ["build-codetracer-test-bins"];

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

/**
 * Splits a shell command line into words, honouring single quotes, double
 * quotes and backslashes, without expanding anything. Each word keeps its
 * source text (`raw`, quotes included) and its value (`value`, quotes
 * removed), so an assignment can be compared as written.
 */
function shellWords(text) {
  const result = [];
  let raw = "";
  let value = "";
  let inWord = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (/\s/.test(c)) {
      if (inWord) result.push({ raw, value });
      raw = "";
      value = "";
      inWord = false;
      continue;
    }
    inWord = true;
    if (c === "'") {
      const end = text.indexOf("'", i + 1);
      if (end < 0) throw new SetupError(`unterminated quote in: ${text}`);
      raw += text.slice(i, end + 1);
      value += text.slice(i + 1, end);
      i = end;
    } else if (c === '"') {
      let j = i + 1;
      let inner = "";
      for (; j < text.length && text[j] !== '"'; j++) {
        // Inside double quotes a backslash escapes only these characters.
        if (text[j] === "\\" && '"\\$`'.includes(text[j + 1] ?? "")) j++;
        inner += text[j];
      }
      if (j >= text.length) {
        throw new SetupError(`unterminated quote in: ${text}`);
      }
      raw += text.slice(i, j + 1);
      value += inner;
      i = j;
    } else if (c === "\\" && i + 1 < text.length) {
      raw += text.slice(i, i + 2);
      value += text[i + 1];
      i++;
    } else {
      raw += c;
      value += c;
    }
  }
  if (inWord) result.push({ raw, value });
  return result;
}

function words(command) {
  return shellWords(command).map((word) => word.value);
}

const ASSIGNMENT = /^([A-Za-z_][A-Za-z0-9_]*)=/;

/**
 * The leading `NAME=value` words of a command, which set variables for the
 * command alone, as a map from name to the word as written; and the rest.
 */
function splitAssignments(shellWordList) {
  const assignments = new Map();
  let i = 0;
  for (; i < shellWordList.length; i++) {
    const match = ASSIGNMENT.exec(shellWordList[i].raw);
    if (!match) break;
    assignments.set(match[1], shellWordList[i].raw);
  }
  return { assignments, rest: shellWordList.slice(i) };
}

/** The variables an assignment word (`NAME="${A:-${B}}"`) reads. */
function variablesRead(assignment) {
  const value = assignment.slice(assignment.indexOf("=") + 1);
  return [
    ...new Set(
      [...value.matchAll(/\$\{?([A-Za-z_][A-Za-z0-9_]*)/g)].map((m) => m[1]),
    ),
  ];
}

/** Splits a script step such as `tsc && node scripts/bundle.mjs`. */
function steps(script) {
  return script
    .split("&&")
    .map((step) => step.trim())
    .filter((step) => step.length > 0);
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
  return words(line.replaceAll("$crate_dir", crateDir));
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

// ---------------------------------------------------------------------------
// Reading the Justfile
// ---------------------------------------------------------------------------

/**
 * The variables a command line sets for its command: on this host (`here`,
 * name to the assignment as written) and on any host (`names`).
 */
function noEnv() {
  return { names: new Set(), here: new Map() };
}

class Justfile {
  constructor(dump, justCli) {
    this.dump = dump;
    this.justCli = justCli;
    this.variables = new Map();
  }

  /**
   * What `{{name}}` in a recipe line sets. Such a variable may only hold
   * `NAME=value` words, which set variables for the line's command; one
   * that holds anything else would change the command itself, which this
   * check does not model, so it stops (exit 2) instead of misreading it.
   */
  variable(name, recipe) {
    if (this.variables.has(name)) return this.variables.get(name);
    const names = new Set();
    for (const text of this.branches(["variable", name], recipe)) {
      const { assignments, rest } = splitAssignments(shellWords(text));
      if (rest.length > 0) {
        throw new SetupError(
          `recipe '${recipe}' interpolates {{${name}}}, which holds more than ` +
            `variable assignments ('${text}'); teach this check what it does`,
        );
      }
      for (const assigned of assignments.keys()) names.add(assigned);
    }
    const here = splitAssignments(
      shellWords(runTool(this.justCli, ["--evaluate", name])),
    ).assignments;
    const env = { names, here };
    this.variables.set(name, env);
    return env;
  }

  /** Every value `expression` can take on some host (each `if` branch). */
  branches(expression, recipe, seen = []) {
    if (typeof expression === "string") return [expression];
    const [kind, ...args] = Array.isArray(expression) ? expression : [];
    if (kind === "if" && args.length === 3) {
      return [
        ...this.branches(args[1], recipe, seen),
        ...this.branches(args[2], recipe, seen),
      ];
    }
    if (kind === "variable" && typeof args[0] === "string") {
      const assignment = this.dump.assignments?.[args[0]];
      if (!assignment || seen.includes(args[0])) {
        throw new SetupError(
          `recipe '${recipe}' uses {{${args[0]}}}, which the Justfile does not define`,
        );
      }
      return this.branches(assignment.value, recipe, [...seen, args[0]]);
    }
    throw new SetupError(
      `recipe '${recipe}' interpolates ${JSON.stringify(expression)}, which ` +
        "this check cannot read; teach it what the expression does",
    );
  }

  /**
   * The commands `just <recipe>` runs, in order: its dependencies first,
   * then its body, a nested `just <recipe>` line expanded in place, a line
   * ending in a backslash joined with the next. Each command carries the
   * recipe chain that reached it (`via`) and the variables its line sets.
   */
  commands(recipeName, chain = []) {
    if (chain.includes(recipeName)) {
      throw new SetupError(
        `just recipes call each other in a cycle: ${chain.join(" -> ")}`,
      );
    }
    const recipe = this.dump.recipes?.[recipeName];
    if (!recipe)
      throw new SetupError(`the Justfile has no recipe '${recipeName}'`);
    const via = [...chain, recipeName];
    if (recipe.shebang) {
      return [{ command: `<script recipe ${recipeName}>`, via, env: noEnv() }];
    }
    const commands = [];
    for (const dependency of recipe.dependencies ?? []) {
      commands.push(...this.commands(dependency.recipe, via));
    }
    let pending = { text: "", env: noEnv() };
    for (const line of recipe.body ?? []) {
      for (const [i, fragment] of line.entries()) {
        if (typeof fragment === "string") {
          // A continued line's indentation is not part of the command.
          pending.text += i === 0 ? fragment.trimStart() : fragment;
          continue;
        }
        const [expression] = fragment;
        if (!Array.isArray(expression) || expression[0] !== "variable") {
          throw new SetupError(
            `recipe '${recipeName}' interpolates ${JSON.stringify(fragment)}, ` +
              "which this check cannot read; teach it what the expression does",
          );
        }
        const env = this.variable(expression[1], recipeName);
        for (const name of env.names) pending.env.names.add(name);
        for (const [name, word] of env.here) pending.env.here.set(name, word);
      }
      if (/\\\s*$/.test(pending.text)) {
        pending.text = `${pending.text.replace(/\s*\\\s*$/, "")} `;
        continue;
      }
      const text = pending.text
        .trim()
        .replace(/^[@-]+/, "")
        .trim();
      const env = pending.env;
      pending = { text: "", env: noEnv() };
      if (text.length === 0) continue;
      const nested = /^just\s+([A-Za-z0-9_-]+)$/.exec(text);
      if (nested) {
        commands.push(...this.commands(nested[1], via));
      } else {
        commands.push({ command: text, via, env });
      }
    }
    if (pending.text.trim().length > 0) {
      throw new SetupError(
        `recipe '${recipeName}' ends in a continued line: ${pending.text}`,
      );
    }
    return commands;
  }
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

/** The program a path names: its base name without a Windows suffix. */
function programName(file) {
  return path.basename(file).replace(/\.(exe|cmd|bat)$/i, "");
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
    const command = commandWords(this.argv);
    this.words = command.words;
    this.viaShell = command.viaShell;
    /** Variables its shell command sets for the command it runs. */
    this.assignments = command.assignments;
    /** Variables the engine sets for it, from its `env`. */
    this.envNames = new Set(
      (Array.isArray(raw.env) ? raw.env : Object.keys(raw.env ?? {})).map(
        (entry) => String(entry).split("=")[0],
      ),
    );
    /** Variables it takes from the caller's environment. */
    this.passthrough = new Set(raw.envPassthrough ?? []);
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

  /** The command as a cargo invocation (see `parseCargo`). */
  cargo() {
    return parseCargo(this.words, (p) => this.rel(p), this.rel("Cargo.toml"));
  }

  /** A build whose every declared output lies outside the project root. */
  buildsInSibling() {
    return (
      this.outputs.size > 0 &&
      [...this.outputs].every((output) => output.startsWith("../"))
    );
  }

  toString() {
    return `${this.id} (${this.words.join(" ")})`;
  }
}

/**
 * The command an edge runs, as words: the program's base name, then its
 * arguments. An `sh -c "<command>"` edge (the stdlib `shell`) counts as the
 * command it runs, so a guard reads the same however it is invoked; the
 * `NAME=value` words that command starts with are the variables it sets.
 */
function commandWords(argv) {
  if (argv.length === 0) {
    return { words: [], viaShell: false, assignments: new Map() };
  }
  const program = programName(argv[0]);
  if (
    (program === "sh" || program === "bash") &&
    argv[1] === "-c" &&
    typeof argv[2] === "string"
  ) {
    const { assignments, rest } = splitAssignments(shellWords(argv[2]));
    const inner = rest.map((word) => word.value);
    if (inner.length > 0) inner[0] = programName(inner[0]);
    return {
      words: [...inner, ...argv.slice(3)],
      viaShell: true,
      assignments,
    };
  }
  return {
    words: [program, ...argv.slice(1)],
    viaShell: false,
    assignments: new Map(),
  };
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
// Cargo commands
// ---------------------------------------------------------------------------

/** The cargo options compared here that take a value. */
const CARGO_VALUE_OPTIONS = new Set([
  "--manifest-path",
  "--target-dir",
  "--bin",
  "--package",
  "-p",
  "--features",
  "-F",
  "--target",
  "--profile",
  "--jobs",
  "-j",
  "--example",
  "--test",
  "--bench",
  "--message-format",
  "--color",
  "--config",
  "-Z",
  "--lockfile-path",
]);

/** The value options that name a path, resolved before comparing. */
const CARGO_PATH_OPTIONS = new Set(["--manifest-path", "--target-dir"]);

/**
 * A cargo command as its subcommand, flags, options (name to the list of
 * values, in order) and other words, with the paths it names made relative
 * to the project root, so that two spellings of the same command compare
 * equal: `--manifest-path crates/x/Cargo.toml` run from the root and
 * `--manifest-path Cargo.toml` run from `crates/x`. Without
 * `--manifest-path` cargo reads the cwd's `Cargo.toml` (`defaultManifest`).
 */
function parseCargo(commandWordList, resolve, defaultManifest) {
  const [, sub, ...rest] = commandWordList;
  const flags = new Set();
  const options = new Map();
  const others = [];
  for (let i = 0; i < rest.length; i++) {
    const word = rest[i];
    if (word === "--") {
      others.push(...rest.slice(i));
      break;
    }
    const eq = word.startsWith("--") ? word.indexOf("=") : -1;
    const name = eq > 0 ? word.slice(0, eq) : word;
    if (CARGO_VALUE_OPTIONS.has(name)) {
      const value = eq > 0 ? word.slice(eq + 1) : rest[++i];
      const values = options.get(name) ?? [];
      values.push(
        CARGO_PATH_OPTIONS.has(name) && value !== undefined
          ? resolve(value)
          : value,
      );
      options.set(name, values);
    } else if (word.startsWith("-")) {
      flags.add(word);
    } else {
      others.push(word);
    }
  }
  const manifest = options.get("--manifest-path")?.[0] ?? defaultManifest;
  return { sub, flags, options, others, manifest };
}

/**
 * Where cargo builds a package when no `--target-dir` is given: the `target`
 * directory of its workspace root, which is the package itself unless a
 * `Cargo.toml` with a `[workspace]` table lies above it in this repository.
 * https://doc.rust-lang.org/cargo/reference/workspaces.html#root-package
 */
function defaultTargetDir(manifest) {
  let dir = path.posix.dirname(manifest);
  for (
    let up = path.posix.dirname(dir);
    !up.startsWith("..") && up !== dir;
    dir = up, up = path.posix.dirname(up)
  ) {
    const candidate = path.posix.join(up, "Cargo.toml");
    if (
      existsSync(path.join(ROOT, candidate)) &&
      /^\s*\[workspace\]/m.test(readText(candidate))
    ) {
      return path.posix.join(up, "target");
    }
  }
  return path.posix.join(path.posix.dirname(manifest), "target");
}

function sameValues(a = [], b = []) {
  return a.length === b.length && a.every((value, i) => value === b[i]);
}

/**
 * How cargo command `got` differs from `want`. An explicit `--target-dir`
 * that names cargo's own default is no difference: the stdlib's cargo edges
 * always pass one.
 */
function cargoDifferences(want, got) {
  const problems = [];
  const gotOptions = new Map(got.options);
  if (
    !want.options.has("--target-dir") &&
    sameValues(gotOptions.get("--target-dir"), [
      defaultTargetDir(want.manifest),
    ])
  ) {
    gotOptions.delete("--target-dir");
  }
  const added = [...got.flags].filter((flag) => !want.flags.has(flag));
  const dropped = [...want.flags].filter((flag) => !got.flags.has(flag));
  if (added.length > 0) problems.push(`adds ${added.join(" ")}`);
  if (dropped.length > 0) problems.push(`leaves out ${dropped.join(" ")}`);
  for (const name of new Set([...want.options.keys(), ...gotOptions.keys()])) {
    const wanted = want.options.get(name);
    const given = gotOptions.get(name);
    if (!sameValues(given, wanted)) {
      problems.push(
        given === undefined
          ? `leaves out ${name} ${wanted.join(" ")}`
          : wanted === undefined
            ? `adds ${name} ${given.join(" ")}`
            : `passes ${name} ${given.join(" ")}, not ${wanted.join(" ")}`,
      );
    }
  }
  if (!sameValues(got.others, want.others)) {
    problems.push(
      `passes '${got.others.join(" ")}' where the Justfile passes '${want.others.join(" ")}'`,
    );
  }
  return problems;
}

// ---------------------------------------------------------------------------
// What each Justfile step must be in the graph
// ---------------------------------------------------------------------------

/**
 * An expected edge: `find` picks it out of a graph, `check` lists what is
 * wrong with it, `producer` marks the edges that write shipping outputs
 * (every test gate must come after all of them), `testTool` the edges that
 * build what the Vitest suite runs (it must come after them), `gate` the
 * test edges that must follow every producer, `waitsForTestTools` the edge
 * that must also follow every test tool, and `env` the variables the
 * Justfile sets for its command (see `envProblems`).
 */
function expectation(
  key,
  describe,
  find,
  check,
  { producer = false, testTool = false, after = [] } = {},
) {
  return {
    key,
    describe,
    find,
    check,
    producer,
    testTool,
    after,
    gate: false,
    waitsForTestTools: false,
    env: undefined,
  };
}

function missingIn(set, wanted, what) {
  return wanted
    .filter((p) => !set.has(p))
    .map((p) => `does not declare ${what} ${p}`);
}

/** A path as the Justfile names it (from the root), in `Action.rel` form. */
function rootRel(p) {
  return path.posix.normalize(p).replace(/(.)\/$/, "$1");
}

/**
 * Problems with an edge that should run exactly `want` (words, paths
 * relative to the root as the Justfile writes them), from word `fromWord`.
 */
function extraWords(action, want, fromWord) {
  const args = action.words.slice(fromWord);
  const wanted = want.slice(fromWord);
  return args.length === wanted.length &&
    args.every(
      (arg, i) =>
        arg === wanted[i] ||
        (wanted[i].includes("/") && action.rel(arg) === rootRel(wanted[i])),
    )
    ? []
    : [`runs '${action.words.join(" ")}', not '${want.join(" ")}'`];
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
      ...(a.words.length === 2
        ? []
        : [`passes extra arguments: ${a.words.slice(2).join(" ")}`]),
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
  const want = ["node", "node_modules/@napi-rs/cli/dist/cli.js", ...napiArgs];
  return expectation(
    "napi-build",
    `the napi-rs binding build (\`napi ${napiArgs.join(" ")}\`, run directly)`,
    (a) =>
      a.words[0] === "node" &&
      a.names(1, "node_modules/@napi-rs/cli/dist/cli.js"),
    (a) => [
      ...extraWords(a, want, 2),
      ...missingIn(a.outputs, [`${crateDir}/index.node`], "the output"),
      ...missingIn(
        a.inputs,
        [`${crateDir}/Cargo.toml`, `${crateDir}/Cargo.lock`, `${crateDir}/src`],
        "the input",
      ),
    ],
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
      // `tsc -p <dir>` and nothing else: any other option would compile the
      // workspace differently from its own `tsc` in `npm run build`.
      ...(a.words.length === 4 && ["-p", "--project"].includes(a.words[2])
        ? []
        : [`passes more than the project: ${a.words.slice(2).join(" ")}`]),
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
    (a) => extraWords(a, want, 0).length === 0,
    () => [],
    { after },
  );
}

/**
 * The cargo edge that stands for `command`: the same subcommand on the same
 * manifest (and binaries), with the same flags and options; a `cargo test`
 * is the edge that runs the tests, not a `--no-run` compile of them.
 */
function cargoEdge(command, { producer, testTool }) {
  const want = parseCargo(
    words(command),
    (p) => path.posix.normalize(p),
    "Cargo.toml",
  );
  const bins = (want.options.get("--bin") ?? []).join(",");
  const matches = (got) =>
    got.sub === want.sub &&
    got.manifest === want.manifest &&
    (got.options.get("--bin") ?? []).join(",") === bins &&
    got.flags.has("--no-run") === want.flags.has("--no-run");
  const edge = expectation(
    `cargo:${want.sub}:${want.manifest}:${bins}:${want.flags.has("--no-run")}`,
    `\`${command}\``,
    (a) => a.words[0] === "cargo" && matches(a.cargo()),
    (a) => cargoDifferences(want, a.cargo()),
    { producer, testTool },
  );
  edge.cargo = want;
  return edge;
}

function vitestEdge(command) {
  const want = words(command);
  return expectation(
    "vitest",
    `the whole Vitest suite (\`${command}\`, run directly)`,
    (a) =>
      a.words[0] === "node" && a.names(1, "node_modules/vitest/vitest.mjs"),
    (a) => {
      const args = a.words.slice(2);
      return args.length === want.length - 1 &&
        args.every((arg, i) => arg === want[i + 1])
        ? []
        : [
            `runs vitest with '${args.join(" ")}', not '${want.slice(1).join(" ")}' (no filters, workers, retries or timeouts)`,
          ];
    },
  );
}

/**
 * Whether an edge gets each variable the Justfile sets for its command.
 * Where the Justfile sets it on this host, the edge must set it too: in its
 * engine environment, or with the same assignment in its shell command,
 * passing through every variable that assignment reads. Where the Justfile
 * sets it only on other hosts, it comes from the caller's environment here
 * (the dev shell's), so the edge must pass it through.
 */
function envProblems(action, env) {
  const problems = [];
  for (const name of [...(env?.names ?? [])].sort()) {
    const justWord = env.here.get(name);
    const given =
      action.envNames.has(name) ||
      action.passthrough.has(name) ||
      action.assignments.has(name);
    if (justWord === undefined) {
      if (!given)
        problems.push(
          `does not pass ${name} through from the caller, where \`just\` takes it from on this host`,
        );
      continue;
    }
    if (action.envNames.has(name)) continue;
    const word = action.assignments.get(name);
    if (word === undefined) {
      problems.push(`does not set ${name}, which \`just\` sets: ${justWord}`);
      continue;
    }
    if (word !== justWord)
      problems.push(`sets ${word}, where \`just\` sets ${justWord}`);
    for (const read of variablesRead(justWord)) {
      if (!action.passthrough.has(read) && !action.envNames.has(read))
        problems.push(
          `sets ${name} from ${read}, which it does not pass through from the caller`,
        );
    }
  }
  return problems;
}

/**
 * Maps the commands `just <recipe>` runs to the edges that must stand for
 * them. Edges are shared by key, so a step reached twice (a guard run by
 * both `npm test` and `just verify-*`) is expected once, and then needs only
 * the variables every run of it sets.
 */
class Inventory {
  constructor(repo) {
    this.repo = repo;
    this.edges = new Map();
    this.unmapped = [];
  }

  add(edge, env) {
    if (!this.edges.has(edge.key)) {
      edge.env = { names: new Set(env.names), here: new Map(env.here) };
      this.edges.set(edge.key, edge);
      return edge;
    }
    const known = this.edges.get(edge.key);
    for (const name of known.env.names) {
      if (!env.names.has(name)) {
        known.env.names.delete(name);
        known.env.here.delete(name);
      }
    }
    return known;
  }

  install(env) {
    return this.add(installEdge(this.repo.workspaces), env);
  }

  producers() {
    return [...this.edges.values()].filter((edge) => edge.producer);
  }

  testTools() {
    return [...this.edges.values()].filter((edge) => edge.testTool);
  }

  /** Expected edges for one command; `earlier` is what ran before it. */
  map({ command, via, env }, earlier) {
    const { rootPackage, byName } = this.repo;
    if (command === "npm install" || command === "npm ci")
      return [this.install(env)];
    if (command === "bash scripts/build-native.sh")
      return [this.add(napiEdge(this.install(noEnv())), env)];
    if (command === "npm run build") {
      return workspaceBuildEdges(
        this.repo.workspaces,
        this.install(noEnv()),
        this.unmapped,
      ).map((edge) => this.add(edge, env));
    }
    if (command === "npm test") {
      return steps(rootPackage.scripts?.test ?? "").flatMap((step) =>
        this.map({ command: step, via: [...via, "npm test"], env }, earlier),
      );
    }
    const npmRun = /^npm run ([\w:-]+)$/.exec(command);
    if (npmRun && rootPackage.scripts?.[npmRun[1]]) {
      return steps(rootPackage.scripts[npmRun[1]]).flatMap((step) =>
        this.map({ command: step, via: [...via, command], env }, earlier),
      );
    }
    if (/^vitest run\b/.test(command)) {
      const edge = this.add(vitestEdge(command), env);
      edge.gate = true;
      edge.waitsForTestTools = true;
      return [edge];
    }
    if (/^cargo (build|test)\b/.test(command)) {
      return [
        this.add(
          cargoEdge(command, {
            producer: via[0] === "build",
            testTool: TEST_PREREQUISITE_RECIPES.includes(via[0]),
          }),
          env,
        ),
      ];
    }
    const rebuild = /^npm rebuild (?:--ignore-scripts )?(@?[\w./-]+)$/.exec(
      command,
    );
    if (rebuild && byName.has(rebuild[1])) {
      const ws = byName.get(rebuild[1]);
      const compile = this.edges.get(`tsc:${ws.dir}`);
      return [
        this.add(
          commandEdge(command, [
            this.install(noEnv()),
            ...(compile ? [compile] : []),
          ]),
          env,
        ),
      ];
    }
    if (/^bash \S+(?: --?[\w-]+)*$/.test(command)) {
      const edge = this.add(
        commandEdge(
          command,
          earlier.filter((e) => e !== undefined),
        ),
        env,
      );
      edge.gate = edge.gate || via[0] === "test";
      return [edge];
    }
    this.unmapped.push(`\`${command}\` (from just ${via.join(" -> ")})`);
    return [];
  }

  /** The expected edges of `just <recipe>`, in run order. */
  expand(justfile, recipe) {
    const ordered = [];
    for (const step of justfile.commands(recipe)) {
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
  const problems = [...edge.check(action), ...envProblems(action, edge.env)];
  const before = prerequisites(graph, action);
  const mustFollow = edge.gate
    ? [
        ...inventory.producers(),
        ...(edge.waitsForTestTools ? inventory.testTools() : []),
      ]
    : edge.after;
  for (const earlier of mustFollow) {
    const earlierAction = graph.actions.find((a) => earlier.find(a));
    if (!earlierAction) {
      problems.push(
        `does not run after ${earlier.describe}: it is not in the ${graph.collection} graph`,
      );
    } else if (earlierAction !== action && !before.has(earlierAction.id)) {
      problems.push(
        `does not run after ${earlier.describe} [${earlierAction.id}]`,
      );
    }
  }
  if (edge.waitsForTestTools) {
    for (const tool of graph.actions.filter((a) => a.buildsInSibling())) {
      if (!before.has(tool.id))
        problems.push(
          `does not run after ${tool.id}, which builds ${[...tool.outputs].join(", ")} for the tests`,
        );
    }
  }
  return problems.map((p) => `${edge.describe} [${action.id}] ${p}`);
}

/**
 * Why the recipe may have `action` although no Justfile command stands for
 * it, or undefined. These are the only such edges:
 *
 *   - in `test`, an edge `just build` implies (the tests need what it
 *     builds; `repro test` builds it as `just test` does);
 *   - the `cargo test --no-run` compile of an expected `cargo test` edge,
 *     before it (the recipe compiles and runs the tests as two edges);
 *   - in `default`, a `cargo build --release` of the crate napi builds: the
 *     recipe's own cdylib edge, which it kept beside the napi binding;
 *   - in `test`, a build whose outputs all lie in a sibling checkout (a tool
 *     the tests run, such as ct-print), for which the Vitest edge must wait
 *     (`checkEdge` reports it if it does not).
 */
function ownEdgeReason(graph, action, context) {
  if (graph.collection === "test") {
    const built = context.buildEdges.find((edge) => edge.find(action));
    if (built) return `\`just build\` implies it (${built.describe})`;
    if (action.buildsInSibling())
      return `it builds ${[...action.outputs].join(", ")} in a sibling checkout for the tests`;
  }
  if (action.words[0] === "cargo") {
    const got = action.cargo();
    if (got.sub === "test" && got.flags.has("--no-run")) {
      for (const [key, run] of context.located) {
        const edge = context.expected.find((e) => e.key === key);
        if (!edge?.cargo || edge.cargo.sub !== "test") continue;
        const compile = {
          ...edge.cargo,
          flags: new Set([...edge.cargo.flags, "--no-run"]),
        };
        if (
          cargoDifferences(compile, got).length === 0 &&
          prerequisites(graph, run).has(action.id)
        )
          return `it compiles the tests ${run.id} runs`;
      }
    }
    const cdylib = {
      sub: "build",
      flags: new Set(["--release"]),
      options: new Map([["--manifest-path", [context.napiManifest]]]),
      others: [],
      manifest: context.napiManifest,
    };
    if (
      graph.collection === "default" &&
      got.sub === "build" &&
      cargoDifferences(cdylib, got).length === 0
    )
      return "it is the recipe's own cdylib build (`cargo build --release`) of the crate napi builds";
  }
  return undefined;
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
    const programs = a.viaShell ? a.words.map(programName) : [program];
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
  const justCli = process.env.JUST || "just";
  const justfile = new Justfile(
    JSON.parse(runTool(justCli, ["--dump", "--dump-format", "json"])),
    justCli,
  );

  const inventory = new Inventory({ rootPackage, workspaces, byName });
  const expected = {
    default: inventory.expand(justfile, "build"),
    test: [
      ...TEST_PREREQUISITE_RECIPES.flatMap((recipe) =>
        inventory.expand(justfile, recipe),
      ),
      ...inventory.expand(justfile, "test"),
    ],
  };
  const napiArgs = readNapiArgs();
  const napiManifest = path.posix.normalize(
    napiArgs[napiArgs.indexOf("--manifest-path") + 1] ?? "Cargo.toml",
  );

  const problems = [...new Set(inventory.unmapped)].map(
    (step) =>
      `no mapping for ${step}; teach this check which edge stands for it`,
  );
  for (const collection of COLLECTIONS) {
    const graph = loadGraph(collection, files);
    const located = new Map();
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
    const accounted = new Set([...located.values()].map((a) => a.id));
    const context = {
      located,
      expected: expected[collection],
      buildEdges: expected.default,
      napiManifest,
    };
    for (const action of graph.actions) {
      if (accounted.has(action.id)) continue;
      const reason = ownEdgeReason(graph, action, context);
      if (reason) {
        lines.push(`  own     ${action.id}: ${reason}`);
      } else {
        lines.push(`  EXTRA   ${action}`);
        problems.push(
          `${collection}: ${action} stands for no step of \`just ${collection === "default" ? "build" : "test"}\`; ` +
            "remove it, or teach this check why the recipe needs it",
        );
      }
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
    "\nverify-repro-graph-equivalence: repro build/test match just build/test",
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
