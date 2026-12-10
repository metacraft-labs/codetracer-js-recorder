/**
 * The conformance suite's fixture contract and its own builds, without a
 * browser (`packages/boundary-conformance`: `src/fixtures.ts`,
 * `src/sensitive-logic.ts`, `src/pages.ts`, `src/builds.ts`; CodeTracer's
 * JS-Boundary-Recording specification §9.9, §11.3): the lookup of a
 * fixture by name, the pure functions the sensitive fixtures' declassifiers
 * compute, how the two suite builds declare a field's sensitivity, and the
 * builds' refusal to write into a directory that holds anything.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "vitest";

import {
  buildGenericFixtures,
  buildReferenceFixtures,
  characterClasses,
  DEFAULT_SECRETS,
  emailKind,
  FIXTURES,
  fixtureNamed,
} from "../../packages/boundary-conformance/src/index.js";
import {
  bodyMarkup,
  PAGE_FIXTURES,
} from "../../packages/boundary-conformance/src/pages.js";

const tmpDirs: string[] = [];

afterAll(() => {
  for (const d of tmpDirs) fs.rmSync(d, { recursive: true, force: true });
});

describe("fixtureNamed", () => {
  it("finds every fixture by its name", () => {
    for (const f of FIXTURES) expect(fixtureNamed(f.name)).toBe(f);
  });

  it("refuses a name no fixture has, listing the fixtures", () => {
    // fx-named: an unknown name must not come back as undefined.
    expect(() => fixtureNamed("no-such-fixture")).toThrow(
      `no fixture named "no-such-fixture"; the fixtures are ${FIXTURES.map((f) => f.name).join(", ")}`,
    );
  });
});

describe("the sensitive fixtures' declassifier functions", () => {
  it.each([
    ["", 0],
    ["abc", 1],
    ["ABC", 1],
    ["0", 1],
    ["9", 1],
    ["@", 1],
    ["abc123", 2],
    ["a0", 2],
    ["A0", 2],
    ["a-", 2],
    ["Ab3", 3],
    ["Ab3@ex.com", 4],
    ["é", 1],
  ])("characterClasses(%j) is %i", (s, n) => {
    // sl-other: a digit is not "other"; sl-digit: 0 is a digit.
    expect(characterClasses(s)).toBe(n);
  });

  it.each([
    ["ab3@ex.com", "valid"],
    ["Ab3@ex.com", "valid-mixed-case"],
    ["a@b.c", "valid"],
    ["a.b@c.d.e", "valid"],
    ["a@b", "invalid"],
    ["a@b.", "invalid"],
    ["@b.c", "invalid"],
    ["not an@ex.com", "invalid"],
    ["@a@ex.com", "invalid"],
    ["a@b.c ", "invalid"],
    ["a@@b.c", "invalid"],
    ["", "invalid"],
  ])("emailKind(%j) is %s", (s, kind) => {
    // sl-tld: no dot after the @; sl-anchor: anything before the local
    // part; sl-mixed: an uppercase letter.
    expect(emailKind(s)).toBe(kind);
  });

  it("answer differently for the two default secrets, which the page shows alike", () => {
    // §11.3.6: the non-interference leg is vacuous unless each sensitive
    // fixture's declassifier tells the two secrets apart.
    const [a, b] = DEFAULT_SECRETS;
    expect(a.length).toBe(b.length);
    expect([emailKind(a), emailKind(b)]).toEqual(["valid-mixed-case", "valid"]);
    expect([characterClasses(a), characterClasses(b)]).toEqual([4, 3]);
  });
});

describe("the suite builds' page markup", () => {
  it("covers every fixture", () => {
    expect([...PAGE_FIXTURES].sort()).toEqual(
      FIXTURES.map((f) => f.name).sort(),
    );
  });

  it("declares public fields in the generic build's markup only", () => {
    // pg-declare: the reference framework declares through its own API,
    // so its markup carries no level-0 declaration (§11.3.1).
    for (const name of [
      "text-input",
      "password-form",
      "sensitive-login",
      "sensitive-email",
      "sensitive-pin",
    ]) {
      expect(bodyMarkup(name, { iids: false }), name).toContain(
        " data-ct-public",
      );
    }
    expect(bodyMarkup("sensitive-pin", { iids: false })).toContain(
      " data-ct-sensitive",
    );
    for (const name of PAGE_FIXTURES) {
      const markup = bodyMarkup(name, { iids: true });
      expect(markup, name).not.toMatch(/data-ct-(public|sensitive)/);
      expect(markup, name).toContain(`data-iid="${name}/`);
    }
  });

  it("names the same elements in both builds", () => {
    const fxNames = (markup: string) =>
      [...markup.matchAll(/data-fx="([^"]+)"/g)].map((m) => m[1]);
    for (const name of PAGE_FIXTURES) {
      const generic = bodyMarkup(name, { iids: false });
      expect(generic, name).not.toContain("data-iid");
      expect(fxNames(bodyMarkup(name, { iids: true })), name).toEqual(
        fxNames(generic),
      );
    }
  });

  it("refuses a fixture it has no page for", () => {
    expect(() => bodyMarkup("no-such-fixture", { iids: false })).toThrow(
      "no page for fixture no-such-fixture",
    );
  });
});

describe("the suite builds' output directory", () => {
  it("must be empty, and is left as it was when it is not", async () => {
    // bd-prepare: a build must not write among files it did not make.
    const dir = fs.mkdtempSync(
      path.join(os.tmpdir(), "ct-conformance-nonempty-"),
    );
    tmpDirs.push(dir);
    fs.writeFileSync(path.join(dir, "keep.txt"), "kept");
    await expect(buildGenericFixtures(dir)).rejects.toThrow(
      `${dir} is not empty`,
    );
    await expect(buildReferenceFixtures(dir)).rejects.toThrow(
      `${dir} is not empty`,
    );
    expect(fs.readdirSync(dir)).toEqual(["keep.txt"]);
    expect(fs.readFileSync(path.join(dir, "keep.txt"), "utf-8")).toBe("kept");
  }, 120_000);
});
