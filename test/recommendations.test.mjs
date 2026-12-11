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
