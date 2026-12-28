/**
 * The Node versions the recorder records with.
 *
 * A TypeScript program's instrumented sources keep their types, which Node
 * strips by default from 22.18 on, and in the 23 line from 23.6 on
 * (https://nodejs.org/docs/latest-v22.x/api/typescript.html). The npm packages
 * declare the same minimum (scripts/npm-package.mjs), but npm only warns.
 */

/** The supported versions, in the words the README uses. */
export const NODE_VERSIONS = "Node.js 22.18 or newer";

/** Why `version` cannot record, in one sentence; undefined when it can. */
export function nodeVersionProblem(
  version: string = process.version,
): string | undefined {
  const [major, minor] = version.replace(/^v/, "").split(".").map(Number);
  const supported =
    major > 23 || (major === 23 && minor >= 6) || (major === 22 && minor >= 18);
  if (supported) return undefined;
  return (
    `codetracer-js-recorder needs ${NODE_VERSIONS}, ` +
    `but this is Node.js ${version.replace(/^v/, "")}.`
  );
}
