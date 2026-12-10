/**
 * How the browser runtimes encode a recorded value: the shape of the trace
 * format's `ValueRecord` (a primitive, or a compound with its `TypeKind`
 * tag), depth- and size-limited and safe against cycles, hostile getters and
 * proxies.
 *
 * The same rules as `@codetracer/runtime`, duplicated so that a browser
 * bundle does not pull in the Node runtime (which has `node:fs` imports at
 * module top-level). In its own module so that both the streaming `__ct`
 * runtime (`index.ts`) and the recent-execution ring (`recent-execution.ts`)
 * use it, the ring with tighter limits.
 */

export type EncodedValue = {
  /** Mirrors `ValueRecord` — primitive or compound rendering. */
  value: unknown;
  /** `TypeKind` tag from the trace-format spec. */
  typeKind: string;
};

const DEFAULT_MAX_STRING = 1000;
const DEFAULT_MAX_DEPTH = 5;
const DEFAULT_MAX_SIZE = 100;

export interface EncodeValueOptions {
  /** How deep a compound value is followed (default 5). */
  maxDepth?: number;
  /** How many elements or fields of one compound are kept (default 100). */
  maxSize?: number;
  /** How many UTF-16 code units of a string are kept (default 1000). */
  maxString?: number;
}

/** The limits of one encoding, resolved. */
interface Limits {
  maxDepth: number;
  maxSize: number;
  maxString: number;
}

export function encodeValue(
  value: unknown,
  options?: EncodeValueOptions,
): EncodedValue {
  const limits: Limits = {
    maxDepth: options?.maxDepth ?? DEFAULT_MAX_DEPTH,
    maxSize: options?.maxSize ?? DEFAULT_MAX_SIZE,
    maxString: options?.maxString ?? DEFAULT_MAX_STRING,
  };
  return encodeInner(value, 0, limits, new WeakSet<object>());
}

function encodeInner(
  value: unknown,
  depth: number,
  limits: Limits,
  seen: WeakSet<object>,
): EncodedValue {
  try {
    if (value === undefined || value === null) {
      return { value: null, typeKind: "None" };
    }
    switch (typeof value) {
      case "boolean":
        return { value, typeKind: "Bool" };
      case "number":
        if (Number.isNaN(value)) return { value: "NaN", typeKind: "Raw" };
        if (!Number.isFinite(value)) {
          return {
            value: value > 0 ? "Infinity" : "-Infinity",
            typeKind: "Raw",
          };
        }
        return Number.isInteger(value)
          ? { value, typeKind: "Int" }
          : { value, typeKind: "Float" };
      case "string": {
        const truncated =
          value.length > limits.maxString
            ? value.slice(0, limits.maxString)
            : value;
        return { value: truncated, typeKind: "String" };
      }
      case "bigint":
        return { value: value.toString(), typeKind: "BigInt" };
      case "symbol":
        return { value: value.toString(), typeKind: "Raw" };
      case "function":
        return {
          value: (value as { name?: string }).name || "anonymous",
          typeKind: "FunctionKind",
        };
      case "object":
        return encodeObject(value as object, depth, limits, seen);
      default:
        return { value: typeof value, typeKind: "Raw" };
    }
  } catch {
    return { value: "[encoding error]", typeKind: "Raw" };
  }
}

function encodeObject(
  obj: object,
  depth: number,
  limits: Limits,
  seen: WeakSet<object>,
): EncodedValue {
  if (seen.has(obj)) return { value: "[circular]", typeKind: "Raw" };
  if (depth >= limits.maxDepth) {
    return { value: "[depth limit]", typeKind: "Raw" };
  }
  const { maxSize } = limits;
  seen.add(obj);
  try {
    if (obj instanceof Date) {
      return { value: obj.toISOString(), typeKind: "Raw" };
    }
    if (obj instanceof RegExp) {
      return { value: obj.toString(), typeKind: "Raw" };
    }
    if (obj instanceof Error) {
      return { value: obj.message, typeKind: "Error" };
    }
    if (Array.isArray(obj)) {
      const total = obj.length;
      const limit = Math.min(total, maxSize);
      const elements: EncodedValue[] = [];
      for (let i = 0; i < limit; i++) {
        elements.push(encodeInner(obj[i], depth + 1, limits, seen));
      }
      if (total > maxSize) {
        elements.push({
          value: `[... ${total - maxSize} more]`,
          typeKind: "Raw",
        });
      }
      return { value: elements, typeKind: "Seq" };
    }
    let keys: string[];
    try {
      keys = Object.keys(obj);
    } catch {
      return { value: "[object]", typeKind: "Raw" };
    }
    const total = keys.length;
    const limit = Math.min(total, maxSize);
    const fields: Array<{ name: string; value: EncodedValue }> = [];
    for (let i = 0; i < limit; i++) {
      const key = keys[i];
      let val: unknown;
      try {
        val = (obj as Record<string, unknown>)[key];
      } catch {
        val = "[access error]";
      }
      fields.push({
        name: key,
        value: encodeInner(val, depth + 1, limits, seen),
      });
    }
    if (total > maxSize) {
      fields.push({
        name: `[... ${total - maxSize} more]`,
        value: { value: null, typeKind: "None" },
      });
    }
    return { value: { fields }, typeKind: "Struct" };
  } finally {
    seen.delete(obj);
  }
}

/**
 * The `typeKind` {@link encodeValue} gives `value`, without encoding it:
 * what a recorder that keeps no values (the recent-execution ring's
 * default) records of one. Never throws.
 */
export function typeKindOf(value: unknown): string {
  try {
    if (value === undefined || value === null) return "None";
    switch (typeof value) {
      case "boolean":
        return "Bool";
      case "number":
        if (!Number.isFinite(value)) return "Raw";
        return Number.isInteger(value) ? "Int" : "Float";
      case "string":
        return "String";
      case "bigint":
        return "BigInt";
      case "function":
        return "FunctionKind";
      case "object":
        if (value instanceof Date || value instanceof RegExp) return "Raw";
        if (value instanceof Error) return "Error";
        if (Array.isArray(value)) return "Seq";
        return "Struct";
      default:
        return "Raw";
    }
  } catch {
    return "Raw";
  }
}
