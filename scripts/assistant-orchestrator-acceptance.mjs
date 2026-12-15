#!/usr/bin/env node
// Assistant orchestrator acceptance driver: S71.
//
// What this is: a real full-link check against an already-running isolated Panel fixture
// (start it with scripts/start-real-panel-fixture.mjs; set PI_SUPERAGENT_HINDSIGHT_URL so the
// fixture server wires the shared bank). It drives the real Fastify panel, the real assistant
// service, the real orchestrator, the real RouterCoordinator/Worker and the real upstream model.
// Nothing is simulated, and the credential and bootstrap secret are never written or logged.
//
// Honesty rules baked in:
//   * The upstream is probed first. If the credential is rejected (HTTP 401/403) or the probe
//     fails, the run performs no mutations, seals a blocked evidence bundle with every S71
//     subcheck marked NOT_RUN, prints ASSISTANT_ORCHESTRATOR_ACCEPTANCE=NOT_RUN_BLOCKED and
//     exits 0. NOT_RUN is never reported as PASS.
//   * A check is PASS only when observed on the wire; otherwise FAIL or NOT_RUN.
//
// Usage:
//   node scripts/assistant-orchestrator-acceptance.mjs --help
//   node scripts/assistant-orchestrator-acceptance.mjs --preflight
//   node scripts/assistant-orchestrator-acceptance.mjs           (real run; writes evidence)
//
// Required environment:
//   PI_SUPERAGENT_PANEL_URL            http://127.0.0.1:<panel port>
//   PI_SUPERAGENT_BOOTSTRAP_FILE       <fixture>/var/control/panel/bootstrap.secret
//   PI_SUPERAGENT_UPSTREAM_URL         full .../v1/chat/completions URL
//   PI_SUPERAGENT_ACCEPTANCE_AUTH_FILE JSON {"upstream":{"type":"api_key","key":"..."}}
//
// Optional:
//   PI_SUPERAGENT_MODEL                        default deepseek-v4.1-flash
//   PI_SUPERAGENT_HINDSIGHT_URL                Hindsight base URL the fixture server uses
//   PI_SUPERAGENT_HINDSIGHT_SHARED_BANK        default pi-superagent-shared
//   PI_SUPERAGENT_FULL_ACCESS=1                run the full-access auto-start cap subcheck
//   PI_SUPERAGENT_CHROME_PATH                  Chromium executable override
//   PI_SUPERAGENT_ORCHESTRATOR_EVIDENCE_DIR    evidence base dir override
//   PI_SUPERAGENT_ACCEPTANCE_KEEP_FLAG=1       do not restore the initial feature flags

import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const PROTOCOL_VERSION = "0.2";
const DEFAULT_MODEL = "deepseek-v4.1-flash";
const SHARED_BANK_URL_DEFAULT_BANK = "pi-superagent-shared";

const secrets = { bootstrap: "", apiKey: "" };
function redact(value) {
  let text = typeof value === "string" ? value : String(value);
  for (const secret of [secrets.bootstrap, secrets.apiKey]) {
    if (secret && secret.length >= 4) text = text.split(secret).join("***REDACTED***");
  }
  return text;
}

function helpText() {
  return `Assistant orchestrator acceptance driver (S71)

Usage:
  node scripts/assistant-orchestrator-acceptance.mjs --help
  node scripts/assistant-orchestrator-acceptance.mjs --preflight
  node scripts/assistant-orchestrator-acceptance.mjs            (real run; writes evidence)

The fixture must already be running: start it with
  node scripts/start-real-panel-fixture.mjs
with PI_SUPERAGENT_HINDSIGHT_URL set so the server wires the shared Hindsight bank.

Checks (S71):
  plan-create        /plan returns one ACTIVE plan with the requested dependent steps.
  step-1-only        only step 1 is dispatched; later steps wait as PENDING with no Ticket.
  manual-approval    in manual mode step 1 waits for a human approve; no mandate/auto-start.
  delivery-order     step 2 is dispatched only after step 1 is DELIVERED; plan completes.
  cancel-plan        cancelling a plan skips undispatched steps and leaves in-flight Tickets.
  stats-consistent   /api/assistant/stats agrees with the Tickets and plans observed above.
  shared-bank        /api/memory/health reports the shared bank; the conclusion unit is tagged.
  full-access-cap    ... NOT_RUN unless the fixture runs with PI_SUPERAGENT_FULL_ACCESS=1.
  browser-chip       clicking a plan ticket chip opens the same Ticket detail.

Evidence: verification/reports/evidence/assistant-orchestrator/<runId>/ with redacted metadata
and SHA256SUMS.txt. If the upstream rejects the credential the bundle marks every check NOT_RUN.
`;
}

function loadEnvironment() {
  const env = process.env;
  const missing = [];
  const panelUrl = env.PI_SUPERAGENT_PANEL_URL?.trim();
  const bootstrapFile = env.PI_SUPERAGENT_BOOTSTRAP_FILE?.trim();
  const upstreamUrl = env.PI_SUPERAGENT_UPSTREAM_URL?.trim();
  const authFile = env.PI_SUPERAGENT_ACCEPTANCE_AUTH_FILE?.trim();
  if (!panelUrl) missing.push("PI_SUPERAGENT_PANEL_URL");
  if (!bootstrapFile) missing.push("PI_SUPERAGENT_BOOTSTRAP_FILE");
  if (!upstreamUrl) missing.push("PI_SUPERAGENT_UPSTREAM_URL");
  if (!authFile) missing.push("PI_SUPERAGENT_ACCEPTANCE_AUTH_FILE");
  if (missing.length) throw new Error(`Missing required environment: ${missing.join(", ")}`);

  let url;
  try { url = new URL(panelUrl); } catch { throw new Error("PI_SUPERAGENT_PANEL_URL is not a valid URL."); }
  if (url.hostname !== "127.0.0.1") throw new Error("Panel must be bound to 127.0.0.1 (strict loopback).");
  if (!existsSync(bootstrapFile)) throw new Error(`Bootstrap secret file is missing: ${bootstrapFile}`);
  const bootstrap = readFileSync(bootstrapFile, "utf8").trim();
  if (bootstrap.length < 32) throw new Error("Bootstrap secret is too short.");
  secrets.bootstrap = bootstrap;

  let upstream;
  try { upstream = new URL(upstreamUrl); } catch { throw new Error("PI_SUPERAGENT_UPSTREAM_URL is not a valid URL."); }
  if (!/\/v1\/chat\/completions\/?$/.test(upstream.pathname)) {
    throw new Error("PI_SUPERAGENT_UPSTREAM_URL must be the full /v1/chat/completions endpoint.");
  }
  if (!existsSync(authFile)) throw new Error(`Acceptance auth file is missing: ${authFile}`);
  let auth;
  try { auth = JSON.parse(readFileSync(authFile, "utf8")); } catch { throw new Error("Acceptance auth file is not valid JSON."); }
  if (auth?.upstream?.type !== "api_key" || typeof auth?.upstream?.key !== "string" || !auth.upstream.key) {
    throw new Error("Acceptance auth file must hold {upstream:{type:'api_key',key}}.");
  }
  secrets.apiKey = auth.upstream.key;

  const hindsightUrl = env.PI_SUPERAGENT_HINDSIGHT_URL?.trim() ?? "";
  if (hindsightUrl && !/^https?:\/\//.test(hindsightUrl)) throw new Error("PI_SUPERAGENT_HINDSIGHT_URL must be an absolute http(s) URL.");
  return {
    panelUrl: url.origin, hostHeader: url.host, origin: url.origin,
    bootstrapFile, bootstrap, upstreamUrl: upstream.toString(), authFile,
    model: env.PI_SUPERAGENT_MODEL?.trim() || DEFAULT_MODEL,
    hindsightUrl: hindsightUrl.replace(/\/+$/, ""),
    sharedBank: env.PI_SUPERAGENT_HINDSIGHT_SHARED_BANK?.trim() || SHARED_BANK_URL_DEFAULT_BANK,
    fullAccess: env.PI_SUPERAGENT_FULL_ACCESS === "1",
    requestTimeoutMs: Number(env.PI_SUPERAGENT_ACCEPTANCE_REQUEST_TIMEOUT_MS ?? 360000),
  };
}

function createPanelClient({ origin }) {
  let cookie = "";
  let csrf = "";
  const records = [];
  const base = new URL(origin);

  async function request(method, pathname, body, options = {}) {
    const timeoutMs = options.timeoutMs ?? 30000;
    const headers = { origin: base.origin, "x-superagent-protocol": PROTOCOL_VERSION };
    if (cookie) headers.cookie = cookie;
    const hasBody = method !== "GET" && method !== "HEAD";
    if (hasBody) {
      headers["content-type"] = "application/json";
      if (csrf) headers["x-csrf-token"] = csrf;
    }
    const started = Date.now();
    const response = await fetch(new URL(pathname, base).toString(), {
      method, headers,
      ...(hasBody ? { body: JSON.stringify(body ?? {}) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = Date.now() - started;
    const text = await response.text();
    let json = null;
    if (text) { try { json = JSON.parse(text); } catch { /* non-JSON error page */ } }
    records.push({ method, path: pathname, status: response.status, ms });
    return { status: response.status, ok: response.ok, body: json, text, ms };
  }

  async function login(secret) {
    let response;
    try {
      response = await fetch(new URL("/api/auth/login", base).toString(), {
        method: "POST",
        headers: { origin: base.origin, "content-type": "application/json" },
        body: JSON.stringify({ secret }),
        signal: AbortSignal.timeout(30000),
      });
    } catch (error) {
      throw new Error(`AUTH_FAILURE: cannot reach the Panel at ${base.origin} (${redact(error.message)}). Fail closed.`);
    }
    records.push({ method: "POST", path: "/api/auth/login", status: response.status });
    if (response.status !== 200) throw new Error(`AUTH_FAILURE: login returned HTTP ${response.status}.`);
    const json = await response.json().catch(() => null);
    if (!json?.csrf) throw new Error("AUTH_FAILURE: login returned no CSRF token.");
    const setCookies = typeof response.headers.getSetCookie === "function" ? response.headers.getSetCookie() : [];
    const entry = setCookies.find((value) => value.startsWith("pi_superagent_session="));
    if (!entry) throw new Error("AUTH_FAILURE: login set no session cookie.");
    cookie = entry.split(";")[0].trim();
    csrf = json.csrf;
    return json;
  }

  return { request, login, records };
}

async function probeUpstream({ upstreamUrl, model, apiKey }) {
  const started = Date.now();
  let response;
  try {
    response = await fetch(upstreamUrl, {
      method: "POST",
      headers: { authorization: `Bearer ${apiKey}`, "content-type": "application/json", accept: "text/event-stream" },
      body: JSON.stringify({
        model, stream: true, stream_options: { include_usage: true }, max_tokens: 8,
        messages: [{ role: "user", content: "Reply with the single word: pong" }],
      }),
      signal: AbortSignal.timeout(120000),
    });
  } catch (error) {
    return { ok: false, httpStatus: 0, modelRequested: model, latencyMs: Date.now() - started, errorCode: redact(error.message).slice(0, 200) };
  }
  const latencyMs = Date.now() - started;
  const contentType = response.headers.get("content-type") ?? "";
  const text = await response.text().catch(() => "");
  let finishReason = null;
  let usage = null;
  let hadContent = false;
  if (contentType.includes("application/json")) {
    try {
      const value = JSON.parse(text);
      const choice = value?.choices?.[0];
      finishReason = choice?.finish_reason ?? null;
      if (choice?.message?.content) hadContent = true;
      if (value?.usage) usage = pickUsage(value.usage);
    } catch { /* leave nulls */ }
  } else {
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const data = line.slice(5).trim();
      if (!data || data === "[DONE]") continue;
      try {
        const event = JSON.parse(data);
        const choice = event?.choices?.[0];
        if (choice?.finish_reason) finishReason = choice.finish_reason;
        if (choice?.delta?.content || choice?.message?.content) hadContent = true;
        if (event?.usage) usage = pickUsage(event.usage);
      } catch { /* ignore malformed frame */ }
    }
  }
  return {
    ok: response.ok && (hadContent || usage !== null),
    httpStatus: response.status,
    modelRequested: model,
    contentType,
    latencyMs,
    finishReason,
    usage,
    streamed: !contentType.includes("application/json"),
    hadContent,
    errorBodyHead: response.ok ? null : redact(text).slice(0, 200),
  };
}

function pickUsage(value) {
  return {
    promptTokens: Number(value?.prompt_tokens ?? 0),
    completionTokens: Number(value?.completion_tokens ?? 0),
    totalTokens: Number(value?.total_tokens ?? 0),
  };
}

function sha256(buffer) { return createHash("sha256").update(buffer).digest("hex"); }

function findFixtureMetadata(bootstrapFile) {
  const beside = path.join(path.dirname(path.dirname(path.dirname(bootstrapFile))), "fixture.json");
  if (existsSync(beside)) {
    try { return { path: beside, metadata: JSON.parse(readFileSync(beside, "utf8")) }; } catch { /* fall through */ }
  }
  const pointer = path.join(root, ".real-panel-fixture-current");
  if (existsSync(pointer)) {
    const fixture = readFileSync(pointer, "utf8").trim();
    const candidate = path.join(fixture, "fixture.json");
    if (existsSync(candidate)) {
      try { return { path: candidate, metadata: JSON.parse(readFileSync(candidate, "utf8")) }; } catch { /* fall through */ }
    }
  }
  return null;
}

function gitValue(args) {
  try { return execFileSync("git", ["-C", root, ...args], { encoding: "utf8" }).trim(); } catch { return null; }
}

function nowRunId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function ensureDir(dir) { mkdirSync(dir, { recursive: true }); }

function writeJson(dir, name, value) {
  writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
}

function redactObject(value) {
  if (value === null || typeof value !== "object") return typeof value === "string" ? redact(value) : value;
  if (Array.isArray(value)) return value.map(redactObject);
  const result = {};
  for (const [key, nested] of Object.entries(value)) {
    if (/secret|key|token|credential|password/i.test(key)) { result[key] = "[redacted]"; continue; }
    result[key] = redactObject(nested);
  }
  return result;
}

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

function renderChecksMarkdown({ runId, env, counts, checks, status }) {
  const rows = checks.map((check) => `| ${check.group} | ${check.id} | ${check.status} | ${escapeCell(check.title)} | ${escapeCell(check.detail)} |`).join("\n");
  return `# 助理编排验收运行 ${runId}

- 状态：${status}
- 面板：${env.panelUrl}
- 模型：${env.model}
- shared bank：${env.sharedBank}
- 统计：PASS ${counts.PASS} / FAIL ${counts.FAIL} / NOT_RUN ${counts.NOT_RUN}

> NOT_RUN 不是 PASS。只有在本机上通过真实链路观察到的子项才记为 PASS。
> 本目录不含任何凭据：密钥与启动口令从不写入，网络记录只保留方法、路径、状态与耗时。

| 组 | 检查 | 结果 | 说明 | 详情 |
| --- | --- | --- | --- | --- |
${rows}
`;
}

function sealEvidence(dir, payload, { env, runId, status, checks, fixture }) {
  const counts = { PASS: 0, FAIL: 0, NOT_RUN: 0 };
  for (const check of checks) counts[check.status] = (counts[check.status] ?? 0) + 1;
  writeJson(dir, "checks.json", {
    runId, generatedAt: new Date().toISOString(), status, panelUrl: env.panelUrl,
    model: env.model, sharedBank: env.sharedBank,
    gitHead: gitValue(["rev-parse", "HEAD"]), gitBranch: gitValue(["rev-parse", "--abbrev-ref", "HEAD"]),
    counts, checks, ...payload,
  });
  writeFileSync(path.join(dir, "checks.md"), renderChecksMarkdown({ runId, env, counts, checks, status }), "utf8");
  const files = readdirSync(dir).filter((name) => name !== "SHA256SUMS.txt").sort();
  const lines = files.map((name) => {
    const full = path.join(dir, name);
    if (!statSync(full).isFile()) return null;
    return `${sha256(readFileSync(full))}  ${name}`;
  }).filter(Boolean);
  writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");
  return { counts, fixture };
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  process.stdout.write(helpText());
  process.exit(0);
}
const preflightOnly = argv.includes("--preflight");

try {
  await main();
} catch (error) {
  const message = redact(error instanceof Error ? error.message : String(error));
  process.stderr.write(`${JSON.stringify({ status: preflightOnly ? "PREFLIGHT_FAILED" : "RUN_FAILED", error: message })}\n`);
  process.exitCode = 1;
}

async function main() {
  const env = loadEnvironment();
  const client = createPanelClient(env);
  await client.login(env.bootstrap);
  const health = await client.request("GET", "/api/health");
  if (!health.ok) throw new Error(`Panel health check failed: HTTP ${health.status}.`);
  const settings = await client.request("GET", "/api/settings");
  if (!settings.ok) throw new Error(`Panel settings read failed: HTTP ${settings.status}.`);
  const projects = settings.body?.projects ?? [];
  if (!projects.length) throw new Error("Panel reports no registered project; fixture is not ready.");
  const probe = await probeUpstream({ upstreamUrl: env.upstreamUrl, model: env.model, apiKey: secrets.apiKey });

  if (preflightOnly) {
    if (probe.httpStatus === 401 || probe.httpStatus === 403) {
      throw new Error(`Upstream rejected the credential (HTTP ${probe.httpStatus}); fail closed.`);
    }
    if (!probe.ok) throw new Error(`Upstream probe failed (HTTP ${probe.httpStatus}); fail closed.`);
    process.stdout.write(`${JSON.stringify({
      status: "PREFLIGHT_OK",
      panelUrl: env.panelUrl,
      projects: projects.map((project) => project.id),
      assistantFlag: settings.body?.features?.assistant ?? null,
      assistantOrchestratorFlag: settings.body?.features?.assistantOrchestrator ?? null,
      upstream: { httpStatus: probe.httpStatus, model: env.model, latencyMs: probe.latencyMs, usage: probe.usage },
    }, null, 2)}\n`);
    return;
  }

  const runId = nowRunId();
  const evidenceBase = process.env.PI_SUPERAGENT_ORCHESTRATOR_EVIDENCE_DIR?.trim()
    ? path.resolve(process.env.PI_SUPERAGENT_ORCHESTRATOR_EVIDENCE_DIR)
    : path.join(root, "verification", "reports", "evidence", "assistant-orchestrator");
  const dir = path.join(evidenceBase, runId);
  ensureDir(dir);
  const fixture = findFixtureMetadata(env.bootstrapFile);
  writeJson(dir, "candidate.json", {
    runId, generatedAt: new Date().toISOString(), panelUrl: env.panelUrl,
    gitHead: gitValue(["rev-parse", "HEAD"]), gitBranch: gitValue(["rev-parse", "--abbrev-ref", "HEAD"]),
    node: process.version, platform: `${process.platform}/${process.arch}`, model: env.model,
    sharedBank: env.sharedBank, fullAccessMode: env.fullAccess,
    projects: projects.map((project) => project.id),
  });
  writeJson(dir, "upstream-probe.json", probe);
  writeJson(dir, "fixture.json", fixture
    ? { source: "fixture.json", path: fixture.path, metadata: redactObject(fixture.metadata) }
    : { source: "unavailable", note: "No fixture.json found beside the bootstrap file or via .real-panel-fixture-current." });

  // Blocked upstream: record evidence honestly as NOT_RUN and stop before any mutation.
  if (!probe.ok || probe.httpStatus === 401 || probe.httpStatus === 403) {
    const reason = probe.httpStatus === 401 || probe.httpStatus === 403
      ? `Upstream rejected the credential (HTTP ${probe.httpStatus}); the real model is required and no substitute is allowed.`
      : `Upstream probe failed (HTTP ${probe.httpStatus || "network"}); the real model is required and no substitute is allowed.`;
    const titles = [
      ["plan-create", "/plan returns one ACTIVE plan with the requested dependent steps"],
      ["step-1-only", "only step 1 is dispatched; later steps wait as PENDING with no Ticket"],
      ["manual-approval", "in manual mode step 1 waits for a human approve; no mandate/auto-start"],
      ["delivery-order", "step 2 is dispatched only after step 1 is DELIVERED; plan completes"],
      ["cancel-plan", "cancelling a plan skips undispatched steps and leaves in-flight Tickets"],
      ["stats-consistent", "/api/assistant/stats agrees with the Tickets and plans observed above"],
      ["shared-bank", "/api/memory/health reports the shared bank; the conclusion unit is tagged"],
      ["full-access-cap", "full-access auto-start is capped at three starts per epoch"],
      ["browser-chip", "clicking a plan ticket chip opens the same Ticket detail"],
    ];
    const checks = titles.map(([id, title]) => ({ group: "S71", id, title, status: "NOT_RUN", detail: reason }));
    const sealed = sealEvidence(dir, { blocked: { reason, upstream: probe } }, { env, runId, status: "NOT_RUN_BLOCKED", checks, fixture });
    const digest = sha256(readFileSync(path.join(dir, "checks.json")));
    process.stdout.write(`${JSON.stringify({
      status: "ASSISTANT_ORCHESTRATOR_ACCEPTANCE=NOT_RUN_BLOCKED",
      runId, evidenceDir: dir, model: env.model, blockedReason: reason,
      counts: sealed.counts, checks: checks.map((check) => ({ id: check.id, status: check.status })),
      sha256: digest,
    }, null, 2)}\n`);
    return;
  }

  await realRun(env, client, { runId, dir, projects, fixture });
}

async function realRun(env, client, { runId, dir, projects, fixture }) {
  const checks = [];
  const addCheck = (id, title, status, detail) => checks.push({ group: "S71", id, title, status, detail: redact(detail ?? "") });
  const addNotRun = (id, title, reason) => addCheck(id, title, "NOT_RUN", reason);
  async function runCheck(id, title, fn) {
    try { const detail = await fn(); addCheck(id, title, "PASS", detail); return true; }
    catch (error) { addCheck(id, title, "FAIL", error instanceof Error ? error.message : String(error)); return false; }
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  async function waitFor(description, fn, { timeoutMs = env.requestTimeoutMs, intervalMs = 1000 } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last;
    while (Date.now() < deadline) {
      last = await fn();
      if (last.ok) return last.value;
      await sleep(intervalMs);
    }
    throw new Error(`Timed out waiting for ${description}: ${last?.detail ?? "no observation"}.`);
  }

  const projectId = projects[0].id;
  const settings = await client.request("GET", "/api/settings");
  const initialFlags = {
    assistant: settings.body?.features?.assistant === true,
    assistantOrchestrator: settings.body?.features?.assistantOrchestrator === true,
    hindsight: settings.body?.features?.hindsight === true,
  };
  let flagsTouched = false;
  const setFlag = async (name, enabled) => {
    flagsTouched = true;
    const response = await client.request("POST", `/api/features/${name}`, { enabled });
    if (!response.ok) throw new Error(`Setting ${name} flag failed: HTTP ${response.status} ${response.body?.message ?? ""}`);
  };
  const browserNet = [];
  let browser = null;
  try {
    await setFlag("assistant", true);
    await setFlag("assistantOrchestrator", true);
    await setFlag("hindsight", true);
    // The isolated fixture starts at the production 100k-token daily system budget. This run makes
    // real assistant/Router calls, and each Router proposal reserves the 16,384-token floor, so four
    // concurrent plan-step proposals can hit the ceiling and fail before reaching the behaviour under
    // test. Raise only this fixture's budget (the budget logic itself is covered by its own tests).
    const budget = await client.request("POST", "/api/system-budget", {
      dailyLimit: 5_000_000, weeklyLimit: 10_000_000, backpressureLimit: 10000, batchSize: 20,
    });
    if (!budget.ok) throw new Error(`Raising the fixture system budget failed: HTTP ${budget.status} ${budget.body?.message ?? ""}`);

    const opened = await client.request("POST", "/api/assistant/sessions", { scope: "global" });
    if (!opened.ok) throw new Error(`Opening assistant session failed: HTTP ${opened.status} ${opened.body?.message ?? ""}`);
    const sessionId = opened.body.session.id;

    const planByTitle = async (titleFragment) => {
      const response = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
      if (!response.ok) throw new Error(`Listing plans failed: HTTP ${response.status} ${response.body?.message ?? ""}`);
      const plans = response.body?.plans ?? [];
      return plans.find((plan) => plan.actor === "Administrator" && (!titleFragment || String(plan.title).includes(titleFragment)));
    };
    const planDetail = async (planId) => {
      const response = await client.request("GET", `/api/assistant/plans/${encodeURIComponent(planId)}`);
      if (!response.ok) throw new Error(`Reading plan failed: HTTP ${response.status} ${response.body?.message ?? ""}`);
      return response.body;
    };
    const askPlan = async (goal) => {
      const reply = await client.request("POST", `/api/assistant/sessions/${encodeURIComponent(sessionId)}/messages`,
        { content: `/plan ${projectId} ${goal}` }, { timeoutMs: 600000 });
      if (!reply.ok) throw new Error(`/plan message failed: HTTP ${reply.status} ${reply.body?.message ?? ""}`);
      if (reply.body?.reply?.kind !== "text") throw new Error(`/plan reply was not text: ${reply.body?.reply?.content ?? reply.body?.message ?? ""}`);
      return reply.body.reply;
    };
    // The Router generates a Ticket's proposal asynchronously; wait for it instead of racing the first read.
    const waitForProposal = async (ticketId) => waitFor("the Ticket proposal", async () => {
      const response = await client.request("GET", `/api/tasks/${encodeURIComponent(ticketId)}`);
      if (!response.ok) return { ok: false, detail: `HTTP ${response.status}` };
      const ticket = response.body?.ticket;
      return ticket?.proposal ? { ok: true, value: ticket } : { ok: false, detail: `state=${ticket?.state ?? "unknown"} no proposal yet` };
    }, { timeoutMs: 180000 });

    // A worker may stop on a one-time ask-card to run the project's test command. In the manual lane the
    // operator approves those ask-cards in the Panel, so the driver does the same for the plan's Tickets.
    const approvePendingActionsFor = async (ticketIds) => {
      const listed = await client.request("GET", "/api/pending-actions");
      if (!listed.ok) return 0;
      const pending = (listed.body?.actions ?? []).filter((action) => action.state === "PENDING" && ticketIds.includes(action.ticketId));
      for (const action of pending) {
        await client.request("POST", `/api/pending-actions/${encodeURIComponent(action.id)}`, { decision: "APPROVED", remember: false }, { timeoutMs: 60000 });
      }
      return pending.length;
    };
    let primaryPlan = null;
    await runCheck("plan-create", "/plan returns one ACTIVE plan with the requested dependent steps", async () => {
      const before = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
      const known = new Set((before.body?.plans ?? []).map((plan) => plan.id));
      await askPlan("Add and export function add(a, b) that returns a + b in src/calc.js, then verify it with the node-test command. Split into exactly two steps: implement (no dependency) and verify (depends on implement).");
      primaryPlan = await waitFor("the new plan to appear", async () => {
        const plan = await planByTitle();
        if (!plan || known.has(plan.id)) return { ok: false, detail: "no new plan yet" };
        const detail = await planDetail(plan.id);
        return detail.steps.length === 2 ? { ok: true, value: detail } : { ok: false, detail: `steps=${detail.steps.length}` };
      });
      if (primaryPlan.plan.status !== "ACTIVE") throw new Error(`Plan status is ${primaryPlan.plan.status}.`);
      if (!primaryPlan.steps[0].title || !primaryPlan.steps[1].title) throw new Error("Step titles missing.");
      return `plan=${primaryPlan.plan.id} steps=${primaryPlan.steps.map((step) => `${step.stepKey}:${step.status}`).join(",")}`;
    });
    if (!primaryPlan) throw new Error("No primary plan; later S71 checks cannot run.");

    await runCheck("step-1-only", "only step 1 is dispatched; later steps wait as PENDING with no Ticket", async () => {
      const settled = await waitFor("step 1 to await approval", async () => {
        const detail = await planDetail(primaryPlan.plan.id);
        const first = detail.steps[0];
        return first?.status === "AWAITING_APPROVAL" && first.ticketId ? { ok: true, value: detail } : { ok: false, detail: `step1=${first?.status}` };
      });
      const second = settled.steps[1];
      if (second.ticketId !== null || second.status !== "PENDING") throw new Error(`step 2 must stay PENDING without a Ticket (status=${second.status} ticket=${second.ticketId}).`);
      return `step1-ticket=${settled.steps[0].ticketId} step2=${second.status}`;
    });

    await runCheck("manual-approval", "in manual mode step 1 waits for a human approve; no mandate/auto-start", async () => {
      const detail = await planDetail(primaryPlan.plan.id);
      const ticketId = detail.steps[0].ticketId;
      const taskResponse = await client.request("GET", `/api/tasks/${encodeURIComponent(ticketId)}`);
      if (!taskResponse.ok) throw new Error(`Reading ticket failed: HTTP ${taskResponse.status}.`);
      const ticket = taskResponse.body.ticket;
      if (!["DRAFT", "AWAITING_CONFIRMATION"].includes(ticket.state)) throw new Error(`Ticket state ${ticket.state}; expected waiting for a human.`);
      if (ticket.contractHash) throw new Error("Ticket has a contract before human approval.");
      const grant = await client.request("GET", "/api/full-access");
      const current = (grant.body?.grants ?? []).find((item) => item.projectId === projectId);
      if (current?.enabled) throw new Error("Full-access grant is enabled; manual-mode approval is not being tested.");
      return `ticket=${ticketId} state=${ticket.state} contractHash=null`;
    });

    // Approve step 1 and watch delivery advance step 2.
    let step2TicketId = null;
    await runCheck("delivery-order", "step 2 is dispatched only after step 1 is DELIVERED; plan completes", async () => {
      const detail = await planDetail(primaryPlan.plan.id);
      const ticket1 = detail.steps[0].ticketId;
      const ticket1Snapshot = await waitForProposal(ticket1);
      const proposal = ticket1Snapshot.proposal;
      if (!proposal) throw new Error("Ticket has no proposal to approve.");
      const approved = await client.request("POST", `/api/tasks/${encodeURIComponent(ticket1)}/approve`, proposal, { timeoutMs: 60000 });
      if (!approved.ok) throw new Error(`Approving step 1 failed: HTTP ${approved.status} ${approved.body?.message ?? ""}`);
      const afterApproval = await planDetail(primaryPlan.plan.id);
      if (afterApproval.steps[1].ticketId !== null) throw new Error("step 2 was dispatched before step 1 was delivered.");
      const firstDelivered = await waitFor("step 1 to be DELIVERED and step 2 dispatched", async () => {
        await approvePendingActionsFor([ticket1]);
        const current = await planDetail(primaryPlan.plan.id);
        if (current.steps[0].status === "FAILED") return { ok: false, detail: "step 1 FAILED" };
        if (current.steps[0].status !== "SUCCEEDED") return { ok: false, detail: `step1=${current.steps[0].status}` };
        if (!current.steps[1].ticketId || current.steps[1].status !== "AWAITING_APPROVAL") return { ok: false, detail: `step2=${current.steps[1].status}` };
        return { ok: true, value: current };
      });
      step2TicketId = firstDelivered.steps[1].ticketId;
      if (step2TicketId === ticket1) throw new Error("step 2 received the same Ticket as step 1.");
      const ticket2Snapshot = await waitForProposal(step2TicketId);
      const proposal2 = ticket2Snapshot.proposal;
      if (!proposal2) throw new Error("Step 2 ticket has no proposal.");
      const approved2 = await client.request("POST", `/api/tasks/${encodeURIComponent(step2TicketId)}/approve`, proposal2, { timeoutMs: 60000 });
      if (!approved2.ok) throw new Error(`Approving step 2 failed: HTTP ${approved2.status} ${approved2.body?.message ?? ""}`);
      const completed = await waitFor("the plan to COMPLETE", async () => {
        await approvePendingActionsFor([step2TicketId]);
        const current = await planDetail(primaryPlan.plan.id);
        if (current.plan.status === "FAILED") return { ok: false, detail: "plan FAILED" };
        return current.plan.status === "COMPLETED" ? { ok: true, value: current } : { ok: false, detail: `plan=${current.plan.status} step2=${current.steps[1].status}` };
      }, { timeoutMs: env.requestTimeoutMs * 2 });
      const eventTypes = completed.events.map((event) => event.type);
      for (const expected of ["plan_created", "step_dispatched", "plan_completed"]) {
        if (!eventTypes.includes(expected)) throw new Error(`Missing plan event ${expected}.`);
      }
      const lastEvent = eventTypes.at(-1);
      const completedThenRetained = lastEvent === "shared_memory_retained" && eventTypes.at(-2) === "plan_completed";
      if (lastEvent !== "plan_completed" && !completedThenRetained) throw new Error(`Last plan event is ${lastEvent}.`);
      return `ticket1=${ticket1} ticket2=${step2TicketId} plan=COMPLETED events=${eventTypes.length}`;
    });

    await runCheck("cancel-plan", "cancelling a plan skips undispatched steps and leaves in-flight Tickets", async () => {
      const before = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
      const known = new Set((before.body?.plans ?? []).map((plan) => plan.id));
      await askPlan("Refactor the helper in src/calc.js with a two-step plan: implement then verify.");
      const secondPlan = await waitFor("the cancellation candidate plan", async () => {
        const listed = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
        const plan = (listed.body?.plans ?? []).find((item) => !known.has(item.id));
        if (!plan) return { ok: false, detail: "no new plan yet" };
        const detail = await planDetail(plan.id);
        return detail.steps[0]?.ticketId && detail.steps[0].status === "AWAITING_APPROVAL" ? { ok: true, value: detail } : { ok: false, detail: `step1=${detail.steps[0]?.status}` };
      });
      const inflightTicket = secondPlan.steps[0].ticketId;
      const cancelled = await client.request("POST", `/api/assistant/plans/${encodeURIComponent(secondPlan.plan.id)}/cancel`, {});
      if (!cancelled.ok) throw new Error(`Cancelling plan failed: HTTP ${cancelled.status} ${cancelled.body?.message ?? ""}`);
      if (cancelled.body?.plan?.status !== "CANCELLED") throw new Error(`Plan status after cancel is ${cancelled.body?.plan?.status}.`);
      const steps = cancelled.body?.steps ?? [];
      if (steps[0].ticketId !== inflightTicket || steps[0].status === "SKIPPED") throw new Error("In-flight step 1 was skipped or unlinked.");
      if (steps.slice(1).some((step) => step.status !== "SKIPPED")) throw new Error("Undispatched steps were not skipped.");
      const ticketAfter = await client.request("GET", `/api/tasks/${encodeURIComponent(inflightTicket)}`);
      if (!ticketAfter.ok) throw new Error("In-flight Ticket disappeared after plan cancellation.");
      return `plan=${secondPlan.plan.id} skipped=${cancelled.body?.skippedSteps} inflightTicket=${inflightTicket} state=${ticketAfter.body.ticket.state}`;
    });

    await runCheck("stats-consistent", "/api/assistant/stats agrees with the Tickets and plans observed above", async () => {
      const stats = await client.request("GET", `/api/assistant/stats?projectId=${encodeURIComponent(projectId)}`);
      if (!stats.ok) throw new Error(`Stats route failed: HTTP ${stats.status} ${stats.body?.message ?? ""}`);
      const body = stats.body.stats;
      const plans = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
      const listed = plans.body?.plans ?? [];
      if (body.plans.total !== listed.length) throw new Error(`Stats plans.total=${body.plans.total} != listed=${listed.length}.`);
      const stepTicketIds = new Set(listed.flatMap((plan) => (plan.steps ?? []).map((step) => step.ticketId)).filter(Boolean));
      for (const ticketId of stepTicketIds) {
        if (!body.tickets.byState) throw new Error("Stats returned no tickets.byState.");
        const task = await client.request("GET", `/api/tasks/${encodeURIComponent(ticketId)}`);
        if (!task.ok) throw new Error(`Ticket ${ticketId} listed in a plan is missing.`);
      }
      if (body.assistant.callsToday < 1) throw new Error("Stats report no assistant model calls.");
      return `plans=${body.plans.total} active=${body.plans.active} completed=${body.plans.completed} cancelled=${body.plans.cancelled} tickets=${body.tickets.total} assistantCallsToday=${body.assistant.callsToday}`;
    });

    await runCheck("shared-bank", "/api/memory/health reports the shared bank; the conclusion unit is tagged", async () => {
      const health = await client.request("GET", "/api/memory/health");
      if (!health.ok) throw new Error(`Memory health failed: HTTP ${health.status}.`);
      const shared = health.body?.shared;
      if (shared?.provider !== "hindsight-shared") throw new Error(`Shared provider is ${shared?.provider}.`);
      if (shared?.available !== true) throw new Error(`Shared provider unavailable: ${shared?.reason ?? "no reason"}.`);
      if (!env.hindsightUrl) {
        throw new Error("PI_SUPERAGENT_HINDSIGHT_URL is not set; cannot read back the shared bank units.");
      }
      const docId = `pi-superagent-${projectId}-assistant-plan-conclusion-${primaryPlan.plan.id}`;
      const listed = await fetch(`${env.hindsightUrl}/v1/default/banks/${encodeURIComponent(env.sharedBank)}/memories/list?document_id=${encodeURIComponent(docId)}&limit=20`, { signal: AbortSignal.timeout(30000) });
      const body = listed.ok ? await listed.json() : null;
      const items = Array.isArray(body?.items) ? body.items : [];
      const tagged = items.filter((item) => Array.isArray(item?.tags) && item.tags.includes(projectId) && item.tags.includes("assistant")).length;
      if (items.length === 0 || tagged !== items.length) throw new Error(`Conclusion document ${docId} items=${items.length} tagged=${tagged}.`);
      return `provider=${shared.provider} bank=${env.sharedBank} conclusionItems=${items.length} tagged=${tagged}`;
    });

    if (env.fullAccess) {
      await runCheck("full-access-cap", "full-access auto-start is capped at three starts per epoch", async () => {
        const grant = await client.request("POST", `/api/full-access/${encodeURIComponent(projectId)}`, { enabled: true, secret: env.bootstrap });
        if (!grant.ok) throw new Error(`Enabling full access failed: HTTP ${grant.status} ${grant.body?.message ?? ""}`);
        const before = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
        const known = new Set((before.body?.plans ?? []).map((plan) => plan.id));
        await askPlan("Create a plan with exactly four independent steps (no dependencies) that each add a trivial comment to a different function in src/calc.js.");
        const fourPlan = await waitFor("the four-step plan to dispatch all tickets", async () => {
          const listed = await client.request("GET", `/api/assistant/plans?projectId=${encodeURIComponent(projectId)}`);
          const plan = (listed.body?.plans ?? []).find((item) => !known.has(item.id));
          if (!plan) return { ok: false, detail: "no new plan yet" };
          const detail = await planDetail(plan.id);
          const withTickets = detail.steps.filter((step) => step.ticketId);
          return withTickets.length === detail.steps.length ? { ok: true, value: detail } : { ok: false, detail: `tickets=${withTickets.length}/${detail.steps.length}` };
        }, { timeoutMs: 180000 });
        const settled = await waitFor("three auto-started tickets", async () => {
          const current = await client.request("GET", "/api/full-access");
          const active = (current.body?.grants ?? []).find((item) => item.projectId === projectId);
          return (active?.autoStartCount ?? 0) >= 3 ? { ok: true, value: active } : { ok: false, detail: `autoStartCount=${active?.autoStartCount ?? 0}` };
        }, { timeoutMs: 120000 });
        const states = [];
        for (const step of fourPlan.steps) {
          const task = await client.request("GET", `/api/tasks/${encodeURIComponent(step.ticketId)}`);
          states.push(task.body?.ticket?.state);
        }
        const autoStarted = states.filter((state) => state !== "AWAITING_CONFIRMATION" && state !== "DRAFT").length;
        if (autoStarted !== 3) throw new Error(`Expected 3 auto-started tickets, observed ${autoStarted}: ${states.join(",")}.`);
        if (settled.autoStartCount !== 3) throw new Error(`autoStartCount=${settled.autoStartCount}.`);
        return `tickets=${fourPlan.steps.length} autoStarted=${autoStarted} states=${states.join(",")} autoStartCount=${settled.autoStartCount}`;
      });
    } else {
      addNotRun("full-access-cap", "full-access auto-start is capped at three starts per epoch", "NOT_RUN: fixture was not started with PI_SUPERAGENT_FULL_ACCESS=1.");
    }

    await runCheck("browser-chip", "clicking a plan ticket chip opens the same Ticket detail", async () => {
      const detail = await planDetail(primaryPlan.plan.id);
      const ticketId = detail.steps[0].ticketId;
      browser = await chromium.launch({ headless: true, executablePath: process.env.PI_SUPERAGENT_CHROME_PATH || undefined });
      const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
      page.on("response", (response) => {
        try {
          const url = new URL(response.url());
          if (url.origin === env.origin) browserNet.push({ method: response.request().method(), path: url.pathname, status: response.status() });
        } catch { /* ignore */ }
      });
      await page.goto(env.panelUrl, { waitUntil: "networkidle" });
      await page.getByLabel("管理口令").fill(env.bootstrap);
      await page.getByRole("button", { name: "登录", exact: true }).click();
      // The Panel lands on 哆啦A屁 now; the assistant page opens directly after login.
      await page.getByRole("heading", { name: "哆啦A屁" }).waitFor({ timeout: 20000 });
      await page.getByRole("button", { name: "哆啦A屁", exact: true }).click();
      await page.getByText(primaryPlan.plan.id).first().waitFor({ timeout: 15000 });
      const chip = page.locator(`.ticket-chip:has-text("${ticketId}")`).first();
      await chip.click();
      await page.getByText(ticketId).first().waitFor({ timeout: 15000 });
      await page.screenshot({ path: path.join(dir, "desktop-plan-chip.png"), fullPage: true });
      return `plan=${primaryPlan.plan.id} chipTicket=${ticketId} opened=true`;
    });
  } catch (error) {
    addCheck("run", "driver run completed without an unexpected error", "FAIL", error instanceof Error ? error.message : String(error));
  } finally {
    if (browser) { try { await browser.close(); } catch { /* already closed */ } }
    if (flagsTouched && process.env.PI_SUPERAGENT_ACCEPTANCE_KEEP_FLAG !== "1") {
      try {
        await setFlag("assistant", initialFlags.assistant);
        await setFlag("assistantOrchestrator", initialFlags.assistantOrchestrator);
        await setFlag("hindsight", initialFlags.hindsight);
      } catch { /* best effort; recorded in evidence below */ }
    }
  }

  writeJson(dir, "network.json", {
    note: "Redacted metadata only: method, path, status, duration. Request/response bodies, headers, cookies and tokens are never recorded.",
    browser: browserNet,
    api: client.records,
  });
  const sealed = sealEvidence(dir, {}, { env, runId, status: checks.some((check) => check.status === "FAIL") ? "RUN_HAS_FAILURES" : "RUN_COMPLETE", checks, fixture });
  const digest = sha256(readFileSync(path.join(dir, "checks.json")));
  process.stdout.write(`${JSON.stringify({
    status: checks.some((check) => check.status === "FAIL") ? "ASSISTANT_ORCHESTRATOR_ACCEPTANCE_HAS_FAILURES" : "ASSISTANT_ORCHESTRATOR_ACCEPTANCE_COMPLETE",
    runId, evidenceDir: dir, model: env.model, counts: sealed.counts,
    checks: checks.map((check) => ({ id: check.id, status: check.status })), sha256: digest,
  }, null, 2)}\n`);
  if (checks.some((check) => check.status === "FAIL")) process.exitCode = 1;
}
