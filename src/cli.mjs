// CLI parser and runner for actburn using Node native util.parseArgs.

import fs from "node:fs";
import path from "node:path";
import { parseArgs } from "node:util";
import { analyzeDataset } from "./analyzer.mjs";
import { createDemoDataset, createDemoLocalWorkflowFindings } from "./demo-data.mjs";
import { fetchGitHubDataset, inferRepoFromGit } from "./github.mjs";
import { buildRecommendations, scanLocalWorkflows } from "./recommendations.mjs";
import { renderHtml } from "./render-html.mjs";
import { renderMarkdown } from "./render-markdown.mjs";
import { renderTerminal } from "./render-terminal.mjs";

export const VERSION = "0.1.0";

export function formatHelp() {
  return `actburn v${VERSION}
Zero-backend GitHub Actions critical-path, cache bleed, runner billing & churn auditor.

USAGE
  actburn [owner/repo] [options]
  actburn --demo [--html report.html]
  actburn --input fixture.json [--json | --markdown | --html report.html]

OPTIONS
  --demo                    Run offline with built-in anonymized sample dataset (0 token)
  --input <path>            Analyze a local JSON fixture instead of calling GitHub API
  --runs <N>                Recent completed workflow runs to analyze (default: 25, max: 100)
  --days <N>                Limit runs to the last N days
  --workflow <name>         Filter by workflow name or filename substring
  --with-logs               Fetch job logs to verify actions/cache hit/miss lines directly
  --local-workflows <dir>   Scan local .github/workflows YAML for static fix patches
  --json                    Print structured JSON report to stdout
  --markdown                Print GitHub-Flavored Markdown report to stdout
  --html <path>             Write self-contained interactive single-file HTML report
  --no-cache                Bypass temporary read-only API response cache
  --max-monthly-usd <num>   Exit non-zero (code 2) if projected 30d spend exceeds USD limit
  --max-waste-pct <num>     Exit non-zero (code 2) if wasted billable minutes % exceeds limit
  -v, --version             Print version
  -h, --help                Print help

AUTH
  Uses GITHUB_TOKEN, GH_TOKEN, or local \`gh auth token\` automatically.
  Public repositories also work anonymously (subject to GitHub 60 req/hr limit).
`;
}

export function parseCliArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      demo: { type: "boolean", default: false },
      input: { type: "string" },
      runs: { type: "string" },
      days: { type: "string" },
      workflow: { type: "string" },
      "with-logs": { type: "boolean", default: false },
      "local-workflows": { type: "string" },
      json: { type: "boolean", default: false },
      markdown: { type: "boolean", default: false },
      html: { type: "string" },
      "no-cache": { type: "boolean", default: false },
      "max-monthly-usd": { type: "string" },
      "max-waste-pct": { type: "string" },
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
    throw new Error(`--max-monthly-usd must be a non-negative number`);
  }

  const maxWastePct = values["max-waste-pct"] !== undefined ? Number(values["max-waste-pct"]) : null;
  if (maxWastePct !== null && (!Number.isFinite(maxWastePct) || maxWastePct < 0 || maxWastePct > 100)) {
    throw new Error(`--max-waste-pct must be between 0 and 100`);
  }

  return {
    repo: positionals[0] || "",
    demo: Boolean(values.demo),
    input: values.input || "",
    runs: Math.round(runs),
    days,
    workflow: values.workflow || "",
    withLogs: Boolean(values["with-logs"]),
    localWorkflows: values["local-workflows"] || "",
    json: Boolean(values.json),
    markdown: Boolean(values.markdown),
    html: values.html || "",
    cache: !values["no-cache"],
    maxMonthlyUsd,
    maxWastePct,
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
          "Error: No repository specified and no GitHub git remote found.\nPass `owner/repo`, or run `actburn --demo` for an instant offline preview.\n"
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
    if (!opts.json && !opts.markdown) {
      io.stderr.write(`Wrote interactive HTML report to ${outPath}\n`);
    }
  }

  if (opts.json) {
    io.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (opts.markdown) {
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
