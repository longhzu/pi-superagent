#!/usr/bin/env node
// Assistant ("哆啦A屁") P0/P1 acceptance driver: S65-S68.
//
// What this is: a real, full-link acceptance run against an already-running isolated
// Panel fixture (start it with scripts/start-real-panel-fixture.mjs). It drives the real
// Fastify panel, the real assistant service, the real broker and the real upstream model;
// nothing is simulated. It never approves work, never writes business files, and never
// logs or writes the upstream credential.
//
// Modes:
//   node scripts/assistant-acceptance.mjs --help
//   node scripts/assistant-acceptance.mjs --preflight      # env + auth + upstream, no mutations
//   node scripts/assistant-acceptance.mjs                  # full run, writes evidence
//
// Required environment (real run / preflight):
//   PI_SUPERAGENT_PANEL_URL            e.g. http://127.0.0.1:4333 (must be 127.0.0.1:port)
//   PI_SUPERAGENT_BOOTSTRAP_FILE       path to .../var/control/panel/bootstrap.secret
//   PI_SUPERAGENT_UPSTREAM_URL         full .../v1/chat/completions URL
//   PI_SUPERAGENT_ACCEPTANCE_AUTH_FILE private JSON {"upstream":{"type":"api_key","key":"..."}}
//
// Optional:
//   PI_SUPERAGENT_MODEL                         upstream model id (default deepseek-v4.1-flash)
//   PI_SUPERAGENT_CHROME_PATH                   Chromium executable override
//   PI_SUPERAGENT_ACCEPTANCE_REQUEST_TIMEOUT_MS model-call HTTP timeout (default 360000)
//   PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR       evidence base dir override
//   PI_SUPERAGENT_ACCEPTANCE_KEEP_FLAG=1        do not restore the initial assistant flag
//
// Honesty rules baked in:
//   * NOT_RUN is never reported as PASS. Budget-exhaustion, truncation and router-fuse
//     subchecks are NOT_RUN unless they can be demonstrated without corrupting the shared
//     budget or the running system.
//   * A check is PASS only when observed on the wire; otherwise FAIL or NOT_RUN.
//   * The credential key and the bootstrap secret are never written to disk or stdout;
//     every string that reaches evidence passes through redact().

import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const PROTOCOL_VERSION = "0.2";
const DEFAULT_MODEL = "deepseek-v4.1-flash";

// In-memory secrets. Never serialized. Populated in loadEnvironment().
const secrets = { bootstrap: "", apiKey: "" };
function redact(value) {
  let text = typeof value === "string" ? value : String(value);
  for (const secret of [secrets.bootstrap, secrets.apiKey]) {
    if (secret && secret.length >= 4) text = text.split(secret).join("***REDACTED***");
  }
  return text;
}

function helpText() {
  return `Assistant acceptance driver (S65-S68)

Usage:
  node scripts/assistant-acceptance.mjs --help
  node scripts/assistant-acceptance.mjs --preflight
  node scripts/assistant-acceptance.mjs            (real run; writes evidence)

The fixture must already be running: start it with
  node scripts/start-real-panel-fixture.mjs
then export PI_SUPERAGENT_PANEL_URL / PI_SUPERAGENT_BOOTSTRAP_FILE from the REAL_FIXTURE_READY line.

Environment:
  PI_SUPERAGENT_PANEL_URL            http://127.0.0.1:<panel port>
  PI_SUPERAGENT_BOOTSTRAP_FILE       <fixture>/var/control/panel/bootstrap.secret
  PI_SUPERAGENT_UPSTREAM_URL         full .../v1/chat/completions URL
  PI_SUPERAGENT_ACCEPTANCE_AUTH_FILE JSON {"upstream":{"type":"api_key","key":"..."}} (never logged)
  PI_SUPERAGENT_MODEL                upstream model (default ${DEFAULT_MODEL})
  PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR  evidence base dir override

Checks (S65-S68):
  S65 global/project session isolation; cross-project task+brief rejection.
  S65 recall trust rules ........................................ NOT_RUN (not observable here)
  S66 assistant disabled/enabled gate; brief (zero model calls); ticket chip navigation.
  S67 /task creates a ticket; replay idempotency one ticket/source event; no mandate/assignment.
  S68 natural-language <=2 model calls (observed via /api/system-usage assistant records).
  S68 budget exhaustion / truncation / router fuse ............. NOT_RUN (not safely demonstrable)

Evidence: verification/reports/evidence/assistant/<runId>/ (candidate, fixture, checks,
redacted network metadata, console, desktop+mobile screenshots, SHA256SUMS.txt).
`;
}

// Strip secrets and refuse to proceed if any required input is missing.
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

  const model = env.PI_SUPERAGENT_MODEL?.trim() || DEFAULT_MODEL;
  return {
    panelUrl: url.origin, hostHeader: url.host, origin: url.origin,
    bootstrapFile, bootstrap, upstreamUrl: upstream.toString(), authFile, model,
    requestTimeoutMs: Number(env.PI_SUPERAGENT_ACCEPTANCE_REQUEST_TIMEOUT_MS ?? 360000),
  };
}

// Minimal cookie + CSRF client for the Panel HTTP API (strict loopback Origin/Host).
function createPanelClient({ origin, hostHeader }) {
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
      // Fail closed: no session, no PASS. Never echo the secret.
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

// Direct upstream probe. Mirrors the broker's wire shape (stream + include_usage) so the
// acceptance sample exercises the same endpoint/model the panel uses. Records only
// redaction-safe metadata: status, model, latency, finish reason and usage totals.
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
  const input = Number(value.prompt_tokens ?? value.input_tokens ?? 0);
  const output = Number(value.completion_tokens ?? value.output_tokens ?? 0);
  const total = Number(value.total_tokens ?? input + output);
  return { input, output, total };
}

function sha256(buffer) { return createHash("sha256").update(buffer).digest("hex"); }

function findFixtureMetadata(bootstrapFile) {
  // Walk up from the bootstrap file looking for the fixture's fixture.json; fall back to
  // the repo's .real-panel-fixture-current pointer.
  const candidates = [];
  let cursor = path.dirname(path.resolve(bootstrapFile));
  for (let index = 0; index < 8; index += 1) {
    candidates.push(path.join(cursor, "fixture.json"));
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  const pointer = path.join(root, ".real-panel-fixture-current");
  if (existsSync(pointer)) {
    try { candidates.unshift(path.join(readFileSync(pointer, "utf8").trim(), "fixture.json")); } catch { /* ignore */ }
  }
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      try { return { path: candidate, metadata: JSON.parse(readFileSync(candidate, "utf8")) }; } catch { /* keep looking */ }
    }
  }
  return null;
}

function gitValue(args) {
  try { return execFileSync("git", args, { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); }
  catch { return null; }
}

function nowRunId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `${stamp}-${randomBytes(3).toString("hex")}`;
}

function ensureDir(dir) { mkdirSync(dir, { recursive: true }); }

// ---------- main ----------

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

  if (preflightOnly) {
    const client = createPanelClient(env);
    await client.login(env.bootstrap); // fail closed on auth errors
    const health = await client.request("GET", "/api/health");
    if (!health.ok) throw new Error(`Panel health check failed: HTTP ${health.status}.`);
    const settings = await client.request("GET", "/api/settings");
    if (!settings.ok) throw new Error(`Panel settings read failed: HTTP ${settings.status}.`);
    const projects = settings.body?.projects ?? [];
    if (!projects.length) throw new Error("Panel reports no registered project; fixture is not ready.");
    const probe = await probeUpstream({ upstreamUrl: env.upstreamUrl, model: env.model, apiKey: secrets.apiKey });
    if (probe.httpStatus === 401 || probe.httpStatus === 403) {
      throw new Error(`Upstream rejected the credential (HTTP ${probe.httpStatus}); fail closed.`);
    }
    if (!probe.ok) throw new Error(`Upstream probe failed (HTTP ${probe.httpStatus}); fail closed.`);
    process.stdout.write(`${JSON.stringify({
      status: "PREFLIGHT_OK",
      panelUrl: env.panelUrl,
      protocolVersion: health.body?.protocolVersion ?? null,
      projects: projects.map((project) => project.id),
      assistantFlag: settings.body?.features?.assistant ?? null,
      upstream: { httpStatus: probe.httpStatus, model: env.model, latencyMs: probe.latencyMs, usage: probe.usage },
    }, null, 2)}\n`);
    return;
  }

  await realRun(env);
}

async function realRun(env) {
  const runId = nowRunId();
  const evidenceBase = process.env.PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR?.trim()
    ? path.resolve(process.env.PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR)
    : path.join(root, "verification", "reports", "evidence", "assistant");
  const dir = path.join(evidenceBase, runId);
  ensureDir(dir);

  const checks = [];
  const addCheck = (group, id, title, status, detail) =>
    checks.push({ group, id, title, status, detail: redact(detail ?? "") });
  const addNotRun = (group, id, title, reason) => addCheck(group, id, title, "NOT_RUN", reason);
  async function runCheck(group, id, title, fn) {
    try { const detail = await fn(); addCheck(group, id, title, "PASS", detail); return true; }
    catch (error) { addCheck(group, id, title, "FAIL", error instanceof Error ? error.message : String(error)); return false; }
  }

  const client = createPanelClient(env);
  const browserNet = [];
  const consoleRecords = [];
  const pageErrors = [];
  const screenshotFiles = [];
  let initialFlag = null;
  let flagTouched = false;
  let browser = null;

  try {
    // ---- preflight (env already validated): auth + health + upstream sample ----
    await client.login(env.bootstrap); // fail closed
    const health = await client.request("GET", "/api/health");
    if (!health.ok) throw new Error(`AUTH/HEALTH_FAILURE: panel health HTTP ${health.status}.`);
    const settings = await client.request("GET", "/api/settings");
    if (!settings.ok) throw new Error(`Panel settings read failed: HTTP ${settings.status}.`);
    const projects = settings.body?.projects ?? [];
    if (!projects.length) throw new Error("Panel reports no registered project; fixture is not ready.");
    const projectId = projects[0].id;
    initialFlag = settings.body?.features?.assistant === true;

    // candidate identity
    const fixture = findFixtureMetadata(env.bootstrapFile);
    writeJson(dir, "candidate.json", {
      runId,
      generatedAt: new Date().toISOString(),
      panelUrl: env.panelUrl,
      gitHead: gitValue(["rev-parse", "HEAD"]),
      gitBranch: gitValue(["rev-parse", "--abbrev-ref", "HEAD"]),
      node: process.version,
      platform: `${process.platform}/${process.arch}`,
      model: env.model,
      upstreamHost: (() => { try { return new URL(env.upstreamUrl).host; } catch { return null; } })(),
      assistantFlagInitial: initialFlag,
      projects: projects.map((project) => project.id),
    });
    writeJson(dir, "fixture.json", fixture
      ? { source: "fixture.json", path: fixture.path, metadata: redactObject(fixture.metadata) }
      : { source: "unavailable", note: "No fixture.json found beside the bootstrap file or via .real-panel-fixture-current." });

    if (!fixture) {
      addNotRun("ENV", "fixture-real", "Fixture reports simulated=false", "fixture.json not found beside the bootstrap file or via .real-panel-fixture-current; cannot confirm the fixture is real without faking it.");
    } else {
      await runCheck("ENV", "fixture-real", "Fixture reports simulated=false", async () => {
        if (fixture.metadata?.simulated === true) throw new Error("Fixture is simulated; the real run requires a real fixture.");
        return `fixture.json simulated=${String(fixture.metadata?.simulated)} realUpstream=${String(fixture.metadata?.realUpstream)}`;
      });
    }

    const probe = await probeUpstream({ upstreamUrl: env.upstreamUrl, model: env.model, apiKey: secrets.apiKey });
    writeJson(dir, "upstream-probe.json", probe);
    await runCheck("ENV", "upstream-probe", "Upstream /v1/chat/completions answers with the approved model", async () => {
      if (probe.httpStatus === 401 || probe.httpStatus === 403) throw new Error(`Upstream credential rejected (HTTP ${probe.httpStatus}); fail closed.`);
      if (!probe.ok) throw new Error(`Upstream probe not OK (HTTP ${probe.httpStatus}).`);
      return `HTTP ${probe.httpStatus} model=${env.model} latencyMs=${probe.latencyMs} usage=${JSON.stringify(probe.usage)}`;
    });

    // ---- S66: assistant disabled then enabled (API flag gate) ----
    const setFlag = async (enabled) => {
      flagTouched = true;
      const response = await client.request("POST", "/api/features/assistant", { enabled });
      if (!response.ok) throw new Error(`Setting assistant flag failed: HTTP ${response.status} ${response.body?.message ?? ""}`);
      return response.body?.features?.assistant === true;
    };

    await setFlag(false);
    await runCheck("S66", "assistant-disabled-api", "Assistant routes refuse while the feature is off", async () => {
      const list = await client.request("GET", "/api/assistant/sessions");
      if (list.status < 400) throw new Error(`Assistant list succeeded while disabled (HTTP ${list.status}).`);
      const message = String(list.body?.message ?? list.text ?? "");
      if (!/disabled/i.test(message)) throw new Error(`Disabled refusal did not name the feature flag: ${message.slice(0, 120)}`);
      const open = await client.request("POST", "/api/assistant/sessions", { scope: "global" });
      if (open.status < 400) throw new Error(`Assistant session opened while disabled (HTTP ${open.status}).`);
      return `GET sessions HTTP ${list.status}; POST sessions HTTP ${open.status}; message=${message.slice(0, 80)}`;
    });

    // ---- Browser: disabled UI, then enabled UI, then ticket chip navigation ----
    browser = await chromium.launch({ headless: true, executablePath: process.env.PI_SUPERAGENT_CHROME_PATH || undefined });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on("pageerror", (error) => pageErrors.push(redact(error.message).slice(0, 1000)));
    page.on("console", (message) => {
      let location = "";
      try { const raw = message.location()?.url; if (raw) location = new URL(raw).pathname; } catch { location = ""; }
      consoleRecords.push({ type: message.type(), text: redact(message.text()).slice(0, 500), location });
    });
    page.on("response", (response) => {
      try {
        const url = new URL(response.url());
        if (url.origin === env.origin) browserNet.push({ method: response.request().method(), path: url.pathname, status: response.status() });
      } catch { /* ignore */ }
    });
    const snap = async (name, fullPage = true) => {
      const file = path.join(dir, name);
      await page.screenshot({ path: file, fullPage });
      screenshotFiles.push(name);
    };

    await page.goto(env.panelUrl, { waitUntil: "networkidle" });
    await page.getByLabel("管理口令").fill(env.bootstrap);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    // The Panel now lands on 哆啦A屁 (permanent assistant home), whether the assistant flag is on or off.
    await page.getByRole("heading", { name: "哆啦A屁" }).waitFor({ timeout: 20000 });

    await page.getByRole("button", { name: "哆啦A屁", exact: true }).click();
    await runCheck("S66", "assistant-disabled-ui", "Assistant page shows the disabled notice and no chat box", async () => {
      await page.getByText("助理功能未开启", { exact: true }).waitFor({ timeout: 15000 });
      const boxes = await page.locator('textarea[placeholder*="直接输入你的问题"]').count();
      if (boxes !== 0) throw new Error(`Chat textarea rendered while disabled (count=${boxes}).`);
      await snap("desktop-assistant-disabled.png");
      return "Disabled notice visible; no chat textarea.";
    });

    await setFlag(true);
    await page.reload({ waitUntil: "networkidle" });
    await page.getByRole("heading", { name: "哆啦A屁" }).waitFor({ timeout: 20000 });
    await page.getByRole("button", { name: "哆啦A屁", exact: true }).click();
    await runCheck("S66", "assistant-enabled-ui", "Assistant page enables chat and shows the enabled tag", async () => {
      await page.getByText("助理功能已开启", { exact: false }).first().waitFor({ timeout: 15000 });
      await page.locator('textarea[placeholder*="直接输入你的问题"]').waitFor({ timeout: 15000 });
      await snap("desktop-assistant-enabled.png");
      return "Enabled tag visible; chat textarea present.";
    });

    await runCheck("S66", "assistant-mobile-layout", "Assistant page has no horizontal overflow on mobile", async () => {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.waitForTimeout(400);
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth);
      await snap("mobile-assistant.png");
      await page.setViewportSize({ width: 1440, height: 1000 });
      if (overflow) throw new Error("Mobile layout has horizontal overflow.");
      return "No horizontal overflow at 390x844.";
    });

    // ---- S65: global/project sessions and cross-project rejection ----
    let globalSession = null;
    let projectSession = null;
    await runCheck("S65", "global-session", "Global assistant session opens with no project binding", async () => {
      const response = await client.request("POST", "/api/assistant/sessions", { scope: "global", projectId: null });
      if (response.status !== 201) throw new Error(`Global session HTTP ${response.status}: ${response.body?.message ?? ""}`);
      globalSession = response.body.session;
      if (globalSession.scope !== "global" || globalSession.projectId !== null) throw new Error(`Unexpected global session: scope=${globalSession.scope} projectId=${globalSession.projectId}`);
      return `session=${globalSession.id} scope=global projectId=null`;
    });
    await runCheck("S65", "project-session", "Project assistant session binds to the registered project", async () => {
      const response = await client.request("POST", "/api/assistant/sessions", { scope: "project", projectId });
      if (response.status !== 201) throw new Error(`Project session HTTP ${response.status}: ${response.body?.message ?? ""}`);
      projectSession = response.body.session;
      if (projectSession.scope !== "project" || projectSession.projectId !== projectId) throw new Error(`Unexpected project session: scope=${projectSession.scope} projectId=${projectSession.projectId}`);
      return `session=${projectSession.id} scope=project projectId=${projectSession.projectId}`;
    });

    const tasksBefore = (await client.request("GET", "/api/overview")).body?.tasks?.length ?? 0;
    await runCheck("S65", "cross-project-task-rejection", "A project session refuses /task for another project", async () => {
      if (!projectSession) throw new Error("No project session available (dependency failed).");
      const response = await client.request("POST", `/api/assistant/sessions/${projectSession.id}/messages`, {
        content: "/task not-this-project build an acceptance probe", idempotencyKey: `acc-${runId}-xproj`,
      });
      if (!response.ok) throw new Error(`Message HTTP ${response.status}: ${response.body?.message ?? ""}`);
      const reply = response.body.reply;
      if (reply.kind !== "error") throw new Error(`Expected an error reply, got kind=${reply.kind}.`);
      if (reply.ticketId) throw new Error(`Cross-project /task created a ticket ${reply.ticketId}.`);
      const tasksAfter = (await client.request("GET", "/api/overview")).body?.tasks?.length ?? 0;
      if (tasksAfter !== tasksBefore) throw new Error(`Ticket count moved ${tasksBefore}->${tasksAfter} on a rejected command.`);
      return `reply="${String(reply.content).slice(0, 60)}" no ticket; task count stable at ${tasksAfter}`;
    });
    await runCheck("S65", "cross-project-brief-rejection", "A project session refuses /brief for another project", async () => {
      if (!projectSession) throw new Error("No project session available (dependency failed).");
      const response = await client.request("POST", `/api/assistant/sessions/${projectSession.id}/messages`, {
        content: "/brief not-this-project", idempotencyKey: `acc-${runId}-xbrief`,
      });
      if (!response.ok) throw new Error(`Message HTTP ${response.status}: ${response.body?.message ?? ""}`);
      const reply = response.body.reply;
      if (reply.kind !== "error") throw new Error(`Expected an error reply, got kind=${reply.kind}.`);
      return `reply="${String(reply.content).slice(0, 60)}"`;
    });
    addNotRun("S65", "recall-trust-rules", "Recall trust rules (valid=false rejected)", "Not observable in this fixture: hindsight/memory recall is not configured, so assistant recall content cannot be inspected on the wire.");

    // ---- S66: brief (zero model calls) ----
    await runCheck("S66", "brief", "Brief command returns an aggregation with zero model calls", async () => {
      if (!globalSession) throw new Error("No global session available (dependency failed).");
      const before = await assistantUsageCount(client);
      const response = await client.request("POST", `/api/assistant/sessions/${globalSession.id}/messages`, {
        content: "/brief", idempotencyKey: `acc-${runId}-brief`,
      });
      if (!response.ok) throw new Error(`Brief HTTP ${response.status}: ${response.body?.message ?? ""}`);
      const reply = response.body.reply;
      if (reply.kind !== "brief") throw new Error(`Expected kind=brief, got ${reply.kind}.`);
      const after = await assistantUsageCount(client);
      if (after !== before) throw new Error(`Brief consumed model calls: assistant records ${before}->${after}.`);
      return `kind=brief; assistant usage records unchanged at ${after}`;
    });

    // ---- S67: /task creates a ticket; no mandate/assignment; replay idempotency ----
    const marker = `助理验收任务 ${runId}`;
    let createdTicketId = null;
    let firstReplyId = null;
    await runCheck("S67", "task-creates-ticket", "Slash /task creates a ticket readable through /api/tasks", async () => {
      if (!globalSession) throw new Error("No global session available (dependency failed).");
      const response = await client.request("POST", `/api/assistant/sessions/${globalSession.id}/messages`, {
        content: `/task ${projectId} ${marker}`, idempotencyKey: `acc-${runId}-task`,
      });
      if (!response.ok) throw new Error(`/task HTTP ${response.status}: ${response.body?.message ?? ""}`);
      const reply = response.body.reply;
      if (reply.kind !== "task_created") throw new Error(`Expected kind=task_created, got ${reply.kind}.`);
      if (!reply.ticketId) throw new Error("task_created reply carried no ticketId.");
      createdTicketId = reply.ticketId;
      firstReplyId = reply.id;
      const detail = await client.request("GET", `/api/tasks/${encodeURIComponent(createdTicketId)}`);
      if (!detail.ok) throw new Error(`Ticket detail HTTP ${detail.status}.`);
      if (detail.body?.ticket?.id !== createdTicketId) throw new Error("Ticket detail id does not match the created ticket.");
      return `ticket=${createdTicketId} state=${detail.body.ticket.state}`;
    });

    await runCheck("S67", "no-mandate-assignment", "Assistant-created ticket has no mandate, assignment or agent nodes", async () => {
      if (!createdTicketId) throw new Error("No ticket to inspect (dependency failed).");
      const detail = await client.request("GET", `/api/tasks/${encodeURIComponent(createdTicketId)}`);
      if (!detail.ok) throw new Error(`Ticket detail HTTP ${detail.status}.`);
      const ticket = detail.body.ticket;
      if (ticket.mandate != null) throw new Error("Ticket already carries a mandate; the human approval gate was bypassed.");
      if (ticket.activeAssignmentId != null) throw new Error("Ticket already has an active assignment.");
      if ((detail.body.agentNodes ?? []).length) throw new Error("Agent nodes were created without approval.");
      if ((detail.body.teamPlans ?? []).length) throw new Error("Team plans were created without approval.");
      return `state=${ticket.state} mandate=null activeAssignmentId=null agentNodes=0 teamPlans=0`;
    });

    await runCheck("S67", "replay-idempotency", "Replaying the same message yields one ticket and no new rows", async () => {
      if (!globalSession || !createdTicketId) throw new Error("No ticket/session to replay (dependency failed).");
      const messagesBefore = await listMessageCount(client, globalSession.id);
      const tasksBeforeReplay = (await client.request("GET", "/api/overview")).body?.tasks?.length ?? 0;
      const response = await client.request("POST", `/api/assistant/sessions/${globalSession.id}/messages`, {
        content: `/task ${projectId} ${marker}`, idempotencyKey: `acc-${runId}-task`,
      });
      if (!response.ok) throw new Error(`Replay HTTP ${response.status}: ${response.body?.message ?? ""}`);
      const reply = response.body.reply;
      if (reply.ticketId !== createdTicketId) throw new Error(`Replay produced a different ticket ${reply.ticketId} (expected ${createdTicketId}).`);
      if (reply.id !== firstReplyId) throw new Error("Replay returned a new assistant message instead of the stored one.");
      const messagesAfter = await listMessageCount(client, globalSession.id);
      if (messagesAfter !== messagesBefore) throw new Error(`Replay appended messages: ${messagesBefore}->${messagesAfter}.`);
      const tasksAfterReplay = (await client.request("GET", "/api/overview")).body?.tasks?.length ?? 0;
      if (tasksAfterReplay !== tasksBeforeReplay) throw new Error(`Replay created a ticket: ${tasksBeforeReplay}->${tasksAfterReplay}.`);
      const matching = (await client.request("GET", "/api/overview")).body?.tasks?.filter((task) => task.requestText === marker).length ?? 0;
      if (matching !== 1) throw new Error(`Expected exactly one ticket for the marker, found ${matching}.`);
      return `ticket=${createdTicketId} reused; messages ${messagesBefore}=${messagesAfter}; marker tickets=${matching}`;
    });

    // ---- S66: ticket chip navigation (browser) ----
    await runCheck("S66", "ticket-chip-navigation", "Clicking the assistant ticket chip opens the same task detail", async () => {
      await page.getByRole("button", { name: "哆啦A屁", exact: true }).click();
      await page.getByRole("button", { name: /新建全局会话/ }).click();
      const textarea = page.locator('textarea[placeholder*="直接输入你的问题"]');
      await textarea.waitFor({ timeout: 15000 });
      const chipMarker = `助理芯片任务 ${runId}`;
      await textarea.fill(`/task ${projectId} ${chipMarker}`);
      await page.getByRole("button", { name: "发送", exact: true }).click();
      const chip = page.getByTitle("打开这张工单的详情").first();
      await chip.waitFor({ state: "visible", timeout: 30000 });
      const chipText = (await chip.textContent()) ?? "";
      const match = chipText.match(/工单\s*(\S+)/);
      if (!match) throw new Error(`Could not read a ticket id from the chip text: ${chipText.slice(0, 60)}`);
      const chipTicketId = match[1];
      await snap("desktop-assistant-task.png");
      await chip.click();
      const detailId = page.locator(".detail-id").first();
      await detailId.waitFor({ timeout: 15000 });
      const detailText = (await detailId.textContent()) ?? "";
      if (!detailText.includes(chipTicketId)) throw new Error(`Task detail shows "${detailText.slice(0, 60)}" not ${chipTicketId}.`);
      await snap("desktop-task-detail-from-chip.png");
      return `chip=${chipTicketId}; detail-id matches on the same task detail.`;
    });

    // ---- S68: natural language uses <=2 model calls (observable) ----
    await runCheck("S68", "nl-model-calls", "One natural-language turn uses between 1 and 2 model calls", async () => {
      const response = await client.request("POST", "/api/assistant/sessions", { scope: "global", projectId: null });
      if (response.status !== 201) throw new Error(`NL session HTTP ${response.status}.`);
      const nlSession = response.body.session;
      const before = await assistantUsageCount(client);
      const turn = await client.request("POST", `/api/assistant/sessions/${nlSession.id}/messages`, {
        content: "请用一句话介绍一下当前这个控制台主要用来做什么。", idempotencyKey: `acc-${runId}-nl`,
      }, { timeoutMs: env.requestTimeoutMs });
      if (!turn.ok) throw new Error(`NL turn HTTP ${turn.status}: ${turn.body?.message ?? ""}`);
      const after = await assistantUsageCount(client);
      const delta = after - before;
      const replyKind = turn.body?.reply?.kind ?? "unknown";
      if (delta === 0) throw new Error(`No assistant model call observed (delta=0, reply kind=${replyKind}); not demonstrable in this run.`);
      if (delta > 2) throw new Error(`Natural-language turn used ${delta} model calls (>2).`);
      return `assistant model calls delta=${delta} (<=2); reply kind=${replyKind}`;
    });
    addNotRun("S68", "budget-exhaustion", "Exhaustion returns 系统额度已用完 without a model call", "Not safely demonstrable: forcing exhaustion requires mutating the shared system budget, which would corrupt the isolated fixture and can starve the running router. NOT_RUN by design; not a PASS.");
    addNotRun("S68", "truncation", "Assistant truncation records uncaptured usage without opening the Router fuse", "Not safely demonstrable: requires forcing a model finish_reason=length on the real upstream, which cannot be done without synthesizing the stream. NOT_RUN by design; not a PASS.");
    addNotRun("S68", "router-fuse-unaffected", "Assistant faults leave the Router budget fuse closed", "Not safely demonstrable in this run: inducing an assistant fault to prove the Router fuse stays closed would perturb the shared budget. NOT_RUN by design; not a PASS.");
  } catch (error) {
    addCheck("RUN", "fatal", "Fatal error before all checks completed", "FAIL", error instanceof Error ? error.message : String(error));
    try { if (browser && browser.isConnected()) {
      const pages = browser.contexts().flatMap((context) => context.pages());
      if (pages[0]) await pages[0].screenshot({ path: path.join(dir, "failure.png"), fullPage: true }).catch(() => {});
    } } catch { /* page may be gone */ }
  } finally {
    // Restore the assistant flag unless explicitly told to keep it.
    if (flagTouched && initialFlag !== null && process.env.PI_SUPERAGENT_ACCEPTANCE_KEEP_FLAG !== "1") {
      try { await client.request("POST", "/api/features/assistant", { enabled: initialFlag }); }
      catch { /* best effort; recorded below */ }
    }
    if (browser) { try { await browser.close(); } catch { /* already closed */ } }
  }

  // ---- write evidence ----
  const finalFlag = await (async () => {
    try { const response = await client.request("GET", "/api/settings"); return response.body?.features?.assistant ?? null; }
    catch { return null; }
  })();

  const counts = { PASS: 0, FAIL: 0, NOT_RUN: 0 };
  for (const check of checks) counts[check.status] += 1;

  writeJson(dir, "network.json", {
    note: "Redacted metadata only: method, path, status, duration. Request/response bodies, headers, cookies and tokens are never recorded.",
    browser: browserNet,
    api: client.records,
  });
  writeJson(dir, "console.json", { console: consoleRecords, pageErrors });
  writeJson(dir, "checks.json", {
    runId, generatedAt: new Date().toISOString(), panelUrl: env.panelUrl,
    model: env.model, gitHead: gitValue(["rev-parse", "HEAD"]),
    assistantFlagInitial: initialFlag, assistantFlagFinal: finalFlag,
    counts, checks,
  });
  writeFileSync(path.join(dir, "checks.md"), renderChecksMarkdown({ runId, env, counts, checks, initialFlag, finalFlag }), "utf8");

  // SHA256SUMS: one record per line, hash + two spaces + filename, excluding itself.
  const files = readdirSync(dir).filter((name) => name !== "SHA256SUMS.txt").sort();
  const lines = files.map((name) => {
    const full = path.join(dir, name);
    if (!statSync(full).isFile()) return null;
    return `${sha256(readFileSync(full))}  ${name}`;
  }).filter(Boolean);
  writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");

  const summary = {
    status: counts.FAIL === 0 ? "ASSISTANT_ACCEPTANCE_COMPLETE" : "ASSISTANT_ACCEPTANCE_HAS_FAILURES",
    runId, evidenceDir: dir, model: env.model, assistantFlagInitial: initialFlag, assistantFlagFinal: finalFlag,
    counts, checks: checks.map((check) => ({ id: check.id, status: check.status })),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (counts.FAIL > 0) process.exitCode = 1;
}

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

async function assistantUsageCount(client) {
  const response = await client.request("GET", "/api/system-usage");
  if (!response.ok) throw new Error(`/api/system-usage HTTP ${response.status}; cannot observe model calls.`);
  const records = response.body?.records ?? [];
  return records.filter((record) => record.category === "assistant").length;
}

async function listMessageCount(client, sessionId) {
  const response = await client.request("GET", `/api/assistant/sessions/${encodeURIComponent(sessionId)}/messages`);
  if (!response.ok) throw new Error(`Message list HTTP ${response.status}: ${response.body?.message ?? ""}`);
  return (response.body?.messages ?? []).length;
}

function renderChecksMarkdown({ runId, env, counts, checks, initialFlag, finalFlag }) {
  const icon = { PASS: "PASS", FAIL: "FAIL", NOT_RUN: "NOT_RUN" };
  const rows = checks.map((check) => `| ${check.group} | ${check.id} | ${icon[check.status]} | ${escapeCell(check.title)} | ${escapeCell(check.detail)} |`).join("\n");
  return `# 助理验收运行 ${runId}

- 面板：${env.panelUrl}
- 模型：${env.model}
- assistant 开关：初始 ${String(initialFlag)} → 结束 ${String(finalFlag)}
- 统计：PASS ${counts.PASS} / FAIL ${counts.FAIL} / NOT_RUN ${counts.NOT_RUN}

> NOT_RUN 不是 PASS。只有在本机上通过真实链路观察到的子项才记为 PASS。
> 本目录不含任何凭据：密钥与启动口令从不写入，网络记录只保留方法、路径、状态与耗时。

| 组 | 检查 | 结果 | 说明 | 详情 |
| --- | --- | --- | --- | --- |
${rows}
`;
}

function escapeCell(value) {
  return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}
