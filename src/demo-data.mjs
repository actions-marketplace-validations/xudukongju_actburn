// Deterministic, anonymized, production-realistic demo dataset for `actburn --demo`.
// Models a typical multi-platform repository suffering from:
// - 10x macOS runner multiplier dominance
// - Both log-verified and bimodal-inferred actions/cache misses
// - AI coding agent / bot rapid-repush churn & uncancelled overlapping runs

function iso(baseMs, offsetSeconds) {
  return new Date(baseMs + Math.round(offsetSeconds * 1000)).toISOString();
}

function makeSteps(jobStartMs, specs) {
  let cursor = 0;
  return specs.map((spec, idx) => {
    const start = iso(jobStartMs, cursor);
    cursor += spec.sec;
    const end = iso(jobStartMs, cursor);
    return {
      name: spec.name,
      number: idx + 1,
      status: "completed",
      conclusion: spec.conclusion || "success",
      started_at: start,
      completed_at: end
    };
  });
}

function makeJob({
  id,
  name,
  labels,
  conclusion = "success",
  createdMs,
  queueSec,
  stepSpecs,
  logText = ""
}) {
  const startedMs = createdMs + queueSec * 1000;
  const steps = makeSteps(startedMs, stepSpecs);
  const totalSec = stepSpecs.reduce((s, x) => s + x.sec, 0);
  const completedMs = startedMs + totalSec * 1000;
  return {
    id,
    name,
    status: "completed",
    conclusion,
    created_at: new Date(createdMs).toISOString(),
    started_at: new Date(startedMs).toISOString(),
    completed_at: new Date(completedMs).toISOString(),
    labels,
    runner_name: `GitHub Actions ${id % 97}`,
    steps,
    ...(logText ? { log_text: logText } : {})
  };
}

export function createDemoDataset() {
  // Fixed deterministic anchor so demo output & screenshots stay reproducible
  const anchorMs = Date.parse("2026-12-10T16:00:00.000Z");
  const runs = [];
  let runId = 182400100;
  let jobId = 491200100;

  // Scenario A: 14 CI runs across 12 days (includes agent rapid-repush bursts + verified cache misses + macOS 10x)
  const ciSchedule = [
    // Rapid burst #1 by claude-code[bot] on feat/checkout-retry (3 runs within 9 minutes, missing cancel-in-progress!)
    { daysAgo: 0.4, offsetMin: 0, actor: "claude-code[bot]", actorType: "Bot", branch: "feat/checkout-retry", pr: 418, conclusion: "failure", cacheHit: false, macQueue: 48, macFail: true },
    { daysAgo: 0.4, offsetMin: 3.5, actor: "claude-code[bot]", actorType: "Bot", branch: "feat/checkout-retry", pr: 418, conclusion: "cancelled", cacheHit: false, macQueue: 35, macCancelled: true },
    { daysAgo: 0.4, offsetMin: 8, actor: "claude-code[bot]", actorType: "Bot", branch: "feat/checkout-retry", pr: 418, conclusion: "success", cacheHit: true, macQueue: 22 },

    // Rapid burst #2 by copilot-swe-agent[bot] on fix/edge-headers (3 runs within 10 minutes, earlier ones complete redundantly!)
    { daysAgo: 1.8, offsetMin: 0, actor: "copilot-swe-agent[bot]", actorType: "Bot", branch: "fix/edge-headers", pr: 412, conclusion: "success", cacheHit: false, macQueue: 40 },
    { daysAgo: 1.8, offsetMin: 4, actor: "copilot-swe-agent[bot]", actorType: "Bot", branch: "fix/edge-headers", pr: 412, conclusion: "failure", cacheHit: false, macQueue: 54, macFail: true },
    { daysAgo: 1.8, offsetMin: 9.5, actor: "copilot-swe-agent[bot]", actorType: "Bot", branch: "fix/edge-headers", pr: 412, conclusion: "success", cacheHit: true, macQueue: 26 },

    // Dependabot PRs
    { daysAgo: 3.1, offsetMin: 0, actor: "dependabot[bot]", actorType: "Bot", branch: "dependabot/npm/vite-6.2", pr: 407, conclusion: "cancelled", cacheHit: false, macQueue: 38, macCancelled: true },
    { daysAgo: 3.1, offsetMin: 6, actor: "dependabot[bot]", actorType: "Bot", branch: "dependabot/npm/vite-6.2", pr: 407, conclusion: "success", cacheHit: true, macQueue: 19 },
    { daysAgo: 5.0, offsetMin: 0, actor: "dependabot[bot]", actorType: "Bot", branch: "dependabot/cargo/tokio-1.44", pr: 399, conclusion: "failure", cacheHit: false, macQueue: 44, macFail: true },

    // Human developer runs (mostly healthy, one macOS timeout)
    { daysAgo: 6.2, offsetMin: 0, actor: "maya-lin", actorType: "User", branch: "main", pr: null, conclusion: "success", cacheHit: true, macQueue: 14 },
    { daysAgo: 7.5, offsetMin: 0, actor: "devon-k", actorType: "User", branch: "feat/streaming-ssr", pr: 391, conclusion: "timed_out", cacheHit: false, macQueue: 62, macTimedOut: true },
    { daysAgo: 8.8, offsetMin: 0, actor: "maya-lin", actorType: "User", branch: "main", pr: null, conclusion: "success", cacheHit: true, macQueue: 16 },
    { daysAgo: 10.4, offsetMin: 0, actor: "samir-p", actorType: "User", branch: "fix/cart-lock", pr: 384, conclusion: "success", cacheHit: true, macQueue: 18 },
    { daysAgo: 12.1, offsetMin: 0, actor: "maya-lin", actorType: "User", branch: "main", pr: null, conclusion: "success", cacheHit: true, macQueue: 15 }
  ];

  for (const item of ciSchedule) {
    runId += 1;
    const createdMs = anchorMs - item.daysAgo * 86_400_000 + item.offsetMin * 60_000;
    const installSec = item.cacheHit ? 21 + (runId % 7) : 148 + (runId % 24);
    const logText = item.cacheHit
      ? `2026-12-10T10:01:02Z Cache restored from key: Linux-pnpm-store-8f3c91a\n2026-12-10T10:01:24Z Done in ${installSec}s`
      : `2026-12-10T10:01:02Z Cache not found for input keys: Linux-pnpm-store-a91e42b\n2026-12-10T10:03:31Z Unable to reserve cache with key Linux-pnpm-store-a91e42b`;

    const linuxJob = makeJob({
      id: ++jobId,
      name: "test (ubuntu-latest, 22)",
      labels: ["ubuntu-latest"],
      conclusion: item.conclusion === "cancelled" ? "cancelled" : item.macFail ? "failure" : "success",
      createdMs,
      queueSec: 8 + (runId % 9),
      logText,
      stepSpecs: [
        { name: "Checkout repository", sec: 6 },
        { name: "Setup Node & pnpm cache", sec: item.cacheHit ? 11 : 16 },
        { name: "Install pnpm dependencies", sec: installSec },
        { name: "Typecheck & ESLint", sec: 42 + (runId % 11) },
        { name: "Run Vitest unit suite", sec: item.macFail ? 22 : 64 + (runId % 15), conclusion: item.macFail ? "failure" : "success" }
      ]
    });

    const macSteps = item.macTimedOut
      ? [
          { name: "Checkout repository", sec: 9 },
          { name: "Restore native toolchain cache", sec: 28 },
          { name: "Install pnpm dependencies", sec: 162 },
          { name: "Build native addon & E2E", sec: 420, conclusion: "timed_out" }
        ]
      : item.macCancelled
        ? [
            { name: "Checkout repository", sec: 8 },
            { name: "Restore native toolchain cache", sec: 22 },
            { name: "Install pnpm dependencies", sec: 118, conclusion: "cancelled" }
          ]
        : [
            { name: "Checkout repository", sec: 8 },
            { name: "Restore native toolchain cache", sec: item.cacheHit ? 14 : 34 },
            { name: "Install pnpm dependencies", sec: item.cacheHit ? 26 : 156 },
            { name: "Build native addon & E2E", sec: item.macFail ? 195 : 178 + (runId % 28), conclusion: "success" }
          ];

    const macJob = makeJob({
      id: ++jobId,
      name: "test (macos-14, 22)",
      labels: ["macos-14"],
      conclusion: item.macTimedOut ? "timed_out" : item.macCancelled ? "cancelled" : "success",
      createdMs,
      queueSec: item.macQueue,
      stepSpecs: macSteps
    });

    const winJob = makeJob({
      id: ++jobId,
      name: "test (windows-latest, 22)",
      labels: ["windows-latest"],
      conclusion: item.conclusion === "cancelled" ? "cancelled" : "success",
      createdMs,
      queueSec: 16 + (runId % 12),
      stepSpecs: [
        { name: "Checkout repository", sec: 11 },
        { name: "Setup Node & pnpm cache", sec: 18 },
        { name: "Install pnpm dependencies", sec: item.cacheHit ? 36 : 112 },
        { name: "Windows path & smoke tests", sec: 58 + (runId % 14) }
      ]
    });

    const maxCompleted = Math.max(
      Date.parse(linuxJob.completed_at),
      Date.parse(macJob.completed_at),
      Date.parse(winJob.completed_at)
    );
    const minStarted = Math.min(
      Date.parse(linuxJob.started_at),
      Date.parse(macJob.started_at),
      Date.parse(winJob.started_at)
    );

    runs.push({
      id: runId,
      name: "CI",
      workflow_id: 101,
      path: ".github/workflows/ci.yml",
      event: item.pr ? "pull_request" : "push",
      status: "completed",
      conclusion: item.conclusion,
      created_at: new Date(createdMs).toISOString(),
      run_started_at: new Date(minStarted).toISOString(),
      updated_at: new Date(maxCompleted).toISOString(),
      head_branch: item.branch,
      head_sha: `a8f${runId.toString(16)}`,
      actor: item.actor,
      actor_type: item.actorType,
      triggering_actor: item.actor,
      pull_requests: item.pr ? [{ number: item.pr }] : [],
      html_url: `https://github.com/acme-labs/edge-commerce/actions/runs/${runId}`,
      jobs: [linuxJob, macJob, winJob]
    });
  }

  // Scenario B: 8 Release / Rust Worker Build runs (demonstrates inferred-bimodal Cargo cache bleed + 4-core larger runner)
  const rustSchedule = [
    { daysAgo: 0.9, actor: "maya-lin", actorType: "User", branch: "main", hit: true, conclusion: "success" },
    { daysAgo: 2.3, actor: "claude-code[bot]", actorType: "Bot", branch: "feat/wasm-quant", hit: false, conclusion: "success" },
    { daysAgo: 3.7, actor: "devon-k", actorType: "User", branch: "main", hit: true, conclusion: "success" },
    { daysAgo: 5.4, actor: "dependabot[bot]", actorType: "Bot", branch: "dependabot/cargo/serde", hit: false, conclusion: "success" },
    { daysAgo: 7.0, actor: "maya-lin", actorType: "User", branch: "main", hit: true, conclusion: "success" },
    { daysAgo: 8.6, actor: "samir-p", actorType: "User", branch: "feat/edge-cache", hit: true, conclusion: "success" },
    { daysAgo: 10.1, actor: "copilot-swe-agent[bot]", actorType: "Bot", branch: "fix/wasm-mem", hit: false, conclusion: "success" },
    { daysAgo: 11.8, actor: "maya-lin", actorType: "User", branch: "main", hit: true, conclusion: "success" }
  ];

  for (const item of rustSchedule) {
    runId += 1;
    const createdMs = anchorMs - item.daysAgo * 86_400_000;
    const cargoSec = item.hit ? 46 + (runId % 11) : 212 + (runId % 26);

    const buildJob = makeJob({
      id: ++jobId,
      name: "build-wasm-worker (ubuntu-latest-4-cores)",
      labels: ["ubuntu-latest-4-cores"],
      conclusion: item.conclusion,
      createdMs,
      queueSec: 12 + (runId % 8),
      stepSpecs: [
        { name: "Checkout repository", sec: 7 },
        { name: "Restore Rust cargo cache", sec: item.hit ? 14 : 19 },
        { name: "Cargo build & wasm-opt", sec: cargoSec },
        { name: "Bundle size & checksum verification", sec: 24 + (runId % 8) }
      ]
    });

    runs.push({
      id: runId,
      name: "WASM Worker Build",
      workflow_id: 102,
      path: ".github/workflows/wasm-build.yml",
      event: item.branch === "main" ? "push" : "pull_request",
      status: "completed",
      conclusion: item.conclusion,
      created_at: new Date(createdMs).toISOString(),
      run_started_at: buildJob.started_at,
      updated_at: buildJob.completed_at,
      head_branch: item.branch,
      head_sha: `b4c${runId.toString(16)}`,
      actor: item.actor,
      actor_type: item.actorType,
      triggering_actor: item.actor,
      pull_requests: [],
      html_url: `https://github.com/acme-labs/edge-commerce/actions/runs/${runId}`,
      jobs: [buildJob]
    });
  }

  // Scenario C: 6 PR Preview Deploy runs (shows sequential job handoff: build -> deploy-preview)
  const previewSchedule = [
    { daysAgo: 0.35, offsetMin: 0, actor: "claude-code[bot]", actorType: "Bot", branch: "feat/checkout-retry", conclusion: "cancelled" },
    { daysAgo: 0.35, offsetMin: 5, actor: "claude-code[bot]", actorType: "Bot", branch: "feat/checkout-retry", conclusion: "success" },
    { daysAgo: 2.0, offsetMin: 0, actor: "copilot-swe-agent[bot]", actorType: "Bot", branch: "fix/edge-headers", conclusion: "failure" },
    { daysAgo: 4.5, offsetMin: 0, actor: "samir-p", actorType: "User", branch: "feat/pricing-grid", conclusion: "success" },
    { daysAgo: 6.9, offsetMin: 0, actor: "devon-k", actorType: "User", branch: "feat/streaming-ssr", conclusion: "success" },
    { daysAgo: 11.0, offsetMin: 0, actor: "maya-lin", actorType: "User", branch: "feat/docs-refresh", conclusion: "success" }
  ];

  for (const item of previewSchedule) {
    runId += 1;
    const createdMs = anchorMs - item.daysAgo * 86_400_000 + item.offsetMin * 60_000;
    const buildJob = makeJob({
      id: ++jobId,
      name: "build-preview",
      labels: ["ubuntu-latest"],
      conclusion: item.conclusion === "cancelled" ? "cancelled" : "success",
      createdMs,
      queueSec: 9,
      stepSpecs: [
        { name: "Checkout repository", sec: 5 },
        { name: "Setup Node & pnpm cache", sec: 10 },
        { name: "Install pnpm dependencies", sec: 25 },
        { name: "Next.js edge build", sec: 84 + (runId % 14) }
      ]
    });

    const deployStartBase = Date.parse(buildJob.completed_at) + 6000;
    const jobs = [buildJob];
    if (item.conclusion !== "cancelled") {
      jobs.push(
        makeJob({
          id: ++jobId,
          name: "deploy-preview",
          labels: ["ubuntu-latest"],
          conclusion: item.conclusion,
          createdMs: deployStartBase,
          queueSec: 6,
          stepSpecs: [
            { name: "Upload preview bundle", sec: 38 + (runId % 9) },
            { name: "Smoke check preview URL", sec: item.conclusion === "failure" ? 45 : 22, conclusion: item.conclusion }
          ]
        })
      );
    }

    const lastJob = jobs[jobs.length - 1];
    runs.push({
      id: runId,
      name: "PR Preview",
      workflow_id: 103,
      path: ".github/workflows/pr-preview.yml",
      event: "pull_request",
      status: "completed",
      conclusion: item.conclusion,
      created_at: new Date(createdMs).toISOString(),
      run_started_at: buildJob.started_at,
      updated_at: lastJob.completed_at,
      head_branch: item.branch,
      head_sha: `c9d${runId.toString(16)}`,
      actor: item.actor,
      actor_type: item.actorType,
      triggering_actor: item.actor,
      pull_requests: [],
      html_url: `https://github.com/acme-labs/edge-commerce/actions/runs/${runId}`,
      jobs
    });
  }

  return {
    repo: "acme-labs/edge-commerce",
    isPrivate: false,
    fetchedAt: "2026-12-11T09:00:00.000Z",
    source: "demo",
    window: {
      requestedRuns: runs.length,
      days: 14,
      workflowFilter: null
    },
    runs
  };
}

export function createDemoLocalWorkflowFindings() {
  return [
    {
      file: ".github/workflows/ci.yml",
      filename: "ci.yml",
      workflowName: "CI",
      hasConcurrency: false,
      hasCancelInProgress: false,
      hasPullRequestTrigger: true,
      hasPushTrigger: true,
      hasPushFilter: false,
      hasUnfilteredDoubleTrigger: true,
      hasPathsIgnore: false,
      jobsMissingTimeout: ["test"],
      reusableCallerJobs: [],
      jobsWithFailFastFalse: [{ job: "test", usesMacOs: true, usesWindows: true }],
      standardJobCount: 1,
      usesMacOs: true,
      usesSetupNode: true,
      hasSetupNodeCache: false,
      usesActionsCache: true,
      usesLockfileHash: false
    }
  ];
}
