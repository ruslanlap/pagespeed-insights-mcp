import { createServer, type IncomingMessage, type ServerResponse, type Server as HttpServer } from "node:http";
import { createHash, timingSafeEqual } from "node:crypto";
import { createRequire } from "node:module";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { getEnv, validateEnv } from "./env.js";
import { getLogger } from "./logger.js";
import { PageSpeedClient } from "./pagespeed-client.js";
import { PageSpeedInsightsServer } from "./index.js";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };

export interface HttpServerOptions {
  port: number;
  host?: string;
  authToken?: string;
  sharedClient?: PageSpeedClient;
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value).digest();
}

function verifyBearerToken(authHeader: string | undefined, expectedToken: string): boolean {
  if (!authHeader || !authHeader.startsWith("Bearer ")) {
    return false;
  }
  const provided = authHeader.slice("Bearer ".length).trim();
  if (!provided) return false;
  return timingSafeEqual(sha256(provided), sha256(expectedToken));
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, extraHeaders?: Record<string, string>) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

export async function startHttpServer(opts: HttpServerOptions): Promise<HttpServer> {
  validateEnv();
  const logger = getLogger();
  const host = opts.host ?? "127.0.0.1";
  const expectedToken = opts.authToken ?? getEnv().MCP_AUTH_TOKEN;
  const sharedClient = opts.sharedClient ?? new PageSpeedClient();

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const pathname = (() => {
      try {
        return new URL(req.url || "/", "http://localhost").pathname;
      } catch {
        return "/";
      }
    })();

    if (pathname === "/health" && req.method === "GET") {
      sendJson(res, 200, {
        status: "ok",
        name: "pagespeed-insights-mcp",
        version: pkg.version,
      });
      return;
    }

    if (pathname === "/mcp") {
      if (expectedToken && !verifyBearerToken(req.headers.authorization, expectedToken)) {
        sendJson(
          res,
          401,
          { error: "Unauthorized" },
          { "WWW-Authenticate": "Bearer" }
        );
        return;
      }

      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      const mcpServer = new PageSpeedInsightsServer(sharedClient);

      res.on("close", () => {
        void transport.close().catch(() => {});
        void mcpServer.close().catch(() => {});
      });

      try {
        await mcpServer.connectTransport(transport);
        await transport.handleRequest(req, res);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.error({ error: message }, "Error handling Streamable HTTP MCP request");
        if (!res.headersSent) {
          sendJson(res, 500, {
            jsonrpc: "2.0",
            error: { code: -32603, message: "Internal server error" },
            id: null,
          });
        }
      }
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  });

  await new Promise<void>((resolve, reject) => {
    const onError = (err: Error) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(opts.port, host);
  });

  const addr = server.address();
  const actualPort = typeof addr === "object" && addr ? addr.port : opts.port;
  logger.info({ host, port: actualPort }, "PageSpeed Insights Streamable HTTP MCP server listening");

  return server;
}
