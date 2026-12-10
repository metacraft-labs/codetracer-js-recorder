// The fixture page's copy of the error reporter and the recent-execution
// ring: the shipped modules, bundled by tests/browser/recent-execution.test.ts
// into one classic script that exposes them as `CtRing`, as a site's bundler
// would bundle the package.
import { installErrorReporter } from "../../../../packages/runtime-browser/src/error-report.js";
import { installRecentExecutionRing } from "../../../../packages/runtime-browser/src/recent-execution.js";

(globalThis as unknown as { CtRing: unknown }).CtRing = {
  installErrorReporter,
  installRecentExecutionRing,
};
