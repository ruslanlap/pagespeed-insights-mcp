import { spawnSync } from "node:child_process";
import { expect, it } from "vitest";

it.each([undefined, "false", "true"])("logs only to stderr in development with LOG_PRETTY=%s", (pretty) => {
  const env: NodeJS.ProcessEnv = { NODE_ENV: "development" };
  if (pretty !== undefined) env.LOG_PRETTY = pretty;

  const { error, status, stdout, stderr } = spawnSync(process.execPath, [
    "--import", "tsx", "--input-type=module", "-e",
    'import { getLogger } from "./src/logger.ts"; getLogger().info("logger probe");',
  ], { env, encoding: "utf8", timeout: 10000 });

  expect(error).toBeUndefined();
  expect(status, stderr).toBe(0);
  expect(stdout).toBe("");
  if (pretty === "true") {
    expect(stderr).toContain("INFO");
    expect(stderr).toContain("logger probe");
    expect(() => JSON.parse(stderr)).toThrow();
  } else {
    expect(JSON.parse(stderr)).toMatchObject({ level: "info", msg: "logger probe" });
  }
});
