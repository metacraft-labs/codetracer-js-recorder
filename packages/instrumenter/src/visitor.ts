/**
 * AST visitor/transformer for CodeTracer instrumentation.
 *
 * Walks the SWC AST and injects __ct.step/enter/ret calls.
 * Works by directly manipulating the AST as JSON-like objects.
 */

import type {
  Module,
  Statement,
  Expression,
  BlockStatement,
  ModuleItem,
  ArrowFunctionExpression,
  Span,
  ReturnStatement,
  FunctionDeclaration,
  FunctionExpression,
  ClassMethod,
  PrivateMethod,
  Constructor,
  MethodProperty,
  GetterProperty,
  SetterProperty,
} from "@swc/types";
import { ManifestBuilder } from "./manifest.js";
import type { SourceMapResolver } from "./sourcemap.js";
import type { StepLocal, StepLocalsMap } from "./scopes.js";
import { collectBindingNames } from "./scopes.js";

// ---------- helpers for building AST nodes ----------

const DUMMY_SPAN: Span = { start: 0, end: 0, ctxt: 0 };

function mkIdentifier(name: string): Expression {
  return {
    type: "Identifier",
    span: DUMMY_SPAN,
    ctxt: 0,
    value: name,
    optional: false,
  } as unknown as Expression;
}

function mkNumericLiteral(value: number): Expression {
  return {
    type: "NumericLiteral",
    span: DUMMY_SPAN,
    value,
    raw: String(value),
  } as unknown as Expression;
}

/** Build an array literal expression (`[a, b, ...]`). */
function mkArrayLiteral(elements: Expression[]): Expression {
  return {
    type: "ArrayExpression",
    span: DUMMY_SPAN,
    elements: elements.map((expression) => ({ spread: null, expression })),
  } as unknown as Expression;
}

function mkMemberExpr(obj: string, prop: string): Expression {
  return {
    type: "MemberExpression",
    span: DUMMY_SPAN,
    object: mkIdentifier(obj),
    property: {
      type: "Identifier",
      span: DUMMY_SPAN,
      value: prop,
    },
  } as unknown as Expression;
}

/**
 * Build a call. An argument that is a comma (sequence) expression is
 * parenthesised: SWC's code generator prints the AST it is given and does
 * not add the parentheses an argument list needs, so
 * `__ct.ret(fnId, a, b)` would be printed for the program's `return a, b`
 * and the call would receive two arguments instead of one, returning `a`
 * where the program returned `b`. A sequence expression is the only
 * expression of lower precedence than an argument (an
 * `AssignmentExpression` in the grammar,
 * https://tc39.es/ecma262/#prod-ArgumentList), so it is the only one that
 * needs this. Every bundler's module wrapper returns one (esbuild's
 * `__commonJS` and `__esm`: `return mod || cb(...), mod.exports`).
 */
function mkCallExpr(callee: Expression, args: Expression[]): Expression {
  return {
    type: "CallExpression",
    span: DUMMY_SPAN,
    ctxt: 0,
    callee,
    arguments: args.map((expression) => ({
      spread: null,
      expression: asArgument(expression),
    })),
    typeArguments: null,
  } as unknown as Expression;
}

/** `e`, parenthesised when it cannot stand as a call argument as it is. */
function asArgument(e: Expression): Expression {
  if ((e as { type: string }).type !== "SequenceExpression") return e;
  return {
    type: "ParenthesisExpression",
    span: DUMMY_SPAN,
    expression: e,
  } as unknown as Expression;
}

function mkExprStmt(expression: Expression): Statement {
  return {
    type: "ExpressionStatement",
    span: DUMMY_SPAN,
    expression,
  } as unknown as Statement;
}

function mkReturnStmt(argument?: Expression): ReturnStatement {
  return {
    type: "ReturnStatement",
    span: DUMMY_SPAN,
    argument: argument ?? null,
  } as unknown as ReturnStatement;
}

function mkBlock(stmts: Statement[]): BlockStatement {
  return {
    type: "BlockStatement",
    span: DUMMY_SPAN,
    ctxt: 0,
    stmts,
  } as unknown as BlockStatement;
}

// ---------- parameter name extraction ----------

/**
 * Extract a readable name from a pattern (parameter binding).
 *
 * Handles simple identifiers and provides placeholder names
 * for destructuring and other complex patterns.
 */
function extractPatternName(pat: unknown, index: number): string {
  if (!pat || typeof pat !== "object") return `_param${index}`;
  const p = pat as { type: string; value?: string; left?: unknown };

  switch (p.type) {
    case "Identifier":
      return p.value ?? `_param${index}`;
    case "AssignmentPattern":
      // e.g., function foo(x = 10) — the left side is the name
      return extractPatternName(p.left, index);
    case "RestElement": {
      // e.g., function foo(...args) — the argument is the name
      const rest = p as { argument?: unknown };
      return "..." + extractPatternName(rest.argument, index);
    }
    case "ObjectPattern":
      return `_param${index}`;
    case "ArrayPattern":
      return `_param${index}`;
    default:
      return `_param${index}`;
  }
}

/**
 * Extract parameter names from a function's params array.
 *
 * SWC wraps each parameter in a `Param { pat: Pattern }` node
 * (for function declarations, function expressions, class methods,
 * constructors). Arrow functions use params directly as Patterns.
 * Constructor params may also be `TsParameterProperty { param }`.
 */
function extractParamNames(params: unknown[]): string[] {
  const names: string[] = [];
  for (let i = 0; i < params.length; i++) {
    const param = params[i] as {
      type?: string;
      pat?: unknown;
      param?: unknown;
    };
    if (param && param.type === "Parameter" && param.pat) {
      // Standard Param node (type is "Parameter" in SWC JSON AST)
      names.push(extractPatternName(param.pat, i));
    } else if (param && param.type === "TsParameterProperty" && param.param) {
      // TypeScript parameter property: constructor(public x: number)
      names.push(extractPatternName(param.param, i));
    } else {
      // Arrow function params are direct patterns (no Param wrapper)
      names.push(extractPatternName(param, i));
    }
  }
  return names;
}

// ---------- __ct call builders ----------

/**
 * Build a `__ct.step(siteId)` — or, when the site captures locals,
 * `__ct.step(siteId, [a, b, …])`.
 *
 * The value array is a plain array literal of live bindings: the only
 * way to read a JS scope from inside the program is to name the
 * bindings, so the instrumenter names exactly the ones its static scope
 * analysis found declared before this point (see `scopes.ts`), and
 * reads each only as far as the analysis proved it initialised
 * (`mkStepLocalsArray`).  The names travel in the manifest, not in the
 * emitted code, so the per-step runtime cost is one array allocation
 * plus the value encoding — no string work.
 *
 * The one-argument form is kept for sites with nothing to capture so
 * the emitted code (and the manifest) stays identical to pre-M37 output
 * for programs with no locals.
 */
function mkStepCall(siteId: number, locals?: readonly StepLocal[]): Statement {
  const args: Expression[] = [mkNumericLiteral(siteId)];
  if (locals && locals.length > 0) {
    args.push(mkStepLocalsArray(locals));
  }
  return mkExprStmt(mkCallExpr(mkMemberExpr("__ct", "step"), args));
}

/**
 * The array of a step's captured values, positionally aligned with the
 * names its site lists in the manifest.
 *
 * A local is never read before its declaration has executed — that
 * throws a `ReferenceError` the unrecorded program would not
 * (`scopes.ts`, "Never read a binding in its temporal dead zone").  The
 * array says "uninitialised" with a *hole* in that local's slot: no
 * expression at all, so nothing is evaluated, while the array keeps its
 * length and every other slot its position.  The runtimes encode a hole
 * as uninitialised (`UNINITIALIZED_LOCAL` in `packages/runtime`), which
 * keeps it apart from a binding that holds `undefined`.
 *
 * * `initialized` — the identifier: `[a, b]`.
 * * `uninitialized` — a hole: `[a, , c]`.
 * * `conditional` — a hole, filled by a guarded read when the binding
 *   turns out to be initialised:
 *
 *   ```js
 *   function () {
 *     try { arguments[0][1] = b; } catch {}
 *     return arguments[0];
 *   }([a, , c])
 *   ```
 *
 *   A read of an uninitialised binding throws before the store, which
 *   leaves the hole, and the throw is caught; one guard per local, so
 *   one uninitialised local does not cost the others their values.  The
 *   guard reaches the array through `arguments` rather than a parameter
 *   so that it declares no name that could shadow the binding it reads.
 *   Only the analysis's `conditional` locals need it — a `let` from an
 *   earlier clause of the enclosing `switch` — so the common step stays
 *   a plain array literal.
 */
function mkStepLocalsArray(locals: readonly StepLocal[]): Expression {
  const array: Expression = {
    type: "ArrayExpression",
    span: DUMMY_SPAN,
    // SWC's JSON AST spells a hole as `null`; its code generator prints
    // the commas that keep every later element in place (`[a, , c]`).
    elements: locals.map((local) =>
      local.state === "initialized"
        ? { spread: null, expression: mkIdentifier(local.name) }
        : null,
    ),
  } as unknown as Expression;

  const guarded: Statement[] = [];
  locals.forEach((local, index) => {
    if (local.state !== "conditional") return;
    guarded.push(
      mkGuardedStmt(
        mkExprStmt({
          type: "AssignmentExpression",
          span: DUMMY_SPAN,
          operator: "=",
          left: mkComputedMember(mkGuardArray(), index),
          right: mkIdentifier(local.name),
        } as unknown as Expression),
      ),
    );
  });
  if (guarded.length === 0) return array;

  const guard = {
    type: "FunctionExpression",
    span: DUMMY_SPAN,
    ctxt: 0,
    identifier: null,
    params: [],
    decorators: [],
    body: mkBlock([...guarded, mkReturnStmt(mkGuardArray()) as Statement]),
    generator: false,
    async: false,
    typeParameters: null,
    returnType: null,
  } as unknown as Expression;
  return mkCallExpr(guard, [array]);
}

/** `arguments[0]` — the array a step's guard fills (`mkStepLocalsArray`). */
function mkGuardArray(): Expression {
  return mkComputedMember(mkIdentifier("arguments"), 0);
}

/** `object[index]`. */
function mkComputedMember(object: Expression, index: number): Expression {
  return {
    type: "MemberExpression",
    span: DUMMY_SPAN,
    object,
    property: {
      type: "Computed",
      span: DUMMY_SPAN,
      expression: mkNumericLiteral(index),
    },
  } as unknown as Expression;
}

/** `try { stmt } catch {}` — a statement whose exception is dropped. */
function mkGuardedStmt(stmt: Statement): Statement {
  return {
    type: "TryStatement",
    span: DUMMY_SPAN,
    block: mkBlock([stmt]),
    handler: {
      type: "CatchClause",
      span: DUMMY_SPAN,
      param: null,
      body: mkBlock([]),
    },
    finalizer: null,
  } as unknown as Statement;
}

/**
 * Resolve the locals a step site should capture for an AST node.
 *
 * Returns an empty array when per-step capture is disabled, when the
 * scope analysis has no entry for the node (an AST shape the visitor
 * instruments but the analysis does not model — degrade to the pre-M37
 * behaviour rather than guess), or when nothing is in scope.
 */
function stepLocalsFor(node: unknown, ctx: TransformContext): StepLocal[] {
  if (!ctx.stepLocals) return [];
  if (!node || typeof node !== "object") return [];
  const locals = ctx.stepLocals.get(node as object);
  if (!locals || locals.length === 0) return [];
  return locals.length > ctx.maxStepLocals
    ? locals.slice(0, ctx.maxStepLocals)
    : locals;
}

/**
 * The names a step site lists in the manifest: every captured local,
 * uninitialised ones included, so the trace records those as
 * uninitialised rather than leaving them out.  Same order as the array
 * `mkStepLocalsArray` builds from the same list.
 */
function stepLocalNames(locals: readonly StepLocal[]): string[] {
  return locals.map((local) => local.name);
}

function mkEnterCall(fnId: number): Statement {
  return mkExprStmt(
    mkCallExpr(mkMemberExpr("__ct", "enter"), [
      mkNumericLiteral(fnId),
      mkIdentifier("arguments"),
    ]),
  );
}

/**
 * `__ct.enter` for the synthetic module-level frame.
 *
 * Identical to {@link mkEnterCall} except that it passes an empty array
 * instead of `arguments`. A module body is not a function body in an ES
 * module, so `arguments` is simply not in scope there — referencing it
 * throws `ReferenceError: arguments is not defined` on the very first
 * instrumented line, before the program does anything.
 *
 * The CommonJS case gets away with it because Node wraps every module in
 * a function, which is why this only surfaced once the instrumenter
 * started feeding browser bundles.
 */
function mkModuleEnterCall(fnId: number): Statement {
  return mkExprStmt(
    mkCallExpr(mkMemberExpr("__ct", "enter"), [
      mkNumericLiteral(fnId),
      mkArrayLiteral([]),
    ]),
  );
}

/**
 * `__ct.enter` for an arrow function.
 *
 * Arrow functions have no `arguments` binding of their own — the name
 * resolves lexically to the enclosing function's, or to nothing at all
 * when the arrow sits at module top level, where it throws
 * `ReferenceError: arguments is not defined`.
 *
 * Capture the real parameter bindings, including destructured leaves and
 * rest arrays. Manifest display placeholders are not executable names.
 * These are the bound values after defaults/destructuring, not an enclosing
 * function's arguments or a reconstruction of the original argument objects.
 */
function mkArrowEnterCall(fnId: number, paramNames: string[]): Statement {
  return mkExprStmt(
    mkCallExpr(mkMemberExpr("__ct", "enter"), [
      mkNumericLiteral(fnId),
      mkArrayLiteral(paramNames.map((name) => mkIdentifier(name))),
    ]),
  );
}

function mkRetExpr(fnId: number, value?: Expression): Expression {
  const args: Expression[] = [mkNumericLiteral(fnId)];
  if (value) args.push(value);
  return mkCallExpr(mkMemberExpr("__ct", "ret"), args);
}

// ---------- M16a: write-call builder ----------

/**
 * Build a synthetic `__ct.write(siteId, value)` statement.
 *
 * The runtime resolves the metadata for `siteId` from the manifest
 * (target name + RValue description) and emits the corresponding
 * `BindVariable` + `Assignment` pair into its event buffer.  The
 * The second argument captures the just-written live binding so the
 * recorder emits a normal Value event for the assignment target.
 */
function mkWriteCall(siteId: number, targetName?: string): Statement {
  const args: Expression[] = [mkNumericLiteral(siteId)];
  if (targetName) {
    args.push(mkIdentifier(targetName));
  }
  return mkExprStmt(mkCallExpr(mkMemberExpr("__ct", "write"), args));
}

// ---------- M16a: assignment classifier ----------

/**
 * Describes a recognised simple-assignment shape on the RHS of an
 * assignment expression / variable declarator.  Mirrors the
 * `RValue` enum in `codetracer_trace_types` — see the M14 trace-format
 * extension for the canonical wire shape.
 *
 * The visitor emits one of these for every assignment shape it
 * recognises; unknown shapes default to `Compound`.
 */
interface AssignmentRValue {
  kind:
    | "Literal"
    | "Simple"
    | "FieldAccess"
    | "IndexAccess"
    | "FunctionReturn"
    | "Compound";
  source?: string;
  field?: string;
  index?: number;
}

/**
 * Classify an SWC AST expression into an `AssignmentRValue` shape.
 *
 * Recognises the M16a-scoped simple shapes:
 *
 *   * Literals (number / string / bool / null / template literals
 *     without interpolation) -> `Literal`.
 *   * Bare identifiers (`b = a`) -> `Simple { source: "a" }`.
 *   * `obj.field` member access -> `FieldAccess { source: "obj", field: "field" }`.
 *   * `arr[42]` with integer literal index -> `IndexAccess { source: "arr", index: 42 }`.
 *   * `foo(...)` or `obj.method(...)` -> `FunctionReturn`.
 *   * Anything else -> `Compound` (the M14 reader-side compatibility
 *     fallback per the spec).
 *
 * The shapes covered here intentionally match the M16a verification
 * tests; the more elaborate destructuring / spread / nullish / etc.
 * shapes are M16b territory.
 */
function classifyAssignmentRhs(rhs: Expression): AssignmentRValue {
  if (!rhs || typeof rhs !== "object") {
    return { kind: "Compound" };
  }
  const t = (rhs as { type: string }).type;
  switch (t) {
    case "NumericLiteral":
    case "BigIntLiteral":
    case "StringLiteral":
    case "BooleanLiteral":
    case "NullLiteral":
      return { kind: "Literal" };
    case "TemplateLiteral": {
      // Template literal with no interpolation is a literal; with
      // interpolation it's Compound (each `${expr}` contributes a
      // dependency).  The Compound dependencies are surfaced as
      // best-effort by the runtime side which inspects the live
      // bindings, not the visitor.
      const tl = rhs as unknown as { expressions: Expression[] };
      return tl.expressions.length === 0
        ? { kind: "Literal" }
        : { kind: "Compound" };
    }
    case "Identifier": {
      const id = rhs as unknown as { value?: string };
      if (id.value) {
        return { kind: "Simple", source: id.value };
      }
      return { kind: "Compound" };
    }
    case "MemberExpression": {
      const me = rhs as unknown as {
        object: Expression;
        property: { type: string; value?: string };
        computed?: boolean;
      };
      const obj = me.object as unknown as { type: string; value?: string };
      // SWC MemberExpression carries no `computed` flag when it is a
      // plain `obj.field` access; computed access lands as
      // `property.type === "Computed"` instead.  Be defensive and
      // accept both shapes.
      const propType = me.property?.type;
      if (obj.type === "Identifier" && obj.value) {
        // Static field access: `obj.field`.
        if (propType === "Identifier" && me.property.value) {
          return {
            kind: "FieldAccess",
            source: obj.value,
            field: me.property.value,
          };
        }
        // Computed access (M16b): `arr[42]` or `obj["field"]`.
        if (propType === "Computed") {
          const inner = (me.property as unknown as { expression: Expression })
            .expression;
          const innerT = (inner as { type: string }).type;
          if (innerT === "NumericLiteral") {
            const idx = (inner as unknown as { value: number }).value;
            if (Number.isInteger(idx)) {
              return {
                kind: "IndexAccess",
                source: obj.value,
                index: idx,
              };
            }
          }
          if (innerT === "StringLiteral") {
            const field = (inner as unknown as { value: string }).value;
            return {
              kind: "FieldAccess",
              source: obj.value,
              field,
            };
          }
        }
        // Legacy `me.computed === true` shape (some older SWC builds).
        if (me.computed && propType === "NumericLiteral") {
          const idx = (me.property as unknown as { value: number }).value;
          if (Number.isInteger(idx)) {
            return {
              kind: "IndexAccess",
              source: obj.value,
              index: idx,
            };
          }
        }
      }
      return { kind: "Compound" };
    }
    case "CallExpression":
    case "NewExpression":
    case "TaggedTemplateExpression":
      return { kind: "FunctionReturn" };
    case "OptionalChainingExpression": {
      // M16b: `x = obj?.field` — desugars to a guarded MemberExpression.
      // We classify the underlying base shape so the chain still surfaces
      // as `FieldAccess` (or `IndexAccess` / `FunctionReturn`) when the
      // guard does not fire.  The runtime sees `undefined` for the
      // short-circuit case which the db-backend correlates against the
      // emitted `RValue` via the value snapshot.
      const oce = rhs as unknown as { base: Expression };
      return classifyAssignmentRhs(oce.base);
    }
    case "BinaryExpression": {
      // M16b: nullish coalescing (`a ?? b`) and logical assignment shorts
      // (`a || b`, `a && b`) carry two dependencies.  The M14 vocabulary
      // surfaces this as `Compound` — the precise per-branch
      // classification is left to the db-backend (it observes the
      // post-store value snapshot which tells it which branch was
      // taken).
      const be = rhs as unknown as { operator: string };
      void be;
      return { kind: "Compound" };
    }
    case "ParenthesisExpression": {
      const pe = rhs as unknown as { expression: Expression };
      return classifyAssignmentRhs(pe.expression);
    }
    case "TsAsExpression":
    case "TsSatisfiesExpression":
    case "TsTypeAssertion":
    case "TsConstAssertion":
    case "TsNonNullExpression": {
      const tse = rhs as unknown as { expression: Expression };
      return classifyAssignmentRhs(tse.expression);
    }
    default:
      return { kind: "Compound" };
  }
}

/**
 * Extract the target identifier from a simple LHS pattern.
 * Returns `null` if the pattern is destructured / computed / not
 * a single bare identifier (those shapes are handled by
 * `collectDestructuringWriteSites` per the M16b deliverables).
 */
function extractAssignmentTarget(pat: unknown): string | null {
  if (!pat || typeof pat !== "object") return null;
  const p = pat as { type: string; value?: string };
  if (p.type === "Identifier" && p.value) {
    return p.value;
  }
  return null;
}

// ---------- M16b: destructuring pattern decomposition ----------

/**
 * A single per-element write produced by a destructuring pattern.
 *
 * The recorder lowers `const { a, b } = obj;` into two
 * `__ct.write(siteId)` calls, one per unpacked element.  Each call
 * resolves through the manifest to the `(target, rvalue)` pair
 * described here.
 */
interface DestructuringWrite {
  target: string;
  rvalue: AssignmentRValue;
}

/**
 * Walk a destructuring LHS pattern and emit one `DestructuringWrite`
 * per unpacked element.
 *
 * The classifier handles:
 *
 *   * `ObjectPattern` — `const { a, b } = obj;`, `const { a: x } = obj;`,
 *     nested object/array patterns, defaults (`const { a = 10 } = obj;`).
 *     The `rvalueSource` is taken from the top-level RHS identifier
 *     (when known); the per-element `RValue` is `FieldAccess { source,
 *     field }` keyed on the property name.  Nested patterns recurse with
 *     `rvalue.kind === "Compound"` because the actual sub-expression
 *     read is itself a `FieldAccess` chain the runtime captures via
 *     value snapshots.
 *
 *   * `ArrayPattern` — `const [a, b] = arr;`, holes (`const [, b] = arr;`),
 *     defaults (`const [a, b = 10] = arr;`), and `RestElement`
 *     (`const [a, ...rest] = arr;`).  Element index drives the
 *     `IndexAccess { source, index }` RValue; the rest element is
 *     `Compound` because it carries a synthesised sub-array.
 *
 *   * `RestElement` and `AssignmentPattern` are unwrapped inline.
 *
 * The walker uses the `rhsSource` parameter (the top-level RHS
 * identifier name when the RHS is a bare `Identifier`) to populate
 * the `source` field on `FieldAccess` / `IndexAccess`.  When the RHS
 * is not a bare identifier, `source` is left undefined and the
 * db-backend correlates via the value snapshot.
 *
 * Computed property keys (`const { [k]: val } = obj;`) surface as
 * `Compound` because the key cannot be resolved statically.
 *
 * Reference: M16b deliverable 1.
 */
function collectDestructuringWrites(
  pat: unknown,
  rhsSource: string | undefined,
): DestructuringWrite[] {
  const writes: DestructuringWrite[] = [];
  collectDestructuringWritesInto(pat, rhsSource, writes);
  return writes;
}

function collectDestructuringWritesInto(
  pat: unknown,
  rhsSource: string | undefined,
  out: DestructuringWrite[],
): void {
  if (!pat || typeof pat !== "object") return;
  const p = pat as { type: string };

  switch (p.type) {
    case "Identifier": {
      // Bare identifier as a sub-pattern is handled by the caller
      // (object/array property walkers know the field/index and
      // construct the `RValue` themselves).
      return;
    }
    case "AssignmentPattern": {
      // `const { a = 10 } = obj` / `const [a = 10] = arr` —
      // the default is irrelevant for write-site bookkeeping;
      // recurse into the left-hand pattern.
      const ap = pat as { left: unknown };
      collectDestructuringWritesInto(ap.left, rhsSource, out);
      return;
    }
    case "ObjectPattern": {
      const op = pat as {
        properties: Array<{
          type: string;
          key?: { type: string; value?: string; expression?: Expression };
          value?: unknown;
        }>;
      };
      for (const prop of op.properties) {
        if (prop.type === "AssignmentPatternProperty") {
          // Shorthand: `{ a }` or `{ a = 10 }` (key.value is the name).
          const keyName = prop.key?.value;
          if (!keyName) continue;
          out.push({
            target: keyName,
            rvalue: {
              kind: "FieldAccess",
              source: rhsSource,
              field: keyName,
            },
          });
        } else if (prop.type === "KeyValuePatternProperty") {
          // Renaming: `{ a: x }` — the key is the field, value is the
          // sub-pattern (identifier or nested pattern).  Computed
          // property keys (`{ [k]: val }`) fall back to Compound
          // because the key is not statically known.
          const keyType = prop.key?.type;
          const field = prop.key?.value;
          const sub = prop.value as { type?: string; value?: string };

          if (keyType === "Computed") {
            // Computed key: target name comes from the value
            // sub-pattern (identifier), RValue is Compound.
            if (sub && sub.type === "Identifier" && sub.value) {
              out.push({
                target: sub.value,
                rvalue: { kind: "Compound" },
              });
            } else {
              // Nested pattern under computed key — recurse with
              // no source-field bookkeeping.
              collectDestructuringWritesInto(sub, undefined, out);
            }
            continue;
          }

          if (!field) continue;

          if (sub && sub.type === "Identifier" && sub.value) {
            // `{ a: x }` — `x` is bound to `obj.a`.
            out.push({
              target: sub.value,
              rvalue: {
                kind: "FieldAccess",
                source: rhsSource,
                field,
              },
            });
          } else if (sub && sub.type === "AssignmentPattern") {
            // `{ a: x = 10 }` — unwrap.
            const apSub = sub as unknown as { left: unknown };
            const left = apSub.left as { type?: string; value?: string };
            if (left && left.type === "Identifier" && left.value) {
              out.push({
                target: left.value,
                rvalue: {
                  kind: "FieldAccess",
                  source: rhsSource,
                  field,
                },
              });
            } else {
              collectDestructuringWritesInto(left, undefined, out);
            }
          } else {
            // Nested pattern: `{ a: { b } } = obj` — recurse without
            // a known sub-source identifier (the nested RHS is
            // `obj.a`, not a top-level bare identifier).
            collectDestructuringWritesInto(sub, undefined, out);
          }
        } else if (prop.type === "RestElement") {
          // `const { a, ...rest } = obj` — rest binds to a fresh
          // object containing the remaining own enumerable keys.
          const restArg = (prop as unknown as { argument: unknown }).argument;
          const ra = restArg as { type?: string; value?: string };
          if (ra && ra.type === "Identifier" && ra.value) {
            out.push({
              target: ra.value,
              rvalue: { kind: "Compound", source: rhsSource },
            });
          }
        }
      }
      return;
    }
    case "ArrayPattern": {
      const ap = pat as { elements: Array<unknown | null> };
      for (let i = 0; i < ap.elements.length; i++) {
        const el = ap.elements[i];
        if (el === null || el === undefined) continue;
        const elTyped = el as { type: string; value?: string };
        if (elTyped.type === "Identifier" && elTyped.value) {
          out.push({
            target: elTyped.value,
            rvalue: {
              kind: "IndexAccess",
              source: rhsSource,
              index: i,
            },
          });
        } else if (elTyped.type === "AssignmentPattern") {
          // `const [a = 10] = arr` — unwrap.
          const apEl = el as unknown as { left: unknown };
          const left = apEl.left as { type?: string; value?: string };
          if (left && left.type === "Identifier" && left.value) {
            out.push({
              target: left.value,
              rvalue: {
                kind: "IndexAccess",
                source: rhsSource,
                index: i,
              },
            });
          } else {
            collectDestructuringWritesInto(left, undefined, out);
          }
        } else if (elTyped.type === "RestElement") {
          // `const [a, ...rest] = arr` — rest is a fresh array slice.
          // The M16b spec calls this out specifically: emit a write
          // event with `Compound` because the slice is a derived
          // composite, not a single index lookup.
          const restArg = (el as unknown as { argument: unknown }).argument;
          const ra = restArg as { type?: string; value?: string };
          if (ra && ra.type === "Identifier" && ra.value) {
            out.push({
              target: ra.value,
              rvalue: { kind: "Compound", source: rhsSource },
            });
          }
        } else if (
          elTyped.type === "ObjectPattern" ||
          elTyped.type === "ArrayPattern"
        ) {
          // Nested destructuring inside array: `const [a, [b, c]] = nested`.
          // The nested sub-RHS is `nested[1]`; we do not have a bare
          // identifier name for that, so recurse without a source.
          collectDestructuringWritesInto(el, undefined, out);
        }
      }
      return;
    }
    default:
      return;
  }
}

/**
 * Detect whether an LHS pattern is a destructuring pattern (and thus
 * needs `collectDestructuringWrites` rather than the simple-target path).
 */
function isDestructuringPattern(pat: unknown): boolean {
  if (!pat || typeof pat !== "object") return false;
  const p = pat as { type: string };
  return p.type === "ObjectPattern" || p.type === "ArrayPattern";
}

/**
 * Best-effort: pull a bare identifier source name out of an expression
 * for use as the `RValue.source` field on destructuring writes.
 * Returns `undefined` for anything that is not a bare identifier so the
 * destructuring walker leaves the source unresolved (the db-backend
 * falls back to the value-snapshot correlation in that case).
 */
function extractBareIdentifier(
  expr: Expression | undefined,
): string | undefined {
  if (!expr || typeof expr !== "object") return undefined;
  const e = expr as { type: string; value?: string };
  if (e.type === "Identifier" && e.value) return e.value;
  if (e.type === "ParenthesisExpression") {
    const pe = expr as unknown as { expression: Expression };
    return extractBareIdentifier(pe.expression);
  }
  return undefined;
}

// ---------- line/column mapper ----------

export class LineColMapper {
  private lineStarts: number[];
  /**
   * The base offset from the SWC global span counter.
   * SWC uses a global offset counter across parseSync calls,
   * so the first file starts at 1, and subsequent files start
   * from where the previous file ended. This base offset is
   * subtracted from span offsets before resolving to line/col.
   */
  private baseOffset: number;

  constructor(source: string, baseOffset: number = 1) {
    this.baseOffset = baseOffset;
    this.lineStarts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source[i] === "\n") {
        this.lineStarts.push(i + 1);
      }
    }
  }

  /**
   * Convert a SWC span offset (global) to { line, col } (both 1-based).
   * The line is 1-based, col is 0-based.
   */
  resolve(offset: number): { line: number; col: number } {
    // Subtract the base offset to get a 0-based position within the source
    const pos = offset - this.baseOffset;
    // Clamp to valid range
    const clampedPos = Math.max(
      0,
      Math.min(pos, this.lineStarts[this.lineStarts.length - 1] || 0),
    );
    // Binary search for the line
    let lo = 0;
    let hi = this.lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.lineStarts[mid] <= clampedPos) {
        lo = mid;
      } else {
        hi = mid - 1;
      }
    }
    return { line: lo + 1, col: clampedPos - this.lineStarts[lo] };
  }
}

// ---------- directive prologue detection ----------

/**
 * Checks if a statement is a directive prologue ("use strict", etc.)
 */
function isDirective(stmt: Statement): boolean {
  if (stmt.type !== "ExpressionStatement") return false;
  const es = stmt as { expression: { type: string; value?: string } };
  return es.expression.type === "StringLiteral";
}

/**
 * Returns the number of leading directive prologue statements.
 */
function directivePrologueCount(stmts: Statement[]): number {
  let count = 0;
  for (const s of stmts) {
    if (isDirective(s)) {
      count++;
    } else {
      break;
    }
  }
  return count;
}

// ---------- super() detection for constructors ----------

/**
 * Check if a statement is a super() call (possibly with arguments).
 */
function isSuperCall(stmt: Statement): boolean {
  if (stmt.type !== "ExpressionStatement") return false;
  const expr = (
    stmt as { expression: { type: string; callee?: { type: string } } }
  ).expression;
  return expr.type === "CallExpression" && expr.callee?.type === "Super";
}

/**
 * Find the index of the super() call in a constructor body.
 * Returns -1 if not found.
 */
function findSuperCallIndex(stmts: Statement[]): number {
  for (let i = 0; i < stmts.length; i++) {
    if (isSuperCall(stmts[i])) return i;
  }
  return -1;
}

// ---------- check whether control can fall off the end of a body ----------

/**
 * Whether control can reach the end of the statement list `stmts`, so that a
 * function body ending there needs the implicit `__ct.ret` after it. A call
 * that returns by falling off its end must record its exit like one that
 * returns explicitly, even when the function also has an early `return`:
 * without it the trace leaves the call open, every later event is one frame
 * deeper than it ran, and the frame never closes.
 *
 * Conservative in the direction of recording: only a list whose last
 * statement certainly leaves the function (a `return`, a `throw`, a block
 * that ends so, an `if` both of whose branches end so, a `try` whose paths
 * all end so) is taken not to complete. Anything else gets the implicit
 * return, which is unreachable, and so never runs, when the body cannot in
 * fact fall off its end (a `switch` whose every case returns, an endless
 * loop). Completion as ECMA-262 defines it for statements:
 * https://tc39.es/ecma262/#sec-completion-record-specification-type
 */
function completesNormally(stmts: Statement[]): boolean {
  if (stmts.length === 0) return true;
  return statementCompletesNormally(stmts[stmts.length - 1]);
}

/** {@link completesNormally} for one statement. */
function statementCompletesNormally(stmt: Statement): boolean {
  switch (stmt.type) {
    case "ReturnStatement":
    case "ThrowStatement":
      return false;
    case "BlockStatement":
      return completesNormally((stmt as BlockStatement).stmts);
    case "IfStatement": {
      const ifStmt = stmt as { consequent: Statement; alternate?: Statement };
      return (
        ifStmt.alternate === undefined ||
        ifStmt.alternate === null ||
        statementCompletesNormally(ifStmt.consequent) ||
        statementCompletesNormally(ifStmt.alternate)
      );
    }
    case "TryStatement": {
      const tr = stmt as {
        block: BlockStatement;
        handler?: { body: BlockStatement } | null;
        finalizer?: BlockStatement | null;
      };
      // A finally block that leaves the function overrides the rest.
      if (tr.finalizer && !completesNormally(tr.finalizer.stmts)) return false;
      return (
        completesNormally(tr.block.stmts) ||
        (tr.handler !== undefined &&
          tr.handler !== null &&
          completesNormally(tr.handler.body.stmts))
      );
    }
    default:
      // Loops, `switch`, labelled statements (a `break` may leave them) and
      // every simple statement can complete normally.
      return true;
  }
}

// ---------- ensure block wrapping for single-statement bodies ----------

/**
 * If a statement is not a BlockStatement, wrap it in one.
 * Returns the BlockStatement.
 */
function ensureBlock(stmt: Statement): BlockStatement {
  if (stmt.type === "BlockStatement") return stmt as BlockStatement;
  return mkBlock([stmt]);
}

// ---------- main transformer ----------

export interface TransformContext {
  manifest: ManifestBuilder;
  pathIndex: number;
  mapper: LineColMapper;
  /**
   * Optional source map resolver for mapping generated-JS positions
   * back to original source positions. When set, manifest entries
   * will use original file paths and line numbers.
   */
  sourceMapResolver?: SourceMapResolver;
  /**
   * Resolve a generated-JS location to the manifest path index and
   * original line/col. If a source map resolver is configured, it will
   * attempt to resolve to the original position. Falls back to the
   * generated position.
   */
  resolveLocation: (
    line: number,
    col: number,
  ) => { pathIndex: number; line: number; col: number };
  /**
   * M37: statically computed per-step visible-locals map, keyed by the
   * AST node the step site belongs to.  `undefined` disables per-step
   * capture entirely (the pre-M37 shape).  See `scopes.ts`.
   */
  stepLocals?: StepLocalsMap;
  /**
   * M37: upper bound on locals captured per step.  Always set when
   * `stepLocals` is; see `DEFAULT_MAX_STEP_LOCALS`.
   */
  maxStepLocals: number;
}

/**
 * Helper: resolve a SWC span start offset to manifest location
 * (pathIndex, line, col), going through the source map if available.
 */
function resolveSpan(
  spanStart: number,
  ctx: TransformContext,
): { pathIndex: number; line: number; col: number } {
  const loc = ctx.mapper.resolve(spanStart);
  return ctx.resolveLocation(loc.line, loc.col);
}

/**
 * Transform an SWC Module AST in-place, injecting __ct instrumentation.
 */
export function transformModule(module: Module, ctx: TransformContext): void {
  // Register a top-level "module" function
  const modLoc = ctx.resolveLocation(1, 0);
  const moduleFnId = ctx.manifest.addFunction(
    "<module>",
    modLoc.pathIndex,
    modLoc.line,
    modLoc.col,
  );
  ctx.manifest.addCallSite(
    moduleFnId,
    modLoc.pathIndex,
    modLoc.line,
    modLoc.col,
  );

  // Process module body items
  const newBody: ModuleItem[] = [];

  // Count directive prologues in module body
  // Module items can be statements or module declarations; only statements can be directives
  let directiveCount = 0;
  for (const item of module.body) {
    if ("type" in item && isDirective(item as Statement)) {
      directiveCount++;
    } else {
      break;
    }
  }

  // Add directives first
  for (let i = 0; i < directiveCount; i++) {
    newBody.push(module.body[i]);
  }

  // Add __ct.enter for the module
  newBody.push(mkModuleEnterCall(moduleFnId) as unknown as ModuleItem);

  // Process remaining items
  for (let i = directiveCount; i < module.body.length; i++) {
    const item = module.body[i];
    transformModuleItem(item, ctx);

    // Insert step before executable statements (not import/export declarations)
    if (isExecutableModuleItem(item)) {
      const span = (item as unknown as { span: Span }).span;
      const resolved = resolveSpan(span.start, ctx);
      const locals = stepLocalsFor(item, ctx);
      const siteId = ctx.manifest.addStepSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        stepLocalNames(locals),
      );
      newBody.push(mkStepCall(siteId, locals) as unknown as ModuleItem);
    }

    newBody.push(item);

    // M16a: emit one __ct.write call per recognised simple-assignment
    // shape in the top-level statement.  Module-level `const`/`let`
    // declarations are the common case here (entry-point scripts).
    if ("type" in item) {
      for (const site of collectAssignmentSitesFromStatement(
        item as unknown as Statement,
        ctx,
      )) {
        newBody.push(
          mkWriteCall(site.siteId, site.target) as unknown as ModuleItem,
        );
      }
    }
  }

  // Add __ct.ret at module end
  const retSiteId = ctx.manifest.addReturnSite(
    moduleFnId,
    modLoc.pathIndex,
    modLoc.line,
    modLoc.col,
  );
  void retSiteId;
  newBody.push(mkExprStmt(mkRetExpr(moduleFnId)) as unknown as ModuleItem);

  module.body = newBody;
}

/**
 * Check if a module item is an executable statement (not a pure declaration like import/export).
 */
function isExecutableModuleItem(item: ModuleItem): boolean {
  const t = (item as { type: string }).type;
  // Module declarations that are NOT executable
  if (
    t === "ImportDeclaration" ||
    t === "ExportAllDeclaration" ||
    t === "ExportNamedDeclaration" ||
    t === "TsImportEqualsDeclaration" ||
    t === "TsExportAssignment" ||
    t === "TsNamespaceExportDeclaration" ||
    t === "TsInterfaceDeclaration" ||
    t === "TsTypeAliasDeclaration" ||
    t === "TsModuleDeclaration"
  ) {
    return false;
  }
  // ExportDeclaration and ExportDefaultDeclaration/ExportDefaultExpression contain executable code
  // but we'll treat them as executable items
  if (t === "EmptyStatement") return false;
  return true;
}

/**
 * Transform a module item in-place — descend into functions, classes, etc.
 */
function transformModuleItem(item: ModuleItem, ctx: TransformContext): void {
  const t = (item as { type: string }).type;

  if (t === "ExportDeclaration") {
    const ed = item as unknown as { declaration: Statement };
    transformStatement(ed.declaration, ctx);
    return;
  }

  if (t === "ExportDefaultDeclaration") {
    const edd = item as unknown as { decl: { type: string } };
    if (edd.decl.type === "FunctionExpression") {
      transformFunctionExpression(
        edd.decl as unknown as FunctionExpression,
        ctx,
      );
    } else if (edd.decl.type === "ClassExpression") {
      transformClassBody(
        edd.decl as unknown as { body: Array<{ type: string }> },
        ctx,
      );
    }
    return;
  }

  if (t === "ExportDefaultExpression") {
    const ede = item as unknown as { expression: Expression };
    transformExpression(ede.expression, ctx);
    return;
  }

  // For statements, delegate
  if (isStatementType(t)) {
    transformStatement(item as unknown as Statement, ctx);
  }
}

function isStatementType(t: string): boolean {
  return (
    t === "BlockStatement" ||
    t === "EmptyStatement" ||
    t === "DebuggerStatement" ||
    t === "WithStatement" ||
    t === "ReturnStatement" ||
    t === "LabeledStatement" ||
    t === "BreakStatement" ||
    t === "ContinueStatement" ||
    t === "IfStatement" ||
    t === "SwitchStatement" ||
    t === "ThrowStatement" ||
    t === "TryStatement" ||
    t === "WhileStatement" ||
    t === "DoWhileStatement" ||
    t === "ForStatement" ||
    t === "ForInStatement" ||
    t === "ForOfStatement" ||
    t === "ExpressionStatement" ||
    t === "FunctionDeclaration" ||
    t === "ClassDeclaration" ||
    t === "VariableDeclaration"
  );
}

// ---------- statement transformer ----------

function transformStatement(stmt: Statement, ctx: TransformContext): void {
  switch (stmt.type) {
    case "FunctionDeclaration":
      transformFunctionDecl(stmt as FunctionDeclaration, ctx);
      break;
    case "ClassDeclaration": {
      const cd = stmt as unknown as { body: Array<{ type: string }> };
      transformClassBody(cd, ctx);
      break;
    }
    case "VariableDeclaration": {
      const vd = stmt as unknown as {
        declarations: Array<{ init?: Expression }>;
      };
      for (const decl of vd.declarations) {
        if (decl.init) {
          transformExpression(decl.init, ctx);
        }
      }
      break;
    }
    case "ExpressionStatement": {
      const es = stmt as unknown as { expression: Expression };
      transformExpression(es.expression, ctx);
      break;
    }
    case "IfStatement": {
      const is = stmt as unknown as {
        test: Expression;
        consequent: Statement;
        alternate?: Statement;
      };
      transformExpression(is.test, ctx);

      // Ensure block for consequent
      is.consequent = ensureBlock(is.consequent);
      transformBlockBody((is.consequent as BlockStatement).stmts, ctx);

      if (is.alternate) {
        if (is.alternate.type !== "IfStatement") {
          is.alternate = ensureBlock(is.alternate);
          transformBlockBody((is.alternate as BlockStatement).stmts, ctx);
        } else {
          transformStatement(is.alternate, ctx);
        }
      }
      break;
    }
    case "WhileStatement":
    case "DoWhileStatement": {
      const ws = stmt as unknown as { test: Expression; body: Statement };
      transformExpression(ws.test, ctx);
      ws.body = ensureBlock(ws.body);
      transformBlockBody((ws.body as BlockStatement).stmts, ctx);
      break;
    }
    case "ForStatement": {
      const fs = stmt as unknown as {
        init?:
          | { type: string; declarations?: Array<{ init?: Expression }> }
          | Expression;
        test?: Expression;
        update?: Expression;
        body: Statement;
      };
      if (fs.init) {
        if ((fs.init as { type: string }).type === "VariableDeclaration") {
          const vd = fs.init as { declarations: Array<{ init?: Expression }> };
          for (const d of vd.declarations) {
            if (d.init) transformExpression(d.init, ctx);
          }
        } else {
          transformExpression(fs.init as Expression, ctx);
        }
      }
      if (fs.test) transformExpression(fs.test, ctx);
      if (fs.update) transformExpression(fs.update, ctx);
      fs.body = ensureBlock(fs.body);
      transformBlockBody((fs.body as BlockStatement).stmts, ctx);
      break;
    }
    case "ForInStatement":
    case "ForOfStatement": {
      const fis = stmt as unknown as { right: Expression; body: Statement };
      transformExpression(fis.right, ctx);
      fis.body = ensureBlock(fis.body);
      transformBlockBody((fis.body as BlockStatement).stmts, ctx);
      break;
    }
    case "SwitchStatement": {
      const ss = stmt as unknown as {
        discriminant: Expression;
        cases: Array<{ consequent: Statement[] }>;
      };
      transformExpression(ss.discriminant, ctx);
      for (const c of ss.cases) {
        transformBlockBody(c.consequent, ctx);
      }
      break;
    }
    case "TryStatement": {
      const ts = stmt as unknown as {
        block: BlockStatement;
        handler?: { body: BlockStatement; param?: unknown };
        finalizer?: BlockStatement;
      };
      transformBlockBody(ts.block.stmts, ctx);
      if (ts.handler) {
        transformBlockBody(ts.handler.body.stmts, ctx);
      }
      if (ts.finalizer) {
        transformBlockBody(ts.finalizer.stmts, ctx);
      }
      break;
    }
    case "ThrowStatement": {
      const thrw = stmt as unknown as { argument: Expression };
      transformExpression(thrw.argument, ctx);
      break;
    }
    case "LabeledStatement": {
      const ls = stmt as unknown as { body: Statement };
      transformStatement(ls.body, ctx);
      break;
    }
    case "BlockStatement": {
      const bs = stmt as BlockStatement;
      transformBlockBody(bs.stmts, ctx);
      break;
    }
    case "ReturnStatement": {
      const rs = stmt as unknown as { argument?: Expression };
      if (rs.argument) transformExpression(rs.argument, ctx);
      break;
    }
    case "WithStatement": {
      const ws2 = stmt as unknown as { object: Expression; body: Statement };
      transformExpression(ws2.object, ctx);
      ws2.body = ensureBlock(ws2.body);
      transformBlockBody((ws2.body as BlockStatement).stmts, ctx);
      break;
    }
    default:
      // EmptyStatement, DebuggerStatement, BreakStatement, ContinueStatement, TS declarations
      break;
  }
}

/**
 * Transform statements inside a block, inserting step calls.
 * Modifies the array in-place.
 *
 * M16a: after the original statement we also emit one
 * `__ct.write(siteId)` call per recognised simple-assignment shape
 * (see `collectAssignmentSitesFromStatement`).  The write call lands
 * *after* the statement so the runtime observes the post-store
 * value when it inspects the live binding.
 */
function transformBlockBody(stmts: Statement[], ctx: TransformContext): void {
  const newStmts: Statement[] = [];
  for (const stmt of stmts) {
    // Recurse into the statement first to handle nested functions, etc.
    transformStatement(stmt, ctx);

    // Insert step call before executable statements
    if (isExecutableStatement(stmt)) {
      const span = (stmt as unknown as { span: Span }).span;
      const resolved = resolveSpan(span.start, ctx);
      const locals = stepLocalsFor(stmt, ctx);
      const siteId = ctx.manifest.addStepSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        stepLocalNames(locals),
      );
      newStmts.push(mkStepCall(siteId, locals));
    }
    newStmts.push(stmt);

    // M16a: emit __ct.write calls for any simple-assignment shapes
    // recognised in this statement.  We do this AFTER the statement
    // so the runtime sees the post-store value when it inspects the
    // live binding via the manifest's target name.
    for (const site of collectAssignmentSitesFromStatement(stmt, ctx)) {
      newStmts.push(mkWriteCall(site.siteId, site.target));
    }
  }

  // Replace contents in-place
  stmts.length = 0;
  stmts.push(...newStmts);
}

/**
 * M16a: walk a statement's AST and register write-site manifest
 * entries for every recognised simple-assignment shape.  Returns the
 * list of `siteId`s the caller should emit `__ct.write` calls for.
 *
 * Recognised shapes (see `classifyAssignmentRhs` for the RHS
 * variants):
 *
 *   * `VariableDeclaration` with a single identifier binder:
 *     `let x = expr`, `const b = a`.  We register one write site per
 *     declarator with a non-destructuring identifier LHS — the M14
 *     spec carries one Assignment event per LHS bind, so multiple
 *     declarators in `let a = 1, b = 2;` get two write sites.
 *   * `AssignmentExpression` with an Identifier LHS:
 *     `a = expr`, `a += expr`, `a -= expr`, `a *= expr`, `a /= expr`.
 *     Compound assignment ops (`+= -= *= /=`) are classified as
 *     `Compound([source_of_rhs, prev_value_of_lhs])` per the M14 spec
 *     because the RHS implicitly depends on the LHS's prior value.
 *     For simplicity we surface them as `Compound`, leaving the more
 *     precise classification to the db-backend.
 *
 * Other shapes (destructuring, computed property assignment, etc.)
 * fall through with no write site emitted.  Those are M16b
 * territory and the lack of a write site is the M16a contract: the
 * db-backend falls back to Path B for them.
 */
function collectAssignmentSitesFromStatement(
  stmt: Statement,
  ctx: TransformContext,
): Array<{ siteId: number; target: string }> {
  const sites: Array<{ siteId: number; target: string }> = [];

  /**
   * Helper: register every destructuring write produced by an LHS
   * pattern against the RHS init expression.  Returns the list of
   * siteIds registered.  M16b deliverable 2 — runtime-dynamic
   * destructuring widths surface as one write site per unpacked
   * element.
   */
  const emitDestructuringWriteSites = (
    pat: unknown,
    init: Expression,
    span: Span,
  ): void => {
    const rhsSource = extractBareIdentifier(init);
    const writes = collectDestructuringWrites(pat, rhsSource);
    if (writes.length === 0) return;
    const resolved = resolveSpan(span.start, ctx);
    for (const w of writes) {
      const id = ctx.manifest.addWriteSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        w.target,
        w.rvalue.kind,
        {
          source: w.rvalue.source,
          field: w.rvalue.field,
          index: w.rvalue.index,
        },
      );
      sites.push({ siteId: id, target: w.target });
    }
  };

  if (stmt.type === "VariableDeclaration") {
    const vd = stmt as unknown as {
      declarations: Array<{
        type: string;
        id: unknown;
        init?: Expression;
        span?: Span;
      }>;
    };
    for (const decl of vd.declarations) {
      if (!decl.init) continue;
      const span =
        (decl as { span?: Span }).span ??
        (stmt as unknown as { span: Span }).span;

      // M16b: destructuring LHS — emit one write site per unpacked
      // element.  The runtime sees runtime-dynamic widths via the
      // per-element manifest entry rather than a single packed site.
      if (isDestructuringPattern(decl.id)) {
        emitDestructuringWriteSites(decl.id, decl.init, span);
        continue;
      }

      const target = extractAssignmentTarget(decl.id);
      if (target === null) continue;
      const rvalue = classifyAssignmentRhs(decl.init);
      const resolved = resolveSpan(span.start, ctx);
      const siteId = ctx.manifest.addWriteSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        target,
        rvalue.kind,
        {
          source: rvalue.source,
          field: rvalue.field,
          index: rvalue.index,
        },
      );
      sites.push({ siteId, target });
    }
    return sites;
  }

  if (stmt.type === "ExpressionStatement") {
    const es = stmt as unknown as { expression: Expression };
    let expr = es.expression;
    // Unwrap parenthesised assignment: `({ a, b } = obj);`.
    if (expr && (expr as { type: string }).type === "ParenthesisExpression") {
      expr = (expr as unknown as { expression: Expression }).expression;
    }
    if (expr && (expr as { type: string }).type === "AssignmentExpression") {
      const ae = expr as unknown as {
        operator?: string;
        left: Expression;
        right: Expression;
        span?: Span;
      };
      const span = ae.span ?? (stmt as unknown as { span: Span }).span;

      // M16b: destructuring assignment expression — `({ a, b } = obj)`
      // or `[a, b] = arr` — emit one write site per unpacked element.
      if (
        (ae.operator === undefined || ae.operator === "=") &&
        isDestructuringPattern(ae.left)
      ) {
        emitDestructuringWriteSites(ae.left, ae.right, span);
        return sites;
      }

      const target = extractAssignmentTarget(ae.left);
      if (target !== null) {
        // Compound-assignment operators (`+=` etc.) carry an implicit
        // load-of-target; classify as Compound to express the
        // dependency on the prior value.  The bare `=` case uses the
        // full RHS classifier.
        const rvalue: AssignmentRValue =
          ae.operator && ae.operator !== "="
            ? { kind: "Compound" }
            : classifyAssignmentRhs(ae.right);
        const resolved = resolveSpan(span.start, ctx);
        const siteId = ctx.manifest.addWriteSite(
          resolved.pathIndex,
          resolved.line,
          resolved.col,
          target,
          rvalue.kind,
          {
            source: rvalue.source,
            field: rvalue.field,
            index: rvalue.index,
          },
        );
        sites.push({ siteId, target });
      }
    }
  }

  return sites;
}

function isExecutableStatement(stmt: Statement): boolean {
  const t = stmt.type;
  if (t === "EmptyStatement") return false;
  // Don't count type-only declarations
  if (
    t === "TsInterfaceDeclaration" ||
    t === "TsTypeAliasDeclaration" ||
    t === "TsModuleDeclaration"
  )
    return false;
  return true;
}

// ---------- expression transformer (descend into nested functions) ----------

function transformExpression(expr: Expression, ctx: TransformContext): void {
  if (!expr || typeof expr !== "object") return;

  const t = (expr as { type: string }).type;

  switch (t) {
    case "ArrowFunctionExpression":
      transformArrowFunction(expr as unknown as ArrowFunctionExpression, ctx);
      break;
    case "FunctionExpression":
      transformFunctionExpression(expr as unknown as FunctionExpression, ctx);
      break;
    case "ClassExpression": {
      const ce = expr as unknown as { body: Array<{ type: string }> };
      transformClassBody(ce, ctx);
      break;
    }
    case "CallExpression":
    case "NewExpression": {
      const ce = expr as unknown as {
        callee: Expression;
        arguments?: Array<{ expression: Expression }>;
      };
      if (
        ce.callee &&
        (ce.callee as { type: string }).type !== "Super" &&
        (ce.callee as { type: string }).type !== "Import"
      ) {
        transformExpression(ce.callee, ctx);
      }
      if (ce.arguments) {
        for (const arg of ce.arguments) {
          transformExpression(arg.expression, ctx);
        }
      }
      break;
    }
    case "MemberExpression":
    case "SuperPropExpression": {
      const me = expr as unknown as {
        object?: Expression;
        property?: Expression;
      };
      if (me.object) transformExpression(me.object, ctx);
      break;
    }
    case "AssignmentExpression": {
      const ae = expr as unknown as { left: Expression; right: Expression };
      transformExpression(ae.right, ctx);
      break;
    }
    case "BinaryExpression": {
      const be = expr as unknown as { left: Expression; right: Expression };
      transformExpression(be.left, ctx);
      transformExpression(be.right, ctx);
      break;
    }
    case "ConditionalExpression": {
      const ce2 = expr as unknown as {
        test: Expression;
        consequent: Expression;
        alternate: Expression;
      };
      transformExpression(ce2.test, ctx);
      transformExpression(ce2.consequent, ctx);
      transformExpression(ce2.alternate, ctx);
      break;
    }
    case "UnaryExpression":
    case "UpdateExpression":
    case "AwaitExpression": {
      const ue = expr as unknown as { argument: Expression };
      transformExpression(ue.argument, ctx);
      break;
    }
    case "SequenceExpression": {
      const se = expr as unknown as { expressions: Expression[] };
      for (const e of se.expressions) {
        transformExpression(e, ctx);
      }
      break;
    }
    case "ArrayExpression": {
      const ae2 = expr as unknown as {
        elements: Array<{ expression?: Expression } | undefined>;
      };
      for (const el of ae2.elements) {
        if (el && el.expression) transformExpression(el.expression, ctx);
      }
      break;
    }
    case "ObjectExpression": {
      const oe = expr as unknown as {
        properties: Array<{
          type: string;
          value?: Expression;
          function?: { body?: BlockStatement };
          body?: BlockStatement;
          param?: unknown;
        }>;
      };
      for (const prop of oe.properties) {
        if (prop.type === "KeyValueProperty" && prop.value) {
          transformExpression(prop.value, ctx);
        } else if (prop.type === "MethodProperty") {
          transformMethodProperty(prop as unknown as MethodProperty, ctx);
        } else if (prop.type === "GetterProperty") {
          transformGetterProperty(prop as unknown as GetterProperty, ctx);
        } else if (prop.type === "SetterProperty") {
          transformSetterProperty(prop as unknown as SetterProperty, ctx);
        } else if (prop.type === "SpreadElement") {
          const se2 = prop as unknown as { arguments: Expression };
          transformExpression(se2.arguments, ctx);
        }
      }
      break;
    }
    case "TemplateLiteral": {
      const tl = expr as unknown as { expressions: Expression[] };
      for (const e of tl.expressions) {
        transformExpression(e, ctx);
      }
      break;
    }
    case "TaggedTemplateExpression": {
      const tte = expr as unknown as {
        tag: Expression;
        template: { expressions: Expression[] };
      };
      transformExpression(tte.tag, ctx);
      for (const e of tte.template.expressions) {
        transformExpression(e, ctx);
      }
      break;
    }
    case "YieldExpression": {
      const ye = expr as unknown as { argument?: Expression };
      if (ye.argument) transformExpression(ye.argument, ctx);
      break;
    }
    case "ParenthesisExpression": {
      const pe = expr as unknown as { expression: Expression };
      transformExpression(pe.expression, ctx);
      break;
    }
    case "OptionalChainingExpression": {
      const oce = expr as unknown as { base: Expression };
      transformExpression(oce.base, ctx);
      break;
    }
    case "TsAsExpression":
    case "TsSatisfiesExpression":
    case "TsTypeAssertion":
    case "TsConstAssertion":
    case "TsNonNullExpression": {
      const tse = expr as unknown as { expression: Expression };
      transformExpression(tse.expression, ctx);
      break;
    }
    case "TsInstantiation": {
      const ti = expr as unknown as { expression: Expression };
      transformExpression(ti.expression, ctx);
      break;
    }
    default:
      // Identifier, Literal, ThisExpression, MetaProperty, etc. — no children to recurse into
      break;
  }
}

// ---------- function transformers ----------

function getFunctionName(node: {
  type: string;
  identifier?: { value: string };
  key?: { type: string; value?: string };
}): string {
  if (node.identifier && node.identifier.value) return node.identifier.value;
  if (node.key) {
    if (node.key.type === "Identifier" && node.key.value) return node.key.value;
    if (node.key.type === "StringLiteral" && node.key.value)
      return node.key.value;
  }
  return "<anonymous>";
}

function transformFunctionDecl(
  decl: FunctionDeclaration,
  ctx: TransformContext,
): void {
  if (!decl.body) return;

  const resolved = resolveSpan(decl.span.start, ctx);
  const name = decl.identifier?.value ?? "<anonymous>";
  const params = extractParamNames(decl.params as unknown[]);
  const fnId = ctx.manifest.addFunction(
    name,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );

  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );

  instrumentFunctionBody(decl.body, fnId, false, ctx, params);
}

function transformFunctionExpression(
  expr: FunctionExpression,
  ctx: TransformContext,
): void {
  if (!expr.body) return;

  const resolved = resolveSpan(expr.span.start, ctx);
  const name = getFunctionName(
    expr as unknown as { type: string; identifier?: { value: string } },
  );
  const params = extractParamNames(expr.params as unknown[]);
  const fnId = ctx.manifest.addFunction(
    name,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );

  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );

  instrumentFunctionBody(expr.body, fnId, false, ctx, params);
}

function transformArrowFunction(
  expr: ArrowFunctionExpression,
  ctx: TransformContext,
): void {
  const resolved = resolveSpan(expr.span.start, ctx);
  const params = expr.params.flatMap((param) => collectBindingNames(param));
  const fnId = ctx.manifest.addFunction(
    "<arrow>",
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );

  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );

  if (expr.body.type === "BlockStatement") {
    // Arrow with block body
    instrumentFunctionBody(
      expr.body as BlockStatement,
      fnId,
      false,
      ctx,
      params,
      /* isArrow */ true,
    );
  } else {
    // Arrow with expression body: (x) => expr
    // Transform to: (x) => { __ct.enter(fnId, arguments); __ct.step(siteId); return __ct.ret(fnId, expr); }
    const originalExpr = expr.body as Expression;
    transformExpression(originalExpr, ctx);

    const bodyResolved = resolveSpan(
      (originalExpr as unknown as { span: Span }).span.start,
      ctx,
    );
    // The concise body's only step sees the arrow's parameters — the
    // scope analysis keys that set on the body expression node.
    const bodyLocals = stepLocalsFor(originalExpr, ctx);
    const stepSiteId = ctx.manifest.addStepSite(
      bodyResolved.pathIndex,
      bodyResolved.line,
      bodyResolved.col,
      stepLocalNames(bodyLocals),
    );
    ctx.manifest.addReturnSite(
      fnId,
      bodyResolved.pathIndex,
      bodyResolved.line,
      bodyResolved.col,
    );

    const block = mkBlock([
      mkArrowEnterCall(fnId, params),
      mkStepCall(stepSiteId, bodyLocals),
      mkReturnStmt(mkRetExpr(fnId, originalExpr)) as Statement,
    ]);

    (expr as { body: BlockStatement | Expression }).body = block;
  }
}

function transformMethodProperty(
  prop: MethodProperty,
  ctx: TransformContext,
): void {
  // MethodProperty has Fn fields directly on it
  const fn = prop as unknown as {
    body?: BlockStatement;
    span: Span;
    key?: { type: string; value?: string };
    params?: unknown[];
  };
  if (!fn.body) return;

  const resolved = resolveSpan(fn.span.start, ctx);
  const name = getFunctionName(
    fn as unknown as { type: string; key?: { type: string; value?: string } },
  );
  const params = fn.params ? extractParamNames(fn.params) : [];
  const fnId = ctx.manifest.addFunction(
    name,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );
  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );
  instrumentFunctionBody(fn.body, fnId, false, ctx, params);
}

function transformGetterProperty(
  prop: GetterProperty,
  ctx: TransformContext,
): void {
  if (!prop.body) return;
  const resolved = resolveSpan(prop.span.start, ctx);
  const keyName = getFunctionName(
    prop as unknown as { type: string; key?: { type: string; value?: string } },
  );
  // Getters have no parameters
  const fnId = ctx.manifest.addFunction(
    `get ${keyName}`,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );
  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );
  instrumentFunctionBody(prop.body, fnId, false, ctx, []);
}

function transformSetterProperty(
  prop: SetterProperty,
  ctx: TransformContext,
): void {
  if (!prop.body) return;
  const resolved = resolveSpan(prop.span.start, ctx);
  const keyName = getFunctionName(
    prop as unknown as { type: string; key?: { type: string; value?: string } },
  );
  // Setters have one parameter from prop.param
  const setterParam = (prop as unknown as { param?: unknown }).param;
  const params = setterParam ? extractParamNames([setterParam]) : [];
  const fnId = ctx.manifest.addFunction(
    `set ${keyName}`,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );
  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );
  instrumentFunctionBody(prop.body, fnId, false, ctx, params);
}

function transformClassBody(
  cls: { body: Array<{ type: string }> },
  ctx: TransformContext,
): void {
  // Also handle superClass expressions in class declarations/expressions
  const clsAny = cls as unknown as { superClass?: Expression };
  if (clsAny.superClass) {
    transformExpression(clsAny.superClass, ctx);
  }

  for (const member of cls.body) {
    switch (member.type) {
      case "Constructor": {
        const ctor = member as unknown as Constructor;
        transformConstructor(ctor, cls, ctx);
        break;
      }
      case "ClassMethod": {
        const cm = member as unknown as ClassMethod;
        transformClassMethod(cm, ctx);
        break;
      }
      case "PrivateMethod": {
        const pm = member as unknown as PrivateMethod;
        transformClassMethod(pm as unknown as ClassMethod, ctx);
        break;
      }
      case "ClassProperty":
      case "PrivateProperty": {
        const cp = member as unknown as { value?: Expression };
        if (cp.value) transformExpression(cp.value, ctx);
        break;
      }
      case "StaticBlock": {
        const sb = member as unknown as { body: BlockStatement };
        transformBlockBody(sb.body.stmts, ctx);
        break;
      }
      default:
        break;
    }
  }
}

function transformConstructor(
  ctor: Constructor,
  cls: { body: Array<{ type: string }> },
  ctx: TransformContext,
): void {
  if (!ctor.body) return;

  const resolved = resolveSpan(ctor.span.start, ctx);
  const params = extractParamNames(ctor.params as unknown[]);
  const fnId = ctx.manifest.addFunction(
    "constructor",
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );
  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );

  // Check if this is a derived constructor (has superClass)
  const clsAny = cls as unknown as { superClass?: Expression };
  const isDerived = !!clsAny.superClass;

  instrumentFunctionBody(ctor.body, fnId, isDerived, ctx, params);
}

function transformClassMethod(cm: ClassMethod, ctx: TransformContext): void {
  const fn = cm.function;
  if (!fn.body) return;

  const resolved = resolveSpan(cm.span.start, ctx);
  const name = getFunctionName(
    cm as unknown as { type: string; key?: { type: string; value?: string } },
  );
  const params = extractParamNames(fn.params as unknown[]);
  const fnId = ctx.manifest.addFunction(
    name,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    params,
  );
  ctx.manifest.addCallSite(
    fnId,
    resolved.pathIndex,
    resolved.line,
    resolved.col,
  );

  instrumentFunctionBody(fn.body, fnId, false, ctx, params);
}

// ---------- core function body instrumentation ----------

/**
 * Instrument a function body:
 * 1. Insert __ct.enter(fnId, arguments) after directive prologues
 *    (or after super() for derived constructors)
 * 2. Rewrite return statements to use __ct.ret(fnId, expr)
 * 3. Insert step calls before each executable statement
 * 4. Append implicit __ct.ret(fnId) where control can fall off the end
 */
/**
 * Build the `__ct.step` call for a statement, registering its site and
 * resolving the location through source maps.
 *
 * Returns the statement to emit rather than the raw site id so the
 * site's captured-locals list is guaranteed to match the array the call
 * passes — the native addon zips the two positionally, so they must be
 * produced together.
 */
function mkStepCallForStmt(stmt: Statement, ctx: TransformContext): Statement {
  const span = (stmt as unknown as { span: Span }).span;
  const resolved = resolveSpan(span.start, ctx);
  const locals = stepLocalsFor(stmt, ctx);
  const siteId = ctx.manifest.addStepSite(
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    stepLocalNames(locals),
  );
  return mkStepCall(siteId, locals);
}

function instrumentFunctionBody(
  body: BlockStatement,
  fnId: number,
  isDerivedCtor: boolean,
  ctx: TransformContext,
  paramNames?: string[],
  // Arrow functions have no `arguments` binding, so their entry event
  // has to name the parameters explicitly. See mkArrowEnterCall.
  isArrow: boolean = false,
): void {
  const mkEntry = (id: number): Statement =>
    isArrow ? mkArrowEnterCall(id, paramNames ?? []) : mkEnterCall(id);
  const stmts = body.stmts;

  // First, recurse into all statements to handle nested functions
  for (const stmt of stmts) {
    transformStatement(stmt, ctx);
  }

  // Rewrite return statements
  rewriteReturns(stmts, fnId, ctx);

  // Now insert step calls before each executable statement
  const withSteps: Statement[] = [];
  const dirCount = directivePrologueCount(stmts);

  // Add directive prologues first (no step before them)
  for (let i = 0; i < dirCount; i++) {
    withSteps.push(stmts[i]);
  }

  // M16a: emit one __ct.write call per named parameter immediately
  // after __ct.enter so the trace records the parameter binding as
  // an explicit `Assignment` event.  The runtime classifies these
  // as `RValue::Compound([])` (the actual values flow through the
  // call args; the db-backend correlates them via the manifest's
  // function signature).
  const emitParamWrites = (): void => {
    if (!paramNames || paramNames.length === 0) return;
    const bodySpan = body.span;
    const resolved = resolveSpan(bodySpan.start, ctx);
    for (const name of paramNames) {
      if (!name || name.startsWith("...") || name.startsWith("_param")) {
        // Skip rest parameters and the synthetic placeholders
        // returned by `extractPatternName` for destructured params;
        // M16b extends this to per-element writes.
        continue;
      }
      const siteId = ctx.manifest.addWriteSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        name,
        "Compound",
      );
      withSteps.push(mkWriteCall(siteId, name));
    }
  };

  if (isDerivedCtor) {
    // For derived constructors, we need to find the super() call
    // and insert __ct.enter after it
    const superIdx = findSuperCallIndex(stmts);
    if (superIdx >= 0) {
      // Add everything up to and including super(), with steps
      for (let i = dirCount; i <= superIdx; i++) {
        if (isExecutableStatement(stmts[i])) {
          withSteps.push(mkStepCallForStmt(stmts[i], ctx));
        }
        withSteps.push(stmts[i]);
        for (const site of collectAssignmentSitesFromStatement(stmts[i], ctx)) {
          withSteps.push(mkWriteCall(site.siteId, site.target));
        }
      }

      // Insert __ct.enter after super()
      withSteps.push(mkEntry(fnId));
      emitParamWrites();

      // Add remaining statements with steps
      for (let i = superIdx + 1; i < stmts.length; i++) {
        if (isExecutableStatement(stmts[i])) {
          withSteps.push(mkStepCallForStmt(stmts[i], ctx));
        }
        withSteps.push(stmts[i]);
        for (const site of collectAssignmentSitesFromStatement(stmts[i], ctx)) {
          withSteps.push(mkWriteCall(site.siteId, site.target));
        }
      }
    } else {
      // No super() found — insert enter at beginning (after directives)
      withSteps.push(mkEntry(fnId));
      emitParamWrites();
      for (let i = dirCount; i < stmts.length; i++) {
        if (isExecutableStatement(stmts[i])) {
          withSteps.push(mkStepCallForStmt(stmts[i], ctx));
        }
        withSteps.push(stmts[i]);
        for (const site of collectAssignmentSitesFromStatement(stmts[i], ctx)) {
          withSteps.push(mkWriteCall(site.siteId, site.target));
        }
      }
    }
  } else {
    // Normal function — insert enter after directive prologues
    withSteps.push(mkEntry(fnId));
    emitParamWrites();

    for (let i = dirCount; i < stmts.length; i++) {
      if (isExecutableStatement(stmts[i])) {
        withSteps.push(mkStepCallForStmt(stmts[i], ctx));
      }
      withSteps.push(stmts[i]);
      for (const site of collectAssignmentSitesFromStatement(stmts[i], ctx)) {
        withSteps.push(mkWriteCall(site.siteId, site.target));
      }
    }
  }

  // Append the implicit __ct.ret where control can fall off the end, even
  // when the body also returns explicitly elsewhere (completesNormally).
  if (completesNormally(stmts)) {
    const bodySpan = body.span;
    const resolved = resolveSpan(bodySpan.end, ctx);
    ctx.manifest.addReturnSite(
      fnId,
      resolved.pathIndex,
      resolved.line,
      resolved.col,
    );
    withSteps.push(mkExprStmt(mkRetExpr(fnId)));
  }

  // Replace body stmts
  body.stmts = withSteps;
}

/**
 * Rewrite return statements in a statement list (non-recursive into nested functions).
 */
function rewriteReturns(
  stmts: Statement[],
  fnId: number,
  ctx: TransformContext,
): void {
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i];
    if (stmt.type === "ReturnStatement") {
      const ret = stmt as unknown as ReturnStatement & { span: Span };
      const resolved = resolveSpan(ret.span.start, ctx);
      ctx.manifest.addReturnSite(
        fnId,
        resolved.pathIndex,
        resolved.line,
        resolved.col,
      );

      if (ret.argument) {
        ret.argument = mkRetExpr(fnId, ret.argument);
      } else {
        ret.argument = mkRetExpr(fnId);
      }
    } else {
      // Recurse into blocks but NOT into nested functions
      rewriteReturnsInStatement(stmt, fnId, ctx);
    }
  }
}

/**
 * Recursively find and rewrite returns in a statement,
 * but do NOT descend into nested function/arrow bodies.
 */
function rewriteReturnsInStatement(
  stmt: Statement,
  fnId: number,
  ctx: TransformContext,
): void {
  switch (stmt.type) {
    case "BlockStatement": {
      const bs = stmt as BlockStatement;
      rewriteReturns(bs.stmts, fnId, ctx);
      break;
    }
    case "IfStatement": {
      const is = stmt as unknown as {
        consequent: Statement;
        alternate?: Statement;
      };
      rewriteReturnsInStatement(is.consequent, fnId, ctx);
      if (is.alternate) rewriteReturnsInStatement(is.alternate, fnId, ctx);
      break;
    }
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement": {
      const loop = stmt as unknown as { body: Statement };
      rewriteReturnsInStatement(loop.body, fnId, ctx);
      break;
    }
    case "SwitchStatement": {
      const sw = stmt as unknown as {
        cases: Array<{ consequent: Statement[] }>;
      };
      for (const c of sw.cases) {
        rewriteReturns(c.consequent, fnId, ctx);
      }
      break;
    }
    case "TryStatement": {
      const ts = stmt as unknown as {
        block: BlockStatement;
        handler?: { body: BlockStatement };
        finalizer?: BlockStatement;
      };
      rewriteReturns(ts.block.stmts, fnId, ctx);
      if (ts.handler) rewriteReturns(ts.handler.body.stmts, fnId, ctx);
      if (ts.finalizer) rewriteReturns(ts.finalizer.stmts, fnId, ctx);
      break;
    }
    case "LabeledStatement": {
      const ls = stmt as unknown as { body: Statement };
      rewriteReturnsInStatement(ls.body, fnId, ctx);
      break;
    }
    case "WithStatement": {
      const ws = stmt as unknown as { body: Statement };
      rewriteReturnsInStatement(ws.body, fnId, ctx);
      break;
    }
    default:
      break;
  }
}
