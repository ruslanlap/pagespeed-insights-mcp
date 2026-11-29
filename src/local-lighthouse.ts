import { spawn } from "node:child_process";
import { accessSync, constants } from "node:fs";
import { delimiter, join } from "node:path";
import { AbortError } from "p-retry";
import type { PageSpeedInsightsResponse } from "./types.js";

export interface LocalLighthouseOptions {
  url: string;
  strategy: "mobile" | "desktop";
  categories: string[];
  locale: string;
  timeout: number;
  signal?: AbortSignal;
  extraHeaders?: Record<string, string>;
}

export type LocalLighthouseRunner = (opts: LocalLighthouseOptions) => Promise<PageSpeedInsightsResponse>;

let customRunner: LocalLighthouseRunner | null = null;

/** Override the local Lighthouse execution strategy (primarily for tests). */
export function setLocalLighthouseRunner(runner: LocalLighthouseRunner | null): void {
  customRunner = runner;
}

/**
 * Returns true when the URL targets localhost, loopback, private RFC1918 networks,
 * or local/internal DNS suffixes that Google's cloud PSI service cannot reach.
 */
export function isLocalOrPrivateUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, "");
    if (!host) return false;
    if (host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "0.0.0.0") {
      return true;
    }
    if (/^127\./.test(host) || /^10\./.test(host) || /^192\.168\./.test(host)) {
      return true;
    }
    if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(host)) {
      return true;
    }
    return (
      host.endsWith(".localhost") ||
      host.endsWith(".local") ||
      host.endsWith(".internal") ||
      host.endsWith(".test")
    );
  } catch {
    return false;
  }
}

function isExecutable(filePath: string): boolean {
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findInPath(binaryNames: string[]): string | null {
  const pathEnv = process.env.PATH || "";
  const dirs = pathEnv.split(delimiter).filter(Boolean);
  for (const name of binaryNames) {
    for (const dir of dirs) {
      const candidate = join(dir, name);
      if (isExecutable(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function findChromeBinary(): string | null {
  const envPath = process.env.CHROME_PATH;
  if (envPath && isExecutable(envPath)) {
    return envPath;
  }
  const fromPath = findInPath([
    "google-chrome",
    "google-chrome-stable",
    "chromium",
    "chromium-browser",
  ]);
  if (fromPath) return fromPath;

  const wellKnown = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  return wellKnown.find(isExecutable) ?? null;
}

function findLighthouseBinary(): string | null {
  const localBin = join(process.cwd(), "node_modules", ".bin", "lighthouse");
  if (isExecutable(localBin)) return localBin;
  return findInPath(["lighthouse"]);
}

function missingDependencyError(): Error {
  const err = new Error(
    "Local Lighthouse analysis requires Chrome/Chromium (set CHROME_PATH) and the Lighthouse CLI ('npm install -g lighthouse'). Use a public URL for cloud PageSpeed Insights or install Lighthouse locally."
  );
  err.name = "ClientError";
  return err;
}

export async function defaultLocalLighthouseRunner(
  opts: LocalLighthouseOptions
): Promise<PageSpeedInsightsResponse> {
  if (opts.signal?.aborted) {
    throw new AbortError("Request cancelled by the MCP client.");
  }

  const chromePath = findChromeBinary();
  const lighthouseBin = findLighthouseBinary();
  if (!chromePath || !lighthouseBin) {
    throw missingDependencyError();
  }

  const args = [
    opts.url,
    "--output=json",
    "--output-path=stdout",
    "--quiet",
    "--chrome-flags=--headless=new --no-sandbox --disable-gpu",
    `--only-categories=${opts.categories.join(",")}`,
    `--locale=${opts.locale}`,
    ...(opts.strategy === "desktop" ? ["--preset=desktop"] : []),
    ...(opts.extraHeaders ? [`--extra-headers=${JSON.stringify(opts.extraHeaders)}`] : []),
  ];

  const stdout = await new Promise<string>((resolve, reject) => {
    const child = spawn(lighthouseBin, args, {
      env: { ...process.env, CHROME_PATH: chromePath },
      stdio: ["ignore", "pipe", "pipe"],
    });

    let out = "";
    let errText = "";
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };

    const onAbort = () => {
      child.kill("SIGKILL");
      fail(new AbortError("Request cancelled by the MCP client."));
    };

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      fail(new AbortError(`Local Lighthouse timed out after ${opts.timeout}ms.`));
    }, opts.timeout);

    opts.signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer | string) => {
      out += chunk.toString();
    });

    child.stderr.on("data", (chunk: Buffer | string) => {
      errText += chunk.toString();
    });

    child.on("error", (error) => {
      fail(error);
    });

    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (code !== 0) {
        reject(new Error(`Local Lighthouse exited with code ${code}: ${errText.trim() || "unknown error"}`));
        return;
      }
      resolve(out);
    });
  });

  let lhr: any;
  try {
    lhr = JSON.parse(stdout);
  } catch {
    throw new Error("Local Lighthouse produced invalid JSON output.");
  }

  if (lhr?.runtimeError) {
    throw new Error(
      `Lighthouse could not analyze this page: ${lhr.runtimeError.message || lhr.runtimeError.code || "unknown runtime error"}`
    );
  }

  if (!lhr || typeof lhr !== "object" || !lhr.categories || !lhr.audits) {
    throw new Error("Invalid local Lighthouse result: missing categories or audits.");
  }

  return {
    kind: "lighthouse#localResult",
    id: opts.url,
    analysisUTCTimestamp: lhr.fetchTime || new Date().toISOString(),
    lighthouseResult: lhr,
  };
}

export async function runLocalLighthouse(
  opts: LocalLighthouseOptions
): Promise<PageSpeedInsightsResponse> {
  if (customRunner) {
    if (opts.signal?.aborted) {
      throw new AbortError("Request cancelled by the MCP client.");
    }
    return customRunner(opts);
  }
  return defaultLocalLighthouseRunner(opts);
}
