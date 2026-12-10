/**
 * The scrubbing rules of `packages/runtime-browser/src/scrub.ts`, the pure
 * string functions the boundary recorder (before a frame is encoded), the
 * replay runner (matching a replayed URL against the scrubbed one it
 * recorded) and the browser error reporter all apply: the site's scrub
 * lists, the credential shape of a query value, the scrubbing of a URL's
 * query and fragment, the wildcard match of a scrubbed URL, the removal of
 * credential headers and the templating of an error message.
 *
 * Each case pins a limit or a rule the module documents, at its edge (the
 * longest name a list keeps, the shortest token that is a credential, the
 * entropy a token needs), so that moving an edge by one fails here, not
 * only in a recording whose inputs happen to sit near it.
 *
 * No mocks: the functions take and return strings.
 */

import { describe, expect, it } from "vitest";

import {
  CREDENTIAL_HEADERS,
  NO_SCRUB_LISTS,
  SCRUBBED,
  type ScrubLists,
  addsToScrubLists,
  credentialShaped,
  joinScrubLists,
  readScrubList,
  resolveLoggedUrl,
  scrubHeaders,
  scrubUrl,
  templateErrorMessage,
  urlMatches,
} from "../../packages/runtime-browser/src/scrub.js";

/** A random-looking 24-character token: letters and digits, all distinct. */
const TOKEN24 = "Zk3q9XbT2mWv7LpR4sYd8NcH";
/** The shortest JSON Web Token shape: header `eyJ…`, payload, signature. */
const SHORT_JWT = "eyJ0.e30.x";

const lists = (queryKeys: string[], headers: string[] = []): ScrubLists => ({
  headers,
  queryKeys,
});

describe("readScrubList (a site list from the ingest's config answer)", () => {
  it("trims and lowercases each name, dropping empty ones and duplicates", () => {
    expect(
      readScrubList(["  Session_Token ", "X-Debug", "", "   ", "x-debug"]),
    ).toEqual(["session_token", "x-debug"]);
  });

  it("ignores what is not an array of strings", () => {
    expect(readScrubList(undefined)).toEqual([]);
    expect(readScrubList("token")).toEqual([]);
    expect(readScrubList({ 0: "token" })).toEqual([]);
    expect(readScrubList([1, null, { a: 1 }, "token"])).toEqual(["token"]);
  });

  it("keeps a name of 256 characters and drops a longer one", () => {
    const longest = "k".repeat(256);
    expect(readScrubList([longest, "x".repeat(257)])).toEqual([longest]);
  });

  it("keeps at most 256 names, the first ones", () => {
    const names = Array.from({ length: 300 }, (_, i) => `key${i}`);
    expect(readScrubList(names)).toEqual(names.slice(0, 256));
  });
});

describe("joinScrubLists / addsToScrubLists", () => {
  const a = lists(["token"], ["x-a"]);

  it("joins two sets of lists without repeating a name", () => {
    expect(joinScrubLists(a, lists(["token", "code"], ["x-b"]))).toEqual({
      headers: ["x-a", "x-b"],
      queryKeys: ["token", "code"],
    });
  });

  it("tells whether the second set lists a header or a query key the first does not", () => {
    expect(addsToScrubLists(a, a)).toBe(false);
    expect(addsToScrubLists(a, NO_SCRUB_LISTS)).toBe(false);
    expect(addsToScrubLists(a, lists([], ["x-b"]))).toBe(true);
    expect(addsToScrubLists(a, lists(["code"], ["x-a"]))).toBe(true);
  });
});

describe("credentialShaped (a query value that looks like a credential)", () => {
  it("takes any JSON Web Token, however short", () => {
    expect(credentialShaped(SHORT_JWT)).toBe(true);
  });

  it("takes a high-entropy token of 24 characters, not one of 23", () => {
    expect(credentialShaped(TOKEN24)).toBe(true);
    expect(credentialShaped(TOKEN24.slice(0, 23))).toBe(false);
  });

  it("takes a token of exactly 3 bits of entropy per character, not less", () => {
    // Eight characters, each three times: exactly log2(8) = 3 bits.
    expect(credentialShaped("abcd1234abcd1234abcd1234")).toBe(true);
    // Two characters: 1 bit.
    expect(credentialShaped("aaaa1111aaaa1111aaaa1111")).toBe(false);
  });

  it("needs both letters and digits", () => {
    expect(credentialShaped("QwErTyUiOpAsDfGhJkLzXcVbNm")).toBe(false);
    expect(credentialShaped("31415926535897932384626433")).toBe(false);
  });

  it("refuses what is not made of token characters", () => {
    expect(credentialShaped(`${TOKEN24} ${TOKEN24}`)).toBe(false);
  });
});

describe("scrubUrl", () => {
  it("scrubs a listed query key whatever its case, leaving the rest as written", () => {
    expect(
      scrubUrl("HTTPS://A.test/p?Session=abc&lang=en#top", lists(["session"])),
    ).toBe(`HTTPS://A.test/p?Session=${SCRUBBED}&lang=en#top`);
  });

  it("decodes a value before testing its shape", () => {
    // `%2E` is a dot: decoded, the value is a JSON Web Token.
    expect(scrubUrl("https://a.test/cb?code=eyJ0%2Ee30%2Ex&n=1")).toBe(
      `https://a.test/cb?code=${SCRUBBED}&n=1`,
    );
  });

  it("scrubs a fragment written as key=value pairs (an implicit grant)", () => {
    expect(scrubUrl(`https://a.test/#access_token=${TOKEN24}&state=xyz`)).toBe(
      `https://a.test/#access_token=${SCRUBBED}&state=xyz`,
    );
    expect(scrubUrl("https://a.test/p#state=xyz", lists(["state"]))).toBe(
      `https://a.test/p#state=${SCRUBBED}`,
    );
  });

  it("leaves a URL with nothing to scrub byte-identical", () => {
    for (const url of [
      "",
      "https://a.test/p",
      "https://a.test/p?q=hello%20world&page=2",
      "https://a.test/p#section-2",
    ]) {
      expect(scrubUrl(url, lists(["token"]))).toBe(url);
    }
  });

  it("is idempotent", () => {
    const once = scrubUrl(
      `https://a.test/p?token=${TOKEN24}`,
      lists(["token"]),
    );
    expect(scrubUrl(once, lists(["token"]))).toBe(once);
  });
});

describe("urlMatches (a replayed URL against the scrubbed one recorded)", () => {
  const recorded = `https://a.test/p?t=${SCRUBBED}&x=1#f=${SCRUBBED}`;

  it("matches any value under a scrubbed key, and only there", () => {
    expect(urlMatches(recorded, "https://a.test/p?t=SECRET&x=1#f=v")).toBe(
      true,
    );
    expect(urlMatches(recorded, "https://a.test/p?t=SECRET&x=2#f=v")).toBe(
      false,
    );
    expect(urlMatches(recorded, "https://b.test/p?t=SECRET&x=1#f=v")).toBe(
      false,
    );
  });

  it("refuses a URL with more or fewer pairs", () => {
    expect(
      urlMatches(
        `https://a.test/p?t=${SCRUBBED}`,
        "https://a.test/p?t=SECRET&extra=1",
      ),
    ).toBe(false);
    expect(
      urlMatches(`https://a.test/p?t=${SCRUBBED}&x=1`, "https://a.test/p?t=1"),
    ).toBe(false);
  });

  it("refuses a different key that starts with the scrubbed one", () => {
    expect(
      urlMatches(`https://a.test/p?ab=${SCRUBBED}`, "https://a.test/p?abc=1"),
    ).toBe(false);
  });

  it("needs the same text where nothing was scrubbed", () => {
    expect(urlMatches("https://a.test/p?x=1", "https://a.test/p?x=1")).toBe(
      true,
    );
    expect(urlMatches("https://a.test/p?x=1", "https://a.test/p?x=2")).toBe(
      false,
    );
  });
});

describe("resolveLoggedUrl", () => {
  it("prefers the log's exact spelling over a scrubbed match", () => {
    const logged = [`https://a.test/p?t=${SCRUBBED}`, "https://a.test/p?t=1"];
    expect(resolveLoggedUrl(logged, "https://a.test/p?t=1")).toBe(
      "https://a.test/p?t=1",
    );
  });

  it("gives the scrubbed spelling a URL matches, else the URL itself", () => {
    const logged = ["https://a.test/a", `https://a.test/p?t=${SCRUBBED}`];
    expect(resolveLoggedUrl(logged, "https://a.test/p?t=9")).toBe(
      `https://a.test/p?t=${SCRUBBED}`,
    );
    expect(resolveLoggedUrl(logged, "https://a.test/q")).toBe(
      "https://a.test/q",
    );
  });
});

describe("scrubHeaders (NetResponse.headers)", () => {
  it("removes the credential headers, every Proxy-* header and the listed ones, in any case", () => {
    const json = JSON.stringify([
      ["Content-Type", "text/html"],
      ["Set-Cookie", "sid=1"],
      ["AUTHORIZATION", "Bearer x"],
      ["cookie", "a=b"],
      ["Proxy-Authorization", "Basic eA=="],
      ["proxy-authenticate", "Basic"],
      ["X-Request-Id", "r1"],
      ["X-Debug", "on"],
    ]);
    expect(JSON.parse(scrubHeaders(json, lists([], ["x-debug"])))).toEqual([
      ["Content-Type", "text/html"],
      ["X-Request-Id", "r1"],
    ]);
    expect(CREDENTIAL_HEADERS).toEqual([
      "authorization",
      "cookie",
      "set-cookie",
    ]);
  });

  it("replaces what is not an array of pairs by []", () => {
    expect(scrubHeaders('{"authorization":"Bearer x"}')).toBe("[]");
    expect(scrubHeaders('"authorization"')).toBe("[]");
    expect(scrubHeaders("not json")).toBe("[]");
  });

  it("returns headers with nothing to remove as they were written", () => {
    const json = '[["content-type", "text/html"]]';
    expect(scrubHeaders(json)).toBe(json);
  });
});

describe("templateErrorMessage", () => {
  it("replaces each kind of value by its placeholder", () => {
    expect(
      templateErrorMessage(
        "GET https://api.test/v1?k=1 failed for a.user@mail.test with 503",
      ),
    ).toBe("GET <url> failed for <email> with <num>");
    expect(
      templateErrorMessage(
        "request 123e4567-e89b-12d3-a456-426614174000 failed",
      ),
    ).toBe("request <uuid> failed");
    expect(
      templateErrorMessage('cannot read "secret.txt" at /srv/app/x.js'),
    ).toBe("cannot read <str> at <path>");
    expect(templateErrorMessage(`token ${TOKEN24} expired`)).toBe(
      "token <token> expired",
    );
    expect(templateErrorMessage("bad pointer 0xdeadbeef")).toBe(
      "bad pointer <hex>",
    );
  });

  it("keeps a secret-named key and its separator, never the value", () => {
    expect(
      templateErrorMessage("login failed: password=hunter2 for user"),
    ).toBe("login failed: password=<secret> for user");
    expect(
      templateErrorMessage("header Authorization: Bearer abc.def-123"),
    ).toBe("header Authorization: <secret>");
  });

  it("collapses whitespace runs to one space and trims", () => {
    expect(templateErrorMessage("  first\n\n  second\tthird  ")).toBe(
      "first second third",
    );
  });

  it("reads at most the first 4096 characters", () => {
    const url = "https://a.test/" + "x".repeat(5000);
    expect(templateErrorMessage(`${url} visible`)).toBe("<url>");
  });

  it("cuts the template at 1024 characters", () => {
    const t = templateErrorMessage("word ".repeat(300));
    expect(t).toHaveLength(1024);
    expect(t.startsWith("word word")).toBe(true);
  });
});
