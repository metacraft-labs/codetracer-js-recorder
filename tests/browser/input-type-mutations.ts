/**
 * What the two tests of how an `input`'s type is classified share
 * (`tests/browser/sensitive-input-types.test.ts`, the module in a page;
 * `tests/boundary/sensitive-input-types.test.ts`, a recorded session): the
 * characters their type values are made of, and the falsifiers' mutations
 * of `packages/runtime-browser/src/sensitive.ts`. Each mutation's text is
 * the same in the TypeScript source and in the JavaScript `tsc` writes
 * from it (`dist/sensitive.js`), so one table serves a bundle of either.
 */

/** U+0000: the HTML parser replaces it, `setAttribute` keeps it. */
export const NUL = String.fromCharCode(0x0000);
/** U+000A LINE FEED. */
export const LF = String.fromCharCode(0x000a);
/** U+212A KELVIN SIGN, which JavaScript's `toLowerCase` makes a Latin `k`. */
export const KELVIN = String.fromCharCode(0x212a);
/** U+03BF GREEK SMALL LETTER OMICRON, drawn like a Latin `o`. */
export const OMICRON = String.fromCharCode(0x03bf);

/** One exact replacement in the module: the text it finds, and its new text. */
export type Mutation = [find: string, replace: string];

/** The rule for a type the browser does not render as written, taken out. */
export const WITHOUT_AMBIGUITY_RULE: Mutation[] = [
  ['const written = attr("type");', "const written = null;"],
];

/**
 * The type read as it was before: the attribute's text, trimmed and
 * lowercased by JavaScript's Unicode case mapping, never the platform's
 * getter, and no rule for a type the browser does not render as written.
 */
export const TYPE_READ_AS_BEFORE: Mutation[] = [
  ["const get = s.getters.inputType;", "const get = undefined;"],
  ["const t = asciiLowercase(value);", "const t = value.trim().toLowerCase();"],
  ['return KNOWN_INPUT_TYPES.has(t) ? t : "text";', "return t;"],
  ...WITHOUT_AMBIGUITY_RULE,
];

/**
 * `src` (the text of `file`) with `mutations` applied. A mutation whose
 * text is not found exactly once throws, so a falsifier can never pass by
 * mutating nothing.
 */
export function applyMutations(
  src: string,
  mutations: Mutation[],
  file: string,
): string {
  let out = src;
  for (const [find, replace] of mutations) {
    const count = out.split(find).length - 1;
    if (count !== 1) {
      throw new Error(
        `mutation text found ${count} times in ${file}, expected once: ${find}`,
      );
    }
    out = out.replace(find, () => replace);
  }
  return out;
}
