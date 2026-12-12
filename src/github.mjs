// Zero-dependency GitHub Actions REST API collector for actburn.
// Supports GITHUB_TOKEN / GH_TOKEN / `gh auth token` fallback / anonymous public access,
// HTTP(S)_PROXY CONNECT tunneling, rate-limit diagnostics, and temporary read-only caching.
// Security invariant: tokens are NEVER logged, cached on disk, or forwarded on cross-origin redirects.

import crypto from "node:crypto";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import zlib from "node:zlib";
import { VERSION } from "./version.mjs";

const API_BASE = "https://api.github.com";
const CACHE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_CONCURRENCY = 6;

function getGhBinCandidates() {
  const candidates = [];
  if (process.env.GH_BIN && process.env.GH_BIN.trim()) {
    candidates.push(process.env.GH_BIN.trim());
  }
  candidates.push("gh");
  return candidates;
}

/**
 * Resolve GitHub token without ever exposing it to logs or outputs.
 */
export function resolveGitHubToken(explicitToken = "") {
  if (explicitToken && explicitToken.trim()) {
    return { token: explicitToken.trim(), source: "flag" };
  }
  if (process.env.GITHUB_TOKEN && process.env.GITHUB_TOKEN.trim()) {
    return { token: process.env.GITHUB_TOKEN.trim(), source: "GITHUB_TOKEN" };
  }
  if (process.env.GH_TOKEN && process.env.GH_TOKEN.trim()) {
    return { token: process.env.GH_TOKEN.trim(), source: "GH_TOKEN" };
  }

  for (const ghBin of getGhBinCandidates()) {
    if (ghBin !== "gh" && !fs.existsSync(ghBin)) continue;
    try {
      const out = execFileSync(ghBin, ["auth", "token"], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
        timeout: 3000
      }).trim();
      if (out) {
        return { token: out, source: "gh-cli" };
      }
    } catch {
      // ignore and continue to next fallback
    }
  }

  return { token: "", source: "anonymous" };
}

/**
 * Infer owner/repo from local git remote origin if user omits repo argument.
 */
export function inferRepoFromGit(cwd = process.cwd()) {
  try {
    const remote = execFileSync("git", ["config", "--get", "remote.origin.url"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2000
    }).trim();
    const match = remote.match(/github\.com[:/]([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i);
    if (match) return `${match[1]}/${match[2]}`;
  } catch {
    // not a git repo or no github remote
  }
  return "";
}

function getProxyUrlForTarget(targetUrl) {
  const noProxy = process.env.NO_PROXY || process.env.no_proxy || "";
  if (noProxy) {
    const host = targetUrl.hostname.toLowerCase();
    const bypass = noProxy
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
      .some((rule) => rule === "*" || host === rule || host.endsWith(`.${rule.replace(/^\./, "")}`));
    if (bypass) return null;
  }
  const raw =
    targetUrl.protocol === "https:"
      ? process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy
      : process.env.HTTP_PROXY || process.env.http_proxy;
  if (!raw) return null;
  try {
    return new URL(raw.includes("://") ? raw : `http://${raw}`);
  } catch {
    return null;
  }
}

function decodeBody(buf, contentEncoding) {
  const enc = String(contentEncoding || "").toLowerCase();
  if (enc.includes("gzip")) return zlib.gunzipSync(buf);
  if (enc.includes("deflate")) return zlib.inflateSync(buf);
  if (enc.includes("br")) return zlib.brotliDecompressSync(buf);
  return buf;
}

/**
 * Low-level HTTP/HTTPS GET supporting HTTP CONNECT proxies and safe redirects
 * (never forwarding Authorization headers to external hosts).
 */
export async function httpGet(urlStr, headers = {}, options = {}) {
  const timeoutMs = options.timeoutMs ?? 20_000;
  const maxRedirects = options.maxRedirects ?? 5;
  let currentUrl = new URL(urlStr);
  const initialHost = currentUrl.host;

  for (let redirects = 0; redirects <= maxRedirects; redirects += 1) {
    const reqHeaders = {
      "User-Agent": `actburn/${VERSION}`,
      "Accept-Encoding": "gzip, deflate",
      ...headers
    };
    // Never leak Authorization header to redirected third-party hosts (e.g. Azure blob logs)
    if (currentUrl.host !== initialHost) {
      delete reqHeaders.Authorization;
      delete reqHeaders.authorization;
    }

    const res = await singleHttpGet(currentUrl, reqHeaders, timeoutMs);

    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      currentUrl = new URL(res.headers.location, currentUrl);
      continue;
    }
    return res;
  }

  throw new Error(`Too many redirects fetching ${urlStr}`);
}

function singleHttpGet(targetUrl, headers, timeoutMs) {
  const proxyUrl = getProxyUrlForTarget(targetUrl);

  return new Promise((resolve, reject) => {
    const onResponse = (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        try {
          const rawBuf = Buffer.concat(chunks);
          const decoded = rawBuf.length > 0 ? decodeBody(rawBuf, res.headers["content-encoding"]) : rawBuf;
          resolve({
            status: res.statusCode || 0,
            headers: res.headers,
            text: decoded.toString("utf8")
          });
        } catch (err) {
          reject(err);
        }
      });
      res.on("error", reject);
    };

    if (proxyUrl && targetUrl.protocol === "https:") {
      const targetPort = Number(targetUrl.port) || 443;
      const proxyPort = Number(proxyUrl.port) || (proxyUrl.protocol === "https:" ? 443 : 80);
      const connectHeaders = {
        Host: `${targetUrl.hostname}:${targetPort}`
      };
      if (proxyUrl.username || proxyUrl.password) {
        const creds = Buffer.from(
          `${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`
        ).toString("base64");
        connectHeaders["Proxy-Authorization"] = `Basic ${creds}`;
      }

      const proxyReq = http.request({
        host: proxyUrl.hostname,
        port: proxyPort,
        method: "CONNECT",
        path: `${targetUrl.hostname}:${targetPort}`,
        headers: connectHeaders,
        timeout: timeoutMs
      });

      proxyReq.on("connect", (proxyRes, socket) => {
        if (proxyRes.statusCode !== 200) {
          socket.destroy();
          reject(new Error(`Proxy CONNECT failed with status ${proxyRes.statusCode}`));
          return;
        }
        const tlsSocket = tls.connect({
          socket,
          servername: targetUrl.hostname
        });
        const req = https.request(
          {
            hostname: targetUrl.hostname,
            port: targetPort,
            path: `${targetUrl.pathname}${targetUrl.search}`,
            method: "GET",
            headers,
            createConnection: () => tlsSocket,
            timeout: timeoutMs
          },
          onResponse
        );
        req.on("timeout", () => req.destroy(new Error(`Request timed out after ${timeoutMs}ms`)));
        req.on("error", reject);
        req.end();
      });

      proxyReq.on("timeout", () => proxyReq.destroy(new Error(`Proxy CONNECT timed out after ${timeoutMs}ms`)));
      proxyReq.on("error", reject);
      proxyReq.end();
      return;
    }

    const transport = targetUrl.protocol === "https:" ? https : http;
    const req = transport.request(
      {
        hostname: targetUrl.hostname,
        port: targetUrl.port || (targetUrl.protocol === "https:" ? 443 : 80),
        path: `${targetUrl.pathname}${targetUrl.search}`,
        method: "GET",
        headers,
        timeout: timeoutMs
      },
      onResponse
    );
    req.on("timeout", () => req.destroy(new Error(`Request timed out after ${timeoutMs}ms`)));
    req.on("error", reject);
    req.end();
  });
}

async function githubApiJson(endpointPath, token, timeoutMs = 20_000) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await httpGet(`${API_BASE}${endpointPath}`, headers, { timeoutMs });

  if (res.status === 403 || res.status === 429) {
    const remaining = res.headers["x-ratelimit-remaining"];
    const resetUnix = Number(res.headers["x-ratelimit-reset"] || 0);
    const resetIso = resetUnix ? new Date(resetUnix * 1000).toISOString() : "soon";
    if (remaining === "0" || res.status === 429) {
      const hint = token
        ? `Authenticated GitHub API rate limit exhausted (resets ${resetIso}). Retry later or lower --runs.`
        : `Unauthenticated GitHub API rate limit (60 req/hr) exhausted (resets ${resetIso}). Set GITHUB_TOKEN or run \`gh auth login\` for 5,000 req/hr.`;
      throw new Error(hint);
    }
    throw new Error(`GitHub API access denied (HTTP ${res.status}) on ${endpointPath}. Check token scopes (actions:read).`);
  }

  if (res.status === 404) {
    throw new Error(`Repository or endpoint not found (HTTP 404): ${endpointPath}. For private repos, set GITHUB_TOKEN or run \`gh auth login\`.`);
  }

  if (res.status < 200 || res.status >= 300) {
    throw new Error(`GitHub API error HTTP ${res.status} on ${endpointPath}: ${res.text.slice(0, 200)}`);
  }

  return JSON.parse(res.text);
}

async function fetchJobLogText(owner, repo, jobId, token) {
  const headers = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28"
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  try {
    const res = await httpGet(`${API_BASE}/repos/${owner}/${repo}/actions/jobs/${jobId}/logs`, headers, {
      timeoutMs: 25_000
    });
    if (res.status >= 200 && res.status < 300) {
      // Keep bounded log tail/lines relevant to cache signals to avoid bloated memory
      const lines = res.text.split(/\r?\n/);
      const matched = lines.filter((line) =>
        /cache|restore|unable to reserve|failed to save|hit|miss/i.test(line)
      );
      return matched.slice(0, 200).join("\n");
    }
  } catch {
    // Log download may be unavailable on expired logs or anonymous runs; degrade gracefully
  }
  return "";
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let idx = 0;
  async function runner() {
    while (idx < items.length) {
      const current = idx;
      idx += 1;
      results[current] = await worker(items[current], current);
    }
  }
  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runner());
  await Promise.all(workers);
  return results;
}

function getCacheFilePath(cacheKeyObj) {
  const uid = typeof process.getuid === "function" ? String(process.getuid()) : "user";
  const dir = path.join(os.tmpdir(), `actburn-cache-${uid}`);
  const hash = crypto.createHash("sha256").update(JSON.stringify(cacheKeyObj)).digest("hex").slice(0, 24);
  return { dir, file: path.join(dir, `${hash}.json`) };
}

function readCachedDataset(cacheKeyObj) {
  const { file } = getCacheFilePath(cacheKeyObj);
  try {
    if (!fs.existsSync(file)) return null;
    const stat = fs.statSync(file);
    if (Date.now() - stat.mtimeMs > CACHE_TTL_MS) return null;
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function writeCachedDataset(cacheKeyObj, dataset) {
  const { dir, file } = getCacheFilePath(cacheKeyObj);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Metadata cache only (never called when --with-logs is active, and contains zero credentials)
    fs.writeFileSync(file, JSON.stringify(dataset), { encoding: "utf8", mode: 0o600 });
  } catch {
    // non-fatal if tmpdir is read-only
  }
}

/**
 * Fetch recent GitHub Actions runs + jobs (+ optional logs) for `owner/repo`.
 */
export async function fetchGitHubDataset(options) {
  const repoSlug = String(options.repo || "").trim();
  const match = repoSlug.match(/^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/);
  if (!match) {
    throw new Error(`Invalid repository "${repoSlug}". Expected format: owner/repo`);
  }
  const [, owner, repo] = match;
  const maxRuns = Math.max(1, Math.min(100, Number(options.runs) || 25));
  const days = options.days ? Math.max(1, Number(options.days)) : null;
  const workflowFilter = options.workflow ? String(options.workflow).trim().toLowerCase() : null;
  const withLogs = Boolean(options.withLogs);
  // Never write raw job log lines to shared /tmp; keep --with-logs strictly in memory.
  const useCache = options.cache !== false && !withLogs;

  const cacheKey = { repo: `${owner}/${repo}`, maxRuns, days, workflowFilter, withLogs };
  if (useCache) {
    const cached = readCachedDataset(cacheKey);
    if (cached) {
      return { ...cached, source: "github-api-cache" };
    }
  }

  const { token } = resolveGitHubToken(options.token);

  // 1. Repo metadata (best effort for public/private visibility)
  let isPrivate = null;
  try {
    const repoMeta = await githubApiJson(`/repos/${owner}/${repo}`, token);
    if (typeof repoMeta.private === "boolean") {
      isPrivate = repoMeta.private;
    }
  } catch (err) {
    // Re-throw 404 or rate limit immediately
    if (/404|rate limit|access denied/i.test(err.message)) {
      throw err;
    }
  }

  // 2. Fetch workflow runs
  const queryParams = new URLSearchParams();
  queryParams.set("per_page", String(workflowFilter ? 100 : maxRuns));
  queryParams.set("status", "completed");
  if (days) {
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString().slice(0, 10);
    queryParams.set("created", `>=${cutoff}`);
  }

  const runsResp = await githubApiJson(`/repos/${owner}/${repo}/actions/runs?${queryParams.toString()}`, token);
  let rawRuns = Array.isArray(runsResp.workflow_runs) ? runsResp.workflow_runs : [];

  if (workflowFilter) {
    rawRuns = rawRuns.filter((r) => {
      const name = String(r.name || "").toLowerCase();
      const wfPath = String(r.path || "").toLowerCase();
      return name.includes(workflowFilter) || wfPath.includes(workflowFilter);
    });
  }
  rawRuns = rawRuns.slice(0, maxRuns);

  // 3. Fetch jobs for each run concurrently
  const normalizedRuns = await mapWithConcurrency(rawRuns, DEFAULT_CONCURRENCY, async (r) => {
    const jobsResp = await githubApiJson(
      `/repos/${owner}/${repo}/actions/runs/${r.id}/jobs?per_page=100`,
      token
    );
    const rawJobs = Array.isArray(jobsResp.jobs) ? jobsResp.jobs : [];

    const jobs = await mapWithConcurrency(rawJobs, withLogs ? 3 : 6, async (j) => {
      const logText = withLogs && token ? await fetchJobLogText(owner, repo, j.id, token) : "";
      return {
        id: j.id,
        name: j.name,
        status: j.status,
        conclusion: j.conclusion,
        created_at: j.created_at,
        started_at: j.started_at,
        completed_at: j.completed_at,
        labels: Array.isArray(j.labels) ? j.labels : [],
        runner_name: j.runner_name || "",
        steps: Array.isArray(j.steps)
          ? j.steps.map((s) => ({
              name: s.name,
              number: s.number,
              status: s.status,
              conclusion: s.conclusion,
              started_at: s.started_at,
              completed_at: s.completed_at
            }))
          : [],
        ...(logText ? { log_text: logText } : {})
      };
    });

    return {
      id: r.id,
      name: r.name,
      workflow_id: r.workflow_id,
      path: r.path || "",
      event: r.event || "",
      status: r.status || "",
      conclusion: r.conclusion || "",
      created_at: r.created_at,
      run_started_at: r.run_started_at,
      updated_at: r.updated_at,
      head_branch: r.head_branch || "",
      head_sha: r.head_sha || "",
      actor: r.actor?.login || r.triggering_actor?.login || "unknown",
      actor_type: r.actor?.type || r.triggering_actor?.type || "User",
      triggering_actor: r.triggering_actor?.login || "",
      pull_requests: Array.isArray(r.pull_requests) ? r.pull_requests.map((pr) => ({ number: pr.number })) : [],
      html_url: r.html_url || "",
      jobs
    };
  });

  const dataset = {
    repo: `${owner}/${repo}`,
    isPrivate,
    fetchedAt: new Date().toISOString(),
    source: "github-api",
    window: {
      requestedRuns: maxRuns,
      days,
      workflowFilter
    },
    runs: normalizedRuns
  };

  if (useCache) {
    writeCachedDataset(cacheKey, dataset);
  }

  return dataset;
}
