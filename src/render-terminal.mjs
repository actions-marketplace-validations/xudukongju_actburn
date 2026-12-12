// Clean, aligned terminal report renderer for actburn.
// Respects NO_COLOR and non-TTY streams; zero UI emojis.

function padRight(str, len) {
  const s = String(str ?? "");
  return s.length >= len ? s.slice(0, Math.max(0, len - 1)) + (s.length > len ? "…" : "") : s + " ".repeat(len - s.length);
}

function padLeft(str, len) {
  const s = String(str ?? "");
  return s.length >= len ? s : " ".repeat(len - s.length) + s;
}

export function formatDuration(seconds) {
  const s = Math.max(0, Math.round(Number(seconds) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  if (m < 60) return rem > 0 ? `${m}m ${rem}s` : `${m}m`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

export function formatUsd(usd) {
  const v = Number(usd) || 0;
  if (v >= 100) return `$${Math.round(v).toLocaleString("en-US")}`;
  return `$${v.toFixed(2)}`;
}

export function renderTerminal(report, options = {}) {
  const useColor =
    options.color !== undefined
      ? Boolean(options.color)
      : Boolean(process.stdout?.isTTY) && !process.env.NO_COLOR;

  const c = {
    reset: useColor ? "\x1b[0m" : "",
    bold: useColor ? "\x1b[1m" : "",
    dim: useColor ? "\x1b[2m" : "",
    accent: useColor ? "\x1b[38;5;166m" : "",
    teal: useColor ? "\x1b[36m" : "",
    red: useColor ? "\x1b[31m" : ""
  };

  const lines = [];
  const { meta, summary } = report;

  lines.push("");
  lines.push(
    `${c.bold}${c.accent}actburn${c.reset} ${c.bold}${meta.repo}${c.reset} ${c.dim}(${meta.runsAnalyzed} runs, ${meta.jobsAnalyzed} jobs, ${meta.observedSpanDays}d window, ${meta.source})${c.reset}`
  );
  lines.push(`${c.dim}${meta.billingNote}${c.reset}`);
  lines.push("");

  // KPI summary block
  lines.push(`${c.bold}SUMMARY${c.reset}`);
  lines.push(
    `  Billable minutes   ${c.bold}${summary.totalBillableMinutes.toLocaleString("en-US")} min${c.reset} ${c.dim}(${summary.totalRawMinutes} raw min${summary.selfHostedMinutes > 0 ? `, ${summary.selfHostedMinutes} self-hosted min` : ""})${c.reset}`
  );
  lines.push(
    `  Est. 30-day spend  ${c.bold}${formatUsd(summary.monthlyUsd)}/mo${c.reset} ${c.dim}(${formatUsd(summary.observedUsd)} observed; ${meta.projectionNote})${c.reset}`
  );
  lines.push(
    `  Wasted spend       ${summary.wastePct >= 25 ? c.accent : c.bold}${summary.wastePct}%${c.reset} ${c.dim}(${summary.wastedBillableMinutes} billable min · ${formatUsd(summary.monthlyWastedUsd)}/mo on cancelled/failed/timed-out)${c.reset}`
  );
  lines.push(
    `  Cache bleed        ${summary.cacheBleedMinutes > 0 ? c.accent : c.teal}${summary.cacheBleedMinutes} min${c.reset} ${c.dim}(${report.cacheBleed.verifiedCount} log-verified, ${report.cacheBleed.inferredCount} bimodal-inferred)${c.reset}`
  );
  if (summary.topBottleneckStep) {
    const top = summary.topBottleneckStep;
    lines.push(
      `  Top bottleneck     ${c.bold}${top.step}${c.reset} ${c.dim}(${top.workflow} / ${top.job} · p50 ${formatDuration(top.p50Seconds)}, p95 ${formatDuration(top.p95Seconds)})${c.reset}`
    );
  }
  lines.push("");

  // Workflows & Runner Multiplier Breakdown
  if (report.workflows.length > 0) {
    lines.push(`${c.bold}WORKFLOWS & MULTIPLIER BILLING${c.reset}`);
    lines.push(
      `  ${padRight("Workflow", 24)} ${padLeft("Runs", 5)} ${padLeft("p50", 8)} ${padLeft("p95", 8)} ${padLeft("Billable", 10)} ${padLeft("Est/30d", 10)} ${padLeft("Waste", 7)}`
    );
    lines.push(`  ${"-".repeat(78)}`);
    for (const wf of report.workflows.slice(0, 8)) {
      lines.push(
        `  ${padRight(wf.name, 24)} ${padLeft(wf.runs, 5)} ${padLeft(formatDuration(wf.p50WallSeconds), 8)} ${padLeft(formatDuration(wf.p95WallSeconds), 8)} ${padLeft(`${wf.billableMinutes}m`, 10)} ${padLeft(formatUsd(wf.monthlyUsd), 10)} ${padLeft(`${wf.wastePct}%`, 7)}`
      );
    }
    lines.push("");
  }

  if (report.runners.length > 0) {
    lines.push(`${c.bold}RUNNER TIERS (2026 OFFICIAL PRICING)${c.reset}`);
    for (const r of report.runners) {
      const barLen = Math.max(1, Math.round((r.sharePct / 100) * 20));
      const bar = r.multiplier >= 10 ? `${c.accent}${"#".repeat(barLen)}${c.reset}` : `${c.teal}${"#".repeat(barLen)}${c.reset}`;
      lines.push(
        `  ${padRight(r.label, 28)} ${padRight(bar, useColor ? 29 : 21)} ${padLeft(`${r.sharePct}%`, 6)}  ${padLeft(`${r.billableMinutes}m`, 8)}  ${padLeft(`${formatUsd(r.monthlyUsd)}/mo`, 10)}`
      );
    }
    lines.push("");
  }

  // Matrix Families & fail-fast: false waste
  if (Array.isArray(report.matrixFamilies) && report.matrixFamilies.length > 0) {
    lines.push(`${c.bold}MATRIX FAMILIES & FAIL-FAST ATTRIBUTION${c.reset}`);
    lines.push(
      `  ${padRight("Family", 22)} ${padLeft("Legs", 5)} ${padLeft("Est/30d", 10)} ${padLeft("Non-Linux$", 11)} ${padLeft("Fail-Fast Waste", 22)}`
    );
    lines.push(`  ${"-".repeat(74)}`);
    for (const mf of report.matrixFamilies.slice(0, 6)) {
      const nonLinux =
        mf.macosUsdSharePct > 0
          ? `${mf.macosUsdSharePct}% mac`
          : mf.windowsUsdSharePct > 0
            ? `${mf.windowsUsdSharePct}% win`
            : "0%";
      const ffWaste =
        mf.postFirstFailureWastedMinutes > 0
          ? `${mf.postFirstFailureWastedMinutes}m (${formatUsd(mf.postFirstFailureWastedMonthlyUsd)}/mo)`
          : "0m";
      lines.push(
        `  ${padRight(mf.family, 22)} ${padLeft(mf.legCount, 5)} ${padLeft(formatUsd(mf.monthlyUsd), 10)} ${padLeft(nonLinux, 11)} ${padLeft(ffWaste, 22)}`
      );
    }
    lines.push("");
  }

  // Critical Path Steps
  if (report.criticalPath.steps.length > 0) {
    lines.push(`${c.bold}CRITICAL PATH BOTTLENECK STEPS (TOP 8 BY p95)${c.reset}`);
    lines.push(
      `  ${padRight("Step", 28)} ${padRight("Job", 24)} ${padLeft("p50", 8)} ${padLeft("p95", 8)} ${padLeft("Crit%", 7)}`
    );
    lines.push(`  ${"-".repeat(79)}`);
    for (const st of report.criticalPath.steps.slice(0, 8)) {
      lines.push(
        `  ${padRight(st.step, 28)} ${padRight(st.job, 24)} ${padLeft(formatDuration(st.p50Seconds), 8)} ${padLeft(formatDuration(st.p95Seconds), 8)} ${padLeft(`${st.criticalSharePct}%`, 7)}`
      );
    }
    lines.push("");
  }

  // Cache Bleed
  lines.push(`${c.bold}CACHE BLEED ATTRIBUTION${c.reset}`);
  if (report.cacheBleed.findings.length === 0) {
    lines.push(`  ${c.dim}No statistically significant cache bleed detected (need >=5 samples for bimodal inference, or pass --with-logs).${c.reset}`);
  } else {
    for (const f of report.cacheBleed.findings.slice(0, 5)) {
      lines.push(
        `  ${c.bold}${f.step}${c.reset} ${c.dim}[${f.confidence}]${c.reset} (${f.workflow} / ${f.job})`
      );
      lines.push(
        `    Hit rate ${f.hitRatePct}% (${f.hitCount}/${f.samples}) · Hit ${formatDuration(f.fastMedianSeconds)} vs Miss ${formatDuration(f.slowMedianSeconds)} (+${formatDuration(f.penaltyPerMissSeconds)}/miss) · Bleed ${c.accent}${f.bleedMinutes} min${c.reset}`
      );
    }
  }
  lines.push("");

  // Churn & Agents
  lines.push(`${c.bold}CHURN & AGENT / BOT WASTE${c.reset}`);
  if (report.churn.byConclusion.length === 0) {
    lines.push(`  ${c.dim}Zero cancelled, failed, or timed-out billable minutes in this window.${c.reset}`);
  } else {
    const parts = report.churn.byConclusion.map(
      (b) => `${b.conclusion}: ${b.billableMinutes}m (${b.shareOfTotalPct}%)`
    );
    lines.push(`  By outcome     ${parts.join("  |  ")}`);
    if (report.churn.agentBotSummary.runs > 0) {
      const a = report.churn.agentBotSummary;
      lines.push(
        `  Agents & bots  ${a.runs} runs · ${a.wastedBillableMinutes} wasted billable min (${formatUsd(a.monthlyWasteUsd)}/mo)`
      );
    }
    if (report.churn.rapidRepushBursts.length > 0) {
      const top = report.churn.rapidRepushBursts[0];
      lines.push(
        `  Rapid repush   ${report.churn.rapidRepushBursts.length} burst(s) <=15m (top: ${top.actor} on ${top.branch}, ${top.runCount} runs in ${top.spanMinutes}m, ${top.supersededBillableMinutes}m superseded)`
      );
    }
  }
  lines.push("");

  // Recommendations
  if (report.recommendations.length > 0) {
    lines.push(`${c.bold}RECOMMENDED YAML FIXES${c.reset}`);
    for (const rec of report.recommendations.slice(0, 5)) {
      const saveStr =
        rec.estimatedMonthlySaveUsd > 0 ? ` (est. save ${formatUsd(rec.estimatedMonthlySaveUsd)}/mo)` : "";
      lines.push(`  [${rec.severity.toUpperCase()}] ${c.bold}${rec.title}${c.reset}${c.accent}${saveStr}${c.reset}`);
      lines.push(`    ${c.dim}${rec.workflow}: ${rec.why}${c.reset}`);
    }
    lines.push("");
  }

  lines.push(
    `${c.dim}Pricing basis: ${meta.pricingReference || "2026 GitHub Actions official runner pricing"} (standard quota multipliers 1x/2x/10x; USD billed at exact per-minute SKU rates).${c.reset}`
  );
  lines.push("");

  return lines.join("\n");
}

export function renderStaticTerminal(staticReport, options = {}) {
  const useColor =
    options.color !== undefined
      ? Boolean(options.color)
      : Boolean(process.stdout?.isTTY) && !process.env.NO_COLOR;

  const c = {
    reset: useColor ? "\x1b[0m" : "",
    bold: useColor ? "\x1b[1m" : "",
    dim: useColor ? "\x1b[2m" : "",
    accent: useColor ? "\x1b[38;5;166m" : "",
    teal: useColor ? "\x1b[36m" : "",
    red: useColor ? "\x1b[31m" : ""
  };

  const { meta, summary, findings } = staticReport;
  const lines = [];
  lines.push("");
  lines.push(
    `${c.bold}${c.accent}actburn static-only${c.reset} ${c.bold}${meta.workflowsDir}${c.reset} ${c.dim}(${summary.workflowsScanned} workflow file(s), 0 API calls)${c.reset}`
  );
  lines.push(
    `  Findings: ${summary.highCount > 0 ? c.accent : c.teal}${summary.highCount} high${c.reset}, ${summary.mediumCount} medium, ${summary.lowCount} low${summary.reusableCallerJobsCount > 0 ? ` ${c.dim}(${summary.reusableCallerJobsCount} reusable caller job(s) exempted from timeout checks)${c.reset}` : ""}`
  );
  lines.push("");

  if (findings.length === 0) {
    lines.push(`  ${c.teal}No static workflow cost or churn traps detected.${c.reset}`);
    lines.push("");
    return lines.join("\n");
  }

  lines.push(`${c.bold}STATIC FINDINGS${c.reset}`);
  for (const f of findings) {
    const sevColor = f.severity === "high" ? c.accent : f.severity === "medium" ? c.bold : c.dim;
    lines.push(`  ${sevColor}[${f.severity.toUpperCase()}]${c.reset} ${c.bold}${f.title}${c.reset} ${c.dim}(${f.file} · ${f.ruleId})${c.reset}`);
    lines.push(`    ${c.dim}${f.why}${c.reset}`);
  }
  lines.push("");

  return lines.join("\n");
}
