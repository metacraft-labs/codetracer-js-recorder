/**
 * Capturing a value must not change what the program does.
 *
 * The encoder reads an object's own properties as property descriptors: a
 * data property is recorded by its value, and an accessor property is recorded
 * without its getter being called. Calling a getter during capture runs
 * program code the program never ran, so a getter with a side effect (a
 * counter, a lazy initialiser, a proxy trap) makes the recorded run differ
 * from the unrecorded one.
 *
 * `it.fails` marks the getter test as a strict expected failure: it passes
 * while the encoder still calls the getter, and vitest fails it ("Expect test
 * to fail") once the encoder stops. When that happens, drop `.fails`.
 */
import { describe, it, expect } from "vitest";

import { encodeValue } from "@codetracer/runtime";

describe("value capture runs no program code", () => {
  it("control: a data property is captured by its value", () => {
    const encoded = encodeValue({ counted: 42 });
    expect(encoded.typeKind).toBe("Struct");
    expect(JSON.stringify(encoded)).toContain("42");
  });

  it.fails("capturing an object does not call its getter", () => {
    let calls = 0;
    const obj = {
      get counted(): number {
        calls += 1;
        return 42;
      },
    };
    encodeValue(obj);
    expect(calls, "the encoder called the getter while capturing").toBe(0);
  });
});
