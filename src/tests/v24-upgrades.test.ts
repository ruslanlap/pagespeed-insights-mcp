import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { ProgressNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import nock from "nock";
import sharp from "sharp";
import { resetEnvCache } from "../env.js";
import { cache } from "../cache.js";
import { PageSpeedInsightsServer } from "../index.js";
import { PerformanceRecommendationsEngine } from "../recommendations.js";
import { saveBaseline } from "../baselines.js";

vi.mock("../logger.js", () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => logger, createRequestLogger: () => logger };
});

const SAMPLE_BASE64_JPEG = Buffer.from("fake-jpeg-payload").toString("base64");
const SAMPLE_BASE64_FRAME = Buffer.from("fake-filmstrip-frame").toString("base64");

function makeRichPsiResponse(url = "https://example.com") {
  return {
    analysisUTCTimestamp: "2026-11-29T12:00:00Z",
    lighthouseResult: {
      requestedUrl: url,
      finalUrl: url,
      fetchTime: "2026-11-29T12:00:00Z",
      lighthouseVersion: "13.0.0",
      configSettings: { formFactor: "mobile" },
      categories: {
        performance: {
          id: "performance",
          title: "Performance",
          score: 0.55,
          auditRefs: [
            { id: "server-response-time", weight: 0.5 },
            { id: "lcp-discovery-insight", weight: 0 },
            { id: "font-display", weight: 0.2 },
          ],
        },
        seo: { id: "seo", title: "SEO", score: 0.9, auditRefs: [] },
      },
      stackPacks: [
        {
          id: "next",
          title: "Next.js",
          iconDataURL: "",
          descriptions: {
            "lcp-discovery-insight": "Use next/image with priority on the hero image.",
          },
        },
      ],
      audits: {
        "largest-contentful-paint": {
          id: "largest-contentful-paint",
          title: "LCP",
          score: 0.5,
          displayValue: "3.2 s",
          numericValue: 3200,
        },
        "first-contentful-paint": {
          id: "first-contentful-paint",
          title: "FCP",
          score: 0.8,
          displayValue: "1.4 s",
          numericValue: 1400,
        },
        "cumulative-layout-shift": {
          id: "cumulative-layout-shift",
          title: "CLS",
          score: 0.9,
          displayValue: "0.04",
          numericValue: 0.04,
        },
        "total-blocking-time": {
          id: "total-blocking-time",
          title: "TBT",
          score: 0.7,
          displayValue: "260 ms",
          numericValue: 260,
        },
        "speed-index": {
          id: "speed-index",
          title: "Speed Index",
          score: 0.8,
          displayValue: "2.4 s",
          numericValue: 2400,
        },
        "server-response-time": {
          id: "server-response-time",
          title: "Initial server response time was short",
          description: "Keep server response time low.",
          score: 0.1,
          displayValue: "1,150 ms",
          numericValue: 1150,
          details: {
            type: "opportunity",
            items: [{ url: "https://example.com/landing", wastedMs: 950 }],
          },
        },
        "lcp-discovery-insight": {
          id: "lcp-discovery-insight",
          title: "LCP request discovery",
          description: "Ensure LCP image is discoverable.",
          score: null,
          details: {
            type: "list",
            items: [
              {
                node: {
                  type: "node",
                  selector: "img.hero-banner-photo",
                  snippet: '<img class="hero-banner-photo" src="/hero.webp">',
                  boundingRect: { top: 80, left: 16, width: 328, height: 220 },
                },
              },
            ],
          },
        },
        "font-display": {
          id: "font-display",
          title: "Ensure text remains visible during webfont load",
          description: "Use font-display: swap.",
          score: 0.2,
          details: {
            type: "table",
            items: [{ url: "https://example.com/fonts/inter.woff2", wastedMs: 320 }],
          },
        },
        "final-screenshot": {
          id: "final-screenshot",
          details: {
            data: `data:image/jpeg;base64,${SAMPLE_BASE64_JPEG}`,
            width: 360,
            height: 640,
          },
        },
        "screenshot-thumbnails": {
          id: "screenshot-thumbnails",
          details: {
            type: "table",
            items: [
              { timing: 300, timestamp: 100, data: `data:image/jpeg;base64,${SAMPLE_BASE64_FRAME}` },
              { timing: 900, timestamp: 700, data: `data:image/jpeg;base64,${SAMPLE_BASE64_FRAME}` },
            ],
          },
        },
      },
    },
  };
}

describe("v2.4+ upgrades: zero-config, multimodal visuals, CrUX history, superset cache & source mapping", () => {
  let tempDir: string;
  let client: Client;
  let server: Server;

  beforeEach(() => {
    resetEnvCache();
    cache.clear();
    nock.cleanAll();
    nock.disableNetConnect();
    tempDir = mkdtempSync(join(tmpdir(), "psi-upgrades-"));
    vi.stubEnv("PAGESPEED_BASELINES_DIR", tempDir);
    vi.stubEnv("RETRY_ATTEMPTS", "0");
  });

  afterEach(async () => {
    if (client) await client.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    nock.abortPendingRequests();
    nock.cleanAll();
    nock.enableNetConnect();
    vi.unstubAllEnvs();
    resetEnvCache();
    cache.clear();
    rmSync(tempDir, { recursive: true, force: true });
  });

  async function connectMcp() {
    const app = new PageSpeedInsightsServer();
    server = (app as unknown as { server: Server }).server;
    client = new Client({ name: "upgrades-test", version: "1.0.0" });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    await client.connect(ct);
  }

  it("allows zero-config PSI requests without key=, gives actionable 429 hint, and rejects CrUX cleanly without key", async () => {
    vi.stubEnv("GOOGLE_API_KEY", undefined);
    await connectMcp();

    const scope = nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query((q) => q.key === undefined && q.url === "https://example.com")
      .reply(200, makeRichPsiResponse());

    const ok = (await client.callTool({
      name: "pagespeed_analyze_page",
      arguments: { url: "https://example.com", report: "summary" },
    })) as any;
    expect(ok.isError).toBeFalsy();
    expect(scope.isDone()).toBe(true);

    cache.clear();
    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query(true)
      .reply(429, "Quota exceeded");

    const rateLimited = (await client.callTool({
      name: "pagespeed_analyze_page",
      arguments: { url: "https://example.com", report: "summary" },
    })) as any;
    expect(rateLimited.isError).toBe(true);
    expect(rateLimited.content[0].text).toContain("GOOGLE_API_KEY");

    const cruxErr = (await client.callTool({
      name: "pagespeed_get_field_data",
      arguments: { url: "https://example.com" },
    })) as any;
    expect(cruxErr.isError).toBe(true);
    expect(cruxErr.content[0].text).toContain("GOOGLE_API_KEY is required");
  });

  it("adds an actionable enable hint to a real CrUX 403", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    await connectMcp();
    const googleBody = JSON.stringify({
      error: {
        code: 403,
        message: "Permission denied on the service.",
        status: "PERMISSION_DENIED",
        details: [{ "@type": "type.googleapis.com/google.rpc.ErrorInfo", reason: "ACCESS_DENIED", domain: "googleapis.com" }],
      },
    });
    nock("https://chromeuxreport.googleapis.com")
      .post("/v1/records:queryRecord")
      .query(true)
      .reply(403, googleBody, { "content-type": "application/json" });

    const res = (await client.callTool({
      name: "pagespeed_get_field_data",
      arguments: { url: "https://example.com", scope: "origin" },
    })) as any;

    expect(res.isError).toBe(true);
    const text = res.content[0].text as string;
    expect(text).toContain("Permission denied on the service.");
    expect(text).toContain("enable the Chrome UX Report API");
    expect(text).toContain("https://console.cloud.google.com/apis/library/chromeuxreport.googleapis.com");
  });

  it("reuses multi-category analyze cache in subsequent diagnose calls (superset cache hit)", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    await connectMcp();

    const scope = nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .once()
      .query(true)
      .reply(200, makeRichPsiResponse());

    await client.callTool({
      name: "pagespeed_analyze_page",
      arguments: {
        url: "https://example.com",
        categories: ["performance", "seo"],
        locale: "uk-UA",
        report: "summary",
      },
    });

    const diag = (await client.callTool({
      name: "pagespeed_diagnose_page",
      arguments: { url: "https://example.com", focus: "elements" },
    })) as any;

    expect(diag.isError).toBeFalsy();
    expect(diag.content[0].text).toContain("img.hero-banner-photo");
    expect(scope.isDone()).toBe(true);
  });

  it("returns native MCP ImageContent blocks and element bounding boxes for focus='visual'", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    await connectMcp();

    const response = makeRichPsiResponse();
    const frames = ["AAAA", "BBBB", "CCCC", "DDDD", "EEEE"];
    response.lighthouseResult.audits["screenshot-thumbnails"].details.items =
      frames.map((data, i) => ({ timing: i * 100, timestamp: i * 100 + 25, data: `data:image/jpeg;base64,${data}` }));
    Object.assign(response.lighthouseResult, {
      fullPageScreenshot: {
        screenshot: { data: `data:image/jpeg;base64,${"A".repeat(40_000)}`, width: 360, height: 1500 },
        nodes: { hero: { top: 80, left: 16, width: 328, height: 220 } },
      },
    });
    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query(true)
      .reply(200, response);

    const res = (await client.callTool({
      name: "pagespeed_diagnose_page",
      arguments: { url: "https://example.com", focus: "visual" },
    })) as any;

    expect(res.isError).toBeFalsy();
    expect(res.content[0].type).toBe("text");
    expect(res.content[0].text).toContain("Key Visual Element Regions");
    expect(res.content[0].text).toContain("x=16px, y=80px");
    const images = res.content.filter((c: any) => c.type === "image");
    expect(images).toEqual([SAMPLE_BASE64_JPEG, frames[0], frames[2], frames[4]].map(data => ({
      type: "image", mimeType: "image/jpeg", data,
    })));
    expect(res).not.toHaveProperty("structuredData");
    expect(res.structuredContent.result).toMatchObject({
      finalScreenshot: { width: 360, height: 640 },
      filmstrip: frames.map((_, i) => ({ timing: i * 100, timestamp: i * 100 + 25 })),
      fullPageScreenshot: {
        screenshot: { width: 360, height: 1500 },
        nodes: { hero: { top: 80, left: 16, width: 328, height: 220 } },
      },
      lcpElement: { selector: "img.hero-banner-photo", boundingRect: { top: 80, left: 16, width: 328, height: 220 } },
    });
    expect(JSON.stringify(res.structuredContent)).not.toContain("base64");
  });

  it("keeps JSON visual responses small without duplicating screenshot bytes", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    await connectMcp();

    const huge = makeRichPsiResponse();
    (huge.lighthouseResult.audits["final-screenshot"].details as any).data =
      "data:image/jpeg;base64," + "A".repeat(40_000);
    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query(true)
      .reply(200, huge);

    const res = (await client.callTool({
      name: "pagespeed_diagnose_page",
      arguments: { url: "https://example.com", focus: "visual", responseFormat: "json" },
    })) as any;

    expect(res.isError).toBeFalsy();
    const parsed = JSON.parse(res.content[0].text);
    expect(res.content).toHaveLength(1);
    expect(parsed.truncated).toBeUndefined();
    expect(parsed.result.finalScreenshot).toEqual({ width: 360, height: 640 });
    expect(parsed).toEqual(res.structuredContent);
    expect(JSON.stringify(res)).not.toContain("base64");
  });

  it.each(["mapped", "unmapped", "incompatible", "corrupt"])("only draws raster overlays on the matching full-page frame (%s)", async (mode) => {
    await connectMcp();
    const background = { r: 255, g: 255, b: 255 };
    const final = await sharp({ create: { width: 40, height: 30, channels: 3, background } }).png().toBuffer();
    const full = await sharp({ create: { width: 80, height: 120, channels: 3, background } }).webp({ lossless: true }).toBuffer();
    const response = makeRichPsiResponse();
    const audits = response.lighthouseResult.audits;
    audits["final-screenshot"].details = { data: `data:image/png;base64,${final.toString("base64")}`, width: 40, height: 30 };
    audits["lcp-discovery-insight"].details.items[0].node = {
      ...audits["lcp-discovery-insight"].details.items[0].node,
      ...{ lhId: "hero", boundingRect: { left: 1, top: 1, width: 10, height: 8 } },
    };
    Object.assign(audits, {
      "layout-shift-elements": { details: { items: [
        { score: 0.1, node: { lhId: "shift", selector: "#shift" } },
        { score: 0.1, node: { lhId: "absent", boundingRect: { left: 30, top: 12, width: 6, height: 6 } } },
      ] } },
    });
    Object.assign(response.lighthouseResult, {
      fullPageScreenshot: {
        screenshot: {
          data: `data:image/webp;base64,${mode === "corrupt" ? "AAAA" : full.toString("base64")}`,
          width: mode === "incompatible" ? 80 : 40,
          height: 60,
        },
        nodes: mode === "unmapped" ? {} : {
          hero: { left: 4, top: 32, width: 14, height: 12 },
          shift: { left: 21, top: 42, width: 13, height: 12 },
        },
      },
    });
    nock("https://www.googleapis.com").get("/pagespeedonline/v5/runPagespeed").query(true).reply(200, response);
    const args = { url: "https://example.com", focus: "visual" };
    const result = (await client.callTool({ name: "pagespeed_diagnose_page", arguments: args })) as any;
    expect(result.isError).toBeFalsy();
    const images = result.content.filter((block: any) => block.type === "image");
    expect(images[0].data).toBe(final.toString("base64"));
    expect(images).toHaveLength(mode === "mapped" ? 4 : 3);
    if (mode === "mapped") {
      expect(images[1].mimeType).toBe("image/png");
      const { data, info } = await sharp(Buffer.from(images[1].data, "base64")).removeAlpha().raw().toBuffer({ resolveWithObject: true });
      expect(info).toMatchObject({ width: 80, height: 120, channels: 3 });
      const pixel = (x: number, y: number) => [...data.subarray((y * info.width + x) * 3, (y * info.width + x) * 3 + 3)];
      expect(pixel(8, 70)).toEqual([0, 255, 0]);
      expect(pixel(42, 90)).toEqual([255, 0, 0]);
      expect(pixel(2, 4)).toEqual([255, 255, 255]); // audit rect belongs to a different frame
      expect(pixel(60, 28)).toEqual([255, 255, 255]); // no full-page mapping
      expect(pixel(18, 73)).toEqual([255, 255, 255]); // inside the outline, untouched
      const json = (await client.callTool({ name: "pagespeed_diagnose_page", arguments: { ...args, responseFormat: "json" } })) as any;
      expect(json.content).toHaveLength(1);
      expect(JSON.stringify(json)).not.toContain("base64");
    }
  });

  it("bounds the JSON text for tool argument errors too", async () => {
    await connectMcp();
    const res = (await client.callTool({
      name: "pagespeed_analyze_page",
      arguments: { url: "invalid", report: "not-a-report", responseFormat: "json" },
    })) as any;
    expect(res.isError).toBe(true);
    expect(res.content).toHaveLength(1);
    expect(res.content[0].text.length).toBeLessThanOrEqual(25_000);
    expect(JSON.parse(res.content[0].text)).toMatchObject({ tool: "pagespeed_analyze_page", result: expect.stringContaining("Review the tool schema") });
  });

  it("runs batch analysis in parallel, preserves URL order, and emits progress notifications", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    await connectMcp();

    const notifications: any[] = [];
    client.setNotificationHandler(ProgressNotificationSchema, (n) => {
      notifications.push(n);
    });

    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query((q) => q.url === "https://a.example.com")
      .delay(30)
      .reply(200, makeRichPsiResponse("https://a.example.com"));

    nock("https://www.googleapis.com")
      .get("/pagespeedonline/v5/runPagespeed")
      .query((q) => q.url === "https://b.example.com")
      .reply(200, makeRichPsiResponse("https://b.example.com"));

    const res = (await client.callTool({
      name: "pagespeed_analyze_batch",
      arguments: { urls: ["https://a.example.com", "https://b.example.com"] },
      _meta: { progressToken: "batch-tok" },
    })) as any;

    expect(res.isError).toBeFalsy();
    expect(res.structuredContent.result.results.map((r: any) => r.url)).toEqual([
      "https://a.example.com",
      "https://b.example.com",
    ]);
    expect(notifications.length).toBeGreaterThanOrEqual(2);
  });

  it("formats CrUX string CLS, distribution histograms, and CrUX History trends", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    await connectMcp();

    nock("https://chromeuxreport.googleapis.com")
      .post("/v1/records:queryRecord")
      .query(true)
      .reply(200, {
        record: {
          key: { origin: "https://example.com", formFactor: "PHONE" },
          collectionPeriod: {
            firstDate: { year: 2026, month: 10, day: 1 },
            lastDate: { year: 2026, month: 10, day: 28 },
          },
          metrics: {
            largest_contentful_paint: {
              percentiles: { p75: 2200 },
              histogram: [
                { start: 0, end: 2500, density: 0.8 },
                { start: 2500, end: 4000, density: 0.15 },
                { start: 4000, density: 0.05 },
              ],
            },
            cumulative_layout_shift: {
              percentiles: { p75: "0.05" },
              histogram: [],
            },
          },
        },
      });

    nock("https://chromeuxreport.googleapis.com")
      .post("/v1/records:queryHistoryRecord")
      .query(true)
      .reply(200, {
        record: {
          collectionPeriods: [
            { firstDate: { year: 2026, month: 9, day: 1 }, lastDate: { year: 2026, month: 9, day: 28 } },
            { firstDate: { year: 2026, month: 9, day: 8 }, lastDate: { year: 2026, month: 10, day: 5 } },
            { firstDate: { year: 2026, month: 9, day: 15 }, lastDate: { year: 2026, month: 10, day: 12 } },
          ],
          metrics: {
            largest_contentful_paint: {
              percentilesTimeseries: { p75s: [1900, 2600, 2200] },
            },
          },
        },
      });

    const res = (await client.callTool({
      name: "pagespeed_get_field_data",
      arguments: {
        url: "https://example.com",
        scope: "origin",
        includeHistory: true,
      },
    })) as any;

    expect(res.isError).toBeFalsy();
    const md = res.content[0].text;
    expect(md).toContain("🟢 Good: 80% | 🟡 Needs Imp: 15% | 🔴 Poor: 5%");
    expect(md).toContain("0.05 (p75) 🟢 Good");
    expect(md).toContain("## Historical Trends (CrUX History)");
    expect(md).toContain("2600ms (2026-10-05)");
    expect(res.structuredContent.result.trends[0]).toMatchObject({
      metric: "largest_contentful_paint",
      direction: "regressed",
      worstValue: 2600,
    });
  });

  it("expands recommendations with Lighthouse 13 insights, evidence, stackPacks and workspace file mapping", () => {
    const repoDir = join(tempDir, "repo");
    mkdirSync(join(repoDir, "src", "components"), { recursive: true });
    writeFileSync(
      join(repoDir, "src", "components", "Hero.tsx"),
      'export function Hero() {\n  return <img className="hero-banner-photo" src="/hero.webp" />;\n}\n'
    );

    const engine = new PerformanceRecommendationsEngine();
    const report = engine.generateRecommendations(makeRichPsiResponse() as any, {
      workspaceDir: repoDir,
    });

    const ids = report.recommendations.map((r) => r.id);
    expect(ids).toContain("server-response-time");
    expect(ids).toContain("lcp-discovery-insight");
    expect(ids).toContain("font-display");

    const lcpRec = report.recommendations.find((r) => r.id === "lcp-discovery-insight")!;
    expect(lcpRec.evidence?.[0]).toContain("img.hero-banner-photo");
    expect(lcpRec.frameworkAdvice?.[0]).toContain("[Next.js]");
    expect(lcpRec.sourceMatches).toContain("src/components/Hero.tsx:2");

    const md = engine.formatRecommendations(report);
    expect(md).toContain("**Concrete Evidence:**");
    expect(md).toContain("**Framework Guidance:**");
    expect(md).toContain("**Workspace Source Files:**");
  });

  it("exposes dynamic baseline resource template via MCP listResourceTemplates and readResource", async () => {
    vi.stubEnv("GOOGLE_API_KEY", "k1");
    saveBaseline(
      "https://example.com/pricing",
      "mobile",
      {
        stats: { analyses: 3, requested: 3, cachedReplays: 0 },
        scores: { performance: { median: 88, min: 86, max: 90 } },
        metrics: {},
      },
      "13.0.0"
    );

    await connectMcp();
    const { resourceTemplates } = await client.listResourceTemplates();
    expect(resourceTemplates.map((t) => t.uriTemplate)).toContain(
      "pagespeed://baseline/{strategy}/{encodedUrl}"
    );

    const res = await client.readResource({
      uri: `pagespeed://baseline/mobile/${encodeURIComponent("https://example.com/pricing")}`,
    });
    expect((res.contents[0] as any).text).toContain('"median": 88');
  });
});
