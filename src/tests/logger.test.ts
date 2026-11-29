import { spawnSync } from "node:child_process";
import { describe, expect, it } from "vitest";

function logFromChild(nodeEnv: string, logPretty?: string) {
  const env: NodeJS.ProcessEnv = { ...process.env, GOOGLE_API_KEY: "test-only-key", LOG_LEVEL: "info", NODE_ENV: nodeEnv };
  delete env.LOG_PRETTY;
  if (logPretty !== undefined) env.LOG_PRETTY = logPretty;
  return spawnSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e",
    'import { getLogger } from "./src/logger.js"; getLogger().info({ sample: 123 }, "logger test");',
  ], { encoding: "utf8", env, timeout: 5000 });
}

describe("MCP logging", () => {
  it.each([undefined, "false"])("writes JSON only to stderr in development with LOG_PRETTY=%s", (logPretty) => {
    const result = logFromChild("development", logPretty);
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(JSON.parse(result.stderr)).toMatchObject({ level: "info", msg: "logger test", sample: 123 });
  });

  it("writes pretty logs only to stderr when explicitly enabled outside development", () => {
    const result = logFromChild("production", "true");
    expect(result.status, result.stderr).toBe(0);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("logger test");
    expect(() => JSON.parse(result.stderr)).toThrow();
  });
});
