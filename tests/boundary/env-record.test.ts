/**
 * The `Env` record that starts every session the generic boundary shim
 * records (`readEnvironment` in `packages/boundary-shim/src/browser/install.ts`):
 * what the visitor's browser was set to, which the replay runner sets its
 * browser context to (`viewport`, `deviceScaleFactor`, `locale`,
 * `timezoneId`, `colorScheme`, `reducedMotion`), the page's whole URL, which
 * replay loads it at, the browser's major version, which replay compares its
 * own with, and where the visit came from, by origin only: the referrer's
 * path and query can name what the visitor searched for or read, and the
 * boundary log is uploaded.
 *
 * No mocks: a fixture page recorded in real headless Chromium with the shim
 * installed by the shipped CLI step (`record-replay.ts`); what the browser is
 * set to is emulated through the DevTools protocol's `Emulation` domain
 * (https://chromedevtools.github.io/devtools-protocol/tot/Emulation/:
 * `setEmulatedMedia`, `setDeviceMetricsOverride`, `setTimezoneOverride`,
 * `setUserAgentOverride`).
 */

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type {
  BoundaryRecord,
  RecordOf,
} from "../../packages/boundary-format/src/index.js";

import { type RecordReplay, startRecordReplay } from "./record-replay.js";

const TIMEOUT = 120_000;

let rr: RecordReplay;

beforeAll(async () => {
  rr = await startRecordReplay();
}, TIMEOUT);

afterAll(async () => {
  await rr?.close();
});

function envOf(records: BoundaryRecord[]): RecordOf<"Env"> {
  const env = records.find((r): r is RecordOf<"Env"> => r.record === "Env");
  expect(env).toBeDefined();
  return env!;
}

describe("the shim's Env record", () => {
  it(
    "carries the visitor's colour scheme and motion preference",
    async () => {
      const cases = [
        {
          scheme: "dark",
          motion: "reduce",
          color_scheme: 2,
          reduced_motion: 1,
        },
        {
          scheme: "light",
          motion: "no-preference",
          color_scheme: 1,
          reduced_motion: 0,
        },
      ];
      for (const c of cases) {
        const { records } = await rr.recordPage(
          "declarations.html",
          async (page) => {
            await page.click("#finish");
          },
          async (page, context) => {
            const cdp = await context.newCDPSession(page);
            await cdp.send("Emulation.setEmulatedMedia", {
              features: [
                { name: "prefers-color-scheme", value: c.scheme },
                { name: "prefers-reduced-motion", value: c.motion },
              ],
            });
          },
        );
        const env = envOf(records);
        expect(env.color_scheme, c.scheme).toBe(c.color_scheme);
        expect(env.reduced_motion, c.motion).toBe(c.reduced_motion);
      }
    },
    TIMEOUT,
  );

  it(
    "carries the viewport, pixel ratio, language and time zone",
    async () => {
      // What the replay runner sets its browser context to (`viewport`,
      // `deviceScaleFactor`, `locale`, `timezoneId`), emulated here through
      // the DevTools protocol: none is the browser's default.
      const { records } = await rr.recordPage(
        "declarations.html",
        async (page) => {
          await page.click("#finish");
        },
        async (page, context) => {
          const userAgent = await page.evaluate(() => navigator.userAgent);
          const cdp = await context.newCDPSession(page);
          await cdp.send("Emulation.setDeviceMetricsOverride", {
            width: 801,
            height: 603,
            deviceScaleFactor: 2,
            mobile: false,
          });
          await cdp.send("Emulation.setTimezoneOverride", {
            timezoneId: "Asia/Tokyo",
          });
          await cdp.send("Emulation.setUserAgentOverride", {
            userAgent,
            acceptLanguage: "de-DE",
          });
        },
      );
      const env = envOf(records);
      expect(env.viewport_w).toBe(801);
      expect(env.viewport_h).toBe(603);
      expect(env.dpr).toBe(2);
      expect(env.locale).toBe("de-DE");
      expect(env.tz).toBe("Asia/Tokyo");
    },
    TIMEOUT,
  );

  it(
    "carries the browser's major version and the whole URL",
    async () => {
      // The page's URL with its query and fragment, which the page reads
      // and replay loads it at; the major version replay compares its own
      // browser's with.
      const pagePath = "declarations.html?case=one#part";
      const { records } = await rr.recordPage(pagePath, async (page) => {
        await page.click("#finish");
      });
      const env = envOf(records);
      expect(env.url).toBe(`${rr.server.origin}/${pagePath}`);
      expect(env.ua_major).toBeGreaterThan(0);
      expect(env.ua_major).toBe(Number(rr.browser.version().split(".")[0]));
    },
    TIMEOUT,
  );

  it(
    "carries the referrer's origin, never its path or query",
    async () => {
      const referrer = "https://search.example/results/?q=private+words";
      const records = await rr.record("declarations.html", async (page) => {
        await page.goto(`${rr.server.origin}/declarations.html`, {
          referer: referrer,
        });
        await page.click("#finish");
      });
      expect(envOf(records).referrer_origin).toBe("https://search.example");
      // Vacuity guard: a visit with no referrer has none.
      const direct = await rr.record("declarations.html", async (page) => {
        await page.click("#finish");
      });
      expect(envOf(direct).referrer_origin).toBe("");
    },
    TIMEOUT,
  );
});
