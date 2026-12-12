import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { analyzeDataset } from "../src/analyzer.mjs";
import { parseCliArgs, runCli, VERSION } from "../src/cli.mjs";
import { createDemoDataset } from "../src/demo-data.mjs";
import { renderHtml } from "../src/render-html.mjs";
import { renderMarkdown, renderMermaidCostChart, sanitizeMermaidLabel } from "../src/render-markdown.mjs";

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

test("parseCliArgs validates flags and boundaries", () => {
  const parsed = parseCliArgs(["owner/repo", "--runs", "40", "--days", "14", "--with-logs", "--no-cache"]);
  assert.equal(parsed.repo, "owner/repo");
  assert.equal(parsed.runs, 40);
  assert.equal(parsed.days, 14);
  assert.equal(parsed.withLogs, true);
  assert.equal(parsed.cache, false);

  assert.throws(() => parseCliArgs(["--runs", "0"]), /--runs/);
  assert.throws(() => parseCliArgs(["--runs", "101"]), /--runs/);
  assert.throws(() => parseCliArgs(["--max-waste-pct", "150"]), /--max-waste-pct/);
});

test("CLI --demo works across terminal, JSON, Markdown, HTML, and budget gate exit code 2", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "actburn-cli-test-"));
  const htmlFile = path.join(tmpDir, "report.html");
  const fixtureFile = path.join(tmpDir, "fixture.json");

  try {
    // 1. --demo terminal + --html
    const io1 = makeBufferIo();
    const code1 = await runCli(["--demo", "--html", htmlFile], io1);
    assert.equal(code1, 0);
    assert.match(io1.getOut(), /acme-labs\/edge-commerce/);
    assert.match(io1.getOut(), /CACHE BLEED ATTRIBUTION/);
    assert.ok(fs.existsSync(htmlFile));
    const html = fs.readFileSync(htmlFile, "utf8");
    assert.match(html, /<!doctype html>/i);
    assert.match(html, /Critical Path/);
    assert.match(html, /verified-log/);
    assert.match(html, /inferred-bimodal/);

    // 2. --demo --json
    const io2 = makeBufferIo();
    const code2 = await runCli(["--demo", "--json"], io2);
    assert.equal(code2, 0);
    const json = JSON.parse(io2.getOut());
    assert.equal(json.meta.repo, "acme-labs/edge-commerce");
    assert.ok(json.summary.totalBillableMinutes > 0);
    assert.ok(json.cacheBleed.findings.length >= 2);
    assert.ok(json.recommendations.length >= 3);

    // 3. --demo --markdown
    const io3 = makeBufferIo();
    const code3 = await runCli(["--demo", "--markdown"], io3);
    assert.equal(code3, 0);
    assert.match(io3.getOut(), /^## actburn Audit/m);
    assert.match(io3.getOut(), /```yaml/);

    // 4. --input fixture.json
    fs.writeFileSync(fixtureFile, JSON.stringify(createDemoDataset()), "utf8");
    const io4 = makeBufferIo();
    const code4 = await runCli(["--input", fixtureFile, "--json"], io4);
    assert.equal(code4, 0);
    const parsedFixture = JSON.parse(io4.getOut());
    assert.equal(parsedFixture.meta.runsAnalyzed, 28);

    // 5. Budget breach returns exit code 2
    const io5 = makeBufferIo();
    const code5 = await runCli(["--demo", "--json", "--max-monthly-usd", "1", "--max-waste-pct", "5"], io5);
    assert.equal(code5, 2);
    assert.match(io5.getErr(), /Budget threshold exceeded/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("renderHtml strictly escapes malicious repo, workflow, job, and step strings against XSS", () => {
  const xssPayload = `</script><img src=x onerror="alert(1)">"'><svg onload=alert(2)>`;
  const dataset = {
    repo: `evil/${xssPayload}`,
    isPrivate: false,
    source: "fixture",
    runs: [
      {
        id: 1,
        name: xssPayload,
        path: `.github/workflows/${xssPayload}.yml`,
        event: "push",
        status: "completed",
        conclusion: "failure",
        created_at: "2026-12-10T10:00:00Z",
        run_started_at: "2026-12-10T10:00:05Z",
        updated_at: "2026-12-10T10:02:05Z",
        head_branch: xssPayload,
        actor: xssPayload,
        actor_type: "Bot",
        jobs: [
          {
            id: 10,
            name: xssPayload,
            status: "completed",
            conclusion: "failure",
            created_at: "2026-12-10T10:00:00Z",
            started_at: "2026-12-10T10:00:05Z",
            completed_at: "2026-12-10T10:02:05Z",
            labels: ["ubuntu-latest"],
            steps: [
              {
                name: xssPayload,
                number: 1,
                conclusion: "failure",
                started_at: "2026-12-10T10:00:05Z",
                completed_at: "2026-12-10T10:02:05Z"
              }
            ]
          }
        ]
      }
    ]
  };

  const report = analyzeDataset(dataset);
  const html = renderHtml(report);

  // Raw unescaped injection tags must NEVER appear anywhere in HTML or embedded JSON script
  assert.equal(html.includes("<img src=x"), false);
  assert.equal(html.includes("<svg onload="), false);
  assert.equal(html.includes("</script><img"), false);
  // Escaped forms must appear cleanly
  assert.ok(html.includes("&lt;/script&gt;&lt;img") || html.includes("\\u003c/script\\u003e"));
});

test("repository source files contain no hardcoded personal paths and action.yml targets node24", () => {
  const repoRoot = path.resolve(import.meta.dirname, "..");
  const filesToInspect = [
    "action.yml",
    "README.md",
    "package.json",
    "bin/actburn.mjs",
    ...fs
      .readdirSync(path.join(repoRoot, "src"))
      .filter((f) => f.endsWith(".mjs"))
      .map((f) => path.join("src", f))
  ];

  for (const rel of filesToInspect) {
    const content = fs.readFileSync(path.join(repoRoot, rel), "utf8");
    assert.equal(/\/Users\/[A-Za-z0-9._-]+\//i.test(content), false, `personal macOS home path found in ${rel}`);
    assert.equal(/\/home\/[A-Za-z0-9._-]+\//i.test(content), false, `personal Linux home path found in ${rel}`);
    assert.equal(/C:\\Users\\[A-Za-z0-9._-]+\\/i.test(content), false, `personal Windows home path found in ${rel}`);
  }

  const actionYml = fs.readFileSync(path.join(repoRoot, "action.yml"), "utf8");
  assert.match(actionYml, /using:\s*["']?node24["']?/);

  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, "package.json"), "utf8"));
  assert.equal(pkg.version, VERSION);
});

test("CLI positional demo command and --format option work cleanly", async () => {
  const io = makeBufferIo();
  const code = await runCli(["demo", "--format", "json"], io);
  assert.equal(code, 0);
  const json = JSON.parse(io.getOut());
  assert.equal(json.meta.repo, "acme-labs/edge-commerce");
  assert.ok(json.matrixFamilies.length >= 1);

  assert.throws(() => parseCliArgs(["--format", "xml"]), /--format/);
  assert.throws(() => parseCliArgs(["--json", "--markdown"]), /Cannot combine/);
});

test("Mermaid cost chart sanitizes hostile workflow names and skips gracefully when total cost is 0", () => {
  assert.equal(
    sanitizeMermaidLabel(`CI: "Build" [prod] %%{init:{'theme':'dark'}}%% (v1)`),
    "CI Build prod v1"
  );

  // 2 distinct hostile workflow names so workflow-slice path is exercised directly
  const hostileDataset = {
    repo: "org/mermaid-test",
    isPrivate: true,
    source: "fixture",
    runs: [
      {
        id: 1,
        name: `Build: "App" [main] %%{init:{'theme':'dark'}}%%`,
        path: ".github/workflows/a.yml",
        event: "push",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-10T10:00:00Z",
        run_started_at: "2026-12-10T10:00:05Z",
        updated_at: "2026-12-10T10:02:05Z",
        head_branch: "main",
        actor: "alice",
        actor_type: "User",
        jobs: [
          {
            id: 10,
            name: "build",
            status: "completed",
            conclusion: "success",
            created_at: "2026-12-10T10:00:00Z",
            started_at: "2026-12-10T10:00:05Z",
            completed_at: "2026-12-10T10:02:05Z",
            labels: ["macos-14"],
            steps: []
          }
        ]
      },
      {
        id: 2,
        name: `Deploy (Prod) {v2}; <script>`,
        path: ".github/workflows/b.yml",
        event: "push",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-10T11:00:00Z",
        run_started_at: "2026-12-10T11:00:05Z",
        updated_at: "2026-12-10T11:02:05Z",
        head_branch: "main",
        actor: "alice",
        actor_type: "User",
        jobs: [
          {
            id: 20,
            name: "deploy",
            status: "completed",
            conclusion: "success",
            created_at: "2026-12-10T11:00:00Z",
            started_at: "2026-12-10T11:00:05Z",
            completed_at: "2026-12-10T11:02:05Z",
            labels: ["ubuntu-latest"],
            steps: []
          }
        ]
      }
    ]
  };

  const report = analyzeDataset(hostileDataset);
  const chart = renderMermaidCostChart(report);
  assert.match(chart, /^```mermaid\npie showData/);
  assert.match(chart, /Est 30-Day Spend by Workflow USD/);
  assert.equal(chart.includes("%%{"), false);
  assert.equal(chart.includes("init"), false);
  assert.equal(chart.includes("<script>"), false);
  const sliceLines = chart
    .split("\n")
    .filter((l) => l.startsWith('    "'));
  assert.equal(sliceLines.length, 2);
  for (const line of sliceLines) {
    assert.match(line, /^    "[^":\[\]{}()%;<>]+" : \d+(\.\d{1,2})?$/);
  }
  assert.notEqual(sliceLines[0].split(" : ")[0], sliceLines[1].split(" : ")[0]);

  // Self-hosted / $0 total cost must skip Mermaid chart gracefully
  const zeroCostReport = analyzeDataset({
    repo: "org/self-hosted",
    isPrivate: true,
    source: "fixture",
    runs: [
      {
        id: 3,
        name: "Self Hosted CI",
        path: ".github/workflows/sh.yml",
        event: "push",
        status: "completed",
        conclusion: "success",
        created_at: "2026-12-10T10:00:00Z",
        run_started_at: "2026-12-10T10:00:05Z",
        updated_at: "2026-12-10T10:03:05Z",
        head_branch: "main",
        actor: "alice",
        actor_type: "User",
        jobs: [
          {
            id: 30,
            name: "run",
            status: "completed",
            conclusion: "success",
            created_at: "2026-12-10T10:00:00Z",
            started_at: "2026-12-10T10:00:05Z",
            completed_at: "2026-12-10T10:03:05Z",
            labels: ["self-hosted", "linux"],
            steps: []
          }
        ]
      }
    ]
  });
  assert.equal(renderMermaidCostChart(zeroCostReport), "");
  const md = renderMarkdown(zeroCostReport);
  assert.equal(md.includes("```mermaid"), false);
});
