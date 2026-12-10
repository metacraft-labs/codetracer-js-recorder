/**
 * The browser context a replay runs in (`packages/boundary-replay/src/runner.ts`):
 * the options made from the recording's `Env` (`contextOptionsOf`), and the
 * proxy bypass rules that keep the replay off the network (`proxyBypass`).
 *
 * The replayed page must see the environment the visitor's page saw
 * (viewport, device pixel ratio, locale, time zone, colour scheme, reduced
 * motion), and an `Env` that recorded no value for one must leave the
 * browser's default in place rather than ask for a nonsensical one. The
 * replay reaches no network: every connection the runner's routing does not
 * answer goes to a proxy that refuses it, loopback included, and only the
 * trace stream's own host and port bypass it.
 *
 * `replay-values.test.ts` replays real sessions in this context; these are
 * the mappings themselves, over `Env` values a recorded session in one
 * browser cannot vary. No browser.
 */

import { describe, expect, it } from "vitest";

import type { RecordOf } from "../../packages/boundary-format/src/index.js";
import {
  contextOptionsOf,
  proxyBypass,
} from "../../packages/boundary-replay/src/index.js";

const ENV: RecordOf<"Env"> = {
  record: "Env",
  ua: "Mozilla/5.0 (X11; Linux x86_64) Chrome/141.0.0.0",
  ua_major: 141,
  viewport_w: 1280,
  viewport_h: 720,
  dpr: 2,
  locale: "de-DE",
  tz: "Europe/Berlin",
  fonts_digest: "",
  color_scheme: 2,
  reduced_motion: 1,
  arms: "",
  url: "https://site.test/",
  referrer_origin: "",
  traceparent: "",
};

describe("the replay context's options", () => {
  it("are_the_recorded_environment", () => {
    expect(contextOptionsOf(ENV)).toEqual({
      serviceWorkers: "block",
      viewport: { width: 1280, height: 720 },
      deviceScaleFactor: 2,
      locale: "de-DE",
      timezoneId: "Europe/Berlin",
      colorScheme: "dark",
      reducedMotion: "reduce",
    });
  });

  it("map_the_colour_scheme_and_reduced_motion_as_recorded", () => {
    const scheme = (color_scheme: number) =>
      contextOptionsOf({ ...ENV, color_scheme }).colorScheme;
    expect(scheme(0)).toBe("no-preference");
    expect(scheme(1)).toBe("light");
    expect(scheme(2)).toBe("dark");
    const motion = (reduced_motion: number) =>
      contextOptionsOf({ ...ENV, reduced_motion }).reducedMotion;
    expect(motion(0)).toBe("no-preference");
    expect(motion(1)).toBe("reduce");
  });

  it("leave_the_browser_default_where_the_recording_has_no_value", () => {
    // A viewport needs both sides.
    for (const [viewport_w, viewport_h] of [
      [1280, 0],
      [0, 720],
      [0, 0],
    ]) {
      expect(
        contextOptionsOf({ ...ENV, viewport_w, viewport_h }).viewport,
        `${viewport_w}x${viewport_h}`,
      ).toBeUndefined();
    }
    // A device pixel ratio must be a positive number.
    for (const dpr of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(
        "deviceScaleFactor" in contextOptionsOf({ ...ENV, dpr }),
        `${dpr}`,
      ).toBe(false);
    }
    expect(contextOptionsOf({ ...ENV, dpr: 1.5 }).deviceScaleFactor).toBe(1.5);
    // An empty locale or time zone is none.
    const none = contextOptionsOf({ ...ENV, locale: "", tz: "" });
    expect("locale" in none).toBe(false);
    expect("timezoneId" in none).toBe(false);
  });

  it("always_block_service_workers", () => {
    // A service worker would answer the page's requests from its own cache
    // and run code the log does not order, whatever the recording had.
    for (const env of [ENV, { ...ENV, viewport_w: 0, locale: "", tz: "" }]) {
      expect(contextOptionsOf(env).serviceWorkers).toBe("block");
    }
  });
});

describe("the replay context's proxy bypass rules", () => {
  it("bypass_nothing_but_the_trace_stream_s_own_host_and_port", () => {
    // Without a trace stream nothing bypasses the refusing proxy, not even
    // loopback, which Chromium otherwise bypasses implicitly.
    expect(proxyBypass(undefined)).toBe("<-loopback>");
    // With one, only its host and port do: another service on the same
    // loopback address still meets the proxy.
    expect(proxyBypass("ws://127.0.0.1:41234/ct/trace")).toBe(
      "<-loopback>,127.0.0.1:41234",
    );
    expect(proxyBypass("ws://127.0.0.1:9/")).toBe("<-loopback>,127.0.0.1:9");
  });
});
