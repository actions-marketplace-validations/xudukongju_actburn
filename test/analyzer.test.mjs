import assert from "node:assert/strict";
import test from "node:test";
import {
  analyzeDataset,
  billableMinutesForJob,
  classifyActor,
  classifyRunner,
  detectBimodalSplit,
  parseCacheLogSignals,
  parseMatrixJobName,
  percentile
} from "../src/analyzer.mjs";

test("classifyRunner matches 2026 GitHub Actions official pricing across x64, arm64, larger, and self-hosted SKUs", () => {
  const linux = classifyRunner(["ubuntu-latest"]);
  assert.equal(linux.multiplier, 1);
  assert.equal(linux.quotaMultiplier, 1);
  assert.equal(linux.usdPerMin, 0.006);
  assert.equal(linux.arch, "x64");
  assert.equal(linux.selfHosted, false);

  const linuxArm = classifyRunner(["ubuntu-24.04-arm"]);
  assert.equal(linuxArm.tier, "linux-arm64");
  assert.equal(linuxArm.multiplier, 1);
  assert.equal(linuxArm.quotaMultiplier, 1);
  assert.equal(linuxArm.usdPerMin, 0.005);
  assert.equal(linuxArm.arch, "arm64");

  const win = classifyRunner(["windows-2022"]);
  assert.equal(win.multiplier, 2);
  assert.equal(win.quotaMultiplier, 2);
  assert.equal(win.usdPerMin, 0.01);
  assert.equal(win.arch, "x64");

  const winArm = classifyRunner(["windows-11-arm"]);
  assert.equal(winArm.tier, "windows-arm64");
  assert.equal(winArm.multiplier, 2);
  assert.equal(winArm.quotaMultiplier, 2);
  assert.equal(winArm.usdPerMin, 0.008);
  assert.equal(winArm.arch, "arm64");

  const mac = classifyRunner(["macos-14"]);
  assert.equal(mac.multiplier, 10);
  assert.equal(mac.quotaMultiplier, 10);
  assert.equal(mac.usdPerMin, 0.062);

  const linux4 = classifyRunner(["ubuntu-latest-4-cores"]);
  assert.equal(linux4.multiplier, 2);
  assert.equal(linux4.quotaMultiplier, null);
  assert.equal(linux4.usdPerMin, 0.012);
  assert.equal(linux4.isLarger, true);

  const linux8 = classifyRunner(["ubuntu-24.04-8-cores"]);
  assert.equal(linux8.usdPerMin, 0.022);
  assert.equal(linux8.isLarger, true);

  const linuxArm4 = classifyRunner(["ubuntu-24.04-arm64-4-cores"]);
  assert.equal(linuxArm4.tier, "linux-arm64-4c");
  assert.equal(linuxArm4.usdPerMin, 0.008);
  assert.equal(linuxArm4.isLarger, true);

  const win8 = classifyRunner(["windows-2022-8-cores"]);
  assert.equal(win8.usdPerMin, 0.042);
  assert.equal(win8.multiplier, 7);
  assert.equal(win8.isLarger, true);

  const winArm4 = classifyRunner(["windows-11-arm64-4-cores"]);
  assert.equal(winArm4.tier, "windows-arm64-4c");
  assert.equal(winArm4.usdPerMin, 0.014);

  const macLarge = classifyRunner(["macos-14-large"]);
  assert.equal(macLarge.usdPerMin, 0.077);
  assert.equal(macLarge.isLarger, true);

  const macXLarge = classifyRunner(["macos-14-xlarge"]);
  assert.equal(macXLarge.usdPerMin, 0.102);
  assert.equal(macXLarge.multiplier, 17);
  assert.equal(macXLarge.isLarger, true);

  const selfHosted = classifyRunner(["self-hosted", "linux", "x64"]);
  assert.equal(selfHosted.multiplier, 0);
  assert.equal(selfHosted.usdPerMin, 0);
  assert.equal(selfHosted.selfHosted, true);
});

test("billableMinutesForJob applies GitHub whole-minute ceiling, zero-second skip, and exact 2026 USD rates", () => {
  const linux = classifyRunner(["ubuntu-latest"]);
  const linuxArm = classifyRunner(["ubuntu-24.04-arm"]);
  const win = classifyRunner(["windows-latest"]);
  const mac = classifyRunner(["macos-14"]);
  const selfHosted = classifyRunner(["self-hosted", "linux"]);

  assert.deepEqual(billableMinutesForJob(0, mac), { roundedMinutes: 0, billableMinutes: 0, costUsd: 0 });
  assert.deepEqual(billableMinutesForJob(-5, linux), { roundedMinutes: 0, billableMinutes: 0, costUsd: 0 });

  assert.deepEqual(billableMinutesForJob(1, linux), { roundedMinutes: 1, billableMinutes: 1, costUsd: 0.006 });
  assert.deepEqual(billableMinutesForJob(60, linux), { roundedMinutes: 1, billableMinutes: 1, costUsd: 0.006 });
  assert.deepEqual(billableMinutesForJob(61, linux), { roundedMinutes: 2, billableMinutes: 2, costUsd: 0.012 });

  // arm64 Linux consumes 1x plan quota but bills at $0.005/min
  assert.deepEqual(billableMinutesForJob(61, linuxArm), { roundedMinutes: 2, billableMinutes: 2, costUsd: 0.01 });

  // Windows standard consumes 2x plan quota (4 billable min) but bills directly at 2 * $0.010 = $0.020 (NOT 4 * $0.006)
  assert.deepEqual(billableMinutesForJob(61, win), { roundedMinutes: 2, billableMinutes: 4, costUsd: 0.02 });

  // macOS standard consumes 10x plan quota (20 billable min) and bills at 2 * $0.062 = $0.124
  const mac61 = billableMinutesForJob(61, mac);
  assert.equal(mac61.roundedMinutes, 2);
  assert.equal(mac61.billableMinutes, 20);
  assert.equal(Number(mac61.costUsd.toFixed(4)), 0.124);

  const sh = billableMinutesForJob(125, selfHosted);
  assert.equal(sh.roundedMinutes, 3);
  assert.equal(sh.billableMinutes, 0);
  assert.equal(sh.costUsd, 0);
});

test("percentile computes exact interpolated p50 and p95", () => {
  assert.equal(percentile([], 0.5), 0);
  assert.equal(percentile([42], 0.95), 42);
  assert.equal(percentile([10, 20, 30, 40, 50], 0.5), 30);
  assert.equal(Number(percentile([10, 20, 30, 40, 50], 0.95).toFixed(2)), 48);
});

test("parseCacheLogSignals detects actions/cache hits, misses, and reserve errors", () => {
  const hitLog = "2026-12-10T01:00:00Z Cache restored from key: Linux-pnpm-abc123\nDone";
  const hit = parseCacheLogSignals(hitLog);
  assert.equal(hit.hasSignal, true);
  assert.equal(hit.hits, 1);
  assert.equal(hit.misses, 0);

  const missLog =
    "2026-12-10T01:00:00Z Cache not found for input keys: Linux-pnpm-xyz\nUnable to reserve cache with key Linux-pnpm-xyz";
  const miss = parseCacheLogSignals(missLog);
  assert.equal(miss.hasSignal, true);
  assert.equal(miss.hits, 0);
  assert.equal(miss.misses, 1);
  assert.equal(miss.reserveErrors, 1);

  assert.equal(parseCacheLogSignals("plain build log without cache text").hasSignal, false);
});

test("detectBimodalSplit identifies clear hit/miss clusters and refuses noisy or undersized samples", () => {
  // Insufficient sample count (<5) must return null
  assert.equal(detectBimodalSplit([20, 22, 180, 190]), null);

  // Uniform slight drift must return null
  assert.equal(detectBimodalSplit([40, 44, 48, 52, 56, 60]), null);

  // Tiny absolute penalty (<15s) must return null even if >2x ratio
  assert.equal(detectBimodalSplit([3, 4, 4, 10, 11]), null);

  // True bimodal cache bleed (22s fast cluster vs 145s slow cluster)
  const split = detectBimodalSplit([20, 22, 23, 25, 140, 152]);
  assert.ok(split);
  assert.equal(split.fastCluster.length, 4);
  assert.equal(split.slowCluster.length, 2);
  assert.ok(split.penaltyPerMiss > 110);
  assert.ok(split.bleedSeconds > 220);
});

test("classifyActor distinguishes AI coding agents, dependency bots, CI bots, and humans", () => {
  assert.equal(classifyActor("claude-code[bot]", "Bot").category, "ai-agent");
  assert.equal(classifyActor("copilot-swe-agent[bot]", "Bot").category, "ai-agent");
  assert.equal(classifyActor("codex-runner", "User").category, "ai-agent");
  assert.equal(classifyActor("devin-ai[bot]", "Bot").category, "ai-agent");
  assert.equal(classifyActor("dependabot[bot]", "Bot").category, "dependency-bot");
  assert.equal(classifyActor("renovate[bot]", "Bot").category, "dependency-bot");
  assert.equal(classifyActor("github-actions[bot]", "Bot").category, "ci-bot");
  assert.equal(classifyActor("alice-dev", "User").category, "human");
  assert.equal(classifyActor("alice-dev", "User").isAutomated, false);
});

test("analyzeDataset computes critical path, verified vs bimodal cache bleed, and rapid-repush churn", () => {
  const base = Date.parse("2026-12-01T10:00:00Z");
  const makeRun = (idx, offsetMin, { conclusion = "success", actor = "alice", branch = "main", installSec = 25, logText = "", buildSec = 40 }) => {
    const created = base + offsetMin * 60_000;
    const j1Start = created + 10_000;
    const j1End = j1Start + (installSec + buildSec) * 1000;
    const j2Start = j1End + 5_000;
    const j2End = j2Start + 30_000;
    return {
      id: 1000 + idx,
      name: "CI",
      workflow_id: 1,
      path: ".github/workflows/ci.yml",
      event: "pull_request",
      status: "completed",
      conclusion,
      created_at: new Date(created).toISOString(),
      run_started_at: new Date(j1Start).toISOString(),
      updated_at: new Date(j2End).toISOString(),
      head_branch: branch,
      actor,
      actor_type: actor.endsWith("[bot]") ? "Bot" : "User",
      jobs: [
        {
          id: 2000 + idx * 2,
          name: "build",
          status: "completed",
          conclusion,
          created_at: new Date(created).toISOString(),
          started_at: new Date(j1Start).toISOString(),
          completed_at: new Date(j1End).toISOString(),
          labels: ["ubuntu-latest"],
          log_text: logText,
          steps: [
            {
              name: "Restore pnpm cache",
              number: 1,
              conclusion: "success",
              started_at: new Date(j1Start).toISOString(),
              completed_at: new Date(j1Start + 5_000).toISOString()
            },
            {
              name: "Install dependencies",
              number: 2,
              conclusion: "success",
              started_at: new Date(j1Start + 5_000).toISOString(),
              completed_at: new Date(j1Start + (5 + installSec) * 1000).toISOString()
            },
            {
              name: "Build project",
              number: 3,
              conclusion,
              started_at: new Date(j1Start + (5 + installSec) * 1000).toISOString(),
              completed_at: new Date(j1End).toISOString()
            }
          ]
        },
        {
          id: 2001 + idx * 2,
          name: "deploy-check",
          status: "completed",
          conclusion,
          created_at: new Date(j1End).toISOString(),
          started_at: new Date(j2Start).toISOString(),
          completed_at: new Date(j2End).toISOString(),
          labels: ["macos-14"],
          steps: [
            {
              name: "Verify package",
              number: 1,
              conclusion,
              started_at: new Date(j2Start).toISOString(),
              completed_at: new Date(j2End).toISOString()
            }
          ]
        }
      ]
    };
  };

  // 2 rapid overlapping runs by claude[bot] within 1 minute + 4 normal runs
  const runs = [
    makeRun(1, 0, {
      conclusion: "success",
      actor: "claude[bot]",
      branch: "feat/ai",
      installSec: 150,
      logText: "Cache not found for input keys: pnpm-1"
    }),
    makeRun(2, 1, {
      conclusion: "cancelled",
      actor: "claude[bot]",
      branch: "feat/ai",
      installSec: 140,
      logText: "Cache not found for input keys: pnpm-2"
    }),
    makeRun(3, 1440, { installSec: 20, logText: "Cache restored from key: pnpm-ok" }),
    makeRun(4, 2880, { installSec: 22, logText: "Cache restored from key: pnpm-ok" }),
    makeRun(5, 4320, { installSec: 24, logText: "Cache restored from key: pnpm-ok" })
  ];

  const report = analyzeDataset({ repo: "org/test-repo", isPrivate: false, source: "fixture", runs });

  assert.equal(report.meta.runsAnalyzed, 5);
  assert.equal(report.meta.jobsAnalyzed, 10);
  // Both sequential jobs should be on the critical path 100% of runs
  const buildJob = report.criticalPath.jobs.find((j) => j.job === "build");
  const deployJob = report.criticalPath.jobs.find((j) => j.job === "deploy-check");
  assert.equal(buildJob.criticalSharePct, 100);
  assert.equal(deployJob.criticalSharePct, 100);

  // Verified log cache bleed detected
  assert.equal(report.cacheBleed.verifiedCount, 1);
  assert.equal(report.cacheBleed.findings[0].confidence, "verified-log");
  assert.equal(report.cacheBleed.findings[0].hitCount, 3);
  assert.equal(report.cacheBleed.findings[0].missCount, 2);

  // Rapid repush burst & uncancelled overlap detected
  assert.equal(report.churn.rapidRepushBursts.length, 1);
  assert.equal(report.churn.overlappingUnCancelledCount, 1);
  assert.ok(report.churn.agentBotSummary.runs === 2);
  assert.ok(report.summary.wastePct > 0);
});

test("analyzeDataset collapses dynamic Dependabot per-update workflow suffixes", () => {
  const mk = (id, name) => ({
    id,
    name,
    path: "dynamic/dependabot/dependabot-updates",
    event: "dynamic",
    status: "completed",
    conclusion: "success",
    created_at: "2026-12-10T10:00:00Z",
    run_started_at: "2026-12-10T10:00:05Z",
    updated_at: "2026-12-10T10:00:40Z",
    head_branch: "main",
    actor: "dependabot[bot]",
    actor_type: "Bot",
    jobs: [
      {
        id: id * 10,
        name: "Dependabot",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-10T10:00:00Z",
        started_at: "2026-12-10T10:00:05Z",
        completed_at: "2026-12-10T10:00:40Z",
        labels: ["ubuntu-latest"],
        steps: [
          {
            name: "Run Dependabot",
            number: 1,
            conclusion: "success",
            started_at: "2026-12-10T10:00:05Z",
            completed_at: "2026-12-10T10:00:40Z"
          }
        ]
      }
    ]
  });

  const report = analyzeDataset({
    repo: "org/repo",
    source: "fixture",
    runs: [
      mk(1, "npm_and_yarn in /. - Update #1776141452"),
      mk(2, "npm_and_yarn in /. - Update #1776141999")
    ]
  });
  assert.equal(report.workflows.length, 1);
  assert.equal(report.workflows[0].name, "npm_and_yarn in /.");
  assert.equal(report.workflows[0].runs, 2);
});

test("parseMatrixJobName parses standard and nested matrix job names cleanly", () => {
  assert.deepEqual(parseMatrixJobName("test (ubuntu-latest, 22)"), {
    family: "test",
    matrixLabel: "ubuntu-latest, 22"
  });
  assert.deepEqual(parseMatrixJobName("build (linux (x64), node-20)"), {
    family: "build",
    matrixLabel: "linux (x64), node-20"
  });
  assert.equal(parseMatrixJobName("lint"), null);
  assert.equal(parseMatrixJobName("(only-parens)"), null);
  assert.equal(parseMatrixJobName("broken (unclosed"), null);
});

test("analyzeDataset aggregates matrixFamilies, multi-OS USD share, and fail-fast: false post-failure waste", () => {
  const base = Date.parse("2026-12-01T10:00:00Z");

  // Run 1: Ubuntu fails at +45s; macOS runs until +285s (240s past failure, wasting 4 whole minutes = 40 quota min = $0.248);
  // Windows cancels cleanly at +60s (only 15s past failure, <= 30s grace -> 0 waste).
  const run1 = {
    id: 1,
    name: "CI",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    status: "completed",
    conclusion: "failure",
    created_at: new Date(base).toISOString(),
    run_started_at: new Date(base).toISOString(),
    updated_at: new Date(base + 285_000).toISOString(),
    head_branch: "feat/x",
    actor: "alice",
    actor_type: "User",
    jobs: [
      {
        id: 11,
        name: "test (ubuntu-latest, 22)",
        status: "completed",
        conclusion: "failure",
        created_at: new Date(base).toISOString(),
        started_at: new Date(base).toISOString(),
        completed_at: new Date(base + 45_000).toISOString(),
        labels: ["ubuntu-latest"],
        steps: []
      },
      {
        id: 12,
        name: "test (macos-14, 22)",
        status: "completed",
        conclusion: "success",
        created_at: new Date(base).toISOString(),
        started_at: new Date(base).toISOString(),
        completed_at: new Date(base + 285_000).toISOString(),
        labels: ["macos-14"],
        steps: []
      },
      {
        id: 13,
        name: "test (windows-latest, 22)",
        status: "completed",
        conclusion: "cancelled",
        created_at: new Date(base).toISOString(),
        started_at: new Date(base).toISOString(),
        completed_at: new Date(base + 60_000).toISOString(),
        labels: ["windows-latest"],
        steps: []
      },
      // Single non-matrix parenthesized job (only 1 leg name) should NOT appear in matrixFamilies
      {
        id: 14,
        name: "deploy (staging)",
        status: "completed",
        conclusion: "success",
        created_at: new Date(base).toISOString(),
        started_at: new Date(base).toISOString(),
        completed_at: new Date(base + 30_000).toISOString(),
        labels: ["ubuntu-latest"],
        steps: []
      }
    ]
  };

  // Run 2: Ubuntu fails at +60s; queued Windows leg starts AFTER failure (+90s to +210s -> wastes all 2 whole min = 4 quota min = $0.020)
  const base2 = base + 86_400_000;
  const run2 = {
    id: 2,
    name: "CI",
    path: ".github/workflows/ci.yml",
    event: "pull_request",
    status: "completed",
    conclusion: "failure",
    created_at: new Date(base2).toISOString(),
    run_started_at: new Date(base2).toISOString(),
    updated_at: new Date(base2 + 210_000).toISOString(),
    head_branch: "feat/y",
    actor: "bob",
    actor_type: "User",
    jobs: [
      {
        id: 21,
        name: "test (ubuntu-latest, 22)",
        status: "completed",
        conclusion: "failure",
        created_at: new Date(base2).toISOString(),
        started_at: new Date(base2).toISOString(),
        completed_at: new Date(base2 + 60_000).toISOString(),
        labels: ["ubuntu-latest"],
        steps: []
      },
      {
        id: 22,
        name: "test (windows-latest, 22)",
        status: "completed",
        conclusion: "success",
        created_at: new Date(base2).toISOString(),
        started_at: new Date(base2 + 90_000).toISOString(),
        completed_at: new Date(base2 + 210_000).toISOString(),
        labels: ["windows-latest"],
        steps: []
      }
    ]
  };

  const report = analyzeDataset({ repo: "org/matrix", isPrivate: true, source: "fixture", runs: [run1, run2] });
  assert.equal(report.schemaVersion, "1.1");
  assert.equal(report.matrixFamilies.length, 1);

  const fam = report.matrixFamilies[0];
  assert.equal(fam.family, "test");
  assert.equal(fam.legCount, 3);
  assert.equal(fam.hasMultiOsHotspot, true);
  assert.ok(fam.macosUsdSharePct > 70, `expected macOS USD share > 70%, got ${fam.macosUsdSharePct}`);
  assert.equal(fam.failFastWasteRuns, 2);
  // Run 1 macOS: total 5 min (285s -> ceil 5) minus 1 min before failure (45s -> ceil 1) = 4 min * 10x = 40 quota min ($0.248)
  // Run 2 Windows: started after failure -> all 2 min * 2x = 4 quota min ($0.020)
  assert.equal(fam.postFirstFailureWastedMinutes, 44);
  assert.equal(fam.postFirstFailureWastedUsd, 0.27);
  assert.equal(report.summary.matrixFamilyCount, 1);
  assert.equal(report.summary.matrixFailFastWasteMinutes, 44);
  assert.ok(report.summary.matrixFailFastWasteMonthlyUsd > 0);
});
