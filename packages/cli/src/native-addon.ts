/**
 * Where the recorder's native addon is.
 *
 * Installed from npm, the addon is a package of its own per platform,
 * `@codetracer/recorder-native-<os>-<cpu>`, an optional dependency of this
 * one, so npm installs only the matching build. In a checkout (and in the
 * Nix package, which keeps the checkout's layout) it is what
 * `just build-native` writes to `crates/recorder_native/`.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { createRequire } from "node:module";

const _require = createRequire(__filename);

/** The npm package that holds the addon for `platform` and `arch`. */
export function nativePackageName(
  platform: string = process.platform,
  arch: string = process.arch,
): string {
  return `@codetracer/recorder-native-${platform}-${arch}`;
}

/** The addon a checkout builds, relative to `packages/cli/dist` or `src`. */
const CHECKOUT_ADDON = path.resolve(
  __dirname,
  "..",
  "..",
  "..",
  "crates",
  "recorder_native",
  "index.node",
);

/** Absolute path of the native addon. Throws, saying what to do, without one. */
export function addonPath(): string {
  const name = nativePackageName();
  try {
    return _require.resolve(name);
  } catch {
    // Not installed: a checkout, or a platform without a build.
  }
  if (fs.existsSync(CHECKOUT_ADDON)) return CHECKOUT_ADDON;
  throw new Error(
    `native addon not found: the package ${name} is not installed and ` +
      `'${CHECKOUT_ADDON}' does not exist. Installed from npm: this platform ` +
      `may have no build, or optional dependencies were left out ` +
      `(npm's --omit=optional). In a checkout: run 'just build-native' first.`,
  );
}
