import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { runAction } from "../src/action-entry.mjs";
import { analyzeDataset } from "../src/analyzer.mjs";
import { runCli } from "../src/cli.mjs";
import { createDemoDataset } from "../src/demo-data.mjs";
import { compareReports, renderDiffMarkdown, renderDiffTerminal } from "../src/diff.mjs";
import { buildRecommendations } from "../src/recommendations.mjs";

function makeBufferIo() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s) => (out += s) },
    stderr: { write: (s) => (err += s) },
    getOut: () => out,
    getErr: () => err
  };
}

// Mirrors the real v0.1.0 JSON output schema (no matrixFamilies, no matrixFailFastWaste* summary keys).
function makeV010FixtureReport(overrides = {}) {
  return {
    schemaVersion: "1.0",
    meta: {
      repo: "acme-labs/edge-commerce",
      isPrivate: true,
      runsAnalyzed: 25,
      jobsAnalyzed: 75,
      observedSpanDays: 14,
      ...(overrides.meta || {})
    },
    summary: {
      totalRawMinutes: 300,
      totalBillableMinutes: 1200,
      observedUsd: 84.2,
      monthlyUsd: 180.5,
      wastedBillableMinutes: 420,
      wastedUsd: 28.4,
      monthlyWastedUsd: 60.8,
      wastePct: 35.0,
      cacheBleedMinutes: 42,
      cacheBleedMonthlyUsd: 12.6,
      medianRunWallSeconds: 320,
      p95RunWallSeconds: 640,
      ...(overrides.summary || {})
    },
    workflows: overrides.workflows || [
      {
        name: "CI",
        monthlyUsd: 150.0,
        p95WallSeconds: 640,
        wastePct: 35.0
      }
    ],
    cacheBleed: {
      totalBleedMinutes: 42,
      estimatedMonthlyUsd: 12.6,
      findings: [
        {
          workflow: "CI",
          job: "build",
          step: "Install dependencies",
          confidence: "verified-log",
          bleedMinutes: 42,
          estimatedMonthlyUsd: 12.6
        }
      ],
      ...(overrides.cacheBleed || {})
    },
    churn: {
      wastePct: 35.0,
      wastedBillableMinutes: 420,
      monthlyWastedUsd: 60.8,
      ...(overrides.churn || {})
    },
    recommendations: overrides.recommendations || [
      { id: "REC-CONCURRENCY", severity: "high", workflow: "CI", title: "Add concurrency.cancel-in-progress" },
      { id: "REC-CACHE-KEY", severity: "high", workflow: "CI", title: "Stabilize actions/cache key" }
    ]
  };
}

test("compareReports is backward-compatible with v0.1.0 JSON reports and computes exact deltas & finding changes", () => {
  const beforeV010 = makeV010FixtureReport();
  const afterV011 = {
    schemaVersion: "1.1",
    meta: {
      repo: "acme-labs/edge-commerce",
      isPrivate: true,
      runsAnalyzed: 28,
      jobsAnalyzed: 84,
      observedSpanDays: 14
    },
    summary: {
      totalBillableMinutes: 900,
      observedUsd: 52.3,
      monthlyUsd: 112.0,
      wastedBillableMinutes: 180,
      monthlyWastedUsd: 22.8,
      wastePct: 20.0,
      cacheBleedMinutes: 10,
      cacheBleedMonthlyUsd: 0,
      medianRunWallSeconds: 250,
      p95RunWallSeconds: 460,
      matrixFamilyCount: 1,
      matrixFailFastWasteMinutes: 20,
      matrixFailFastWasteMonthlyUsd: 8.5
    },
    workflows: [
      {
        name: "CI",
        monthlyUsd: 112.0,
        p95WallSeconds: 460,
        wastePct: 20.0
      }
    ],
    cacheBleed: {
      totalBleedMinutes: 10,
      estimatedMonthlyUsd: 0,
      findings: []
    },
    matrixFamilies: [],
    recommendations: [
      { id: "REC-CONCURRENCY", severity: "high", workflow: "CI", title: "Add concurrency.cancel-in-progress" },
      { id: "REC-DOUBLE-TRIGGER", severity: "high", workflow: "CI", title: "Filter push trigger" }
    ]
  };

  const diff = compareReports(beforeV010, afterV011);
  assert.equal(diff.before.schemaVersion, "1.0");
  assert.equal(diff.after.schemaVersion, "1.1");
  assert.equal(diff.verdict, "improved");
  assert.equal(diff.metrics.monthlyUsd.delta, -68.5);
  assert.equal(diff.metrics.monthlyWastedUsd.delta, -38.0);
  assert.equal(diff.metrics.wastePct.delta, -15.0);
  assert.equal(diff.metrics.cacheBleedMinutes.delta, -32);
  assert.equal(diff.metrics.cacheBleedMonthlyUsd.delta, -12.6);
  assert.equal(diff.metrics.cacheBleedCount.delta, -1);
  assert.equal(diff.metrics.p95RunWallSeconds.delta, -180);
  assert.equal(diff.metrics.matrixFailFastWasteMonthlyUsd.before, 0);
  assert.equal(diff.metrics.matrixFailFastWasteMonthlyUsd.after, 8.5);

  assert.deepEqual(
    diff.recommendations.introduced.map((r) => r.id),
    ["REC-DOUBLE-TRIGGER"]
  );
  assert.deepEqual(
    diff.recommendations.resolved.map((r) => r.id),
    ["REC-CACHE-KEY"]
  );
  assert.deepEqual(
    diff.recommendations.persisting.map((r) => r.id),
    ["REC-CONCURRENCY"]
  );

  const md = renderDiffMarkdown(diff);
  assert.match(md, /Est\. 30-Day Spend/);
  assert.match(md, /REC-DOUBLE-TRIGGER/);
  assert.match(md, /REC-CACHE-KEY/);

  const term = renderDiffTerminal(diff, { color: false });
  assert.match(term, /actburn diff/);
  assert.match(term, /\[IMPROVED\]/);
  assert.match(term, /-\$/);
});

test("CLI actburn diff handles terminal/markdown/json formats, --fail-on-increase pass/fail, and missing files", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-diff-cli-"));
  const beforePath = path.join(tmpDir, "before.json");
  const afterPath = path.join(tmpDir, "after.json");

  try {
    const before = makeV010FixtureReport({
      summary: { monthlyUsd: 100.0, monthlyWastedUsd: 20, wastePct: 20, p95RunWallSeconds: 400, cacheBleedMinutes: 10, cacheBleedMonthlyUsd: 5 }
    });
    const after = makeV010FixtureReport({
      summary: { monthlyUsd: 135.5, monthlyWastedUsd: 42, wastePct: 31, p95RunWallSeconds: 520, cacheBleedMinutes: 25, cacheBleedMonthlyUsd: 12 }
    });
    fs.writeFileSync(beforePath, JSON.stringify(before), "utf8");
    fs.writeFileSync(afterPath, JSON.stringify(after), "utf8");

    // 1. JSON format + passing --fail-on-increase
    const io1 = makeBufferIo();
    const code1 = await runCli(["diff", beforePath, afterPath, "--format", "json", "--fail-on-increase", "50"], io1);
    assert.equal(code1, 0);
    const parsed = JSON.parse(io1.getOut());
    assert.equal(parsed.metrics.monthlyUsd.delta, 35.5);
    assert.equal(parsed.metrics.p95RunWallSeconds.delta, 120);

    // 2. Markdown format + breached --fail-on-increase -> exit code 1
    const io2 = makeBufferIo();
    const code2 = await runCli(["diff", beforePath, afterPath, "--format", "markdown", "--fail-on-increase", "20"], io2);
    assert.equal(code2, 1);
    assert.match(io2.getOut(), /^## actburn Diff/m);
    assert.match(io2.getOut(), /\+2m \(\+30%\)/);
    assert.match(io2.getErr(), /Regression gate failed/);

    // 3. Terminal format
    const io3 = makeBufferIo();
    const code3 = await runCli(["diff", beforePath, afterPath], io3);
    assert.equal(code3, 0);
    assert.match(io3.getOut(), /actburn diff/);
    assert.match(io3.getOut(), /\[REGRESSED\]/);

    // 4. Missing file -> exit code 1
    const io4 = makeBufferIo();
    const code4 = await runCli(["diff", path.join(tmpDir, "missing.json"), afterPath], io4);
    assert.equal(code4, 1);
    assert.match(io4.getErr(), /Before report not found/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("CLI --static-only runs offline with zero API calls across formats and strict gates", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-static-cli-"));
  const badDir = path.join(tmpDir, "bad");
  const cleanDir = path.join(tmpDir, "clean");
  fs.mkdirSync(badDir, { recursive: true });
  fs.mkdirSync(cleanDir, { recursive: true });

  try {
    fs.writeFileSync(
      path.join(badDir, "ci.yml"),
      `name: Bad Workflow
on: [push, pull_request]
jobs:
  call-shared:
    uses: ./.github/workflows/shared.yml
  build:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
`,
      "utf8"
    );

    fs.writeFileSync(
      path.join(cleanDir, "clean.yml"),
      `name: Clean Workflow
on:
  push:
    branches: [main]
  pull_request:
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  call-shared:
    uses: ./.github/workflows/shared.yml
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
          cache: npm
`,
      "utf8"
    );

    // 1. JSON output on badDir
    const io1 = makeBufferIo();
    const code1 = await runCli(["scan", "--static-only", badDir, "--format", "json"], io1);
    assert.equal(code1, 0);
    const json = JSON.parse(io1.getOut());
    assert.equal(json.mode, "static-only");
    assert.equal(json.summary.reusableCallerJobsCount, 1);
    assert.ok(json.findings.some((f) => f.ruleId === "double-trigger-push-pr"));
    assert.ok(json.findings.some((f) => f.ruleId === "missing-concurrency-cancel"));

    // 2. --fail-on-high exits 1 on badDir
    const io2 = makeBufferIo();
    const code2 = await runCli(["--static-only", "--local-workflows", badDir, "--format", "markdown", "--fail-on-high"], io2);
    assert.equal(code2, 1);
    assert.match(io2.getOut(), /actburn Static Preflight/);
    assert.match(io2.getErr(), /Static preflight gate failed/);

    // 3. --strict exits 0 on cleanDir (zero findings, reusable caller exempted!)
    const io3 = makeBufferIo();
    const code3 = await runCli(["scan", "--static-only", cleanDir, "--strict"], io3);
    assert.equal(code3, 0);
    assert.match(io3.getOut(), /No static workflow cost or churn traps detected/);

    // 4. Missing directory -> exit 1
    const io4 = makeBufferIo();
    const code4 = await runCli(["scan", "--static-only", path.join(tmpDir, "nope")], io4);
    assert.equal(code4, 1);
    assert.match(io4.getErr(), /Workflows directory not found/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runAction supports baseline-path diff, missing/malformed baseline fallback, fail-on-increase, and static-only", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-action-test-"));
  const wfDir = path.join(tmpDir, "workflows");
  fs.mkdirSync(wfDir, { recursive: true });
  fs.writeFileSync(
    path.join(wfDir, "ci.yml"),
    `name: CI
on:
  push:
    branches: [main]
  pull_request:
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
`,
    "utf8"
  );

  try {
    const demoDataset = createDemoDataset();
    const currentReport = analyzeDataset(demoDataset);
    currentReport.recommendations = buildRecommendations(currentReport, []);

    // 1. Action with valid baseline-path (lower baseline -> positive delta -> triggers fail-on-increase)
    const baselinePath = path.join(tmpDir, "baseline.json");
    const lowerBaseline = makeV010FixtureReport({
      summary: { monthlyUsd: 5.0, wastePct: 5, p95RunWallSeconds: 120, cacheBleedMinutes: 0 }
    });
    fs.writeFileSync(baselinePath, JSON.stringify(lowerBaseline), "utf8");

    const summaryFile1 = path.join(tmpDir, "summary1.md");
    const outputFile1 = path.join(tmpDir, "output1.txt");
    const jsonOut1 = path.join(tmpDir, "out-report.json");
    const io1 = makeBufferIo();
    const code1 = await runAction({
      env: {
        INPUT_REPO: "acme-labs/edge-commerce",
        INPUT_LOCAL_WORKFLOWS: wfDir,
        INPUT_BASELINE_PATH: baselinePath,
        INPUT_JSON_PATH: jsonOut1,
        INPUT_FAIL_ON_INCREASE: "1",
        INPUT_WRITE_SUMMARY: "true",
        GITHUB_STEP_SUMMARY: summaryFile1,
        GITHUB_OUTPUT: outputFile1
      },
      stdout: io1.stdout,
      stderr: io1.stderr,
      fetchGitHubDataset: async () => demoDataset
    });
    assert.equal(code1, 1);
    assert.ok(fs.existsSync(jsonOut1));
    const summary1 = fs.readFileSync(summaryFile1, "utf8");
    assert.match(summary1, /```mermaid/);
    assert.match(summary1, /Before vs After Diff/);
    const outputs1 = fs.readFileSync(outputFile1, "utf8");
    assert.match(outputs1, /monthly-usd-delta=/);
    assert.match(outputs1, /report-json=/);
    assert.match(io1.getErr(), /regression gate exceeded/);

    // 2. Action with missing baseline-path -> gracefully skips with clear note & exits 0
    const summaryFile2 = path.join(tmpDir, "summary2.md");
    const io2 = makeBufferIo();
    const code2 = await runAction({
      env: {
        INPUT_REPO: "acme-labs/edge-commerce",
        INPUT_LOCAL_WORKFLOWS: wfDir,
        INPUT_BASELINE_PATH: path.join(tmpDir, "does-not-exist.json"),
        INPUT_WRITE_SUMMARY: "true",
        GITHUB_STEP_SUMMARY: summaryFile2
      },
      stdout: io2.stdout,
      stderr: io2.stderr,
      fetchGitHubDataset: async () => demoDataset
    });
    assert.equal(code2, 0);
    const summary2 = fs.readFileSync(summaryFile2, "utf8");
    assert.match(summary2, /Baseline file not found/);
    assert.match(io2.getOut(), /skipping Before\/After diff/);

    // 3. Action with malformed baseline JSON -> warns gracefully and does not crash
    const badBaseline = path.join(tmpDir, "bad-baseline.json");
    fs.writeFileSync(badBaseline, "{not-valid-json", "utf8");
    const summaryFileBad = path.join(tmpDir, "summary-bad.md");
    const ioBad = makeBufferIo();
    const codeBad = await runAction({
      env: {
        INPUT_REPO: "acme-labs/edge-commerce",
        INPUT_LOCAL_WORKFLOWS: wfDir,
        INPUT_BASELINE_PATH: badBaseline,
        INPUT_WRITE_SUMMARY: "true",
        GITHUB_STEP_SUMMARY: summaryFileBad
      },
      stdout: ioBad.stdout,
      stderr: ioBad.stderr,
      fetchGitHubDataset: async () => demoDataset
    });
    assert.equal(codeBad, 0);
    assert.match(ioBad.getErr(), /::warning::Could not parse baseline report/);
    assert.match(fs.readFileSync(summaryFileBad, "utf8"), /Could not parse baseline report/);

    // 4. Action with static-only: true -> zero API calls
    let apiCalled = false;
    const summaryFile3 = path.join(tmpDir, "summary3.md");
    const io3 = makeBufferIo();
    const code3 = await runAction({
      env: {
        INPUT_STATIC_ONLY: "true",
        INPUT_LOCAL_WORKFLOWS: wfDir,
        INPUT_FAIL_ON_HIGH: "true",
        INPUT_WRITE_SUMMARY: "true",
        GITHUB_STEP_SUMMARY: summaryFile3
      },
      stdout: io3.stdout,
      stderr: io3.stderr,
      fetchGitHubDataset: async () => {
        apiCalled = true;
        return demoDataset;
      }
    });
    assert.equal(code3, 0);
    assert.equal(apiCalled, false);
    const summary3 = fs.readFileSync(summaryFile3, "utf8");
    assert.match(summary3, /actburn Static Preflight/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("runAction rejects negative or out-of-range numeric inputs consistently with CLI", async () => {
  const invalidCases = [
    { env: { INPUT_FAIL_ON_INCREASE: "-5" }, expected: /fail-on-increase.*non-negative/i },
    { env: { INPUT_FAIL_ON_INCREASE: "not-a-num" }, expected: /fail-on-increase.*valid number/i },
    { env: { INPUT_MAX_MONTHLY_USD: "-10" }, expected: /max-monthly-usd.*non-negative/i },
    { env: { INPUT_MAX_WASTE_PCT: "120" }, expected: /max-waste-pct.*between 0 and 100/i },
    { env: { INPUT_MAX_WASTE_PCT: "-1" }, expected: /max-waste-pct.*between 0 and 100/i },
    { env: { INPUT_RUNS: "0" }, expected: /runs.*between 1 and 100/i },
    { env: { INPUT_RUNS: "101" }, expected: /runs.*between 1 and 100/i },
    { env: { INPUT_DAYS: "-3" }, expected: /days.*>= 1/i }
  ];

  for (const tc of invalidCases) {
    let fetched = false;
    const io = makeBufferIo();
    const code = await runAction({
      env: {
        INPUT_REPO: "acme-labs/edge-commerce",
        ...tc.env
      },
      stdout: io.stdout,
      stderr: io.stderr,
      fetchGitHubDataset: async () => {
        fetched = true;
        return createDemoDataset();
      }
    });
    assert.equal(code, 1, `expected exit code 1 for ${JSON.stringify(tc.env)}`);
    assert.equal(fetched, false, `must fail fast before fetching for ${JSON.stringify(tc.env)}`);
    assert.match(io.getErr(), /::error::actburn invalid input:/);
    assert.match(io.getErr(), tc.expected);
  }
});
