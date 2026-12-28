# Releasing the recorder on npm

A release is seven packages: `@codetracer/cli`, the five internal packages it
needs, and the native addon for Linux x86_64. `.github/workflows/publish-npm.yml`
builds, checks and *stages* them; a person publishes them on npm with a second
factor ([staged publishing](https://docs.npmjs.com/staged-publishing)). A
published version can never be replaced.

## Once

- The `@codetracer` organisation on npm is ours. Each person who approves has
  two-factor authentication switched on there for *authorization and writes*,
  so for publishing too, not only for signing in.
- The repository's `npm` environment has required reviewers and one tag rule,
  `v*`, and no branch rule. The workflow refuses to go on otherwise.

## The first release

This is how the first release goes. From the second one on there is no npm
token: see [below](#from-the-second-release-on).

1. Raise the version with `just bump-version`, write the date into
   `packages/cli/CHANGELOG.md`, and name the released CodeTracer that opens the
   recordings in `OPENED_BY_CODETRACER` (`scripts/npm-package.mjs`).
2. Make an npm token. All of this holds for it, each point in addition to the
   others:
   - it is made for this day and expires tomorrow;
   - it may read and write the `@codetracer` scope and nothing else;
   - it is made **without** "bypass 2FA", so that it can stage but not publish;
   - it is stored as `NPM_TOKEN` in the `npm` environment and nowhere else;
   - it is deleted afterwards (step 5).
3. Push the tag `v<version>`. Compare the digest of `SHA256SUMS` in the build
   job's summary with the one the approval is asked for, then approve the run.
4. The last job's summary lists the seven packages in order with their sha512
   and sha1. On npmjs.com open *Staged Packages* and, in that order, compare
   name, version and checksum (`npm stage download <id>` gets the file itself)
   and approve. The recorder is the last, so it is never public without what it
   needs.
5. Delete the token on npm and the secret in the environment.
6. On each of the seven packages set *Publishing access* to require two-factor
   authentication and disallow tokens.
7. Try it on a clean machine: `npm install -g @codetracer/cli`, then record a
   small program.

A package that is new to npm gets a public placeholder version `0.0.0-stage`
when it is first staged. It holds nothing of ours and is not a release.

## From the second release on

Step 6 has closed the packages to tokens, so a new token would not work, and
none is made. The workflow then signs in by
[trusted publishing](https://docs.npmjs.com/trusted-publishers): npm trusts
this repository's `publish-npm.yml` in the `npm` environment, for staging only.
Set that up in the settings of each of the seven packages on the day of the
release: npm drops a new one that is not used within two days.
Steps 1, 3, 4 and 7 stay as they are: a person still approves each package with
a second factor.

**This is not built yet.** `scripts/npm-stage.mjs` needs `NODE_AUTH_TOKEN`
today, and npm's trusted sign-in cannot list what is staged, which a second run
asks. Both must be solved, and reviewed, before the second release.

## When it stops

Run the workflow again from the same tag: what is staged or published with the
same contents is left alone. The run stops, and changes nothing, when

- a version is staged with other contents: reject it (`npm stage reject <id>`)
  or raise the version;
- a version is published with other contents: raise the version;
- npm does not say clearly whether a version is staged: look at *Staged Packages* on
  npmjs.com, then run it again.
