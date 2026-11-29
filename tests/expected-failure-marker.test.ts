import { describe, it, expect } from "vitest";
import { expectedFailure } from "./helpers/expected-failure";

// The marker's three outcomes. If any of these goes wrong, every expected
// failure in the suite is either vacuous or permanently red.
describe("expectedFailure marker", () => {
  it("is silent while the assertion still fails", () => {
    expect(() =>
      expectedFailure("one is two", () => {
        expect(1).toBe(2);
      }),
    ).not.toThrow();
  });

  it("fails with UNEXPECTED PASS once the assertion holds", () => {
    expect(() =>
      expectedFailure("one is one", () => {
        expect(1).toBe(1);
      }),
    ).toThrow(/^UNEXPECTED PASS: one is one/);
  });

  it("does not take a crash for the defect", () => {
    expect(() =>
      expectedFailure("a crash", () => {
        throw new TypeError("not an assertion");
      }),
    ).toThrow(TypeError);
  });
});
