import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

const SOURCE_EXTENSIONS = new Set([
  ".tsx",
  ".jsx",
  ".ts",
  ".js",
  ".astro",
  ".vue",
  ".svelte",
  ".html",
  ".css",
  ".scss",
  ".liquid",
  ".php",
]);

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  ".next",
  ".nuxt",
  ".svelte-kit",
  "coverage",
  ".cache",
]);

const GENERIC_TOKENS = new Set([
  "div",
  "span",
  "img",
  "body",
  "html",
  "main",
  "text",
  "section",
  "header",
  "footer",
  "button",
  "link",
  "index",
  "bundle",
  "chunk",
  "script",
  "style",
  "page",
  "root",
  "container",
]);

const MAX_FILES = 400;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_MATCHES = 5;

export function extractSearchNeedles(tokens: string[]): string[] {
  const needles = new Set<string>();

  for (const raw of tokens) {
    if (!raw || typeof raw !== "string") continue;

    // Extract CSS class names and IDs from selectors
    for (const match of raw.matchAll(/[.#]([a-zA-Z_-][a-zA-Z0-9_-]{2,})/g)) {
      const candidate = match[1];
      if (!GENERIC_TOKENS.has(candidate.toLowerCase())) {
        needles.add(candidate);
      }
    }

    // Extract asset filenames from URLs
    try {
      if (raw.startsWith("http://") || raw.startsWith("https://") || raw.includes("/")) {
        const cleaned = raw.split("?")[0].split("#")[0];
        const base = cleaned.split("/").pop() || "";
        if (base.length >= 4 && !GENERIC_TOKENS.has(base.toLowerCase())) {
          needles.add(base);
        }
      }
    } catch {
      // Ignore malformed token
    }

    // Also include plain multi-char tokens directly if non-generic and free of spaces
    const trimmed = raw.trim();
    if (
      trimmed.length >= 4 &&
      trimmed.length <= 80 &&
      !/[\s<>]/.test(trimmed) &&
      !trimmed.startsWith("http") &&
      !GENERIC_TOKENS.has(trimmed.toLowerCase())
    ) {
      needles.add(trimmed);
    }

    if (needles.size >= 12) break;
  }

  return Array.from(needles).slice(0, 12);
}

function collectSourceFiles(rootDir: string): string[] {
  const files: string[] = [];
  const queue: string[] = [rootDir];

  while (queue.length > 0 && files.length < MAX_FILES) {
    const current = queue.shift()!;
    let entries;
    try {
      entries = readdirSync(current, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (files.length >= MAX_FILES) break;
      if (entry.isDirectory()) {
        if (!IGNORED_DIRS.has(entry.name) && !entry.name.startsWith(".")) {
          queue.push(join(current, entry.name));
        }
      } else if (entry.isFile() && SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) {
        files.push(join(current, entry.name));
      }
    }
  }

  return files;
}

export function findWorkspaceMatches(workspaceDir: string, tokens: string[]): string[] {
  try {
    if (!workspaceDir || !existsSync(workspaceDir) || !statSync(workspaceDir).isDirectory()) {
      return [];
    }
  } catch {
    return [];
  }

  const needles = extractSearchNeedles(tokens);
  if (needles.length === 0) return [];

  const files = collectSourceFiles(workspaceDir);
  const matches: string[] = [];
  const seen = new Set<string>();

  for (const filePath of files) {
    if (matches.length >= MAX_MATCHES) break;
    try {
      const stat = statSync(filePath);
      if (stat.size > MAX_FILE_BYTES) continue;

      const content = readFileSync(filePath, "utf8");
      if (!needles.some((needle) => content.includes(needle))) continue;

      const lines = content.split(/\r?\n/);
      const rel = relative(workspaceDir, filePath).replaceAll("\\", "/");
      for (let i = 0; i < lines.length; i++) {
        if (needles.some((needle) => lines[i].includes(needle))) {
          const hit = `${rel}:${i + 1}`;
          if (!seen.has(hit)) {
            seen.add(hit);
            matches.push(hit);
          }
          break; // One representative line per file keeps output focused
        }
      }
    } catch {
      // Ignore unreadable files
    }
  }

  return matches;
}
