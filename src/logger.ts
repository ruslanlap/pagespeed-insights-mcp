import { createRequire } from "node:module";
import pino from "pino";
import { getEnv } from "./env.js";

let logger: pino.Logger;

function createLogger(): pino.Logger {
  const env = getEnv();
  const options: pino.LoggerOptions = {
    level: env.LOG_LEVEL,
    formatters: {
      level(label) {
        return { level: label };
      },
    },
    timestamp: pino.stdTimeFunctions.isoTime,
  };

  // Keep stdout reserved for MCP JSON-RPC in both modes.
  if (env.LOG_PRETTY) {
    try {
      const pretty = createRequire(import.meta.url)("pino-pretty") as typeof import("pino-pretty");
      return pino(options, pretty({ destination: 2, colorize: Boolean(process.stderr.isTTY), ignore: "pid,hostname" }));
    } catch (error) {
      // Published packages and production images don't install this dev dependency.
      if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    }
  }
  return pino(options, pino.destination({ dest: 2, sync: false }));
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