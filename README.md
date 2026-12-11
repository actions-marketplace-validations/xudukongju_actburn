# actburn

**Zero-backend GitHub Actions critical-path, `actions/cache` bleed, runner multiplier billing, and AI agent PR churn auditor.**

[![CI](https://github.com/xudukongju/actburn/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/actburn/actions/workflows/ci.yml)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

GitHub Actions hides where your CI time and budget actually go. A single `macos-14` job bills at **10x** Linux minutes and rounds every job up to a whole minute; silent `actions/cache` misses turn 23-second installs into 2m 37s stalls; and automated coding agents or dependency bots pushing rapid commits onto the same PR without `concurrency.cancel-in-progress: true` quietly burn 30–50% of your minutes on superseded or failed runs.

`actburn` pulls your recent workflow runs directly from the GitHub REST API (reusing `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token` — or anonymously on public repos), runs four attribution engines locally with **zero runtime dependencies** and **no SaaS backend**, and outputs a terminal summary, GitHub Job Summary Markdown, JSON, or a self-contained single-file interactive HTML waterfall report.

<p align="center">
  <img src="./docs/preview.png" alt="actburn interactive single-file HTML waterfall report showing KPIs, p50/p95 step latency distribution, and runner multiplier share" width="100%" />
</p>

---

## Try It in 60 Seconds

Run the offline built-in demo (0 tokens, 0 network calls):

```bash
# Terminal audit on built-in anonymized sample data
npx actburn --demo

# Generate the self-contained interactive HTML waterfall report
npx actburn --demo --html actburn-report.html
```

Audit any real repository (automatically uses `GITHUB_TOKEN`, `GH_TOKEN`, `gh auth token`, or anonymous public access):

```bash
# Analyze the last 30 completed runs of any repo
npx actburn owner/repo --runs 30 --html report.html

# Inspect the current git repo + scan local .github/workflows/*.yml for YAML patches
npx actburn --runs 25 --local-workflows .github/workflows

# Fetch job logs to directly verify actions/cache hit vs miss lines
npx actburn owner/repo --runs 25 --with-logs --html report.html

# Output Markdown or JSON, or enforce budget thresholds in CI (exits 2 on breach)
npx actburn owner/repo --markdown
npx actburn owner/repo --json --max-monthly-usd 100 --max-waste-pct 30
```

---

## What It Measures

1. **Critical Path & Step Latency (`p50` / `p95` + Queue Wait)**  
   Reconstructs per-run critical chains across parallel and sequential `needs:` jobs, measures runner queue wait (`started_at - created_at`), and ranks the exact jobs and steps holding builds open.

2. **Runner Multiplier Billing & 30-Day Projection**  
   Applies GitHub Actions official whole-minute job ceiling (`Math.ceil(seconds / 60)`, 0s skipped) and runner multipliers:
   - Linux standard: **1x** (`$0.008/min`)
   - Windows standard: **2x** (`$0.016/min`)
   - macOS standard: **10x** (`$0.080/min`)
   - Larger runners (e.g. `ubuntu-latest-4-cores`, `ubuntu-24.04-8-cores`, `windows-2022-8-cores`, `macos-14-large`) and `self-hosted` (**0x**, tracked separately)  
   *Note: GitHub-hosted standard runners are free on public repositories. `actburn` always labels public-repo runs clearly and shows private-repo equivalent billable minutes and USD.*

3. **Cache Bleed Attribution (`verified-log` vs `inferred-bimodal`)**  
   Quantifies hit rate, hit vs miss median duration, per-miss penalty seconds, and cumulative lost minutes through two explicitly labeled evidence paths:
   - `verified-log` (`--with-logs`): parses job logs directly for `Cache restored from key:` / `Cache not found for input keys:` and cache reservation errors.
   - `inferred-bimodal` (fast default): runs an optimal 1D two-cluster split on cache-adjacent install/build steps (guarded by minimum sample count `>= 5`, `>= 1.8x` slow/fast median ratio, and `>= 15s` absolute penalty so noisy or small samples are never over-reported).

4. **Agent / Bot Retry & Cancellation Churn + Copy-Paste YAML Patches**  
   Breaks down wasted billable minutes across `cancelled`, `failure`, and `timed_out`; attributes churn by AI coding agents (`claude`, `copilot`, `codex`, `devin`, `cursor`, `aider`, etc.), dependency bots (`dependabot`, `renovate`), and rapid repush bursts (`<= 15 min` on the same branch/PR); detects overlapping uncancelled runs; and combines telemetry with optional local `.github/workflows/*.yml` scanning to emit ready-to-paste YAML fixes.

---

## GitHub Marketplace Action

Drop `actburn` into a scheduled workflow or pull request check to publish a Markdown audit card to `GITHUB_STEP_SUMMARY`, optionally upload the interactive HTML report as an artifact, and fail when projected spend or waste percentage crosses your threshold:

```yaml
name: CI Cost & Churn Audit

on:
  schedule:
    - cron: "0 9 * * 1" # Every Monday at 09:00 UTC
  workflow_dispatch:

permissions:
  actions: read
  contents: read

jobs:
  audit:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4

      - name: Run actburn audit
        id: actburn
        uses: xudukongju/actburn@v0.1.0
        with:
          runs: "30"
          local-workflows: ".github/workflows"
          html-path: "actburn-report.html"
          max-waste-pct: "35"
          # max-monthly-usd: "150"

      - name: Upload interactive HTML waterfall
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: actburn-report
          path: ${{ steps.actburn.outputs.report-html }}
```

### Action Inputs & Outputs

| Input | Default | Description |
| :--- | :--- | :--- |
| `repo` | `${{ github.repository }}` | Target `owner/repo` |
| `token` | `${{ github.token }}` | Token with `actions:read` |
| `runs` | `30` | Completed runs to analyze (`1`–`100`) |
| `days` | `""` | Optional lookback window in days |
| `workflow` | `""` | Optional workflow name/path substring filter |
| `with-logs` | `false` | Download job logs for `verified-log` cache attribution |
| `local-workflows` | `.github/workflows` | Local workflow directory for static YAML checks |
| `html-path` | `""` | Optional output path for single-file HTML report |
| `write-summary` | `true` | Append Markdown report to `GITHUB_STEP_SUMMARY` |
| `max-monthly-usd` | `""` | Fail step if projected 30-day USD exceeds value |
| `max-waste-pct` | `""` | Fail step if wasted billable minutes % exceeds value |

Outputs: `billable-minutes`, `monthly-usd`, `waste-pct`, `cache-bleed-minutes`, `report-html`.

---

## How `actburn` Compares

| Tool | Multi-run `p50`/`p95` Critical Path | Runner Multiplier Billing | Cache Miss Penalty Attribution | Agent / Bot Churn + YAML Fixes | Backend Required |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`actburn`** | Yes | Yes (1x / 2x / 10x / Larger) | Yes (`verified-log` & `inferred-bimodal`) | Yes | **None (CLI + Action + HTML)** |
| `Kesin11/actions-timeline` | Single run only (Mermaid) | No | No | No | None |
| `actions/gh-actions-cache` | Archived (cache CRUD only) | No | No | No | None |
| `dash0hq/otel-cicd-action` | Via OTel backend | No | No | No | Full OTel / SaaS stack |
| `fchimpan/gh-slimify` | No (YAML rewriter) | No | No | Static only | None |

---

## CLI Reference

```text
actburn [owner/repo] [options]

  --demo                    Offline built-in sample dataset (0 token)
  --input <path>            Analyze a local JSON fixture offline
  --runs <N>                Recent completed runs to analyze (default: 25, max: 100)
  --days <N>                Limit runs to the last N days
  --workflow <name>         Filter by workflow name or filename substring
  --with-logs               Verify actions/cache hits/misses directly from job logs
  --local-workflows <dir>   Scan local .github/workflows/*.yml for static patches
  --json                    Print structured JSON report to stdout
  --markdown                Print GitHub-Flavored Markdown report to stdout
  --html <path>             Write self-contained interactive HTML report
  --no-cache                Bypass temporary read-only API response cache
  --max-monthly-usd <num>   Exit code 2 if projected 30d spend exceeds limit
  --max-waste-pct <num>     Exit code 2 if wasted billable minutes % exceeds limit
```

---

## Privacy & Read-Only Guarantee

- **Strictly read-only**: `actburn` only issues `GET` requests to GitHub's Actions REST API and never modifies repositories, caches, workflows, or pull requests.
- **Zero telemetry, zero backend**: all analysis and HTML rendering execute locally in Node.js (`>=20`) with zero third-party runtime dependencies.
- **Token hygiene**: `GITHUB_TOKEN` / `GH_TOKEN` / `gh auth token` credentials are kept in memory only, never written to cache files, stdout, JSON, Markdown, or HTML reports, and are stripped automatically before following cross-origin log download redirects.

## License

[MIT](./LICENSE) © 2026 xudukongju
