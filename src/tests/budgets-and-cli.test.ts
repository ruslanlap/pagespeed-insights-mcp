import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import nock from "nock";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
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
import { PageSpeedInsightsServer } from "../index.js";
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
  resourceRows?: unknown[];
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
        ...(opts.resourceRows && {
          "resource-summary": {
            id: "resource-summary", title: "Resources Summary", description: "Network requests grouped by type",
            score: null, scoreDisplayMode: "informative",
            details: { type: "table", items: opts.resourceRows },
          },
        }),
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

it("checks byte medians from distinct runs and fails if any run lacks a resource measurement", () => {
  const run = (stamp: string, transferSize?: number) => sampleResponse({
    stamp, resourceRows: [{ resourceType: "script", transferSize }],
  });
  const result = run("a", 400);
  result.multirun = {
    stats: { analyses: 2, requested: 3, cachedReplays: 1 },
    runs: [run("a", 400), run("b", 0)],
    scores: {}, metrics: {},
  };
  expect(evaluateBudget(result, { jsBytes: 200 }).checks).toMatchObject([{ actual: 200, passed: true }]);
  result.multirun.runs[1] = run("b");
  expect(evaluateBudget(result, { jsBytes: 200 }).violations).toMatchObject([{ actual: null, passed: false }]);
});

describe("CLI and MCP project workflows", () => {
  let tempDir: string;
  let stdoutChunks: string[];
  let stderrChunks: string[];
  let stdoutSpy: ReturnType<typeof vi.spyOn>;
  let stderrSpy: ReturnType<typeof vi.spyOn>;
  let cwdSpy: ReturnType<typeof vi.spyOn> | undefined;
  let mcp: Client | undefined;
  let app: PageSpeedInsightsServer | undefined;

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

  afterEach(async () => {
    await mcp?.close();
    await app?.close();
    mcp = undefined;
    app = undefined;
    cwdSpy?.mockRestore();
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

  function useSubdirectory() {
    const cwd = join(tempDir, "apps", "shop");
    mkdirSync(cwd, { recursive: true });
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(cwd);
    return cwd;
  }

  async function connectMcp() {
    app = new PageSpeedInsightsServer();
    mcp = new Client({ name: "project-budgets", version: "1.0.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await app.connectTransport(serverTransport);
    await mcp.connect(clientTransport);
    return mcp;
  }

  const scriptRow = { resourceType: "script", transferSize: 2400, requestCount: 3 };
  const imageRow = { resourceType: "image", transferSize: 0, requestCount: 0 };

  it.each([
    { image: imageRow, actual: 0, code: 0 },
    { image: { ...imageRow, transferSize: undefined }, actual: null, code: 1 },
  ])("gates CLI route budgets and distinguishes zero from missing image bytes ($code)", async ({ image, actual, code }) => {
    useSubdirectory();
    writeFileSync(join(tempDir, ".pagespeed.json"), JSON.stringify({
      strategy: "desktop",
      budget: { jsBytes: 1000, imageBytes: 0 },
      budgets: { "/checkout": { jsBytes: 2000 } },
    }));
    setLocalLighthouseRunner(async () => sampleResponse({ resourceRows: [scriptRow, image] }));
    expect(await runCli(["check", "http://localhost:3000/checkout", "--max-js-bytes=2400", "--json"])).toEqual({ code, keepAlive: false });
    expect(JSON.parse(stdoutChunks.join(""))).toMatchObject({
      strategy: "desktop",
      budgetEvaluation: {
        passed: code === 0,
        checks: [
          { metric: "jsBytes", actual: 2400, limit: 2400, unit: "bytes", passed: true },
          { metric: "imageBytes", actual, limit: 0, unit: "bytes", passed: code === 0 },
        ],
      },
    });
  });

  it("applies MCP project defaults and resolves each compared URL independently", async () => {
    useSubdirectory();
    const url = "http://localhost:3000/checkout";
    const against = "http://localhost:3000/catalog";
    writeFileSync(join(tempDir, ".pagespeed.json"), JSON.stringify({
      strategy: "desktop",
      budget: { jsBytes: 3000, imageBytes: 0 },
      budgets: { "/checkout": { jsBytes: 2000 }, [against]: { jsBytes: 2400 } },
    }));
    setLocalLighthouseRunner(async ({ url: requested }) => sampleResponse({
      resourceRows: requested === url ? [scriptRow, imageRow] : [scriptRow],
    }));
    const client = await connectMcp();
    const compare = await client.callTool({ name: "pagespeed_compare_pages", arguments: { mode: "pages", url, against } });
    expect(compare.structuredContent?.result).toMatchObject({
      strategy: "desktop",
      budgetEvaluation: {
        urlA: { passed: false, violations: [{ metric: "jsBytes", actual: 2400, limit: 2000 }] },
        urlB: { passed: false, violations: [{ metric: "imageBytes", actual: null, limit: 0 }] },
      },
    });
    const analyze = (budget: object) => client.callTool({
      name: "pagespeed_analyze_page", arguments: { url, strategy: "mobile", budget },
    });
    expect((await analyze({ jsBytes: 2400 })).structuredContent?.result).toMatchObject({
      strategy: "mobile",
      budgetEvaluation: { passed: true, checks: [{ actual: 2400 }, { actual: 0 }] },
    });
    expect((await analyze({ imageBytes: -1 })).isError).toBe(true);
    expect((await analyze({ unknown: 0 })).isError).toBe(true);
    const { tools } = await client.listTools();
    expect(tools.find((tool) => tool.name === "pagespeed_analyze_page")?.inputSchema.properties?.budget).toMatchObject({
      properties: { jsBytes: { minimum: 0 }, imageBytes: { minimum: 0 } },
    });
  });

  it("shares a new checkout baseline between CLI and MCP without writing to the subdirectory", async () => {
    const subdir = useSubdirectory();
    vi.stubEnv("PAGESPEED_BASELINES_DIR", undefined);
    vi.stubEnv("HOME", tempDir);
    writeFileSync(join(tempDir, ".git"), "gitdir: /not-used-by-discovery\n");
    const url = "http://localhost:3000";
    const client = await connectMcp();
    const uri = "pagespeed://baselines";
    expect((await client.readResource({ uri })).contents[0]).toMatchObject({ text: "{}" });
    expect(existsSync(join(tempDir, ".pagespeed"))).toBe(false);
    let run = 0;
    setLocalLighthouseRunner(async () => sampleResponse({ stamp: `run-${++run}` }));
    expect((await runCli(["check", url, "--save-baseline", "--runs", "2"])).code).toBe(0);
    expect(existsSync(join(tempDir, ".pagespeed", "baselines.json"))).toBe(true);
    expect(existsSync(join(subdir, ".pagespeed"))).toBe(false);
    expect(existsSync(join(tempDir, ".pagespeed-mcp"))).toBe(false);
    expect((await client.readResource({ uri })).contents[0]).toMatchObject({
      text: expect.stringContaining(`${url}|mobile`),
    });
    vi.stubEnv("PAGESPEED_BASELINES_DIR", join(tempDir, "isolated"));
    expect((await client.readResource({ uri })).contents[0]).toMatchObject({ text: "{}" });
    expect(existsSync(join(tempDir, "isolated"))).toBe(false);
  });

  it("uses the checkout store when the working directory is the Git root", async () => {
    cwdSpy = vi.spyOn(process, "cwd").mockReturnValue(tempDir);
    vi.stubEnv("PAGESPEED_BASELINES_DIR", undefined);
    vi.stubEnv("HOME", tempDir);
    writeFileSync(join(tempDir, ".git"), "gitdir: /not-used-by-discovery\n");
    setLocalLighthouseRunner(async () => sampleResponse({}));
    expect((await runCli(["check", "http://localhost:3000", "--save-baseline"])).code).toBe(0);
    expect(existsSync(join(tempDir, ".pagespeed", "baselines.json"))).toBe(true);
    expect(existsSync(join(tempDir, ".pagespeed-mcp"))).toBe(false);
  });

  it("uses the legacy home store outside a project and respects config-relative and environment overrides", async () => {
    const subdir = useSubdirectory();
    vi.stubEnv("PAGESPEED_BASELINES_DIR", undefined);
    vi.stubEnv("HOME", tempDir);
    const url = "http://localhost:3000";
    const save = () => runCli(["check", url, "--save-baseline", "--runs", "2"]);
    let run = 0;
    setLocalLighthouseRunner(async () => sampleResponse({ stamp: `run-${++run}` }));
    expect((await save()).code).toBe(0);
    expect(existsSync(join(tempDir, ".pagespeed-mcp", "baselines.json"))).toBe(true);
    expect(existsSync(join(subdir, ".pagespeed"))).toBe(false);

    writeFileSync(join(tempDir, ".pagespeed.json"), JSON.stringify({ baselinesDir: "team" }));
    expect((await save()).code).toBe(0);
    expect(existsSync(join(tempDir, "team", "baselines.json"))).toBe(true);
    expect(existsSync(join(subdir, "team"))).toBe(false);

    vi.stubEnv("PAGESPEED_BASELINES_DIR", join(tempDir, "personal"));
    expect((await save()).code).toBe(0);
    expect(existsSync(join(tempDir, "personal", "baselines.json"))).toBe(true);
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
