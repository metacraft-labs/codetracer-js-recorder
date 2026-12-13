/**
 * The value encoder of the `__ct` runtimes: how a recorded value becomes the
 * `{ value, typeKind }` tree the native addon and the browser transport
 * write into a trace.
 *
 * Capturing a value must not change what the program does, so the encoder
 * reads stored state and never calls into the program:
 *
 *   - An object's own properties are read as property descriptors
 *     (https://tc39.es/ecma262/#sec-reflect.getownpropertydescriptor). A
 *     data property is encoded by its value; an accessor property is
 *     encoded as `Raw "[getter]"` and its getter is not called.
 *   - A Proxy is encoded as `Raw "[Proxy]"` without touching its target or
 *     handler, where the platform can tell one apart (Node's
 *     `util.types.isProxy`, passed in as `platform.isProxy`). A browser has
 *     no such check, so there a proxy is read as any object is, and those
 *     reads run its handler's `getPrototypeOf` trap (up to 256 times, along
 *     its prototype chain), its `ownKeys` trap and its
 *     `getOwnPropertyDescriptor` trap (never its `get` trap, and never a
 *     getter behind it).
 *   - No method of the program is called: not `toString`, `toJSON`,
 *     `valueOf` or `Symbol.toPrimitive`, and not a built-in the program has
 *     replaced. Every built-in the encoder uses (`Map` and `Set` iteration,
 *     `Date.prototype.toISOString`, `String.prototype.slice`, ...) is
 *     captured when the encoder is created, which the runtimes do when they
 *     load: a method is called through the captured `Reflect.apply`, a
 *     static function (`Object.keys`, `Object.hasOwn`, `ArrayBuffer.isView`,
 *     ...) is called as the captured function. A built-in
 *     object is told apart by its prototype chain and by the brand check of
 *     the captured method it is then read with, never by `instanceof`, which
 *     calls the constructor's `Symbol.hasInstance`. The one getter it calls
 *     is a platform's own that reads internal state, captured likewise:
 *     `DOMException.prototype.message`, and only where it is the accessor
 *     the error's prototype chain holds and the value is an error the
 *     platform made, where the platform can say so
 *     (`platform.isNativeError`, once the platform's own DOMExceptions are
 *     native errors: Node 22.20.0 and 24.3.0 on): Node's getter is
 *     JavaScript, and on any other value it throws a `TypeError` whose
 *     `code` it sets by assignment, which runs a setter the program put on
 *     `Object.prototype`. A value that only inherits the getter is
 *     `Error "[getter]"`. Not guarded: an error Node made, with no message
 *     of its own, whose prototype the program set to
 *     `DOMException.prototype`; and on an earlier Node, whose DOMExceptions
 *     are ordinary objects, a value that only inherits the getter, which
 *     is called there as in a browser so that a DOMException keeps its
 *     message.
 *   - The options are read as the encoder's own properties, never looked
 *     up on `Object.prototype`, where the program can define a getter. The
 *     runtimes' event paths pass none: `encodeEventValue` takes the
 *     event's budget and size limit as arguments, so a value costs its
 *     encoding and nothing more.
 *
 * Cycles, depth, collection size and string length are bounded as before:
 * `[circular]` for a value inside itself, `[depth limit]` past `maxDepth`
 * (default 5), `[... N more]` past `maxSize` elements (default 100), and
 * strings cut at 1000 characters. A typed array (a Node `Buffer` among
 * them) is shown like any object, by fields named by its indices, but they
 * are counted by its `length` rather than listed with `Object.keys`, which
 * would make a string for every element of an array of any size; a property
 * the program added to a typed array is therefore not shown.
 *
 * Those limits bound one value at a time, and still allow about 10^10
 * nodes in one. So the values of one event (a step's locals, a call's
 * arguments, a return value, an assigned value) also share a node budget
 * (`createBudget`, default 10 000): every node encoded takes one from it (a
 * scalar, a container, an element or field, a marker such as `[getter]` or
 * `[... N more]`), and each value or element the budget does not reach is
 * `Raw "[budget]"` tagged `NonExpanded`, without being read, so a reader
 * sees where the capture stopped.
 *
 * What is not guarded: a built-in replaced before the encoder was created,
 * and a setter the program defines for an array index on `Array.prototype`
 * or `Object.prototype`, which the encoder's writes into its own result
 * arrays would find (object literals define their properties and find no
 * setter).
 *
 * This file is deliberately self-contained: `createValueEncoder` refers to
 * nothing outside its own body (type declarations are erased by the
 * compiler). So the runner `record` generates embeds its source text, at
 * generation time (`createValueEncoder.toString()`, see
 * `packages/cli/src/record-cmd.ts`), and stays a dependency-free CommonJS
 * script; and `packages/runtime-browser/src/value-encoder.ts` is a
 * byte-identical copy, which `tests/runtime/value-encoder-copies.test.ts`
 * checks, so the browser bundle does not pull in this Node package.
 */

/** A value as the runtimes send it: the trace's type kind and its payload. */
export interface EncodedValue {
  value: unknown;
  typeKind: string;
}

/** What the platform can tell the encoder that the language cannot. */
export interface ValueEncoderPlatform {
  /**
   * Whether `value` is a Proxy, answered without touching its target or
   * handler (Node: `util.types.isProxy`). Absent in a browser, which has no
   * such check.
   */
  isProxy?: (value: object) => boolean;
  /**
   * Whether `value` is an error the platform made, answered from its
   * internal slots (Node: `util.types.isNativeError`). Where it is given
   * and counts the platform's own DOMExceptions (asked once, when the
   * encoder is created: Node counts them from 22.20.0 and 24.3.0 on), the
   * encoder calls a platform getter of an error (`DOMException`'s
   * `message`) only on such a value. Absent in a browser, whose getters
   * check their receiver natively and run no script when it fails.
   */
  isNativeError?: (value: object) => boolean;
}

/** The nodes one event may still encode, across all of its values. */
export interface NodeBudget {
  /** Nodes left: each node encoded takes one. */
  remaining: number;
}

/** Limits of one encoding. */
export interface ValueEncodeOptions {
  /** Nesting depth past which a value is `[depth limit]`. Default: 5. */
  maxDepth?: number;
  /** Elements, entries or fields shown per container. Default: 100. */
  maxSize?: number;
  /**
   * The budget of the event the value belongs to: pass the same one for
   * each of the event's values. Default: a budget of its own, of the
   * default size.
   */
  budget?: NodeBudget;
}

/** An encoder, with the platform and the built-ins captured at creation. */
export interface ValueEncoder {
  /** Encode `value`. Never throws and never calls the program's code. */
  encodeValue(value: unknown, options?: ValueEncodeOptions): EncodedValue;
  /**
   * Encode `value` as one of an event's values: `budget` is the event's,
   * made by {@link createBudget} and passed for each of its values (a
   * budget of its own, of the default size, when absent), and `maxSize`
   * the elements shown per container (the default when absent); the depth
   * limit is the default. The runtimes' event paths call this, not
   * {@link encodeValue}: it reads no options object, so a value costs
   * only its encoding. Never throws and never calls the program's code.
   */
  encodeEventValue(
    value: unknown,
    budget?: NodeBudget,
    maxSize?: number,
  ): EncodedValue;
  /**
   * A budget for one event: `nodes` nodes (default 10 000) across all of
   * its values.
   */
  createBudget(nodes?: number): NodeBudget;
}

/**
 * Create an encoder, capturing the built-ins it calls now: create it when
 * the runtime loads, before the program can replace them.
 */
export function createValueEncoder(
  platform?: ValueEncoderPlatform,
): ValueEncoder {
  const MAX_STRING_LENGTH = 1000;
  const DEFAULT_MAX_DEPTH = 5;
  const DEFAULT_MAX_SIZE = 100;
  const DEFAULT_NODE_BUDGET = 10000;
  /**
   * How far up a prototype chain the encoder looks for a built-in
   * prototype. Engines refuse cyclic chains, but a proxy's
   * `getPrototypeOf` trap can hand out a new object every time.
   */
  const MAX_PROTOTYPE_CHAIN = 256;

  // ── Built-ins, captured now ──────────────────────────────────────────
  const apply = Reflect.apply;
  const getOwnPropertyDescriptor = Reflect.getOwnPropertyDescriptor;
  const getPrototypeOf = Reflect.getPrototypeOf;
  const hasOwnProperty = Object.prototype.hasOwnProperty;
  // Every property the encoder reads is checked with this, so it is the
  // static `Object.hasOwn` (ES2022), a plain call the engine optimises,
  // where the engine has it; else the same check through
  // `hasOwnProperty`.
  const hasOwn: (object: object, key: PropertyKey) => boolean =
    typeof Object.hasOwn === "function"
      ? Object.hasOwn
      : (object, key) => apply(hasOwnProperty, object, [key]) as boolean;
  // Whether a value has an `ArrayBuffer` view's internal slot
  // (https://tc39.es/ecma262/#sec-arraybuffer.isview): a typed array or a
  // `DataView`. It reads no property and runs no proxy trap.
  const isView = ArrayBuffer.isView;
  const objectKeys = Object.keys;
  const isArray = Array.isArray;
  const toText = String;
  const stringSlice = String.prototype.slice;
  const numberIsNaN = Number.isNaN;
  const numberIsFinite = Number.isFinite;
  const isSafeInteger = Number.isSafeInteger;
  const objectIs = Object.is;
  const isProxy =
    platform !== undefined && typeof platform.isProxy === "function"
      ? platform.isProxy
      : undefined;
  const isNativeError =
    platform !== undefined && typeof platform.isNativeError === "function"
      ? platform.isNativeError
      : undefined;
  // Argument lists for `apply`, made once: the encoder never changes them.
  const NO_ARGUMENTS: never[] = [];
  const STRING_PREFIX = [0, MAX_STRING_LENGTH];

  /** The getter of a built-in accessor, e.g. `Map.prototype.size`. */
  function builtInGetter(
    prototype: object,
    key: PropertyKey,
  ): ((this: unknown) => unknown) | undefined {
    const descriptor = getOwnPropertyDescriptor(prototype, key);
    return descriptor !== undefined && typeof descriptor.get === "function"
      ? descriptor.get
      : undefined;
  }

  const datePrototype = Date.prototype;
  const dateToISOString = Date.prototype.toISOString;
  const regExpPrototype = RegExp.prototype;
  const regExpSource = builtInGetter(RegExp.prototype, "source");
  // The flags in the order `RegExp.prototype.flags` writes them
  // (https://tc39.es/ecma262/#sec-get-regexp.prototype.flags), each read
  // through its own getter, which reads the regular expression's internal
  // slot; `flags` itself reads them as properties, through the object. A
  // flag this engine does not know is left out.
  const regExpFlagNames: string[] = [];
  const regExpFlagGetters: Array<(this: unknown) => unknown> = [];
  const flagProperties = [
    "d",
    "hasIndices",
    "g",
    "global",
    "i",
    "ignoreCase",
    "m",
    "multiline",
    "s",
    "dotAll",
    "u",
    "unicode",
    "v",
    "unicodeSets",
    "y",
    "sticky",
  ];
  for (let i = 0; i < flagProperties.length; i += 2) {
    const getter = builtInGetter(RegExp.prototype, flagProperties[i + 1]);
    if (getter !== undefined) {
      regExpFlagNames[regExpFlagNames.length] = flagProperties[i];
      regExpFlagGetters[regExpFlagGetters.length] = getter;
    }
  }
  const errorPrototype = Error.prototype;
  const mapPrototype = Map.prototype;
  const mapSize = builtInGetter(Map.prototype, "size");
  const mapEntries = Map.prototype.entries;
  // %MapIteratorPrototype%.next and %SetIteratorPrototype%.next
  // (https://tc39.es/ecma262/#sec-%mapiteratorprototype%.next): the
  // program can replace them as it can replace `Map.prototype.entries`.
  const mapIteratorNext = (
    getPrototypeOf(new Map().entries()) as { next: () => unknown }
  ).next;
  const setPrototype = Set.prototype;
  const setSize = builtInGetter(Set.prototype, "size");
  const setValues = Set.prototype.values;
  const setIteratorNext = (
    getPrototypeOf(new Set().values()) as { next: () => unknown }
  ).next;
  // %TypedArray%.prototype (https://tc39.es/ecma262/#sec-properties-of-the-%typedarrayprototype%-object),
  // which every typed array's prototype inherits from. Its
  // `Symbol.toStringTag` getter returns the array's type name for a typed
  // array and `undefined` for any other value, a proxy and a `DataView`
  // included, without throwing or running a trap; its `length` getter reads
  // the length from the array's internal state (0 once its buffer is
  // detached).
  const typedArrayPrototype = getPrototypeOf(Uint8Array.prototype) as object;
  const typedArrayTag = builtInGetter(typedArrayPrototype, Symbol.toStringTag);
  const typedArrayLength = builtInGetter(typedArrayPrototype, "length");
  // `DOMException.prototype.message`
  // (https://webidl.spec.whatwg.org/#dom-domexception-message), where the
  // platform has DOMException (browsers, Node): an accessor that reads the
  // exception's internal state and runs no program code.
  const domExceptionMessage =
    typeof DOMException === "function"
      ? builtInGetter(DOMException.prototype, "message")
      : undefined;
  // Where the platform can tell an error it made (`isNativeError`), that
  // getter is offered only to one (see `encodeError`), if the platform's
  // own DOMExceptions are such errors. Node made them native errors in
  // 22.20.0 and 24.3.0 (https://github.com/nodejs/node/pull/58691); before
  // that, one Node makes is an ordinary object, which the test would
  // refuse, so there is no test there, as in a browser. Asked once, now,
  // of a DOMException made by the global `DOMException` as it is when the
  // encoder is created: the platform's own, whose constructor runs no
  // program code, unless the program replaced it before the runtime loaded.
  const domExceptionGate =
    isNativeError !== undefined &&
    domExceptionMessage !== undefined &&
    countsDomExceptions(isNativeError)
      ? isNativeError
      : undefined;

  /** Whether `isNative` counts a DOMException the platform makes. */
  function countsDomExceptions(isNative: (value: object) => boolean): boolean {
    try {
      return isNative(new DOMException("")) === true;
    } catch {
      return false;
    }
  }

  // ── Property reads ───────────────────────────────────────────────────

  /** What an accessor property, a missing one and a failed read read as. */
  const ACCESSOR = {};
  const ABSENT = {};
  const UNREADABLE = {};

  /**
   * The value of `object`'s own property `key` as its descriptor holds it:
   * the value of a data property, {@link ACCESSOR} for an accessor (whose
   * getter is not called), {@link ABSENT} when there is no such property,
   * and {@link UNREADABLE} when reading the descriptor throws (a proxy's
   * trap, in a browser).
   *
   * An accessor whose getter is `platformGetter`, a getter of the
   * platform's own captured at load (one that reads internal state and runs
   * no program code), is read instead, by calling it on `receiver`; it is
   * {@link UNREADABLE} when that throws (its brand check, for an object that
   * only inherits the accessor).
   */
  function ownProperty(
    object: object,
    key: PropertyKey,
    platformGetter?: (this: unknown) => unknown,
    receiver?: object,
  ): unknown {
    try {
      const descriptor = getOwnPropertyDescriptor(object, key);
      if (descriptor === undefined) return ABSENT;
      // An own `value`, not `in`: `in` would find a `value` the program
      // put on `Object.prototype`. The descriptor is a fresh object with
      // its fields as own data properties, so reading them runs no code.
      if (hasOwn(descriptor, "value")) return descriptor.value;
      if (platformGetter !== undefined && descriptor.get === platformGetter) {
        return apply(platformGetter, receiver, NO_ARGUMENTS);
      }
      return ACCESSOR;
    } catch {
      return UNREADABLE;
    }
  }

  /** Whether the platform says `value` is a Proxy. */
  function isAProxy(value: object): boolean {
    return isProxy !== undefined && isProxy(value) === true;
  }

  /**
   * The first of the built-in prototypes the encoder reads differently
   * (`Date`, `RegExp`, `Error`, `Map`, `Set`) on `object`'s prototype chain,
   * or `undefined`. The chain is read with `Reflect.getPrototypeOf`; it is
   * not followed into a Proxy the platform can tell apart, whose
   * `getPrototypeOf` trap would run.
   */
  function builtInPrototypeOf(object: object): object | undefined {
    let current: object | null = getPrototypeOf(object);
    for (let i = 0; current !== null && i < MAX_PROTOTYPE_CHAIN; i++) {
      if (
        current === datePrototype ||
        current === regExpPrototype ||
        current === errorPrototype ||
        current === mapPrototype ||
        current === setPrototype
      ) {
        return current;
      }
      if (isAProxy(current)) return undefined;
      current = getPrototypeOf(current);
    }
    return undefined;
  }

  /**
   * The value of property `key` of `object` or of the first object on its
   * prototype chain that has it, read as {@link ownProperty} reads it (an
   * accessor whose getter is `platformGetter` is read by calling it on
   * `object`).
   */
  function inheritedProperty(
    object: object,
    key: PropertyKey,
    platformGetter?: (this: unknown) => unknown,
  ): unknown {
    let current: object | null = object;
    for (let i = 0; current !== null && i < MAX_PROTOTYPE_CHAIN; i++) {
      const found = ownProperty(current, key, platformGetter, object);
      if (found !== ABSENT) return found;
      current = getPrototypeOf(current);
      if (current !== null && isAProxy(current)) return ABSENT;
    }
    return ABSENT;
  }

  // ── Encoding ─────────────────────────────────────────────────────────

  /** The limits and the state of one `encodeValue` call. */
  interface Encoding {
    maxDepth: number;
    maxSize: number;
    /** The event's budget, shared with the event's other values. */
    budget: NodeBudget;
    /**
     * The containers being encoded, by depth: `ancestors[d]` is the one at
     * depth `d` on the path to the current value, so a value that is one of
     * `ancestors[0 .. depth - 1]` is inside itself.
     */
    ancestors: object[];
  }

  /** The smaller of two counts. */
  function least(a: number, b: number): number {
    return a < b ? a : b;
  }

  /** A budget of `nodes` nodes, or of the default size. */
  function createBudget(nodes?: number): NodeBudget {
    return {
      remaining:
        typeof nodes === "number" && nodes >= 0 ? nodes : DEFAULT_NODE_BUDGET,
    };
  }

  /**
   * Whether the event's budget is spent. Written so that a budget whose
   * count is not a number is spent too: a broken budget stops the capture
   * rather than unbounding it.
   */
  function spent(encoding: Encoding): boolean {
    return !(encoding.budget.remaining > 0);
  }

  /** What a value or element the budget does not reach is encoded as. */
  function pastBudget(): EncodedValue {
    return { value: "[budget]", typeKind: "NonExpanded" };
  }

  /**
   * `marker`, a node a container adds itself (`[... N more]`, the `None`
   * of a field or entry it does not show), taken from the budget like any
   * other node.
   */
  function counted(marker: EncodedValue, encoding: Encoding): EncodedValue {
    if (spent(encoding)) return pastBudget();
    encoding.budget.remaining--;
    return marker;
  }

  /**
   * Encode `object`'s own property `key`, read only when the budget is not
   * spent: past it, nothing more of the value is read.
   */
  function encodeProperty(
    object: object,
    key: PropertyKey,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    if (spent(encoding)) return pastBudget();
    return encode(ownProperty(object, key), depth, encoding);
  }

  /** `text` cut at {@link MAX_STRING_LENGTH} characters. */
  function cut(text: string): string {
    return text.length > MAX_STRING_LENGTH
      ? (apply(stringSlice, text, STRING_PREFIX) as string)
      : text;
  }

  /**
   * Encode one value (or one of the read results {@link ownProperty}
   * returns). A failure is shown as `[encoding error]`: the value is there,
   * so showing it as `None` would misreport it.
   */
  function encode(
    value: unknown,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    if (spent(encoding)) return pastBudget();
    encoding.budget.remaining--;
    try {
      if (value === ACCESSOR) return { value: "[getter]", typeKind: "Raw" };
      if (value === UNREADABLE) {
        return { value: "[encoding error]", typeKind: "Raw" };
      }
      // A hole in an array, or a property gone between listing and reading.
      if (value === ABSENT || value === undefined || value === null) {
        return { value: null, typeKind: "None" };
      }
      switch (typeof value) {
        case "boolean":
          return { value, typeKind: "Bool" };
        case "number":
          if (numberIsNaN(value)) return { value: "NaN", typeKind: "Raw" };
          if (!numberIsFinite(value)) {
            return {
              value: value > 0 ? "Infinity" : "-Infinity",
              typeKind: "Raw",
            };
          }
          // `numberTypeKind()` in packages/runtime/src/runtime.ts: an `Int`
          // only when a safe integer and not -0 (an `Int` has no negative
          // zero, and past 2^53 an integer is no longer exact); every other
          // finite number is a `Float`.
          return {
            value,
            typeKind:
              isSafeInteger(value) && !objectIs(value, -0) ? "Int" : "Float",
          };
        case "string":
          return { value: cut(value), typeKind: "String" };
        case "bigint":
          // `String` of a primitive calls no method of the program.
          return { value: toText(value), typeKind: "BigInt" };
        case "symbol":
          return { value: toText(value), typeKind: "Raw" };
        case "function":
          return encodeFunction(value as object);
        case "object":
          return encodeObject(value as object, depth, encoding);
        default:
          return { value: typeof value, typeKind: "Raw" };
      }
    } catch {
      return { value: "[encoding error]", typeKind: "Raw" };
    }
  }

  /** A function, by its own `name` (an accessor's getter is not called). */
  function encodeFunction(fn: object): EncodedValue {
    if (isAProxy(fn)) return { value: "[Proxy]", typeKind: "Raw" };
    const name = ownProperty(fn, "name");
    if (name === ACCESSOR) {
      return { value: "[getter]", typeKind: "FunctionKind" };
    }
    if (name === UNREADABLE) {
      return { value: "[encoding error]", typeKind: "Raw" };
    }
    return {
      value: typeof name === "string" && name !== "" ? name : "anonymous",
      typeKind: "FunctionKind",
    };
  }

  function encodeObject(
    object: object,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    if (isAProxy(object)) return { value: "[Proxy]", typeKind: "Raw" };
    const ancestors = encoding.ancestors;
    for (let d = 0; d < depth; d++) {
      if (ancestors[d] === object) {
        return { value: "[circular]", typeKind: "Raw" };
      }
    }
    if (depth >= encoding.maxDepth) {
      return { value: "[depth limit]", typeKind: "Raw" };
    }
    ancestors[depth] = object;

    if (isArray(object)) return encodeArray(object, depth, encoding);
    switch (builtInPrototypeOf(object)) {
      case datePrototype:
        // Throws for an object that only inherits from `Date.prototype`,
        // and for an invalid date: both are encoding errors.
        return {
          value: apply(dateToISOString, object, NO_ARGUMENTS) as string,
          typeKind: "Raw",
        };
      case regExpPrototype:
        if (regExpSource !== undefined) return encodeRegExp(object);
        break;
      case errorPrototype:
        return encodeError(object);
      case mapPrototype:
        if (mapSize !== undefined) return encodeMap(object, depth, encoding);
        break;
      case setPrototype:
        if (setSize !== undefined) return encodeSet(object, depth, encoding);
        break;
    }
    return encodeStruct(object, depth, encoding);
  }

  /** `[... N more]`, the marker of what a container does not show. */
  function more(hidden: number): string {
    return "[... " + hidden + " more]";
  }

  function encodeArray(
    array: object,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    const length = ownProperty(array, "length");
    const total = typeof length === "number" ? length : 0;
    const shown = least(total, encoding.maxSize);
    const elements: EncodedValue[] = [];
    for (let i = 0; i < shown; i++) {
      elements[i] = encodeProperty(array, i, depth + 1, encoding);
    }
    if (total > shown) {
      elements[shown] = counted(
        { value: more(total - shown), typeKind: "Raw" },
        encoding,
      );
    }
    return { value: elements, typeKind: "Seq" };
  }

  /** `/source/flags`, as `RegExp.prototype.toString` writes it. */
  function encodeRegExp(regExp: object): EncodedValue {
    // Throws for an object that only inherits from `RegExp.prototype`.
    let text =
      "/" + (apply(regExpSource!, regExp, NO_ARGUMENTS) as string) + "/";
    for (let i = 0; i < regExpFlagGetters.length; i++) {
      if (apply(regExpFlagGetters[i], regExp, NO_ARGUMENTS) === true) {
        text += regExpFlagNames[i];
      }
    }
    return { value: text, typeKind: "Raw" };
  }

  /**
   * An error, by its `message`: a data property's value, or what the
   * platform's own `DOMException.prototype.message` getter reads from an
   * error the platform made; any other accessor is `[getter]`, not called.
   */
  function encodeError(error: object): EncodedValue {
    // Where the platform can tell (Node), its getter is offered only for
    // an error it made: on anything else Node's getter runs the path that
    // reports a wrong receiver, which assigns to the error it throws.
    const platformMessage =
      domExceptionGate === undefined || domExceptionGate(error) === true
        ? domExceptionMessage
        : undefined;
    const message = inheritedProperty(error, "message", platformMessage);
    let text: string;
    if (message === ACCESSOR) text = "[getter]";
    else if (message === ABSENT || message === UNREADABLE) text = "";
    else if (typeof message === "string") text = message;
    else if (
      message === null ||
      (typeof message !== "object" && typeof message !== "function")
    ) {
      text = toText(message);
    } else text = "[object]";
    return { value: text, typeKind: "Error" };
  }

  function encodeMap(
    map: object,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    // The size getter's brand check throws for an object that only
    // inherits from `Map.prototype`.
    const total = apply(mapSize!, map, NO_ARGUMENTS) as number;
    const shown = least(total, encoding.maxSize);
    const entries: Array<{ key: EncodedValue; value: EncodedValue }> = [];
    const iterator = apply(mapEntries, map, NO_ARGUMENTS) as object;
    let n = 0;
    while (n < shown) {
      if (spent(encoding)) {
        // The entries the budget does not reach are not read.
        entries[n] = { key: pastBudget(), value: pastBudget() };
        n++;
        continue;
      }
      // A fresh `{ value, done }` whose value is a fresh `[key, value]`
      // array: both are read through their own data properties.
      const step = apply(mapIteratorNext, iterator, NO_ARGUMENTS) as {
        value: [unknown, unknown];
        done: boolean;
      };
      if (step.done === true) break;
      const entry = step.value;
      entries[n] = {
        key: encode(entry[0], depth + 1, encoding),
        value: encode(entry[1], depth + 1, encoding),
      };
      n++;
    }
    if (total > shown) {
      entries[n] = {
        key: counted({ value: more(total - shown), typeKind: "Raw" }, encoding),
        value: counted({ value: null, typeKind: "None" }, encoding),
      };
    }
    return { value: entries, typeKind: "TableKind" };
  }

  function encodeSet(
    set: object,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    const total = apply(setSize!, set, NO_ARGUMENTS) as number;
    const shown = least(total, encoding.maxSize);
    const elements: EncodedValue[] = [];
    const iterator = apply(setValues, set, NO_ARGUMENTS) as object;
    let n = 0;
    while (n < shown) {
      if (spent(encoding)) {
        // The elements the budget does not reach are not read.
        elements[n] = pastBudget();
        n++;
        continue;
      }
      const step = apply(setIteratorNext, iterator, NO_ARGUMENTS) as {
        value: unknown;
        done: boolean;
      };
      if (step.done === true) break;
      elements[n] = encode(step.value, depth + 1, encoding);
      n++;
    }
    if (total > shown) {
      elements[n] = counted(
        { value: more(total - shown), typeKind: "Raw" },
        encoding,
      );
    }
    return { value: elements, typeKind: "Set" };
  }

  /**
   * The length of `object` if it is a typed array, read through the
   * captured `%TypedArray%.prototype` getters, or -1.
   */
  function typedArrayLengthOf(object: object): number {
    // `isView` first: it costs an object that is no view (nearly every
    // object encoded) no call through `apply`; a `DataView` is a view but
    // has no typed array's tag.
    if (
      typedArrayTag === undefined ||
      typedArrayLength === undefined ||
      !isView(object)
    ) {
      return -1;
    }
    if (apply(typedArrayTag, object, NO_ARGUMENTS) === undefined) return -1;
    return apply(typedArrayLength, object, NO_ARGUMENTS) as number;
  }

  /**
   * Any other object, by its own enumerable string-keyed properties; a
   * typed array by its indices, counted from its length (see the module
   * comment).
   */
  function encodeStruct(
    object: object,
    depth: number,
    encoding: Encoding,
  ): EncodedValue {
    const length = typedArrayLengthOf(object);
    let keys: string[] | undefined;
    let total: number;
    if (length >= 0) {
      total = length;
    } else {
      try {
        keys = objectKeys(object);
      } catch {
        // Keys that cannot be listed (a proxy's `ownKeys` trap, in a
        // browser): an object is there, but nothing of it can be shown.
        return { value: "[object]", typeKind: "Raw" };
      }
      total = keys.length;
    }
    const shown = least(total, encoding.maxSize);
    const fields: Array<{ name: string; value: EncodedValue }> = [];
    for (let i = 0; i < shown; i++) {
      // An index's name is the string `Object.keys` would list for it.
      const name = keys === undefined ? toText(i) : keys[i];
      fields[i] = {
        name,
        value: encodeProperty(object, name, depth + 1, encoding),
      };
    }
    if (total > shown) {
      fields[shown] = {
        name: more(total - shown),
        value: counted({ value: null, typeKind: "None" }, encoding),
      };
    }
    return { value: { fields }, typeKind: "Struct" };
  }

  /**
   * Option `key` of `options`, read as its own data property: an option the
   * caller leaves out is not looked up on `Object.prototype`, where the
   * program can define a getter. `undefined` when it is absent or not
   * readable that way.
   */
  function option(
    options: ValueEncodeOptions | undefined,
    key: string,
  ): unknown {
    if (options === undefined || options === null) return undefined;
    const found = ownProperty(options, key);
    return found === ABSENT || found === ACCESSOR || found === UNREADABLE
      ? undefined
      : found;
  }

  /**
   * The budget an encoding takes its nodes from: the caller's, when it is a
   * budget (an object whose own `remaining` is a number), a fresh one of the
   * default size when the caller gives none, and a spent one when the
   * caller gives something else: a broken budget stops the capture rather
   * than unbounding it.
   */
  function budgetOf(given: unknown): NodeBudget {
    if (given === undefined) return createBudget();
    if (
      typeof given === "object" &&
      given !== null &&
      typeof ownProperty(given, "remaining") === "number"
    ) {
      return given as NodeBudget;
    }
    return createBudget(0);
  }

  return {
    encodeValue(value: unknown, options?: ValueEncodeOptions): EncodedValue {
      try {
        const maxDepth = option(options, "maxDepth");
        const maxSize = option(options, "maxSize");
        return encode(value, 0, {
          maxDepth: typeof maxDepth === "number" ? maxDepth : DEFAULT_MAX_DEPTH,
          maxSize: typeof maxSize === "number" ? maxSize : DEFAULT_MAX_SIZE,
          budget: budgetOf(option(options, "budget")),
          ancestors: [],
        });
      } catch {
        return { value: "[encoding error]", typeKind: "Raw" };
      }
    },
    encodeEventValue(
      value: unknown,
      budget?: NodeBudget,
      maxSize?: number,
    ): EncodedValue {
      try {
        return encode(value, 0, {
          maxDepth: DEFAULT_MAX_DEPTH,
          maxSize: typeof maxSize === "number" ? maxSize : DEFAULT_MAX_SIZE,
          // A budget that is not an object (no runtime passes one) is
          // spent: a broken budget stops the capture rather than
          // unbounding it, and a primitive's `remaining` would be looked
          // up on its prototype.
          budget:
            budget === undefined
              ? createBudget()
              : typeof budget === "object" && budget !== null
                ? budget
                : createBudget(0),
          ancestors: [],
        });
      } catch {
        return { value: "[encoding error]", typeKind: "Raw" };
      }
    },
    createBudget,
  };
}
