// Core pure-computation engine for actburn:
// 1. Runner multiplier billing & whole-minute ceiling calculator
// 2. Critical-path & step latency (p50/p95 + queue wait) anatomy
// 3. Cache bleed attribution (verified-log + inferred-bimodal)
// 4. Agent/bot retry, cancellation & rapid-repush churn audit

export const BASE_LINUX_USD_PER_MIN = 0.006;
export const PRICING_REFERENCE = "2026 GitHub Actions official runner pricing";

const WASTED_CONCLUSIONS = new Set([
  "cancelled",
  "failure",
  "timed_out",
  "startup_failure",
  "action_required"
]);

const AI_AGENT_PATTERNS = [
  /claude/i,
  /copilot/i,
  /codex/i,
  /devin/i,
  /cursor/i,
  /aider/i,
  /openhands/i,
  /all-hands/i,
  /coderabbit/i,
  /sweep/i,
  /jules/i,
  /factory-droid/i,
  /codegen/i,
  /mentat/i
];

const DEPENDENCY_BOT_PATTERNS = [
  /dependabot/i,
  /renovate/i,
  /snyk/i,
  /greenkeeper/i,
  /pyup/i
];

const CACHE_STEP_PATTERN = /\bcache\b|restore|setup-node|setup-python|setup-go|setup-java|rust-cache|pnpm\/action-setup|setup-uv/i;
const INSTALL_BUILD_STEP_PATTERN = /\binstall\b|\bnpm ci\b|\bpnpm\b|\byarn\b|\bpip\b|\buv sync\b|\bcargo\b|\bgo (build|test|mod)\b|\bgradle\b|\bmaven\b|\bmvn\b|\bbundle\b|\bcomposer\b|\bbuild\b|\bcompile\b|\bdeps\b|\bdependencies\b|\brestore\b|\bcache\b/i;

const LOG_HIT_PATTERNS = [
  /Cache restored from key:/i,
  /Cache restored successfully/i,
  /Found cache for\b/i,
  /Cache hit occurred on the primary key/i,
  /Cache hit for:/i,
  /Restored cache from\b/i
];

const LOG_MISS_PATTERNS = [
  /Cache not found for input keys:/i,
  /Cache miss for:/i,
  /No cache found for\b/i,
  /Cache was not found/i
];

const LOG_RESERVE_ERROR_PATTERNS = [
  /Unable to reserve cache with key/i,
  /Cache size of .* exceeds/i,
  /Failed to save:/i
];

function round4(n) {
  return Math.round((n || 0) * 10_000) / 10_000;
}

/**
 * Classify a GitHub Actions runner from job labels (and optional runner name).
 * Follows 2026 GitHub Actions official per-minute runner pricing (USD/min)
 * while preserving standard included-minute quota multipliers (1x/2x/10x):
 * - Linux 2-core x64 standard: $0.006/min (1x quota)
 * - Linux 2-core arm64 standard: $0.005/min (1x quota)
 * - Windows 2-core x64 standard: $0.010/min (2x quota)
 * - Windows 2-core arm64 standard: $0.008/min (2x quota)
 * - macOS standard (3/4-core, e.g. macos-14 / macos-15 / macos-latest): $0.062/min (10x quota)
 * - Larger runners (direct per-minute billing, outside standard included minutes):
 *   - Linux x64: 4c $0.012, 8c $0.022, 16c $0.042 ($0.002 + cores * $0.0025)
 *   - Linux arm64: 4c $0.008, 8c $0.014, 16c $0.026 ($0.002 + cores * $0.0015)
 *   - Windows x64: 4c $0.022, 8c $0.042, 16c $0.082 ($0.002 + cores * $0.005)
 *   - Windows arm64: 4c $0.014, 8c $0.026 ($0.002 + cores * $0.003)
 *   - macOS 12-core large: $0.077/min; macOS 5-core M2 Pro (xlarge): $0.102/min
 * - Self-hosted: $0.000/min (0x, tracked separately)
 */
export function classifyRunner(labels = [], runnerName = "") {
  const normalized = (Array.isArray(labels) ? labels : [])
    .map((l) => String(l || "").trim().toLowerCase())
    .filter(Boolean);
  const joined = `${normalized.join(" ")} ${String(runnerName || "").toLowerCase()}`;
  const isArm = /(?:^|[-_\s])arm(?:64)?(?=$|[-_\s])/.test(joined);

  if (normalized.includes("self-hosted") || /\bself-hosted\b/.test(joined)) {
    const os = /macos|osx|darwin/.test(joined)
      ? "macos"
      : /windows|win32/.test(joined)
        ? "windows"
        : "linux";
    return {
      tier: "self-hosted",
      label: "Self-hosted ($0/min)",
      os,
      arch: isArm ? "arm64" : "x64",
      multiplier: 0,
      quotaMultiplier: 0,
      usdPerMin: 0,
      selfHosted: true,
      isLarger: false
    };
  }

  // Extract explicit core count from larger runner labels like "ubuntu-latest-4-cores", "ubuntu-24.04-16-cores", "windows-2022-8-cores"
  const coreMatch = joined.match(/\b(\d{1,2})[-_\s]?cores?\b/i);
  const cores = coreMatch ? Number(coreMatch[1]) : null;

  const isMac = normalized.some((l) => l.startsWith("macos")) || /\bmacos\b/.test(joined);
  if (isMac) {
    if (/\bxlarge\b|\bm2[-_\s]?pro\b|\b5[-_\s]?cores?\b/.test(joined)) {
      const usdPerMin = 0.102;
      return {
        tier: "macos-xlarge",
        label: "macOS M2 Pro ($0.102/min)",
        os: "macos",
        arch: "arm64",
        multiplier: round1(usdPerMin / BASE_LINUX_USD_PER_MIN),
        quotaMultiplier: null,
        usdPerMin,
        selfHosted: false,
        isLarger: true
      };
    }
    if (/\blarge\b|\bmacos[-_]?l\b|\b12[-_\s]?cores?\b/.test(joined)) {
      const usdPerMin = 0.077;
      return {
        tier: "macos-large",
        label: "macOS 12-core ($0.077/min)",
        os: "macos",
        arch: "x64",
        multiplier: round1(usdPerMin / BASE_LINUX_USD_PER_MIN),
        quotaMultiplier: null,
        usdPerMin,
        selfHosted: false,
        isLarger: true
      };
    }
    const macArch = isArm || /\bmacos-(14|15|latest)\b/.test(joined) ? "arm64" : "x64";
    return {
      tier: "macos",
      label: "macOS ($0.062/min · 10x)",
      os: "macos",
      arch: macArch,
      multiplier: 10,
      quotaMultiplier: 10,
      usdPerMin: 0.062,
      selfHosted: false,
      isLarger: false
    };
  }

  const isWindows = normalized.some((l) => l.startsWith("windows")) || /\bwindows\b/.test(joined);
  if (isWindows) {
    if (cores && cores >= 4) {
      if (isArm) {
        const usdPerMin = round4(0.002 + cores * 0.003);
        return {
          tier: `windows-arm64-${cores}c`,
          label: `Windows arm64 ${cores}c ($${usdPerMin.toFixed(3)}/min)`,
          os: "windows",
          arch: "arm64",
          multiplier: round1(usdPerMin / BASE_LINUX_USD_PER_MIN),
          quotaMultiplier: null,
          usdPerMin,
          selfHosted: false,
          isLarger: true
        };
      }
      const usdPerMin = round4(0.002 + cores * 0.005);
      return {
        tier: `windows-${cores}c`,
        label: `Windows ${cores}c ($${usdPerMin.toFixed(3)}/min)`,
        os: "windows",
        arch: "x64",
        multiplier: round1(usdPerMin / BASE_LINUX_USD_PER_MIN),
        quotaMultiplier: null,
        usdPerMin,
        selfHosted: false,
        isLarger: true
      };
    }
    if (isArm) {
      return {
        tier: "windows-arm64",
        label: "Windows arm64 ($0.008/min · 2x)",
        os: "windows",
        arch: "arm64",
        multiplier: 2,
        quotaMultiplier: 2,
        usdPerMin: 0.008,
        selfHosted: false,
        isLarger: false
      };
    }
    return {
      tier: "windows",
      label: "Windows ($0.010/min · 2x)",
      os: "windows",
      arch: "x64",
      multiplier: 2,
      quotaMultiplier: 2,
      usdPerMin: 0.01,
      selfHosted: false,
      isLarger: false
    };
  }

  // Linux (ubuntu-* / linux / default GitHub-hosted)
  if (cores && cores >= 4) {
    if (isArm) {
      const usdPerMin = round4(0.002 + cores * 0.0015);
      return {
        tier: `linux-arm64-${cores}c`,
        label: `Linux arm64 ${cores}c ($${usdPerMin.toFixed(3)}/min)`,
        os: "linux",
        arch: "arm64",
        multiplier: round1(usdPerMin / BASE_LINUX_USD_PER_MIN),
        quotaMultiplier: null,
        usdPerMin,
        selfHosted: false,
        isLarger: true
      };
    }
    const usdPerMin = round4(0.002 + cores * 0.0025);
    return {
      tier: `linux-${cores}c`,
      label: `Linux ${cores}c ($${usdPerMin.toFixed(3)}/min)`,
      os: "linux",
      arch: "x64",
      multiplier: round1(usdPerMin / BASE_LINUX_USD_PER_MIN),
      quotaMultiplier: null,
      usdPerMin,
      selfHosted: false,
      isLarger: true
    };
  }

  if (isArm) {
    return {
      tier: "linux-arm64",
      label: "Linux arm64 ($0.005/min · 1x)",
      os: "linux",
      arch: "arm64",
      multiplier: 1,
      quotaMultiplier: 1,
      usdPerMin: 0.005,
      selfHosted: false,
      isLarger: false
    };
  }

  return {
    tier: "linux",
    label: "Linux ($0.006/min · 1x)",
    os: "linux",
    arch: "x64",
    multiplier: 1,
    quotaMultiplier: 1,
    usdPerMin: BASE_LINUX_USD_PER_MIN,
    selfHosted: false,
    isLarger: false
  };
}

/**
 * GitHub rounds each job's execution duration UP to the nearest whole minute.
 * Zero-second / skipped jobs incur 0 billable minutes.
 * `billableMinutes` reflects included-plan minute consumption for standard runners
 * (1x/2x/10x) or Linux-x64 cost-equivalent minutes for larger runners;
 * `costUsd` is always computed directly from 2026 official per-minute USD rates.
 */
export function billableMinutesForJob(execSeconds, runnerInfo) {
  if (!Number.isFinite(execSeconds) || execSeconds <= 0) {
    return { roundedMinutes: 0, billableMinutes: 0, costUsd: 0 };
  }
  const roundedMinutes = Math.ceil(execSeconds / 60);
  if (runnerInfo.selfHosted) {
    return { roundedMinutes, billableMinutes: 0, costUsd: 0 };
  }
  const billableMinutes = round1(roundedMinutes * runnerInfo.multiplier);
  const costUsd = round4(roundedMinutes * runnerInfo.usdPerMin);
  return { roundedMinutes, billableMinutes, costUsd };
}

/**
 * Linear-interpolation percentile over numeric array (0 <= p <= 1).
 */
export function percentile(values, p) {
  if (!values || values.length === 0) return 0;
  const sorted = [...values].filter(Number.isFinite).sort((a, b) => a - b);
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0];
  const idx = Math.max(0, Math.min(sorted.length - 1, p * (sorted.length - 1)));
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sorted[lo];
  const weight = idx - lo;
  return sorted[lo] * (1 - weight) + sorted[hi] * weight;
}

export function parseTimestampMs(ts) {
  if (!ts) return null;
  const ms = Date.parse(ts);
  return Number.isFinite(ms) ? ms : null;
}

export function diffSeconds(startTs, endTs) {
  const s = parseTimestampMs(startTs);
  const e = parseTimestampMs(endTs);
  if (s === null || e === null) return 0;
  return Math.max(0, (e - s) / 1000);
}

/**
 * Parse raw GitHub Actions job log text for actions/cache & setup-* hit/miss signals.
 */
export function parseCacheLogSignals(logText) {
  if (!logText || typeof logText !== "string") {
    return { hasSignal: false, hits: 0, misses: 0, reserveErrors: 0, matchedKeys: [] };
  }
  const lines = logText.split(/\r?\n/);
  let hits = 0;
  let misses = 0;
  let reserveErrors = 0;
  const matchedKeys = [];

  for (const line of lines) {
    if (LOG_HIT_PATTERNS.some((re) => re.test(line))) {
      hits += 1;
      const keyMatch = line.match(/key:\s*([^\s,]+)/i);
      if (keyMatch && matchedKeys.length < 5) matchedKeys.push(keyMatch[1]);
    } else if (LOG_MISS_PATTERNS.some((re) => re.test(line))) {
      misses += 1;
      const keyMatch = line.match(/keys?:\s*([^\s,]+)/i);
      if (keyMatch && matchedKeys.length < 5) matchedKeys.push(keyMatch[1]);
    }
    if (LOG_RESERVE_ERROR_PATTERNS.some((re) => re.test(line))) {
      reserveErrors += 1;
    }
  }

  return {
    hasSignal: hits > 0 || misses > 0 || reserveErrors > 0,
    hits,
    misses,
    reserveErrors,
    matchedKeys
  };
}

/**
 * Optimal 1D 2-cluster split (minimum within-cluster SSE) to detect bimodal
 * fast-hit vs slow-miss step duration clusters without guessing a fixed threshold.
 * Returns null if sample count < 5 or distribution is not convincingly bimodal.
 */
export function detectBimodalSplit(durations) {
  const clean = (durations || []).filter((n) => Number.isFinite(n) && n > 0).sort((a, b) => a - b);
  if (clean.length < 5) return null;

  let bestSplit = -1;
  let bestSse = Infinity;

  const clusterSse = (arr) => {
    const mean = arr.reduce((s, v) => s + v, 0) / arr.length;
    return arr.reduce((s, v) => s + (v - mean) ** 2, 0);
  };

  for (let k = 2; k <= clean.length - 1; k += 1) {
    const fast = clean.slice(0, k);
    const slow = clean.slice(k);
    const sse = clusterSse(fast) + clusterSse(slow);
    if (sse < bestSse) {
      bestSse = sse;
      bestSplit = k;
    }
  }

  if (bestSplit < 2) return null;
  const fastCluster = clean.slice(0, bestSplit);
  const slowCluster = clean.slice(bestSplit);
  const fastMedian = percentile(fastCluster, 0.5);
  const slowMedian = percentile(slowCluster, 0.5);
  const minSlow = slowCluster[0];
  const penaltyPerMiss = slowMedian - fastMedian;

  // Guardrails against false positives on noisy or short steps:
  if (fastMedian <= 0) return null;
  if (slowMedian < fastMedian * 1.8) return null;
  if (penaltyPerMiss < 15) return null;
  if (minSlow < fastMedian * 1.5) return null;

  const bleedSeconds = slowCluster.reduce((sum, v) => sum + Math.max(0, v - fastMedian), 0);
  return {
    fastCluster,
    slowCluster,
    fastMedian,
    slowMedian,
    penaltyPerMiss,
    bleedSeconds,
    hitRatePct: (fastCluster.length / clean.length) * 100
  };
}

/**
 * Classify actor as ai-agent, dependency-bot, ci-bot, or human.
 */
export function classifyActor(actorLogin = "", actorType = "") {
  const login = String(actorLogin || "unknown").trim();
  const type = String(actorType || "").trim().toLowerCase();

  if (AI_AGENT_PATTERNS.some((re) => re.test(login))) {
    return { category: "ai-agent", isAutomated: true, login };
  }
  if (DEPENDENCY_BOT_PATTERNS.some((re) => re.test(login))) {
    return { category: "dependency-bot", isAutomated: true, login };
  }
  if (type === "bot" || /\[bot\]$/i.test(login) || /^github-actions$/i.test(login) || /-bot$/i.test(login)) {
    return { category: "ci-bot", isAutomated: true, login };
  }
  return { category: "human", isAutomated: false, login };
}

function round1(n) {
  return Math.round((n || 0) * 10) / 10;
}

function round2(n) {
  return Math.round((n || 0) * 100) / 100;
}

/**
 * Parse a GitHub Actions matrix job name such as "test (ubuntu-latest, 20)"
 * into `{ family: "test", matrixLabel: "ubuntu-latest, 20" }`.
 * Returns null if the job name does not have a trailing balanced `(...)` suffix.
 */
export function parseMatrixJobName(jobName) {
  const str = String(jobName || "").trim();
  if (!str.endsWith(")")) return null;

  let depth = 0;
  let openIdx = -1;
  for (let i = str.length - 1; i >= 0; i -= 1) {
    const ch = str[i];
    if (ch === ")") depth += 1;
    else if (ch === "(") {
      depth -= 1;
      if (depth === 0) {
        openIdx = i;
        break;
      }
    }
  }
  if (openIdx <= 0) return null;

  const family = str.slice(0, openIdx).trim();
  const matrixLabel = str.slice(openIdx + 1, -1).trim();
  if (!family || !matrixLabel) return null;
  return { family, matrixLabel };
}

/**
 * Reconstruct the critical-path job chain for a single workflow run.
 * Starts from the job finishing last (which literally determines wall-clock end time)
 * and walks backwards across likely sequential `needs:` handoffs.
 */
function findCriticalChainForRun(evaluatedJobs) {
  const timed = evaluatedJobs.filter((j) => j.startedMs !== null && j.completedMs !== null && j.execSeconds > 0);
  if (timed.length === 0) return [];

  const earliestStart = Math.min(...timed.map((j) => j.startedMs));
  let current = timed.reduce((best, j) => (j.completedMs > best.completedMs ? j : best), timed[0]);
  const chain = [current];
  const visited = new Set([current.id]);

  while (current.startedMs - earliestStart > 15_000) {
    // Look for a predecessor job that completed just before `current` started (within [-5s, +45s])
    const candidates = timed.filter(
      (j) =>
        !visited.has(j.id) &&
        j.completedMs <= current.startedMs + 5_000 &&
        current.startedMs - j.completedMs <= 45_000
    );
    if (candidates.length === 0) break;
    const prev = candidates.reduce((best, j) => (j.completedMs > best.completedMs ? j : best), candidates[0]);
    chain.unshift(prev);
    visited.add(prev.id);
    current = prev;
  }

  return chain;
}

/**
 * Analyze a normalized GitHub Actions dataset across all 4 engines.
 */
export function analyzeDataset(dataset) {
  const runs = Array.isArray(dataset?.runs) ? dataset.runs : [];
  const repo = dataset?.repo || "unknown/repo";
  const isPrivate = typeof dataset?.isPrivate === "boolean" ? dataset.isPrivate : null;

  // Compute observed time window in days
  const runCreatedTimestamps = runs
    .map((r) => parseTimestampMs(r.created_at))
    .filter((ms) => ms !== null);
  let observedSpanDays = 1;
  let projectionNote = "single-day window (no extrapolation beyond 1d floor)";
  if (runCreatedTimestamps.length >= 2) {
    const spanMs = Math.max(...runCreatedTimestamps) - Math.min(...runCreatedTimestamps);
    const rawDays = spanMs / 86_400_000;
    observedSpanDays = Math.max(1, rawDays);
    projectionNote =
      rawDays < 1
        ? `observed ${round2(rawDays * 24)}h span (clamped to 1.0d floor for 30d projection)`
        : `extrapolated from ${round1(rawDays)}d observed span to 30d`;
  } else if (runCreatedTimestamps.length === 1) {
    projectionNote = "single run sample (projected from 1.0d floor)";
  } else {
    projectionNote = "no runs in window";
  }
  const projectionFactor = runs.length > 0 ? 30 / observedSpanDays : 0;

  const billingNote =
    isPrivate === true
      ? "Private repo: 2026 GitHub Actions official USD/min rates with whole-minute job ceiling (standard plan quota multipliers: 1x/2x/10x)."
      : "Public repos get free standard runners; figures show 2026 private-repo USD rates & 1x/2x/10x plan-minute quota equivalents.";

  // Aggregation maps
  const workflowMap = new Map();
  const runnerMap = new Map();
  const jobAggMap = new Map();
  const stepAggMap = new Map();
  const actorMap = new Map();
  const conclusionMap = new Map();
  const matrixFamilyMap = new Map();

  // Cache tracking maps
  const logCacheGroups = new Map(); // key: workflow||job||step -> { hits: number[], misses: number[], runnerMultiplierSum, count, reserveErrors }
  const bimodalCandidates = new Map(); // key: workflow||job||step -> { durations: number[], runnerMultiplierSum, count, hasCacheContext: boolean }

  let totalRawMinutes = 0;
  let totalBillableMinutes = 0;
  let selfHostedMinutes = 0;
  let observedUsd = 0;
  let wastedBillableMinutes = 0;
  let wastedRawMinutes = 0;
  let wastedUsd = 0;
  let jobsAnalyzed = 0;
  let stepsAnalyzed = 0;
  let logVerifiedJobs = 0;
  let totalReserveErrors = 0;

  const allRunQueueSeconds = [];
  const allRunWallSeconds = [];
  const recentRuns = [];

  for (const run of runs) {
    const rawWorkflowName = run.name || run.path || `Workflow #${run.workflow_id || "unknown"}`;
    // Collapse GitHub's dynamic per-run Dependabot names ("npm_and_yarn in /. - Update #12345")
    const workflowName = rawWorkflowName.replace(/\s+-\s+Update\s+#\d+$/i, "").trim() || rawWorkflowName;
    const workflowPath = run.path || "";
    const runConclusion = String(run.conclusion || run.status || "unknown").toLowerCase();
    const actorInfo = classifyActor(run.actor || run.triggering_actor || "unknown", run.actor_type);

    if (!workflowMap.has(workflowName)) {
      workflowMap.set(workflowName, {
        name: workflowName,
        path: workflowPath,
        runs: 0,
        successRuns: 0,
        failedRuns: 0,
        cancelledRuns: 0,
        timedOutRuns: 0,
        rawMinutes: 0,
        billableMinutes: 0,
        selfHostedMinutes: 0,
        observedUsd: 0,
        wastedBillableMinutes: 0,
        wastedUsd: 0,
        wallSecondsList: [],
        queueSecondsList: [],
        runnerBreakdown: new Map()
      });
    }
    const wf = workflowMap.get(workflowName);
    wf.runs += 1;
    if (runConclusion === "success") wf.successRuns += 1;
    else if (runConclusion === "cancelled") wf.cancelledRuns += 1;
    else if (runConclusion === "timed_out") wf.timedOutRuns += 1;
    else if (WASTED_CONCLUSIONS.has(runConclusion)) wf.failedRuns += 1;

    if (!actorMap.has(actorInfo.login)) {
      actorMap.set(actorInfo.login, {
        login: actorInfo.login,
        category: actorInfo.category,
        isAutomated: actorInfo.isAutomated,
        runs: 0,
        wastedRuns: 0,
        cancelledRuns: 0,
        failedRuns: 0,
        billableMinutes: 0,
        wastedBillableMinutes: 0,
        observedUsd: 0,
        wastedUsd: 0
      });
    }
    const actorStat = actorMap.get(actorInfo.login);
    actorStat.runs += 1;
    if (WASTED_CONCLUSIONS.has(runConclusion)) {
      actorStat.wastedRuns += 1;
      if (runConclusion === "cancelled") actorStat.cancelledRuns += 1;
      else actorStat.failedRuns += 1;
    }

    const jobs = Array.isArray(run.jobs) ? run.jobs : [];
    const evaluatedJobs = [];

    let runRawMinutes = 0;
    let runBillableMinutes = 0;
    let runObservedUsd = 0;
    let runWastedBillable = 0;
    let runWastedUsd = 0;

    for (const job of jobs) {
      jobsAnalyzed += 1;
      const startedMs = parseTimestampMs(job.started_at);
      const completedMs = parseTimestampMs(job.completed_at);
      const createdMs = parseTimestampMs(job.created_at) ?? parseTimestampMs(run.created_at);
      const execSeconds =
        startedMs !== null && completedMs !== null ? Math.max(0, (completedMs - startedMs) / 1000) : 0;
      const queueSeconds =
        startedMs !== null && createdMs !== null ? Math.max(0, (startedMs - createdMs) / 1000) : 0;

      const runnerInfo = classifyRunner(job.labels, job.runner_name);
      const billing = billableMinutesForJob(execSeconds, runnerInfo);
      const jobConclusion = String(job.conclusion || runConclusion || "unknown").toLowerCase();
      const jobIsWasted = WASTED_CONCLUSIONS.has(jobConclusion) || WASTED_CONCLUSIONS.has(runConclusion);

      const rawMin = execSeconds / 60;
      runRawMinutes += rawMin;
      runBillableMinutes += billing.billableMinutes;
      runObservedUsd += billing.costUsd;

      totalRawMinutes += rawMin;
      totalBillableMinutes += billing.billableMinutes;
      observedUsd += billing.costUsd;
      if (runnerInfo.selfHosted) {
        selfHostedMinutes += rawMin;
        wf.selfHostedMinutes += rawMin;
      }

      if (jobIsWasted) {
        wastedBillableMinutes += billing.billableMinutes;
        wastedRawMinutes += rawMin;
        wastedUsd += billing.costUsd;
        runWastedBillable += billing.billableMinutes;
        runWastedUsd += billing.costUsd;

        const bucketKey = WASTED_CONCLUSIONS.has(jobConclusion) ? jobConclusion : runConclusion;
        if (!conclusionMap.has(bucketKey)) {
          conclusionMap.set(bucketKey, {
            conclusion: bucketKey,
            jobs: 0,
            rawMinutes: 0,
            billableMinutes: 0,
            observedUsd: 0
          });
        }
        const cBucket = conclusionMap.get(bucketKey);
        cBucket.jobs += 1;
        cBucket.rawMinutes += rawMin;
        cBucket.billableMinutes += billing.billableMinutes;
        cBucket.observedUsd += billing.costUsd;
      }

      // Runner breakdown (global + workflow)
      if (!runnerMap.has(runnerInfo.tier)) {
        runnerMap.set(runnerInfo.tier, {
          tier: runnerInfo.tier,
          label: runnerInfo.label,
          os: runnerInfo.os,
          arch: runnerInfo.arch,
          multiplier: runnerInfo.multiplier,
          quotaMultiplier: runnerInfo.quotaMultiplier,
          usdPerMin: runnerInfo.usdPerMin,
          selfHosted: runnerInfo.selfHosted,
          isLarger: runnerInfo.isLarger,
          jobs: 0,
          rawMinutes: 0,
          roundedMinutes: 0,
          billableMinutes: 0,
          observedUsd: 0
        });
      }
      const rAgg = runnerMap.get(runnerInfo.tier);
      rAgg.jobs += 1;
      rAgg.rawMinutes += rawMin;
      rAgg.roundedMinutes += billing.roundedMinutes;
      rAgg.billableMinutes += billing.billableMinutes;
      rAgg.observedUsd += billing.costUsd;

      if (!wf.runnerBreakdown.has(runnerInfo.tier)) {
        wf.runnerBreakdown.set(runnerInfo.tier, {
          tier: runnerInfo.tier,
          label: runnerInfo.label,
          multiplier: runnerInfo.multiplier,
          billableMinutes: 0,
          observedUsd: 0
        });
      }
      const wfRunner = wf.runnerBreakdown.get(runnerInfo.tier);
      wfRunner.billableMinutes += billing.billableMinutes;
      wfRunner.observedUsd += billing.costUsd;

      // Job aggregate
      const jobKey = `${workflowName}\u0000${job.name || "unnamed-job"}`;
      if (!jobAggMap.has(jobKey)) {
        jobAggMap.set(jobKey, {
          workflow: workflowName,
          job: job.name || "unnamed-job",
          runnerTier: runnerInfo.tier,
          runnerLabel: runnerInfo.label,
          multiplier: runnerInfo.multiplier,
          runs: 0,
          failCount: 0,
          criticalHits: 0,
          durations: [],
          queues: [],
          totalBillableMinutes: 0,
          totalObservedUsd: 0
        });
      }
      const jAgg = jobAggMap.get(jobKey);
      jAgg.runs += 1;
      if (jobIsWasted) jAgg.failCount += 1;
      if (execSeconds > 0) jAgg.durations.push(execSeconds);
      jAgg.queues.push(queueSeconds);
      jAgg.totalBillableMinutes += billing.billableMinutes;
      jAgg.totalObservedUsd += billing.costUsd;

      // Inspect steps
      const steps = Array.isArray(job.steps) ? job.steps : [];
      const jobHasCacheStep = steps.some((st) => CACHE_STEP_PATTERN.test(st.name || ""));
      const logSignals = parseCacheLogSignals(job.log_text);
      if (logSignals.hasSignal) {
        logVerifiedJobs += 1;
        totalReserveErrors += logSignals.reserveErrors;
      }

      let primaryLogTargetStep = null;
      let primaryLogTargetPriority = 0;
      let prevWasCacheStep = false;
      let seenCacheStep = false;

      for (const step of steps) {
        stepsAnalyzed += 1;
        const stepName = step.name || `Step #${step.number || 0}`;
        const stepSec = diffSeconds(step.started_at, step.completed_at);
        const stepConclusion = String(step.conclusion || "").toLowerCase();

        // Ignore synthetic setup/complete boilerplate if 0s
        const stepKey = `${workflowName}\u0000${job.name || "unnamed-job"}\u0000${stepName}`;
        if (!stepAggMap.has(stepKey)) {
          stepAggMap.set(stepKey, {
            workflow: workflowName,
            job: job.name || "unnamed-job",
            step: stepName,
            runnerLabel: runnerInfo.label,
            multiplier: runnerInfo.multiplier,
            runs: 0,
            failCount: 0,
            durations: [],
            totalSeconds: 0,
            criticalRunHits: 0
          });
        }
        const sAgg = stepAggMap.get(stepKey);
        sAgg.runs += 1;
        if (WASTED_CONCLUSIONS.has(stepConclusion)) sAgg.failCount += 1;
        if (stepSec > 0) {
          sAgg.durations.push(stepSec);
          sAgg.totalSeconds += stepSec;
        }

        const isCacheStep = CACHE_STEP_PATTERN.test(stepName);
        const isInstallOrBuild = INSTALL_BUILD_STEP_PATTERN.test(stepName);
        const isPostStep = /^Post\s/i.test(stepName);

        // Deterministically pair verified log hit/miss with the first install/build step
        // after a cache step (structural order, never duration-dependent).
        if (stepSec > 0 && !isPostStep) {
          let priority = 0;
          if (seenCacheStep && !isCacheStep && isInstallOrBuild) priority = 3;
          else if (!isCacheStep && isInstallOrBuild) priority = 2;
          else if (isCacheStep) priority = 1;

          if (priority > primaryLogTargetPriority) {
            primaryLogTargetStep = { name: stepName, sec: stepSec };
            primaryLogTargetPriority = priority;
          }
        }
        if (isCacheStep && !isPostStep) {
          seenCacheStep = true;
        }

        // Bimodal candidate tracking (only successful steps in jobs that actually use caching, skipping Post steps)
        if (
          !isPostStep &&
          stepConclusion === "success" &&
          stepSec > 0 &&
          (isCacheStep || (jobHasCacheStep && isInstallOrBuild) || prevWasCacheStep)
        ) {
          if (!bimodalCandidates.has(stepKey)) {
            bimodalCandidates.set(stepKey, {
              workflow: workflowName,
              job: job.name || "unnamed-job",
              step: stepName,
              durations: [],
              multiplierSum: 0,
              usdPerMinSum: 0,
              count: 0
            });
          }
          const cand = bimodalCandidates.get(stepKey);
          cand.durations.push(stepSec);
          cand.multiplierSum += runnerInfo.multiplier;
          cand.usdPerMinSum += runnerInfo.usdPerMin;
          cand.count += 1;
        }

        prevWasCacheStep = isCacheStep && !isPostStep;
      }

      // Attach verified log hit/miss classification to primary target step
      if (logSignals.hasSignal && (logSignals.hits > 0 || logSignals.misses > 0) && primaryLogTargetStep) {
        const logKey = `${workflowName}\u0000${job.name || "unnamed-job"}\u0000${primaryLogTargetStep.name}`;
        if (!logCacheGroups.has(logKey)) {
          logCacheGroups.set(logKey, {
            workflow: workflowName,
            job: job.name || "unnamed-job",
            step: primaryLogTargetStep.name,
            hitDurations: [],
            missDurations: [],
            reserveErrors: 0,
            multiplierSum: 0,
            usdPerMinSum: 0,
            count: 0
          });
        }
        const lg = logCacheGroups.get(logKey);
        lg.reserveErrors += logSignals.reserveErrors;
        lg.multiplierSum += runnerInfo.multiplier;
        lg.usdPerMinSum += runnerInfo.usdPerMin;
        lg.count += 1;
        if (logSignals.misses > 0 && logSignals.hits === 0) {
          lg.missDurations.push(primaryLogTargetStep.sec);
        } else if (logSignals.hits > 0 && logSignals.misses === 0) {
          lg.hitDurations.push(primaryLogTargetStep.sec);
        } else {
          // Mixed cache steps in one job: treat as partial miss
          lg.missDurations.push(primaryLogTargetStep.sec);
        }
      }

      evaluatedJobs.push({
        id: job.id,
        name: job.name || "unnamed-job",
        jobKey,
        startedMs,
        completedMs,
        execSeconds,
        queueSeconds,
        runnerInfo,
        billing,
        conclusion: jobConclusion,
        steps
      });
    }

    // Critical path for this run
    const criticalChain = findCriticalChainForRun(evaluatedJobs);
    const criticalJobKeys = new Set(criticalChain.map((j) => j.jobKey));
    for (const cj of criticalChain) {
      const jAgg = jobAggMap.get(cj.jobKey);
      if (jAgg) jAgg.criticalHits += 1;
      for (const st of cj.steps || []) {
        const sKey = `${workflowName}\u0000${cj.name}\u0000${st.name || `Step #${st.number || 0}`}`;
        const sAgg = stepAggMap.get(sKey);
        if (sAgg) sAgg.criticalRunHits += 1;
      }
    }

    // Matrix family aggregation & fail-fast: false sibling waste attribution for this run
    const runMatrixGroups = new Map();
    for (const ej of evaluatedJobs) {
      const parsed = parseMatrixJobName(ej.name);
      if (!parsed) continue;
      const familyKey = `${workflowName}\u0000${parsed.family}`;
      if (!runMatrixGroups.has(familyKey)) {
        runMatrixGroups.set(familyKey, { family: parsed.family, legs: [] });
      }
      runMatrixGroups.get(familyKey).legs.push(ej);
    }

    for (const [familyKey, group] of runMatrixGroups.entries()) {
      if (!matrixFamilyMap.has(familyKey)) {
        matrixFamilyMap.set(familyKey, {
          workflow: workflowName,
          family: group.family,
          legNames: new Set(),
          runs: 0,
          totalJobs: 0,
          failedRuns: 0,
          failFastWasteRuns: 0,
          rawMinutes: 0,
          billableMinutes: 0,
          observedUsd: 0,
          postFirstFailureWastedRawMinutes: 0,
          postFirstFailureWastedMinutes: 0,
          postFirstFailureWastedUsd: 0,
          byOs: new Map(),
          byTier: new Map()
        });
      }
      const mf = matrixFamilyMap.get(familyKey);
      mf.runs += 1;

      let earliestFailureMs = Infinity;
      let earliestFailureJobId = null;

      for (const leg of group.legs) {
        mf.legNames.add(leg.name);
        mf.totalJobs += 1;
        mf.rawMinutes += leg.execSeconds / 60;
        mf.billableMinutes += leg.billing.billableMinutes;
        mf.observedUsd += leg.billing.costUsd;

        const osKey = leg.runnerInfo.selfHosted ? "self-hosted" : leg.runnerInfo.os;
        if (!mf.byOs.has(osKey)) {
          mf.byOs.set(osKey, { os: osKey, jobs: 0, rawMinutes: 0, billableMinutes: 0, observedUsd: 0 });
        }
        const osAgg = mf.byOs.get(osKey);
        osAgg.jobs += 1;
        osAgg.rawMinutes += leg.execSeconds / 60;
        osAgg.billableMinutes += leg.billing.billableMinutes;
        osAgg.observedUsd += leg.billing.costUsd;

        if (!mf.byTier.has(leg.runnerInfo.tier)) {
          mf.byTier.set(leg.runnerInfo.tier, {
            tier: leg.runnerInfo.tier,
            label: leg.runnerInfo.label,
            os: leg.runnerInfo.os,
            multiplier: leg.runnerInfo.multiplier,
            usdPerMin: leg.runnerInfo.usdPerMin,
            selfHosted: leg.runnerInfo.selfHosted,
            jobs: 0,
            billableMinutes: 0,
            observedUsd: 0
          });
        }
        const tierAgg = mf.byTier.get(leg.runnerInfo.tier);
        tierAgg.jobs += 1;
        tierAgg.billableMinutes += leg.billing.billableMinutes;
        tierAgg.observedUsd += leg.billing.costUsd;

        if ((leg.conclusion === "failure" || leg.conclusion === "timed_out") && leg.completedMs !== null) {
          if (leg.completedMs < earliestFailureMs) {
            earliestFailureMs = leg.completedMs;
            earliestFailureJobId = leg.id;
          }
        }
      }

      if (Number.isFinite(earliestFailureMs)) {
        mf.failedRuns += 1;
        let runPostFailRawMin = 0;
        let runPostFailBillable = 0;
        let runPostFailUsd = 0;

        for (const leg of group.legs) {
          if (leg.id === earliestFailureJobId) continue;
          if (leg.startedMs === null || leg.completedMs === null || leg.execSeconds <= 0) continue;
          // Allow 30s grace window for GitHub Actions fail-fast cancellation propagation
          if (leg.completedMs <= earliestFailureMs + 30_000) continue;

          const postFailureSec = (leg.completedMs - Math.max(leg.startedMs, earliestFailureMs)) / 1000;
          if (postFailureSec <= 0) continue;

          const actualRoundedMin = leg.billing.roundedMinutes;
          const hypotheticalRoundedMin =
            leg.startedMs >= earliestFailureMs
              ? 0
              : Math.ceil(Math.max(0, (earliestFailureMs - leg.startedMs) / 1000) / 60);
          const wastedRoundedMin = Math.max(0, actualRoundedMin - hypotheticalRoundedMin);
          const wastedBillable = leg.runnerInfo.selfHosted
            ? 0
            : round1(wastedRoundedMin * leg.runnerInfo.multiplier);
          const wastedLegUsd = leg.runnerInfo.selfHosted
            ? 0
            : round4(wastedRoundedMin * leg.runnerInfo.usdPerMin);

          runPostFailRawMin += postFailureSec / 60;
          runPostFailBillable += wastedBillable;
          runPostFailUsd += wastedLegUsd;
        }

        if (runPostFailRawMin > 0) {
          mf.failFastWasteRuns += 1;
          mf.postFirstFailureWastedRawMinutes += runPostFailRawMin;
          mf.postFirstFailureWastedMinutes += runPostFailBillable;
          mf.postFirstFailureWastedUsd += runPostFailUsd;
        }
      }
    }

    // Run-level queue & wall clock
    const startedTimes = evaluatedJobs.map((j) => j.startedMs).filter((m) => m !== null);
    const completedTimes = evaluatedJobs.map((j) => j.completedMs).filter((m) => m !== null);
    const runCreatedMs = parseTimestampMs(run.created_at);
    const runStartedMs = parseTimestampMs(run.run_started_at) ?? (startedTimes.length ? Math.min(...startedTimes) : null);
    const runEndMs = completedTimes.length ? Math.max(...completedTimes) : parseTimestampMs(run.updated_at);

    const runQueueSec =
      runCreatedMs !== null && runStartedMs !== null ? Math.max(0, (runStartedMs - runCreatedMs) / 1000) : 0;
    const runWallSec =
      runStartedMs !== null && runEndMs !== null ? Math.max(0, (runEndMs - runStartedMs) / 1000) : 0;

    allRunQueueSeconds.push(runQueueSec);
    if (runWallSec > 0) allRunWallSeconds.push(runWallSec);

    wf.rawMinutes += runRawMinutes;
    wf.billableMinutes += runBillableMinutes;
    wf.observedUsd += runObservedUsd;
    wf.wastedBillableMinutes += runWastedBillable;
    wf.wastedUsd += runWastedUsd;
    wf.queueSecondsList.push(runQueueSec);
    if (runWallSec > 0) wf.wallSecondsList.push(runWallSec);

    actorStat.billableMinutes += runBillableMinutes;
    actorStat.wastedBillableMinutes += runWastedBillable;
    actorStat.observedUsd += runObservedUsd;
    actorStat.wastedUsd += runWastedUsd;

    recentRuns.push({
      id: run.id,
      workflow: workflowName,
      branch: run.head_branch || "",
      event: run.event || "",
      actor: actorInfo.login,
      actorCategory: actorInfo.category,
      conclusion: runConclusion,
      createdAt: run.created_at,
      startedMs: runStartedMs ?? runCreatedMs,
      completedMs: runEndMs ?? runStartedMs ?? runCreatedMs,
      queueSeconds: round1(runQueueSec),
      wallSeconds: round1(runWallSec),
      billableMinutes: round1(runBillableMinutes),
      wastedBillableMinutes: round1(runWastedBillable),
      observedUsd: round2(runObservedUsd),
      criticalJob: criticalChain.length ? criticalChain[criticalChain.length - 1].name : null,
      criticalJobsCount: criticalJobKeys.size,
      pullRequest: Array.isArray(run.pull_requests) && run.pull_requests.length > 0 ? run.pull_requests[0].number : null,
      htmlUrl: run.html_url || ""
    });
  }

  // --- Detect rapid repush bursts & overlapping concurrent runs (missing concurrency cancel-in-progress) ---
  const runsByWorkflowBranch = new Map();
  for (const r of recentRuns) {
    if (!r.branch) continue;
    const key = `${r.workflow}\u0000${r.branch}`;
    if (!runsByWorkflowBranch.has(key)) runsByWorkflowBranch.set(key, []);
    runsByWorkflowBranch.get(key).push(r);
  }

  const rapidRepushBursts = [];
  const overlappingRuns = [];
  let overlappingWasteMinutes = 0;
  let overlappingWasteUsd = 0;

  for (const [, group] of runsByWorkflowBranch.entries()) {
    if (group.length < 2) continue;
    const sorted = [...group].sort((a, b) => (parseTimestampMs(a.createdAt) || 0) - (parseTimestampMs(b.createdAt) || 0));

    // Overlapping runs: run[i] was still running when run[i+1] started on same workflow+branch
    for (let i = 0; i < sorted.length - 1; i += 1) {
      const prev = sorted[i];
      const next = sorted[i + 1];
      const prevStart = parseTimestampMs(prev.createdAt) || prev.startedMs;
      const prevEnd = prev.completedMs;
      const nextStart = parseTimestampMs(next.createdAt) || next.startedMs;

      if (prevStart && prevEnd && nextStart && prevEnd > nextStart + 10_000) {
        const isSupersededNotCancelled = prev.conclusion !== "cancelled";
        const overlapMinutes = prev.billableMinutes;
        overlappingRuns.push({
          workflow: prev.workflow,
          branch: prev.branch,
          actor: next.actor,
          prevRunId: prev.id,
          nextRunId: next.id,
          prevConclusion: prev.conclusion,
          supersededCompleted: isSupersededNotCancelled,
          billableMinutes: prev.billableMinutes,
          observedUsd: prev.observedUsd
        });
        if (isSupersededNotCancelled) {
          overlappingWasteMinutes += overlapMinutes;
          overlappingWasteUsd += prev.observedUsd;
        }
      }
    }

    // Rapid repush bursts: consecutive runs <= 15 minutes apart
    let burst = [sorted[0]];
    const flushBurst = () => {
      if (burst.length >= 2) {
        const firstMs = parseTimestampMs(burst[0].createdAt) || 0;
        const lastMs = parseTimestampMs(burst[burst.length - 1].createdAt) || 0;
        const spanMinutes = Math.max(0.1, (lastMs - firstMs) / 60_000);
        const totalBurstBillable = burst.reduce((s, r) => s + r.billableMinutes, 0);
        const wastedInBurst = burst
          .slice(0, -1)
          .reduce((s, r) => s + r.billableMinutes, 0);
        const supersededUsd = burst
          .slice(0, -1)
          .reduce((s, r) => s + r.observedUsd, 0);
        rapidRepushBursts.push({
          workflow: burst[0].workflow,
          branch: burst[0].branch,
          actor: burst[burst.length - 1].actor,
          actorCategory: burst[burst.length - 1].actorCategory,
          runCount: burst.length,
          spanMinutes: round1(spanMinutes),
          totalBillableMinutes: round1(totalBurstBillable),
          supersededBillableMinutes: round1(wastedInBurst),
          supersededUsd: round2(supersededUsd)
        });
      }
    };

    for (let i = 1; i < sorted.length; i += 1) {
      const prevMs = parseTimestampMs(sorted[i - 1].createdAt) || 0;
      const currMs = parseTimestampMs(sorted[i].createdAt) || 0;
      if (currMs - prevMs <= 15 * 60_000) {
        burst.push(sorted[i]);
      } else {
        flushBurst();
        burst = [sorted[i]];
      }
    }
    flushBurst();
  }
  rapidRepushBursts.sort((a, b) => b.supersededBillableMinutes - a.supersededBillableMinutes);

  // --- Finalize Cache Bleed findings (verified-log takes priority over inferred-bimodal for same step) ---
  const cacheFindings = [];
  const coveredStepKeys = new Set();

  for (const [key, lg] of logCacheGroups.entries()) {
    const total = lg.hitDurations.length + lg.missDurations.length;
    if (total < 2 || lg.missDurations.length === 0) continue;

    const avgUsdPerMin = lg.count > 0 ? lg.usdPerMinSum / lg.count : BASE_LINUX_USD_PER_MIN;
    const hitMedian = lg.hitDurations.length > 0 ? percentile(lg.hitDurations, 0.5) : 0;
    const missMedian = percentile(lg.missDurations, 0.5);
    const penaltyPerMiss = lg.hitDurations.length > 0 ? Math.max(0, missMedian - hitMedian) : missMedian * 0.5;
    const bleedSeconds =
      lg.hitDurations.length > 0
        ? lg.missDurations.reduce((s, v) => s + Math.max(0, v - hitMedian), 0)
        : lg.missDurations.length * penaltyPerMiss;

    const bleedMinutes = bleedSeconds / 60;
    const hitRatePct = (lg.hitDurations.length / total) * 100;
    const estimatedMonthlyUsd = bleedMinutes * avgUsdPerMin * projectionFactor;

    coveredStepKeys.add(key);
    cacheFindings.push({
      workflow: lg.workflow,
      job: lg.job,
      step: lg.step,
      confidence: "verified-log",
      samples: total,
      hitCount: lg.hitDurations.length,
      missCount: lg.missDurations.length,
      hitRatePct: round1(hitRatePct),
      fastMedianSeconds: round1(hitMedian),
      slowMedianSeconds: round1(missMedian),
      penaltyPerMissSeconds: round1(penaltyPerMiss),
      bleedSeconds: round1(bleedSeconds),
      bleedMinutes: round1(bleedMinutes),
      estimatedMonthlyUsd: round2(estimatedMonthlyUsd),
      reserveErrors: lg.reserveErrors,
      evidence:
        lg.hitDurations.length > 0
          ? `Job logs verified ${lg.hitDurations.length} cache hit(s) (median ${round1(hitMedian)}s) vs ${lg.missDurations.length} miss(es) (median ${round1(missMedian)}s).`
          : `Job logs verified ${lg.missDurations.length} cache miss(es) with 0 hits (median ${round1(missMedian)}s).`
    });
  }

  for (const [key, cand] of bimodalCandidates.entries()) {
    if (coveredStepKeys.has(key)) continue;
    const split = detectBimodalSplit(cand.durations);
    if (!split) continue;

    const avgUsdPerMin = cand.count > 0 ? cand.usdPerMinSum / cand.count : BASE_LINUX_USD_PER_MIN;
    const bleedMinutes = split.bleedSeconds / 60;
    const estimatedMonthlyUsd = bleedMinutes * avgUsdPerMin * projectionFactor;

    cacheFindings.push({
      workflow: cand.workflow,
      job: cand.job,
      step: cand.step,
      confidence: "inferred-bimodal",
      samples: cand.durations.length,
      hitCount: split.fastCluster.length,
      missCount: split.slowCluster.length,
      hitRatePct: round1(split.hitRatePct),
      fastMedianSeconds: round1(split.fastMedian),
      slowMedianSeconds: round1(split.slowMedian),
      penaltyPerMissSeconds: round1(split.penaltyPerMiss),
      bleedSeconds: round1(split.bleedSeconds),
      bleedMinutes: round1(bleedMinutes),
      estimatedMonthlyUsd: round2(estimatedMonthlyUsd),
      reserveErrors: 0,
      evidence: `Bimodal timing split across ${cand.durations.length} runs: fast cluster ${round1(split.fastMedian)}s (${split.fastCluster.length}x) vs slow cluster ${round1(split.slowMedian)}s (${split.slowCluster.length}x, ${round1(split.slowMedian / split.fastMedian)}x slower). Run with --with-logs to verify directly.`
    });
  }

  cacheFindings.sort((a, b) => b.bleedSeconds - a.bleedSeconds);
  const totalCacheBleedMinutes = cacheFindings.reduce((s, f) => s + f.bleedMinutes, 0);
  const totalCacheBleedMonthlyUsd = cacheFindings.reduce((s, f) => s + f.estimatedMonthlyUsd, 0);

  // --- Finalize Workflows ---
  const workflows = [...workflowMap.values()]
    .map((wf) => ({
      name: wf.name,
      path: wf.path,
      runs: wf.runs,
      successRuns: wf.successRuns,
      failedRuns: wf.failedRuns,
      cancelledRuns: wf.cancelledRuns,
      timedOutRuns: wf.timedOutRuns,
      rawMinutes: round1(wf.rawMinutes),
      billableMinutes: round1(wf.billableMinutes),
      selfHostedMinutes: round1(wf.selfHostedMinutes),
      observedUsd: round2(wf.observedUsd),
      monthlyUsd: round2(wf.observedUsd * projectionFactor),
      wastedBillableMinutes: round1(wf.wastedBillableMinutes),
      wastedUsd: round2(wf.wastedUsd),
      wastePct: wf.billableMinutes > 0 ? round1((wf.wastedBillableMinutes / wf.billableMinutes) * 100) : 0,
      p50WallSeconds: round1(percentile(wf.wallSecondsList, 0.5)),
      p95WallSeconds: round1(percentile(wf.wallSecondsList, 0.95)),
      p50QueueSeconds: round1(percentile(wf.queueSecondsList, 0.5)),
      p95QueueSeconds: round1(percentile(wf.queueSecondsList, 0.95)),
      runners: [...wf.runnerBreakdown.values()]
        .map((r) => ({
          tier: r.tier,
          label: r.label,
          multiplier: r.multiplier,
          billableMinutes: round1(r.billableMinutes),
          observedUsd: round2(r.observedUsd),
          sharePct: wf.billableMinutes > 0 ? round1((r.billableMinutes / wf.billableMinutes) * 100) : 0
        }))
        .sort((a, b) => b.billableMinutes - a.billableMinutes)
    }))
    .sort((a, b) => b.billableMinutes - a.billableMinutes);

  // --- Finalize Runners ---
  const runners = [...runnerMap.values()]
    .map((r) => ({
      tier: r.tier,
      label: r.label,
      os: r.os,
      arch: r.arch,
      multiplier: r.multiplier,
      quotaMultiplier: r.quotaMultiplier,
      usdPerMin: r.usdPerMin,
      selfHosted: r.selfHosted,
      isLarger: r.isLarger,
      jobs: r.jobs,
      rawMinutes: round1(r.rawMinutes),
      roundedMinutes: r.roundedMinutes,
      billableMinutes: round1(r.billableMinutes),
      observedUsd: round2(r.observedUsd),
      monthlyUsd: round2(r.observedUsd * projectionFactor),
      sharePct: totalBillableMinutes > 0 ? round1((r.billableMinutes / totalBillableMinutes) * 100) : 0
    }))
    .sort((a, b) => b.billableMinutes - a.billableMinutes);

  // --- Finalize Critical Path Jobs & Steps ---
  const criticalJobs = [...jobAggMap.values()]
    .map((j) => {
      const wfRunCount = workflowMap.get(j.workflow)?.runs || 1;
      const p50 = percentile(j.durations, 0.5);
      const p95 = percentile(j.durations, 0.95);
      return {
        workflow: j.workflow,
        job: j.job,
        runnerTier: j.runnerTier,
        runnerLabel: j.runnerLabel,
        multiplier: j.multiplier,
        runs: j.runs,
        failCount: j.failCount,
        p50Seconds: round1(p50),
        p95Seconds: round1(p95),
        maxSeconds: round1(j.durations.length ? Math.max(...j.durations) : 0),
        queueP50Seconds: round1(percentile(j.queues, 0.5)),
        queueP95Seconds: round1(percentile(j.queues, 0.95)),
        criticalSharePct: round1((j.criticalHits / wfRunCount) * 100),
        billableMinutes: round1(j.totalBillableMinutes),
        observedUsd: round2(j.totalObservedUsd)
      };
    })
    .sort((a, b) => b.p95Seconds - a.p95Seconds);

  const criticalSteps = [...stepAggMap.values()]
    .filter((s) => s.durations.length > 0 && !/^Set up job$|^Complete job$/i.test(s.step))
    .map((s) => {
      const p50 = percentile(s.durations, 0.5);
      const p95 = percentile(s.durations, 0.95);
      return {
        workflow: s.workflow,
        job: s.job,
        step: s.step,
        runnerLabel: s.runnerLabel,
        multiplier: s.multiplier,
        runs: s.runs,
        failCount: s.failCount,
        p50Seconds: round1(p50),
        p95Seconds: round1(p95),
        avgSeconds: round1(s.totalSeconds / s.durations.length),
        maxSeconds: round1(Math.max(...s.durations)),
        totalMinutes: round1(s.totalSeconds / 60),
        criticalSharePct: s.runs > 0 ? round1((s.criticalRunHits / s.runs) * 100) : 0
      };
    })
    .sort((a, b) => b.p95Seconds - a.p95Seconds);

  // --- Finalize Churn & Actors ---
  const byConclusion = [...conclusionMap.values()]
    .map((c) => ({
      conclusion: c.conclusion,
      jobs: c.jobs,
      rawMinutes: round1(c.rawMinutes),
      billableMinutes: round1(c.billableMinutes),
      observedUsd: round2(c.observedUsd),
      monthlyUsd: round2(c.observedUsd * projectionFactor),
      shareOfTotalPct: totalBillableMinutes > 0 ? round1((c.billableMinutes / totalBillableMinutes) * 100) : 0
    }))
    .sort((a, b) => b.billableMinutes - a.billableMinutes);

  const actors = [...actorMap.values()]
    .map((a) => ({
      login: a.login,
      category: a.category,
      isAutomated: a.isAutomated,
      runs: a.runs,
      wastedRuns: a.wastedRuns,
      cancelledRuns: a.cancelledRuns,
      failedRuns: a.failedRuns,
      billableMinutes: round1(a.billableMinutes),
      wastedBillableMinutes: round1(a.wastedBillableMinutes),
      wastePct: a.billableMinutes > 0 ? round1((a.wastedBillableMinutes / a.billableMinutes) * 100) : 0,
      observedUsd: round2(a.observedUsd),
      monthlyWasteUsd: round2(a.wastedUsd * projectionFactor)
    }))
    .sort((a, b) => b.wastedBillableMinutes - a.wastedBillableMinutes || b.billableMinutes - a.billableMinutes);

  const automatedActors = actors.filter((a) => a.isAutomated);
  const agentBotRuns = automatedActors.reduce((s, a) => s + a.runs, 0);
  const agentBotBillableMinutes = round1(automatedActors.reduce((s, a) => s + a.billableMinutes, 0));
  const agentBotWasteMinutes = round1(automatedActors.reduce((s, a) => s + a.wastedBillableMinutes, 0));
  const agentBotMonthlyWasteUsd = round2(automatedActors.reduce((s, a) => s + a.monthlyWasteUsd, 0));

  // --- Finalize Matrix Families ---
  const matrixFamilies = [...matrixFamilyMap.values()]
    .filter((mf) => mf.legNames.size >= 2)
    .map((mf) => {
      const totalUsd = mf.observedUsd;
      const macUsd = mf.byOs.get("macos")?.observedUsd || 0;
      const winUsd = mf.byOs.get("windows")?.observedUsd || 0;
      const linuxUsd = mf.byOs.get("linux")?.observedUsd || 0;
      const macosUsdSharePct = totalUsd > 0 ? round1((macUsd / totalUsd) * 100) : 0;
      const windowsUsdSharePct = totalUsd > 0 ? round1((winUsd / totalUsd) * 100) : 0;
      const linuxUsdSharePct = totalUsd > 0 ? round1((linuxUsd / totalUsd) * 100) : 0;
      const nonLinuxUsdSharePct = round1(macosUsdSharePct + windowsUsdSharePct);
      const hasLinux = mf.byOs.has("linux");
      const hasMacos = mf.byOs.has("macos");
      const hasWindows = mf.byOs.has("windows");
      const hasMultiOsHotspot = hasLinux && (hasMacos || hasWindows) && (macUsd > 0 || windowsUsdSharePct >= 30);

      const runnerTiers = [...mf.byTier.values()]
        .map((t) => ({
          tier: t.tier,
          label: t.label,
          os: t.os,
          multiplier: t.multiplier,
          usdPerMin: t.usdPerMin,
          selfHosted: t.selfHosted,
          jobs: t.jobs,
          billableMinutes: round1(t.billableMinutes),
          observedUsd: round2(t.observedUsd),
          monthlyUsd: round2(t.observedUsd * projectionFactor),
          usdSharePct: totalUsd > 0 ? round1((t.observedUsd / totalUsd) * 100) : 0
        }))
        .sort((a, b) => b.observedUsd - a.observedUsd || b.billableMinutes - a.billableMinutes);

      return {
        workflow: mf.workflow,
        family: mf.family,
        legCount: mf.legNames.size,
        legs: [...mf.legNames].sort(),
        runs: mf.runs,
        totalJobs: mf.totalJobs,
        failedRuns: mf.failedRuns,
        failFastWasteRuns: mf.failFastWasteRuns,
        rawMinutes: round1(mf.rawMinutes),
        billableMinutes: round1(mf.billableMinutes),
        observedUsd: round2(mf.observedUsd),
        monthlyUsd: round2(mf.observedUsd * projectionFactor),
        postFirstFailureWastedRawMinutes: round1(mf.postFirstFailureWastedRawMinutes),
        postFirstFailureWastedMinutes: round1(mf.postFirstFailureWastedMinutes),
        postFirstFailureWastedUsd: round2(mf.postFirstFailureWastedUsd),
        postFirstFailureWastedMonthlyUsd: round2(mf.postFirstFailureWastedUsd * projectionFactor),
        macosUsdSharePct,
        windowsUsdSharePct,
        linuxUsdSharePct,
        nonLinuxUsdSharePct,
        hasMultiOsHotspot,
        runners: runnerTiers
      };
    })
    .sort((a, b) => b.monthlyUsd - a.monthlyUsd || b.billableMinutes - a.billableMinutes);

  const matrixFailFastWasteMinutes = round1(
    matrixFamilies.reduce((s, m) => s + m.postFirstFailureWastedMinutes, 0)
  );
  const matrixFailFastWasteMonthlyUsd = round2(
    matrixFamilies.reduce((s, m) => s + m.postFirstFailureWastedMonthlyUsd, 0)
  );

  const wastePct = totalBillableMinutes > 0 ? round1((wastedBillableMinutes / totalBillableMinutes) * 100) : 0;
  const monthlyUsd = round2(observedUsd * projectionFactor);
  const avgQueueSeconds = allRunQueueSeconds.length
    ? round1(allRunQueueSeconds.reduce((s, v) => s + v, 0) / allRunQueueSeconds.length)
    : 0;

  return {
    schemaVersion: "1.1",
    meta: {
      repo,
      isPrivate,
      fetchedAt: dataset?.fetchedAt || new Date().toISOString(),
      source: dataset?.source || "unknown",
      runsAnalyzed: runs.length,
      jobsAnalyzed,
      stepsAnalyzed,
      observedSpanDays: round1(observedSpanDays),
      projectionFactor: round2(projectionFactor),
      projectionNote,
      billingNote,
      pricingReference: PRICING_REFERENCE,
      logVerifiedJobs
    },
    summary: {
      totalRawMinutes: round1(totalRawMinutes),
      totalBillableMinutes: round1(totalBillableMinutes),
      selfHostedMinutes: round1(selfHostedMinutes),
      observedUsd: round2(observedUsd),
      monthlyUsd,
      wastedRawMinutes: round1(wastedRawMinutes),
      wastedBillableMinutes: round1(wastedBillableMinutes),
      wastedUsd: round2(wastedUsd),
      monthlyWastedUsd: round2(wastedUsd * projectionFactor),
      wastePct,
      cacheBleedMinutes: round1(totalCacheBleedMinutes),
      cacheBleedMonthlyUsd: round2(totalCacheBleedMonthlyUsd),
      matrixFamilyCount: matrixFamilies.length,
      matrixFailFastWasteMinutes,
      matrixFailFastWasteMonthlyUsd,
      avgQueueSeconds,
      p95QueueSeconds: round1(percentile(allRunQueueSeconds, 0.95)),
      medianRunWallSeconds: round1(percentile(allRunWallSeconds, 0.5)),
      p95RunWallSeconds: round1(percentile(allRunWallSeconds, 0.95)),
      topBottleneckStep: criticalSteps[0] || null
    },
    workflows,
    runners,
    matrixFamilies,
    criticalPath: {
      jobs: criticalJobs,
      steps: criticalSteps
    },
    cacheBleed: {
      totalBleedMinutes: round1(totalCacheBleedMinutes),
      estimatedMonthlyUsd: round2(totalCacheBleedMonthlyUsd),
      verifiedCount: cacheFindings.filter((f) => f.confidence === "verified-log").length,
      inferredCount: cacheFindings.filter((f) => f.confidence === "inferred-bimodal").length,
      reserveErrors: totalReserveErrors,
      findings: cacheFindings
    },
    churn: {
      wastePct,
      wastedBillableMinutes: round1(wastedBillableMinutes),
      monthlyWastedUsd: round2(wastedUsd * projectionFactor),
      byConclusion,
      actors,
      agentBotSummary: {
        actorsCount: automatedActors.length,
        runs: agentBotRuns,
        billableMinutes: agentBotBillableMinutes,
        wastedBillableMinutes: agentBotWasteMinutes,
        monthlyWasteUsd: agentBotMonthlyWasteUsd
      },
      rapidRepushBursts,
      overlappingRunsCount: overlappingRuns.length,
      overlappingUnCancelledCount: overlappingRuns.filter((o) => o.supersededCompleted).length,
      overlappingWasteMinutes: round1(overlappingWasteMinutes),
      overlappingWasteUsd: round2(overlappingWasteUsd),
      overlappingRuns: overlappingRuns.slice(0, 20)
    },
    recentRuns: recentRuns.sort((a, b) => (parseTimestampMs(b.createdAt) || 0) - (parseTimestampMs(a.createdAt) || 0)),
    recommendations: []
  };
}
