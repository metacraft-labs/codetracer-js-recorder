/**
 * The value side of the sensitive-input rules
 * (`packages/runtime-browser/src/sensitive.ts`), which needs no document:
 * the holing of a sensitive value in text and in bytes, in every form a page
 * may send it in; the shape-preserving placeholders that stand in for a
 * value on replay; the masking of a text event's properties; and the
 * canonical JSON a declassifier's output and a mark's data are logged as.
 *
 * The rules that read the document (which field is sensitive, the page's
 * `ct` API) are pinned in real Chromium by `sensitive-fields.test.ts`.
 *
 * No mocks: these functions take and return values.
 */

import { describe, expect, it } from "vitest";

import { HOLE_TOKEN } from "../../packages/boundary-format/src/index.js";
import {
  MIN_HOLED_LENGTH,
  SensitiveClass,
  canonicalOutput,
  holeBytes,
  holeText,
  luhnDigits,
  maskEventProps,
  placeholder,
} from "../../packages/runtime-browser/src/sensitive.js";

const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);

/** The Luhn check (ISO/IEC 7812-1, Annex B), written out independently. */
function luhnValid(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

describe("holeText", () => {
  it("holes a value whole before a shorter value inside it", () => {
    expect(holeText("pin abcdefgh sent", ["abcdefgh", "abcd"])).toBe(
      `pin ${HOLE_TOKEN} sent`,
    );
  });

  it("holes a value as encodeURIComponent writes it", () => {
    expect(holeText("q=a%20b%20c%20d&x=1", ["a b c d"])).toBe(
      `q=${HOLE_TOKEN}&x=1`,
    );
  });

  it("holes a value as a form (URLSearchParams) writes it", () => {
    expect(holeText("q=a+b+c+d&x=1", ["a b c d"])).toBe(`q=${HOLE_TOKEN}&x=1`);
  });

  it("holes a value as it is written inside a JSON string", () => {
    const body = JSON.stringify({ v: 'ab"cd' });
    expect(holeText(body, ['ab"cd'])).toBe(`{"v":"${HOLE_TOKEN}"}`);
  });

  it(`holes a value of ${MIN_HOLED_LENGTH} characters, never a shorter one`, () => {
    expect(MIN_HOLED_LENGTH).toBe(4);
    expect(holeText("pin 1234 sent", ["1234"])).toBe(`pin ${HOLE_TOKEN} sent`);
    expect(holeText("pin 123 sent", ["123"])).toBe("pin 123 sent");
  });

  it("returns text without a sensitive value unchanged", () => {
    expect(holeText("", ["secret"])).toBe("");
    expect(holeText("nothing here", [])).toBe("nothing here");
    expect(holeText("nothing here", ["secret"])).toBe("nothing here");
  });
});

describe("holeBytes", () => {
  it("holes UTF-8 text as text", () => {
    expect(holeBytes(utf8("x=secret-value"), ["secret-value"])).toEqual(
      utf8(`x=${HOLE_TOKEN}`),
    );
  });

  it("holes a value inside bytes that are not UTF-8, in place", () => {
    const bytes = Uint8Array.from([0xff, 0xfe, ...utf8("secret-value"), 0x00]);
    expect(holeBytes(bytes, ["secret-value"])).toEqual(
      Uint8Array.from([0xff, 0xfe, ...utf8(HOLE_TOKEN), 0x00]),
    );
  });

  it("holes a value that ends the bytes", () => {
    const bytes = Uint8Array.from([0xff, ...utf8("abcd")]);
    expect(holeBytes(bytes, ["abcd"])).toEqual(
      Uint8Array.from([0xff, ...utf8(HOLE_TOKEN)]),
    );
  });

  it("returns the same bytes when there is nothing to hole", () => {
    const bytes = Uint8Array.from([0xff, 0x01, 0x02]);
    expect(holeBytes(bytes, ["abcd"])).toBe(bytes);
    const text = utf8("plain");
    expect(holeBytes(text, ["abcd"])).toBe(text);
  });
});

describe("placeholder / luhnDigits (shape-preserving stand-ins)", () => {
  it("gives a card number of each length that passes the Luhn check", () => {
    for (let n = 2; n <= 19; n++) {
      const digits = luhnDigits(n);
      expect(digits, `length ${n}`).toMatch(new RegExp(`^[0-9]{${n}}$`));
      expect(luhnValid(digits), digits).toBe(true);
    }
    expect(luhnDigits(0)).toBe("");
    expect(luhnDigits(1)).toBe("0");
    const card = placeholder(SensitiveClass.creditCard, 16);
    expect(card).toHaveLength(16);
    expect(luhnValid(card)).toBe(true);
  });

  it("gives an e-mail address from 11 characters on, x's below", () => {
    expect(placeholder(SensitiveClass.email, 11)).toBe("x@x.invalid");
    expect(placeholder(SensitiveClass.email, 16)).toBe("xxxxxx@x.invalid");
    expect(placeholder(SensitiveClass.email, 10)).toBe("x".repeat(10));
  });

  it("gives x's for a password or a declared field, of the value's length", () => {
    expect(placeholder(SensitiveClass.password, 7)).toBe("xxxxxxx");
    expect(placeholder(SensitiveClass.declared, 3.9)).toBe("xxx");
    expect(placeholder(SensitiveClass.declared, -2)).toBe("");
  });
});

describe("maskEventProps (an input event's properties at a sensitive target)", () => {
  it("masks a printable key per UTF-16 code unit, and its code", () => {
    expect(maskEventProps({ key: "a", code: "KeyA", repeat: false })).toEqual({
      key: "*",
      code: "Masked",
      repeat: false,
    });
    // One code point, two UTF-16 code units.
    expect(maskEventProps({ key: "😀", code: "" })).toEqual({
      key: "**",
      code: "Masked",
    });
  });

  it("masks the code of a key that stands for typed text, keeping its name", () => {
    for (const key of ["Process", "Dead", "Unidentified"]) {
      expect(maskEventProps({ key, code: "KeyQ" })).toEqual({
        key,
        code: "Masked",
      });
    }
  });

  it("keeps other named keys and modifiers", () => {
    const props = { key: "Enter", code: "Enter", shiftKey: true };
    expect(maskEventProps(props)).toEqual(props);
  });

  it("masks an input event's data per code unit, keeping its inputType", () => {
    expect(maskEventProps({ data: "héllo", inputType: "insertText" })).toEqual({
      data: "*****",
      inputType: "insertText",
    });
  });
});

describe("canonicalOutput (a declassifier's output, a mark's data)", () => {
  it("sorts object keys at every depth", () => {
    expect(canonicalOutput({ b: 1, a: { d: [2, { z: 0, y: 1 }], c: 3 } })).toBe(
      '{"a":{"c":3,"d":[2,{"y":1,"z":0}]},"b":1}',
    );
  });

  it("refuses non-finite numbers", () => {
    expect(canonicalOutput(Number.NaN)).toBeUndefined();
    expect(canonicalOutput({ x: Number.POSITIVE_INFINITY })).toBeUndefined();
  });

  it("refuses what is not plain JSON data", () => {
    expect(canonicalOutput(new Date(0))).toBeUndefined();
    expect(canonicalOutput(new Map([["a", 1]]))).toBeUndefined();
    expect(canonicalOutput({ f: () => 1 })).toBeUndefined();
    expect(canonicalOutput(10n)).toBeUndefined();
    expect(canonicalOutput(undefined)).toBeUndefined();
    expect(canonicalOutput(Symbol("s"))).toBeUndefined();
    expect(canonicalOutput(Object.create(null))).toBe("{}");
  });

  it("takes an object reached twice, refuses one that contains itself", () => {
    const shared = { a: 1 };
    expect(canonicalOutput([shared, { again: shared }])).toBe(
      '[{"a":1},{"again":{"a":1}}]',
    );
    const cyclic: { self?: unknown } = {};
    cyclic.self = cyclic;
    expect(canonicalOutput(cyclic)).toBeUndefined();
  });
});
