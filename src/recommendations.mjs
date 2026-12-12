// Local .github/workflows/*.yml static scanner + concrete YAML patch generator.
// Pure Node.js, zero external dependencies.

import fs from "node:fs";
import path from "node:path";
import { BASE_LINUX_USD_PER_MIN } from "./analyzer.mjs";

function stripYamlComments(content) {
  return String(content || "")
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .map((line) => {
      if (/^\s*#/.test(line)) return "";
      let inSingle = false;
      let inDouble = false;
      for (let i = 0; i < line.length; i += 1) {
        const ch = line[i];
        if (ch === "\\" && inDouble) {
          i += 1;
          continue;
        }
        if (ch === "'" && !inDouble) {
          if (inSingle && line[i + 1] === "'") {
            i += 1;
            continue;
          }
          inSingle = !inSingle;
        } else if (ch === '"' && !inSingle) {
          inDouble = !inDouble;
        } else if (ch === "#" && !inSingle && !inDouble && (i === 0 || /\s/.test(line[i - 1]))) {
          return line.slice(0, i);
        }
      }
      return line;
    })
    .join("\n");
}

function measureIndent(line) {
  let count = 0;
  for (let i = 0; i < line.length; i += 1) {
    if (line[i] === " ") count += 1;
    else if (line[i] === "\t") count += 2;
    else break;
  }
  return count;
}

function isTruthyCancelInProgressValue(rawVal) {
  const cleaned = String(rawVal || "")
    .trim()
    .replace(/^["']|["']$/g, "")
    .trim();
  if (!cleaned) return false;
  if (/^true$/i.test(cleaned)) return true;
  if (/^false$/i.test(cleaned)) return false;
  // Accept GitHub Actions expressions such as ${{ github.ref != 'refs/heads/main' }}
  // while rejecting literal ${{ false }}.
  const exprMatch = cleaned.match(/^\$\{\{([\s\S]+)\}\}$/);
  if (exprMatch) {
    const inner = exprMatch[1].trim();
    if (!inner || /^false$/i.test(inner)) return false;
    return true;
  }
  return false;
}

function detectConcurrencyConfig(uncommented) {
  const hasConcurrency = /^\s*concurrency\s*:/m.test(uncommented);
  if (!hasConcurrency) {
    return { hasConcurrency: false, hasCancelInProgress: false };
  }

  let hasCancelInProgress = false;
  // Match both multi-line `cancel-in-progress: <val>` and inline flow map `{ ..., cancel-in-progress: <val> }`,
  // prioritizing full `${{ ... }}` expressions (which may contain commas and closing braces).
  const re = /\bcancel-in-progress\s*:\s*(?:["']?(\$\{\{[\s\S]*?\}\})["']?|([^,\r\n}]+))/gi;
  let match;
  while ((match = re.exec(uncommented)) !== null) {
    if (isTruthyCancelInProgressValue(match[1] ?? match[2])) {
      hasCancelInProgress = true;
      break;
    }
  }
  return { hasConcurrency, hasCancelInProgress };
}

const PUSH_FILTER_KEY_RE = /\b(branches|branches-ignore|tags|tags-ignore|paths|paths-ignore)\s*:/i;

function extractBalancedFlowValue(text, openIndex, openChar, closeChar) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\" && inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !inDouble) {
      if (inSingle && text[i + 1] === "'") {
        i += 1;
        continue;
      }
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (!inSingle && !inDouble) {
      if (ch === openChar) depth += 1;
      else if (ch === closeChar) {
        depth -= 1;
        if (depth === 0) return text.slice(openIndex + 1, i);
      }
    }
  }
  return text.slice(openIndex + 1);
}

function advanceFlowDepth(segment, openChar, closeChar, state) {
  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i];
    if (ch === "\\" && state.inDouble) {
      i += 1;
      continue;
    }
    if (ch === "'" && !state.inDouble) {
      if (state.inSingle && segment[i + 1] === "'") {
        i += 1;
        continue;
      }
      state.inSingle = !state.inSingle;
    } else if (ch === '"' && !state.inSingle) {
      state.inDouble = !state.inDouble;
    } else if (!state.inSingle && !state.inDouble) {
      if (ch === "#" && (i === 0 || /\s/.test(segment[i - 1]))) {
        break;
      }
      if (ch === openChar) state.depth += 1;
      else if (ch === closeChar) {
        state.depth -= 1;
        if (state.depth <= 0) return true;
      }
    }
  }
  return state.depth <= 0;
}

function collectBalancedFlowBlock(lines, startLineIdx, initialText, maxContinuationLines = 40) {
  const openChar = initialText[0];
  const closeChar = openChar === "{" ? "}" : openChar === "[" ? "]" : "";
  if (!closeChar) return initialText;

  const state = { depth: 0, inSingle: false, inDouble: false };
  let combined = initialText;
  if (advanceFlowDepth(initialText, openChar, closeChar, state)) {
    return combined;
  }

  const endIdx = Math.min(lines.length, startLineIdx + 1 + maxContinuationLines);
  for (let i = startLineIdx + 1; i < endIdx; i += 1) {
    const rawLine = lines[i];
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    // Guard against malformed unclosed flow blocks swallowing top-level YAML keys
    if (
      !state.inSingle &&
      !state.inDouble &&
      measureIndent(rawLine) === 0 &&
      !/^[}\]]/.test(trimmed) &&
      /^["']?[a-zA-Z0-9_-]+["']?\s*:/.test(trimmed)
    ) {
      break;
    }
    combined += ` ${trimmed}`;
    if (advanceFlowDepth(trimmed, openChar, closeChar, state)) {
      break;
    }
  }
  return combined;
}

function detectTriggers(uncommented) {
  let hasPullRequestTrigger = false;
  let hasPushTrigger = false;
  let hasPushFilter = false;

  const lines = uncommented.split(/\r?\n/);
  let onLineIdx = -1;
  let onInline = "";
  for (let i = 0; i < lines.length; i += 1) {
    const match = lines[i].match(/^["']?on["']?\s*:(.*)$/);
    if (match) {
      onLineIdx = i;
      onInline = match[1].trim();
      break;
    }
  }

  if (onLineIdx === -1) {
    return {
      hasPullRequestTrigger: false,
      hasPushTrigger: false,
      hasPushFilter: false,
      hasUnfilteredDoubleTrigger: false
    };
  }

  if (onInline) {
    // Handle single-line or multi-line inline flow syntax using quote-aware brace/bracket depth balancing
    const combined =
      onInline.startsWith("{") || onInline.startsWith("[")
        ? collectBalancedFlowBlock(lines, onLineIdx, onInline)
        : onInline;

    if (combined.startsWith("{")) {
      const inner = extractBalancedFlowValue(combined, 0, "{", "}");
      if (/(?:^|[,\s{])["']?pull_request(_target)?["']?\s*:/i.test(inner)) {
        hasPullRequestTrigger = true;
      }
      const pushFlowMatch = inner.match(/(?:^|[,\s{])["']?push["']?\s*:\s*/i);
      if (pushFlowMatch) {
        hasPushTrigger = true;
        const afterPushIdx = pushFlowMatch.index + pushFlowMatch[0].length;
        if (inner[afterPushIdx] === "{") {
          const pushInner = extractBalancedFlowValue(inner, afterPushIdx, "{", "}");
          if (PUSH_FILTER_KEY_RE.test(pushInner)) {
            hasPushFilter = true;
          }
        }
      }
    } else {
      // Scalar (`on: pull_request`) or flow sequence (`on: [push, pull_request]`)
      if (/\bpull_request(_target)?\b/i.test(combined)) hasPullRequestTrigger = true;
      if (/\bpush\b/i.test(combined)) hasPushTrigger = true;
    }
  } else {
    // Multi-line block under `on:`
    let eventIndent = null;
    let currentEvent = "";

    for (let i = onLineIdx + 1; i < lines.length; i += 1) {
      const line = lines[i];
      if (!line.trim()) continue;
      const indent = measureIndent(line);
      if (indent === 0) break;

      if (eventIndent === null) {
        eventIndent = indent;
      }

      if (indent === eventIndent) {
        const seqMatch = line.match(/^[ \t]*-\s*["']?([a-zA-Z0-9_-]+)["']?\s*$/);
        if (seqMatch) {
          currentEvent = "";
          const ev = seqMatch[1].toLowerCase();
          if (ev === "push") hasPushTrigger = true;
          else if (ev === "pull_request" || ev === "pull_request_target") hasPullRequestTrigger = true;
          continue;
        }

        const keyMatch = line.match(/^[ \t]*["']?([a-zA-Z0-9_-]+)["']?\s*:(.*)$/);
        if (keyMatch) {
          currentEvent = keyMatch[1].toLowerCase();
          const remainder = keyMatch[2].trim();
          if (currentEvent === "push") {
            hasPushTrigger = true;
            if (remainder && PUSH_FILTER_KEY_RE.test(remainder)) {
              hasPushFilter = true;
            }
          } else if (currentEvent === "pull_request" || currentEvent === "pull_request_target") {
            hasPullRequestTrigger = true;
          }
          continue;
        }
      } else if (indent > eventIndent && currentEvent === "push") {
        if (/^[ \t]*["']?(branches|branches-ignore|tags|tags-ignore|paths|paths-ignore)["']?\s*:/i.test(line)) {
          hasPushFilter = true;
        }
      }
    }
  }

  return {
    hasPullRequestTrigger,
    hasPushTrigger,
    hasPushFilter,
    hasUnfilteredDoubleTrigger: hasPushTrigger && hasPullRequestTrigger && !hasPushFilter
  };
}

function parseJobsSection(uncommented) {
  const lines = uncommented.split(/\r?\n/);
  let jobsLineIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (/^["']?jobs["']?\s*:\s*$/.test(lines[i])) {
      jobsLineIdx = i;
      break;
    }
  }

  const jobsMissingTimeout = [];
  const reusableCallerJobs = [];
  const jobsWithFailFastFalse = [];
  let standardJobCount = 0;
  let usesMacOsInJobs = false;

  if (jobsLineIdx === -1) {
    return { jobsMissingTimeout, reusableCallerJobs, jobsWithFailFastFalse, standardJobCount, usesMacOsInJobs };
  }

  let jobIndent = null;
  let currentJob = null;

  const flushJob = () => {
    if (!currentJob) return;
    if (currentJob.hasJobLevelUses) {
      reusableCallerJobs.push(currentJob.name);
      return;
    }
    standardJobCount += 1;
    if (currentJob.usesMacOs) {
      usesMacOsInJobs = true;
    }
    if (!currentJob.hasTimeout) {
      jobsMissingTimeout.push(currentJob.name);
    }
    if (
      currentJob.hasFailFastFalse &&
      (currentJob.usesMacOs || (currentJob.usesWindows && currentJob.usesLinux))
    ) {
      jobsWithFailFastFalse.push({
        job: currentJob.name,
        usesMacOs: currentJob.usesMacOs,
        usesWindows: currentJob.usesWindows
      });
    }
  };

  for (let i = jobsLineIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line.trim()) continue;
    const indent = measureIndent(line);

    // Next top-level YAML key terminates `jobs:`
    if (indent === 0) {
      flushJob();
      currentJob = null;
      break;
    }

    if (jobIndent === null) {
      jobIndent = indent;
    }

    if (indent === jobIndent) {
      const jobMatch = line.match(/^[ \t]*["']?([a-zA-Z0-9_-]+)["']?\s*:(.*)$/);
      if (jobMatch) {
        flushJob();
        const inlineRest = jobMatch[2].trim();
        currentJob = {
          name: jobMatch[1],
          propIndent: null,
          hasTimeout: /\btimeout-minutes\s*:/i.test(inlineRest),
          hasJobLevelUses: /\buses\s*:/i.test(inlineRest),
          hasRunsOn: /\bruns-on\s*:/i.test(inlineRest),
          hasSteps: /\bsteps\s*:/i.test(inlineRest),
          usesMacOs: /macos-(latest|\d+)/i.test(inlineRest),
          usesWindows: /windows-(latest|\d+)/i.test(inlineRest),
          usesLinux: /ubuntu-(latest|\d+)/i.test(inlineRest),
          hasFailFastFalse: /\bfail-fast\s*:\s*false\b/i.test(inlineRest),
          inStrategy: false,
          inSteps: false
        };
      }
      continue;
    }

    if (!currentJob || indent < jobIndent) continue;

    if (currentJob.propIndent === null) {
      currentJob.propIndent = indent;
    }

    if (indent === currentJob.propIndent) {
      currentJob.inStrategy = false;
      currentJob.inSteps = false;

      // Direct job-level key (must not be a sequence item)
      const propMatch = line.match(/^[ \t]*["']?([a-zA-Z0-9_-]+)["']?\s*:(.*)$/);
      if (!propMatch) continue;
      const key = propMatch[1].toLowerCase();
      const val = propMatch[2].trim();

      if (key === "uses") {
        // Job-level `uses:` designates a reusable workflow caller job.
        // GitHub Actions syntax forbids `timeout-minutes` on reusable caller jobs.
        if (val.length > 0 || (i + 1 < lines.length && measureIndent(lines[i + 1]) > indent)) {
          currentJob.hasJobLevelUses = true;
        }
      } else if (key === "timeout-minutes") {
        currentJob.hasTimeout = true;
      } else if (key === "runs-on") {
        currentJob.hasRunsOn = true;
        if (/macos-(latest|\d+)/i.test(val)) currentJob.usesMacOs = true;
        if (/windows-(latest|\d+)/i.test(val)) currentJob.usesWindows = true;
        if (/ubuntu-(latest|\d+)/i.test(val)) currentJob.usesLinux = true;
      } else if (key === "steps") {
        currentJob.hasSteps = true;
        currentJob.inSteps = true;
      } else if (key === "strategy") {
        currentJob.inStrategy = true;
        if (/\bfail-fast\s*:\s*false\b/i.test(val)) currentJob.hasFailFastFalse = true;
        if (/macos-(latest|\d+)/i.test(val)) currentJob.usesMacOs = true;
        if (/windows-(latest|\d+)/i.test(val)) currentJob.usesWindows = true;
        if (/ubuntu-(latest|\d+)/i.test(val)) currentJob.usesLinux = true;
      }
    } else if (indent > currentJob.propIndent) {
      if (currentJob.inStrategy) {
        if (/\bfail-fast\s*:\s*false\b/i.test(line)) currentJob.hasFailFastFalse = true;
        if (/macos-(latest|\d+)/i.test(line)) currentJob.usesMacOs = true;
        if (/windows-(latest|\d+)/i.test(line)) currentJob.usesWindows = true;
        if (/ubuntu-(latest|\d+)/i.test(line)) currentJob.usesLinux = true;
      } else if (!currentJob.inSteps) {
        // Multi-line runs-on array (e.g. `runs-on:\n  - macos-14`)
        if (/macos-(latest|\d+)/i.test(line)) currentJob.usesMacOs = true;
        if (/windows-(latest|\d+)/i.test(line)) currentJob.usesWindows = true;
        if (/ubuntu-(latest|\d+)/i.test(line)) currentJob.usesLinux = true;
      }
    }
  }

  flushJob();
  return { jobsMissingTimeout, reusableCallerJobs, jobsWithFailFastFalse, standardJobCount, usesMacOsInJobs };
}

/**
 * Inspect local GitHub Actions YAML files for high-leverage cost & churn gaps.
 */
export function scanLocalWorkflows(workflowsDir) {
  if (!workflowsDir || !fs.existsSync(workflowsDir)) {
    return [];
  }

  let entries = [];
  try {
    entries = fs
      .readdirSync(workflowsDir, { withFileTypes: true })
      .filter((d) => d.isFile() && /\.(ya?ml)$/i.test(d.name))
      .map((d) => d.name)
      .sort();
  } catch {
    return [];
  }

  const results = [];
  for (const filename of entries) {
    const fullPath = path.join(workflowsDir, filename);
    let content = "";
    try {
      content = fs.readFileSync(fullPath, "utf8");
    } catch {
      continue;
    }

    const uncommented = stripYamlComments(content);
    const nameMatch = uncommented.match(/^name:\s*["']?([^"'\r\n]+)["']?/m);
    const workflowName = nameMatch ? nameMatch[1].trim() : filename;

    const { hasConcurrency, hasCancelInProgress } = detectConcurrencyConfig(uncommented);
    const { hasPullRequestTrigger, hasPushTrigger, hasPushFilter, hasUnfilteredDoubleTrigger } =
      detectTriggers(uncommented);
    const hasPathsIgnore = /\bpaths-ignore\s*:/m.test(uncommented);

    const {
      jobsMissingTimeout,
      reusableCallerJobs,
      jobsWithFailFastFalse,
      standardJobCount,
      usesMacOsInJobs
    } = parseJobsSection(uncommented);

    const usesMacOs = usesMacOsInJobs || (standardJobCount > 0 && /macos-(latest|\d+)/i.test(uncommented));
    const usesSetupNode = standardJobCount > 0 && /actions\/setup-node@/i.test(uncommented);
    const hasSetupNodeCache = usesSetupNode && /^\s+cache\s*:\s*["']?(npm|yarn|pnpm)["']?/m.test(uncommented);
    const usesActionsCache = standardJobCount > 0 && /actions\/cache@/i.test(uncommented);
    const usesLockfileHash = /hashFiles\s*\(/i.test(uncommented);

    results.push({
      file: `.github/workflows/${filename}`,
      filename,
      workflowName,
      hasConcurrency,
      hasCancelInProgress,
      hasPullRequestTrigger,
      hasPushTrigger,
      hasPushFilter,
      hasUnfilteredDoubleTrigger,
      hasPathsIgnore,
      jobsMissingTimeout,
      reusableCallerJobs,
      jobsWithFailFastFalse,
      standardJobCount,
      usesMacOs,
      usesSetupNode,
      hasSetupNodeCache,
      usesActionsCache,
      usesLockfileHash
    });
  }

  return results;
}

/**
 * Convert scanned local workflows into concrete per-file static findings for
 * `--static-only` preflight checks and `actburn diff` finding tracking.
 */
export function buildStaticFindings(localWorkflows = []) {
  const findings = [];
  for (const lw of localWorkflows) {
    if (lw.hasUnfilteredDoubleTrigger) {
      findings.push({
        ruleId: "double-trigger-push-pr",
        id: "REC-DOUBLE-TRIGGER",
        severity: "high",
        file: lw.file,
        filename: lw.filename,
        workflowName: lw.workflowName,
        title: "Filter push trigger to prevent duplicate CI runs on pull requests",
        why: `Triggers on both \`push\` and \`pull_request\` without \`branches:\`, \`tags:\`, or \`paths:\` filters on \`push:\`, causing every PR branch push to run CI twice.`,
        patchYaml: `on:\n  push:\n    branches: [main]\n  pull_request:`
      });
    }

    if ((lw.hasPullRequestTrigger || lw.hasPushTrigger) && (!lw.hasConcurrency || !lw.hasCancelInProgress)) {
      findings.push({
        ruleId: "missing-concurrency-cancel",
        id: "REC-CONCURRENCY",
        severity: lw.hasPullRequestTrigger ? "high" : "medium",
        file: lw.file,
        filename: lw.filename,
        workflowName: lw.workflowName,
        title: "Cancel superseded runs immediately with concurrency groups",
        why: !lw.hasConcurrency
          ? "Missing `concurrency` block; rapid pushes and agent/bot retries run concurrently to completion."
          : "`concurrency` is present but `cancel-in-progress` is missing or disabled.",
        patchYaml: `concurrency:\n  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: \${{ github.ref != 'refs/heads/main' }}`
      });
    }

    if (lw.usesMacOs && lw.hasPullRequestTrigger) {
      findings.push({
        ruleId: "macos-on-pr",
        id: "REC-MACOS-MATRIX",
        severity: "medium",
        file: lw.file,
        filename: lw.filename,
        workflowName: lw.workflowName,
        title: "Gate 10x macOS runners on pull_request workflows",
        why: "Uses macOS runners ($0.062/min, 10x plan quota) on every pull request; consider limiting macOS legs to `main`, tags, or labeled PRs.",
        patchYaml: `jobs:\n  test-macos:\n    if: github.event_name == 'push' || contains(github.event.pull_request.labels.*.name, 'run-macos')\n    runs-on: macos-14\n    timeout-minutes: 15`
      });
    }

    if (Array.isArray(lw.jobsWithFailFastFalse) && lw.jobsWithFailFastFalse.length > 0) {
      const jobList = lw.jobsWithFailFastFalse.map((j) => j.job).join(", ");
      const hasMac = lw.jobsWithFailFastFalse.some((j) => j.usesMacOs);
      findings.push({
        ruleId: "matrix-fail-fast-false",
        id: "REC-MATRIX-FAIL-FAST",
        severity: "medium",
        file: lw.file,
        filename: lw.filename,
        workflowName: lw.workflowName,
        title: "Avoid fail-fast: false on expensive multi-OS matrices",
        why: `Job(s) ${jobList} set \`strategy.fail-fast: false\` alongside ${hasMac ? "10x macOS" : "multi-OS"} matrix legs, so sibling legs keep burning minutes even after an early failure.`,
        patchYaml: `strategy:\n  fail-fast: true`
      });
    }

    if (lw.usesSetupNode && !lw.hasSetupNodeCache && !lw.usesActionsCache) {
      findings.push({
        ruleId: "uncached-setup-node",
        id: "REC-CACHE-KEY",
        severity: "medium",
        file: lw.file,
        filename: lw.filename,
        workflowName: lw.workflowName,
        title: "Enable built-in dependency caching in actions/setup-node",
        why: "Invokes `actions/setup-node` without `cache:` and without `actions/cache`.",
        patchYaml: `- uses: actions/setup-node@v4\n  with:\n    node-version: 20\n    cache: npm`
      });
    }

    if (Array.isArray(lw.jobsMissingTimeout) && lw.jobsMissingTimeout.length > 0) {
      findings.push({
        ruleId: "missing-timeout-minutes",
        id: "REC-TIMEOUT",
        severity: "low",
        file: lw.file,
        filename: lw.filename,
        workflowName: lw.workflowName,
        title: "Add explicit timeout-minutes to standard jobs",
        why: `Standard job(s) without \`timeout-minutes\` (${lw.jobsMissingTimeout.join(", ")}) default to 360 minutes on hung steps.`,
        patchYaml: `jobs:\n  ${lw.jobsMissingTimeout[0]}:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15`
      });
    }
  }

  const sevRank = { high: 3, medium: 2, low: 1 };
  findings.sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || a.file.localeCompare(b.file));
  return findings;
}

export function buildStaticAuditReport(workflowsDir) {
  const resolvedDir = path.resolve(workflowsDir);
  const localWorkflows = scanLocalWorkflows(resolvedDir);
  const findings = buildStaticFindings(localWorkflows);
  const highCount = findings.filter((f) => f.severity === "high").length;
  const mediumCount = findings.filter((f) => f.severity === "medium").length;
  const lowCount = findings.filter((f) => f.severity === "low").length;
  const reusableCallerJobsCount = localWorkflows.reduce(
    (s, wf) => s + (Array.isArray(wf.reusableCallerJobs) ? wf.reusableCallerJobs.length : 0),
    0
  );

  return {
    schemaVersion: "1.1",
    mode: "static-only",
    meta: {
      workflowsDir: workflowsDir,
      resolvedDir,
      workflowsScanned: localWorkflows.length,
      scannedAt: new Date().toISOString()
    },
    summary: {
      workflowsScanned: localWorkflows.length,
      totalFindings: findings.length,
      highCount,
      mediumCount,
      lowCount,
      reusableCallerJobsCount
    },
    workflows: localWorkflows,
    findings
  };
}

function round2(n) {
  return Math.round((n || 0) * 100) / 100;
}

function round1(n) {
  return Math.round((n || 0) * 10) / 10;
}

/**
 * Generate actionable, concrete YAML fix recommendations grounded in actual
 * observed telemetry and optional local workflow YAML scans.
 */
export function buildRecommendations(report, localWorkflows = []) {
  const recs = [];
  const projectionFactor = report?.meta?.projectionFactor || 1;
  const wfByName = new Map();
  const wfByFile = new Map();
  for (const wf of report?.workflows || []) {
    if (wf.name) wfByName.set(wf.name.toLowerCase(), wf);
    if (wf.path) wfByFile.set(wf.path.toLowerCase(), wf);
  }

  // 1. Unfiltered push + pull_request double-trigger cost leak
  const doubleTriggerLocal = localWorkflows.filter((lw) => lw.hasUnfilteredDoubleTrigger);
  if (doubleTriggerLocal.length > 0) {
    let estSaveMin = 0;
    let estMonthlyUsd = 0;
    for (const lw of doubleTriggerLocal) {
      const matched =
        wfByFile.get(lw.file.toLowerCase()) || wfByName.get(lw.workflowName.toLowerCase()) || null;
      if (matched) {
        estSaveMin += matched.billableMinutes * 0.35;
        estMonthlyUsd += matched.monthlyUsd * 0.35;
      }
    }
    recs.push({
      id: "REC-DOUBLE-TRIGGER",
      severity: "high",
      title: "Restrict push trigger to branches/tags when pull_request is also enabled",
      workflow: doubleTriggerLocal[0].file,
      estimatedSaveMinutes: round1(estSaveMin),
      estimatedMonthlySaveUsd: round2(estMonthlyUsd),
      why: `Workflow(s) ${doubleTriggerLocal.map((w) => w.filename).join(", ")} trigger on both \`push\` and \`pull_request\` without \`branches:\`/\`tags:\`/\`paths:\` filters on \`push:\`, running CI twice on every PR branch push.`,
      patchYaml: `on:\n  push:\n    branches: [main]\n  pull_request:`
    });
  }

  // 2. Missing concurrency.cancel-in-progress (observed overlaps/rapid-repush OR local YAML check)
  const missingConcurrencyLocal = localWorkflows.filter(
    (lw) => (lw.hasPullRequestTrigger || lw.hasPushTrigger) && (!lw.hasConcurrency || !lw.hasCancelInProgress)
  );
  const cancelledBucket = report.churn.byConclusion.find((c) => c.conclusion === "cancelled");
  const hasChurnSignal =
    report.churn.overlappingUnCancelledCount > 0 ||
    report.churn.rapidRepushBursts.length > 0 ||
    (cancelledBucket && cancelledBucket.billableMinutes >= 10);

  if (hasChurnSignal || missingConcurrencyLocal.length > 0) {
    const primaryBurst = report.churn.rapidRepushBursts[0];
    const targetWf =
      missingConcurrencyLocal[0]?.file ||
      primaryBurst?.workflow ||
      report.workflows[0]?.path ||
      ".github/workflows/ci.yml";

    const overlapMin = report.churn.overlappingWasteMinutes || 0;
    const burstMin = report.churn.rapidRepushBursts.reduce((s, b) => s + b.supersededBillableMinutes, 0);
    const estSaveMin = round1(Math.max(overlapMin, burstMin * 0.6));
    const overlapUsd = report.churn.overlappingWasteUsd;
    const hasBurstUsd = report.churn.rapidRepushBursts.some((b) => typeof b.supersededUsd === "number");
    const burstUsd = report.churn.rapidRepushBursts.reduce((s, b) => s + (b.supersededUsd || 0), 0);
    const estSaveObservedUsd =
      typeof overlapUsd === "number" || hasBurstUsd
        ? Math.max(overlapUsd || 0, burstUsd * 0.6)
        : estSaveMin * BASE_LINUX_USD_PER_MIN;
    const estMonthlyUsd = round2(estSaveObservedUsd * projectionFactor);

    const reasons = [];
    if (report.churn.overlappingUnCancelledCount > 0) {
      reasons.push(
        `${report.churn.overlappingUnCancelledCount} superseded run(s) kept executing concurrently on the same branch (${report.churn.overlappingWasteMinutes} billable min)`
      );
    }
    if (report.churn.rapidRepushBursts.length > 0) {
      reasons.push(
        `${report.churn.rapidRepushBursts.length} rapid repush burst(s) within 15m (top: ${primaryBurst.actor} on ${primaryBurst.branch}, ${primaryBurst.runCount} runs in ${primaryBurst.spanMinutes}m)`
      );
    }
    if (missingConcurrencyLocal.length > 0) {
      reasons.push(
        `local YAML scan found missing cancel-in-progress in ${missingConcurrencyLocal.map((w) => w.filename).join(", ")}`
      );
    }

    recs.push({
      id: "REC-CONCURRENCY",
      severity: estSaveMin >= 20 || report.churn.overlappingUnCancelledCount >= 2 ? "high" : "medium",
      title: "Cancel superseded PR runs immediately with concurrency groups",
      workflow: targetWf,
      estimatedSaveMinutes: estSaveMin,
      estimatedMonthlySaveUsd: estMonthlyUsd,
      why: `${reasons.join("; ")}.`,
      patchYaml: `concurrency:\n  group: \${{ github.workflow }}-\${{ github.event.pull_request.number || github.ref }}\n  cancel-in-progress: \${{ github.ref != 'refs/heads/main' }}`
    });
  }

  // 3. Matrix fail-fast: false sibling waste (runtime telemetry OR static YAML scan)
  const matrixFamilies = Array.isArray(report.matrixFamilies) ? report.matrixFamilies : [];
  const wastedMatrixFamilies = matrixFamilies.filter((m) => m.postFirstFailureWastedMinutes > 0);
  const localFailFastWfs = localWorkflows.filter(
    (lw) => Array.isArray(lw.jobsWithFailFastFalse) && lw.jobsWithFailFastFalse.length > 0
  );
  if (wastedMatrixFamilies.length > 0 || localFailFastWfs.length > 0) {
    const topFamily = wastedMatrixFamilies[0] || null;
    const totalWastedMin = round1(
      wastedMatrixFamilies.reduce((s, m) => s + (m.postFirstFailureWastedMinutes || 0), 0)
    );
    const totalWastedMonthlyUsd = round2(
      wastedMatrixFamilies.reduce((s, m) => s + (m.postFirstFailureWastedMonthlyUsd || 0), 0)
    );
    const targetWf =
      localFailFastWfs[0]?.file ||
      (topFamily ? wfByName.get(topFamily.workflow.toLowerCase())?.path || topFamily.workflow : "") ||
      report.workflows[0]?.path ||
      ".github/workflows/ci.yml";

    const reasons = [];
    if (topFamily) {
      reasons.push(
        `matrix family "${topFamily.family}" burned ${totalWastedMin} billable min (~$${totalWastedMonthlyUsd}/mo) on sibling legs running >30s after the first leg failed`
      );
    }
    if (localFailFastWfs.length > 0) {
      reasons.push(
        `local YAML explicitly sets \`fail-fast: false\` on multi-OS/macOS matrix in ${localFailFastWfs.map((w) => w.filename).join(", ")}`
      );
    }

    recs.push({
      id: "REC-MATRIX-FAIL-FAST",
      severity: totalWastedMonthlyUsd >= 10 || totalWastedMin >= 30 ? "high" : "medium",
      title: "Enable matrix fail-fast to stop sibling legs burning minutes after first failure",
      workflow: targetWf,
      estimatedSaveMinutes: totalWastedMin,
      estimatedMonthlySaveUsd: totalWastedMonthlyUsd,
      why: `${reasons.join("; ")}.`,
      patchYaml: `strategy:\n  fail-fast: true\n  matrix:\n    os: [ubuntu-latest]`
    });
  }

  // 4. macOS 10x multiplier cost dominance (enriched with matrix family hotspot attribution)
  const macRunners = report.runners.filter((r) => r.os === "macos" && !r.selfHosted);
  const macBillable = macRunners.reduce((s, r) => s + r.billableMinutes, 0);
  const macMonthlyUsd = macRunners.reduce((s, r) => s + r.monthlyUsd, 0);
  const macSharePct =
    report.summary.totalBillableMinutes > 0 ? (macBillable / report.summary.totalBillableMinutes) * 100 : 0;
  const macLocalWfs = localWorkflows.filter((lw) => lw.usesMacOs && lw.hasPullRequestTrigger);
  const macHotspotFamily = matrixFamilies.find((m) => m.hasMultiOsHotspot && m.macosUsdSharePct > 0);

  if ((macSharePct >= 30 && macBillable >= 30) || (macLocalWfs.length > 0 && macBillable > 0)) {
    const targetWf = macLocalWfs[0]?.file || report.workflows[0]?.path || ".github/workflows/ci.yml";
    const estMonthlyUsd = round2(macMonthlyUsd * 0.65);
    const matrixDetail = macHotspotFamily
      ? ` Matrix family "${macHotspotFamily.family}" spends ${macHotspotFamily.macosUsdSharePct}% of its USD on macOS legs alongside Ubuntu.`
      : "";
    recs.push({
      id: "REC-MACOS-MATRIX",
      severity: macSharePct >= 45 ? "high" : "medium",
      title: "Restrict 10x macOS matrix jobs to main pushes, tags, or labeled PRs",
      workflow: targetWf,
      estimatedSaveMinutes: round1(macBillable * 0.65),
      estimatedMonthlySaveUsd: estMonthlyUsd,
      why: `macOS runners account for ${round1(macSharePct)}% of total billable minutes (${round1(macBillable)} min, ~$${round2(macMonthlyUsd)}/mo at 2026 rates) due to the $0.062/min rate and 10x plan-minute quota multiplier.${matrixDetail}`,
      patchYaml: `jobs:\n  test-macos:\n    if: github.event_name == 'push' || contains(github.event.pull_request.labels.*.name, 'run-macos')\n    runs-on: macos-14\n    timeout-minutes: 15`
    });
  }

  // 5. Cache bleed remediation
  const topCache = report.cacheBleed.findings[0];
  const localMissingCache = localWorkflows.filter((lw) => lw.usesSetupNode && !lw.hasSetupNodeCache && !lw.usesActionsCache);

  if (topCache || localMissingCache.length > 0) {
    const targetWf = topCache?.workflow || localMissingCache[0]?.file || ".github/workflows/ci.yml";
    const why = topCache
      ? `"${topCache.step}" (${topCache.confidence}) had ${topCache.hitRatePct}% hit rate: ${topCache.fastMedianSeconds}s hit vs ${topCache.slowMedianSeconds}s miss (+${topCache.penaltyPerMissSeconds}s/miss, ${topCache.bleedMinutes} min total bleed).`
      : `Local workflow(s) ${localMissingCache.map((w) => w.filename).join(", ")} invoke setup-node without built-in dependency caching.`;

    recs.push({
      id: "REC-CACHE-KEY",
      severity: topCache && topCache.bleedMinutes >= 5 ? "high" : "medium",
      title: "Stabilize cache keys with lockfile hash + prefix restore-keys",
      workflow: targetWf,
      estimatedSaveMinutes: topCache ? round1(topCache.bleedMinutes * 0.8) : 0,
      estimatedMonthlySaveUsd: topCache ? round2(topCache.estimatedMonthlyUsd * 0.8) : 0,
      why,
      patchYaml: `- uses: actions/cache@v4\n  with:\n    path: |\n      ~/.pnpm-store\n      ~/.npm\n    key: \${{ runner.os }}-deps-\${{ hashFiles('**/pnpm-lock.yaml', '**/package-lock.json') }}\n    restore-keys: |\n      \${{ runner.os }}-deps-`
    });
  }

  // 6. Missing timeout-minutes (timed_out runs OR local YAML check; reusable callers are excluded)
  const timedOutBucket = report.churn.byConclusion.find((c) => c.conclusion === "timed_out");
  const localMissingTimeout = localWorkflows.filter((lw) => lw.jobsMissingTimeout.length > 0);
  if (timedOutBucket || localMissingTimeout.length > 0) {
    const targetWf = localMissingTimeout[0]?.file || report.workflows[0]?.path || ".github/workflows/ci.yml";
    const why = timedOutBucket
      ? `${timedOutBucket.jobs} job(s) hit timeout, burning ${timedOutBucket.billableMinutes} billable min ($${timedOutBucket.monthlyUsd}/mo). GitHub defaults to 360 minutes when timeout-minutes is omitted.`
      : `Jobs without timeout-minutes (${localMissingTimeout.map((w) => `${w.filename}: ${w.jobsMissingTimeout.join(", ")}`).join("; ")}) default to 6 hours on hung steps.`;

    recs.push({
      id: "REC-TIMEOUT",
      severity: timedOutBucket ? "high" : "low",
      title: "Add explicit timeout-minutes to stop hung jobs from burning 360 min",
      workflow: targetWf,
      estimatedSaveMinutes: timedOutBucket ? round1(timedOutBucket.billableMinutes * 0.7) : 0,
      estimatedMonthlySaveUsd: timedOutBucket ? round2(timedOutBucket.monthlyUsd * 0.7) : 0,
      why,
      patchYaml: `jobs:\n  build-and-test:\n    runs-on: ubuntu-latest\n    timeout-minutes: 15`
    });
  }

  // 7. AI Coding Agent / Bot churn gating
  const agentSummary = report.churn.agentBotSummary;
  if (agentSummary.wastedBillableMinutes >= 15 || (agentSummary.runs >= 4 && report.churn.wastePct >= 25)) {
    const topAgent = report.churn.actors.find((a) => a.isAutomated);
    const targetWf = report.workflows[0]?.path || ".github/workflows/ci.yml";
    recs.push({
      id: "REC-AGENT-CHURN",
      severity: agentSummary.monthlyWasteUsd >= 25 ? "high" : "medium",
      title: "Skip heavy CI on draft/docs-only agent PRs and require fast lint gate first",
      workflow: targetWf,
      estimatedSaveMinutes: round1(agentSummary.wastedBillableMinutes * 0.5),
      estimatedMonthlySaveUsd: round2(agentSummary.monthlyWasteUsd * 0.5),
      why: `Automated agents & bots (${topAgent ? topAgent.login : "bots"}) triggered ${agentSummary.runs} runs and burned ${agentSummary.wastedBillableMinutes} wasted billable min (~$${agentSummary.monthlyWasteUsd}/mo).`,
      patchYaml: `on:\n  pull_request:\n    paths-ignore:\n      - '**.md'\n      - 'docs/**'\njobs:\n  heavy-e2e:\n    if: github.event.pull_request.draft == false`
    });
  }

  // Sort by severity then estimated monthly savings
  const sevRank = { high: 3, medium: 2, low: 1 };
  recs.sort((a, b) => sevRank[b.severity] - sevRank[a.severity] || b.estimatedMonthlySaveUsd - a.estimatedMonthlySaveUsd);

  return recs;
}
