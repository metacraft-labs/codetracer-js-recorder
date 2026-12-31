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
import type { StepLocalsMap } from "./scopes.js";
import {
  collectBindingNames,
  forHeaderKey,
  loopHeadNames,
} from "./scopes.js";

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
 * analysis proved to be declared and past their temporal dead zone at
 * this point (see `scopes.ts`).  The names travel in the manifest, not
 * in the emitted code, so the per-step runtime cost is one array
 * allocation plus the value encoding — no string work.
 *
 * The one-argument form is kept for sites with nothing to capture so
 * the emitted code (and the manifest) stays identical to pre-M37 output
 * for programs with no locals.
 */
function mkStepCall(siteId: number, varNames?: string[]): Statement {
  const args: Expression[] = [mkNumericLiteral(siteId)];
  if (varNames && varNames.length > 0) {
    args.push(mkArrayLiteral(varNames.map((name) => mkIdentifier(name))));
  }
  return mkExprStmt(mkCallExpr(mkMemberExpr("__ct", "step"), args));
}

/**
 * Resolve the locals a step site should capture for an AST node.
 *
 * Returns an empty array when per-step capture is disabled, when the
 * scope analysis has no entry for the node (an AST shape the visitor
 * instruments but the analysis does not model — degrade to the pre-M37
 * behaviour rather than guess), or when nothing is in scope.
 */
function stepLocalsFor(node: unknown, ctx: TransformContext): string[] {
  if (!ctx.stepLocals) return [];
  if (!node || typeof node !== "object") return [];
  const names = ctx.stepLocals.get(node as object);
  if (!names || names.length === 0) return [];
  return names.length > ctx.maxStepLocals
    ? names.slice(0, ctx.maxStepLocals)
    : names;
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
  /**
   * The source's length in UTF-8 bytes, the unit of SWC's spans: the last
   * position `resolve` maps. Span ends are exclusive, so a span that closes
   * the file ends there.
   */
  private sourceLength: number;

  constructor(source: string, baseOffset: number = 1) {
    this.baseOffset = baseOffset;
    // SWC's spans count the bytes of the UTF-8 text it parsed, so the line
    // starts count UTF-8 bytes too, and a resolved column is a byte offset
    // within its line, the unit of the manifest's line-length tables
    // (`computeLineLengths`). JavaScript string indices count UTF-16 code
    // units instead, which would misplace every position after the first
    // character that is longer in UTF-8. The source is encoded as it reaches
    // SWC (an unpaired surrogate becomes U+FFFD), and a 0x0A byte is always
    // a line feed: UTF-8 uses no byte below 0x80 inside a multi-byte
    // character (https://www.rfc-editor.org/rfc/rfc3629#section-3).
    const bytes = Buffer.from(source, "utf-8");
    // Positions are bytes, so the last position is the source's byte length.
    this.sourceLength = bytes.length;
    this.lineStarts = [0];
    for (let i = 0; i < bytes.length; i++) {
      if (bytes[i] === 0x0a /* '\n' */) {
        this.lineStarts.push(i + 1);
      }
    }
  }

  /**
   * Convert a SWC span offset (global) to { line, col }: the line is
   * 1-based, the column 0-based and counts UTF-8 bytes.
   */
  resolve(offset: number): { line: number; col: number } {
    // Subtract the base offset to get a 0-based position within the source
    const pos = offset - this.baseOffset;
    // Clamp to the source, its end included. Not to the start of its last
    // line: that put every position on a last line without a line break
    // (a minified bundle's only line) at column 0.
    const clampedPos = Math.max(0, Math.min(pos, this.sourceLength));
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
  let pendingOverload: PendingOverloadStep | undefined;
  for (let i = directiveCount; i < module.body.length; i++) {
    const item = module.body[i];
    transformModuleItem(item, ctx);

    pendingOverload = noteOverloadGroupStart(
      module.body,
      i,
      newBody.length,
      pendingOverload,
    );

    // A step only where a statement runs: imports, re-exports and erased
    // TypeScript (see isExecutableModuleItem) get none. An overload
    // group's implementation step is spliced before the first signature
    // ({@link placeOverloadImplementationStep}).
    if (
      !placeOverloadImplementationStep(
        pendingOverload,
        i,
        item,
        ctx,
        newBody,
      ) &&
      isExecutableModuleItem(item)
    ) {
      const span = (item as unknown as { span: Span }).span;
      const resolved = resolveSpan(span.start, ctx);
      const locals = stepLocalsFor(item, ctx);
      const siteId = ctx.manifest.addStepSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        locals,
      );
      newBody.push(mkStepCall(siteId, locals) as unknown as ModuleItem);
    }
    if (pendingOverload && i === pendingOverload.implIndex) {
      pendingOverload = undefined;
    }

    newBody.push(item);

    // M16a: emit one __ct.write call per recognised simple-assignment
    // shape in the top-level statement.  Module-level `const`/`let`
    // declarations are the common case here (entry-point scripts).
    // An erased declaration assigns nothing, so it gets no write: a
    // `declare const x = 1` would otherwise name a binding the program
    // does not have.
    if ("type" in item && isExecutableModuleItem(item)) {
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
 * Fields of an SWC node the erasure decision reads. The visitor walks the
 * JSON AST structurally; only `type` is required.
 */
interface AstNode {
  type: string;
  declare?: boolean;
  global?: boolean;
  isConst?: boolean;
  isTypeOnly?: boolean;
  typeOnly?: boolean;
  body?: unknown;
  id?: { type?: string };
  identifier?: { value?: string };
  declaration?: unknown;
  decl?: unknown;
  specifiers?: Array<{ isTypeOnly?: boolean }>;
}

function asAst(value: unknown): AstNode | undefined {
  if (!value || typeof value !== "object") return undefined;
  const node = value as { type?: unknown };
  if (typeof node.type !== "string") return undefined;
  return node as AstNode;
}

/**
 * Whether `node` is a TypeScript construct the compiler erases, so the
 * program has no statement there to stop on.
 *
 * A step on an erased line stops the debugger where nothing runs, and
 * naming the erased binding in a later step throws once the declaration
 * is gone. The same forms are erased when `export` or `export default`
 * wraps them.
 *
 * - Interfaces and type aliases.
 * - `import type` and `export type { ... }`, including `import { type X }`
 *   and `export { type X }`. A mix (`export { type X, y }`) still emits
 *   `y`.
 *   https://www.typescriptlang.org/docs/handbook/release-notes/typescript-3-8.html#type-only-imports-and-export
 * - Ambient `declare` and `export declare`, including `declare module`
 *   and `declare global`.
 *   https://www.typescriptlang.org/docs/handbook/namespaces.html#ambient-namespaces
 * - A function overload signature: the declaration with no body. The
 *   implementation is the declaration that has a body.
 *   https://www.typescriptlang.org/docs/handbook/2/functions.html#overload-signatures-and-the-implementation-signature
 * - `const enum` and `declare enum`. A plain enum emits a runtime object.
 *   https://www.typescriptlang.org/docs/handbook/enums.html#const-enums
 * - A namespace whose members are themselves all erased. One value
 *   member (a const, a function with a body, a class, a non-const enum)
 *   makes the namespace emit an IIFE.
 *   https://www.typescriptlang.org/docs/handbook/namespaces.html
 */
function isErasedTypeScript(node: AstNode | undefined): boolean {
  if (!node) return false;
  switch (node.type) {
    case "TsInterfaceDeclaration":
    case "TsTypeAliasDeclaration":
      return true;
    case "FunctionDeclaration":
      return node.declare === true || node.body == null;
    case "ClassDeclaration":
    case "VariableDeclaration":
      return node.declare === true;
    case "TsEnumDeclaration":
      return node.declare === true || node.isConst === true;
    case "TsModuleDeclaration":
    case "TsNamespaceDeclaration":
      return !namespaceEmitsRuntime(node);
    case "ExportDeclaration":
      return isErasedTypeScript(asAst(node.declaration));
    case "ExportDefaultDeclaration": {
      // `export default function f(a: string): void;` is an overload
      // signature too, but SWC parses the declaration of a default export
      // as a FunctionExpression, so the FunctionDeclaration case above
      // never sees it.
      const decl = asAst(node.decl);
      if (decl?.type === "FunctionExpression") return decl.body == null;
      return isErasedTypeScript(decl);
    }
    case "ImportDeclaration":
    case "ExportNamedDeclaration":
      return isTypeOnlyImportOrExport(node);
    case "TsImportEqualsDeclaration":
      return node.declare === true || node.isTypeOnly === true;
    default:
      return false;
  }
}

/**
 * `import type` / `export type` set `typeOnly` on the declaration.
 * `import { type X }` / `export { type X }` set `isTypeOnly` on the
 * specifier. Every specifier has to be type-only: one value specifier
 * means the statement still emits.
 */
function isTypeOnlyImportOrExport(node: AstNode): boolean {
  if (node.typeOnly === true) return true;
  const specifiers = node.specifiers;
  if (!specifiers || specifiers.length === 0) return false;
  return specifiers.every((specifier) => specifier.isTypeOnly === true);
}

/**
 * Whether a namespace emits a runtime IIFE.
 *
 * `declare namespace`, `declare global` and `declare module "x"` never
 * do. A string name (`module "x"`) is an ambient module even without
 * `declare`: only ambient modules may use a quoted name. Any other
 * namespace emits exactly when one of its members does.
 */
function namespaceEmitsRuntime(node: AstNode): boolean {
  if (node.declare === true || node.global === true) return false;
  if (node.id?.type === "StringLiteral") return false;
  return namespaceBodyEmits(node.body);
}

function namespaceBodyEmits(body: unknown): boolean {
  const node = asAst(body);
  if (!node) return false;
  // `namespace A.B {}` is a namespace `A` whose body is another
  // namespace declaration, not a block.
  if (node.type === "TsNamespaceDeclaration")
    return namespaceEmitsRuntime(node);
  if (node.type !== "TsModuleBlock" || !Array.isArray(node.body)) return false;
  return node.body.some((item) => memberEmitsRuntime(asAst(item)));
}

/** A namespace member that survives erasure makes the namespace run. */
function memberEmitsRuntime(node: AstNode | undefined): boolean {
  if (!node || node.type === "EmptyStatement") return false;
  return !isErasedTypeScript(node);
}

/**
 * Whether a module item runs, and so should get a step.
 *
 * Import and re-export declarations bind a name; they are not a
 * statement the debugger stops on. Neither is anything
 * {@link isErasedTypeScript} erases, so `export interface` and
 * `export declare const` get no step while `export const` and
 * `export function` with a body still do.
 *
 * A bare `namespace` is not stepped either. A value namespace does run,
 * but a step has never been minted for the namespace statement itself;
 * `export namespace` keeps the step it already had when the namespace
 * emits one.
 */
function isExecutableModuleItem(item: ModuleItem): boolean {
  const t = (item as { type: string }).type;
  if (
    t === "ImportDeclaration" ||
    t === "ExportAllDeclaration" ||
    t === "ExportNamedDeclaration" ||
    t === "TsImportEqualsDeclaration" ||
    t === "TsExportAssignment" ||
    t === "TsNamespaceExportDeclaration" ||
    t === "TsInterfaceDeclaration" ||
    t === "TsTypeAliasDeclaration" ||
    t === "TsModuleDeclaration" ||
    t === "EmptyStatement"
  ) {
    return false;
  }
  return !isErasedTypeScript(asAst(item));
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
      const cd = stmt as unknown as {
        declare?: boolean;
        body: Array<{ type: string }>;
      };
      // `declare class` is erased, methods included.
      if (cd.declare === true) break;
      transformClassBody(cd, ctx);
      break;
    }
    case "VariableDeclaration": {
      const vd = stmt as unknown as {
        declare?: boolean;
        declarations: Array<{ init?: Expression }>;
      };
      // An ambient declaration does not run, so neither does an
      // initializer SWC accepted on it (`declare const x = 1`).
      if (vd.declare === true) break;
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
      const head = loopHeadNames(stmt);
      transformExpression(ws.test, ctx);
      ws.test = withHeaderStep(ws.test, ws.test, head, ctx);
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
      const head = loopHeadNames(stmt);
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
      if (fs.test) {
        transformExpression(fs.test, ctx);
        fs.test = withHeaderStep(fs.test, fs.test, head, ctx);
      }
      if (fs.update) {
        transformExpression(fs.update, ctx);
        // One header step per round: on the test, where the loop's
        // variables already hold the coming round's values, and on the
        // update only when there is no test. The two would be steps on
        // one line in nearly every loop, which a line-granular Step Over
        // takes as one stop, and each step costs time and trace size.
        if (!fs.test) {
          fs.update = withHeaderStep(fs.update, fs.update, head, ctx);
        }
      }
      if (!fs.test && !fs.update) {
        // `for (init;;)` evaluates nothing in its head between iterations,
        // so the update it lacks becomes the header step: at the `for`, on
        // every iteration after the first (the statement step precedes the
        // first), and where a `continue` goes.
        fs.update = mkHeaderStepCall(stmt, head, ctx, forHeaderKey(stmt));
      }
      fs.body = ensureBlock(fs.body);
      transformBlockBody((fs.body as BlockStatement).stmts, ctx);
      break;
    }
    case "ForInStatement":
    case "ForOfStatement": {
      const fis = stmt as unknown as {
        left: unknown;
        right: Expression;
        body: Statement;
      };
      const head = loopHeadNames(stmt);
      transformExpression(fis.right, ctx);
      const body = ensureBlock(fis.body);
      transformBlockBody(body.stmts, ctx);
      // The iteration head: a step on the `for (… of/in …)` binding at the
      // start of every iteration, after the binding has its value (see
      // withHeaderStep). It stands in a block of its own around the body,
      // not inside the body's block: the body may declare a `let`, `const`
      // or `class` of a name the step reads from the head, and inside the
      // body's block the step would read that one in its temporal dead
      // zone and throw.
      fis.body = mkBlock([
        mkExprStmt(mkHeaderStepCall(fis.left, head, ctx)),
        body,
      ]);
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
 * `(__ct.step(siteId), expr)`: `expr`, a loop's test or update, preceded by
 * a step at `site`'s position each time it is evaluated.
 *
 * A loop header is a line the program executes on every iteration, and a
 * debugger stops on it: V8 pauses at a `for` loop's update and at its
 * condition on each iteration, and at a `while` or `do…while` condition,
 * as Python's tracer reports the `for`/`while` line each time round. With
 * only the statement step before the loop, the header is a step once, so
 * the iterations of a one-line body are consecutive steps on the same
 * line, which a line-granularity Step Over takes as one line: it could not
 * step from one iteration to the next. The value of `expr` is the value of
 * the sequence, so the loop runs as written. The step's locals are those
 * visible in the loop head (the loop's own bindings included), as the
 * scope analysis records them for `site`.
 */
function withHeaderStep(
  expr: Expression,
  site: unknown,
  head: Set<string>,
  ctx: TransformContext,
): Expression {
  return mkSequence([mkHeaderStepCall(site, head, ctx), expr]);
}

/**
 * The step call of a loop header at `site`'s position, over the locals the
 * scope analysis recorded for `localsKey`.
 *
 * A header step runs every round, and encoding every visible local each
 * time is most of what the step costs. It passes the values of the
 * loop's `head` names only (see loopHeadNames), and the number of the
 * other locals: `__ct.step(siteId, [head…], k)`. The site lists the head
 * names first and then the k others, which the runtime records as not
 * available (a `[not available]` marker); their values are on the body's
 * steps. A runtime that predates the count ignores it, and the recorder
 * pairs a site's names with the values it gets, so the k names are then
 * absent at that step: never shown with a value that is not current.
 */
function mkHeaderStepCall(
  site: unknown,
  head: Set<string>,
  ctx: TransformContext,
  localsKey: unknown = site,
): Expression {
  const span = (site as { span: Span }).span;
  const resolved = resolveSpan(span.start, ctx);
  const all = stepLocalsFor(localsKey, ctx);
  const passed = all.filter((n) => head.has(n));
  const others = all.filter((n) => !head.has(n));
  const siteId = ctx.manifest.addStepSite(
    resolved.pathIndex,
    resolved.line,
    resolved.col,
    [...passed, ...others],
  );
  if (others.length === 0) {
    return (mkStepCall(siteId, passed) as unknown as { expression: Expression })
      .expression;
  }
  return mkCallExpr(mkMemberExpr("__ct", "step"), [
    mkNumericLiteral(siteId),
    mkArrayLiteral(passed.map((name) => mkIdentifier(name))),
    mkNumericLiteral(others.length),
  ]) as unknown as Expression;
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
  let pendingOverload: PendingOverloadStep | undefined;
  for (let i = 0; i < stmts.length; i++) {
    const stmt = stmts[i];
    // Recurse into the statement first to handle nested functions, etc.
    transformStatement(stmt, ctx);

    pendingOverload = noteOverloadGroupStart(
      stmts,
      i,
      newStmts.length,
      pendingOverload,
    );

    // Insert step call before executable statements. An overload
    // group's implementation step goes before the first signature
    // ({@link placeOverloadImplementationStep}).
    if (
      !placeOverloadImplementationStep(
        pendingOverload,
        i,
        stmt,
        ctx,
        newStmts,
      ) &&
      isExecutableStatement(stmt)
    ) {
      const span = (stmt as unknown as { span: Span }).span;
      const resolved = resolveSpan(span.start, ctx);
      const locals = stepLocalsFor(stmt, ctx);
      const siteId = ctx.manifest.addStepSite(
        resolved.pathIndex,
        resolved.line,
        resolved.col,
        locals,
      );
      newStmts.push(mkStepCall(siteId, locals));
    }
    if (pendingOverload && i === pendingOverload.implIndex) {
      pendingOverload = undefined;
    }
    newStmts.push(stmt);

    // M16a: emit __ct.write calls for any simple-assignment shapes
    // recognised in this statement.  We do this AFTER the statement
    // so the runtime sees the post-store value when it inspects the
    // live binding via the manifest's target name.
    // Erased statements (an overload signature, `declare`, a const enum)
    // assign nothing. A write for one would name a binding that does
    // not exist at runtime.
    if (isExecutableStatement(stmt)) {
      for (const site of collectAssignmentSitesFromStatement(stmt, ctx)) {
        newStmts.push(mkWriteCall(site.siteId, site.target));
      }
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

/**
 * Whether a statement nested in a function or a block runs.
 *
 * A namespace statement is not stepped, same as at module level. An
 * overload signature, an ambient declaration and a `const enum` are
 * erased here too ({@link isErasedTypeScript}): the gap is not only at
 * the top of the file.
 */
function isExecutableStatement(stmt: Statement): boolean {
  if (stmt.type === "EmptyStatement" || stmt.type === "TsModuleDeclaration") {
    return false;
  }
  return !isErasedTypeScript(asAst(stmt));
}

/**
 * A pending overload group: the output index of its first signature,
 * and the input index of its implementation.
 *
 * TypeScript requires the implementation to follow its signatures
 * immediately
 * (https://www.typescriptlang.org/docs/handbook/2/functions.html#function-overloads).
 * A step between the last signature and the implementation is
 * `TS2391`. The implementation is hoisted, so the step is emitted
 * before the first signature and still names the implementation.
 */
interface PendingOverloadStep {
  insertAt: number;
  implIndex: number;
}

type OverloadForm = "plain" | "export" | "export-default";

interface FunctionOverloadHead {
  form: OverloadForm;
  name: string;
  role: "signature" | "implementation";
}

/**
 * The overload role of a named function declaration, including
 * `export function` and `export default function`. Ambient
 * `declare function` is not part of an overload group.
 */
function functionOverloadHead(item: unknown): FunctionOverloadHead | undefined {
  const node = asAst(item);
  if (!node) return undefined;

  if (node.type === "ExportDeclaration") {
    const inner = functionOverloadHead(node.declaration);
    if (!inner || inner.form !== "plain") return undefined;
    return { ...inner, form: "export" };
  }

  if (node.type === "ExportDefaultDeclaration") {
    const decl = asAst(node.decl);
    if (decl?.type !== "FunctionExpression" || decl.declare === true) {
      return undefined;
    }
    const name = declaredFunctionName(decl);
    if (!name) return undefined;
    return {
      form: "export-default",
      name,
      role: decl.body == null ? "signature" : "implementation",
    };
  }

  if (node.type !== "FunctionDeclaration" || node.declare === true) {
    return undefined;
  }
  const name = declaredFunctionName(node);
  if (!name) return undefined;
  return {
    form: "plain",
    name,
    role: node.body == null ? "signature" : "implementation",
  };
}

function declaredFunctionName(node: AstNode): string | undefined {
  const value = node.identifier?.value;
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/**
 * If `items[index]` is the first signature of a contiguous overload
 * group of the same name and form, immediately followed by that
 * function's implementation, return the implementation's index.
 *
 * Signatures with no implementation, a `declare function`, and an
 * ordinary function with a body are not a group.
 */
function overloadGroupImplementationIndex(
  items: readonly unknown[],
  index: number,
): number | undefined {
  const first = functionOverloadHead(items[index]);
  if (!first || first.role !== "signature") return undefined;
  if (index > 0) {
    const prev = functionOverloadHead(items[index - 1]);
    if (
      prev &&
      prev.role === "signature" &&
      prev.form === first.form &&
      prev.name === first.name
    ) {
      return undefined;
    }
  }

  for (let i = index + 1; i < items.length; i++) {
    const head = functionOverloadHead(items[i]);
    if (!head || head.form !== first.form || head.name !== first.name) {
      return undefined;
    }
    if (head.role === "implementation") return i;
  }
  return undefined;
}

/**
 * Remember a group that starts at `index`, so the implementation's
 * step can be spliced in front of the first signature later.
 */
function noteOverloadGroupStart(
  items: readonly unknown[],
  index: number,
  outputLength: number,
  pending: PendingOverloadStep | undefined,
): PendingOverloadStep | undefined {
  if (pending) return pending;
  const implIndex = overloadGroupImplementationIndex(items, index);
  if (implIndex === undefined) return undefined;
  return { insertAt: outputLength, implIndex };
}

/**
 * When `index` is the pending group's implementation, mint that
 * implementation's step (its own line, column and locals) and splice
 * the call in front of the first signature. Returns whether the step
 * was placed, so the caller does not also emit it before the
 * implementation.
 *
 * The site is minted here, after the implementation has been
 * transformed, so site ids stay in the same order as before.
 */
function placeOverloadImplementationStep(
  pending: PendingOverloadStep | undefined,
  index: number,
  item: unknown,
  ctx: TransformContext,
  output: Array<Statement | ModuleItem>,
): boolean {
  if (!pending || index !== pending.implIndex) return false;
  const step = mkStepCallForStmt(item as Statement, ctx);
  output.splice(pending.insertAt, 0, step);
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

/** Whether a function node (any SWC `Fn` shape) is an async generator. */
function isAsyncGenerator(fn: unknown): boolean {
  const f = fn as { async?: boolean; generator?: boolean };
  return Boolean(f.async && f.generator);
}

function transformFunctionDecl(
  decl: FunctionDeclaration,
  ctx: TransformContext,
): void {
  // No body: an overload signature or `declare function`, both erased.
  // `declare` is checked too, in case a body is present anyway.
  if (!decl.body || decl.declare) return;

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

  instrumentFunctionBody(
    decl.body,
    fnId,
    ctx,
    params,
    false,
    isAsyncGenerator(decl),
  );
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

  instrumentFunctionBody(
    expr.body,
    fnId,
    ctx,
    params,
    false,
    isAsyncGenerator(expr),
  );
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
      ctx,
      params,
      /* isArrow */ true,
    );
  } else {
    // Arrow with expression body: (x) => expr
    // Transform to: (x) => { __ct.enter(fnId, [x]); try { __ct.step(siteId); return __ct.ret(fnId, expr); } catch (e) { throw __ct.unwind ? __ct.unwind(fnId, e) : e; } }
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
      bodyLocals,
    );
    ctx.manifest.addReturnSite(
      fnId,
      bodyResolved.pathIndex,
      bodyResolved.line,
      bodyResolved.col,
    );

    const block = mkBlock([
      mkArrowEnterCall(fnId, params),
      ...guardBody(
        [
          mkStepCall(stepSiteId, bodyLocals),
          mkReturnStmt(mkRetExpr(fnId, originalExpr)) as Statement,
        ],
        fnId,
        params,
      ),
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
  instrumentFunctionBody(
    fn.body,
    fnId,
    ctx,
    params,
    false,
    isAsyncGenerator(fn),
  );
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
  instrumentFunctionBody(prop.body, fnId, ctx, []);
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
  instrumentFunctionBody(prop.body, fnId, ctx, params);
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

  // A derived constructor (one whose class has a superClass) is
  // instrumented like any other function: `__ct.enter` reads only
  // `arguments`, never `this`, so it is legal before `super()`, and the
  // frame must open before the statements that precede `super()` (and
  // before the parent constructor's own frame, which `super()` enters).
  instrumentFunctionBody(ctor.body, fnId, ctx, params);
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

  instrumentFunctionBody(
    fn.body,
    fnId,
    ctx,
    params,
    false,
    isAsyncGenerator(fn),
  );
}

// ---------- core function body instrumentation ----------

/**
 * Instrument a function body:
 * 1. Insert __ct.enter(fnId, arguments) after directive prologues
 *    (or after super() for derived constructors)
 * 2. Rewrite return statements to use __ct.ret(fnId, expr)
 * 3. Insert step calls before each executable statement
 * 4. Append implicit __ct.ret(fnId) where control can fall off the end
 *
 * The top-level statements of the body that hold a `try…finally` of its
 * own are rewritten differently in step 2 and wrapped: see
 * {@link wrapForFinally}.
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
    locals,
  );
  return mkStepCall(siteId, locals);
}

function instrumentFunctionBody(
  body: BlockStatement,
  fnId: number,
  ctx: TransformContext,
  paramNames?: string[],
  // Arrow functions have no `arguments` binding, so their entry event
  // has to name the parameters explicitly. See mkArrowEnterCall.
  isArrow: boolean = false,
  // An async generator's `return` awaits its value inside the body, so a
  // rejection leaves the call by an exception: see mkAsyncGeneratorReturn.
  isAsyncGenerator: boolean = false,
): void {
  const mkEntry = (id: number): Statement =>
    isArrow ? mkArrowEnterCall(id, paramNames ?? []) : mkEnterCall(id);
  const stmts = body.stmts;

  // First, recurse into all statements to handle nested functions
  for (const stmt of stmts) {
    transformStatement(stmt, ctx);
  }

  // Whether control can fall off the end, decided on the body as written:
  // keepPendingAcrossFinally adds statements to `finally` blocks that would
  // make a `finally` that returns look as if it completed normally.
  const fallsOffEnd = completesNormally(stmts);
  // A `finally` runs after the `return` it follows has evaluated its value,
  // and may replace or discard that value. A `return` out of a `for…of`
  // closes the iterator after it has evaluated its value, and that may
  // throw. So each top-level statement that holds a `try…finally` of this
  // function, or a return inside a `for…of`, reports the exit of a return
  // inside it once, from a wrapper (wrapForFinally).
  const wrapped = new Set(
    stmts.filter((stmt) => hasOwnTryFinally([stmt]) || returnsFromForOf(stmt)),
  );
  const emit = (stmt: Statement): Statement =>
    wrapped.has(stmt) ? wrapForFinally(stmt, fnId, PENDING_RETURN) : stmt;

  // Rewrite return statements, in source order (the manifest's return sites
  // are numbered in it)
  for (const stmt of stmts) {
    rewriteReturns(
      [stmt],
      fnId,
      ctx,
      wrapped.has(stmt) ? PENDING_RETURN : undefined,
      isAsyncGenerator,
    );
  }

  // Now insert step calls before each executable statement
  const withSteps: Statement[] = [];
  const dirCount = directivePrologueCount(stmts);

  // Add directive prologues first (no step before them)
  for (let i = 0; i < dirCount; i++) {
    withSteps.push(emit(stmts[i]));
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

  // `__ct.enter` comes first (after the directive prologue), before the
  // first statement's step, in every function INCLUDING derived-class
  // constructors. The recorder emits the call record at `enter` and every
  // step after it belongs to the callee's frame; a statement whose step
  // runs before `enter` is recorded in the CALLER's frame, one level too
  // shallow, so Step Over from the `new` expression would stop inside the
  // constructor. Derived constructors used to delay `enter` until after
  // `super()`, which put every statement up to `super()` -- and the parent
  // constructor's frame -- into the caller. `enter` reads only `arguments`
  // (or the arrow's named parameters), never `this`, so it is legal before
  // `super()`.
  withSteps.push(mkEntry(fnId));
  emitParamWrites();
  // Everything after the entry runs inside the unwind guard (guardBody).
  const guardedFrom = withSteps.length;

  let pendingOverload: PendingOverloadStep | undefined;
  for (let i = dirCount; i < stmts.length; i++) {
    pendingOverload = noteOverloadGroupStart(
      stmts,
      i,
      withSteps.length,
      pendingOverload,
    );
    if (
      !placeOverloadImplementationStep(
        pendingOverload,
        i,
        stmts[i],
        ctx,
        withSteps,
      ) &&
      isExecutableStatement(stmts[i])
    ) {
      withSteps.push(mkStepCallForStmt(stmts[i], ctx));
    }
    if (pendingOverload && i === pendingOverload.implIndex) {
      pendingOverload = undefined;
    }
    withSteps.push(emit(stmts[i]));
    // See transformBlockBody: an erased statement gets no write.
    if (isExecutableStatement(stmts[i])) {
      for (const site of collectAssignmentSitesFromStatement(stmts[i], ctx)) {
        withSteps.push(mkWriteCall(site.siteId, site.target));
      }
    }
  }

  // Append the implicit __ct.ret where control can fall off the end, even
  // when the body also returns explicitly elsewhere (completesNormally).
  if (fallsOffEnd) {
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

  // Replace body stmts, declaring the wrappers' locals (PENDING_RETURN)
  // first, before any statement that may use them, and run the body
  // proper inside the unwind guard.
  const guarded = guardBody(
    withSteps.slice(guardedFrom),
    fnId,
    paramNames ?? [],
  );
  body.stmts = [
    ...withSteps.slice(0, dirCount),
    ...(wrapped.size > 0 ? [mkPendingDecl(PENDING_RETURN)] : []),
    ...(isAsyncGenerator
      ? [mkLexicalDecl("let", [[RETURNED_PROMISE, null]])]
      : []),
    ...withSteps.slice(dirCount, guardedFrom),
    ...guarded,
  ];
}

// ---------- calls an exception leaves: the unwind guard ----------

/**
 * The name of the guard's `catch` parameter. It begins with `__ct`, the
 * prefix the instrumentation reserves, and is scoped to the `catch` block.
 */
const UNWIND_EXCEPTION = "__ct_exception";

/**
 * Run a function body (everything after its `__ct.enter`) inside
 *
 *     try {
 *       …the body…
 *     } catch (e) {
 *       throw __ct.unwind ? __ct.unwind(fnId, e) : e;
 *     }
 *
 * so that a call an exception leaves records its exit, as a return does.
 * The trace's frames are derived from its call and return records alone:
 * without the exit, every step after the exception (the handler of the
 * function that catches it, and everything its callers run afterwards) is
 * attributed to a frame one level deeper per unwound call, for the rest of
 * the trace. `__ct.unwind` records the exit, carrying the exception instead
 * of a return value, and returns the exception, which is thrown on
 * unchanged: the same value, with the stack it was created with.
 *
 * Why the guard is in the callee, and is a `catch`:
 *
 * - The exit is recorded where the exception leaves the frame, so it is
 *   recorded whatever catches the exception: an instrumented handler, code
 *   that is not instrumented (a library's `try`, the promise machinery of
 *   an async function or of an awaited call, an event emitter), or nothing,
 *   when the exception reaches the top level. A handler-side design (close
 *   the frames deeper than the handler's when the handler starts) would
 *   miss every case where the catcher is not instrumented, and would have
 *   to track depth per async context.
 * - It is exactly once. The exit of a call is recorded by `__ct.ret` when a
 *   `return` evaluates its value, or, in a statement wrapped by
 *   wrapForFinally (one with a `finally`, or a return out of a `for…of`),
 *   after the last `finally` has run and the iterators are closed; nothing
 *   that runs after that can throw inside the body, except the disposal of
 *   a `using` declaration, which is not handled. A `finally` that
 *   throws discards the return in progress (keepPendingAcrossFinally), so
 *   that call's exit is the unwind. `finally` blocks, rethrows and catches
 *   inside the body run before the guard sees the exception, and in the
 *   function's own frame. An async function or generator runs its body,
 *   guard included, on every resumption, so an exception thrown after an
 *   `await` or into a suspended generator is recorded when it leaves the
 *   body, like its return would be.
 * - It costs nothing on the normal path: V8 compiles a `try`/`catch` into
 *   the optimised code with no work on entry or exit
 *   (https://v8.dev/blog/v8-release-60 and
 *   https://v8.dev/blog/turbofan-jit), where a `try`/`finally` that told
 *   the two exits apart would need a flag written by every return.
 *
 * Wrapping the body puts its declarations in a block. That changes
 * nothing for `let`, `const`, `class` and `var`, nor for a function
 * declaration that every statement of the body sees anyway, except where a
 * function declaration's name is also a parameter's or a `var`'s, or is
 * declared again, at the top level or in a nested block: see
 * hoistCollidingFunctions.
 */
function guardBody(
  stmts: Statement[],
  fnId: number,
  paramNames: string[],
): Statement[] {
  const { hoisted, guarded } = hoistCollidingFunctions(stmts, paramNames);
  // `__ct.unwind ? __ct.unwind(fnId, e) : e`: a runtime older than the
  // instrumenter (a build plugin and the page's runtime package are
  // installed separately) has no `unwind`, and calling it would replace the
  // program's exception with a TypeError. Without it the exception is thrown
  // on unchanged and the frame stays open, as before unwinding was recorded.
  const unwind: Statement = {
    type: "ThrowStatement",
    span: DUMMY_SPAN,
    argument: {
      type: "ConditionalExpression",
      span: DUMMY_SPAN,
      test: mkMemberExpr("__ct", "unwind"),
      consequent: mkCallExpr(mkMemberExpr("__ct", "unwind"), [
        mkNumericLiteral(fnId),
        mkIdentifier(UNWIND_EXCEPTION),
      ]),
      alternate: mkIdentifier(UNWIND_EXCEPTION),
    },
  } as unknown as Statement;
  return [
    ...hoisted,
    {
      type: "TryStatement",
      span: DUMMY_SPAN,
      block: mkBlock(guarded),
      handler: {
        type: "CatchClause",
        span: DUMMY_SPAN,
        param: {
          type: "Identifier",
          span: DUMMY_SPAN,
          ctxt: 0,
          value: UNWIND_EXCEPTION,
          optional: false,
          typeAnnotation: null,
        },
        body: mkBlock([unwind]),
      },
      finalizer: null,
    } as unknown as Statement,
  ];
}

/**
 * Keep the body's function declarations valid and meaning what they did
 * once guardBody has put them in a block.
 *
 * At the top level of a function body a function declaration may share
 * its name with a `var` or another function declaration, and in a block
 * it may not (https://tc39.es/ecma262/#sec-block-static-semantics-early-errors):
 * the guarded body would be a SyntaxError. And at the top level a
 * declaration that shares a parameter's name replaces the parameter's
 * value, which in sloppy code `arguments` reflects; in a block it would
 * only shadow the parameter. The same holds for a function of that name
 * declared again in a nested block, which in sloppy code replaces the
 * function-level one when the block runs.
 *
 * A direct `eval` in the body may declare a `var` of any name when it runs,
 * so in such a body every function declaration counts as colliding
 * (callsEvalDirectly).
 *
 * Each such declaration `function f(…) {…}` therefore becomes `var f;`
 * before the guard and `f = function (…) {…};` as the guarded block's
 * first statements, in source order, so the last declaration wins, as it
 * does at the top level. That is what the top level does too: the
 * function is created and bound before any statement of the body runs
 * (https://tc39.es/ecma262/#sec-functiondeclarationinstantiation), it
 * closes over the body's declarations, and the anonymous function takes
 * the name `f` from the assignment
 * (https://tc39.es/ecma262/#sec-runtime-semantics-namedevaluation).
 * The step before the declaration stays where it was. Declarations that
 * collide with nothing stay as they are.
 */
function hoistCollidingFunctions(
  stmts: Statement[],
  paramNames: string[],
): { hoisted: Statement[]; guarded: Statement[] } {
  const declared = (stmt: Statement): string | undefined => {
    if (stmt.type !== "FunctionDeclaration") return undefined;
    const fn = stmt as unknown as {
      identifier?: { value?: string };
      body?: unknown;
    };
    return fn.body != null ? fn.identifier?.value : undefined;
  };
  const taken = new Set<string>(
    paramNames.map((name) => name.replace(/^\.\.\./, "")),
  );
  for (const name of ownVarNames(stmts)) taken.add(name);
  // In sloppy code a function declared in a nested block also assigns the
  // function-level binding of its name
  // (https://tc39.es/ecma262/#sec-block-level-function-declarations-web-legacy-compatibility-semantics),
  // unless a block in between declares the name lexically, which the
  // guarded block would. (In strict code the nested one is a block's own
  // and the assignment form changes nothing.)
  const topLevel = new Set(stmts);
  forEachOwnStatement(stmts, (stmt) => {
    const name = topLevel.has(stmt) ? undefined : declared(stmt);
    if (name !== undefined) taken.add(name);
  });
  const seen = new Map<string, number>();
  for (const stmt of stmts) {
    const name = declared(stmt);
    if (name !== undefined) seen.set(name, (seen.get(name) ?? 0) + 1);
  }
  // A direct `eval` in the body can declare a `var` of any name at run
  // time, which would collide with a function declaration in the guarded
  // block; in that body every function declaration takes the hoisted form.
  const evalInBody = callsEvalDirectly(stmts);
  const colliding = (name: string | undefined): name is string =>
    name !== undefined &&
    (evalInBody || taken.has(name) || (seen.get(name) ?? 0) > 1);
  if (!stmts.some((stmt) => colliding(declared(stmt)))) {
    return { hoisted: [], guarded: stmts };
  }
  const names: string[] = [];
  const assignments: Statement[] = [];
  const rest: Statement[] = [];
  for (const stmt of stmts) {
    const name = declared(stmt);
    if (!colliding(name)) {
      rest.push(stmt);
      continue;
    }
    if (!names.includes(name)) names.push(name);
    const fn = { ...(stmt as unknown as Record<string, unknown>) };
    delete fn.declare;
    fn.type = "FunctionExpression";
    fn.identifier = null;
    assignments.push(mkExprStmt(mkAssign(name, fn as unknown as Expression)));
  }
  const varDecl = {
    type: "VariableDeclaration",
    span: DUMMY_SPAN,
    ctxt: 0,
    kind: "var",
    declare: false,
    declarations: names.map((name) => ({
      type: "VariableDeclarator",
      span: DUMMY_SPAN,
      id: {
        type: "Identifier",
        span: DUMMY_SPAN,
        ctxt: 0,
        value: name,
        optional: false,
        typeAnnotation: null,
      },
      init: null,
      definite: false,
    })),
  } as unknown as Statement;
  return { hoisted: [varDecl], guarded: [...assignments, ...rest] };
}

/**
 * Whether `stmts` call `eval` directly (`eval(…)` or `(eval)(…)` by that
 * name), outside the functions, methods and classes nested in them: such a call runs in this function's
 * scope (https://tc39.es/ecma262/#sec-performeval), so in sloppy code a
 * `var` it declares is this function's.
 */
function callsEvalDirectly(stmts: Statement[]): boolean {
  const nested = new Set([
    "FunctionDeclaration",
    "FunctionExpression",
    "ArrowFunctionExpression",
    "ClassDeclaration",
    "ClassExpression",
    "MethodProperty",
    "GetterProperty",
    "SetterProperty",
  ]);
  // `(eval)(…)` is a direct eval too: the parentheses leave the reference.
  const callee = (c: unknown): { type?: string; value?: string } | undefined => {
    let e = c as { type?: string; value?: string; expression?: unknown } | undefined;
    while (e?.type === "ParenthesisExpression") {
      e = e.expression as typeof e;
    }
    return e;
  };
  const visit = (node: unknown): boolean => {
    if (Array.isArray(node)) return node.some(visit);
    if (node === null || typeof node !== "object") return false;
    const n = node as { type?: string; callee?: unknown };
    if (n.type !== undefined && nested.has(n.type)) return false;
    if (n.type === "CallExpression") {
      const c = callee(n.callee);
      if (c?.type === "Identifier" && c.value === "eval") return true;
    }
    return Object.values(node).some(visit);
  };
  return visit(stmts);
}

/**
 * The names a function body declares with `var`, at any depth (loop heads
 * included), without entering the functions nested in it.
 */
function ownVarNames(stmts: Statement[]): string[] {
  const names: string[] = [];
  const addVar = (decl: unknown): void => {
    const vd = decl as {
      type?: string;
      kind?: string;
      declarations?: Array<{ id: unknown }>;
    } | null;
    if (!vd || vd.type !== "VariableDeclaration" || vd.kind !== "var") return;
    for (const d of vd.declarations ?? []) collectBindingNames(d.id, names);
  };
  forEachOwnStatement(stmts, (stmt) => {
    addVar(stmt);
    if (stmt.type === "ForStatement") {
      addVar((stmt as unknown as { init?: unknown }).init);
    } else if (
      stmt.type === "ForInStatement" ||
      stmt.type === "ForOfStatement"
    ) {
      addVar((stmt as unknown as { left?: unknown }).left);
    }
  });
  return names;
}

// ---------- functions with a try…finally: one exit, from a wrapper ----------

/**
 * The names of the two locals through which a return inside a statement
 * wrapped by {@link wrapForFinally} carries the value it is returning to
 * the wrapper's `__ct.ret`, and of the copies a `finally` of the function
 * keeps of them.
 * They begin with `__ct`, the prefix the instrumentation reserves.
 */
interface PendingReturn {
  /** The value of the last `return` that has evaluated it. */
  value: string;
  /** Whether a return is in progress: `value` is what the call returns. */
  returning: string;
  /** `value` as it was when the enclosing `finally` was entered. */
  savedValue: string;
  /** `returning` as it was when the enclosing `finally` was entered. */
  savedReturning: string;
}

/**
 * The same names serve every function with wrapped statements: a nested
 * function's own declarations shadow its enclosing function's, and no
 * `return` is ever rewritten inside a function nested in the one it
 * belongs to. The saved
 * copies are block-scoped to the `finally` that declares them, so nested
 * `finally` blocks shadow them in the same way.
 */
const PENDING_RETURN: PendingReturn = {
  value: "__ct_pending",
  returning: "__ct_returning",
  savedValue: "__ct_pending_saved",
  savedReturning: "__ct_returning_saved",
};

/** `void 0`: `undefined`, which a program may shadow, as an expression. */
function mkUndefined(): Expression {
  return {
    type: "UnaryExpression",
    span: DUMMY_SPAN,
    operator: "void",
    argument: mkNumericLiteral(0),
  } as unknown as Expression;
}

function mkBooleanLiteral(value: boolean): Expression {
  return {
    type: "BooleanLiteral",
    span: DUMMY_SPAN,
    value,
  } as unknown as Expression;
}

/** `name = value`, with `value` parenthesised where it must be. */
function mkAssign(name: string, value: Expression): Expression {
  return {
    type: "AssignmentExpression",
    span: DUMMY_SPAN,
    operator: "=",
    left: {
      type: "Identifier",
      span: DUMMY_SPAN,
      ctxt: 0,
      value: name,
      optional: false,
      typeAnnotation: null,
    },
    right: asArgument(value),
  } as unknown as Expression;
}

/** `(e1, e2, …)`. */
function mkSequence(expressions: Expression[]): Expression {
  return {
    type: "ParenthesisExpression",
    span: DUMMY_SPAN,
    expression: {
      type: "SequenceExpression",
      span: DUMMY_SPAN,
      expressions,
    },
  } as unknown as Expression;
}

/** A `let` or `const` declaring each `[name, init]` of `decls`. */
function mkLexicalDecl(
  kind: "let" | "const",
  decls: [string, Expression | null][],
): Statement {
  return {
    type: "VariableDeclaration",
    span: DUMMY_SPAN,
    ctxt: 0,
    kind,
    declare: false,
    declarations: decls.map(([name, init]) => ({
      type: "VariableDeclarator",
      span: DUMMY_SPAN,
      id: {
        type: "Identifier",
        span: DUMMY_SPAN,
        ctxt: 0,
        value: name,
        optional: false,
        typeAnnotation: null,
      },
      init,
      definite: false,
    })),
  } as unknown as Statement;
}

/**
 * The argument a `return` inside a wrapped statement returns instead of
 * `value`
 * (`undefined` for a bare `return`): `(pending = value, returning = true,
 * pending)`. The value is evaluated before the return is marked, so a
 * `return` whose expression throws marks nothing.
 *
 * An async generator's return marks itself (mkAsyncGeneratorReturn), after
 * its value is settled, so a returned promise that rejects marks nothing.
 */
function mkPendingReturn(p: PendingReturn, value?: Expression): Expression {
  return mkSequence([
    mkAssign(p.value, value ?? mkUndefined()),
    mkAssign(p.returning, mkBooleanLiteral(true)),
    mkIdentifier(p.value),
  ]);
}

/**
 * Make a `finally` inside a wrapped statement keep the return in progress
 * when
 * it was entered, if any:
 *
 *     finally {
 *       const saved = pending, savedReturning = returning;
 *       returning = false;
 *       …the finally's own statements…
 *       pending = saved; returning = savedReturning;
 *     }
 *
 * By the time a `finally` runs, the `return` it follows has already stored
 * its value. If the `finally` completes normally, that return resumes, so
 * the pending value is restored, whatever a `return` inside the `finally`
 * that was itself discarded stored meanwhile. If it returns, its own
 * `return` stores the new value. If it leaves by `break`, `continue` or
 * `throw`, the return in progress is discarded, and `returning` stays
 * cleared. The restore is left out when the `finally` cannot complete
 * normally.
 */
function keepPendingAcrossFinally(
  finalizer: BlockStatement,
  p: PendingReturn,
): void {
  const restore = completesNormally(finalizer.stmts)
    ? [
        mkExprStmt(
          mkSequence([
            mkAssign(p.value, mkIdentifier(p.savedValue)),
            mkAssign(p.returning, mkIdentifier(p.savedReturning)),
          ]),
        ),
      ]
    : [];
  finalizer.stmts = [
    mkLexicalDecl("const", [
      [p.savedValue, mkIdentifier(p.value)],
      [p.savedReturning, mkIdentifier(p.returning)],
    ]),
    mkExprStmt(mkAssign(p.returning, mkBooleanLiteral(false))),
    ...finalizer.stmts,
    ...restore,
  ];
}

/**
 * `let pending, returning = false;`: the locals of {@link wrapForFinally}'s
 * wrappers, declared once at the top of the function body, after its
 * directive prologue.
 */
function mkPendingDecl(p: PendingReturn): Statement {
  return mkLexicalDecl("let", [
    [p.value, null],
    [p.returning, mkBooleanLiteral(false)],
  ]);
}

/**
 * Wrap one top-level statement of a function body that holds a
 * `try…finally` of the function (already instrumented, its returns
 * rewritten by mkPendingReturn) so that a return inside it reports the
 * call's exit once, after every `finally` it leaves through has run:
 *
 *     try {
 *       …the statement…
 *     } finally {
 *       if (returning) __ct.ret(fnId, pending);
 *     }
 *
 * `return expr` rewritten to `return __ct.ret(fnId, expr)` reports the exit
 * when the `return` evaluates its value, before the `finally` blocks it
 * leaves through run. A `finally` that returns then reports a second exit
 * of the same call, and one that discards the return (`break`, `continue`)
 * reports an exit the call never made. The trace format records exactly one
 * return per call. Inside the statement the returns only store their value,
 * its `finally` blocks keep it (keepPendingAcrossFinally), and the
 * wrapper's `finally`, which runs last, reports the value the call actually
 * returns. When the statement completes normally no return is in progress
 * (a `finally` that discarded one left `returning` cleared), and the body
 * goes on to its next statement. Returns outside the wrapped statements,
 * and falling off the end of the body, report the exit directly, as in a
 * function without a `try…finally`.
 *
 * A `return` out of a `for…of` is the same case without a `finally`: the
 * iterator's own `return()` runs after the value is evaluated, and when it
 * throws, the call is left by that exception instead
 * (https://tc39.es/ecma262/#sec-iteratorclose).
 *
 * A call that an exception leaves has no return in progress: the wrapper's
 * `catch` clears `returning` and throws the exception on, so the wrapper
 * reports nothing, and the exit is reported by the unwind guard around the
 * whole body (guardBody). A `catch` of the program inside the statement
 * clears it too (rewriteReturns).
 *
 * Only such a statement is wrapped, never the whole body, and this wrapper
 * moves no declaration (guardBody does, with the care that takes). The
 * statement holds a `try` or a loop, so it is not a
 * declaration, and every declaration inside it is already in a block of
 * its own: putting it in one more block changes no binding. (The body as a
 * whole is in the block of guardBody's `try`; hoistCollidingFunctions keeps
 * its function declarations valid and meaning what they did there.)
 */
function wrapForFinally(
  stmt: Statement,
  fnId: number,
  p: PendingReturn,
): Statement {
  const report: Statement = {
    type: "IfStatement",
    span: DUMMY_SPAN,
    test: mkIdentifier(p.returning),
    consequent: mkExprStmt(mkRetExpr(fnId, mkIdentifier(p.value))),
    alternate: null,
  } as unknown as Statement;
  return {
    type: "TryStatement",
    span: DUMMY_SPAN,
    block: mkBlock([stmt]),
    handler: {
      type: "CatchClause",
      span: DUMMY_SPAN,
      param: {
        type: "Identifier",
        span: DUMMY_SPAN,
        ctxt: 0,
        value: UNWIND_EXCEPTION,
        optional: false,
        typeAnnotation: null,
      },
      body: mkBlock([
        mkExprStmt(mkAssign(p.returning, mkBooleanLiteral(false))),
        {
          type: "ThrowStatement",
          span: DUMMY_SPAN,
          argument: mkIdentifier(UNWIND_EXCEPTION),
        } as unknown as Statement,
      ]),
    },
    finalizer: mkBlock([report]),
  } as unknown as Statement;
}

/** Whether a function body has a `try…finally` of its own. */
function hasOwnTryFinally(stmts: Statement[]): boolean {
  let found = false;
  forEachOwnStatement(stmts, (stmt) => {
    if (stmt.type === "TryStatement" && finalizerOf(stmt)) found = true;
  });
  return found;
}

/** Whether `stmt` holds a `return` of its function inside a `for…of`. */
function returnsFromForOf(stmt: Statement): boolean {
  let found = false;
  forEachOwnStatementIn(stmt, (outer) => {
    if (outer.type !== "ForOfStatement") return;
    forEachOwnStatementIn(outer, (inner) => {
      if (inner.type === "ReturnStatement") found = true;
    });
  });
  return found;
}

/** The `finally` block of a `try` statement, if it has one. */
function finalizerOf(stmt: Statement): BlockStatement | undefined {
  return (
    (stmt as unknown as { finalizer?: BlockStatement | null }).finalizer ??
    undefined
  );
}

/**
 * Rewrite the return statements of a function body (not those of the
 * functions nested in it): each reports the call's exit with
 * `__ct.ret(fnId, expr)`, or, in a statement wrapped by
 * {@link wrapForFinally} (`pending` given), stores its value for the
 * wrapper, and the statement's `finally` blocks keep it
 * (keepPendingAcrossFinally).
 */
function rewriteReturns(
  stmts: Statement[],
  fnId: number,
  ctx: TransformContext,
  pending?: PendingReturn,
  awaitValue: boolean = false,
): void {
  forEachOwnStatement(stmts, (stmt) => {
    if (stmt.type === "ReturnStatement") {
      const ret = stmt as unknown as ReturnStatement & { span: Span };
      const resolved = resolveSpan(ret.span.start, ctx);
      ctx.manifest.addReturnSite(
        fnId,
        resolved.pathIndex,
        resolved.line,
        resolved.col,
      );
      const argument = ret.argument ?? undefined;
      if (awaitValue && argument) {
        ret.argument = mkAsyncGeneratorReturn(fnId, argument, pending);
        return;
      }
      ret.argument = pending
        ? mkPendingReturn(pending, argument)
        : mkRetExpr(fnId, argument);
      return;
    }
    const finalizer = finalizerOf(stmt);
    if (pending && stmt.type === "TryStatement" && finalizer) {
      keepPendingAcrossFinally(finalizer, pending);
    }
    // An exception discards the return in progress (one that closing an
    // iterator raised after the `return` stored its value).
    const handler = (stmt as unknown as { handler?: { body: BlockStatement } })
      .handler;
    if (pending && stmt.type === "TryStatement" && handler) {
      handler.body.stmts = [
        mkExprStmt(mkAssign(pending.returning, mkBooleanLiteral(false))),
        ...handler.body.stmts,
      ];
    }
  });
}

/**
 * The local that holds the promise an async generator's `return` returns
 * (mkAsyncGeneratorReturn). It begins with `__ct`, the prefix the
 * instrumentation reserves.
 */
const RETURNED_PROMISE = "__ct_returned";

/**
 * The argument of `return value` in an async generator:
 *
 *     (__ct_returned = (__ct.resolve || Promise.resolve.bind(Promise))(value),
 *      __ct.ret(fnId, await __ct_returned),
 *      __ct_returned)
 *
 * There `return` awaits its value after the whole argument has been
 * evaluated (https://tc39.es/ecma262/#sec-return-statement-runtime-semantics-evaluation),
 * inside the body. Reporting the exit from the argument would report a
 * returned promise that then rejects as returned, and the rejection,
 * which leaves the call by an exception, would report a second exit
 * through the unwind guard. So the value is settled before the exit is
 * reported: a rejection throws before `__ct.ret` (or the mark of a pending
 * return) is reached, and the call's one exit is the unwind.
 *
 * The value is turned into a promise once, and that one promise is both
 * awaited and returned. The `return`'s own await of a native promise reads
 * nothing of the value it was fulfilled with, so the value's `then` is read
 * as often as without the recorder; awaiting the settled value a second time
 * would read it again, and run a `then` getter twice. `__ct.resolve` is
 * `Promise.resolve` as it was when the runtime loaded, so a program that
 * replaces it is not changed; a runtime without it falls back to the one
 * the program sees.
 *
 * In a wrapped statement (`pending`) the awaited value is stored as the
 * pending return instead, and the wrapper reports it.
 */
function mkAsyncGeneratorReturn(
  fnId: number,
  value: Expression,
  pending?: PendingReturn,
): Expression {
  const resolve = {
    type: "ParenthesisExpression",
    span: DUMMY_SPAN,
    expression: {
      type: "BinaryExpression",
      span: DUMMY_SPAN,
      operator: "||",
      left: mkMemberExpr("__ct", "resolve"),
      right: mkCallExpr(
        {
          type: "MemberExpression",
          span: DUMMY_SPAN,
          object: mkMemberExpr("Promise", "resolve"),
          property: { type: "Identifier", span: DUMMY_SPAN, value: "bind" },
        } as unknown as Expression,
        [mkIdentifier("Promise")],
      ),
    },
  } as unknown as Expression;
  const awaited = {
    type: "AwaitExpression",
    span: DUMMY_SPAN,
    argument: mkIdentifier(RETURNED_PROMISE),
  } as unknown as Expression;
  return mkSequence([
    mkAssign(RETURNED_PROMISE, mkCallExpr(resolve, [value])),
    ...(pending
      ? [
          mkAssign(pending.value, awaited),
          mkAssign(pending.returning, mkBooleanLiteral(true)),
        ]
      : [mkRetExpr(fnId, awaited)]),
    mkIdentifier(RETURNED_PROMISE),
  ]);
}

/**
 * Call `visit` on every statement of a function body, at any depth, each
 * before the statements nested in it, without entering the functions and
 * classes declared or written in it: their statements belong to another
 * function. `visit` may replace the statement lists nested in the statement
 * it is given; the walk descends into them as they are after the call.
 */
function forEachOwnStatement(
  stmts: Statement[],
  visit: (stmt: Statement) => void,
): void {
  for (const stmt of stmts) forEachOwnStatementIn(stmt, visit);
}

/** {@link forEachOwnStatement} for one statement and those nested in it. */
function forEachOwnStatementIn(
  stmt: Statement,
  visit: (stmt: Statement) => void,
): void {
  visit(stmt);
  switch (stmt.type) {
    case "BlockStatement":
      forEachOwnStatement((stmt as BlockStatement).stmts, visit);
      break;
    case "IfStatement": {
      const is = stmt as unknown as {
        consequent: Statement;
        alternate?: Statement | null;
      };
      forEachOwnStatementIn(is.consequent, visit);
      if (is.alternate) forEachOwnStatementIn(is.alternate, visit);
      break;
    }
    case "WhileStatement":
    case "DoWhileStatement":
    case "ForStatement":
    case "ForInStatement":
    case "ForOfStatement":
    case "LabeledStatement":
    case "WithStatement":
      forEachOwnStatementIn(
        (stmt as unknown as { body: Statement }).body,
        visit,
      );
      break;
    case "SwitchStatement":
      for (const c of (
        stmt as unknown as { cases: Array<{ consequent: Statement[] }> }
      ).cases) {
        forEachOwnStatement(c.consequent, visit);
      }
      break;
    case "TryStatement": {
      const ts = stmt as unknown as {
        block: BlockStatement;
        handler?: { body: BlockStatement } | null;
        finalizer?: BlockStatement | null;
      };
      forEachOwnStatement(ts.block.stmts, visit);
      if (ts.handler) forEachOwnStatement(ts.handler.body.stmts, visit);
      if (ts.finalizer) forEachOwnStatement(ts.finalizer.stmts, visit);
      break;
    }
    default:
      // Simple statements, and function and class declarations, whose
      // bodies are another function's.
      break;
  }
}
