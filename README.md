# actburn

**Zero-backend GitHub Actions critical-path, `actions/cache` bleed, runner multiplier billing, matrix waste, and before/after diff auditor.**

[![CI](https://github.com/xudukongju/actburn/actions/workflows/ci.yml/badge.svg)](https://github.com/xudukongju/actburn/actions/workflows/ci.yml)
[![Node >=20](https://img.shields.io/badge/node-%3E%3D20-brightgreen.svg)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)

GitHub Actions hides where your CI time and budget actually go. A single `macos-14` job burns **$0.062/min** (**10x** included-plan Linux minutes) and rounds every job up to a whole minute; a `fail-fast: false` multi-OS matrix keeps burning macOS legs long after Linux fails; silent `actions/cache` misses turn 23-second installs into 2m 37s stalls; and unfiltered `push` + `pull_request` triggers or rapid bot/agent pushes without `concurrency.cancel-in-progress` quietly burn 30–50% of your minutes on duplicate or superseded runs.

`actburn` pulls your recent workflow runs directly from the GitHub REST API (reusing `GITHUB_TOKEN`, `GH_TOKEN`, or `gh auth token` — or anonymously on public repos), runs its attribution engines locally with **zero runtime dependencies** and **no SaaS backend**, and outputs a terminal summary, GitHub Job Summary Markdown (with an embedded Mermaid cost chart), structured JSON, Before/After diffs, or a self-contained single-file interactive HTML waterfall report. It also supports a zero-API `--static-only` preflight for auditing `.github/workflows/*.yml` completely offline.

<p align="center">
  <img src="./docs/preview.png" alt="actburn interactive single-file HTML waterfall report showing KPIs, p50/p95 step latency distribution, and runner multiplier share" width="100%" />
</p>

---

## Try It in 60 Seconds

Run the offline built-in demo or static workflow preflight (0 tokens, 0 network calls):

```bash
# Terminal audit on built-in anonymized sample data
npx actburn demo

# Generate the self-contained interactive HTML waterfall report
npx actburn demo --html actburn-report.html

# Run zero-API offline preflight checks on local .github/workflows/*.yml
npx actburn scan --static-only
npx actburn scan --static-only --format markdown --fail-on-high
```

Audit any real repository (automatically uses `GITHUB_TOKEN`, `GH_TOKEN`, `gh auth token`, or anonymous public access):

```bash
# Analyze the last 30 completed runs of any repo
npx actburn owner/repo --runs 30 --html report.html

# Inspect the current git repo + scan local .github/workflows/*.yml for YAML patches
npx actburn --runs 25 --local-workflows .github/workflows

# Fetch job logs to directly verify actions/cache hit vs miss lines
npx actburn owner/repo --runs 25 --with-logs --html report.html

# Output Markdown (with Mermaid cost pie chart) or JSON, and enforce budget gates (exits 2 on breach)
npx actburn owner/repo --format markdown
npx actburn owner/repo --format json --max-monthly-usd 100 --max-waste-pct 30

# Compare two JSON reports and fail CI if projected monthly spend regresses beyond $10/mo
npx actburn diff before.json after.json --format markdown --fail-on-increase 10
```

---

## What It Measures

1. **Critical Path & Step Latency (`p50` / `p95` + Queue Wait)**  
   Reconstructs per-run critical chains across parallel and sequential `needs:` jobs, measures runner queue wait (`started_at - created_at`), and ranks the exact jobs and steps holding builds open.

2. **2026 Official Runner Pricing, Quota Multipliers & 30-Day Projection**  
   Applies GitHub Actions' whole-minute job ceiling (`Math.ceil(seconds / 60)`, 0s skipped) and explicitly separates **included-plan quota multipliers** (`1x` / `2x` / `10x` for standard runners) from **2026 GitHub Actions official per-minute USD rates**:
   - Linux standard 2-core: **`$0.006/min`** x64 (`ubuntu-latest`) · **`$0.005/min`** arm64 (`ubuntu-24.04-arm`) — **1x** plan quota
   - Windows standard 2-core: **`$0.010/min`** x64 (`windows-latest`) · **`$0.008/min`** arm64 (`windows-11-arm`) — **2x** plan quota
   - macOS standard (3/4-core, e.g. `macos-14` / `macos-15` / `macos-latest`): **`$0.062/min`** — **10x** plan quota
   - Larger runners (billed directly per minute outside standard included quotas): Linux x64 (`4c $0.012`, `8c $0.022`, `16c $0.042`), Linux arm64 (`4c $0.008`, `8c $0.014`), Windows x64 (`4c $0.022`, `8c $0.042`), Windows arm64 (`4c $0.014`, `8c $0.026`), macOS 12-core large (`$0.077/min`), macOS 5-core M2 Pro xlarge (`$0.102/min`), plus `self-hosted` (**`$0/min`**, tracked separately)  
   *Note: GitHub-hosted standard runners are free on public repositories. `actburn` always labels public-repo runs clearly and shows private-repo equivalent quota minutes and 2026 USD estimates.*

3. **Matrix Family Attribution & `fail-fast: false` Waste**  
   Groups matrix child jobs (for example `test (ubuntu-latest, 22)`, `test (macos-14, 22)`, `test (windows-latest, 22)`) into their parent matrix family to surface:
   - Exact USD share driven by macOS (`10x`) and Windows (`2x`) legs vs Linux (`1x`) legs.
   - Post-failure sibling waste when one leg fails early while other legs continue running (`fail-fast: false` or slow cancellation), quantified using exact whole-minute billing deltas.

4. **Cache Bleed Attribution (`verified-log` vs `inferred-bimodal`)**  
   Quantifies hit rate, hit vs miss median duration, per-miss penalty seconds, and cumulative lost minutes through two explicitly labeled evidence paths:
   - `verified-log` (`--with-logs`): parses job logs directly for `Cache restored from key:` / `Cache not found for input keys:` and cache reservation errors.
   - `inferred-bimodal` (fast default): runs an optimal 1D two-cluster split on cache-adjacent install/build steps (guarded by minimum sample count `>= 5`, `>= 1.8x` slow/fast median ratio, and `>= 15s` absolute penalty so noisy or small samples are never over-reported).

5. **Agent / Bot Churn, Static YAML Preflight & Before/After Diffs**  
   Breaks down wasted billable minutes across `cancelled`, `failure`, and `timed_out`; attributes churn by AI coding agents (`claude`, `copilot`, `codex`, `devin`, `cursor`, `aider`, etc.), dependency bots (`dependabot`, `renovate`), and rapid repush bursts (`<= 15 min` on the same branch/PR); and scans local `.github/workflows/*.yml` offline to catch:
   - Unfiltered `push` + `pull_request` double triggers (causing duplicate CI runs on every PR branch push).
   - Missing `concurrency.cancel-in-progress: true` on pull-request workflows.
   - Missing `timeout-minutes` on standard `runs-on:` jobs (reusable workflow caller jobs using job-level `uses:` are automatically exempted to stay valid GitHub Actions YAML).
   - `fail-fast: false` on multi-OS / macOS matrices and uncached `actions/setup-node`.
   - `actburn diff <before.json> <after.json>` tracks spend, waste, cache bleed, p95 wall time, and newly introduced vs resolved findings across commits or PRs.

---

## GitHub Marketplace Action (`node24`)

Drop `actburn` into a scheduled workflow or pull request check (runs natively on GitHub Actions' `node24` runtime) to publish a Markdown audit card with a Mermaid cost breakdown chart to `GITHUB_STEP_SUMMARY`, compare against an optional baseline JSON report, upload the interactive HTML report as an artifact, and fail when projected spend, waste percentage, or spend delta crosses your threshold:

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
        uses: xudukongju/actburn@v0.1.1
        with:
          runs: "30"
          local-workflows: ".github/workflows"
          baseline-path: ".actburn/baseline.json"
          json-path: "actburn-report.json"
          html-path: "actburn-report.html"
          max-waste-pct: "35"
          fail-on-increase: "25"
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
| `static-only` | `false` | Run offline static workflow preflight with zero GitHub API calls |
| `fail-on-high` | `false` | When `static-only` is `true`, fail if high-severity findings exist |
| `baseline-path` | `""` | Optional baseline JSON report path for Before/After diff in `GITHUB_STEP_SUMMARY` |
| `json-path` | `""` | Optional output path for structured JSON audit report |
| `html-path` | `""` | Optional output path for single-file HTML report |
| `write-summary` | `true` | Append Markdown report (with Mermaid chart and optional diff) to `GITHUB_STEP_SUMMARY` |
| `max-monthly-usd` | `""` | Fail step if projected 30-day USD exceeds value |
| `max-waste-pct` | `""` | Fail step if wasted billable minutes % exceeds value |
| `fail-on-increase` | `""` | Fail step if projected 30-day USD delta vs `baseline-path` exceeds USD value |

Outputs: `billable-minutes`, `monthly-usd`, `monthly-usd-delta`, `waste-pct`, `cache-bleed-minutes`, `report-html`, `report-json`.

---

## How `actburn` Compares

| Tool | Multi-run `p50`/`p95` Critical Path | Runner Multiplier & Matrix Waste | Cache Miss Penalty Attribution | Static Preflight, Diff & YAML Fixes | Backend Required |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`actburn`** | Yes | Yes (1x / 2x / 10x / Larger + `fail-fast`) | Yes (`verified-log` & `inferred-bimodal`) | Yes (Offline preflight + `diff` + Action) | **None (CLI + Action + HTML)** |
| `Kesin11/actions-timeline` | Single run only (Mermaid) | No | No | No | None |
| `actions/gh-actions-cache` | Archived (cache CRUD only) | No | No | No | None |
| `dash0hq/otel-cicd-action` | Via OTel backend | No | No | No | Full OTel / SaaS stack |
| `fchimpan/gh-slimify` | No (YAML rewriter) | No | No | Static only | None |

---

## CLI Reference

```text
actburn [owner/repo] [options]
actburn demo [--html report.html] [--format terminal|markdown|json]
actburn scan --static-only [workflows-dir] [--format terminal|markdown|json] [--fail-on-high]
actburn diff <before.json> <after.json> [--format terminal|markdown|json] [--fail-on-increase <usd>]

  --demo                    Offline built-in sample dataset (0 token)
  --static-only             Scan local .github/workflows/*.yml offline with 0 API calls
  --input <path>            Analyze a local JSON fixture offline
  --runs <N>                Recent completed runs to analyze (default: 25, max: 100)
  --days <N>                Limit runs to the last N days
  --workflow <name>         Filter by workflow name or filename substring
  --with-logs               Verify actions/cache hits/misses directly from job logs
  --local-workflows <dir>   Scan local .github/workflows/*.yml for static patches
  --format <type>           Output format: terminal | markdown | json (default: terminal)
  --json                    Shorthand for --format json
  --markdown                Shorthand for --format markdown
  --html <path>             Write self-contained interactive HTML report
  --no-cache                Bypass temporary read-only API response cache
  --max-monthly-usd <num>   Exit code 2 if projected 30d spend exceeds limit
  --max-waste-pct <num>     Exit code 2 if wasted billable minutes % exceeds limit
  --fail-on-increase <usd>  (diff) Exit code 1 if projected 30d USD delta exceeds threshold
  --fail-on-high            (--static-only) Exit code 1 if high-severity findings exist
  --strict                  (--static-only) Exit code 1 if high or medium findings exist
```

---

## Privacy & Read-Only Guarantee

- **Strictly read-only**: `actburn` only issues `GET` requests to GitHub's Actions REST API and never modifies repositories, caches, workflows, or pull requests.
- **Zero telemetry, zero backend**: all analysis, diffing, static scanning, and HTML rendering execute locally in Node.js (`>=20` for CLI, `node24` for the GitHub Action) with zero third-party runtime dependencies.
- **Token & cache hygiene**: `GITHUB_TOKEN` / `GH_TOKEN` / `gh auth token` (or an explicit `GH_BIN` override) credentials stay in memory only, are stripped automatically on cross-origin log redirects, and `--with-logs` job log text is processed strictly in memory without writing plaintext logs to `/tmp`. Standard metadata cache files live under a per-UID `0700` temp directory with `0600` file permissions.

## License

[MIT](./LICENSE) © 2026 xudukongju
