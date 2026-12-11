// GitHub Marketplace Action (node24) entrypoint for actburn.
// Reads INPUT_* environment variables, writes GITHUB_STEP_SUMMARY & GITHUB_OUTPUT,
// optionally writes a single-file HTML report, and enforces optional budget gates.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeDataset } from "./analyzer.mjs";
import { checkBudgets } from "./cli.mjs";
import { fetchGitHubDataset } from "./github.mjs";
import { buildRecommendations, scanLocalWorkflows } from "./recommendations.mjs";
import { renderHtml } from "./render-html.mjs";
import { renderMarkdown } from "./render-markdown.mjs";
import { renderTerminal } from "./render-terminal.mjs";

function getInput(name, fallback = "") {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const altKey = `INPUT_${name.replace(/[- ]/g, "_").toUpperCase()}`;
  const raw = process.env[key] ?? process.env[altKey] ?? fallback;
  return String(raw).trim();
}

function parseBool(val, defaultVal = false) {
  if (!val) return defaultVal;
  return /^(1|true|yes|on)$/i.test(val);
}

function parseOptionalNumber(val) {
  if (!val) return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

function appendOutput(name, value) {
  const outputPath = process.env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const safeVal = String(value ?? "").replace(/\r?\n/g, " ");
  fs.appendFileSync(outputPath, `${name}=${safeVal}\n`, "utf8");
}

export async function runAction() {
  const repo = getInput("repo", process.env.GITHUB_REPOSITORY || "");
  const token = getInput("token", process.env.GITHUB_TOKEN || "");
  const runs = Math.max(1, Math.min(100, Number(getInput("runs", "30")) || 30));
  const days = parseOptionalNumber(getInput("days", ""));
  const workflow = getInput("workflow", "");
  const withLogs = parseBool(getInput("with-logs", "false"), false);
  const localWorkflowsDir = getInput("local-workflows", ".github/workflows");
  const htmlPath = getInput("html-path", "");
  const writeSummary = parseBool(getInput("write-summary", "true"), true);
  const maxMonthlyUsd = parseOptionalNumber(getInput("max-monthly-usd", ""));
  const maxWastePct = parseOptionalNumber(getInput("max-waste-pct", ""));

  if (!repo) {
    process.stderr.write("::error::actburn requires a repository slug (input `repo` or GITHUB_REPOSITORY).\n");
    process.exitCode = 1;
    return;
  }

  const dataset = await fetchGitHubDataset({
    repo,
    token,
    runs,
    days,
    workflow,
    withLogs,
    cache: false
  });

  const localFindings = localWorkflowsDir ? scanLocalWorkflows(path.resolve(localWorkflowsDir)) : [];
  const report = analyzeDataset(dataset);
  report.recommendations = buildRecommendations(report, localFindings);

  process.stdout.write(`${renderTerminal(report, { color: false })}\n`);

  if (htmlPath) {
    const resolved = path.resolve(htmlPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, renderHtml(report), "utf8");
    appendOutput("report-html", resolved);
    process.stdout.write(`actburn HTML report written to ${resolved}\n`);
  }

  if (writeSummary && process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${renderMarkdown(report)}\n`, "utf8");
  }

  appendOutput("billable-minutes", report.summary.totalBillableMinutes);
  appendOutput("monthly-usd", report.summary.monthlyUsd);
  appendOutput("waste-pct", report.summary.wastePct);
  appendOutput("cache-bleed-minutes", report.summary.cacheBleedMinutes);

  const breaches = checkBudgets(report, { maxMonthlyUsd, maxWastePct });
  if (breaches.length > 0) {
    for (const msg of breaches) {
      process.stderr.write(`::error::actburn budget exceeded: ${msg}\n`);
    }
    process.exitCode = 1;
  }
}

// Execute when invoked directly by GitHub Actions node24 runner
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runAction().catch((err) => {
    process.stderr.write(`::error::actburn failed: ${err.message}\n`);
    process.exitCode = 1;
  });
}
