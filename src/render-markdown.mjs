// GitHub-Flavored Markdown renderer for --markdown and GITHUB_STEP_SUMMARY.

import { formatDuration, formatUsd } from "./render-terminal.mjs";

function escMd(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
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
  if (summary.topBottleneckStep) {
    const t = summary.topBottleneckStep;
    out.push(
      `| **Top Bottleneck** | **p95 ${formatDuration(t.p95Seconds)}** | \`${escMd(t.step)}\` in ${escMd(t.workflow)} (p50 ${formatDuration(t.p50Seconds)}) |`
    );
  }
  out.push("");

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
