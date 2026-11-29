import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nock from "nock";
import { resetEnvCache } from "../env.js";
import { cache } from "../cache.js";
import {
  evaluateBudget,
  formatBudgetReport,
  loadProjectConfig,
  resolveBudget,
} from "../budgets.js";
import { setLocalLighthouseRunner } from "../local-lighthouse.js";
import { runCli } from "../cli.js";
import type { PageSpeedInsightsResponse } from "../types.js";

vi.mock("../logger.js", () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => logger, createRequestLogger: () => logger };
});

function sampleResponse(opts: {
  score?: number;
  lcp?: number;
  cls?: number;
  tbt?: number;
  bytes?: number;
  stamp?: string;
} = {}): PageSpeedInsightsResponse {
  const {
    score = 0.92,
    lcp = 1800,
    cls = 0.04,
    tbt = 90,
    bytes = 400_000,
    stamp = "2026-11-29T12:00:00Z",
  } = opts;

  return {
    analysisUTCTimestamp: stamp,
    lighthouseResult: {
      requestedUrl: "https://example.com",
      finalUrl: "https://example.com",
      lighthouseVersion: "13.0.0",
      userAgent: "test",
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
          title: "LCP",
          description: "",
          score: 0.9,
          scoreDisplayMode: "numeric",
          displayValue: `${(lcp / 1000).toFixed(1)} s`,
          numericValue: lcp,
        },
        "cumulative-layout-shift": {
          id: "cumulative-layout-shift",
          title: "CLS",
          description: "",
          score: 0.95,
          scoreDisplayMode: "numeric",
          displayValue: String(cls),
          numericValue: cls,
        },
        "total-blocking-time": {
          id: "total-blocking-time",
          title: "TBT",
          description: "",
          score: 0.95,
          scoreDisplayMode: "numeric",
          displayValue: `${tbt} ms`,
          numericValue: tbt,
        },
        "total-byte-weight": {
          id: "total-byte-weight",
          title: "Total Byte Weight",
          description: "",
          score: 1,
          scoreDisplayMode: "numeric",
          numericValue: bytes,
        },
      },
      categoryGroups: {},
      timing: { total: 500 },
    },
  };
}

describe("Performance budgets & project config", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "psi-budget-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("evaluates passing and failing budgets accurately including multirun medians", () => {
    const passEval = evaluateBudget(sampleResponse({ score: 0.92, lcp: 1800, cls: 0.04, tbt: 90 }), {
      performanceScore: 90,
      lcp: 2500,
      cls: 0.1,
      tbt: 200,
    });
    expect(passEval.passed).toBe(true);
    expect(passEval.violations).toHaveLength(0);
    expect(formatBudgetReport(passEval)).toContain("PASSED");

    const failEval = evaluateBudget(sampleResponse({ score: 0.65, lcp: 3800, cls: 0.22, bytes: 2_000_000 }), {
      performanceScore: 90,
      lcp: 2500,
      cls: 0.1,
      totalByteWeight: 1_000_000,
    });
    expect(failEval.passed).toBe(false);
    expect(failEval.violations.map((v) => v.metric)).toEqual([
      "performanceScore",
      "lcp",
      "cls",
      "totalByteWeight",
    ]);
    expect(formatBudgetReport(failEval)).toContain("FAILED (4 violations)");

    const multirunResp = sampleResponse({ score: 0.4, lcp: 5000 });
    multirunResp.multirun = {
      stats: { analyses: 3, requested: 3, cachedReplays: 0 },
      scores: { performance: { median: 93, min: 91, max: 95 } },
      metrics: { "largest-contentful-paint": { median: 2100, min: 1900, max: 2300 } },
      runs: [],
    };
    const mrEval = evaluateBudget(multirunResp, { performanceScore: 90, lcp: 2500 });
    expect(mrEval.passed).toBe(true);
  });

  it("loads .pagespeed.json, merges route-specific budgets and validates errors", () => {
    expect(loadProjectConfig(tempDir)).toBeNull();
    expect(() => loadProjectConfig(tempDir, "missing.json")).toThrow(/not found/);

    const cfgPath = join(tempDir, ".pagespeed.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        strategy: "desktop",
        budget: { performanceScore: 80, lcp: 2500 },
        budgets: {
          "/checkout": { performanceScore: 92, cls: 0.05 },
        },
      })
    );

    const loaded = loadProjectConfig(tempDir);
    expect(loaded?.strategy).toBe("desktop");
    expect(resolveBudget(loaded, "https://shop.example.com/checkout", { lcp: 2000 })).toEqual({
      performanceScore: 92,
      lcp: 2000,
      cls: 0.05,
    });
  });
});

describe("CLI entrypoint (check, --help, --version)", () => {
  let tempDir: string;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    resetEnvCache();
    cache.clear();
    nock.cleanAll();
    nock.disableNetConnect();
    setLocalLighthouseRunner(null);
    tempDir = mkdtempSync(join(tmpdir(), "psi-cli-"));
    vi.stubEnv("PAGESPEED_BASELINES_DIR", tempDir);
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    vi.stubEnv("RETRY_ATTEMPTS", "0");

    stdoutChunks = [];
    stderrChunks = [];
    stdoutSpy = vi.spyOn(process.stdout, "write").mockImplementation(((chunk: any, cb?: any) => {
      stdoutChunks.push(String(chunk));
      if (typeof cb === "function") cb();
      return true;
    }) as any);
    stderrSpy = vi.spyOn(process.stderr, "write").mockImplementation(((chunk: any, cb?: any) => {
      stderrChunks.push(String(chunk));
      if (typeof cb === "function") cb();
      return true;
    }) as any);
  });

  afterEach(() => {
    stdoutSpy.mockRestore();
    stderrSpy.mockRestore();
    setLocalLighthouseRunner(null);
    nock.abortPendingRequests();
    nock.cleanAll();
    nock.enableNetConnect();
    vi.unstubAllEnvs();
    resetEnvCache();
    cache.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("prints help and version with exit code 0", async () => {
    const helpRes = await runCli(["--help"]);
    expect(helpRes).toEqual({ code: 0, keepAlive: false });
    expect(stdoutChunks.join("")).toContain("pagespeed-insights-mcp check <url>");

    stdoutChunks = [];
    const verRes = await runCli(["--version"]);
    expect(verRes).toEqual({ code: 0, keepAlive: false });
    expect(stdoutChunks.join("").trim()).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("returns exit code 2 for invalid subcommands or invalid check URLs", async () => {
    expect(await runCli(["unknown-cmd"])).toEqual({ code: 2, keepAlive: false });
    expect(stderrChunks.join("")).toContain("Unknown command");

    stderrChunks = [];
    expect(await runCli(["check", "ftp://bad.example"])).toEqual({ code: 2, keepAlive: false });
    expect(stderrChunks.join("")).toContain("Invalid URL");
  });

  it("runs `check` with budgets and exits 0 on pass and 1 on budget failure", async () => {
    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query(true)
      .reply(200, sampleResponse({ score: 0.94, lcp: 1900 }));

    const passOutcome = await runCli([
      "check",
      "https://example.com",
      "--min-score",
      "90",
      "--max-lcp",
      "2500",
    ]);
    expect(passOutcome).toEqual({ code: 0, keepAlive: false });
    expect(stdoutChunks.join("")).toContain("PageSpeed CI Check: ✅ PASSED");

    cache.clear();
    stdoutChunks = [];
    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query(true)
      .reply(200, sampleResponse({ score: 0.52, lcp: 4200 }));

    const failOutcome = await runCli([
      "check",
      "https://example.com",
      "--min-score",
      "90",
      "--max-lcp",
      "2500",
      "--json",
    ]);
    expect(failOutcome).toEqual({ code: 1, keepAlive: false });
    const parsed = JSON.parse(stdoutChunks.join(""));
    expect(parsed.passed).toBe(false);
    expect(parsed.budgetEvaluation.violations).toHaveLength(2);
  });

  it("supports `--baseline` regression gating via local Lighthouse runs", async () => {
    let runCounter = 0;
    setLocalLighthouseRunner(async () => {
      const idx = runCounter++;
      // First 2 runs: high score (90); Next 2 runs: regressed score (50)
      const score = idx < 2 ? 0.9 : 0.5;
      const lcp = idx < 2 ? 1500 : 4500;
      return sampleResponse({ score, lcp, stamp: `2026-11-29T10:00:0${idx}Z` });
    });

    const first = await runCli(["check", "http://localhost:3000", "--baseline", "--runs", "2"]);
    expect(first).toEqual({ code: 0, keepAlive: false });
    expect(stdoutChunks.join("")).toContain("Baseline Recorded");

    stdoutChunks = [];
    const second = await runCli(["check", "http://localhost:3000", "--baseline", "--runs", "2"]);
    expect(second).toEqual({ code: 1, keepAlive: false });
    expect(stdoutChunks.join("")).toContain("PageSpeed CI Check: ❌ FAILED");
    expect(stdoutChunks.join("")).toContain("regressed");
  });
});
