import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetEnvCache } from "../env.js";
import { cache } from "../cache.js";
import { isLocalOrPrivateUrl, setLocalLighthouseRunner } from "../local-lighthouse.js";
import { PageSpeedClient } from "../pagespeed-client.js";

vi.mock("../logger.js", () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => logger, createRequestLogger: () => logger };
});

function makeLocalResponse(score = 0.88, lcp = 1800, stamp = "2026-11-29T10:00:00Z") {
  return {
    kind: "lighthouse#localResult",
    id: "http://localhost:3000",
    analysisUTCTimestamp: stamp,
    lighthouseResult: {
      requestedUrl: "http://localhost:3000",
      finalUrl: "http://localhost:3000",
      lighthouseVersion: "13.0.0",
      userAgent: "local-test",
      fetchTime: stamp,
      environment: {},
      runWarnings: [],
      configSettings: { formFactor: "mobile" },
      categories: {
        performance: { id: "performance", title: "Performance", score, auditRefs: [] },
      },
      audits: {
        "largest-contentful-paint": {
          id: "largest-contentful-paint",
          title: "Largest Contentful Paint",
          description: "",
          score: 0.9,
          scoreDisplayMode: "numeric",
          displayValue: `${(lcp / 1000).toFixed(1)} s`,
          numericValue: lcp,
        },
      },
      categoryGroups: {},
      timing: { total: 500 },
    },
  };
}

describe("Local Lighthouse & private URL detection", () => {
  beforeEach(() => {
    resetEnvCache();
    cache.clear();
    setLocalLighthouseRunner(null);
    vi.stubEnv("GOOGLE_API_KEY", undefined);
  });

  afterEach(() => {
    setLocalLighthouseRunner(null);
    vi.unstubAllEnvs();
    resetEnvCache();
    cache.clear();
  });

  it.each([
    ["http://localhost:3000", true],
    ["http://127.0.0.1:8080/dashboard", true],
    ["http://[::1]:4321", true],
    ["http://0.0.0.0:3000", true],
    ["http://10.0.0.5/app", true],
    ["http://192.168.1.100", true],
    ["http://172.16.5.4", true],
    ["http://172.31.255.1", true],
    ["http://preview.local/home", true],
    ["http://api.internal", true],
    ["http://my-app.test", true],
    ["http://web.localhost", true],
    ["https://example.com", false],
    ["https://172.15.0.1", false],
    ["https://172.32.0.1", false],
    ["https://8.8.8.8", false],
    ["not-a-valid-url", false],
  ])("isLocalOrPrivateUrl(%s) === %s", (url, expected) => {
    expect(isLocalOrPrivateUrl(url)).toBe(expected);
  });

  it("auto-routes localhost URLs to the local Lighthouse runner with extraHeaders", async () => {
    const runner = vi.fn().mockResolvedValue(makeLocalResponse(0.92, 1400));
    setLocalLighthouseRunner(runner);

    const client = new PageSpeedClient();
    const result = await client.analyzePageSpeed(
      {
        url: "http://localhost:3000/checkout",
        strategy: "desktop",
        category: ["performance", "seo"],
        locale: "en",
        extraHeaders: { Authorization: "Bearer dev-token" },
      },
      "local-1"
    );

    expect(runner).toHaveBeenCalledTimes(1);
    expect(runner).toHaveBeenCalledWith(
      expect.objectContaining({
        url: "http://localhost:3000/checkout",
        strategy: "desktop",
        categories: ["performance", "seo"],
        locale: "en",
        extraHeaders: { Authorization: "Bearer dev-token" },
      })
    );
    expect(result.lighthouseResult?.categories?.performance?.score).toBe(0.92);
  });

  it("rejects engine='psi' on localhost with an actionable ClientError", async () => {
    const client = new PageSpeedClient();
    await expect(
      client.analyzePageSpeed(
        {
          url: "http://localhost:3000",
          strategy: "mobile",
          category: ["performance"],
          locale: "en",
          engine: "psi",
        },
        "local-psi-reject"
      )
    ).rejects.toMatchObject({
      name: "ClientError",
      message: expect.stringContaining("engine=\"local\""),
    });
  });

  it("executes local multirun analyses immediately without a 65-second cloud sleep", async () => {
    let callIdx = 0;
    const scores = [0.7, 0.8, 0.9];
    const runner = vi.fn().mockImplementation(async () => {
      const idx = callIdx++;
      return makeLocalResponse(scores[idx], 2000 + idx * 100, `2026-11-29T10:00:0${idx}Z`);
    });
    setLocalLighthouseRunner(runner);

    const progress = vi.fn();
    const client = new PageSpeedClient();
    const result = await client.analyzePageSpeed(
      {
        url: "http://127.0.0.1:3000",
        strategy: "mobile",
        category: ["performance"],
        locale: "en",
        runs: 3,
      },
      "local-multirun",
      progress
    );

    expect(runner).toHaveBeenCalledTimes(3);
    expect(progress).toHaveBeenCalledTimes(3);
    expect(result.multirun?.stats).toEqual({
      requested: 3,
      analyses: 3,
      cachedReplays: 0,
    });
    expect(result.multirun?.scores.performance).toEqual({
      median: 80,
      min: 70,
      max: 90,
    });
  });

  it("returns an actionable ClientError when Chrome or Lighthouse CLI is unavailable", async () => {
    vi.stubEnv("PATH", "");
    vi.stubEnv("CHROME_PATH", "/nonexistent/chrome");
    setLocalLighthouseRunner(null);

    const client = new PageSpeedClient();
    await expect(
      client.analyzePageSpeed(
        {
          url: "http://localhost:3000",
          strategy: "mobile",
          category: ["performance"],
          locale: "en",
        },
        "missing-chrome"
      )
    ).rejects.toMatchObject({
      name: "ClientError",
      message: expect.stringContaining("Chrome/Chromium"),
    });
  });
});
