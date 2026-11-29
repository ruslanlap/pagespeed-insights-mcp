import pino from "pino";
import { createRequire } from "module";
import { getEnv } from "./env.js";

let logger: pino.Logger;

function canUsePrettyTransport(): boolean {
  try {
    createRequire(import.meta.url).resolve("pino-pretty");
    return true;
  } catch {
    return false;
  }
}

function createLogger(): pino.Logger {
  const env = getEnv();
  const usePretty = env.LOG_PRETTY === "true" && canUsePrettyTransport();
  
  // For MCP servers, we must write logs to stderr to avoid interfering with JSON-RPC on stdout
  const destination = pino.destination({ 
    dest: 2, // 2 is stderr
    sync: false 
  });
  
  return pino({
    level: env.LOG_LEVEL,
    transport: usePretty ? {
      target: "pino-pretty",
      options: {
        colorize: true,
        translateTime: "yyyy-mm-dd HH:MM:ss",
        ignore: "pid,hostname",
        destination: 2, // Ensure pino-pretty also writes to stderr
      },
    } : undefined,
    formatters: {
      level(label) {
        return { level: label };
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  }, destination);
}

export function getLogger(): pino.Logger {
  if (!logger) {
    logger = createLogger();
  }
  return logger;
}

export function createRequestLogger(correlationId: string, toolName?: string) {
  const baseLogger = getLogger();
  return baseLogger.child({
    correlationId,
    ...(toolName && { toolName }),
  });
}