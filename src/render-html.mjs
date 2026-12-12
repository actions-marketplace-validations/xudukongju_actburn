// Self-contained, offline interactive single-file HTML waterfall report for actburn.
// Design system: warm paper light canvas (#faf9f6), crisp white surfaces (#ffffff),
// deep ink typography (#18181b), restrained burnt-vermilion accent (#d9480f), zero UI emojis.
// Security invariant: strict HTML escaping + safe JSON script embedding (anti-XSS).

import { formatDuration, formatUsd } from "./render-terminal.mjs";
import { VERSION } from "./version.mjs";

export function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function buildStyles() {
  return `:root {
  --bg: #faf9f6;
  --surface: #ffffff;
  --surface-subtle: #f4f2ec;
  --border: #e6e3db;
  --border-strong: #d4cfc4;
  --ink: #18181b;
  --ink-secondary: #4a4a52;
  --ink-muted: #767680;
  --accent: #d9480f;
  --accent-soft: #fff2ec;
  --accent-mid: #f7b89c;
  --baseline: #2f3e4e;
  --baseline-soft: #eef2f5;
  --teal: #0f766e;
  --teal-soft: #ecfdf5;
  --amber: #b45309;
  --amber-soft: #fef3c7;
  --font-sans: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, system-ui, sans-serif;
  --font-mono: ui-monospace, "SFMono-Regular", Menlo, Monaco, Consolas, monospace;
}
* { box-sizing: border-box; }
html, body {
  margin: 0;
  padding: 0;
  background: var(--bg);
  color: var(--ink);
  font-family: var(--font-sans);
  font-size: 14px;
  line-height: 1.5;
  -webkit-font-smoothing: antialiased;
}
.page {
  max-width: 1280px;
  margin: 0 auto;
  padding: 22px 36px 48px;
}
.header {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px 24px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border);
}
.brand-row {
  display: flex;
  align-items: baseline;
  gap: 14px;
  flex-wrap: wrap;
}
.wordmark {
  font-size: 20px;
  font-weight: 700;
  letter-spacing: -0.03em;
  color: var(--ink);
}
.wordmark-dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--accent);
  margin-right: 8px;
  vertical-align: 1px;
}
.repo-slug {
  font-family: var(--font-mono);
  font-size: 14px;
  color: var(--ink-secondary);
  background: var(--surface-subtle);
  padding: 3px 9px;
  border-radius: 5px;
  border: 1px solid var(--border);
}
.meta-pills {
  display: flex;
  gap: 14px;
  flex-wrap: wrap;
  font-size: 12.5px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
}
.billing-banner {
  margin: 10px 0 18px;
  font-size: 12px;
  color: var(--ink-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}
.kpi-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 14px;
  margin-bottom: 20px;
}
.kpi {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 15px 18px;
}
.kpi-label {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.06em;
  color: var(--ink-muted);
  font-weight: 600;
  margin-bottom: 6px;
}
.kpi-value {
  font-size: 28px;
  font-weight: 700;
  letter-spacing: -0.03em;
  line-height: 1.1;
  font-variant-numeric: tabular-nums;
  color: var(--ink);
}
.kpi-value.accent { color: var(--accent); }
.kpi-value.compact {
  font-size: 16px;
  line-height: 1.3;
  letter-spacing: -0.01em;
  word-break: break-word;
}
.kpi-sub {
  margin-top: 6px;
  font-size: 12px;
  color: var(--ink-muted);
  font-variant-numeric: tabular-nums;
}
.section {
  background: var(--surface);
  border: 1px solid var(--border);
  border-radius: 12px;
  padding: 18px 22px;
  margin-bottom: 20px;
}
.section-head {
  display: flex;
  flex-direction: column;
  gap: 12px;
  margin-bottom: 14px;
}
.section-title {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  letter-spacing: -0.015em;
  color: var(--ink);
}
.section-sub {
  margin: 3px 0 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}
.controls {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}
.controls-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}
.tab-group {
  display: inline-flex;
  background: var(--surface-subtle);
  padding: 3px;
  border-radius: 8px;
  border: 1px solid var(--border);
  gap: 2px;
  flex-wrap: wrap;
}
.tab-btn {
  appearance: none;
  border: 0;
  background: transparent;
  color: var(--ink-secondary);
  font-family: inherit;
  font-size: 12.5px;
  font-weight: 500;
  padding: 5px 11px;
  border-radius: 6px;
  cursor: pointer;
  transition: background 120ms ease, color 120ms ease;
}
.tab-btn:hover { color: var(--ink); }
.tab-btn.active {
  background: var(--surface);
  color: var(--ink);
  box-shadow: 0 1px 2px rgba(0, 0, 0, 0.06);
}
.select-input, .search-input {
  height: 31px;
  padding: 0 10px;
  border-radius: 7px;
  border: 1px solid var(--border);
  background: var(--surface);
  color: var(--ink);
  font-family: inherit;
  font-size: 12.5px;
}
.search-input { width: 170px; }
.legend {
  display: flex;
  gap: 16px;
  flex-wrap: wrap;
  font-size: 12px;
  color: var(--ink-muted);
  margin-bottom: 12px;
}
.legend-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
}
.swatch {
  display: inline-block;
  width: 10px;
  height: 10px;
  border-radius: 2px;
}
.waterfall {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.wf-header-row, .wf-row {
  display: grid;
  grid-template-columns: minmax(210px, 1.45fr) minmax(240px, 2.1fr) 72px 72px 68px;
  gap: 14px;
  align-items: center;
}
.wf-header-row {
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-muted);
  font-weight: 600;
  padding-bottom: 6px;
  border-bottom: 1px solid var(--border);
}
.wf-row {
  padding: 7px 0;
  border-bottom: 1px solid #f2f0ea;
}
.wf-row:last-child { border-bottom: 0; }
.outcome-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 14px;
}
.outcome-pill {
  font-size: 12px;
  padding: 4px 10px;
  border-radius: 6px;
  background: var(--surface-subtle);
  border: 1px solid var(--border);
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}
.outcome-pill strong { color: var(--ink); }
.show-more-btn {
  margin-top: 8px;
  border: 1px solid var(--border);
  background: var(--surface-subtle);
  color: var(--ink-secondary);
  font-family: inherit;
  font-size: 12px;
  font-weight: 500;
  padding: 5px 12px;
  border-radius: 6px;
  cursor: pointer;
}
.show-more-btn:hover { color: var(--ink); border-color: var(--border-strong); }
.wf-step-name {
  font-weight: 550;
  color: var(--ink);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.wf-step-meta {
  font-size: 11.5px;
  color: var(--ink-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.bar-track {
  position: relative;
  height: 16px;
  background: var(--surface-subtle);
  border-radius: 4px;
  overflow: hidden;
}
.bar-p95 {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  background: var(--accent-mid);
  border-radius: 4px;
}
.bar-p50 {
  position: absolute;
  top: 0;
  left: 0;
  height: 100%;
  background: var(--baseline);
  border-radius: 4px 0 0 4px;
}
.bar-p95.hot { background: var(--accent); opacity: 0.85; }
.num-cell {
  text-align: right;
  font-variant-numeric: tabular-nums;
  font-size: 12.5px;
  color: var(--ink-secondary);
}
.num-cell.strong { font-weight: 650; color: var(--ink); }
.num-cell.hot { font-weight: 650; color: var(--accent); }
.runner-strip {
  margin-top: 14px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.runner-strip-head {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  margin-bottom: 10px;
  gap: 12px;
  flex-wrap: wrap;
}
.runner-strip-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink);
}
.stacked-bar {
  display: flex;
  height: 12px;
  border-radius: 6px;
  overflow: hidden;
  background: var(--surface-subtle);
  gap: 2px;
}
.stacked-seg { height: 100%; min-width: 3px; }
.runner-legend {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  margin-top: 9px;
  font-size: 11.5px;
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}
.two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 22px;
  margin-bottom: 22px;
}
.two-col .section { margin-bottom: 0; }
.badge {
  display: inline-block;
  font-family: var(--font-mono);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: 4px;
  border: 1px solid transparent;
  white-space: nowrap;
}
.badge-verified {
  background: var(--teal-soft);
  color: var(--teal);
  border-color: #a7f3d0;
}
.badge-inferred {
  background: var(--amber-soft);
  color: var(--amber);
  border-color: #fde68a;
}
.badge-high {
  background: var(--accent-soft);
  color: var(--accent);
  border-color: #fed7aa;
}
.badge-medium {
  background: var(--amber-soft);
  color: var(--amber);
  border-color: #fde68a;
}
.badge-low {
  background: var(--baseline-soft);
  color: var(--baseline);
  border-color: #cbd5e1;
}
.finding-list {
  display: flex;
  flex-direction: column;
  gap: 14px;
}
.finding-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 13px 15px;
  background: #fcfbf9;
}
.finding-top {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
  margin-bottom: 8px;
}
.finding-name {
  font-weight: 600;
  font-size: 13.5px;
  color: var(--ink);
}
.finding-wf {
  font-size: 11.5px;
  color: var(--ink-muted);
}
.finding-metrics {
  display: flex;
  flex-wrap: wrap;
  gap: 8px 18px;
  font-size: 12.5px;
  color: var(--ink-secondary);
  font-variant-numeric: tabular-nums;
}
.hit-bar {
  margin-top: 8px;
  height: 6px;
  border-radius: 3px;
  background: #fde2d6;
  overflow: hidden;
}
.hit-bar-fill {
  height: 100%;
  background: var(--teal);
}
.data-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
  font-variant-numeric: tabular-nums;
}
.data-table th {
  text-align: left;
  font-size: 11px;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--ink-muted);
  font-weight: 600;
  padding: 0 8px 8px 0;
  border-bottom: 1px solid var(--border);
}
.data-table th.num, .data-table td.num { text-align: right; padding-right: 0; padding-left: 8px; }
.data-table td {
  padding: 9px 8px 9px 0;
  border-bottom: 1px solid #f2f0ea;
  color: var(--ink-secondary);
}
.data-table tr:last-child td { border-bottom: 0; }
.mono { font-family: var(--font-mono); font-size: 12px; color: var(--ink); }
.burst-note {
  margin-top: 14px;
  padding: 11px 13px;
  border-radius: 8px;
  background: var(--accent-soft);
  border: 1px solid #fad3c0;
  font-size: 12.5px;
  color: #7c2d12;
}
.patch-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 16px;
}
.patch-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 16px 18px;
  background: #fcfbf9;
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.patch-head {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 10px;
}
.patch-title {
  font-weight: 620;
  font-size: 13.5px;
  color: var(--ink);
  margin: 0;
}
.patch-why {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-secondary);
}
.patch-code-wrap {
  position: relative;
  margin-top: auto;
}
.patch-code {
  margin: 0;
  padding: 12px 86px 12px 14px;
  background: #f4f2ec;
  border: 1px solid var(--border);
  border-radius: 7px;
  font-family: var(--font-mono);
  font-size: 11.5px;
  line-height: 1.5;
  color: var(--ink);
  overflow-x: auto;
  white-space: pre-wrap;
  word-break: break-word;
}
.copy-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  border: 1px solid var(--border-strong);
  background: var(--surface);
  color: var(--ink-secondary);
  font-family: inherit;
  font-size: 11px;
  font-weight: 500;
  padding: 3px 9px;
  border-radius: 5px;
  cursor: pointer;
}
.copy-btn:hover { color: var(--ink); border-color: var(--ink-muted); }
.empty-state {
  padding: 16px;
  border-radius: 8px;
  background: var(--surface-subtle);
  color: var(--ink-muted);
  font-size: 13px;
}
.footer {
  margin-top: 28px;
  padding-top: 14px;
  border-top: 1px solid var(--border);
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  font-size: 12px;
  color: var(--ink-muted);
}
@media (max-width: 960px) {
  .page { padding: 18px 16px 40px; }
  .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .two-col, .patch-grid { grid-template-columns: 1fr; }
  .wf-header-row, .wf-row {
    grid-template-columns: minmax(130px, 1.2fr) minmax(120px, 1.4fr) 56px 56px 52px;
    gap: 8px;
  }
}
@media (max-width: 600px) {
  .kpi-grid { grid-template-columns: 1fr; }
}`;
}

function buildClientScript() {
  return `(function () {
  var dataEl = document.getElementById("actburn-data");
  if (!dataEl) return;
  var report = JSON.parse(dataEl.textContent || "{}");

  var state = { workflow: "__ALL__", sort: "p95", query: "", expanded: false };
  var wfContainer = document.getElementById("waterfall-rows");
  var moreBtn = document.getElementById("show-more-steps");
  var tabContainer = document.getElementById("workflow-tabs");
  var sortSelect = document.getElementById("sort-select");
  var searchInput = document.getElementById("step-search");

  function fmtDur(sec) {
    var s = Math.max(0, Math.round(Number(sec) || 0));
    if (s < 60) return s + "s";
    var m = Math.floor(s / 60);
    var r = s % 60;
    if (m < 60) return r > 0 ? m + "m " + r + "s" : m + "m";
    return Math.floor(m / 60) + "h " + (m % 60) + "m";
  }

  function esc(str) {
    return String(str == null ? "" : str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function renderWaterfall() {
    if (!wfContainer) return;
    var steps = (report.criticalPath && report.criticalPath.steps) || [];
    var filtered = steps.filter(function (st) {
      if (state.workflow !== "__ALL__" && st.workflow !== state.workflow) return false;
      if (state.query) {
        var q = state.query.toLowerCase();
        var hay = (st.step + " " + st.job + " " + st.workflow).toLowerCase();
        if (hay.indexOf(q) === -1) return false;
      }
      return true;
    });

    filtered.sort(function (a, b) {
      if (state.sort === "total") return b.totalMinutes - a.totalMinutes;
      if (state.sort === "critical") return b.criticalSharePct - a.criticalSharePct || b.p95Seconds - a.p95Seconds;
      return b.p95Seconds - a.p95Seconds;
    });

    var limit = state.expanded ? 25 : 6;
    var top = filtered.slice(0, limit);
    if (moreBtn) {
      if (filtered.length > 6) {
        moreBtn.style.display = "inline-block";
        moreBtn.textContent = state.expanded ? "Show top 6 steps" : "Show all " + Math.min(filtered.length, 25) + " steps";
      } else {
        moreBtn.style.display = "none";
      }
    }
    if (top.length === 0) {
      wfContainer.innerHTML = '<div class="empty-state">No steps match the current filter.</div>';
      return;
    }

    var maxSec = Math.max.apply(null, top.map(function (s) { return s.p95Seconds || 1; }));
    var html = top.map(function (st) {
      var p50Pct = Math.max(2, Math.min(100, (st.p50Seconds / maxSec) * 100));
      var p95Pct = Math.max(p50Pct, Math.min(100, (st.p95Seconds / maxSec) * 100));
      var isHot = st.p95Seconds >= st.p50Seconds * 1.75 || st.p95Seconds >= 180;
      return (
        '<div class="wf-row">' +
          '<div>' +
            '<div class="wf-step-name" title="' + esc(st.step) + '">' + esc(st.step) + '</div>' +
            '<div class="wf-step-meta">' + esc(st.workflow) + ' · ' + esc(st.job) + '</div>' +
          '</div>' +
          '<div class="bar-track" title="p50 ' + fmtDur(st.p50Seconds) + ' / p95 ' + fmtDur(st.p95Seconds) + '">' +
            '<div class="bar-p95' + (isHot ? ' hot' : '') + '" style="width:' + p95Pct.toFixed(1) + '%"></div>' +
            '<div class="bar-p50" style="width:' + p50Pct.toFixed(1) + '%"></div>' +
          '</div>' +
          '<div class="num-cell">' + fmtDur(st.p50Seconds) + '</div>' +
          '<div class="num-cell ' + (isHot ? 'hot' : 'strong') + '">' + fmtDur(st.p95Seconds) + '</div>' +
          '<div class="num-cell">' + st.criticalSharePct + '%</div>' +
        '</div>'
      );
    }).join("");
    wfContainer.innerHTML = html;
  }

  if (tabContainer) {
    tabContainer.addEventListener("click", function (ev) {
      var btn = ev.target.closest("button[data-wf]");
      if (!btn) return;
      state.workflow = btn.getAttribute("data-wf") || "__ALL__";
      tabContainer.querySelectorAll("button[data-wf]").forEach(function (b) {
        b.classList.toggle("active", b === btn);
      });
      renderWaterfall();
    });
  }

  if (sortSelect) {
    sortSelect.addEventListener("change", function () {
      state.sort = sortSelect.value;
      renderWaterfall();
    });
  }

  if (searchInput) {
    searchInput.addEventListener("input", function () {
      state.query = searchInput.value.trim();
      renderWaterfall();
    });
  }

  if (moreBtn) {
    moreBtn.addEventListener("click", function () {
      state.expanded = !state.expanded;
      renderWaterfall();
    });
  }

  document.addEventListener("click", function (ev) {
    var btn = ev.target.closest("button[data-copy-patch]");
    if (!btn) return;
    var pre = btn.parentElement && btn.parentElement.querySelector("pre");
    if (!pre) return;
    var text = pre.textContent || "";
    var done = function () {
      btn.textContent = "Copied";
      setTimeout(function () { btn.textContent = "Copy YAML"; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(done).catch(done);
    } else {
      var ta = document.createElement("textarea");
      ta.value = text;
      document.body.appendChild(ta);
      ta.select();
      try { document.execCommand("copy"); } catch (e) {}
      document.body.removeChild(ta);
      done();
    }
  });

  renderWaterfall();
})();`;
}

function runnerColor(tier) {
  if (tier.startsWith("macos")) return "#d9480f";
  if (tier.startsWith("windows")) return "#d97706";
  if (tier.startsWith("linux-")) return "#0f766e";
  if (tier === "self-hosted") return "#94a3b8";
  return "#2f3e4e";
}

export function renderHtml(report) {
  const { meta, summary } = report;
  const topStep = summary.topBottleneckStep;

  const wfTabsHtml = [
    `<button type="button" class="tab-btn active" data-wf="__ALL__">All Workflows (${report.workflows.length})</button>`,
    ...report.workflows.map(
      (wf) =>
        `<button type="button" class="tab-btn" data-wf="${escapeHtml(wf.name)}">${escapeHtml(wf.name)} (${wf.runs})</button>`
    )
  ].join("");

  // Pre-render initial waterfall rows server-side so static headless capture & no-JS views work identically
  const initialSteps = report.criticalPath.steps.slice(0, 6);
  const maxP95 = initialSteps.length > 0 ? Math.max(...initialSteps.map((s) => s.p95Seconds || 1)) : 1;
  const initialWaterfallHtml =
    initialSteps.length === 0
      ? `<div class="empty-state">No timed workflow steps found in this window.</div>`
      : initialSteps
          .map((st) => {
            const p50Pct = Math.max(2, Math.min(100, (st.p50Seconds / maxP95) * 100));
            const p95Pct = Math.max(p50Pct, Math.min(100, (st.p95Seconds / maxP95) * 100));
            const isHot = st.p95Seconds >= st.p50Seconds * 1.75 || st.p95Seconds >= 180;
            return `<div class="wf-row">
              <div>
                <div class="wf-step-name" title="${escapeHtml(st.step)}">${escapeHtml(st.step)}</div>
                <div class="wf-step-meta">${escapeHtml(st.workflow)} · ${escapeHtml(st.job)}</div>
              </div>
              <div class="bar-track">
                <div class="bar-p95${isHot ? " hot" : ""}" style="width:${p95Pct.toFixed(1)}%"></div>
                <div class="bar-p50" style="width:${p50Pct.toFixed(1)}%"></div>
              </div>
              <div class="num-cell">${escapeHtml(formatDuration(st.p50Seconds))}</div>
              <div class="num-cell ${isHot ? "hot" : "strong"}">${escapeHtml(formatDuration(st.p95Seconds))}</div>
              <div class="num-cell">${st.criticalSharePct}%</div>
            </div>`;
          })
          .join("");

  const runnerSegsHtml = report.runners
    .filter((r) => r.sharePct > 0)
    .map(
      (r) =>
        `<div class="stacked-seg" style="width:${r.sharePct}%;background:${runnerColor(r.tier)}" title="${escapeHtml(r.label)}: ${r.sharePct}% (${r.billableMinutes} billable min)"></div>`
    )
    .join("");

  const runnerLegendHtml = report.runners
    .map((r) => {
      const compactLabel = r.label.replace(/\/min\b/g, "/m");
      return `<span class="legend-item" title="${escapeHtml(r.label)}: ${r.billableMinutes} billable min (${r.rawMinutes} raw min)"><span class="swatch" style="background:${runnerColor(r.tier)}"></span><strong>${escapeHtml(compactLabel)}</strong> ${r.sharePct}% · ${escapeHtml(formatUsd(r.monthlyUsd))}/mo</span>`;
    })
    .join("");

  const cacheHtml =
    report.cacheBleed.findings.length === 0
      ? `<div class="empty-state">No statistically significant cache bleed detected. Pass <code>--with-logs</code> to verify <code>actions/cache</code> hits directly from job logs.</div>`
      : `<div class="finding-list">${report.cacheBleed.findings
          .slice(0, 4)
          .map((f) => {
            const badgeClass = f.confidence === "verified-log" ? "badge-verified" : "badge-inferred";
            return `<div class="finding-card">
              <div class="finding-top">
                <div>
                  <div class="finding-name">${escapeHtml(f.step)}</div>
                  <div class="finding-wf">${escapeHtml(f.workflow)} · ${escapeHtml(f.job)}</div>
                </div>
                <span class="badge ${badgeClass}">${escapeHtml(f.confidence)}</span>
              </div>
              <div class="finding-metrics">
                <span>Hit rate <strong>${f.hitRatePct}%</strong> (${f.hitCount}/${f.samples})</span>
                <span>Hit <strong>${escapeHtml(formatDuration(f.fastMedianSeconds))}</strong> vs Miss <strong style="color:var(--accent)">${escapeHtml(formatDuration(f.slowMedianSeconds))}</strong></span>
                <span>Bleed <strong style="color:var(--accent)">${f.bleedMinutes} min</strong></span>
              </div>
              <div class="hit-bar"><div class="hit-bar-fill" style="width:${Math.max(0, Math.min(100, f.hitRatePct))}%"></div></div>
            </div>`;
          })
          .join("")}</div>`;

  const outcomePillsHtml =
    report.churn.byConclusion.length > 0
      ? `<div class="outcome-pills">${report.churn.byConclusion
          .map(
            (b) =>
              `<span class="outcome-pill">${escapeHtml(b.conclusion)}: <strong>${b.billableMinutes}m</strong> (${b.shareOfTotalPct}%)</span>`
          )
          .join("")}</div>`
      : "";

  const actorsRowsHtml = report.churn.actors
    .slice(0, 6)
    .map(
      (a) => `<tr>
        <td class="mono">${escapeHtml(a.login)}</td>
        <td>${escapeHtml(a.category)}</td>
        <td class="num">${a.runs}</td>
        <td class="num">${a.wastedRuns}</td>
        <td class="num" style="${a.wastedBillableMinutes > 0 ? "color:var(--accent);font-weight:600" : ""}">${a.wastedBillableMinutes}m</td>
        <td class="num">${escapeHtml(formatUsd(a.monthlyWasteUsd))}</td>
      </tr>`
    )
    .join("");

  const burstNoteHtml =
    report.churn.rapidRepushBursts.length > 0
      ? (() => {
          const b = report.churn.rapidRepushBursts[0];
          return `<div class="burst-note"><strong>${report.churn.rapidRepushBursts.length} rapid repush burst(s)</strong> within 15 minutes detected (top: <span class="mono">${escapeHtml(b.actor)}</span> on <span class="mono">${escapeHtml(b.branch)}</span> — ${b.runCount} runs in ${b.spanMinutes}m, ${b.supersededBillableMinutes} superseded billable min).</div>`;
        })()
      : "";

  const patchesHtml =
    report.recommendations.length === 0
      ? `<div class="empty-state">No high-priority workflow YAML issues flagged in this window.</div>`
      : `<div class="patch-grid">${report.recommendations
          .slice(0, 4)
          .map((rec) => {
            const sevClass = rec.severity === "high" ? "badge-high" : rec.severity === "medium" ? "badge-medium" : "badge-low";
            const saveLabel =
              rec.estimatedMonthlySaveUsd > 0 ? `Est. save ${formatUsd(rec.estimatedMonthlySaveUsd)}/mo` : rec.workflow;
            return `<div class="patch-card">
              <div class="patch-head">
                <div>
                  <h3 class="patch-title">${escapeHtml(rec.title)}</h3>
                  <div class="finding-wf">${escapeHtml(rec.workflow)} · ${escapeHtml(saveLabel)}</div>
                </div>
                <span class="badge ${sevClass}">${escapeHtml(rec.severity)}</span>
              </div>
              <p class="patch-why">${escapeHtml(rec.why)}</p>
              <div class="patch-code-wrap">
                <button type="button" class="copy-btn" data-copy-patch="1">Copy YAML</button>
                <pre class="patch-code">${escapeHtml(rec.patchYaml)}</pre>
              </div>
            </div>`;
          })
          .join("")}</div>`;

  // Slim payload for interactive client rendering (zero secrets)
  const clientPayload = {
    meta,
    workflows: report.workflows,
    criticalPath: { steps: report.criticalPath.steps.slice(0, 60) }
  };

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>actburn — ${escapeHtml(meta.repo)}</title>
  <style>${buildStyles()}</style>
</head>
<body>
  <main class="page">
    <header class="header">
      <div class="brand-row">
        <span class="wordmark"><span class="wordmark-dot"></span>actburn</span>
        <span class="repo-slug">${escapeHtml(meta.repo)}</span>
      </div>
      <div class="meta-pills">
        <span>${meta.runsAnalyzed} runs · ${meta.jobsAnalyzed} jobs</span>
        <span>${meta.observedSpanDays}d window</span>
        <span>Source: ${escapeHtml(meta.source)}</span>
      </div>
    </header>

    <div class="billing-banner">
      <span>${escapeHtml(meta.billingNote)}</span>
      <span>${escapeHtml(meta.projectionNote)}</span>
    </div>

    <section class="kpi-grid" aria-label="Summary Metrics">
      <div class="kpi">
        <div class="kpi-label">Billable Minutes</div>
        <div class="kpi-value">${summary.totalBillableMinutes.toLocaleString("en-US")}</div>
        <div class="kpi-sub">${summary.totalRawMinutes} raw min across ${meta.jobsAnalyzed} jobs</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Est. 30-Day Spend</div>
        <div class="kpi-value">${escapeHtml(formatUsd(summary.monthlyUsd))}</div>
        <div class="kpi-sub">${escapeHtml(formatUsd(summary.observedUsd))} observed · private-repo equiv</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Wasted Spend</div>
        <div class="kpi-value accent">${summary.wastePct}%</div>
        <div class="kpi-sub">${summary.wastedBillableMinutes} billable min · ${escapeHtml(formatUsd(summary.monthlyWastedUsd))}/mo</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">Top Bottleneck Step</div>
        <div class="kpi-value compact">${topStep ? escapeHtml(topStep.step) : "None"}</div>
        <div class="kpi-sub">${topStep ? `p50 ${escapeHtml(formatDuration(topStep.p50Seconds))} · p95 ${escapeHtml(formatDuration(topStep.p95Seconds))} · ${escapeHtml(topStep.workflow)}` : "No timed steps"}</div>
      </div>
    </section>

    <section class="section" aria-label="Critical Path Waterfall">
      <div class="section-head">
        <div>
          <h2 class="section-title">Critical Path &amp; Step Latency Waterfall</h2>
          <p class="section-sub">Median (p50) vs tail (p95) step duration across analyzed runs. Filter by workflow or search steps.</p>
        </div>
        <div class="controls">
          <div class="tab-group" id="workflow-tabs">${wfTabsHtml}</div>
          <div class="controls-right">
            <select id="sort-select" class="select-input" aria-label="Sort steps">
              <option value="p95">Sort by p95</option>
              <option value="total">Sort by total time</option>
              <option value="critical">Sort by critical share</option>
            </select>
            <input id="step-search" class="search-input" type="search" placeholder="Filter step or job..." aria-label="Filter steps" />
          </div>
        </div>
      </div>

      <div class="legend">
        <span class="legend-item"><span class="swatch" style="background:var(--baseline)"></span>p50 median</span>
        <span class="legend-item"><span class="swatch" style="background:var(--accent-mid)"></span>p95 tail</span>
        <span class="legend-item"><span class="swatch" style="background:var(--accent)"></span>High variance / bottleneck tail</span>
      </div>

      <div class="wf-header-row">
        <div>Step / Workflow</div>
        <div>Duration Distribution (p50 → p95)</div>
        <div class="num-cell">p50</div>
        <div class="num-cell">p95</div>
        <div class="num-cell">Crit %</div>
      </div>
      <div class="waterfall" id="waterfall-rows">${initialWaterfallHtml}</div>
      <button type="button" id="show-more-steps" class="show-more-btn" style="display:${report.criticalPath.steps.length > 6 ? "inline-block" : "none"}">Show all ${Math.min(report.criticalPath.steps.length, 25)} steps</button>

      <div class="runner-strip">
        <div class="runner-strip-head">
          <span class="runner-strip-title">Runner Cost &amp; Quota Share (2026 Official Pricing)</span>
          <span class="finding-wf">Queue wait: avg ${escapeHtml(formatDuration(summary.avgQueueSeconds))} · p95 ${escapeHtml(formatDuration(summary.p95QueueSeconds))}</span>
        </div>
        <div class="stacked-bar">${runnerSegsHtml}</div>
        <div class="runner-legend">${runnerLegendHtml}</div>
      </div>
    </section>

    <div class="two-col">
      <section class="section" aria-label="Cache Bleed Attribution">
        <div class="section-head">
          <div>
            <h2 class="section-title">Cache Bleed Attribution</h2>
            <p class="section-sub">${summary.cacheBleedMinutes} min cumulative penalty · distinguishes log-verified hits from bimodal inference.</p>
          </div>
        </div>
        ${cacheHtml}
      </section>

      <section class="section" aria-label="Agent and Bot Churn">
        <div class="section-head">
          <div>
            <h2 class="section-title">Agent / Bot &amp; Retry Churn</h2>
            <p class="section-sub">Wasted billable minutes from cancelled, failed, timed-out, and superseded rapid-repush runs.</p>
          </div>
        </div>
        ${outcomePillsHtml}
        ${
          report.churn.actors.length === 0
            ? `<div class="empty-state">No actor churn recorded in this window.</div>`
            : `<table class="data-table">
                <thead>
                  <tr>
                    <th>Actor</th>
                    <th>Role</th>
                    <th class="num">Runs</th>
                    <th class="num">Wasted</th>
                    <th class="num">Waste Min</th>
                    <th class="num">Est / 30d</th>
                  </tr>
                </thead>
                <tbody>${actorsRowsHtml}</tbody>
              </table>`
        }
        ${burstNoteHtml}
      </section>
    </div>

    <section class="section" aria-label="Recommended Workflow Patches">
      <div class="section-head">
        <div>
          <h2 class="section-title">Actionable Workflow YAML Patches</h2>
          <p class="section-sub">Copy-pasteable fixes grounded directly in observed waste and workflow configuration checks.</p>
        </div>
      </div>
      ${patchesHtml}
    </section>

    <footer class="footer">
      <span>Generated offline by actburn v${escapeHtml(VERSION)} · ${escapeHtml(meta.pricingReference || "2026 GitHub Actions official runner pricing")} · Zero backend · Read-only audit</span>
      <span>Snapshot: ${escapeHtml(meta.fetchedAt)}</span>
    </footer>
  </main>

  <script id="actburn-data" type="application/json">${safeJsonForScript(clientPayload)}</script>
  <script>${buildClientScript()}</script>
</body>
</html>`;
}
