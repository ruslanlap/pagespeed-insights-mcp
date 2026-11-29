import { getLogger } from "./logger.js";

const logger = getLogger();

export interface PSICacheMeta {
  scope: "psi";
  url: string;
  strategy: string;
  categories: string[];
  locale: string;
  engine?: string;
  hasExtraHeaders?: boolean;
}

interface CacheEntry<T> {
  data: T;
  expiresAt: number;
  meta?: PSICacheMeta;
}

class SimpleCache {
  private cache = new Map<string, CacheEntry<any>>();
  private readonly defaultTTL = 5 * 60 * 1000; // 5 minutes

  set<T>(key: string, data: T, ttl: number = this.defaultTTL, meta?: PSICacheMeta): void {
    const now = Date.now();
    this.cache.set(key, {
      data,
      expiresAt: now + ttl,
      ...(meta ? { meta } : {}),
    });
    
    logger.debug({ key, ttl }, "Cache entry stored");
  }

  get<T>(key: string): T | null {
    const entry = this.cache.get(key);
    
    if (!entry) {
      logger.debug({ key }, "Cache miss");
      return null;
    }
    
    if (Date.now() > entry.expiresAt) {
      this.cache.delete(key);
      logger.debug({ key }, "Cache entry expired");
      return null;
    }
    
    logger.debug({ key }, "Cache hit");
    return entry.data as T;
  }

  findPSISuperset<T>(
    url: string,
    strategy: string,
    requiredCategories: string[],
    engine: "psi" | "local" = "psi"
  ): T | null {
    const now = Date.now();
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
        continue;
      }
      const meta = entry.meta;
      if (
        meta?.scope === "psi" &&
        meta.url === url &&
        meta.strategy === strategy &&
        (meta.engine ?? "psi") === engine &&
        !meta.hasExtraHeaders &&
        requiredCategories.every((cat) => meta.categories.includes(cat))
      ) {
        logger.debug({ key, url, strategy }, "Superset cache hit");
        return entry.data as T;
      }
    }
    return null;
  }


  clear(): void {
    this.cache.clear();
    logger.debug("Cache cleared");
  }

  size(): number {
    return this.cache.size;
  }

  // Clean up expired entries
  cleanup(): void {
    const now = Date.now();
    let removed = 0;
    
    for (const [key, entry] of this.cache.entries()) {
      if (now > entry.expiresAt) {
        this.cache.delete(key);
        removed++;
      }
    }
    
    if (removed > 0) {
      logger.debug({ removed }, "Cleaned up expired cache entries");
    }
  }
}

// Create cache key for PageSpeed Insights
export function createPSICacheKey(
  url: string,
  strategy: string,
  categories: string[],
  locale: string,
  engine?: "psi" | "local",
  headersKey?: string
): string {
  const base = `psi:${url}:${strategy}:${[...categories].sort().join(",")}:${locale}`;
  if ((!engine || engine === "psi") && !headersKey) return base;
  return `${base}:${engine ?? "psi"}${headersKey ? `:${headersKey}` : ""}`;
}

// Create cache key for CrUX data  
export function createCruxCacheKey(scope: "page" | "origin", url: string, formFactor?: string): string {
  return `crux:${scope}:${url}:${formFactor || "ALL"}`;
}

// Create cache key for CrUX History data
export function createCruxHistoryCacheKey(scope: "page" | "origin", url: string, formFactor?: string): string {
  return `crux-history:${scope}:${url}:${formFactor || "ALL"}`;
}

// Singleton cache instance
export const cache = new SimpleCache();

// Cleanup interval (every 10 minutes)
setInterval(() => {
  cache.cleanup();
}, 10 * 60 * 1000).unref();
