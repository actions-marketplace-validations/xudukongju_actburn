// Local .github/workflows/*.yml static scanner + concrete YAML patch generator.
// Pure Node.js, zero external dependencies.

import fs from "node:fs";
import path from "node:path";

/**
 * Inspect local GitHub Actions YAML files for high-leverage cost & churn gaps.
 */
export function scanLocalWorkflows(workflowsDir) {
  if (!workflowsDir || !fs.existsSync(workflowsDir)) {
    return [];
  }

  let entries = [];
  try {
    entries = fs
      .readdirSync(workflowsDir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(ya?ml)$/i.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }

  const results = [];
  for (const filename of entries) {
    const fullPath = path.join(workflowsDir, filename);
    let content = "";
    try {
      content = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }

    const nameMatch = content.match(/^name:\s*["']?([^"'\r\n]+)["']?/m);
    const workflowName = nameMatch ? nameMatch[1].trim() : filename;

    const hasConcurrency = /^concurrency\s*:/m.test(content);
    const hasCancelInProgress = /cancel-in-progress\s*:\s*true\b/i.test(content);
    const hasPullRequestTrigger = /\bpull_request(_target)?\s*:/m.test(content);
    const hasPushTrigger = /\bpush\s*:/m.test(content);
    const hasPathsIgnore = /\bpaths-ignore\s*:/m.test(content);

    // Find job blocks under top-level `jobs:`
    const jobsMissingTimeout = [];
    const jobsSectionMatch = content.match(/^jobs\s*:\s*\r?\n([\s\S]*)/m);
    if (jobsSectionMatch) {
      const lines = jobsSectionMatch[1].split(/\r?\n/);
      let currentJob = null;
      let currentJobHasTimeout = false;

      const flushJob = () => {
        if (currentJob && !currentJobHasTimeout) {
          jobsMissingTimeout.push(currentJob);
        }
      };

      for (const line of lines) {
        // Stop if another top-level YAML key starts
        if (/^[a-zA-Z0-9_-]+\s*:/.test(line)) {
          flushJob();
          currentJob = null;
          break;
        }
        // Standard 2-space indented job key
        const jobMatch = line.match(/^  ([a-zA-Z0-9_-]+)\s*:\s*(#.*)?$/);
        if (jobMatch) {
          flushJob();
          currentJob = jobMatch[1];
          currentJobHasTimeout = false;
          continue;
        }
        if (currentJob && /^\s+timeout-minutes\s*:/i.test(line)) {
          currentJobHasTimeout = true;
        }
      }
      flushJob();
    }

    const usesMacOs = /macos-(latest|\d+)/i.test(content);
    const usesSetupNode = /actions\/setup-node@/i.test(content);
    const hasSetupNodeCache = usesSetupNode && /^\s+cache\s*:\s*["']?(npm|yarn|pnpm)["']?/m.test(content);
    const usesActionsCache = /actions\/cache@/i.test(content);
    const usesLockfileHash = /hashFiles\s*\(/i.test(content);

    results.push({
      file: `.github/workflows/${filename}`,
      filename,
      workflowName,
      hasConcurrency,
      hasCancelInProgress,
      hasPullRequestTrigger,
      hasPushTrigger,
      hasPathsIgnore,
      jobsMissingTimeout,
      usesMacOs,
      usesSetupNode,
      hasSetupNodeCache,
      usesActionsCache,
      usesLockfileHash
    });
  }

  return results;
}

function round2(n) {
  return Math.round((n || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((n || 0) * 10) / 10;
}

/**
 * Generate actionable, concrete YAML fix recommendations grounded in actual
 * observed telemetry and optional local workflow YAML scans.
 */
export function buildRecommendations(report, localWorkflows = []) {
  const recs = [];
  const projectionFactor = report?.meta?.projectionFactor || 1;
  const localByName = new Map();
  for (const lw of localWorkflows) {
    localByName.set(lw.workflowName.toLowerCase(), lw);
    localByName.set(lw.filename.toLowerCase(), lw);
  }

  // 1. Missing concurrency.cancel-in-progress (observed overlaps/rapid-repush OR local YAML check)
  const missingConcurrencyLocal = localWorkflows.filter(
    (lw) => (lw.hasPullRequestTrigger || lw.hasPushTrigger) && (!lw.hasConcurrency || !lw.hasCancelInProgress)
  );
  const cancelledBucket = report.churn.byConclusion.find((c) => c.conclusion === "cancelled");
  const hasChurnSignal =
    report.churn.overlappingUnCancelledCount > 0 ||
    report.churn.rapidRepushBursts.length > 0 ||
    (cancelledBucket && cancelledBucket.billableMinutes >= 10);

  if (hasChurnSignal || missingConcurrencyLocal.length > 0) {
    const primaryBurst = report.churn.rapidRepushBursts[0];
    const targetWf =
      missingConcurrencyLocal[0]?.file ||
      primaryBurst?.workflow ||
      report.workflows[0]?.path ||
      ".github/workflows/ci.yml";

    const overlapMin = report.churn.overlappingWasteMinutes || 0;
    const burstMin = report.churn.rapidRepushBursts.reduce((s, b) => s + b.supersededBillableMinutes, 0);
    const estSaveMin = round1(Math.max(overlapMin, burstMin * 0.6));
    const estMonthlyUsd = round2(estSaveMin * 0.008 * projectionFactor);

    const reasons = [];
    if (report.churn.overlappingUnCancelledCount > 0) {
      reasons.push(
        `${report.churn.overlappingUnCancelledCount} superseded run(s) kept executing concurrently on the same branch (${report.churn.overlappingWasteMinutes} billable min)`
      );
    }
    if (report.churn.rapidRepushBursts.length > 0) {
      reasons.push(
        `${report.churn.rapidRepushBursts.length} rapid repush burst(s) within 15m (top: ${primaryBurst.actor} on ${primaryBurst.branch}, ${primaryBurst.runCount} runs in ${primaryBurst.spanMinutes}m)`
      );
    }
    if (missingConcurrencyLocal.length > 0) {
      reasons.push(
        `local YAML scan found missing cancel-in-progress in ${missingConcurrencyLocal.map((w) => w.filename).join(", ")}`
      );
    }

    recs.push({
      id: "REC-CONCURRENCY",
      severity: estSaveMin >= 20 || report.churn.overlappingUnCancelledCount >= 2 ? "high" : "medium",
      title: "Cancel superseded PR runs immediately with concurrency groups",
      workflow: targetWf,
      estimatedSaveMinutes: estSaveMin,
      estimatedMonthlySaveUsd: estMonthlyUsd,
      why: `${reasons.join("; ")}.`,
      patchYaml: `concurrency:\n  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: \${{ github.ref != 'refs/heads/main' }}`
    });
  }

  // 2. macOS 10x multiplier cost dominance
  const macRunners = report.runners.filter((r) => r.os === "macos" && !r.selfHosted);
  const macBillable = macRunners.reduce((s, r) => s + r.billableMinutes, 0);
  const macMonthlyUsd = macRunners.reduce((s, r) => s + r.monthlyUsd, 0);
  const macSharePct =
    report.summary.totalBillableMinutes > 0 ? (macBillable / report.summary.totalBillableMinutes) * 100 : 0;
  const macLocalWfs = localWorkflows.filter((lw) => lw.usesMacOs && lw.hasPullRequestTrigger);

  if ((macSharePct >= 30 && macBillable >= 30) || (macLocalWfs.length > 0 && macBillable > 0)) {
    const targetWf = macLocalWfs[0]?.file || report.workflows[0]?.path || ".github/workflows/ci.yml";
    const estMonthlyUsd = round2(macMonthlyUsd * 0.65);
    recs.push({
      id: "REC-MACOS-MATRIX",
      severity: macSharePct >= 45 ? "high" : "medium",
      title: "Restrict 10x macOS matrix jobs to main pushes, tags, or labeled PRs",
      workflow: targetWf,
      estimatedSaveMinutes: round1(macBillable * 0.65),
      estimatedMonthlySaveUsd: estMonthlyUsd,
      why: `macOS runners account for ${round1(macSharePct)}% of total billable minutes (${round1(macBillable)} min, ~$${round2(macMonthlyUsd)}/mo private-repo equiv) due to the 10x billing multiplier.`,
      patchYaml: `jobs:\n  test-macos:\n    if: github.event_name == 'push' || contains(github.event.pull_request.labels.*.name, 'run-macos')\n    runs-on: macos-14\n    timeout-minutes: 15`
    });
  }

  // 3. Cache bleed remediation
  const topCache = report.cacheBleed.findings[0];
  const localMissingCache = localWorkflows.filter((lw) => lw.usesSetupNode && !lw.hasSetupNodeCache && !lw.usesActionsCache);

  if (topCache || localMissingCache.length > 0) {
    const targetWf = topCache?.workflow || localMissingCache[0]?.file || ".github/workflows/ci.yml";
    const why = topCache
      ? `"${topCache.step}" (${topCache.confidence}) had ${topCache.hitRatePct}% hit rate: ${topCache.fastMedianSeconds}s hit vs ${topCache.slowMedianSeconds}s miss (+${topCache.penaltyPerMissSeconds}s/miss, ${topCache.bleedMinutes} min total bleed).`
      : `Local workflow(s) ${localMissingCache.map((w) => w.filename).join(", ")} invoke setup-node without built-in dependency caching.`;

    recs.push({
      id: "REC-CACHE-KEY",
      severity: topCache && topCache.bleedMinutes >= 5 ? "high" : "medium",
      title: "Stabilize cache keys with lockfile hash + prefix restore-keys",
      workflow: targetWf,
      estimatedSaveMinutes: topCache ? round1(topCache.bleedMinutes * 0.8) : 0,
      estimatedMonthlySaveUsd: topCache ? round2(topCache.estimatedMonthlyUsd * 0.8) : 0,
      why,
      patchYaml: `- uses: actions/cache@v4\n  with:\n    path: |\n      ~/.pnpm-store\n      ~/.npm\n    key: \${{ runner.os }}-deps-\${{ hashFiles('**/pnpm-lock.yaml', '**/package-lock.json') }}\n    restore-keys: |\n      \${{ runner.os }}-deps-`
    });
  }

  // 4. Missing timeout-minutes (timed_out runs OR local YAML check)
  const timedOutBucket = report.churn.byConclusion.find((c) => c.conclusion === "timed_out");
  const localMissingTimeout = localWorkflows.filter((lw) => lw.jobsMissingTimeout.length > 0);
  if (timedOutBucket || localMissingTimeout.length > 0) {
    const targetWf = localMissingTimeout[0]?.file || report.workflows[0]?.path || ".github/workflows/ci.yml";
    const why = timedOutBucket
      ? `${timedOutBucket.jobs} job(s) hit timeout, burning ${timedOutBucket.billableMinutes} billable min ($${timedOutBucket.monthlyUsd}/mo). GitHub defaults to 360 minutes when timeout-minutes is omitted.`
      : `Jobs without timeout-minutes (${localMissingTimeout.map((w) => `${w.filename}: ${w.jobsMissingTimeout.join(", ")}`).join("; ")}) default to 6 hours on hung steps.`;

    recs.push({
      id: "REC-TIMEOUT",
      severity: timedOutBucket ? "high" : "low",
      title: "Add explicit timeout-minutes to stop hung jobs from burning 360 min",
      workflow: targetWf,
      estimatedSaveMinutes: timedOutBucket ? round1(timedOutBucket.billableMinutes * 0.7) : 0,
      estimatedMonthlySaveUsd: timedOutBucket ? round2(timedOutBucket.monthlyUsd * 0.7) : 0,
      why,
      patchYaml: `jobs:\n  build-and-test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15`
    });
  }

  // 5. AI Coding Agent / Bot churn gating
  const agentSummary = report.churn.agentBotSummary;
  if (agentSummary.wastedBillableMinutes >= 15 || (agentSummary.runs >= 4 && report.churn.wastePct >= 25)) {
    const topAgent = report.churn.actors.find((a) => a.isAutomated);
    const targetWf = report.workflows[0]?.path || ".github/workflows/ci.yml";
    recs.push({
      id: "REC-AGENT-CHURN",
      severity: agentSummary.monthlyWasteUsd >= 25 ? "high" : "medium",
      title: "Skip heavy CI on draft/docs-only agent PRs and require fast lint gate first",
      workflow: targetWf,
      estimatedSaveMinutes: round1(agentSummary.wastedBillableMinutes * 0.5),
      estimatedMonthlySaveUsd: round2(agentSummary.monthlyWasteUsd * 0.5),
      why: `Automated agents & bots (${topAgent ? topAgent.login : "bots"}) triggered ${agentSummary.runs} runs and burned ${agentSummary.wastedBillableMinutes} wasted billable min (~$${agentSummary.monthlyWasteUsd}/mo).`,
      patchYaml: `on:\n  pull_request:\n    paths-ignore:\n      - '**.md'\n      - 'docs/**'\njobs:\n  heavy-e2e:\n    if: github.event.pull_request.draft == false`
    });
  }

  // Sort by severity then estimated monthly savings
  const sevRank = { high: 3, medium: 2, low: 1 };
  recs.sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || b.estimatedMonthlySaveUsd - a.estimatedMonthlySaveUsd);

  return recs;
}
