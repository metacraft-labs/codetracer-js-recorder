# Releasing the recorder on npm

A release is seven packages: `@codetracer/cli`, the five internal packages it
needs, and the native addon for Linux x86_64. `.github/workflows/publish-npm.yml`
builds, checks and *stages* them; a person publishes them on npm with a second
factor ([staged publishing](https://docs.npmjs.com/staged-publishing)). A
published version can never be replaced.

## Once

- The `@codetracer` organisation on npm is ours, and each person who approves
  has two-factor authentication switched on there.
- The repository's `npm` environment has required reviewers and one tag rule,
  `v*`, and no branch rule. The workflow refuses to go on otherwise.

## Each release

1. Raise the version with `just bump-version`, write the date into
   `packages/cli/CHANGELOG.md`, and name the released CodeTracer that opens the
   recordings in `OPENED_BY_CODETRACER` (`scripts/npm-package.mjs`).
2. Make an npm token for this day: a granular token that expires tomorrow, read
   and write for the `@codetracer` scope only, **without** "bypass 2FA". Such a
   token can stage but not publish. Store it as `NPM_TOKEN` in the `npm`
   environment, nowhere else.
3. Push the tag `v<version>`. Compare the digest of `SHA256SUMS` in the build
   job's summary with the one the approval is asked for, then approve the run.
4. The last job's summary lists the seven packages in order with their sha512
   and sha1. On npmjs.com open *Staged Packages* and, in that order, compare
   name, version and checksum (`npm stage download <id>` gets the file itself)
   and approve. The recorder is the last, so it is never public without what it
   needs.
5. Delete the token on npm and the secret in the environment.
6. After the first release only: on each of the seven packages set *Publishing
   access* to require two-factor authentication and disallow tokens.
7. Try it on a clean machine: `npm install -g @codetracer/cli`, then record a
   small program.

A package that is new to npm gets a public placeholder version `0.0.0-stage`
when it is first staged. It holds nothing of ours and is not a release.

## When it stops

Run the workflow again from the same tag: what is staged or published with the
same contents is left alone. The run stops, and changes nothing, when

- a version is staged with other contents: reject it (`npm stage reject <id>`)
  or raise the version;
- a version is published with other contents: raise the version;
- npm does not say whether a version is staged: look at *Staged Packages* on
  npmjs.com, then run it again.
