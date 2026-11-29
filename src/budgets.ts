import { existsSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { z } from "zod";
import type { PageSpeedInsightsResponse, PerformanceBudget } from "./types.js";

export const PerformanceBudgetSchema = z
  .object({
    performanceScore: z.number().finite().min(0).max(100).optional(),
    lcp: z.number().finite().min(0).optional(),
    cls: z.number().finite().min(0).optional(),
    tbt: z.number().finite().min(0).optional(),
    fcp: z.number().finite().min(0).optional(),
    si: z.number().finite().min(0).optional(),
    ttfb: z.number().finite().min(0).optional(),
    totalByteWeight: z.number().finite().min(0).optional(),
  })
  .strict();

export const ProjectConfigSchema = z
  .object({
    budget: PerformanceBudgetSchema.optional(),
    budgets: z.record(z.string(), PerformanceBudgetSchema).optional(),
    strategy: z.enum(["mobile", "desktop"]).optional(),
    baselinesDir: z.string().min(1).optional(),
  })
  .strict();

export type ProjectConfig = z.infer<typeof ProjectConfigSchema>;

export interface BudgetCheck {
  metric: keyof PerformanceBudget;
  label: string;
  actual: number | null;
  limit: number;
  comparator: ">=" | "<=";
  unit: string;
  passed: boolean;
}

export interface BudgetEvaluationResult {
  passed: boolean;
  checks: BudgetCheck[];
  violations: BudgetCheck[];
}

export function loadProjectConfig(
  cwd: string = process.cwd(),
  explicitPath?: string
): ProjectConfig | null {
  const targetPath = explicitPath
    ? isAbsolute(explicitPath)
      ? explicitPath
      : join(cwd, explicitPath)
    : join(cwd, ".pagespeed.json");

  if (!existsSync(targetPath)) {
    if (explicitPath) {
      throw new Error(`Project config file not found: ${targetPath}`);
    }
    return null;
  }

  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(targetPath, "utf8"));
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Failed to parse config file ${targetPath}: ${detail}`);
  }

  const parsed = ProjectConfigSchema.safeParse(raw);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new Error(`Invalid config in ${targetPath}: ${issues}`);
  }

  return parsed.data;
}

export function resolveBudget(
  config: ProjectConfig | null,
  targetUrl?: string,
  overrides?: PerformanceBudget
): PerformanceBudget | undefined {
  let matchedRouteBudget: PerformanceBudget | undefined;
  if (config?.budgets && targetUrl) {
    if (config.budgets[targetUrl]) {
      matchedRouteBudget = config.budgets[targetUrl];
    } else {
      try {
        const parsed = new URL(targetUrl);
        matchedRouteBudget = config.budgets[parsed.pathname];
      } catch {
        // Ignore unparseable URL; exact lookup already ran
      }
    }
  }

  const merged: PerformanceBudget = {
    ...(config?.budget ?? {}),
    ...(matchedRouteBudget ?? {}),
    ...(overrides ?? {}),
  };

  return Object.keys(merged).length > 0 ? merged : undefined;
}

interface BudgetRule {
  key: keyof PerformanceBudget;
  label: string;
  auditId?: string;
  comparator: ">=" | "<=";
  unit: string;
}

const BUDGET_RULES: BudgetRule[] = [
  { key: "performanceScore", label: "Performance Score", comparator: ">=", unit: "/100" },
  { key: "lcp", label: "LCP", auditId: "largest-contentful-paint", comparator: "<=", unit: "ms" },
  { key: "cls", label: "CLS", auditId: "cumulative-layout-shift", comparator: "<=", unit: "" },
  { key: "tbt", label: "TBT", auditId: "total-blocking-time", comparator: "<=", unit: "ms" },
  { key: "fcp", label: "FCP", auditId: "first-contentful-paint", comparator: "<=", unit: "ms" },
  { key: "si", label: "Speed Index", auditId: "speed-index", comparator: "<=", unit: "ms" },
  { key: "ttfb", label: "TTFB", auditId: "server-response-time", comparator: "<=", unit: "ms" },
  { key: "totalByteWeight", label: "Total Byte Weight", auditId: "total-byte-weight", comparator: "<=", unit: "bytes" },
];

function extractMetricActual(
  data: PageSpeedInsightsResponse,
  rule: BudgetRule
): number | null {
  const mr = (data as any).multirun as
    | {
        scores?: Record<string, { median?: number } | null>;
        metrics?: Record<string, { median?: number } | null>;
      }
    | undefined;

  if (rule.key === "performanceScore") {
    const medianScore = mr?.scores?.performance?.median;
    if (typeof medianScore === "number" && Number.isFinite(medianScore)) {
      return Math.round(medianScore);
    }
    const rawScore = data.lighthouseResult?.categories?.performance?.score;
    return typeof rawScore === "number" && Number.isFinite(rawScore)
      ? Math.round(rawScore * 100)
      : null;
  }

  if (!rule.auditId) return null;

  const medianMetric = mr?.metrics?.[rule.auditId]?.median;
  if (typeof medianMetric === "number" && Number.isFinite(medianMetric)) {
    return medianMetric;
  }

  const rawMetric = data.lighthouseResult?.audits?.[rule.auditId]?.numericValue;
  return typeof rawMetric === "number" && Number.isFinite(rawMetric) ? rawMetric : null;
}

export function evaluateBudget(
  data: PageSpeedInsightsResponse,
  budget: PerformanceBudget
): BudgetEvaluationResult {
  const checks: BudgetCheck[] = [];

  for (const rule of BUDGET_RULES) {
    const limit = budget[rule.key];
    if (limit === undefined) continue;

    const actual = extractMetricActual(data, rule);
    const passed =
      actual !== null &&
      (rule.comparator === ">=" ? actual >= limit : actual <= limit);

    checks.push({
      metric: rule.key,
      label: rule.label,
      actual,
      limit,
      comparator: rule.comparator,
      unit: rule.unit,
      passed,
    });
  }

  const violations = checks.filter((c) => !c.passed);
  return {
    passed: violations.length === 0,
    checks,
    violations,
  };
}

function formatBudgetValue(value: number | null, unit: string): string {
  if (value === null) return "N/A";
  if (unit === "bytes") {
    return `${(value / 1024).toFixed(1)} KB (${Math.round(value)} B)`;
  }
  if (unit === "") {
    return String(Number(value.toFixed(3)));
  }
  if (unit === "/100") {
    return `${Math.round(value)}/100`;
  }
  return `${Math.round(value)} ${unit}`;
}

export function formatBudgetReport(evaluation: BudgetEvaluationResult): string {
  const header = evaluation.passed
    ? "## 🎯 Performance Budget Gate: ✅ PASSED"
    : `## 🎯 Performance Budget Gate: ❌ FAILED (${evaluation.violations.length} violation${evaluation.violations.length === 1 ? "" : "s"})`;

  if (evaluation.checks.length === 0) {
    return `${header}\n\nNo budget thresholds configured.\n`;
  }

  let out = `${header}\n\n`;
  out += `| Metric | Actual | Budget | Status |\n`;
  out += `| :--- | :---: | :---: | :---: |\n`;

  for (const check of evaluation.checks) {
    const actualStr = formatBudgetValue(check.actual, check.unit);
    const limitStr = `${check.comparator} ${formatBudgetValue(check.limit, check.unit)}`;
    const statusStr = check.passed ? "✅ Pass" : "❌ Fail";
    out += `| **${check.label}** | \`${actualStr}\` | \`${limitStr}\` | ${statusStr} |\n`;
  }

  return out;
}
