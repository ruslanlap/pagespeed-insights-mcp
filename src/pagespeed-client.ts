import pRetry, { AbortError } from "p-retry";
import pLimit from "p-limit";
import { createHash } from "node:crypto";
import { createRequire } from "module";
import { AsyncLocalStorage } from "async_hooks";
import { getEnv } from "./env.js";
import { createRequestLogger } from "./logger.js";
import { cache, createPSICacheKey, createCruxCacheKey, createCruxHistoryCacheKey } from "./cache.js";
import { summariseMultirun } from "./multirun.js";
import { isLocalOrPrivateUrl, runLocalLighthouse } from "./local-lighthouse.js";
import type {
  AnalyzePageSpeedInput,
  CruxSummaryInput,
  OriginCruxInput,
} from "./schemas.js";
import type { CruxHistoryRecord, PageSpeedInsightsResponse } from "./types.js";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };
const USER_AGENT = `pagespeed-insights-mcp/${pkg.version}`;

export type AnalyzePageSpeedClientInput = AnalyzePageSpeedInput & {
  allowSupersetCache?: boolean;
};

interface RequestContext {
  signal?: AbortSignal;
  onProgress?: () => void;
}

function hashHeaders(headers: Record<string, string>): string {
  const canonical = Object.keys(headers)
    .sort()
    .map((k) => [k, headers[k]]);
  return createHash("sha256").update(JSON.stringify(canonical)).digest("hex").slice(0, 12);
}

export class PageSpeedClient {
  private readonly apiKey: string | undefined;
  private readonly timeout: number;
  private readonly retryAttempts: number;
  private readonly limiter: ReturnType<typeof pLimit>;
  private readonly cacheTTL: number;
  private readonly requestContext = new AsyncLocalStorage<RequestContext>();

  constructor() {
    const env = getEnv();
    this.apiKey = env.GOOGLE_API_KEY;
    this.timeout = env.REQUEST_TIMEOUT;
    this.retryAttempts = env.RETRY_ATTEMPTS;
    this.cacheTTL = env.CACHE_TTL * 1000; // Convert to milliseconds
    this.limiter = pLimit(env.MAX_CONCURRENCY);
  }

  // Strip the API key out of anything that may end up in logs or error traces.
  private redact(text: string): string {
    if (!this.apiKey) return text;
    return text.replaceAll(this.apiKey, "[REDACTED]");
  }

  private sanitizedError(error: unknown): Error {
    const message = error instanceof Error ? error.message : "Unknown error";
    const sanitized = new Error(this.redact(message));
    sanitized.name = error instanceof Error ? error.name : "Error";
    return sanitized;
  }

  /** Binds MCP cancellation and optional progress callback to every PSI/CrUX request in this tool call. */
  withSignal<T>(
    signal: AbortSignal | undefined,
    operation: () => Promise<T>,
    onProgress?: () => void
  ): Promise<T> {
    return this.requestContext.run({ signal, onProgress }, operation);
  }

  /** Fires the active request's progress callback if bound via withSignal. */
  notifyProgress(): void {
    this.requestContext.getStore()?.onProgress?.();
  }

  private requestSignal(controller: AbortController): AbortSignal {
    const signal = this.requestContext.getStore()?.signal;
    return signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  }

  private cancelledError(): Error {
    // p-retry v9 aborts only on `instanceof AbortError`; a plain Error named
    // "AbortError" would be retried until the budget is exhausted.
    return new AbortError("Request cancelled by the MCP client.");
  }

  private async makeRequest(url: string, correlationId: string): Promise<any> {
    const logger = createRequestLogger(correlationId, "psi-request");

    return pRetry(
      async (attempt) => {
        if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();
        logger.debug({ attempt, url: this.redact(url) }, "Making PSI request");

        const controller = new AbortController();
        const timeoutId = setTimeout(() => controller.abort(), this.timeout);

        try {
          const response = await fetch(url, {
            signal: this.requestSignal(controller),
            headers: {
              "User-Agent": USER_AGENT,
            },
          });

          if (!response.ok) {
            const errorText = await response.text();
            if (!this.apiKey && response.status === 429) {
              const quotaError = new Error(
                "PSI API error: 429 Too Many Requests - Anonymous quota exceeded. Set GOOGLE_API_KEY (free at https://console.cloud.google.com/apis/credentials/key/) for higher limits."
              );
              quotaError.name = "ClientError";
              throw quotaError;
            }
            const error = new Error(`PSI API error: ${response.status} ${response.statusText} - ${errorText}`);

            // Don't retry on client errors (4xx)
            if (response.status >= 400 && response.status < 500) {
              error.name = "ClientError";
            }

            throw error;
          }

          const data = await response.json();
          if (!data?.lighthouseResult || typeof data.lighthouseResult !== "object" || Array.isArray(data.lighthouseResult)) {
            throw new Error("Invalid PSI API response: missing Lighthouse result");
          }
          if (data?.lighthouseResult?.runtimeError) {
            throw new Error(
              `Lighthouse could not analyze this page: ${data.lighthouseResult.runtimeError.message || data.lighthouseResult.runtimeError.code || "unknown runtime error"}`
            );
          }
          logger.info(
            {
              url: new URL(url).searchParams.get("url"),
              strategy: new URL(url).searchParams.get("strategy"),
              responseSize: JSON.stringify(data).length,
            },
            "PSI request successful"
          );

          return data;
        } catch (error) {
          const sanitized = this.sanitizedError(error);
          const errorMessage = sanitized.message;
          logger.warn({ attempt, error: this.redact(errorMessage) }, "PSI request failed");
          // p-retry v9: stop retrying 4xx/cancellations by throwing AbortError;
          // pRetry unwraps it and rejects with `sanitized` (name preserved).
          if (sanitized.name === "ClientError" || sanitized.name === "AbortError") {
            throw new AbortError(sanitized);
          }
          throw sanitized;
        } finally {
          clearTimeout(timeoutId);
        }
      },
      {
        retries: this.retryAttempts,
        factor: 2,
        minTimeout: 1000,
        maxTimeout: 10000,
      }
    );
  }

  async analyzePageSpeed(
    input: AnalyzePageSpeedClientInput,
    correlationId: string,
    onRunComplete?: () => void
  ): Promise<PageSpeedInsightsResponse> {
    if (input.strategy === "both") {
      const group = new AbortController();
      const onProgress = this.requestContext.getStore()?.onProgress;
      return this.withSignal(this.requestSignal(group), async () => {
        try {
          const [mobile, desktop] = await Promise.all([
            this.analyzePageSpeed({ ...input, strategy: "mobile" }, correlationId, onRunComplete),
            this.analyzePageSpeed({ ...input, strategy: "desktop" }, correlationId, onRunComplete),
          ]);
          return { ...mobile, desktopResult: desktop };
        } catch (error) {
          group.abort();
          throw error;
        }
      }, onProgress);
    }

    const logger = createRequestLogger(correlationId, "analyze-page-speed");
    const runs = Math.max(1, Math.min(5, input.runs ?? 1));
    const categories = input.category || ["performance"];
    const strategy = input.strategy;

    const isLocalTarget = isLocalOrPrivateUrl(input.url);
    const effectiveEngine: "psi" | "local" =
      !input.engine || input.engine === "auto"
        ? isLocalTarget
          ? "local"
          : "psi"
        : input.engine;

    if (effectiveEngine === "psi" && isLocalTarget) {
      const err = new Error(
        `Google PageSpeed Insights cloud API cannot reach local or private URL '${input.url}'. Use engine="local" or engine="auto" with local Lighthouse.`
      );
      err.name = "ClientError";
      throw err;
    }

    const headersKey =
      input.extraHeaders && Object.keys(input.extraHeaders).length > 0
        ? hashHeaders(input.extraHeaders)
        : undefined;
    const cacheKey = createPSICacheKey(
      input.url,
      strategy,
      categories,
      input.locale,
      effectiveEngine,
      headersKey
    );
    const reportProgress = onRunComplete ?? this.requestContext.getStore()?.onProgress;

    const readCachedSingleRun = (): PageSpeedInsightsResponse | null => {
      if (runs !== 1) return null;
      const exact = cache.get<PageSpeedInsightsResponse>(cacheKey);
      if (exact) return exact;
      if (input.allowSupersetCache && !headersKey) {
        return cache.findPSISuperset<PageSpeedInsightsResponse>(
          input.url,
          strategy,
          categories,
          effectiveEngine
        );
      }
      return null;
    };

    const writeCachedSingleRun = (data: PageSpeedInsightsResponse): void => {
      if (runs !== 1) return;
      cache.set(cacheKey, data, this.cacheTTL, {
        scope: "psi",
        url: input.url,
        strategy,
        categories: [...categories],
        locale: input.locale,
        engine: effectiveEngine,
        hasExtraHeaders: Boolean(headersKey),
      });
    };

    if (effectiveEngine === "local") {
      const firstRun = await this.limiter(async () => {
        if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();
        const cached = readCachedSingleRun();
        if (cached) {
          logger.debug("Cache hit for local Lighthouse request");
          return cached;
        }
        logger.info({ url: input.url, strategy, runs }, "Starting local Lighthouse analysis");
        const data = await runLocalLighthouse({
          url: input.url,
          strategy,
          categories,
          locale: input.locale,
          timeout: this.timeout,
          signal: this.requestContext.getStore()?.signal,
          extraHeaders: input.extraHeaders,
        });
        writeCachedSingleRun(data);
        return data;
      });

      if (runs === 1) {
        return firstRun;
      }

      const all: PageSpeedInsightsResponse[] = [firstRun];
      reportProgress?.();
      for (let i = 1; i < runs; i++) {
        if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();
        try {
          const nextRun = await this.limiter(async () => {
            if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();
            return runLocalLighthouse({
              url: input.url,
              strategy,
              categories,
              locale: input.locale,
              timeout: this.timeout,
              signal: this.requestContext.getStore()?.signal,
              extraHeaders: input.extraHeaders,
            });
          });
          all.push(nextRun);
          reportProgress?.();
        } catch (e) {
          if (e instanceof Error && e.name === "AbortError") throw e;
          logger.warn(
            { run: i + 1, error: e instanceof Error ? e.message : String(e) },
            "Local run failed, continuing with fewer"
          );
        }
      }
      const multirun = summariseMultirun(all);
      multirun.stats.requested = runs;
      return { ...all[0], multirun };
    }

    const url = new URL("https://www.googleapis.com/pagespeedonline/v5/runPagespeed");
    url.searchParams.set("url", input.url);
    if (this.apiKey) {
      url.searchParams.set("key", this.apiKey);
    }
    url.searchParams.set("strategy", strategy);
    url.searchParams.set("locale", input.locale);

    if (categories.length > 0) {
      [...categories].sort().forEach((cat: string) => url.searchParams.append("category", cat));
    }

    // Acquire limiter ONLY for HTTP calls so the 65-second inter-run cooldown
    // does not starve concurrent requests.
    const firstData = await this.limiter(async () => {
      if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();

      const cached = readCachedSingleRun();
      if (cached) {
        logger.debug("Cache hit for PSI request");
        return cached;
      }

      logger.info({ url: input.url, strategy, runs }, "Starting PSI analysis");
      const data = (await this.makeRequest(url.toString(), correlationId)) as PageSpeedInsightsResponse;
      writeCachedSingleRun(data);
      return data;
    });

    if (runs === 1) {
      return firstData;
    }

    // Multirun: collect N analyses, wait out Google's ~1min re-analysis
    // window between calls so runs are genuinely distinct.
    const all: PageSpeedInsightsResponse[] = [firstData];
    reportProgress?.();
    for (let i = 1; i < runs; i++) {
      await new Promise<void>((resolve, reject) => {
        const signal = this.requestContext.getStore()?.signal;
        if (signal?.aborted) return reject(this.cancelledError());
        const onAbort = () => {
          clearTimeout(timer);
          reject(this.cancelledError());
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }, 65_000);
        signal?.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const nextData = await this.limiter(async () => {
          if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();
          return (await this.makeRequest(url.toString(), correlationId)) as PageSpeedInsightsResponse;
        });
        all.push(nextData);
        reportProgress?.();
      } catch (e) {
        if (e instanceof Error && e.name === "AbortError") throw e;
        logger.warn(
          { run: i + 1, error: e instanceof Error ? e.message : String(e) },
          "Run failed, continuing with fewer"
        );
      }
    }
    const multirun = summariseMultirun(all);
    multirun.stats.requested = runs;
    return { ...all[0], multirun };
  }

  // Shared CrUX POST with retry. Limiter acquired HERE only;
  // callers must not wrap in this.limiter (nested acquisition deadlocks at limit 1).
  private async cruxPost(
    body: Record<string, unknown>,
    correlationId: string,
    label: string,
    endpoint: "records:queryRecord" | "records:queryHistoryRecord" = "records:queryRecord"
  ): Promise<any> {
    const logger = createRequestLogger(correlationId, label);
    return this.limiter(async () => {
      if (this.requestContext.getStore()?.signal?.aborted) throw this.cancelledError();
      if (!this.apiKey) {
        const err = new Error(
          "GOOGLE_API_KEY is required for Chrome UX Report (CrUX) field data. Get a free API key at https://console.cloud.google.com/apis/credentials/key/."
        );
        err.name = "ClientError";
        throw err;
      }

      const url = `https://chromeuxreport.googleapis.com/v1/${endpoint}?key=${this.apiKey}`;
      return pRetry(
        async () => {
          const controller = new AbortController();
          const timeoutId = setTimeout(() => controller.abort(), this.timeout);
          try {
            const response = await fetch(url, {
              method: "POST",
              headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
              body: JSON.stringify(body),
              signal: this.requestSignal(controller),
            });
            if (response.status === 404) return {};
            if (!response.ok) {
              const errorText = await response.text();
              const error = new Error(`CrUX API error: ${response.status} ${response.statusText} - ${errorText}`);
              // 403 from CrUX is almost always the API not being enabled on the key's project.
              if (response.status === 403) {
                error.message += " Hint: enable the Chrome UX Report API on the key's project (https://console.cloud.google.com/apis/library/chromeuxreport.googleapis.com) and check the key's API restrictions.";
              }
              if (response.status >= 400 && response.status < 500) error.name = "ClientError";
              throw error;
            }
            return await response.json();
          } catch (error) {
            const sanitized = this.sanitizedError(error);
            const msg = sanitized.message;
            logger.warn({ error: this.redact(msg) }, `${label} failed`);
            if (sanitized.name === "ClientError" || sanitized.name === "AbortError") {
              throw new AbortError(sanitized); // p-retry v9: no retry for 4xx/cancellations
            }
            throw sanitized;
          } finally {
            clearTimeout(timeoutId);
          }
        },
        {
          retries: this.retryAttempts,
          factor: 2,
          minTimeout: 1000,
          maxTimeout: 10000,
        }
      );
    });
  }

  async getCruxData(input: CruxSummaryInput, correlationId: string): Promise<any> {
    const logger = createRequestLogger(correlationId, "crux-summary");
    const cacheKey = createCruxCacheKey("page", input.url, input.formFactor);

    const cached = cache.get(cacheKey);
    if (cached) {
      logger.debug("Cache hit for CrUX request");
      return cached;
    }

    logger.info({ url: input.url }, "Fetching CrUX data");

    const requestBody = {
      url: input.url,
      ...(input.formFactor && { formFactor: input.formFactor }),
    };
    const data = await this.cruxPost(requestBody, correlationId, "crux-summary");
    cache.set(cacheKey, data, this.cacheTTL);

    logger.info({ url: input.url }, "CrUX request successful");
    return data;
  }

  async getOriginCruxData(input: OriginCruxInput, correlationId: string): Promise<any> {
    const logger = createRequestLogger(correlationId, "origin-crux");
    const cacheKey = createCruxCacheKey("origin", input.origin, input.formFactor);

    const cached = cache.get(cacheKey);
    if (cached) {
      logger.debug("Cache hit for origin CrUX request");
      return cached;
    }

    logger.info({ origin: input.origin }, "Fetching origin CrUX data");

    const requestBody: Record<string, unknown> = { origin: input.origin };
    if (input.formFactor && input.formFactor !== "ALL") requestBody.formFactor = input.formFactor;

    const data = await this.cruxPost(requestBody, correlationId, "origin-crux");
    cache.set(cacheKey, data, this.cacheTTL);

    logger.info({ origin: input.origin }, "Origin CrUX request successful");
    return data;
  }

  async getCruxHistoryData(
    input: { scope: "page" | "origin"; url: string; formFactor?: string },
    correlationId: string
  ): Promise<CruxHistoryRecord> {
    const logger = createRequestLogger(correlationId, "crux-history");
    const cacheKey = createCruxHistoryCacheKey(input.scope, input.url, input.formFactor);

    const cached = cache.get<CruxHistoryRecord>(cacheKey);
    if (cached) {
      logger.debug("Cache hit for CrUX history request");
      return cached;
    }

    logger.info({ url: input.url, scope: input.scope }, "Fetching CrUX history data");

    const requestBody: Record<string, unknown> = {
      [input.scope === "origin" ? "origin" : "url"]: input.url,
    };
    if (input.formFactor && input.formFactor !== "ALL") {
      requestBody.formFactor = input.formFactor;
    }

    const data = await this.cruxPost(
      requestBody,
      correlationId,
      "crux-history",
      "records:queryHistoryRecord"
    );
    cache.set(cacheKey, data, this.cacheTTL);

    logger.info({ url: input.url, scope: input.scope }, "CrUX history request successful");
    return data;
  }
}
