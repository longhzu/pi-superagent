#!/usr/bin/env node
// S69 full-access acceptance driver.
//
// This runs against an already-running isolated real fixture started with
//   PI_SUPERAGENT_FULL_ACCESS=1 node scripts/start-real-panel-fixture.mjs
// (which adds an isolated bare remote, a local publish stub and a push branch to the
// demo project). It drives the real Fastify panel, real Store/SQLite, real router model
// calls, the real Worker and the real delivery push/publish path. Nothing is simulated.
//
// Modes:
//   node scripts/full-access-acceptance.mjs --help
//   node scripts/full-access-acceptance.mjs --preflight
//   node scripts/full-access-acceptance.mjs            (full run; writes evidence)
//
// Required environment:
//   PI_SUPERAGENT_PANEL_URL       http://127.0.0.1:<port>
//   PI_SUPERAGENT_BOOTSTRAP_FILE  <fixture>/var/control/panel/bootstrap.secret
// Optional:
//   PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR   evidence base dir override
//   PI_SUPERAGENT_CHROME_PATH               Chromium executable override
//   PI_SUPERAGENT_S69_DELIVERY_TIMEOUT_MS   delivery wait (default 720000)
//
// Honesty rules: PASS only for what was observed on the wire in this run. Unit-level
// subchecks are executed here and labelled "unit-level"; they are not E2E observations.
// The bootstrap secret and any credential are never written to disk or stdout.

import { chromium } from "@playwright/test";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(fileURLToPath(new URL("../", import.meta.url)));
const PROTOCOL_VERSION = "0.2";
const secrets = { bootstrap: "" };
function redact(value) {
  let text = typeof value === "string" ? value : String(value);
  if (secrets.bootstrap) text = text.split(secrets.bootstrap).join("***REDACTED***");
  return text;
}

function helpText() {
  return `S69 full-access acceptance driver

Usage:
  node scripts/full-access-acceptance.mjs --help
  node scripts/full-access-acceptance.mjs --preflight
  node scripts/full-access-acceptance.mjs            (full run; writes evidence)

The fixture must be running with PI_SUPERAGENT_FULL_ACCESS=1 so the demo project has an
isolated bare remote and a local publish stub.

Checks:
  S69 default-off, password re-auth, project isolation, restart persistence (Store reopen),
  assistant-only auto-start, three-per-epoch cap, ordinary vs full-access gates (unit-level),
  shared budget unchanged, in-flight tickets continue after close, audit identities,
  machine-identity restrictions (unit-level), standing-approval reset (unit-level),
  isolated bare-remote push and publish stub after a real delivered full-access ticket.

Evidence: verification/reports/evidence/full-access/<runId>/
`;
}

function loadEnvironment() {
  const env = process.env;
  const missing = [];
  const panelUrl = env.PI_SUPERAGENT_PANEL_URL?.trim();
  const bootstrapFile = env.PI_SUPERAGENT_BOOTSTRAP_FILE?.trim();
  if (!panelUrl) missing.push("PI_SUPERAGENT_PANEL_URL");
  if (!bootstrapFile) missing.push("PI_SUPERAGENT_BOOTSTRAP_FILE");
  if (missing.length) throw new Error(`Missing required environment: ${missing.join(", ")}`);
  let url;
  try { url = new URL(panelUrl); } catch { throw new Error("PI_SUPERAGENT_PANEL_URL is not a valid URL."); }
  if (url.hostname !== "127.0.0.1") throw new Error("Panel must be bound to 127.0.0.1 (strict loopback).");
  if (!existsSync(bootstrapFile)) throw new Error(`Bootstrap secret file is missing: ${bootstrapFile}`);
  const bootstrap = readFileSync(bootstrapFile, "utf8").trim();
  if (bootstrap.length < 32) throw new Error("Bootstrap secret is too short.");
  secrets.bootstrap = bootstrap;
  return { panelUrl: url.origin, hostHeader: url.host, origin: url.origin, bootstrapFile, bootstrap };
}

function createPanelClient({ origin, hostHeader }) {
  let cookie = "";
  let csrf = "";
  const records = [];
  const base = new URL(origin);
  async function request(method, pathname, body, options = {}) {
    const headers = { origin: base.origin, host: hostHeader, "x-superagent-protocol": PROTOCOL_VERSION };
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
      signal: AbortSignal.timeout(options.timeoutMs ?? 30000),
    });
    const text = await response.text();
    let json = null;
    if (text) { try { json = JSON.parse(text); } catch { /* non-JSON */ } }
    records.push({ method, path: pathname, status: response.status, ms: Date.now() - started });
    return { status: response.status, ok: response.ok, body: json, text, ms: Date.now() - started };
  }
  async function login(secret) {
    const response = await fetch(new URL("/api/auth/login", base).toString(), {
      method: "POST",
      headers: { origin: base.origin, host: hostHeader, "content-type": "application/json" },
      body: JSON.stringify({ secret }),
      signal: AbortSignal.timeout(30000),
    });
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

function findFixtureMetadata(bootstrapFile) {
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
function nowRunId() { return `${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}-${randomBytes(3).toString("hex")}`; }
function ensureDir(dir) { mkdirSync(dir, { recursive: true }); }
function sha256(buffer) { return createHash("sha256").update(buffer).digest("hex"); }
function writeJson(dir, name, value) { writeFileSync(path.join(dir, name), `${JSON.stringify(value, null, 2)}\n`, "utf8"); }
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
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) { process.stdout.write(helpText()); process.exit(0); }
const preflightOnly = argv.includes("--preflight");
try { await main(); } catch (error) {
  process.stderr.write(`${JSON.stringify({ status: preflightOnly ? "PREFLIGHT_FAILED" : "RUN_FAILED", error: redact(error instanceof Error ? error.message : String(error)) })}\n`);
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
  const project = (settings.body?.projects ?? [])[0];
  if (!project) throw new Error("Panel reports no registered project; fixture is not ready.");
  if (preflightOnly) {
    const fixture = findFixtureMetadata(env.bootstrapFile);
    if (!fixture?.metadata?.fullAccessMode) throw new Error("Fixture was not started with PI_SUPERAGENT_FULL_ACCESS=1.");
    process.stdout.write(`${JSON.stringify({
      status: "PREFLIGHT_OK", panelUrl: env.panelUrl, project: project.id,
      model: settings.body?.model ?? null, assistantFlag: settings.body?.features?.assistant ?? null,
      fullAccessMode: true, remoteConfigured: Boolean(fixture.metadata.remotePath),
    }, null, 2)}\n`);
    return;
  }
  await realRun(env, project.id);
}

async function realRun(env, projectId) {
  const runId = nowRunId();
  const evidenceBase = process.env.PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR?.trim()
    ? path.resolve(process.env.PI_SUPERAGENT_ACCEPTANCE_EVIDENCE_DIR)
    : path.join(root, "verification", "reports", "evidence", "full-access");
  const dir = path.join(evidenceBase, runId);
  ensureDir(dir);

  const checks = [];
  const addCheck = (group, id, title, status, detail) => checks.push({ group, id, title, status, detail: redact(detail ?? "") });
  const addNotRun = (group, id, title, reason) => addCheck(group, id, title, "NOT_RUN", reason);
  async function runCheck(group, id, title, fn) {
    try { const detail = await fn(); addCheck(group, id, title, "PASS", detail); return true; }
    catch (error) { addCheck(group, id, title, "FAIL", error instanceof Error ? error.message : String(error)); return false; }
  }
  async function waitFor(fn, timeoutMs, intervalMs = 1000, label = "condition") {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
      last = await fn();
      if (last?.done) return last.value;
      await sleep(intervalMs);
    }
    throw new Error(`Timed out after ${Math.round(timeoutMs / 1000)}s waiting for ${label}.`);
  }

  const client = createPanelClient(env);
  const browserNet = [];
  const consoleRecords = [];
  const pageErrors = [];
  const screenshotFiles = [];
  let browser = null;
  let grantEpoch = null;
  const markerTasks = new Map(); // marker -> ticket id

  const setFlag = async (name, enabled) => {
    const response = await client.request("POST", `/api/features/${name}`, { enabled });
    if (!response.ok) throw new Error(`Feature flag ${name}=${enabled} failed: HTTP ${response.status}.`);
    return response.body?.features?.[name];
  };
  const getGrant = async () => (await client.request("GET", "/api/full-access")).body?.grants?.find((grant) => grant.projectId === projectId);
  const getAudit = async () => (await client.request("GET", "/api/full-access")).body?.audit ?? [];
  const taskList = async () => (await client.request("GET", "/api/overview")).body?.tasks ?? [];
  const taskDetail = async (id) => (await client.request("GET", `/api/tasks/${encodeURIComponent(id)}`)).body;

  try {
    // ---- setup: turn on the assistant and the persistent router (real model proposals) ----
    await client.login(env.bootstrap);
    await setFlag("assistant", true);
    await setFlag("multiWorker", true);
    await setFlag("persistentRouter", true);

    const fixture = findFixtureMetadata(env.bootstrapFile);
    writeJson(dir, "candidate.json", {
      runId, generatedAt: new Date().toISOString(), panelUrl: env.panelUrl,
      gitHead: gitValue(["rev-parse", "HEAD"]), gitBranch: gitValue(["rev-parse", "--abbrev-ref", "HEAD"]),
      node: process.version, platform: `${process.platform}/${process.arch}`, projectId,
    });
    if (!fixture) throw new Error("fixture.json not found; cannot confirm the real full-access fixture.");
    writeJson(dir, "fixture.json", { source: "fixture.json", path: fixture.path, metadata: redactObject(fixture.metadata) });
    await runCheck("ENV", "fixture-real", "Fixture is real, full-access mode, with an isolated remote", async () => {
      if (fixture.metadata.simulated === true) throw new Error("Fixture is simulated.");
      if (fixture.metadata.fullAccessMode !== true) throw new Error("Fixture is not in full-access mode.");
      if (!fixture.metadata.remotePath || !existsSync(fixture.metadata.remotePath)) throw new Error("Isolated bare remote is missing.");
      if (!fixture.metadata.publishMarker) throw new Error("Publish marker path is missing.");
      return `simulated=${String(fixture.metadata.simulated)} remote=${path.basename(fixture.metadata.remotePath)}`;
    });
    await runCheck("ENV", "upstream-model", "Panel reports the approved model", async () => {
      const settings = (await client.request("GET", "/api/settings")).body;
      if (settings?.model?.provider !== "upstream" || settings.model.name !== "deepseek-v4.1-flash") throw new Error(`Unexpected model ${JSON.stringify(settings?.model)}`);
      return `model=${settings.model.provider}/${settings.model.name}`;
    });

    // ---- S69: default off ----
    await runCheck("S69", "default-off", "Full access is off by default with epoch 0 and no audit history", async () => {
      const grant = await getGrant();
      if (!grant) throw new Error(`No grant for ${projectId}.`);
      if (grant.enabled !== false || grant.epoch !== 0 || grant.autoStartCount !== 0) throw new Error(`Unexpected initial grant ${JSON.stringify(grant)}`);
      const audit = await getAudit();
      if (audit.length !== 0) throw new Error(`Initial audit is not empty (${audit.length} entries).`);
      return `enabled=false epoch=0 count=0 audit=0`;
    });

    // ---- Browser: default-off settings section, then the re-auth dialog ----
    browser = await chromium.launch({ headless: true, executablePath: process.env.PI_SUPERAGENT_CHROME_PATH || undefined });
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on("pageerror", (error) => pageErrors.push(redact(error.message).slice(0, 1000)));
    page.on("console", (message) => consoleRecords.push({ type: message.type(), text: redact(message.text()).slice(0, 500) }));
    page.on("response", (response) => {
      try { const url = new URL(response.url()); if (url.origin === env.origin) browserNet.push({ method: response.request().method(), path: url.pathname, status: response.status() }); } catch { /* ignore */ }
    });
    const snap = async (name, fullPage = true) => { await page.screenshot({ path: path.join(dir, name), fullPage }); screenshotFiles.push(name); };

    await page.goto(env.panelUrl, { waitUntil: "networkidle" });
    await page.getByLabel("管理口令").fill(env.bootstrap);
    await page.getByRole("button", { name: "登录", exact: true }).click();
    // The Panel lands on 哆啦A屁 now; settings is still one click away.
    await page.getByRole("heading", { name: "哆啦A屁" }).waitFor({ timeout: 20000 });
    await page.getByRole("button", { name: "设置", exact: true }).click();
    await runCheck("S69", "ui-default-off", "Settings shows full access off with no history", async () => {
      await page.getByRole("heading", { name: "完全访问（高风险）" }).waitFor({ timeout: 15000 });
      const off = page.getByText(/默认关闭/).first();
      await off.first().waitFor({ timeout: 10000 });
      const banners = await page.locator(".full-access-banner").count();
      if (banners !== 0) throw new Error(`Banner rendered while off (count=${banners}).`);
      await page.getByRole("button", { name: "开启完全访问", exact: true }).waitFor({ timeout: 10000 });
      await snap("desktop-full-access-off.png");
      return "Section visible; grant 默认关闭; no banner; enable button present.";
    });

    // ---- S69: password re-authentication refuses a wrong secret ----
    await runCheck("S69", "reauth-refuses-wrong-secret", "Enabling with a wrong password is refused with 401", async () => {
      const response = await client.request("POST", `/api/full-access/${encodeURIComponent(projectId)}`, { enabled: true, secret: `wrong-${randomBytes(8).toString("hex")}` });
      if (response.status !== 401) throw new Error(`Wrong password returned HTTP ${response.status}, expected 401.`);
      const grant = await getGrant();
      if (grant.enabled) throw new Error("Grant was enabled despite a failed password check.");
      return "HTTP 401; grant stays disabled.";
    });

    // ---- S69: real UI re-authentication enables the grant ----
    await runCheck("S69", "ui-reauth-enable", "The settings dialog re-verifies the password and enables the grant", async () => {
      await page.getByRole("button", { name: "开启完全访问", exact: true }).click();
      const dialog = page.getByRole("dialog");
      await dialog.waitFor({ timeout: 10000 });
      await dialog.getByLabel("管理员密码").fill(env.bootstrap);
      await dialog.getByRole("button", { name: "重新验证并开启", exact: true }).click();
      const banner = page.locator(".full-access-banner").first();
      await banner.waitFor({ timeout: 15000 });
      const text = (await banner.textContent()) ?? "";
      if (!text.includes("完全访问已开启")) throw new Error(`Banner text unexpected: ${text.slice(0, 120)}`);
      if (!/自动开工\s*0\s*\/\s*3/.test(text)) throw new Error(`Banner count is not 0/3: ${text.slice(0, 160)}`);
      await snap("desktop-full-access-enabled.png");
      return `banner="${text.replace(/\s+/g, " ").slice(0, 120)}"`;
    });

    // ---- S69: API-side state and audit identity ----
    await runCheck("S69", "grant-state-and-audit", "Enable bumps the epoch, records the Administrator identity and persists", async () => {
      const grant = await getGrant();
      if (!grant?.enabled) throw new Error("Grant is not enabled after the UI confirmation.");
      if (grant.epoch !== 1 || grant.autoStartCount !== 0) throw new Error(`Unexpected grant ${JSON.stringify(grant)}`);
      if (grant.enabledBy !== "Administrator") throw new Error(`enabledBy=${grant.enabledBy}`);
      const audit = await getAudit();
      const enabled = audit.find((entry) => entry.action === "ENABLED");
      if (!enabled) throw new Error("No ENABLED audit entry.");
      if (enabled.actor !== "Administrator" || enabled.epoch !== 1 || enabled.projectId !== projectId) throw new Error(`Unexpected ENABLED audit ${JSON.stringify(enabled)}`);
      grantEpoch = grant.epoch;
      return `enabled=true epoch=1 count=0 enabledBy=Administrator; audit actor=Administrator epoch=1`;
    });

    // ---- S69: project isolation ----
    await runCheck("S69", "project-isolation", "Only the registered project can hold a grant", async () => {
      const response = await client.request("POST", "/api/full-access/not-registered", { enabled: true, secret: env.bootstrap });
      if (response.status !== 404) throw new Error(`Unregistered project returned HTTP ${response.status}, expected 404.`);
      const grants = (await client.request("GET", "/api/full-access")).body?.grants ?? [];
      if (grants.length !== 1 || grants[0].projectId !== projectId || grants[0].enabled !== true) throw new Error(`Unexpected grants ${JSON.stringify(grants)}`);
      const audit = await getAudit();
      if (audit.some((entry) => entry.projectId !== projectId)) throw new Error("Audit contains another project.");
      return "404 for unregistered project; single enabled grant; audit scoped to panel-demo.";
    });

    // ---- S69: persistence across a Store reopen against the live control.db ----
    await runCheck("S69", "restart-persistence", "A fresh Store instance reopens with the grant intact", async () => {
      const controlDb = path.join(fixture.metadata.fixture, "var", "data", "control.db");
      if (!existsSync(controlDb)) throw new Error(`control.db not found at ${controlDb}`);
      const module = await import(pathToFileURL(path.join(root, "apps", "server", "dist", "store", "store.js")).href);
      const reopened = new module.Store(controlDb);
      try {
        const grant = reopened.getFullAccessGrant(projectId);
        if (!grant.enabled || grant.epoch !== 1 || grant.enabledBy !== "Administrator") throw new Error(`Reopened grant ${JSON.stringify(grant)}`);
        const audit = reopened.listFullAccessAudit(projectId);
        if (!audit.some((entry) => entry.action === "ENABLED" && entry.actor === "Administrator")) throw new Error("Reopened audit lost the ENABLED identity.");
        return `reopened control.db: enabled=true epoch=1 audit=${audit.length}`;
      } finally { reopened.close(); }
    });

    // ---- assistant session and real router proposals ----
    const sessionResponse = await client.request("POST", "/api/assistant/sessions", { scope: "global", projectId: null });
    if (sessionResponse.status !== 201) throw new Error(`Assistant session HTTP ${sessionResponse.status}.`);
    const sessionId = sessionResponse.body.session.id;
    const requestText = "修改 src/calc.js：新增并导出 subtract(a, b) 函数，返回 a - b；修改 test/calc.test.js：新增一个测试，断言 subtract(5, 3) === 2。只改这两个文件，不要改其他内容。";
    const createTicket = async (marker) => {
      const response = await client.request("POST", `/api/assistant/sessions/${sessionId}/messages`, {
        content: `/task ${projectId} ${requestText} [${marker}]`, idempotencyKey: `s69-${runId}-${marker}`,
      }, { timeoutMs: 120000 });
      if (!response.ok) throw new Error(`/task ${marker} HTTP ${response.status}: ${response.body?.message ?? ""}`);
      if (response.body?.reply?.kind !== "task_created") throw new Error(`/task ${marker} reply ${response.body?.reply?.kind ?? "unknown"}.`);
      return response.body.reply.ticketId;
    };
    const waitRouted = async (ticketId, label) => waitFor(async () => {
      const detail = await taskDetail(ticketId);
      if (!detail?.ticket) return { done: false };
      if (detail.ticket.state !== "DRAFT") return { done: true, value: detail };
      if ((detail.triggers ?? []).some((trigger) => trigger.status === "FAILED")) return { done: true, value: detail };
      return { done: false };
    }, 240000, 2000, `router to process ${label}`);

    const markers = ["cap-1", "cap-2", "cap-3", "cap-4"];
    const created = [];
    for (const marker of markers) { const id = await createTicket(marker); markerTasks.set(marker, id); created.push({ marker, id }); }

    let details = [];
    await runCheck("S69", "router-proposals", "The real Router proposes a bounded contract for each assistant ticket", async () => {
      details = [];
      for (const item of created) details.push(await waitRouted(item.id, item.marker));
      const processed = details.filter((detail) => detail.ticket.state !== "DRAFT").length;
      if (processed !== created.length) throw new Error(`${processed}/${created.length} tickets left DRAFT (router failed).`);
      const failed = details.filter((detail) => (detail.triggers ?? []).some((trigger) => trigger.status === "FAILED"));
      if (failed.length) throw new Error(`${failed.length} tickets have failed router triggers.`);
      return `${processed}${""}/${created.length} tickets processed by the real router model.`;
    });

    const started = details.filter((detail) => detail.ticket.mandate != null).map((detail) => ({ marker: [...markerTasks.entries()].find(([, id]) => id === detail.ticket.id)?.[0], id: detail.ticket.id, state: detail.ticket.state }));
    await runCheck("S69", "assistant-auto-start", "Assistant tickets created in the active epoch are approved and queued automatically", async () => {
      if (!started.length) throw new Error(`No ticket was auto-started (states=${details.map((detail) => detail.ticket.state).join(",")}).`);
      return `${started.length} auto-started: ${started.map((item) => `${item.marker ?? "?"}:${item.state}`).join(", ")}`;
    });
    await runCheck("S69", "three-per-epoch-cap", "At most three assistant tickets auto-start per epoch", async () => {
      if (started.length > 3) throw new Error(`Auto-started ${started.length} tickets (>3).`);
      if (started.length < 3) {
        const untouched = details.filter((detail) => detail.ticket.mandate == null).map((detail) => detail.ticket.state);
        throw new Error(`Only ${started.length} auto-started; cap not exercised (unapproved states=${untouched.join(",")}).`);
      }
      const grant = await getGrant();
      if (grant.autoStartCount !== 3) throw new Error(`autoStartCount=${grant.autoStartCount}, expected 3.`);
      const auditStarts = (await getAudit()).filter((entry) => entry.action === "AUTO_START");
      if (auditStarts.length !== 3) throw new Error(`${auditStarts.length} AUTO_START audit entries, expected 3.`);
      if (auditStarts.some((entry) => entry.actor !== "完全访问自动批准" || entry.epoch !== 1)) throw new Error("AUTO_START audit identity or epoch is wrong.");
      if (auditStarts.some((entry) => !started.some((item) => item.id === entry.ticketId))) throw new Error("AUTO_START audit is not bound to the started tickets.");
      return `3 auto-started; 4th held back; audit 3×AUTO_START actor=FULL_ACCESS_AUTO_PRINCIPAL epoch=1`;
    });

    // ---- S69: operator-created tickets never auto-start ----
    await runCheck("S69", "assistant-only", "An operator-created ticket is proposed but never auto-started", async () => {
      const response = await client.request("POST", "/api/tasks", { projectId, requestText: `${requestText} [operator-${runId}]` });
      if (response.status !== 202) throw new Error(`POST /api/tasks HTTP ${response.status}.`);
      const ticketId = response.body.ticket.id;
      const detail = await waitRouted(ticketId, "operator ticket");
      if (detail.ticket.mandate != null) throw new Error("Operator ticket auto-started.");
      if (detail.ticket.state !== "AWAITING_CONFIRMATION" && detail.ticket.state !== "DRAFT") throw new Error(`Operator ticket state ${detail.ticket.state}.`);
      return `ticket=${ticketId} state=${detail.ticket.state} mandate=null`;
    });

    // ---- Browser: banner count reaches 3/3 ----
    await runCheck("S69", "ui-banner-count", "The banner shows 3/3 automatic starts", async () => {
      await page.reload({ waitUntil: "networkidle" });
      const banner = page.locator(".full-access-banner").first();
      await banner.waitFor({ timeout: 15000 });
      const text = (await banner.textContent()) ?? "";
      if (!/自动开工\s*3\s*\/\s*3/.test(text)) throw new Error(`Banner count is not 3/3: ${text.replace(/\s+/g, " ").slice(0, 160)}`);
      await snap("desktop-full-access-3of3.png");
      return text.replace(/\s+/g, " ").slice(0, 120);
    });

    // ---- S69: closing stops new starts but not in-flight tickets ----
    const beforeClose = new Map(started.map((item) => [item.id, item.state]));
    await runCheck("S69", "close-grant", "Closing the grant requires the password and records the Administrator", async () => {
      const response = await client.request("POST", `/api/full-access/${encodeURIComponent(projectId)}`, { enabled: false, secret: env.bootstrap });
      if (!response.ok) throw new Error(`Disable HTTP ${response.status}.`);
      const grant = await getGrant();
      if (grant.enabled || grant.epoch !== 1 || grant.autoStartCount !== 3) throw new Error(`Unexpected closed grant ${JSON.stringify(grant)}`);
      const audit = await getAudit();
      if (!audit.some((entry) => entry.action === "DISABLED" && entry.actor === "Administrator")) throw new Error("No DISABLED audit by Administrator.");
      return `disabled at epoch 1; count retained at 3; audit DISABLED actor=Administrator`;
    });
    await runCheck("S69", "in-flight-continues", "Closing the grant does not cancel in-flight tickets", async () => {
      await sleep(15000);
      const after = [];
      for (const [id, state] of beforeClose) {
        const detail = await taskDetail(id);
        if (detail?.ticket?.state === "CANCELLED") throw new Error(`Ticket ${id} was cancelled by closing the grant.`);
        const cancelled = (detail?.events ?? []).some((event) => event.type === "cancelled");
        if (cancelled) throw new Error(`Ticket ${id} has a cancellation event after the grant closed.`);
        after.push(`${id}:${state}->${detail.ticket.state}`);
      }
      return after.join(", ");
    });
    await runCheck("S69", "closed-grant-blocks-new-start", "A new assistant ticket after close stays unapproved", async () => {
      const ticketId = await createTicket("after-close");
      const detail = await waitRouted(ticketId, "post-close ticket");
      if (detail.ticket.mandate != null) throw new Error("Post-close ticket auto-started.");
      const grant = await getGrant();
      if (grant.autoStartCount !== 3) throw new Error(`autoStartCount moved to ${grant.autoStartCount}.`);
      return `ticket=${ticketId} state=${detail.ticket.state} mandate=null count=3`;
    });
    await runCheck("S69", "ui-banner-cleared", "The banner disappears after the grant closes", async () => {
      await page.reload({ waitUntil: "networkidle" });
      await page.waitForTimeout(1500);
      const banners = await page.locator(".full-access-banner").count();
      if (banners !== 0) throw new Error(`Banner still rendered (count=${banners}).`);
      await snap("desktop-full-access-closed.png");
      return "No banner after close.";
    });

    // ---- S69: assistant usage stays inside the shared budget ----
    await runCheck("S69", "shared-budget", "Assistant calls count in the one shared system budget", async () => {
      // Slash commands cost no model call, so make one real natural-language turn first;
      // it must land in the same shared daily/weekly Journal the Router already draws from.
      const turn = await client.request("POST", `/api/assistant/sessions/${sessionId}/messages`, {
        content: "请用一句话介绍这个控制台的主要用途。", idempotencyKey: `s69-${runId}-budget`,
      }, { timeoutMs: 240000 });
      if (!turn.ok) throw new Error(`Natural-language turn HTTP ${turn.status}: ${turn.body?.message ?? ""}`);
      const usage = (await client.request("GET", "/api/system-usage")).body;
      if (!usage?.settings || typeof usage.settings.dailyLimit !== "number" || typeof usage.settings.weeklyLimit !== "number") throw new Error("System budget settings are missing.");
      const assistantRecords = (usage.records ?? []).filter((record) => record.category === "assistant").length;
      const routerRecords = (usage.records ?? []).filter((record) => record.category === "router").length;
      if (assistantRecords === 0) throw new Error("No assistant usage records in the shared budget Journal.");
      if (routerRecords === 0) throw new Error("No router usage records in the shared budget Journal.");
      if (usage.usage?.byCategory && !("assistant" in usage.usage.byCategory)) throw new Error("Shared usage has no assistant category.");
      if ("assistantBudget" in usage.settings) throw new Error("A separate assistant budget reappeared.");
      return `daily=${usage.settings.dailyLimit} weekly=${usage.settings.weeklyLimit} assistantRecords=${assistantRecords} routerRecords=${routerRecords} byCategory=shared`;
    });

    // ---- Unit-level evidence: gates, identity restrictions, standing approval ----
    const runUnit = (workspace, files) => execFileSync(process.execPath,
      [path.join(root, "node_modules", "vitest", "vitest.mjs"), "run", ...files],
      { cwd: path.join(root, workspace), encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 300000 });
    await runCheck("S69", "worker-gate-difference", "Full-access gate opens only for both flags; destructive actions stay blocked (unit-level)", async () => {
      runUnit("apps/worker-agent", ["src/full-access-gate.test.ts", "src/gate.test.ts"]);
      return "vitest: full-access-gate.test.ts + gate.test.ts passed.";
    });
    await runCheck("S69", "machine-identity-restriction", "Machine identity cannot approve ordinary starts; humans cannot mint full-access starts (unit-level)", async () => {
      runUnit("apps/server", ["src/store/full-access.test.ts"]);
      return "vitest: store/full-access.test.ts (refusal matrix) passed.";
    });
    await runCheck("S69", "standing-approval-reset", "Standing approval is bound to the persisted decision identity and lease (unit-level)", async () => {
      runUnit("apps/server", ["src/scheduler/scheduler.test.ts"]);
      runUnit("apps/worker-agent", ["src/engine.test.ts", "src/rpc.test.ts"]);
      return "vitest: scheduler.test.ts + engine.test.ts + rpc.test.ts passed.";
    });

    // ---- S69: isolated real push and publish after a delivered full-access ticket ----
    const deliveryTimeout = Number(process.env.PI_SUPERAGENT_S69_DELIVERY_TIMEOUT_MS ?? 720000);
    let delivered = null;
    await runCheck("S69", "isolated-push-and-publish", "A delivered full-access ticket pushes to the bare remote and runs the publish stub", async () => {
      const deadline = Date.now() + deliveryTimeout;
      let lastStates = [];
      // Every auto-started ticket pushes to the same configured branch, so only the first delivery can
      // fast-forward it; a sibling's rejected push is expected branch contention, not a delivery failure.
      // The check needs one ticket that actually reached DELIVERED with push+publish bound to it.
      while (Date.now() < deadline) {
        lastStates = [];
        let terminal = 0;
        for (const item of started) {
          const detail = await taskDetail(item.id);
          const state = detail?.ticket?.state ?? "?";
          lastStates.push(`${item.id}:${state}`);
          if (state === "DELIVERED") { delivered = detail; break; }
          if (state === "FAILED" || state === "CANCELLED" || state === "BUDGET_EXHAUSTED") terminal += 1;
        }
        if (delivered) break;
        if (terminal === started.length) {
          throw new Error(`All ${started.length} auto-started tickets ended without a delivery (states: ${lastStates.join(", ")}).`);
        }
        await sleep(5000);
      }
      if (!delivered) throw new Error(`No delivery within ${Math.round(deliveryTimeout / 1000)}s (states: ${lastStates.join(", ")}).`);
      const ticketId = delivered.ticket.id;
      const events = delivered.events ?? [];
      if (!events.some((event) => event.type === "full_access_push")) throw new Error("Missing full_access_push event.");
      if (!events.some((event) => event.type === "full_access_publish")) throw new Error("Missing full_access_publish event.");
      const remoteRef = execFileSync("git", ["--git-dir", fixture.metadata.remotePath, "rev-parse", "refs/heads/full-access-acceptance"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
      if (!remoteRef) throw new Error("Bare remote has no full-access-acceptance branch.");
      if (!existsSync(fixture.metadata.publishMarker)) throw new Error("Publish marker file was not created.");
      const markerLines = readFileSync(fixture.metadata.publishMarker, "utf8").trim().split(/\r?\n/).filter(Boolean);
      const markerForTicket = markerLines.map((line) => JSON.parse(line)).find((entry) => String(entry.cwd).includes(ticketId));
      if (!markerForTicket) throw new Error(`No publish stub run belongs to the delivered ticket ${ticketId}.`);
      writeJson(dir, "delivery.json", {
        ticketId, remoteRef,
        pushEvent: events.find((event) => event.type === "full_access_push")?.data ?? null,
        publishEvent: events.find((event) => event.type === "full_access_publish")?.data ?? null,
        publishRuns: markerLines.length,
      });
      return `ticket=${ticketId} remote=${remoteRef.slice(0, 12)} publishRuns=${markerLines.length}`;
    });
  } catch (error) {
    addCheck("RUN", "fatal", "Fatal error before all checks completed", "FAIL", error instanceof Error ? error.message : String(error));
    try {
      if (browser?.isConnected()) {
        const pages = browser.contexts().flatMap((context) => context.pages());
        if (pages[0]) await pages[0].screenshot({ path: path.join(dir, "failure.png"), fullPage: true }).catch(() => {});
      }
    } catch { /* page may be gone */ }
  } finally {
    if (browser) { try { await browser.close(); } catch { /* already closed */ } }
  }

  const counts = { PASS: 0, FAIL: 0, NOT_RUN: 0 };
  for (const check of checks) counts[check.status] += 1;
  writeJson(dir, "network.json", { note: "Redacted metadata only: method, path, status, duration.", browser: browserNet, api: client.records });
  writeJson(dir, "console.json", { console: consoleRecords, pageErrors });
  writeJson(dir, "checks.json", {
    runId, generatedAt: new Date().toISOString(), panelUrl: env.panelUrl, projectId, grantEpoch,
    gitHead: gitValue(["rev-parse", "HEAD"]), counts, checks,
    screenshots: screenshotFiles,
  });
  writeFileSync(path.join(dir, "checks.md"), renderChecksMarkdown({ runId, env, projectId, counts, checks }), "utf8");
  const files = readdirSync(dir).filter((name) => name !== "SHA256SUMS.txt").sort();
  const lines = files.map((name) => {
    const full = path.join(dir, name);
    if (!statSync(full).isFile()) return null;
    return `${sha256(readFileSync(full))}  ${name}`;
  }).filter(Boolean);
  writeFileSync(path.join(dir, "SHA256SUMS.txt"), `${lines.join("\n")}\n`, "utf8");
  const summary = {
    status: counts.FAIL === 0 ? "FULL_ACCESS_ACCEPTANCE_COMPLETE" : "FULL_ACCESS_ACCEPTANCE_HAS_FAILURES",
    runId, evidenceDir: dir, counts, checks: checks.map((check) => ({ id: check.id, status: check.status })),
  };
  process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
  if (counts.FAIL > 0) process.exitCode = 1;
}

function renderChecksMarkdown({ runId, env, projectId, counts, checks }) {
  const rows = checks.map((check) => `| ${check.group} | ${check.id} | ${check.status} | ${escapeCell(check.title)} | ${escapeCell(check.detail)} |`).join("\n");
  return `# 完全访问验收运行 ${runId}

- 面板：${env.panelUrl}
- 项目：${projectId}
- 统计：PASS ${counts.PASS} / FAIL ${counts.FAIL} / NOT_RUN ${counts.NOT_RUN}

> NOT_RUN 不是 PASS。标为 unit-level 的子项是本机产品测试套件的执行结果，不是端到端观察。
> 本目录不含任何凭据：启动口令从不写入，网络记录只保留方法、路径、状态与耗时。

| 组 | 检查 | 结果 | 说明 | 详情 |
| --- | --- | --- | --- | --- |
${rows}
`;
}
function escapeCell(value) { return String(value ?? "").replace(/\|/g, "\\|").replace(/\r?\n/g, " "); }
