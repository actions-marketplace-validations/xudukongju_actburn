// CLI parser and runner for actburn using Node native util.parseArgs.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { analyzeDataset } from "./analyzer.mjs";
import { createDemoDataset, createDemoLocalWorkflowFindings } from "./demo-data.mjs";
import { compareReports, renderDiffMarkdown, renderDiffTerminal } from "./diff.mjs";
import { fetchGitHubDataset, inferRepoFromGit } from "./github.mjs";
import { buildRecommendations, buildStaticAuditReport, scanLocalWorkflows } from "./recommendations.mjs";
import { renderHtml } from "./render-html.mjs";
import { renderMarkdown, renderStaticMarkdown } from "./render-markdown.mjs";
import { renderStaticTerminal, renderTerminal } from "./render-terminal.mjs";
import { VERSION } from "./version.mjs";

export { VERSION };

export function formatHelp() {
  return `actburn v${VERSION}
Zero-backend GitHub Actions critical-path, cache bleed, runner billing & churn auditor.

USAGE
  actburn [owner/repo] [options]
  actburn demo [--html report.html] [--format terminal|markdown|json]
  actburn scan --static-only [workflows-dir] [--format terminal|markdown|json] [--fail-on-high]
  actburn diff <before.json> <after.json> [--format terminal|markdown|json] [--fail-on-increase <usd>]
  actburn --input fixture.json [--format terminal|markdown|json] [--html report.html]

OPTIONS
  --demo                    Run offline with built-in anonymized sample dataset (0 token)
  --static-only             Scan local .github/workflows YAML offline with 0 GitHub API calls
  --input <path>            Analyze a local JSON fixture instead of calling GitHub API
  --runs <N>                Recent completed workflow runs to analyze (default: 25, max: 100)
  --days <N>                Limit runs to the last N days
  --workflow <name>         Filter by workflow name or filename substring
  --with-logs               Fetch job logs to verify actions/cache hit/miss lines directly
  --local-workflows <dir>   Scan local .github/workflows YAML for static fix patches
  --format <type>           Output format: terminal | markdown | json (default: terminal)
  --json                    Shorthand for --format json
  --markdown                Shorthand for --format markdown
  --html <path>             Write self-contained interactive single-file HTML report
  --no-cache                Bypass temporary read-only API response cache
  --max-monthly-usd <num>   Exit code 2 if projected 30d spend exceeds USD limit
  --max-waste-pct <num>     Exit code 2 if wasted billable minutes % exceeds limit
  --fail-on-increase <usd>  (diff) Exit code 1 if monthly USD delta exceeds USD threshold
  --fail-on-high            (--static-only) Exit code 1 if high-severity findings exist
  --strict                  (--static-only) Exit code 1 if high or medium findings exist
  -v, --version             Print version
  -h, --help                Print help

AUTH
  Uses GITHUB_TOKEN, GH_TOKEN, or local \`gh auth token\` automatically.
  Public repositories also work anonymously (subject to GitHub 60 req/hr limit).
`;
}

function resolveFormat(values) {
  const explicit = values.format !== undefined ? String(values.format).trim().toLowerCase() : "";
  if (explicit && !["terminal", "markdown", "json"].includes(explicit)) {
    throw new Error(`--format must be one of terminal, markdown, or json (received "${values.format}")`);
  }
  if (values.json && values.markdown) {
    throw new Error("Cannot combine --json and --markdown; choose one output format.");
  }
  if (explicit) return explicit;
  if (values.json) return "json";
  if (values.markdown) return "markdown";
  return "terminal";
}

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      demo: { type: "boolean", default: false },
      "static-only": { type: "boolean", default: false },
      input: { type: "string" },
      runs: { type: "string" },
      days: { type: "string" },
      workflow: { type: "string" },
      "with-logs": { type: "boolean", default: false },
      "local-workflows": { type: "string" },
      format: { type: "string" },
      json: { type: "boolean", default: false },
      markdown: { type: "boolean", default: false },
      html: { type: "string" },
      "no-cache": { type: "boolean", default: false },
      "max-monthly-usd": { type: "string" },
      "max-waste-pct": { type: "string" },
      "fail-on-increase": { type: "string" },
      "max-monthly-usd-delta": { type: "string" },
      "fail-on-high": { type: "boolean", default: false },
      strict: { type: "boolean", default: false },
      version: { type: "boolean", short: "v", default: false },
      help: { type: "boolean", short: "h", default: false }
    }
  });

  const runs = values.runs !== undefined ? Number(values.runs) : 25;
  if (!Number.isFinite(runs) || runs < 1 || runs > 100) {
    throw new Error(`--runs must be an integer between 1 and 100 (received "${values.runs}")`);
  }

  const days = values.days !== undefined ? Number(values.days) : null;
  if (days !== null && (!Number.isFinite(days) || days < 1)) {
    throw new Error(`--days must be a positive number (received "${values.days}")`);
  }

  const maxMonthlyUsd = values["max-monthly-usd"] !== undefined ? Number(values["max-monthly-usd"]) : null;
  if (maxMonthlyUsd !== null && (!Number.isFinite(maxMonthlyUsd) || maxMonthlyUsd < 0)) {
    throw new Error("--max-monthly-usd must be a non-negative number");
  }

  const maxWastePct = values["max-waste-pct"] !== undefined ? Number(values["max-waste-pct"]) : null;
  if (maxWastePct !== null && (!Number.isFinite(maxWastePct) || maxWastePct < 0 || maxWastePct > 100)) {
    throw new Error("--max-waste-pct must be between 0 and 100");
  }

  const rawFailOnIncrease =
    values["fail-on-increase"] !== undefined ? values["fail-on-increase"] : values["max-monthly-usd-delta"];
  const failOnIncrease = rawFailOnIncrease !== undefined ? Number(rawFailOnIncrease) : null;
  if (failOnIncrease !== null && (!Number.isFinite(failOnIncrease) || failOnIncrease < 0)) {
    throw new Error("--fail-on-increase must be a non-negative number");
  }

  const format = resolveFormat(values);

  // Resolve subcommand cleanly: `diff`, `demo`, `scan`, `audit`, or direct `[owner/repo]`
  let command = "audit";
  let rest = [...positionals];
  const firstPos = (rest[0] || "").toLowerCase();

  if (firstPos === "diff") {
    command = "diff";
    rest = rest.slice(1);
  } else if (firstPos === "demo") {
    command = "audit";
    rest = rest.slice(1);
  } else if (firstPos === "scan" || firstPos === "audit") {
    command = "audit";
    rest = rest.slice(1);
  }

  const isDemo = Boolean(values.demo) || firstPos === "demo";
  const staticOnly = Boolean(values["static-only"]);

  return {
    command,
    beforePath: command === "diff" ? rest[0] || "" : "",
    afterPath: command === "diff" ? rest[1] || "" : "",
    repo: command === "audit" && !staticOnly ? rest[0] || "" : "",
    staticDirArg: command === "audit" && staticOnly ? rest[0] || "" : "",
    demo: isDemo,
    staticOnly,
    input: values.input || "",
    runs: Math.round(runs),
    days,
    workflow: values.workflow || "",
    withLogs: Boolean(values["with-logs"]),
    localWorkflows: values["local-workflows"] || "",
    format,
    json: format === "json",
    markdown: format === "markdown",
    html: values.html || "",
    cache: !values["no-cache"],
    maxMonthlyUsd,
    maxWastePct,
    failOnIncrease,
    failOnHigh: Boolean(values["fail-on-high"]),
    strict: Boolean(values.strict),
    version: Boolean(values.version),
    help: Boolean(values.help)
  };
}

export function checkBudgets(report, { maxMonthlyUsd = null, maxWastePct = null }) {
  const breaches = [];
  if (maxMonthlyUsd !== null && report.summary.monthlyUsd > maxMonthlyUsd) {
    breaches.push(
      `Projected 30-day spend ($${report.summary.monthlyUsd}) exceeds max-monthly-usd ($${maxMonthlyUsd}).`
    );
  }
  if (maxWastePct !== null && report.summary.wastePct > maxWastePct) {
    breaches.push(
      `Wasted billable minutes (${report.summary.wastePct}%) exceeds max-waste-pct (${maxWastePct}%).`
    );
  }
  return breaches;
}

function readJsonReportFile(filePath, label) {
  const resolved = path.resolve(filePath);
  if (!fs.existsSync(resolved)) {
    throw new Error(`${label} report not found: ${resolved}`);
  }
  let raw;
  try {
    raw = fs.readFileSync(resolved, "utf8");
  } catch (err) {
    throw new Error(`Failed to read ${label} report (${resolved}): ${err.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} report (${resolved}): ${err.message}`);
  }
}

export async function runCli(argv, io = { stdout: process.stdout, stderr: process.stderr }) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    io.stderr.write(`Error: ${err.message}\nRun \`actburn --help\` for usage.\n`);
    return 1;
  }

  if (opts.version) {
    io.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (opts.help) {
    io.stdout.write(formatHelp());
    return 0;
  }

  // 1. Subcommand: `actburn diff <before.json> <after.json>`
  if (opts.command === "diff") {
    if (!opts.beforePath || !opts.afterPath) {
      io.stderr.write("Error: `actburn diff` requires two report paths: `actburn diff <before.json> <after.json>`.\n");
      return 1;
    }
    let diff;
    try {
      const beforeReport = readJsonReportFile(opts.beforePath, "Before");
      const afterReport = readJsonReportFile(opts.afterPath, "After");
      diff = compareReports(beforeReport, afterReport);
    } catch (err) {
      io.stderr.write(`Error: ${err.message}\n`);
      return 1;
    }

    if (opts.format === "json") {
      io.stdout.write(`${JSON.stringify(diff, null, 2)}\n`);
    } else if (opts.format === "markdown") {
      io.stdout.write(`${renderDiffMarkdown(diff)}\n`);
    } else {
      io.stdout.write(`${renderDiffTerminal(diff)}\n`);
    }

    if (opts.failOnIncrease !== null && diff.metrics.monthlyUsd.delta > opts.failOnIncrease) {
      io.stderr.write(
        `Regression gate failed: projected 30-day spend increased by +$${diff.metrics.monthlyUsd.delta.toFixed(2)}/mo (threshold: +$${opts.failOnIncrease.toFixed(2)}/mo).\n`
      );
      return 1;
    }
    return 0;
  }

  // 2. Offline local preflight mode: `--static-only` (0 GitHub API calls, 0 token needed)
  if (opts.staticOnly) {
    const workflowsDir = opts.localWorkflows || opts.staticDirArg || ".github/workflows";
    const resolvedDir = path.resolve(workflowsDir);
    if (!fs.existsSync(resolvedDir)) {
      io.stderr.write(`Error: Workflows directory not found: ${resolvedDir}\n`);
      return 1;
    }

    const staticReport = buildStaticAuditReport(workflowsDir);
    if (opts.format === "json") {
      io.stdout.write(`${JSON.stringify(staticReport, null, 2)}\n`);
    } else if (opts.format === "markdown") {
      io.stdout.write(`${renderStaticMarkdown(staticReport)}\n`);
    } else {
      io.stdout.write(`${renderStaticTerminal(staticReport)}\n`);
    }

    if (opts.strict && (staticReport.summary.highCount > 0 || staticReport.summary.mediumCount > 0)) {
      io.stderr.write(
        `Static preflight gate failed (--strict): found ${staticReport.summary.highCount} high and ${staticReport.summary.mediumCount} medium finding(s).\n`
      );
      return 1;
    }
    if (opts.failOnHigh && staticReport.summary.highCount > 0) {
      io.stderr.write(
        `Static preflight gate failed (--fail-on-high): found ${staticReport.summary.highCount} high-severity finding(s).\n`
      );
      return 1;
    }
    return 0;
  }

  // 3. Full audit mode (--demo, --input, or live GitHub API)
  let dataset;
  let localFindings = [];

  try {
    if (opts.demo) {
      dataset = createDemoDataset();
      localFindings = opts.localWorkflows
        ? scanLocalWorkflows(opts.localWorkflows)
        : createDemoLocalWorkflowFindings();
    } else if (opts.input) {
      const rawText = fs.readFileSync(path.resolve(opts.input), "utf8");
      dataset = JSON.parse(rawText);
      dataset.source = dataset.source || "fixture";
      if (opts.localWorkflows) {
        localFindings = scanLocalWorkflows(opts.localWorkflows);
      }
    } else {
      const targetRepo = opts.repo || inferRepoFromGit(process.cwd());
      if (!targetRepo) {
        io.stderr.write(
          "Error: No repository specified and no GitHub git remote found.\nPass `owner/repo`, run `actburn --demo` for an instant offline preview, or run `actburn scan --static-only` for offline YAML checks.\n"
        );
        return 1;
      }
      dataset = await fetchGitHubDataset({
        repo: targetRepo,
        runs: opts.runs,
        days: opts.days,
        workflow: opts.workflow,
        withLogs: opts.withLogs,
        cache: opts.cache
      });

      const localDir =
        opts.localWorkflows ||
        (!opts.repo && fs.existsSync(path.resolve(".github/workflows")) ? path.resolve(".github/workflows") : "");
      if (localDir) {
        localFindings = scanLocalWorkflows(localDir);
      }
    }
  } catch (err) {
    io.stderr.write(`Error: ${err.message}\n`);
    return 1;
  }

  const report = analyzeDataset(dataset);
  report.recommendations = buildRecommendations(report, localFindings);

  if (opts.html) {
    const outPath = path.resolve(opts.html);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, renderHtml(report), "utf8");
    if (opts.format === "terminal") {
      io.stderr.write(`Wrote interactive HTML report to ${outPath}\n`);
    }
  }

  if (opts.format === "json") {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (opts.format === "markdown") {
    io.stdout.write(`${renderMarkdown(report)}\n`);
  } else {
    io.stdout.write(`${renderTerminal(report)}\n`);
  }

  const breaches = checkBudgets(report, opts);
  if (breaches.length > 0) {
    for (const msg of breaches) {
      io.stderr.write(`Budget threshold exceeded: ${msg}\n`);
    }
    return 2;
  }

  return 0;
}
