import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Server as HttpServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { resetEnvCache } from "../env.js";
import { cache } from "../cache.js";
import { startHttpServer } from "../http-server.js";

vi.mock("../logger.js", () => {
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  return { getLogger: () => logger, createRequestLogger: () => logger };
});

describe("Streamable HTTP MCP server transport", () => {
  let httpServer: HttpServer | undefined;
  let baseUrl = "";

  beforeEach(() => {
    resetEnvCache();
    cache.clear();
    vi.stubEnv("GOOGLE_API_KEY", undefined);
  });

  afterEach(async () => {
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer!.close(() => resolve()));
      httpServer = undefined;
    }
    vi.unstubAllEnvs();
    resetEnvCache();
    cache.clear();
  });

  async function boot(authToken?: string) {
    httpServer = await startHttpServer({
      port: 0,
      host: "127.0.0.1",
      authToken,
    });
    const addr = httpServer.address();
    if (!addr || typeof addr === "string") throw new Error("Expected TCP address");
    baseUrl = `http://127.0.0.1:${addr.port}`;
  }

  it("serves /health and returns 404 on unknown routes", async () => {
    await boot();
    const healthRes = await fetch(`${baseUrl}/health`);
    expect(healthRes.status).toBe(200);
    const body = (await healthRes.json()) as Record<string, unknown>;
    expect(body).toMatchObject({
      status: "ok",
      name: "pagespeed-insights-mcp",
    });

    const missingRes = await fetch(`${baseUrl}/not-found`);
    expect(missingRes.status).toBe(404);
  });

  it("enforces Bearer auth on /mcp when authToken is configured and completes full MCP tool calls", async () => {
    await boot("top-secret-bearer");

    const unauth = await fetch(`${baseUrl}/mcp`, { method: "POST" });
    expect(unauth.status).toBe(401);

    const wrongAuth = await fetch(`${baseUrl}/mcp`, {
      method: "POST",
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(wrongAuth.status).toBe(401);

    const client = new Client({ name: "http-test-client", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(new URL(`${baseUrl}/mcp`), {
      requestInit: {
        headers: {
          Authorization: "Bearer top-secret-bearer",
        },
      },
    });

    await client.connect(transport);
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([
        "pagespeed_analyze_page",
        "pagespeed_diagnose_page",
        "pagespeed_get_field_data",
        "pagespeed_compare_pages",
        "pagespeed_analyze_batch",
        "pagespeed_clear_cache",
      ]);

      cache.set("psi:http-test", { ok: true }, 60_000);
      const result = (await client.callTool({
        name: "pagespeed_clear_cache",
        arguments: {},
      })) as any;
      expect(result.isError).toBeFalsy();
      expect(result.content[0].text).toContain("Removed 1 cached entries");
      expect(cache.size()).toBe(0);
    } finally {
      await client.close();
    }
  });
});
