# PageSpeed Insights MCP Server

[![npm version](https://img.shields.io/npm/v/pagespeed-insights-mcp.svg)](https://www.npmjs.com/package/pagespeed-insights-mcp)
[![npm downloads](https://img.shields.io/npm/dm/pagespeed-insights-mcp.svg)](https://www.npmjs.com/package/pagespeed-insights-mcp)
[![GitHub Release](https://img.shields.io/github/v/release/ruslanlap/pagespeed-insights-mcp)](https://github.com/ruslanlap/pagespeed-insights-mcp/releases/latest)
[![CI](https://github.com/ruslanlap/pagespeed-insights-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/ruslanlap/pagespeed-insights-mcp/actions/workflows/ci.yml)
[![Documentation](https://img.shields.io/badge/docs-online-blue.svg)](https://ruslanlap.github.io/pagespeed-insights-mcp/)
[![Live Demo](https://img.shields.io/badge/demo-live-blueviolet.svg)](https://ruslanlap.github.io/pagespeed-insights-mcp/demo/)
[![License: Apache-2.0](https://img.shields.io/badge/License-Apache_2.0-blue.svg)](https://opensource.org/licenses/Apache-2.0)

**Web performance engineering MCP server** for Google PageSpeed Insights, Chrome UX Report (CrUX), and local Lighthouse. Audit public pages or `localhost`, inspect screenshots natively, track historical CrUX trends, enforce performance budgets in CI, and get code-level fixes directly inside Claude, Cursor, Codex, or Antigravity.

<p align="center">
  <img src="https://raw.githubusercontent.com/ruslanlap/pagespeed-insights-mcp/master/assets/1.png" alt="PageSpeed MCP chat demo" width="48%" />
  <img src="https://raw.githubusercontent.com/ruslanlap/pagespeed-insights-mcp/master/assets/2.png" alt="PageSpeed MCP terminal demo" width="48%" />
</p>

[![MCP Toplist](https://mcptoplist.com/badge/io.github.ruslanlap%2Fpagespeed-insights-mcp.svg)](https://mcptoplist.com/server/io.github.ruslanlap%2Fpagespeed-insights-mcp)
[![Glama MCP](https://glama.ai/mcp/servers/ruslanlap/pagespeed-insights-mcp/badge)](https://glama.ai/mcp/servers/ruslanlap/pagespeed-insights-mcp)
[![Buy Me A Coffee](https://img.shields.io/badge/Buy_Me_A_Coffee-%40ruslanlap-FFDD00?style=flat-square&logo=buy-me-a-coffee&logoColor=black)](https://ruslanlap.github.io/ruslanlap_buymeacoffe/)

---

## ⚡ Quick Start (Zero-Config)

Paste into your MCP client config (`claude_desktop_config.json`, Cursor, or Antigravity) and restart:

```json
{
  "mcpServers": {
    "pagespeed-insights": {
      "command": "npx",
      "args": ["-y", "pagespeed-insights-mcp"],
      "env": {
        "GOOGLE_API_KEY": "your-google-api-key"
      }
    }
  }
}
```

<details>
<summary><strong>More configs: Codex / Grok (TOML), Docker, or Zero-Key mode</strong></summary>

**Codex / OpenAI / Grok (`config.toml`):**
```toml
[mcp_servers.pagespeed-insights]
command = "npx"
args = ["-y", "pagespeed-insights-mcp"]
env = { GOOGLE_API_KEY = "your-google-api-key" }
```

**Docker:**
```bash
docker build -t pagespeed-insights-mcp .
docker run -i -e GOOGLE_API_KEY=your-key pagespeed-insights-mcp
```

**No API key yet?** You can omit `env` completely to start immediately:
- Public URLs work up to Google's anonymous PSI quota.
- `localhost` / private URLs run via local Chrome + Lighthouse CLI without any API key.
- Get a free key at [Google Cloud Console](https://console.cloud.google.com/apis/credentials/key/) (enable **PageSpeed Insights API** & **Chrome UX Report API**) for 25,000 req/day and CrUX field data.

</details>

---

## 🔥 Why This Server

- **Hybrid Cloud + Local Engine:** Public URLs run on Google PSI; `localhost`, `127.0.0.1`, private IPs, and `.local` domains automatically run via local Chrome + Lighthouse CLI (with `extraHeaders` for auth-protected staging).
- **Evidence-Backed AI Remediation:** Covers 48 Lighthouse 12/13 audits with concrete offending URLs/DOM selectors, framework `stackPacks` guidance (Next.js, React, etc.), and optional `workspaceDir` mapping to `file:line` in your repo.
- **Multimodal Visual Debugging:** `focus="visual"` returns native MCP `image` screenshots & filmstrip keyframes plus LCP/CLS bounding-box coordinates so multimodal models see layout shifts directly.
- **Real-User CrUX + Historical Trends:** 28-day p75 Core Web Vitals, `Good / Needs Improvement / Poor` histograms, and multi-week CrUX History trends (`includeHistory: true`) to pinpoint when regressions started.
- **Statistically Honest Regression Tracking:** Multi-run median + spread (`runs: 3–5`), `fetchTime` replay deduplication, disjoint-range `guaranteedDelta` verdicts, and git-committable `.pagespeed/baselines.json`.
- **Same Engine in IDE & CI/CD:** Built-in `.pagespeed.json` performance budgets, `check` CLI gate for GitHub Actions, and stateless Streamable HTTP transport (`--http`) for shared team deployments.

---

## 🛠️ Tools (v2)

Every data tool accepts `responseFormat` (`markdown` default, or `json`) and returns MCP `structuredContent`.

| Tool | Purpose |
| :--- | :--- |
| `pagespeed_analyze_page` | Lighthouse health check (`summary`), `full` report, 48-audit `recommendations` (with optional `workspaceDir` & `budget`), `audit`, or Mermaid `performance-map`. |
| `pagespeed_diagnose_page` | Deep-dive through one lens: `visual` (native images + bounding boxes), `elements` (LCP phases & CLS), `network`, `javascript`, `images`, `render-blocking`, or `third-parties`. Reuses cached analysis automatically. |
| `pagespeed_get_field_data` | CrUX real-user Core Web Vitals (`scope: "page" \| "origin"`), traffic histograms, and optional weekly `includeHistory: true` trends. |
| `pagespeed_compare_pages` | Side-by-side comparison (`mode: "pages"`) or multi-run regression check against a stored baseline (`mode: "baseline"`). |
| `pagespeed_analyze_batch` | Parallel triage of 1–10 URLs bounded by `MAX_CONCURRENCY` with MCP progress notifications. |
| `pagespeed_clear_cache` | Clear the in-memory response cache after a deploy. |

### MCP Prompts (Slash Commands) & Resources

| Prompt | What it runs |
| :--- | :--- |
| `/performance-audit` | Guided 4-step triage: Lighthouse summary → CrUX field data → targeted diagnostic → prioritized fix plan. |
| `/release-comparison` | Staging vs production comparison with a clear **GO / NO-GO** release verdict. |
| `/core-web-vitals-deepdive` | Contrasts real-user CrUX field metrics against synthetic Lighthouse lab data for LCP, INP, and CLS. |

| Resource URI / Template | Content |
| :--- | :--- |
| `pagespeed://web-vitals-guide` | Official 2026 Core Web Vitals thresholds & optimization playbook (`text/markdown`). |
| `pagespeed://baselines` | All locally stored baselines (`application/json`). |
| `pagespeed://baseline/{strategy}/{encodedUrl}` | Dynamic template to read a single stored baseline snapshot (`application/json`). |

---

## 🚀 CI Performance Gate & Streamable HTTP

### CI / GitHub Actions Budget Check (`check`)

```bash
# Inline budget thresholds (exits 0 on pass, 1 on budget violation or baseline regression)
npx pagespeed-insights-mcp check https://example.com --strategy mobile --min-score 90 --max-lcp 2500 --max-cls 0.1

# Or load thresholds from .pagespeed.json (supports route overrides) and output JSON
npx pagespeed-insights-mcp check https://example.com --budget .pagespeed.json --json
```

<details>
<summary><strong>Example <code>.pagespeed.json</code></strong></summary>

```json
{
  "strategy": "mobile",
  "budget": {
    "performanceScore": 85,
    "lcp": 2500,
    "cls": 0.1,
    "tbt": 200
  },
  "budgets": {
    "/checkout": {
      "performanceScore": 92,
      "lcp": 2000
    }
  }
}
```

</details>

### Streamable HTTP Transport (`--http`)

Run a shared stateless MCP server for teams or cloud agents (`/mcp` endpoint + `/health` probe + optional Bearer auth):

```bash
MCP_AUTH_TOKEN=your-secret npx pagespeed-insights-mcp --http --port 3000 --host 127.0.0.1
```

---

## ⚙️ Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `GOOGLE_API_KEY` | *(optional)* | Recommended for higher PSI quotas; required for CrUX field data. |
| `MAX_CONCURRENCY` | `3` | Concurrent upstream/local analysis limit (`1–10`). |
| `REQUEST_TIMEOUT` | `30000` | Per-request timeout in milliseconds (`1000–60000`). |
| `RETRY_ATTEMPTS` | `3` | Retry count for transient 5xx/network failures (`0–5`). |
| `CACHE_TTL` | `3600` | In-memory cache TTL in seconds (`60–86400`). |
| `LOG_LEVEL` | `info` | `trace \| debug \| info \| warn \| error \| fatal` (JSON to `stderr`). |
| `LOG_PRETTY` | `false` | Set `true` for colorized `pino-pretty` logs during local dev. |
| `MCP_AUTH_TOKEN` | *(optional)* | Bearer token required on `/mcp` in `--http` mode. |
| `PAGESPEED_BASELINES_DIR` | `~/.pagespeed-mcp` | Override baseline storage dir (auto-detects `.pagespeed/` in project root). |
| `CHROME_PATH` | *(auto)* | Chrome/Chromium binary path for local Lighthouse (`localhost`). |

---

## 📚 Documentation & Development

- **Full Docs:** [ruslanlap.github.io/pagespeed-insights-mcp](https://ruslanlap.github.io/pagespeed-insights-mcp/) ([Getting Started](https://ruslanlap.github.io/pagespeed-insights-mcp/getting-started/) · [Tools Reference](https://ruslanlap.github.io/pagespeed-insights-mcp/features/tools/) · [Architecture](https://ruslanlap.github.io/pagespeed-insights-mcp/developers/architecture/) · [Live Demo](https://ruslanlap.github.io/pagespeed-insights-mcp/demo/))
- **Changelog & Releases:** [GitHub Releases](https://github.com/ruslanlap/pagespeed-insights-mcp/releases) · [CHANGELOG.md](./CHANGELOG.md)
- **Requirements:** Node.js **>= 20.19.0**
- **Security:** See [SECURITY.md](./SECURITY.md)

```bash
npm run dev        # Run with tsx
npm run build      # Compile TypeScript -> dist/
npm run lint       # ESLint
npm run typecheck  # tsc --noEmit
npm test           # Vitest suite
```

## Acknowledgments & License

Special thanks to [@engmsaleh](https://github.com/engmsaleh) and [@system-conf](https://github.com/system-conf) for their significant contributions to this project.

Licensed under [Apache-2.0](./LICENSE).
