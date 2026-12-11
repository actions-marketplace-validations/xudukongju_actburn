import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeDataset } from "../src/analyzer.mjs";
import { createDemoDataset } from "../src/demo-data.mjs";
import { buildRecommendations, scanLocalWorkflows } from "../src/recommendations.mjs";

test("scanLocalWorkflows flags missing concurrency, timeout-minutes, macOS PR jobs, and uncached setup-node", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-wf-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "bad-ci.yml"),
      `name: Bad CI
on:
  pull_request:
    branches: [main]
jobs:
  build:
    runs-on: macos-14
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
      - run: npm ci && npm test
`,
      "utf8"
    );

    fs.writeFileSync(
      path.join(tmpDir, "good-ci.yml"),
      `name: Good CI
on:
  pull_request:
    paths-ignore:
      - '**.md'
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 20
          cache: npm
`,
      "utf8"
    );

    const findings = scanLocalWorkflows(tmpDir);
    assert.equal(findings.length, 2);

    const bad = findings.find((f) => f.filename === "bad-ci.yml");
    assert.equal(bad.hasConcurrency, false);
    assert.equal(bad.hasCancelInProgress, false);
    assert.deepEqual(bad.jobsMissingTimeout, ["build"]);
    assert.equal(bad.usesMacOs, true);
    assert.equal(bad.usesSetupNode, true);
    assert.equal(bad.hasSetupNodeCache, false);

    const good = findings.find((f) => f.filename === "good-ci.yml");
    assert.equal(good.hasConcurrency, true);
    assert.equal(good.hasCancelInProgress, true);
    assert.deepEqual(good.jobsMissingTimeout, []);
    assert.equal(good.usesMacOs, false);
    assert.equal(good.hasSetupNodeCache, true);
    assert.equal(good.hasPathsIgnore, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("buildRecommendations generates actionable YAML patches with grounded savings", () => {
  const report = analyzeDataset(createDemoDataset());
  const recs = buildRecommendations(report, []);
  assert.ok(recs.length >= 3);

  const ids = recs.map((r) => r.id);
  assert.ok(ids.includes("REC-CONCURRENCY"));
  assert.ok(ids.includes("REC-MACOS-MATRIX"));
  assert.ok(ids.includes("REC-CACHE-KEY"));

  for (const r of recs) {
    assert.ok(r.patchYaml.trim().length > 10);
    assert.ok(r.why.trim().length > 10);
  }
});

test("REC-CONCURRENCY patch round-trip is idempotent and scanner handles expressions, job-level, inline flow, and false/missing cases", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-idempotent-test-"));
  try {
    // Generate actual REC-CONCURRENCY patch from buildRecommendations
    const demoReport = analyzeDataset(createDemoDataset());
    const concurrencyRec = buildRecommendations(demoReport, []).find((r) => r.id === "REC-CONCURRENCY");
    assert.ok(concurrencyRec, "demo dataset must emit REC-CONCURRENCY");

    // 1. Round-trip: paste generated REC-CONCURRENCY patch verbatim into a clean workflow
    fs.writeFileSync(
      path.join(tmpDir, "patched-ci.yml"),
      `name: Patched CI
on: [push, pull_request]
${concurrencyRec.patchYaml}
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: actions/checkout@v4
`,
      "utf8"
    );

    // 2. Job-level indented concurrency with expression
    fs.writeFileSync(
      path.join(tmpDir, "job-level.yml"),
      `name: Job Level Concurrency
on: pull_request
jobs:
  lint:
    runs-on: ubuntu-latest
    timeout-minutes: 5
    concurrency:
      group: lint-\${{ github.ref }}
      cancel-in-progress: \${{ github.event_name == 'pull_request' }}
    steps:
      - run: npm test
`,
      "utf8"
    );

    // 3. Single-line inline flow object concurrency (including expression with comma)
    fs.writeFileSync(
      path.join(tmpDir, "inline-flow.yml"),
      `name: Inline Flow
on: [push, pull_request]
concurrency: { group: ci-\${{ github.ref }}, cancel-in-progress: \${{ !contains(github.ref, 'release') }} }
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: npm test
`,
      "utf8"
    );

    // 3b. Commented-out cancel-in-progress: true must NOT pass
    fs.writeFileSync(
      path.join(tmpDir, "commented-cancel.yml"),
      `name: Commented Cancel
on:
  pull_request:
concurrency:
  group: ci-\${{ github.ref }}
  # cancel-in-progress: true
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: npm test
`,
      "utf8"
    );

    // 4. Explicit cancel-in-progress: false must STILL be flagged as missing cancel-in-progress
    fs.writeFileSync(
      path.join(tmpDir, "explicit-false.yml"),
      `name: Explicit False
on:
  pull_request:
concurrency:
  group: ci-\${{ github.ref }}
  cancel-in-progress: false
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: npm test
`,
      "utf8"
    );

    // 5. Missing cancel-in-progress key inside concurrency block must STILL be flagged
    fs.writeFileSync(
      path.join(tmpDir, "missing-cancel-key.yml"),
      `name: Missing Cancel Key
on:
  push:
concurrency:
  group: deploy-\${{ github.ref }}
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: npm test
`,
      "utf8"
    );

    const findings = scanLocalWorkflows(tmpDir);
    const byFile = new Map(findings.map((f) => [f.filename, f]));

    const patched = byFile.get("patched-ci.yml");
    assert.equal(patched.hasPullRequestTrigger, true);
    assert.equal(patched.hasPushTrigger, true);
    assert.equal(patched.hasConcurrency, true);
    assert.equal(patched.hasCancelInProgress, true);

    const jobLevel = byFile.get("job-level.yml");
    assert.equal(jobLevel.hasPullRequestTrigger, true);
    assert.equal(jobLevel.hasConcurrency, true);
    assert.equal(jobLevel.hasCancelInProgress, true);

    const inlineFlow = byFile.get("inline-flow.yml");
    assert.equal(inlineFlow.hasConcurrency, true);
    assert.equal(inlineFlow.hasCancelInProgress, true);

    const commentedCancel = byFile.get("commented-cancel.yml");
    assert.equal(commentedCancel.hasConcurrency, true);
    assert.equal(commentedCancel.hasCancelInProgress, false);

    const explicitFalse = byFile.get("explicit-false.yml");
    assert.equal(explicitFalse.hasConcurrency, true);
    assert.equal(explicitFalse.hasCancelInProgress, false);

    const missingKey = byFile.get("missing-cancel-key.yml");
    assert.equal(missingKey.hasConcurrency, true);
    assert.equal(missingKey.hasCancelInProgress, false);

    // Verify clean telemetry + patched local workflow does NOT re-emit REC-CONCURRENCY
    const cleanReport = analyzeDataset({ repo: "org/clean", isPrivate: true, source: "fixture", runs: [] });
    const cleanRecs = buildRecommendations(cleanReport, [patched, jobLevel, inlineFlow]);
    assert.equal(cleanRecs.some((r) => r.id === "REC-CONCURRENCY"), false);

    // Verify clean telemetry + explicit-false workflow DOES emit REC-CONCURRENCY
    const flaggedRecs = buildRecommendations(cleanReport, [explicitFalse]);
    assert.equal(flaggedRecs.some((r) => r.id === "REC-CONCURRENCY"), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
