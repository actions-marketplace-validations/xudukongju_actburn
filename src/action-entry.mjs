// GitHub Marketplace Action (node24) entrypoint for actburn.
// Reads INPUT_* environment variables, writes GITHUB_STEP_SUMMARY & GITHUB_OUTPUT,
// optionally writes HTML/JSON reports, compares against an optional baseline JSON,
// and enforces budget / regression gates.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { analyzeDataset } from "./analyzer.mjs";
import { checkBudgets } from "./cli.mjs";
import { compareReports, renderDiffMarkdown, renderDiffTerminal } from "./diff.mjs";
import { fetchGitHubDataset } from "./github.mjs";
import { buildRecommendations, buildStaticAuditReport, scanLocalWorkflows } from "./recommendations.mjs";
import { renderHtml } from "./render-html.mjs";
import { renderMarkdown, renderStaticMarkdown } from "./render-markdown.mjs";
import { renderStaticTerminal, renderTerminal } from "./render-terminal.mjs";

function getInput(env, name, fallback = "") {
  const key = `INPUT_${name.replace(/ /g, "_").toUpperCase()}`;
  const altKey = `INPUT_${name.replace(/[- ]/g, "_").toUpperCase()}`;
  const raw = env[key] ?? env[altKey] ?? fallback;
  return String(raw).trim();
}

function parseBool(val, defaultVal = false) {
  if (!val) return defaultVal;
  return /^(1|true|yes|on)$/i.test(val);
}

function parseValidatedNumber(raw, name, { min = -Infinity, max = Infinity, integer = false, defaultVal = null } = {}) {
  if (!raw) return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n)) {
    throw new Error(`Input \`${name}\` must be a valid number (received "${raw}").`);
  }
  if (n < min || n > max) {
    if (Number.isFinite(min) && Number.isFinite(max)) {
      throw new Error(`Input \`${name}\` must be between ${min} and ${max} (received "${raw}").`);
    }
    if (min === 0) {
      throw new Error(`Input \`${name}\` must be a non-negative number (received "${raw}").`);
    }
    throw new Error(`Input \`${name}\` must be >= ${min} (received "${raw}").`);
  }
  return integer ? Math.round(n) : n;
}

function appendOutput(env, name, value) {
  const outputPath = env.GITHUB_OUTPUT;
  if (!outputPath) return;
  const safeVal = String(value ?? "").replace(/\r?\n/g, " ");
  fs.appendFileSync(outputPath, `${name}=${safeVal}\n`, "utf8");
}

function appendSummary(env, content) {
  const summaryPath = env.GITHUB_STEP_SUMMARY;
  if (!summaryPath) return;
  fs.appendFileSync(summaryPath, `${content}\n`, "utf8");
}

export async function runAction(deps = {}) {
  const env = deps.env || process.env;
  const stdout = deps.stdout || process.stdout;
  const stderr = deps.stderr || process.stderr;
  const fetchDataset = deps.fetchGitHubDataset || fetchGitHubDataset;

  const staticOnly = parseBool(getInput(env, "static-only", "false"), false);
  const localWorkflowsDir = getInput(env, "local-workflows", ".github/workflows");
  const writeSummary = parseBool(getInput(env, "write-summary", "true"), true);
  const jsonPath = getInput(env, "json-path", "");
  const failOnHigh = parseBool(getInput(env, "fail-on-high", "false"), false);

  if (staticOnly) {
    const resolvedDir = path.resolve(localWorkflowsDir || ".github/workflows");
    if (!fs.existsSync(resolvedDir)) {
      stderr.write(`::error::actburn static-only workflows directory not found: ${resolvedDir}\n`);
      return 1;
    }

    const staticReport = buildStaticAuditReport(localWorkflowsDir || ".github/workflows");
    stdout.write(`${renderStaticTerminal(staticReport, { color: false })}\n`);

    if (jsonPath) {
      const resolvedJson = path.resolve(jsonPath);
      fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
      fs.writeFileSync(resolvedJson, `${JSON.stringify(staticReport, null, 2)}\n`, "utf8");
      appendOutput(env, "report-json", resolvedJson);
    }

    if (writeSummary) {
      appendSummary(env, renderStaticMarkdown(staticReport));
    }

    if (failOnHigh && staticReport.summary.highCount > 0) {
      stderr.write(
        `::error::actburn static preflight found ${staticReport.summary.highCount} high-severity workflow finding(s).\n`
      );
      return 1;
    }
    return 0;
  }

  const repo = getInput(env, "repo", env.GITHUB_REPOSITORY || "");
  const token = getInput(env, "token", env.GITHUB_TOKEN || "");
  const workflow = getInput(env, "workflow", "");
  const withLogs = parseBool(getInput(env, "with-logs", "false"), false);
  const htmlPath = getInput(env, "html-path", "");
  const baselinePath = getInput(env, "baseline-path", "");

  let runs;
  let days;
  let maxMonthlyUsd;
  let maxWastePct;
  let failOnIncrease;
  try {
    runs = parseValidatedNumber(getInput(env, "runs", "30"), "runs", { min: 1, max: 100, integer: true, defaultVal: 30 });
    days = parseValidatedNumber(getInput(env, "days", ""), "days", { min: 1, defaultVal: null });
    maxMonthlyUsd = parseValidatedNumber(getInput(env, "max-monthly-usd", ""), "max-monthly-usd", { min: 0, defaultVal: null });
    maxWastePct = parseValidatedNumber(getInput(env, "max-waste-pct", ""), "max-waste-pct", { min: 0, max: 100, defaultVal: null });
    failOnIncrease = parseValidatedNumber(getInput(env, "fail-on-increase", ""), "fail-on-increase", { min: 0, defaultVal: null });
  } catch (err) {
    stderr.write(`::error::actburn invalid input: ${err.message}\n`);
    return 1;
  }

  if (!repo) {
    stderr.write("::error::actburn requires a repository slug (input `repo` or GITHUB_REPOSITORY).\n");
    return 1;
  }

  const dataset = await fetchDataset({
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

  stdout.write(`${renderTerminal(report, { color: false })}\n`);

  if (htmlPath) {
    const resolved = path.resolve(htmlPath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    fs.writeFileSync(resolved, renderHtml(report), "utf8");
    appendOutput(env, "report-html", resolved);
    stdout.write(`actburn HTML report written to ${resolved}\n`);
  }

  if (jsonPath) {
    const resolvedJson = path.resolve(jsonPath);
    fs.mkdirSync(path.dirname(resolvedJson), { recursive: true });
    fs.writeFileSync(resolvedJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    appendOutput(env, "report-json", resolvedJson);
    stdout.write(`actburn JSON report written to ${resolvedJson}\n`);
  }

  if (writeSummary) {
    appendSummary(env, renderMarkdown(report));
  }

  appendOutput(env, "billable-minutes", report.summary.totalBillableMinutes);
  appendOutput(env, "monthly-usd", report.summary.monthlyUsd);
  appendOutput(env, "waste-pct", report.summary.wastePct);
  appendOutput(env, "cache-bleed-minutes", report.summary.cacheBleedMinutes);

  let exitCode = 0;

  // Optional Before/After baseline comparison
  if (baselinePath) {
    const resolvedBaseline = path.resolve(baselinePath);
    if (!fs.existsSync(resolvedBaseline)) {
      const note = `Baseline file not found at \`${baselinePath}\`; skipping Before/After diff.`;
      stdout.write(`Note: ${note}\n`);
      if (writeSummary) {
        appendSummary(env, `\n> **actburn diff:** ${note}\n`);
      }
    } else {
      try {
        const baselineReport = JSON.parse(fs.readFileSync(resolvedBaseline, "utf8"));
        const diff = compareReports(baselineReport, report);
        stdout.write(`${renderDiffTerminal(diff, { color: false })}\n`);
        appendOutput(env, "monthly-usd-delta", diff.metrics.monthlyUsd.delta);

        if (writeSummary) {
          appendSummary(env, `\n---\n\n${renderDiffMarkdown(diff, { heading: "### Before vs After Diff (Baseline Comparison)" })}`);
        }

        if (failOnIncrease !== null && diff.metrics.monthlyUsd.delta > failOnIncrease) {
          stderr.write(
            `::error::actburn regression gate exceeded: monthly spend increased by +$${diff.metrics.monthlyUsd.delta.toFixed(2)}/mo (threshold: +$${failOnIncrease.toFixed(2)}/mo).\n`
          );
          exitCode = 1;
        }
      } catch (err) {
        const warn = `Could not parse baseline report at \`${baselinePath}\` (${err.message}); skipping Before/After diff.`;
        stderr.write(`::warning::${warn}\n`);
        if (writeSummary) {
          appendSummary(env, `\n> **actburn diff:** ${warn}\n`);
        }
      }
    }
  }

  const breaches = checkBudgets(report, { maxMonthlyUsd, maxWastePct });
  if (breaches.length > 0) {
    for (const msg of breaches) {
      stderr.write(`::error::actburn budget exceeded: ${msg}\n`);
    }
    exitCode = 1;
  }

  return exitCode;
}

// Execute when invoked directly by GitHub Actions node24 runner
const isDirectRun =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isDirectRun) {
  runAction()
    .then((code) => {
      if (code) process.exitCode = code;
    })
    .catch((err) => {
      process.stderr.write(`::error::actburn failed: ${err.message}\n`);
      process.exitCode = 1;
    });
}
