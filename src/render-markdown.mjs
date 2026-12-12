// GitHub-Flavored Markdown renderer for --markdown, --static-only, and GITHUB_STEP_SUMMARY.

import { formatDuration, formatUsd } from "./render-terminal.mjs";

function escMd(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

/**
 * Strictly sanitize a label for GitHub's Mermaid `pie` renderer.
 * Removes quotes, colons, brackets, braces, parentheses, semicolons, angle brackets,
 * pipes, hashes, backticks, backslashes, and percent signs (preventing %%{init}%% directives).
 */
export function sanitizeMermaidLabel(text, maxLen = 42) {
  const cleaned = String(text ?? "")
    .replace(/%%\{[\s\S]*?\}%%/g, " ")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/["'`:;[\]{}()<>#|\\/%]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!cleaned) return "Other";
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(1, maxLen - 3)).trimEnd() + "...";
}

function aggregateChartSlices(items, labelFn, valueFn, maxSlices = 6) {
  const bucket = new Map();
  for (const item of items) {
    const val = Math.round((Number(valueFn(item)) || 0) * 100) / 100;
    if (!Number.isFinite(val) || val <= 0) continue;
    const label = sanitizeMermaidLabel(labelFn(item));
    bucket.set(label, Math.round(((bucket.get(label) || 0) + val) * 100) / 100);
  }
  const sorted = [...bucket.entries()]
    .filter(([, v]) => v > 0)
    .sort((a, b) => b[1] - a[1]);

  if (sorted.length <= maxSlices) return sorted;
  const top = sorted.slice(0, maxSlices - 1);
  const restTotal = Math.round(sorted.slice(maxSlices - 1).reduce((s, [, v]) => s + v, 0) * 100) / 100;
  if (restTotal > 0) {
    const existingOther = top.find(([k]) => k === "Other");
    if (existingOther) existingOther[1] = Math.round((existingOther[1] + restTotal) * 100) / 100;
    else top.push(["Other", restTotal]);
  }
  return top;
}

/**
 * Render a valid, strictly escaped Mermaid pie cost-breakdown chart for GitHub Step Summary.
 * Returns "" gracefully if total estimated cost is 0 or no positive slices exist.
 */
export function renderMermaidCostChart(report) {
  const totalMonthlyUsd = Number(report?.summary?.monthlyUsd) || 0;
  if (!Number.isFinite(totalMonthlyUsd) || totalMonthlyUsd <= 0) {
    return "";
  }

  const workflowSlices = aggregateChartSlices(
    Array.isArray(report.workflows) ? report.workflows : [],
    (wf) => wf.name,
    (wf) => wf.monthlyUsd
  );
  const runnerSlices = aggregateChartSlices(
    (Array.isArray(report.runners) ? report.runners : []).filter((r) => !r.selfHosted),
    (r) => r.label || r.tier,
    (r) => r.monthlyUsd
  );

  let title = "";
  let slices = [];

  if (workflowSlices.length >= 2) {
    title = "Est 30-Day Spend by Workflow USD";
    slices = workflowSlices;
  } else if (runnerSlices.length >= 2) {
    title = "Est 30-Day Spend by Runner Tier USD";
    slices = runnerSlices;
  } else {
    const wastedUsd = Math.round((Number(report?.summary?.monthlyWastedUsd) || 0) * 100) / 100;
    const productiveUsd = Math.round(Math.max(0, totalMonthlyUsd - wastedUsd) * 100) / 100;
    if (wastedUsd > 0 && productiveUsd > 0) {
      title = "Est 30-Day Spend Productive vs Wasted USD";
      slices = [
        ["Productive Spend", productiveUsd],
        ["Wasted Spend", wastedUsd]
      ];
    } else if (workflowSlices.length === 1) {
      title = "Est 30-Day Spend by Workflow USD";
      slices = workflowSlices;
    } else if (runnerSlices.length === 1) {
      title = "Est 30-Day Spend by Runner Tier USD";
      slices = runnerSlices;
    }
  }

  if (slices.length === 0) return "";
  const sum = slices.reduce((s, [, v]) => s + v, 0);
  if (sum <= 0) return "";

  const lines = ["```mermaid", "pie showData", `    title ${sanitizeMermaidLabel(title, 60)}`];
  for (const [label, val] of slices) {
    lines.push(`    "${label}" : ${val.toFixed(2)}`);
  }
  lines.push("```");
  return lines.join("\n");
}

export function renderMarkdown(report) {
  const { meta, summary } = report;
  const out = [];

  out.push(`## actburn Audit — \`${meta.repo}\``);
  out.push("");
  out.push(
    `> Analyzed **${meta.runsAnalyzed} runs** (${meta.jobsAnalyzed} jobs) across **${meta.observedSpanDays}d** · ${meta.billingNote}`
  );
  out.push("");

  // Summary KPI Table
  out.push("| Metric | Value | Context |");
  out.push("| :--- | ---: | :--- |");
  out.push(
    `| **Billable Minutes** | **${summary.totalBillableMinutes.toLocaleString("en-US")} min** | ${summary.totalRawMinutes} raw min${summary.selfHostedMinutes > 0 ? ` (+${summary.selfHostedMinutes} self-hosted)` : ""} |`
  );
  out.push(
    `| **Est. 30-Day Spend** | **${formatUsd(summary.monthlyUsd)} / mo** | ${formatUsd(summary.observedUsd)} observed (${escMd(meta.projectionNote)}) |`
  );
  out.push(
    `| **Wasted Spend** | **${summary.wastePct}%** | ${summary.wastedBillableMinutes} billable min (${formatUsd(summary.monthlyWastedUsd)}/mo) on cancelled/failed/timed-out |`
  );
  out.push(
    `| **Cache Bleed** | **${summary.cacheBleedMinutes} min** | ${report.cacheBleed.verifiedCount} \`verified-log\`, ${report.cacheBleed.inferredCount} \`inferred-bimodal\` |`
  );
  if (summary.matrixFailFastWasteMinutes > 0) {
    out.push(
      `| **Matrix fail-fast Waste** | **${summary.matrixFailFastWasteMinutes} min** | ${formatUsd(summary.matrixFailFastWasteMonthlyUsd)}/mo burned by sibling legs after earliest failure |`
    );
  }
  if (summary.topBottleneckStep) {
    const t = summary.topBottleneckStep;
    out.push(
      `| **Top Bottleneck** | **p95 ${formatDuration(t.p95Seconds)}** | \`${escMd(t.step)}\` in ${escMd(t.workflow)} (p50 ${formatDuration(t.p50Seconds)}) |`
    );
  }
  out.push("");

  // Visual Mermaid cost-breakdown chart (rendered natively in GitHub Step Summary)
  const mermaidChart = renderMermaidCostChart(report);
  if (mermaidChart) {
    out.push("### Cost Breakdown");
    out.push("");
    out.push(mermaidChart);
    out.push("");
  }

  // Workflows & Runner Multiplier Table
  if (report.workflows.length > 0) {
    out.push("### Workflows & Multiplier Billing");
    out.push("");
    out.push("| Workflow | Runs | p50 Wall | p95 Wall | Billable Min | Est. 30d USD | Waste % |");
    out.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const wf of report.workflows.slice(0, 10)) {
      out.push(
        `| ${escMd(wf.name)} | ${wf.runs} | ${formatDuration(wf.p50WallSeconds)} | ${formatDuration(wf.p95WallSeconds)} | ${wf.billableMinutes} | ${formatUsd(wf.monthlyUsd)} | ${wf.wastePct}% |`
      );
    }
    out.push("");
  }

  // Runner Tiers
  if (report.runners.length > 0) {
    out.push("### Runner Tier Share (2026 Official Pricing)");
    out.push("");
    out.push("| Runner Tier | 2026 Rate | Quota / Equiv | Jobs | Raw Min | Billable Min | Share | Est. 30d USD |");
    out.push("| :--- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |");
    for (const r of report.runners) {
      const rateStr = r.selfHosted ? "$0.000/min" : `$${Number(r.usdPerMin || 0).toFixed(3)}/min`;
      const multStr = r.selfHosted
        ? "0x (self)"
        : r.quotaMultiplier
          ? `${r.quotaMultiplier}x quota`
          : `${r.multiplier}x equiv`;
      out.push(
        `| ${escMd(r.label)} | ${rateStr} | ${multStr} | ${r.jobs} | ${r.rawMinutes} | ${r.billableMinutes} | ${r.sharePct}% | ${formatUsd(r.monthlyUsd)} |`
      );
    }
    out.push("");
  }

  // Matrix Family Attribution & fail-fast: false Waste
  if (Array.isArray(report.matrixFamilies) && report.matrixFamilies.length > 0) {
    out.push("### Matrix Families & Multiplier Hotspots");
    out.push("");
    out.push("| Matrix Family | Workflow | Legs | Est. 30d USD | macOS / Non-Linux USD | fail-fast Waste |");
    out.push("| :--- | :--- | ---: | ---: | ---: | ---: |");
    for (const mf of report.matrixFamilies.slice(0, 8)) {
      const osShare =
        mf.macosUsdSharePct > 0
          ? `macOS ${mf.macosUsdSharePct}% (non-Linux ${mf.nonLinuxUsdSharePct}%)`
          : mf.windowsUsdSharePct > 0
            ? `Windows ${mf.windowsUsdSharePct}%`
            : "Linux 100%";
      const failFastStr =
        mf.postFirstFailureWastedMinutes > 0
          ? `${mf.postFirstFailureWastedMinutes}m (${formatUsd(mf.postFirstFailureWastedMonthlyUsd)}/mo)`
          : "0m";
      out.push(
        `| \`${escMd(mf.family)}\` | ${escMd(mf.workflow)} | ${mf.legCount} | ${formatUsd(mf.monthlyUsd)} | ${osShare} | ${failFastStr} |`
      );
    }
    out.push("");
  }

  // Critical Path Steps
  if (report.criticalPath.steps.length > 0) {
    out.push("### Critical Path Steps (Top 8 by p95)");
    out.push("");
    out.push("| Step | Workflow | Job | p50 | p95 | Critical Share |");
    out.push("| :--- | :--- | :--- | ---: | ---: | ---: |");
    for (const st of report.criticalPath.steps.slice(0, 8)) {
      out.push(
        `| \`${escMd(st.step)}\` | ${escMd(st.workflow)} | ${escMd(st.job)} | ${formatDuration(st.p50Seconds)} | **${formatDuration(st.p95Seconds)}** | ${st.criticalSharePct}% |`
      );
    }
    out.push("");
  }

  // Cache Bleed
  out.push("### Cache Bleed Attribution");
  out.push("");
  if (report.cacheBleed.findings.length === 0) {
    out.push("No statistically significant cache bleed detected in this window (use `--with-logs` for direct log verification).");
    out.push("");
  } else {
    out.push("| Step | Workflow | Confidence | Hit Rate | Hit Median | Miss Median | Penalty / Miss | Bleed Min |");
    out.push("| :--- | :--- | :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const f of report.cacheBleed.findings.slice(0, 6)) {
      out.push(
        `| \`${escMd(f.step)}\` | ${escMd(f.workflow)} | \`${f.confidence}\` | ${f.hitRatePct}% (${f.hitCount}/${f.samples}) | ${formatDuration(f.fastMedianSeconds)} | ${formatDuration(f.slowMedianSeconds)} | +${formatDuration(f.penaltyPerMissSeconds)} | **${f.bleedMinutes}m** |`
      );
    }
    out.push("");
  }

  // Churn & Agents
  if (report.churn.actors.length > 0) {
    out.push("### Agent / Bot & Retry Churn");
    out.push("");
    out.push("| Actor | Category | Runs | Wasted Runs | Billable Min | Wasted Min | Est. Wasted / 30d |");
    out.push("| :--- | :--- | ---: | ---: | ---: | ---: | ---: |");
    for (const a of report.churn.actors.slice(0, 6)) {
      out.push(
        `| \`${escMd(a.login)}\` | ${escMd(a.category)} | ${a.runs} | ${a.wastedRuns} | ${a.billableMinutes} | ${a.wastedBillableMinutes} | ${formatUsd(a.monthlyWasteUsd)} |`
      );
    }
    out.push("");
  }

  // Actionable YAML Patches
  if (report.recommendations.length > 0) {
    out.push("### Recommended Workflow YAML Patches");
    out.push("");
    for (const rec of report.recommendations.slice(0, 5)) {
      const save = rec.estimatedMonthlySaveUsd > 0 ? ` — est. save **${formatUsd(rec.estimatedMonthlySaveUsd)}/mo**` : "";
      out.push(`#### [${rec.severity.toUpperCase()}] ${escMd(rec.title)}${save}`);
      out.push(`${escMd(rec.why)} (\`${escMd(rec.workflow)}\`)`);
      out.push("");
      out.push("```yaml");
      out.push(rec.patchYaml);
      out.push("```");
      out.push("");
    }
  }

  out.push(
    `<sub>Pricing basis: ${escMd(meta.pricingReference || "2026 GitHub Actions official runner pricing")}. Standard plan-minute multipliers (1x/2x/10x) measure included quota consumption; USD figures use exact 2026 per-minute SKU rates.</sub>`
  );

  return out.join("\n");
}

export function renderStaticMarkdown(staticReport) {
  const { meta, summary, findings } = staticReport;
  const out = [];

  out.push(`## actburn Static Preflight — \`${escMd(meta.workflowsDir)}\``);
  out.push("");
  out.push(
    `> Scanned **${summary.workflowsScanned} workflow file(s)** offline (0 GitHub API calls) · **${summary.highCount} high**, **${summary.mediumCount} medium**, **${summary.lowCount} low** finding(s)${summary.reusableCallerJobsCount > 0 ? ` · ${summary.reusableCallerJobsCount} reusable caller job(s) exempted from timeout checks` : ""}`
  );
  out.push("");

  if (findings.length === 0) {
    out.push("All scanned workflows passed static cost & churn checks.");
    return out.join("\n");
  }

  out.push("| Severity | Rule | Workflow | Summary |");
  out.push("| :--- | :--- | :--- | :--- |");
  for (const f of findings) {
    out.push(
      `| **${f.severity.toUpperCase()}** | \`${escMd(f.ruleId)}\` | \`${escMd(f.file)}\` | ${escMd(f.why)} |`
    );
  }
  out.push("");

  out.push("### Recommended YAML Patches");
  out.push("");
  for (const f of findings) {
    out.push(`#### [${f.severity.toUpperCase()}] ${escMd(f.title)} (\`${escMd(f.file)}\`)`);
    out.push(escMd(f.why));
    out.push("");
    out.push("```yaml");
    out.push(f.patchYaml);
    out.push("```");
    out.push("");
  }

  return out.join("\n");
}
