// Before/After report comparison engine and renderers for `actburn diff`
// and GitHub Action `baseline-path` Step Summaries.
// Backward-compatible with v0.1.0 JSON reports (gracefully defaults newer fields).

import { formatDuration, formatUsd } from "./render-terminal.mjs";

function round1(n) {
  return Math.round((Number(n) || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function num(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}

function makeDelta(beforeRaw, afterRaw, roundFn = round2) {
  const before = roundFn(num(beforeRaw));
  const after = roundFn(num(afterRaw));
  const delta = roundFn(after - before);
  const deltaPct = before > 0 ? round1(((after - before) / before) * 100) : after > 0 ? null : 0;
  return { before, after, delta, deltaPct };
}

function escMd(text) {
  return String(text ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function formatSignedUsd(delta) {
  const v = round2(delta);
  if (Math.abs(v) < 0.005) return "$0.00";
  const sign = v > 0 ? "+" : "-";
  return `${sign}${formatUsd(Math.abs(v))}`;
}

function formatSignedDuration(deltaSeconds) {
  const s = Math.round(num(deltaSeconds));
  if (s === 0) return "0s";
  const sign = s > 0 ? "+" : "-";
  return `${sign}${formatDuration(Math.abs(s))}`;
}

function formatSignedNumber(delta, suffix = "") {
  const v = round1(delta);
  if (Math.abs(v) < 0.05) return `0${suffix}`;
  const sign = v > 0 ? "+" : "";
  return `${sign}${v}${suffix}`;
}

function formatDeltaPctSuffix(deltaPct) {
  if (deltaPct === null || deltaPct === undefined) return " (new)";
  if (Math.abs(deltaPct) < 0.05) return " (0%)";
  const sign = deltaPct > 0 ? "+" : "";
  return ` (${sign}${deltaPct}%)`;
}

function assertValidReport(report, label) {
  if (!report || typeof report !== "object" || Array.isArray(report)) {
    throw new Error(`${label} report must be a valid actburn JSON object.`);
  }
  if (!report.summary && !Array.isArray(report.findings) && !Array.isArray(report.workflows)) {
    throw new Error(`${label} report does not look like an actburn JSON report (missing summary/workflows/findings).`);
  }
}

function diffKeyedItems(beforeList = [], afterList = [], keyFn) {
  const beforeMap = new Map();
  for (const item of Array.isArray(beforeList) ? beforeList : []) {
    if (!item || typeof item !== "object") continue;
    const key = keyFn(item);
    if (!beforeMap.has(key)) beforeMap.set(key, item);
  }
  const afterMap = new Map();
  for (const item of Array.isArray(afterList) ? afterList : []) {
    if (!item || typeof item !== "object") continue;
    const key = keyFn(item);
    if (!afterMap.has(key)) afterMap.set(key, item);
  }

  const introduced = [];
  const resolved = [];
  const persisting = [];

  for (const [key, item] of afterMap.entries()) {
    if (beforeMap.has(key)) persisting.push(item);
    else introduced.push(item);
  }
  for (const [key, item] of beforeMap.entries()) {
    if (!afterMap.has(key)) resolved.push(item);
  }

  return { introduced, resolved, persisting };
}

/**
 * Compare two actburn JSON reports (supports v0.1.0 and v0.1.1 schemas).
 */
export function compareReports(beforeReport, afterReport) {
  assertValidReport(beforeReport, "Before");
  assertValidReport(afterReport, "After");

  const bSum = beforeReport.summary || {};
  const aSum = afterReport.summary || {};

  const beforeCacheCount = Array.isArray(beforeReport.cacheBleed?.findings)
    ? beforeReport.cacheBleed.findings.length
    : 0;
  const afterCacheCount = Array.isArray(afterReport.cacheBleed?.findings)
    ? afterReport.cacheBleed.findings.length
    : 0;

  const metrics = {
    monthlyUsd: makeDelta(bSum.monthlyUsd, aSum.monthlyUsd, round2),
    observedUsd: makeDelta(bSum.observedUsd, aSum.observedUsd, round2),
    totalBillableMinutes: makeDelta(bSum.totalBillableMinutes, aSum.totalBillableMinutes, round1),
    monthlyWastedUsd: makeDelta(
      bSum.monthlyWastedUsd ?? beforeReport.churn?.monthlyWastedUsd,
      aSum.monthlyWastedUsd ?? afterReport.churn?.monthlyWastedUsd,
      round2
    ),
    wastedBillableMinutes: makeDelta(
      bSum.wastedBillableMinutes ?? beforeReport.churn?.wastedBillableMinutes,
      aSum.wastedBillableMinutes ?? afterReport.churn?.wastedBillableMinutes,
      round1
    ),
    wastePct: {
      before: round1(num(bSum.wastePct ?? beforeReport.churn?.wastePct)),
      after: round1(num(aSum.wastePct ?? afterReport.churn?.wastePct)),
      delta: round1(num(aSum.wastePct ?? afterReport.churn?.wastePct) - num(bSum.wastePct ?? beforeReport.churn?.wastePct))
    },
    cacheBleedMonthlyUsd: makeDelta(
      bSum.cacheBleedMonthlyUsd ?? beforeReport.cacheBleed?.estimatedMonthlyUsd,
      aSum.cacheBleedMonthlyUsd ?? afterReport.cacheBleed?.estimatedMonthlyUsd,
      round2
    ),
    cacheBleedMinutes: makeDelta(
      bSum.cacheBleedMinutes ?? beforeReport.cacheBleed?.totalBleedMinutes,
      aSum.cacheBleedMinutes ?? afterReport.cacheBleed?.totalBleedMinutes,
      round1
    ),
    cacheBleedCount: {
      before: beforeCacheCount,
      after: afterCacheCount,
      delta: afterCacheCount - beforeCacheCount
    },
    p95RunWallSeconds: makeDelta(bSum.p95RunWallSeconds, aSum.p95RunWallSeconds, round1),
    medianRunWallSeconds: makeDelta(bSum.medianRunWallSeconds, aSum.medianRunWallSeconds, round1),
    matrixFailFastWasteMonthlyUsd: makeDelta(
      bSum.matrixFailFastWasteMonthlyUsd,
      aSum.matrixFailFastWasteMonthlyUsd,
      round2
    ),
    matrixFailFastWasteMinutes: makeDelta(
      bSum.matrixFailFastWasteMinutes,
      aSum.matrixFailFastWasteMinutes,
      round1
    )
  };

  // Per-workflow diff
  const beforeWfMap = new Map();
  for (const wf of Array.isArray(beforeReport.workflows) ? beforeReport.workflows : []) {
    if (wf && wf.name) beforeWfMap.set(wf.name, wf);
  }
  const afterWfMap = new Map();
  for (const wf of Array.isArray(afterReport.workflows) ? afterReport.workflows : []) {
    if (wf && wf.name) afterWfMap.set(wf.name, wf);
  }

  const wfNames = new Set([...beforeWfMap.keys(), ...afterWfMap.keys()]);
  const workflows = [];
  for (const name of wfNames) {
    const b = beforeWfMap.get(name);
    const a = afterWfMap.get(name);
    const beforeMonthlyUsd = round2(num(b?.monthlyUsd));
    const afterMonthlyUsd = round2(num(a?.monthlyUsd));
    const monthlyUsdDelta = round2(afterMonthlyUsd - beforeMonthlyUsd);
    const beforeP95 = round1(num(b?.p95WallSeconds));
    const afterP95 = round1(num(a?.p95WallSeconds));
    const p95Delta = round1(afterP95 - beforeP95);
    const beforeWastePct = round1(num(b?.wastePct));
    const afterWastePct = round1(num(a?.wastePct));
    const wastePctDelta = round1(afterWastePct - beforeWastePct);

    const status = !b
      ? "added"
      : !a
        ? "removed"
        : Math.abs(monthlyUsdDelta) >= 0.01 || Math.abs(p95Delta) >= 1 || Math.abs(wastePctDelta) >= 0.1
          ? "changed"
          : "unchanged";

    workflows.push({
      name,
      status,
      beforeMonthlyUsd,
      afterMonthlyUsd,
      monthlyUsdDelta,
      beforeP95WallSeconds: beforeP95,
      afterP95WallSeconds: afterP95,
      p95WallSecondsDelta: p95Delta,
      beforeWastePct,
      afterWastePct,
      wastePctDelta
    });
  }
  workflows.sort((x, y) => Math.abs(y.monthlyUsdDelta) - Math.abs(x.monthlyUsdDelta) || y.afterMonthlyUsd - x.afterMonthlyUsd);

  // Per-runner tier diff
  const beforeRunnerMap = new Map();
  for (const r of Array.isArray(beforeReport.runners) ? beforeReport.runners : []) {
    if (r && r.tier) beforeRunnerMap.set(r.tier, r);
  }
  const afterRunnerMap = new Map();
  for (const r of Array.isArray(afterReport.runners) ? afterReport.runners : []) {
    if (r && r.tier) afterRunnerMap.set(r.tier, r);
  }
  const runnerTiers = new Set([...beforeRunnerMap.keys(), ...afterRunnerMap.keys()]);
  const runners = [];
  for (const tier of runnerTiers) {
    const b = beforeRunnerMap.get(tier);
    const a = afterRunnerMap.get(tier);
    const beforeMonthlyUsd = round2(num(b?.monthlyUsd));
    const afterMonthlyUsd = round2(num(a?.monthlyUsd));
    const beforeBillableMinutes = round1(num(b?.billableMinutes));
    const afterBillableMinutes = round1(num(a?.billableMinutes));
    runners.push({
      tier,
      label: a?.label || b?.label || tier,
      beforeMonthlyUsd,
      afterMonthlyUsd,
      monthlyUsdDelta: round2(afterMonthlyUsd - beforeMonthlyUsd),
      beforeBillableMinutes,
      afterBillableMinutes,
      billableMinutesDelta: round1(afterBillableMinutes - beforeBillableMinutes)
    });
  }
  runners.sort((x, y) => Math.abs(y.monthlyUsdDelta) - Math.abs(x.monthlyUsdDelta) || y.afterMonthlyUsd - x.afterMonthlyUsd);

  // Recommendations & static findings diff
  const recommendations = diffKeyedItems(
    beforeReport.recommendations,
    afterReport.recommendations,
    (r) => `${r.id || r.title || "unknown"}::${r.workflow || r.file || ""}`
  );

  const staticFindings = diffKeyedItems(
    beforeReport.findings || beforeReport.staticFindings || [],
    afterReport.findings || afterReport.staticFindings || [],
    (f) => `${f.ruleId || f.id || f.title || "unknown"}::${f.file || ""}`
  );

  let verdict = "unchanged";
  if (metrics.monthlyUsd.delta < -0.01) verdict = "improved";
  else if (metrics.monthlyUsd.delta > 0.01) verdict = "regressed";
  else if (
    metrics.wastePct.delta < -0.1 ||
    metrics.p95RunWallSeconds.delta < -1 ||
    recommendations.resolved.length > recommendations.introduced.length ||
    staticFindings.resolved.length > staticFindings.introduced.length
  ) {
    verdict = "improved";
  } else if (
    metrics.wastePct.delta > 0.1 ||
    metrics.p95RunWallSeconds.delta > 1 ||
    recommendations.introduced.length > recommendations.resolved.length ||
    staticFindings.introduced.length > staticFindings.resolved.length
  ) {
    verdict = "regressed";
  }

  return {
    schemaVersion: "1.1",
    verdict,
    before: {
      repo: beforeReport.meta?.repo || beforeReport.meta?.workflowsDir || "before",
      runsAnalyzed: num(beforeReport.meta?.runsAnalyzed),
      observedSpanDays: num(beforeReport.meta?.observedSpanDays),
      fetchedAt: beforeReport.meta?.fetchedAt || beforeReport.meta?.scannedAt || "",
      schemaVersion: beforeReport.schemaVersion || "1.0"
    },
    after: {
      repo: afterReport.meta?.repo || afterReport.meta?.workflowsDir || "after",
      runsAnalyzed: num(afterReport.meta?.runsAnalyzed),
      observedSpanDays: num(afterReport.meta?.observedSpanDays),
      fetchedAt: afterReport.meta?.fetchedAt || afterReport.meta?.scannedAt || "",
      schemaVersion: afterReport.schemaVersion || "1.0"
    },
    metrics,
    workflows,
    runners,
    recommendations,
    staticFindings
  };
}

function padRight(str, len) {
  const s = String(str ?? "");
  if (s.length === len) return s;
  if (s.length > len) return s.slice(0, Math.max(0, len - 1)) + "…";
  return s + " ".repeat(len - s.length);
}

function padLeft(str, len) {
  const s = String(str ?? "");
  return s.length >= len ? s : " ".repeat(len - s.length) + s;
}

export function renderDiffTerminal(diff, options = {}) {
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

  const m = diff.metrics;
  const verdictColor =
    diff.verdict === "improved" ? c.teal : diff.verdict === "regressed" ? c.accent : c.bold;

  const lines = [];
  lines.push("");
  lines.push(
    `${c.bold}${c.accent}actburn diff${c.reset} ${c.bold}${diff.after.repo}${c.reset} ${c.dim}(${diff.before.runsAnalyzed} runs -> ${diff.after.runsAnalyzed} runs)${c.reset}  ${verdictColor}[${diff.verdict.toUpperCase()}]${c.reset}`
  );
  lines.push("");

  lines.push(`${c.bold}KEY DELTAS${c.reset}`);
  lines.push(
    `  ${padRight("Metric", 24)} ${padLeft("Before", 14)} ${padLeft("After", 14)} ${padLeft("Delta", 22)}`
  );
  lines.push(`  ${"-".repeat(78)}`);
  lines.push(
    `  ${padRight("Est. 30-day spend", 24)} ${padLeft(`${formatUsd(m.monthlyUsd.before)}/mo`, 14)} ${padLeft(`${formatUsd(m.monthlyUsd.after)}/mo`, 14)} ${padLeft(`${formatSignedUsd(m.monthlyUsd.delta)}/mo${formatDeltaPctSuffix(m.monthlyUsd.deltaPct)}`, 22)}`
  );
  lines.push(
    `  ${padRight("Wasted spend", 24)} ${padLeft(`${formatUsd(m.monthlyWastedUsd.before)}/mo`, 14)} ${padLeft(`${formatUsd(m.monthlyWastedUsd.after)}/mo`, 14)} ${padLeft(`${formatSignedUsd(m.monthlyWastedUsd.delta)}/mo${formatDeltaPctSuffix(m.monthlyWastedUsd.deltaPct)}`, 22)}`
  );
  lines.push(
    `  ${padRight("Waste %", 24)} ${padLeft(`${m.wastePct.before}%`, 14)} ${padLeft(`${m.wastePct.after}%`, 14)} ${padLeft(formatSignedNumber(m.wastePct.delta, "pp"), 22)}`
  );
  lines.push(
    `  ${padRight("Cache bleed (USD)", 24)} ${padLeft(`${formatUsd(m.cacheBleedMonthlyUsd.before)}/mo`, 14)} ${padLeft(`${formatUsd(m.cacheBleedMonthlyUsd.after)}/mo`, 14)} ${padLeft(`${formatSignedUsd(m.cacheBleedMonthlyUsd.delta)}/mo (${m.cacheBleedCount.before}->${m.cacheBleedCount.after})`, 22)}`
  );
  lines.push(
    `  ${padRight("p95 wall time", 24)} ${padLeft(formatDuration(m.p95RunWallSeconds.before), 14)} ${padLeft(formatDuration(m.p95RunWallSeconds.after), 14)} ${padLeft(`${formatSignedDuration(m.p95RunWallSeconds.delta)}${formatDeltaPctSuffix(m.p95RunWallSeconds.deltaPct)}`, 22)}`
  );
  if (m.matrixFailFastWasteMonthlyUsd.before > 0 || m.matrixFailFastWasteMonthlyUsd.after > 0) {
    lines.push(
      `  ${padRight("Matrix fail-fast waste", 24)} ${padLeft(`${formatUsd(m.matrixFailFastWasteMonthlyUsd.before)}/mo`, 14)} ${padLeft(`${formatUsd(m.matrixFailFastWasteMonthlyUsd.after)}/mo`, 14)} ${padLeft(`${formatSignedUsd(m.matrixFailFastWasteMonthlyUsd.delta)}/mo`, 22)}`
    );
  }
  lines.push("");

  if (diff.workflows.length > 0) {
    lines.push(`${c.bold}WORKFLOW DELTAS${c.reset}`);
    lines.push(
      `  ${padRight("Workflow", 24)} ${padLeft("Before/mo", 11)} ${padLeft("After/mo", 11)} ${padLeft("Delta/mo", 12)} ${padLeft("p95 Delta", 11)}`
    );
    lines.push(`  ${"-".repeat(74)}`);
    for (const wf of diff.workflows.slice(0, 8)) {
      lines.push(
        `  ${padRight(wf.name, 24)} ${padLeft(formatUsd(wf.beforeMonthlyUsd), 11)} ${padLeft(formatUsd(wf.afterMonthlyUsd), 11)} ${padLeft(formatSignedUsd(wf.monthlyUsdDelta), 12)} ${padLeft(formatSignedDuration(wf.p95WallSecondsDelta), 11)}`
      );
    }
    lines.push("");
  }

  const allResolved = [...diff.recommendations.resolved, ...diff.staticFindings.resolved];
  const allIntroduced = [...diff.recommendations.introduced, ...diff.staticFindings.introduced];
  if (allResolved.length > 0 || allIntroduced.length > 0) {
    lines.push(`${c.bold}RECOMMENDATIONS & FINDINGS DELTA${c.reset}`);
    for (const item of allResolved) {
      lines.push(`  ${c.teal}[RESOLVED]${c.reset}   ${item.id || item.ruleId}: ${item.title} (${item.workflow || item.file || ""})`);
    }
    for (const item of allIntroduced) {
      lines.push(`  ${c.accent}[INTRODUCED]${c.reset} ${item.id || item.ruleId}: ${item.title} (${item.workflow || item.file || ""})`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function renderDiffMarkdown(diff, options = {}) {
  const heading = options.heading || `## actburn Diff — \`${diff.after.repo}\``;
  const m = diff.metrics;
  const out = [];

  out.push(heading);
  out.push("");
  out.push(
    `> Verdict: **${diff.verdict.toUpperCase()}** · Baseline: ${diff.before.runsAnalyzed} runs (${diff.before.observedSpanDays}d) vs Current: ${diff.after.runsAnalyzed} runs (${diff.after.observedSpanDays}d)`
  );
  out.push("");

  out.push("| Metric | Before | After | Delta |");
  out.push("| :--- | ---: | ---: | ---: |");
  out.push(
    `| **Est. 30-Day Spend** | ${formatUsd(m.monthlyUsd.before)}/mo | **${formatUsd(m.monthlyUsd.after)}/mo** | **${formatSignedUsd(m.monthlyUsd.delta)}/mo${formatDeltaPctSuffix(m.monthlyUsd.deltaPct)}** |`
  );
  out.push(
    `| **Wasted Spend** | ${formatUsd(m.monthlyWastedUsd.before)}/mo (${m.wastePct.before}%) | ${formatUsd(m.monthlyWastedUsd.after)}/mo (${m.wastePct.after}%) | ${formatSignedUsd(m.monthlyWastedUsd.delta)}/mo (${formatSignedNumber(m.wastePct.delta, "pp")}) |`
  );
  out.push(
    `| **Cache Bleed** | ${formatUsd(m.cacheBleedMonthlyUsd.before)}/mo (${m.cacheBleedCount.before} findings) | ${formatUsd(m.cacheBleedMonthlyUsd.after)}/mo (${m.cacheBleedCount.after} findings) | ${formatSignedUsd(m.cacheBleedMonthlyUsd.delta)}/mo (${formatSignedNumber(m.cacheBleedCount.delta)}) |`
  );
  out.push(
    `| **p95 Wall Time** | ${formatDuration(m.p95RunWallSeconds.before)} | ${formatDuration(m.p95RunWallSeconds.after)} | ${formatSignedDuration(m.p95RunWallSeconds.delta)}${formatDeltaPctSuffix(m.p95RunWallSeconds.deltaPct)} |`
  );
  if (m.matrixFailFastWasteMonthlyUsd.before > 0 || m.matrixFailFastWasteMonthlyUsd.after > 0) {
    out.push(
      `| **Matrix fail-fast Waste** | ${formatUsd(m.matrixFailFastWasteMonthlyUsd.before)}/mo | ${formatUsd(m.matrixFailFastWasteMonthlyUsd.after)}/mo | ${formatSignedUsd(m.matrixFailFastWasteMonthlyUsd.delta)}/mo |`
    );
  }
  out.push("");

  if (diff.workflows.length > 0) {
    out.push("### Workflow Deltas");
    out.push("");
    out.push("| Workflow | Status | Before / 30d | After / 30d | Delta / 30d | p95 Wall Delta |");
    out.push("| :--- | :--- | ---: | ---: | ---: | ---: |");
    for (const wf of diff.workflows.slice(0, 10)) {
      out.push(
        `| ${escMd(wf.name)} | ${wf.status} | ${formatUsd(wf.beforeMonthlyUsd)} | ${formatUsd(wf.afterMonthlyUsd)} | **${formatSignedUsd(wf.monthlyUsdDelta)}** | ${formatSignedDuration(wf.p95WallSecondsDelta)} |`
      );
    }
    out.push("");
  }

  const allResolved = [...diff.recommendations.resolved, ...diff.staticFindings.resolved];
  const allIntroduced = [...diff.recommendations.introduced, ...diff.staticFindings.introduced];
  if (allResolved.length > 0 || allIntroduced.length > 0) {
    out.push("### Recommendations & Static Findings Delta");
    out.push("");
    if (allResolved.length > 0) {
      out.push("**Resolved:**");
      for (const item of allResolved) {
        out.push(`- \`${escMd(item.id || item.ruleId)}\` — ${escMd(item.title)} (\`${escMd(item.workflow || item.file || "")}\`)`);
      }
      out.push("");
    }
    if (allIntroduced.length > 0) {
      out.push("**Newly Introduced:**");
      for (const item of allIntroduced) {
        out.push(`- \`${escMd(item.id || item.ruleId)}\` [${escMd((item.severity || "medium").toUpperCase())}] — ${escMd(item.title)} (\`${escMd(item.workflow || item.file || "")}\`)`);
      }
      out.push("");
    }
  }

  return out.join("\n");
}
