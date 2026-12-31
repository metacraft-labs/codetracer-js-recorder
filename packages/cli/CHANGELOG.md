# Changelog

All notable changes to `@codetracer/cli`, the CodeTracer recorder for
JavaScript and TypeScript. Versions follow [Semantic Versioning](https://semver.org);
before 1.0.0 a minor version may change commands or options.

## 0.1.0 - unreleased

First release on npm.

- `record` runs a JavaScript or TypeScript program under Node.js and writes a
  CodeTracer recording (`.ct`): steps, calls with arguments and return values,
  local variables, and the program's output.
- `instrument` writes the instrumented sources without running them.
- `--include` and `--exclude` choose the source files to record; the
  `CODETRACER_JS_RECORDER_*` environment variables do the same for every run.
- `boundary-shim` and `bundle-manifest` prepare a built web page for browser
  recording, and `read-spans` prints the web requests in a recording.
- Needs Node.js 22.18 or newer.
- Its recordings open in CodeTracer versions newer than 26.10.1.
- The native part is a package of its own per platform. Available: Linux
  x86_64 (glibc 2.34 or newer).
