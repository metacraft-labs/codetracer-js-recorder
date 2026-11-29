/**
 * A strict expected-failure marker for Vitest.
 *
 * `it.fails` is not strict enough for a known defect: it turns any thrown
 * error green, so a broken fixture (a `TypeError`, a failed setup `expect`)
 * would be counted as the defect. This marker keeps the two apart:
 *
 * - Ordinary `expect`s in the test body, outside `expectedFailure`, are the
 *   fixture. They fail the test as usual.
 * - `expectedFailure(property, body)` runs `body`, which holds the assertion
 *   the fix must satisfy, unchanged and un-inverted.
 *   - The assertion fails (an `AssertionError`): the defect is still present.
 *     The test stays green and prints `[DEFECT STILL PRESENT] <property>`
 *     with the assertion's message.
 *   - The assertion holds: the test FAILS with `UNEXPECTED PASS`. Remove the
 *     `expectedFailure` wrapper, keep the assertion, and the test becomes the
 *     regression test of the fix.
 *   - `body` throws anything that is not an assertion failure: the test fails
 *     with that error, because a crash is not the defect.
 *
 * Name such tests `EXPECTED FAILURE: <property>` so a run's output lists
 * them.
 */
export function expectedFailure(property: string, body: () => void): void {
  try {
    body();
  } catch (error) {
    if (error instanceof Error && error.name === "AssertionError") {
      console.log(
        `[DEFECT STILL PRESENT] ${property}\n  ${error.message.split("\n").join("\n  ")}`,
      );
      return;
    }
    throw error;
  }
  throw new Error(
    `UNEXPECTED PASS: ${property}: every assertion of the expected failure ` +
      "holds. The defect looks fixed: remove the expectedFailure wrapper and " +
      "keep the assertion as the regression test.",
  );
}
