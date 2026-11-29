import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { validateEnv } from "./env.js";
import { getLogger } from "./logger.js";
import { PageSpeedInsightsServer } from "./index.js";
import { PageSpeedClient } from "./pagespeed-client.js";
import { startHttpServer } from "./http-server.js";
import { UrlSchema } from "./schemas.js";
import {
  evaluateBudget,
  formatBudgetReport,
  loadProjectConfig,
  resolveBudget,
} from "./budgets.js";
import { compareBaselines, getBaseline, saveBaseline, type RangeVerdict } from "./baselines.js";
import type { PerformanceBudget } from "./types.js";

const pkg = createRequire(import.meta.url)("../package.json") as { version: string };

export interface CliOutcome {
  code: number;
  keepAlive: boolean;
}

const HELP_TEXT = `pagespeed-insights-mcp v${pkg.version}

Usage:
  pagespeed-insights-mcp                     Start MCP server over stdio (default)
  pagespeed-insights-mcp --http [options]    Start Streamable HTTP MCP server
  pagespeed-insights-mcp check <url> [opts]  Run CI performance budget & regression check
  pagespeed-insights-mcp --help | -h         Show this help message
  pagespeed-insights-mcp --version | -v      Print package version

HTTP server options:
  --port <number>       Port to bind (default: PORT env or 3000)
  --host <address>      Host to bind (default: HOST env or 127.0.0.1)

CI check options:
  --strategy <mobile|desktop>   Lighthouse strategy (default: .pagespeed.json or mobile)
  --runs <1-5>                  Measurement runs (default: 1, or 3 with --baseline)
  --engine <auto|psi|local>     Analysis engine (default: auto)
  --budget <path>               Path to .pagespeed.json config file
  --min-score <0-100>           Minimum Lighthouse performance score
  --max-lcp <ms>                Maximum LCP in milliseconds
  --max-cls <number>            Maximum CLS (unitless)
  --max-tbt <ms>                Maximum TBT in milliseconds
  --max-fcp <ms>                Maximum FCP in milliseconds
  --max-ttfb <ms>               Maximum TTFB in milliseconds
  --max-bytes <bytes>           Maximum total transfer size in bytes
  --max-js-bytes <bytes>        Maximum JavaScript transfer bytes
  --max-image-bytes <bytes>     Maximum image transfer bytes
  --baseline                    Compare against stored baseline (fails on regression)
  --save-baseline               Record or overwrite stored baseline from this run
  --json                        Output machine-readable JSON instead of Markdown
`;

async function writeStream(stream: NodeJS.WriteStream, text: string): Promise<void> {
  await new Promise<void>((resolve) => {
    stream.write(text, () => resolve());
  });
}

function parseNumFlag(raw: string, flag: string): number {
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) {
    throw new Error(`Invalid numeric value '${raw}' for ${flag}`);
  }
  return num;
}

interface ParsedCheckArgs {
  url: string;
  strategy?: "mobile" | "desktop";
  runs?: number;
  engine?: "auto" | "psi" | "local";
  budgetPath?: string;
  budgetOverrides: PerformanceBudget;
  useBaseline: boolean;
  saveBaselineFlag: boolean;
  json: boolean;
}

function parseFlagValue(
  argv: string[],
  idx: number,
  arg: string
): { flag: string; value?: string; consumedNext: boolean } {
  const eqIdx = arg.indexOf("=");
  if (eqIdx !== -1) {
    return { flag: arg.slice(0, eqIdx), value: arg.slice(eqIdx + 1), consumedNext: false };
  }
  return { flag: arg, value: argv[idx + 1], consumedNext: true };
}

function parseCheckArgs(args: string[]): ParsedCheckArgs {
  let url = "";
  let strategy: "mobile" | "desktop" | undefined;
  let runs: number | undefined;
  let engine: "auto" | "psi" | "local" | undefined;
  let budgetPath: string | undefined;
  const budgetOverrides: PerformanceBudget = {};
  let useBaseline = false;
  let saveBaselineFlag = false;
  let json = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!arg.startsWith("-")) {
      if (!url) {
        url = arg;
        continue;
      }
      throw new Error(`Unexpected positional argument: ${arg}`);
    }

    if (arg === "--baseline") {
      useBaseline = true;
      continue;
    }
    if (arg === "--save-baseline") {
      saveBaselineFlag = true;
      continue;
    }
    if (arg === "--json") {
      json = true;
      continue;
    }

    const { flag, value, consumedNext } = parseFlagValue(args, i, arg);
    const requireValue = () => {
      if (value === undefined || value === "" || (consumedNext && value.startsWith("-"))) {
        throw new Error(`Missing value for ${flag}`);
      }
      if (consumedNext) i++;
      return value;
    };

    switch (flag) {
      case "--strategy": {
        const v = requireValue();
        if (v !== "mobile" && v !== "desktop") {
          throw new Error(`Invalid strategy '${v}'. Expected 'mobile' or 'desktop'.`);
        }
        strategy = v;
        break;
      }
      case "--runs": {
        const n = Math.trunc(parseNumFlag(requireValue(), "--runs"));
        if (n < 1 || n > 5) {
          throw new Error("--runs must be an integer between 1 and 5.");
        }
        runs = n;
        break;
      }
      case "--engine": {
        const v = requireValue();
        if (v !== "auto" && v !== "psi" && v !== "local") {
          throw new Error(`Invalid engine '${v}'. Expected 'auto', 'psi', or 'local'.`);
        }
        engine = v;
        break;
      }
      case "--budget":
        budgetPath = requireValue();
        break;
      case "--min-score": {
        const s = parseNumFlag(requireValue(), "--min-score");
        if (s > 100) throw new Error("--min-score must be between 0 and 100.");
        budgetOverrides.performanceScore = s;
        break;
      }
      case "--max-lcp":
        budgetOverrides.lcp = parseNumFlag(requireValue(), "--max-lcp");
        break;
      case "--max-cls":
        budgetOverrides.cls = parseNumFlag(requireValue(), "--max-cls");
        break;
      case "--max-tbt":
        budgetOverrides.tbt = parseNumFlag(requireValue(), "--max-tbt");
        break;
      case "--max-fcp":
        budgetOverrides.fcp = parseNumFlag(requireValue(), "--max-fcp");
        break;
      case "--max-ttfb":
        budgetOverrides.ttfb = parseNumFlag(requireValue(), "--max-ttfb");
        break;
      case "--max-bytes":
        budgetOverrides.totalByteWeight = parseNumFlag(requireValue(), "--max-bytes");
        break;
      case "--max-js-bytes":
        budgetOverrides.jsBytes = parseNumFlag(requireValue(), "--max-js-bytes");
        break;
      case "--max-image-bytes":
        budgetOverrides.imageBytes = parseNumFlag(requireValue(), "--max-image-bytes");
        break;
      default:
        throw new Error(`Unknown option: ${flag}`);
    }
  }

  const parsedUrl = UrlSchema.safeParse(url);
  if (!parsedUrl.success) {
    throw new Error(
      url
        ? `Invalid URL '${url}': ${parsedUrl.error.issues[0]?.message || "must be http(s)"}`
        : "Missing target URL. Usage: pagespeed-insights-mcp check <url> [options]"
    );
  }

  return {
    url: parsedUrl.data,
    strategy,
    runs,
    engine,
    budgetPath,
    budgetOverrides,
    useBaseline,
    saveBaselineFlag,
    json,
  };
}

function parseHttpArgs(args: string[]): { port: number; host: string } {
  let port = Number(process.env.PORT) || 3000;
  let host = process.env.HOST || "127.0.0.1";

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--http") continue;
    const { flag, value, consumedNext } = parseFlagValue(args, i, arg);
    if (flag === "--port") {
      if (!value) throw new Error("Missing value for --port");
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0 || n > 65535) {
        throw new Error(`Invalid port '${value}'`);
      }
      port = n;
      if (consumedNext) i++;
    } else if (flag === "--host") {
      if (!value) throw new Error("Missing value for --host");
      host = value;
      if (consumedNext) i++;
    } else {
      throw new Error(`Unknown --http option: ${flag}`);
    }
  }

  return { port, host };
}

export async function runCli(argv: string[]): Promise<CliOutcome> {
  if (argv.length === 0) {
    const server = new PageSpeedInsightsServer();
    await server.start();
    return { code: 0, keepAlive: true };
  }

  if (argv.includes("--help") || argv.includes("-h")) {
    await writeStream(process.stdout, HELP_TEXT);
    return { code: 0, keepAlive: false };
  }

  if (argv.includes("--version") || argv.includes("-v")) {
    await writeStream(process.stdout, `${pkg.version}\n`);
    return { code: 0, keepAlive: false };
  }

  if (argv.includes("--http")) {
    try {
      const { port, host } = parseHttpArgs(argv);
      await startHttpServer({ port, host });
      return { code: 0, keepAlive: true };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await writeStream(process.stderr, `Error starting HTTP server: ${msg}\n`);
      return { code: 2, keepAlive: false };
    }
  }

  if (argv[0] === "check") {
    let parsed: ParsedCheckArgs;
    try {
      parsed = parseCheckArgs(argv.slice(1));
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await writeStream(process.stderr, `Error: ${msg}\n`);
      return { code: 2, keepAlive: false };
    }

    try {
      validateEnv();
      const config = loadProjectConfig(process.cwd(), parsed.budgetPath);
      const strategy = parsed.strategy ?? config?.strategy ?? "mobile";
      const runs = parsed.runs ?? (parsed.useBaseline || parsed.saveBaselineFlag ? 3 : 1);
      if ((parsed.useBaseline || parsed.saveBaselineFlag) && runs < 2) {
        throw new Error("--baseline / --save-baseline requires --runs >= 2.");
      }

      const budget = resolveBudget(config, parsed.url, parsed.budgetOverrides);
      const client = new PageSpeedClient();
      const correlationId = randomUUID();
      const logger = getLogger();
      logger.info({ url: parsed.url, strategy, runs }, "Running CI PageSpeed check");

      const result = await client.analyzePageSpeed(
        {
          url: parsed.url,
          strategy,
          category: ["performance"],
          locale: "en",
          runs,
          ...(parsed.engine ? { engine: parsed.engine } : {}),
        },
        correlationId
      );

      const budgetEvaluation = budget ? evaluateBudget(result, budget) : undefined;
      const mr = (result as any).multirun as
        | { stats: any; scores: Record<string, any>; metrics: Record<string, any> }
        | undefined;
      const lhVersion = result.lighthouseResult?.lighthouseVersion;

      let baselineVerdicts: RangeVerdict[] | undefined;
      let baselineStatus: "recorded" | "compared" | undefined;

      if ((parsed.useBaseline || parsed.saveBaselineFlag) && mr) {
        const existing = getBaseline(parsed.url, strategy);
        if (!existing || parsed.saveBaselineFlag) {
          saveBaseline(parsed.url, strategy, mr, lhVersion);
          baselineStatus = "recorded";
        } else {
          baselineVerdicts = compareBaselines(existing, {
            recorded: new Date().toISOString(),
            lighthouseVersion: lhVersion,
            scores: mr.scores,
            metrics: mr.metrics,
          });
          baselineStatus = "compared";
        }
      }

      const regressed = (baselineVerdicts ?? []).filter((v) => v.verdict === "regressed");
      const passed = (budgetEvaluation ? budgetEvaluation.passed : true) && regressed.length === 0;

      const rawPerf = result.lighthouseResult?.categories?.performance?.score;
      const score =
        typeof mr?.scores?.performance?.median === "number"
          ? Math.round(mr.scores.performance.median)
          : typeof rawPerf === "number"
            ? Math.round(rawPerf * 100)
            : null;

      if (parsed.json) {
        const jsonOut = {
          url: parsed.url,
          strategy,
          runs,
          passed,
          score,
          ...(budgetEvaluation ? { budgetEvaluation } : {}),
          ...(baselineStatus ? { baselineStatus } : {}),
          ...(baselineVerdicts ? { baselineVerdicts } : {}),
        };
        await writeStream(process.stdout, `${JSON.stringify(jsonOut, null, 2)}\n`);
      } else {
        const audits = result.lighthouseResult?.audits ?? {};
        let md = `# PageSpeed CI Check: ${passed ? "✅ PASSED" : "❌ FAILED"}\n\n`;
        md += `- **URL:** ${parsed.url}\n`;
        md += `- **Strategy:** ${strategy}\n`;
        md += `- **Performance Score:** ${score !== null ? `${score}/100` : "N/A"}\n`;
        md += `- **LCP:** ${audits["largest-contentful-paint"]?.displayValue ?? "N/A"} | **TBT:** ${audits["total-blocking-time"]?.displayValue ?? "N/A"} | **CLS:** ${audits["cumulative-layout-shift"]?.displayValue ?? "N/A"}\n\n`;

        if (budgetEvaluation) {
          md += `${formatBudgetReport(budgetEvaluation)}\n`;
        }

        if (baselineStatus === "recorded") {
          md += `## 📌 Baseline Recorded\nSaved baseline for \`${parsed.url}\` (${strategy}).\n\n`;
        } else if (baselineVerdicts && baselineVerdicts.length > 0) {
          md += `## 📊 Baseline Comparison\n\n`;
          md += `| Metric | Before | After | Verdict | Guaranteed Delta |\n`;
          md += `| :--- | :---: | :---: | :---: | :---: |\n`;
          for (const v of baselineVerdicts.slice(0, 10)) {
            md += `| ${v.metric} | ${Math.round(v.before.median)} [${Math.round(v.before.min)}–${Math.round(v.before.max)}] | ${Math.round(v.after.median)} [${Math.round(v.after.min)}–${Math.round(v.after.max)}] | ${v.verdict} | ${Math.round(v.guaranteedDelta)} |\n`;
          }
          md += `\n`;
        }

        await writeStream(process.stdout, md);
      }

      return { code: passed ? 0 : 1, keepAlive: false };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      await writeStream(process.stderr, `Error running check: ${msg}\n`);
      return { code: 2, keepAlive: false };
    }
  }

  await writeStream(
    process.stderr,
    `Unknown command '${argv[0]}'. Run 'pagespeed-insights-mcp --help' for usage.\n`
  );
  return { code: 2, keepAlive: false };
}
