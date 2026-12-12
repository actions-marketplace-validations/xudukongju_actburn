import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeDataset } from "../src/analyzer.mjs";
import { createDemoDataset } from "../src/demo-data.mjs";
import {
  buildRecommendations,
  buildStaticAuditReport,
  buildStaticFindings,
  scanLocalWorkflows
} from "../src/recommendations.mjs";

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

test("scanLocalWorkflows exempts reusable workflow caller jobs (job-level uses:) from timeout-minutes while keeping standard jobs checked", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-reusable-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "callers.yml"),
      `name: Reusable Callers
on:
  pull_request:
concurrency:
  group: reuse-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  call-local:
    # Local reusable workflow without timeout-minutes (timeout-minutes is illegal here!)
    uses: ./.github/workflows/reusable-build.yml # inline comment
    with:
      env: staging
    secrets: inherit

  call-remote-quoted:
    uses: "org/shared-workflows/.github/workflows/deploy.yml@v2"
    permissions:
      contents: read

  call-single-quoted:
    uses: 'org/shared-workflows/.github/workflows/lint.yml@main'

  standard-missing-timeout:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - run: npm test

  standard-with-timeout:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@v4
`,
      "utf8"
    );

    // 4-space indentation variant
    fs.writeFileSync(
      path.join(tmpDir, "four-space.yml"),
      `name: Four Space
on:
    workflow_dispatch:
jobs:
    reusable_job:
        uses: ./.github/workflows/common.yml
    regular_job:
        runs-on: ubuntu-latest
        steps:
            - uses: actions/checkout@v4
`,
      "utf8"
    );

    const findings = scanLocalWorkflows(tmpDir);
    const callers = findings.find((f) => f.filename === "callers.yml");
    assert.deepEqual(callers.reusableCallerJobs, ["call-local", "call-remote-quoted", "call-single-quoted"]);
    assert.deepEqual(callers.jobsMissingTimeout, ["standard-missing-timeout"]);

    const fourSpace = findings.find((f) => f.filename === "four-space.yml");
    assert.deepEqual(fourSpace.reusableCallerJobs, ["reusable_job"]);
    assert.deepEqual(fourSpace.jobsMissingTimeout, ["regular_job"]);

    // Verify a workflow containing ONLY reusable callers produces zero timeout-minutes static findings
    fs.writeFileSync(
      path.join(tmpDir, "only-reusable.yml"),
      `name: Only Reusable
on:
  pull_request:
concurrency:
  group: only-reuse-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  call-ci:
    uses: ./.github/workflows/ci.yml
`,
      "utf8"
    );
    const onlyReusable = scanLocalWorkflows(tmpDir).find((f) => f.filename === "only-reusable.yml");
    assert.deepEqual(onlyReusable.reusableCallerJobs, ["call-ci"]);
    assert.deepEqual(onlyReusable.jobsMissingTimeout, []);
    const staticIssues = buildStaticFindings([onlyReusable]);
    assert.equal(staticIssues.some((i) => i.ruleId === "missing-timeout-minutes"), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanLocalWorkflows detects unfiltered push + pull_request double triggers without false positives when push is filtered", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-double-trigger-"));
  try {
    // Positive 1: inline array form
    fs.writeFileSync(
      path.join(tmpDir, "pos-array.yml"),
      `name: Array Double Trigger
on: [push, pull_request]
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // Positive 2: block mapping with unfiltered push and filtered pull_request
    fs.writeFileSync(
      path.join(tmpDir, "pos-block.yml"),
      `name: Block Double Trigger
on:
  push:
    # branches: [main]  <-- commented out, so push is STILL unfiltered!
  pull_request:
    branches: [main]
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // Positive 3: inline flow map with empty push
    fs.writeFileSync(
      path.join(tmpDir, "pos-flow.yml"),
      `name: Flow Double Trigger
on: { push: {}, pull_request: { branches: [main] } }
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // Negative 1: push has branches: [main]
    fs.writeFileSync(
      path.join(tmpDir, "neg-branches.yml"),
      `name: Filtered Branches
on:
  push:
    branches:
      - main
  pull_request:
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // Negative 2: push has tags: ['v*']
    fs.writeFileSync(
      path.join(tmpDir, "neg-tags.yml"),
      `name: Filtered Tags
on:
  push:
    tags: ["v*"]
  pull_request:
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // Negative 3: push has paths-ignore in flow mapping
    fs.writeFileSync(
      path.join(tmpDir, "neg-flow-paths.yml"),
      `name: Filtered Flow Paths
on: { push: { paths-ignore: ["**.md"] }, pull_request: {} }
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // Negative 4: push-only workflow
    fs.writeFileSync(
      path.join(tmpDir, "neg-push-only.yml"),
      `name: Push Only
on: push
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    const findings = scanLocalWorkflows(tmpDir);
    const byFile = new Map(findings.map((f) => [f.filename, f]));

    assert.equal(byFile.get("pos-array.yml").hasUnfilteredDoubleTrigger, true);
    assert.equal(byFile.get("pos-block.yml").hasUnfilteredDoubleTrigger, true);
    assert.equal(byFile.get("pos-flow.yml").hasUnfilteredDoubleTrigger, true);

    assert.equal(byFile.get("neg-branches.yml").hasUnfilteredDoubleTrigger, false);
    assert.equal(byFile.get("neg-branches.yml").hasPushFilter, true);
    assert.equal(byFile.get("neg-tags.yml").hasUnfilteredDoubleTrigger, false);
    assert.equal(byFile.get("neg-flow-paths.yml").hasUnfilteredDoubleTrigger, false);
    assert.equal(byFile.get("neg-push-only.yml").hasUnfilteredDoubleTrigger, false);

    // Check recommendation + static audit report integration
    const cleanReport = analyzeDataset({ repo: "org/double", isPrivate: true, source: "fixture", runs: [] });
    const recs = buildRecommendations(cleanReport, [byFile.get("pos-block.yml")]);
    assert.equal(recs.some((r) => r.id === "REC-DOUBLE-TRIGGER"), true);

    const negRecs = buildRecommendations(cleanReport, [byFile.get("neg-branches.yml")]);
    assert.equal(negRecs.some((r) => r.id === "REC-DOUBLE-TRIGGER"), false);

    const staticAudit = buildStaticAuditReport(tmpDir);
    assert.equal(staticAudit.mode, "static-only");
    assert.equal(staticAudit.summary.workflowsScanned, 7);
    assert.equal(
      staticAudit.findings.filter((f) => f.ruleId === "double-trigger-push-pr").length,
      3
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanLocalWorkflows flags fail-fast: false on multi-OS / macOS matrix jobs", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-failfast-test-"));
  try {
    fs.writeFileSync(
      path.join(tmpDir, "matrix-ci.yml"),
      `name: Matrix CI
on:
  pull_request:
concurrency:
  group: m-\${{ github.ref }}
  cancel-in-progress: true
jobs:
  test:
    runs-on: \${{ matrix.os }}
    timeout-minutes: 20
    strategy:
      fail-fast: false
      matrix:
        os: [ubuntu-latest, macos-14, windows-latest]
    steps:
      - uses: actions/checkout@v4
      - run: npm test
`,
      "utf8"
    );

    const findings = scanLocalWorkflows(tmpDir);
    assert.deepEqual(findings[0].jobsWithFailFastFalse, [
      { job: "test", usesMacOs: true, usesWindows: true }
    ]);

    const staticIssues = buildStaticFindings(findings);
    assert.equal(staticIssues.some((i) => i.ruleId === "matrix-fail-fast-false"), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("scanLocalWorkflows handles multi-line flow maps/arrays with inner braces, quotes, comments, UTF-8 BOM, and quoted jobs keys", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-flow-bom-test-"));
  try {
    // 1. Exact F1 regression: two-line flow map where line 1 already contains inner `}`
    fs.writeFileSync(
      path.join(tmpDir, "multiline-flow-double.yml"),
      `name: Multiline Flow Double
on: { push: {},
  pull_request: {} }
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // 2. Multi-line flow map with quoted braces inside string + inline comment (filtered push -> NO double trigger)
    fs.writeFileSync(
      path.join(tmpDir, "multiline-flow-quoted-braces.yml"),
      `name: Quoted Braces Filtered
on: { push: { branches: ["release/{v1}", 'hotfix/''{x}'''] }, # outer map still open }
  pull_request: { branches: ["main"] }
}
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // 3. Multi-line flow map with comment containing brace + unfiltered push + filtered pull_request -> IS double trigger
    fs.writeFileSync(
      path.join(tmpDir, "multiline-flow-comment-brace.yml"),
      `name: Comment Brace Unfiltered
on: { push: {}, # fake close }
  "pull_request": { branches: ["main"] }
}
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // 4. Multi-line flow sequence with comments
    fs.writeFileSync(
      path.join(tmpDir, "multiline-flow-array.yml"),
      `name: Multiline Array
on: [
  push, # comment with ]
  pull_request
]
jobs:
  t:
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - run: echo ok
`,
      "utf8"
    );

    // 5. UTF-8 BOM on line 1 starting directly with `on:` + quoted `'jobs':` key
    fs.writeFileSync(
      path.join(tmpDir, "bom-and-quoted-jobs.yml"),
      `\uFEFFon: [push, pull_request]
'jobs':
  call-reusable:
    uses: ./.github/workflows/shared.yml
  std-job:
    runs-on: ubuntu-latest
    steps:
      - run: echo hi
`,
      "utf8"
    );

    // 6. Double-quoted `"jobs":` key
    fs.writeFileSync(
      path.join(tmpDir, "double-quoted-jobs.yml"),
      `name: Double Quoted Jobs
on: workflow_dispatch
"jobs":
  caller:
    uses: org/repo/.github/workflows/ci.yml@v1
  worker:
    runs-on: ubuntu-latest
    steps:
      - run: echo ok
`,
      "utf8"
    );

    const findings = scanLocalWorkflows(tmpDir);
    const byFile = new Map(findings.map((f) => [f.filename, f]));

    const f1 = byFile.get("multiline-flow-double.yml");
    assert.equal(f1.hasPushTrigger, true);
    assert.equal(f1.hasPullRequestTrigger, true);
    assert.equal(f1.hasUnfilteredDoubleTrigger, true);

    const f2 = byFile.get("multiline-flow-quoted-braces.yml");
    assert.equal(f2.hasPushTrigger, true);
    assert.equal(f2.hasPullRequestTrigger, true);
    assert.equal(f2.hasPushFilter, true);
    assert.equal(f2.hasUnfilteredDoubleTrigger, false);

    const f3 = byFile.get("multiline-flow-comment-brace.yml");
    assert.equal(f3.hasPushTrigger, true);
    assert.equal(f3.hasPullRequestTrigger, true);
    assert.equal(f3.hasPushFilter, false);
    assert.equal(f3.hasUnfilteredDoubleTrigger, true);

    const f4 = byFile.get("multiline-flow-array.yml");
    assert.equal(f4.hasPushTrigger, true);
    assert.equal(f4.hasPullRequestTrigger, true);
    assert.equal(f4.hasUnfilteredDoubleTrigger, true);

    const f5 = byFile.get("bom-and-quoted-jobs.yml");
    assert.equal(f5.hasPushTrigger, true);
    assert.equal(f5.hasPullRequestTrigger, true);
    assert.equal(f5.hasUnfilteredDoubleTrigger, true);
    assert.deepEqual(f5.reusableCallerJobs, ["call-reusable"]);
    assert.deepEqual(f5.jobsMissingTimeout, ["std-job"]);

    const f6 = byFile.get("double-quoted-jobs.yml");
    assert.deepEqual(f6.reusableCallerJobs, ["caller"]);
    assert.deepEqual(f6.jobsMissingTimeout, ["worker"]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
