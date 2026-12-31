# @codetracer/cli

The CodeTracer recorder for JavaScript and TypeScript. It runs a Node.js
program and records its whole execution: every step, call, variable value and
line of output. Open the recording in [CodeTracer](https://codetracer.com) and
step through it forwards and backwards.

## Install

```bash
npm install -g @codetracer/cli
```

This puts the command `codetracer-js-recorder` on your `PATH`, where
CodeTracer's `ct record` finds it. It needs a CodeTracer newer than 26.10.1:
that version and older ones cannot open its recordings.

Recording needs Node.js 22.18 or newer. `ct record` on Linux brings its own, so
with CodeTracer an older one is enough to install the recorder.

The recorder has a native part. This
version has a build for Linux on x86_64 with glibc 2.34 or newer, for example
Ubuntu 22.04 and later.

## Use

```bash
# With CodeTracer installed
ct record hello.js

# On its own: writes ./ct-traces/trace-1/
codetracer-js-recorder record hello.js

# A directory (its index.js), another output directory, program arguments
codetracer-js-recorder record ./src --out-dir ./traces -- --port 3000
```

`codetracer-js-recorder --help` lists every command and option.

A recording holds the values your program worked with, and a copy of its
source files. Treat it as you treat the program's data.

## Licence

Apache-2.0. The licences of the software compiled into the native part are in
`THIRD-PARTY-NOTICES.txt` of the `@codetracer/recorder-native-*` package.
