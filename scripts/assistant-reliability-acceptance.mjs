// P1-021: end-to-end reliability acceptance on an isolated built service.
//
// The script uses a temporary HOME, an isolated SQLite database, a refusing upstream for all
// non-plan calls, a controllable Worker pipe, real HTTP, and a real Chromium page. It covers:
// ambiguity -> plan, multi-ticket partial stop, stale confirmation re-bind, crash-in-flight
// receipt, overall-acceptance invalidation and statistics rollback, non-coalesced approvals,
// notification outbox replay, restart idempotency, keyboard interaction and page screenshots.
//
// No production database, paid model, external message channel, commit, push or deployment is
// touched. Usage: node scripts/assistant-reliability-acceptance.mjs
import { chromium } from "@playwright/test";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const evidenceArg = process.argv.find((arg) => arg.startsWith("--evidence-dir="));
const EVIDENCE_DIR = evidenceArg
  ? evidenceArg.slice("--evidence-dir=".length)
  : join(ROOT, "verification", "reports", "evidence", "assistant-home", "p1-021");
mkdirSync(EVIDENCE_DIR, { recursive: true });

const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { LocalPanelSource } = await import(pathToFileURL(join(ROOT, "apps/server/dist/source/local-panel-source.js")).href);
const { buildNotificationIntent } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/notification-intent.js")).href);
const { dispatchOutbox } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/notification-dispatch.js")).href);
const { compileContract } = await import(pathToFileURL(join(ROOT, "apps/server/dist/domain/policy.js")).href);
const { loadConfig } = await import(pathToFileURL(join(ROOT, "apps/server/dist/config.js")).href);
const { WorkspaceManager } = await import(pathToFileURL(join(ROOT, "apps/server/dist/workspace/workspace-manager.js")).href);
const { createMandate, sha256 } = await import(pathToFileURL(join(ROOT, "packages/contracts/dist/index.js")).href);

const results = [];
const network = [];
const workerEvents = [];
const stopCalls = [];
const check = (id, passed, detail) => {
  results.push({ id, status: passed ? "PASS" : "FAIL", detail });
  console.log(`${passed ? "PASS" : "FAIL"} ${id}: ${detail}`);
};
const waitUntil = async (predicate, timeoutMs = 10000, intervalMs = 50) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await predicate();
    if (value) return value;
    await delay(intervalMs);
  }
  return null;
};

const listenHttp = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const closeHttp = (server) => new Promise((resolve) => server.close(resolve));
const freePort = async () => {
  const server = createHttpServer();
  const port = await listenHttp(server);
  await closeHttp(server);
  return port;
};
const safePath = (url) => new URL(url, "http://127.0.0.1").pathname;

function startControlledWorker(pipePath) {
  const sockets = new Set();
  const control = {
    failOnceTicket: null,
    holdTicket: null,
    failedOnce: new Set(),
  };
  if (process.platform !== "win32" && existsSync(pipePath)) rmSync(pipePath, { force: true });
  const server = createNetServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    let buffer = Buffer.alloc(0);
    const send = (body) => {
      const payload = Buffer.from(JSON.stringify(body), "utf8");
      const frame = Buffer.allocUnsafe(4);
      frame.writeUInt32BE(payload.length);
      socket.write(Buffer.concat([frame, payload]));
    };
    socket.on("data", (chunk) => {
      buffer = Buffer.concat([buffer, Buffer.from(chunk)]);
      while (buffer.length >= 4) {
        const length = buffer.readUInt32BE(0);
        if (buffer.length < length + 4) return;
        const payload = buffer.subarray(4, length + 4);
        buffer = buffer.subarray(length + 4);
        let request;
        try { request = JSON.parse(payload.toString("utf8")); }
        catch {
          send({ success: false, error: "Malformed fixture request." });
          continue;
        }
        const ticketId = typeof request.ticketId === "string" ? request.ticketId : "unknown";
        if (request.type === "stop") {
          stopCalls.push(ticketId);
          workerEvents.push({ type: "stop", ticketId });
          if (control.holdTicket === ticketId) {
            control.holdTicket = null;
            workerEvents.push({ type: "stop-held", ticketId });
            return; // Deliberately leave the operation without a response until the server is killed.
          }
          if (control.failOnceTicket === ticketId && !control.failedOnce.has(ticketId)) {
            control.failedOnce.add(ticketId);
            workerEvents.push({ type: "stop-failed", ticketId });
            send({ success: false, error: "Controlled Worker rejected the first stop attempt." });
            return;
          }
          workerEvents.push({ type: "stop-ack", ticketId });
          send({ success: true, data: { acknowledged: true } });
          continue;
        }
        if (request.type === "status") {
          send({
            success: true,
            data: {
              assignmentId: request.assignmentId ?? null,
              leaseGeneration: request.leaseGeneration ?? 0,
              state: "RUNNING",
              sessionPath: null,
              sessionCursor: null,
              pendingActions: [],
              inputStates: [],
              assistantText: null,
              error: null,
            },
          });
          continue;
        }
        send({ success: true, data: { acknowledged: true } });
      }
    });
    socket.on("error", () => {});
  });
  return {
    control,
    server,
    async listen() { await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(pipePath, resolve);
    }); },
    async close() {
      for (const socket of sockets) socket.destroy();
      await new Promise((resolve) => server.close(resolve));
      if (process.platform !== "win32") rmSync(pipePath, { force: true });
    },
  };
}

const dir = mkdtempSync(join(tmpdir(), "pi-reliability-"));
const sourceDir = join(dir, "source");
mkdirSync(join(sourceDir, "src"), { recursive: true });
writeFileSync(join(sourceDir, "src", "a.txt"), "a\n");
execFileSync("git", ["init"], { cwd: sourceDir, stdio: "ignore" });
execFileSync("git", ["config", "user.name", "Fixture"], { cwd: sourceDir });
execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: sourceDir });
execFileSync("git", ["add", "src"], { cwd: sourceDir });
execFileSync("git", ["commit", "-m", "base"], { cwd: sourceDir, stdio: "ignore" });
const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceDir, encoding: "utf8" }).trim();
const projectPolicy = {
  id: "demo",
  name: "Demo",
  sourcePath: sourceDir,
  policyVersion: "v1",
  allowedRoots: ["src"],
  commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
  activeMinutes: 30,
  repairRounds: 5,
  tokenLimit: 200000,
};
writeFileSync(join(dir, "projects.yaml"),
  'schemaVersion: "0.1"\nprojects:\n'
  + '  - id: demo\n    name: Demo\n    sourcePath: ' + sourceDir.replace(/\\/g, "/") + "\n"
  + '    policyVersion: v1\n    allowedRoots: ["src"]\n'
  + "    commands:\n      - id: check\n        label: Check\n        executable: " + JSON.stringify(process.execPath) + "\n"
  + "        args: [\"--version\"]\n        timeoutMs: 30000\n");
mkdirSync(join(dir, "control", "agent"), { recursive: true });
writeFileSync(join(dir, "control", "agent", "auth.json"), JSON.stringify({ caopi: { type: "api_key", key: randomUUID() } }), { mode: 0o600 });

const workerPipe = process.platform === "win32"
  ? "\\\\.\\pipe\\pi-reliability-" + randomUUID()
  : join(dir, "worker.sock");
const worker = startControlledWorker(workerPipe);
await worker.listen();

// A strict valid plan lets the ambiguity-answer chain finish without any paid upstream.
const upstream = createHttpServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: randomUUID(),
      object: "chat.completion",
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: JSON.stringify({
            title: "Export paid orders",
            summary: "Export this week's paid orders.",
            steps: [
              { key: "export", title: "Export", instruction: "Export the paid orders carefully.", purpose: "implementation", dependsOn: [] },
              { key: "check", title: "Check", instruction: "Check the export works.", purpose: "verification", dependsOn: ["export"] },
            ],
          }),
        },
        finish_reason: "stop",
      }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});
const upstreamPort = await listenHttp(upstream);

let server = null;
let origin = "";
const serverLogs = [];
const cleanEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
  /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(key)));

async function startServer(label) {
  const apiPort = await freePort();
  const brokerPort = await freePort();
  const currentOrigin = `http://127.0.0.1:${apiPort}`;
  const child = spawn(process.execPath, [join(ROOT, "apps/server/dist/index.js")], {
    env: {
      ...cleanEnv,
      PI_SUPERAGENT_HOME: dir,
      PI_SUPERAGENT_PROJECTS: join(dir, "projects.yaml"),
      PI_SUPERAGENT_PORT: String(apiPort),
      PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
      PI_SUPERAGENT_SIMULATED: "1",
      PI_SUPERAGENT_ASSISTANT_HOME_V2: "1",
      PI_SUPERAGENT_UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}/disabled`,
      PI_SUPERAGENT_WORKER_PIPE: workerPipe,
    },
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const log = { label, stdout: "", stderr: "" };
  serverLogs.push(log);
  child.stdout.on("data", (chunk) => { log.stdout += chunk.toString("utf8"); });
  child.stderr.on("data", (chunk) => { log.stderr += chunk.toString("utf8"); });
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const health = await fetch(`${currentOrigin}/api/health`, { signal: AbortSignal.timeout(750) }).catch(() => null);
    if (health?.ok) {
      server = { child, origin: currentOrigin };
      origin = currentOrigin;
      return server;
    }
    if (child.exitCode !== null) break;
    await delay(200);
  }
  throw new Error(`server ${label} did not become ready; stderr=${log.stderr.slice(-1000)}`);
}

async function stopServer({ force = false } = {}) {
  if (!server?.child || server.child.exitCode !== null) return;
  const child = server.child;
  const exited = once(child, "exit");
  child.kill(force ? "SIGKILL" : "SIGTERM");
  const done = await Promise.race([exited.then(() => true), delay(force ? 2000 : 5000, false, { ref: false })]);
  if (!done) {
    child.kill("SIGKILL");
    await Promise.race([exited, delay(3000, false, { ref: false })]);
  }
  server = null;
}

function makeClient(currentOrigin) {
  let headers = {};
  const call = async (method, path, body, options = {}) => {
    const response = await fetch(currentOrigin + path, {
      method,
      headers: {
        origin: currentOrigin,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
        ...headers,
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: options.signal ?? AbortSignal.timeout(30000),
    });
    const text = await response.text();
    let json = null;
    try { json = text ? JSON.parse(text) : null; } catch { /* non-JSON response */ }
    network.push({ actor: "http", method, path: safePath(path), status: response.status });
    return { status: response.status, json, text, headers: response.headers };
  };
  return {
    async login() {
      const secret = readFileSync(join(dir, "control", "panel", "bootstrap.secret"), "utf8").trim();
      const response = await fetch(`${currentOrigin}/api/auth/login`, {
        method: "POST",
        headers: { origin: currentOrigin, "content-type": "application/json" },
        body: JSON.stringify({ secret }),
      });
      network.push({ actor: "login", method: "POST", path: "/api/auth/login", status: response.status });
      if (!response.ok) throw new Error(`login failed: ${response.status}`);
      const cookie = response.headers.get("set-cookie")?.split(";")[0] ?? "";
      const body = await response.json();
      headers = { cookie, "x-csrf-token": body.csrf, "x-superagent-protocol": "0.2" };
      return headers;
    },
    get(path) { return call("GET", path); },
    post(path, body, options) { return call("POST", path, body, options); },
  };
}

const openStore = () => new Store(join(dir, "data", "control.db"));
const approveAndAssign = (ticketId, workerSlot, index) => {
  store.saveProposal(ticketId, {
    goal: `可靠性验收受控工单 ${index}`,
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: ["check"],
    acceptance: [{ id: "A1", text: "受控工单完成。", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["执行受控工单"],
  });
  const contract = compileContract({
    ticketId,
    project: projectPolicy,
    proposal: {
      goal: `可靠性验收受控工单 ${index}`,
      audience: "Operators",
      includedScope: ["src"],
      excludedScope: [],
      allowedRoots: ["src"],
      commandIds: ["check"],
      acceptance: [{ id: "A1", text: "受控工单完成。", required: true }],
      risks: [],
      ambiguities: [],
      steps: ["执行受控工单"],
    },
    baseCommit,
  });
  const mandate = createMandate({
    mandateId: randomUUID(),
    contract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(mandate);
  return store.createAssignment(ticketId, mandate.mandateId, workerSlot);
};
let store = null;
let client = null;
let browser = null;
let stopScenario = null;
let crashScenario = null;
let acceptanceScenario = null;
let finalStopPayload = null;
let beforeCrashReceiptCounts = null;
let callsBeforeCrash = 0;
let queuedApprovalIds = [];
let acceptancePassesBeforeCrash = 0;
let acceptedCountBeforeCrash = 0;
let bootstrapSecret = "";

try {
  await startServer("initial");
  client = makeClient(origin);
  await client.login();
  bootstrapSecret = readFileSync(join(dir, "control", "panel", "bootstrap.secret"), "utf8").trim();
  store = openStore();
  if (!store.getFeatureFlags().assistant || !store.getFeatureFlags().assistantOrchestrator) {
    store.setFeatureFlag("assistant", true);
    store.setFeatureFlag("assistantOrchestrator", true);
  }
  const source = new LocalPanelSource(store);

  // ---- Seed the multi-ticket stop target and prove it through the real assistant page.
  const assistantSession = store.openAssistantSession({
    scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"],
  });
  const stopTitle = "可靠性验收：多票停止";
  const stopPlan = store.createAssistantPlan({
    sessionId: assistantSession.id,
    projectId: "demo",
    actor: "Administrator",
    title: stopTitle,
    summary: "核对确认失效、逐票部分失败与安全重试。",
    steps: [
      { stepKey: "s1", title: "执行当前步骤", instruction: "执行可靠性验收当前步骤并保留完整证据。", purpose: "implementation", dependsOn: [] },
      { stepKey: "s2", title: "后续步骤二", instruction: "等待第一步成功后再执行第二步。", purpose: "implementation", dependsOn: ["s1"] },
      { stepKey: "s3", title: "后续步骤三", instruction: "等待第二步成功后再执行第三步。", purpose: "verification", dependsOn: ["s2"] },
    ],
  });
  const stopItem = store.listWorkItemsByProject("demo").find((item) => item.title === stopTitle);
  if (!stopItem) throw new Error("stop fixture did not register its work item");
  const stopSteps = store.listAssistantPlanSteps(stopPlan.plan.id);
  store.updateAssistantPlanStep(stopSteps[0].id, { status: "RUNNING" });
  const ticketA = source.submit({
    projectId: "demo",
    requestText: "执行可靠性验收当前步骤并保留完整证据。",
    actor: "Administrator",
    eventId: "p1-reliability-stop-a",
    metadata: {
      createdBy: "assistant",
      sessionId: assistantSession.id,
      planId: stopPlan.plan.id,
      stepId: stopSteps[0].id,
      stepKey: stopSteps[0].stepKey,
    },
  });
  store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE ticket_id=?").run(ticketA.ticketId);
  store.updateAssistantPlanStep(stopSteps[0].id, { ticketId: ticketA.ticketId, status: "RUNNING" });
  const assignmentA = approveAndAssign(ticketA.ticketId, "worker-1", "A");
  const stopItemSnapshot = {
    ...store.getWorkItem(stopItem.id),
    revision: store.latestWorkItemRevision(stopItem.id).revision,
  };
  const initialPreview = (await client.get(`/api/assistant/work-items/${stopItem.id}/stop-preview`)).json;
  check(
    "stop-preview-initial",
    initialPreview?.inFlightTickets?.length === 1
      && initialPreview.inFlightTickets[0].ticketId === ticketA.ticketId
      && initialPreview.undispatchedStepIds.length === 2
      && initialPreview.canConfirm === true,
    `inFlight=${initialPreview?.inFlightTickets?.length} undispatched=${initialPreview?.undispatchedStepIds?.length}`,
  );

  browser = await chromium.launch({ headless: true });
  const browserContext = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  const page = await browserContext.newPage();
  page.on("response", (response) => {
    if (!response.url().startsWith(origin)) return;
    network.push({
      actor: "browser",
      method: response.request().method(),
      path: safePath(response.url()),
      status: response.status(),
    });
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.locator("#secret").fill(bootstrapSecret);
  await page.getByRole("button", { name: "登录" }).click();
  await page.locator(".assistant-focus").waitFor({ timeout: 15000 });
  await waitUntil(async () => (await page.locator(".assistant-focus").textContent())?.includes(stopTitle));
  check(
    "browser-home-focus",
    (await page.locator(".assistant-focus").textContent())?.includes(stopTitle) === true,
    "Pi SuperAgent home focused the isolated target",
  );
  await page.locator(".assistant-focus button").filter({ hasText: "详情" }).click();
  await page.locator(".evidence-drawer .stop-panel").waitFor({ timeout: 10000 });
  await waitUntil(async () => (await page.locator(".stop-panel").textContent())?.includes("未派发步骤 2 项"));
  const radios = page.locator('.evidence-drawer input[name="stop-scope"]');
  const initialRadios = await radios.evaluateAll((nodes) => nodes.map((node) => node.checked));
  check(
    "browser-stop-not-prechecked",
    initialRadios.length === 2 && initialRadios.every((checked) => checked === false),
    `radios=${JSON.stringify(initialRadios)}`,
  );
  await radios.nth(1).check();
  await page.screenshot({
    path: join(EVIDENCE_DIR, "p1-stop-preview.png"),
    fullPage: true,
  });

  // Add a second in-flight Ticket while the page still holds the first preview. The user's click
  // must receive a 409, the page must refresh the exact new set, and no worker may be called.
  const ticketB = source.submit({
    projectId: "demo",
    requestText: "重试当前步骤的第二张在途工单。",
    actor: "Administrator",
    eventId: "p1-reliability-stop-b",
    metadata: {
      createdBy: "assistant",
      sessionId: assistantSession.id,
      planId: stopPlan.plan.id,
      stepId: stopSteps[0].id,
      stepKey: stopSteps[0].stepKey,
    },
  });
  store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE ticket_id=?").run(ticketB.ticketId);
  store.updateAssistantPlanStep(stopSteps[0].id, { ticketId: ticketB.ticketId, status: "RUNNING" });
  const assignmentB = approveAndAssign(ticketB.ticketId, "worker-2", "B");
  worker.control.failOnceTicket = ticketB.ticketId;
  const stopPath = `/api/assistant/work-items/${stopItem.id}/stop`;
  const staleResponsePromise = page.waitForResponse((response) =>
    response.request().method() === "POST" && safePath(response.url()) === stopPath && response.status() === 409,
  );
  await page.getByRole("button", { name: "确认停止" }).click();
  const staleResponse = await staleResponsePromise;
  const staleBody = await staleResponse.json();
  const freshPreview = staleBody.preview;
  await page.locator('.stop-panel [role="alert"]').waitFor({ timeout: 10000 });
  await waitUntil(async () => (await page.locator(".stop-panel").textContent())?.includes("在途工单 2 张"));
  const staleText = await page.locator(".stop-panel").textContent();
  check(
    "stop-confirmation-stale-rebind",
    staleResponse.status() === 409
      && staleBody.error?.code === "STOP_CONFIRMATION_STALE"
      && freshPreview?.inFlightTickets?.length === 2
      && staleText?.includes("已载入最新预览")
      && stopCalls.length === 0
      && Number(store.db.prepare("SELECT COUNT(*) AS c FROM stop_confirmations WHERE item_id=?").get(stopItem.id).c) === 0,
    `status=409 inFlight=${freshPreview?.inFlightTickets?.length} workerCalls=${stopCalls.length} confirmations=0`,
  );
  await page.screenshot({
    path: join(EVIDENCE_DIR, "p1-stop-stale-refresh.png"),
    fullPage: true,
  });

  finalStopPayload = {
    revision: freshPreview.revision,
    mode: "stopIncludingInFlight",
    ticketIds: freshPreview.inFlightTickets.map((ticket) => ticket.ticketId),
    confirmToken: freshPreview.confirmToken,
  };
  await radios.nth(1).check();
  const stopResponsePromise = page.waitForResponse((response) =>
    response.request().method() === "POST" && safePath(response.url()) === stopPath && response.status() === 200,
  );
  await page.getByRole("button", { name: "确认停止" }).click();
  const stopResponse = await stopResponsePromise;
  const stopBody = await stopResponse.json();
  await waitUntil(async () => (await page.locator(".stop-result").count()) > 0);
  await waitUntil(async () => (await page.locator(".stop-result").textContent())?.includes("仍有 1 项在执行"));
  const partialText = await page.locator(".stop-result").textContent();
  const outcomeA = stopBody.outcomes.find((outcome) => outcome.ticketId === ticketA.ticketId);
  const outcomeB = stopBody.outcomes.find((outcome) => outcome.ticketId === ticketB.ticketId);
  check(
    "multi-ticket-partial-stop",
    stopBody.execution?.ok === true
      && stopBody.execution.stillRunning === 1
      && stopBody.execution.fullyCancelled === false
      && stopBody.execution.cancelledSteps === 2
      && outcomeA?.result === "stopped"
      && outcomeB?.result === "failed"
      && partialText?.includes("已停止")
      && partialText?.includes("失败")
      && partialText?.includes(ticketB.ticketId),
    `stillRunning=${stopBody.execution?.stillRunning} cancelledSteps=${stopBody.execution?.cancelledSteps} A=${outcomeA?.result} B=${outcomeB?.result}`,
  );
  check(
    "multi-ticket-partial-db",
    store.getTask(ticketA.ticketId).state === "CANCELLED"
      && store.getTask(ticketB.ticketId).state === "PREPARING"
      && store.getAssistantPlan(stopPlan.plan.id).status === "CANCELLED"
      && store.listAssistantPlanSteps(stopPlan.plan.id).slice(1).every((step) => step.status === "SKIPPED"),
    `A=${store.getTask(ticketA.ticketId).state} B=${store.getTask(ticketB.ticketId).state} plan=${store.getAssistantPlan(stopPlan.plan.id).status}`,
  );
  await page.screenshot({
    path: join(EVIDENCE_DIR, "p1-stop-partial-receipt.png"),
    fullPage: true,
  });

  const retryPath = `${stopPath}/retry`;
  const retryResponsePromise = page.waitForResponse((response) =>
    response.request().method() === "POST" && safePath(response.url()) === retryPath && response.status() === 200,
  );
  await page.getByRole("button", { name: /重试未确认工单/ }).click();
  const retryResponse = await retryResponsePromise;
  const retryBody = await retryResponse.json();
  await waitUntil(async () =>
    (await page.locator(".stop-panel").textContent())?.includes("停止重试完成：逐票回执均已确认停止，最新预览没有在途工单。"));
  await page.screenshot({
    path: join(EVIDENCE_DIR, "p1-stop-retry-complete.png"),
    fullPage: true,
  });

  const stopConfirmation = store.latestStopConfirmation(stopItem.id, freshPreview.revision);
  const confirmationId = stopConfirmation?.id;
  const aReceipts = confirmationId
    ? store.listStopReceipts(confirmationId).filter((receipt) => receipt.ticketId === ticketA.ticketId).map((receipt) => receipt.result)
    : [];
  const bReceipts = confirmationId
    ? store.listStopReceipts(confirmationId).filter((receipt) => receipt.ticketId === ticketB.ticketId).map((receipt) => receipt.result)
    : [];
  check(
    "stop-retry-safe-idempotent",
    retryResponse.status() === 200
      && retryBody.outcomes?.length === 1
      && retryBody.outcomes[0]?.ticketId === ticketB.ticketId
      && retryBody.outcomes[0]?.result === "stopped"
      && store.getTask(ticketA.ticketId).state === "CANCELLED"
      && store.getTask(ticketB.ticketId).state === "CANCELLED"
      && JSON.stringify(aReceipts) === JSON.stringify(["processing", "stopped"])
      && JSON.stringify(bReceipts) === JSON.stringify(["processing", "failed", "processing", "stopped"])
      // Both confirmed Tickets are attempted exactly once; a retry touches only B. The initial
      // two calls may follow either SQLite-visible order, so compare them as a multiset.
      && stopCalls.length === 3
      && stopCalls[2] === ticketB.ticketId
      && JSON.stringify([...stopCalls].sort()) === JSON.stringify([
        ticketA.ticketId,
        ticketB.ticketId,
        ticketB.ticketId,
      ].sort()),
    `A=${ticketA.ticketId} receipts=${aReceipts.join(">")} B=${ticketB.ticketId} receipts=${bReceipts.join(">")} calls=${JSON.stringify(stopCalls)} status=${retryResponse.status()} retryableBefore=${JSON.stringify(retryBody.retryableBefore)} outcomes=${JSON.stringify(retryBody.outcomes)} states=${store.getTask(ticketA.ticketId).state}/${store.getTask(ticketB.ticketId).state}`,
  );

  // Keyboard close/reopen restores focus, re-reads server facts, and shows the persisted receipt events.
  await page.keyboard.press("Escape");
  await page.locator(".evidence-drawer").waitFor({ state: "hidden", timeout: 5000 });
  const focusText = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  await page.keyboard.press("Enter");
  await page.locator(".evidence-drawer").waitFor({ timeout: 10000 });
  const persistedReceiptVisible = await waitUntil(async () =>
    (await page.locator(".evidence-drawer").textContent())?.includes("ticket_stop_receipt"));
  await page.screenshot({
    path: join(EVIDENCE_DIR, "p1-stop-receipt-after-reopen.png"),
    fullPage: true,
  });
  const browserStopResponses = network
    .filter((entry) => entry.actor === "browser" && entry.path.startsWith(stopPath))
    .map((entry) => `${entry.method} ${entry.path} ${entry.status}`);
  check(
    "browser-keyboard-and-request-evidence",
    focusText.includes("详情")
      && persistedReceiptVisible === true
      && browserStopResponses.some((line) => line.endsWith(" 409"))
      && browserStopResponses.filter((line) => line.endsWith(" 200")).length >= 2
      && existsSync(join(EVIDENCE_DIR, "p1-stop-stale-refresh.png"))
      && existsSync(join(EVIDENCE_DIR, "p1-stop-partial-receipt.png"))
      && existsSync(join(EVIDENCE_DIR, "p1-stop-retry-complete.png")),
    `focus="${focusText}" network=${browserStopResponses.join(",")}`,
  );
  await browser.close();
  browser = null;

  // ---- Ambiguity pauses before creating a plan; the explicit answer resumes the same draft.
  const plansBeforeAmbiguous = Number(store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plans").get().c);
  const sessionResponse = await client.post("/api/assistant/sessions", { scope: "project", projectId: "demo" });
  const ambiguitySessionId = sessionResponse.json?.session?.id;
  const ambiguous = await client.post(`/api/assistant/sessions/${ambiguitySessionId}/messages`, {
    content: "/plan demo 把所有订单都导出并发送给大家",
    idempotencyKey: "p1-reliability-ambiguous",
  });
  const draft = store.getOpenGoalDraftForSession(ambiguitySessionId, "Administrator");
  const plansAfterAmbiguous = Number(store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plans").get().c);
  check(
    "ambiguity-pauses-without-plan",
    ambiguous.status === 200
      && /[？?]/.test(ambiguous.json?.reply?.content ?? "")
      && draft?.status === "OPEN"
      && plansAfterAmbiguous === plansBeforeAmbiguous,
    `question=${/[？?]/.test(ambiguous.json?.reply?.content ?? "")} draft=${draft?.status ?? "none"} plans=${plansBeforeAmbiguous}->${plansAfterAmbiguous}`,
  );
  const answered = await client.post(`/api/assistant/sessions/${ambiguitySessionId}/messages`, {
    content: "只导出本周已付款的订单",
    idempotencyKey: "p1-reliability-answer",
  });
  const plansAfterAnswer = Number(store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plans").get().c);
  const resolvedDraft = draft
    ? store.db.prepare("SELECT status FROM goal_drafts WHERE id=?").get(draft.id)
    : null;
  check(
    "ambiguity-answer-creates-one-plan",
    answered.status === 200
      && plansAfterAnswer === plansBeforeAmbiguous + 1
      && resolvedDraft?.status === "ANSWERED",
    `status=${answered.status} plans=${plansAfterAmbiguous}->${plansAfterAnswer} draft=${resolvedDraft?.status ?? "none"}`,
  );

  // ---- Overall acceptance: explicit pass, replay, invalidation, re-verification.
  const acceptedTicket = source.submit({
    projectId: "demo",
    requestText: "整体验收候选工单：交付与证据必须绑定同一版本。",
    actor: "Administrator",
    eventId: "p1-reliability-accept-ticket",
  });
  store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE ticket_id=?").run(acceptedTicket.ticketId);
  const acceptedMapping = store.db.prepare(
    "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
  ).get(acceptedTicket.ticketId);
  const acceptanceItemId = acceptedMapping.item_id;
  const acceptanceRevision = Number(acceptedMapping.revision);
  const workspaceConfig = loadConfig({
    rootDir: ROOT,
    env: {
      PI_SUPERAGENT_HOME: dir,
      PI_SUPERAGENT_PROJECTS: join(dir, "projects.yaml"),
    },
  });
  const workspaceProject = workspaceConfig.projects.find((project) => project.id === "demo");
  if (!workspaceProject) throw new Error("acceptance fixture project is missing from isolated config");
  const workspaces = new WorkspaceManager(workspaceConfig);
  const acceptanceProposal = {
    goal: "整体验收候选工单：交付与证据必须绑定同一版本。",
    audience: "Operators",
    includedScope: ["src"],
    excludedScope: [],
    allowedRoots: ["src"],
    commandIds: ["check"],
    acceptance: [{ id: "A1", text: "检查通过。", required: true }],
    risks: [],
    ambiguities: [],
    steps: ["交付候选版本"],
  };
  store.saveProposal(acceptedTicket.ticketId, acceptanceProposal);
  const acceptanceContract = compileContract({
    ticketId: acceptedTicket.ticketId,
    project: workspaceProject,
    proposal: acceptanceProposal,
    baseCommit,
  });
  const acceptanceMandate = createMandate({
    mandateId: randomUUID(),
    contract: acceptanceContract,
    confirmedBy: "Administrator",
    confirmedAt: new Date().toISOString(),
  });
  store.saveContractAndQueue(acceptanceMandate);
  const acceptanceAssignment = store.createAssignment(acceptedTicket.ticketId, acceptanceMandate.mandateId, "worker-4");
  const prepared = await workspaces.prepare(acceptanceMandate, workspaceProject);
  writeFileSync(join(prepared.workspacePath, "src", "a.txt"), "delivered\n");
  const candidate = await workspaces.createCandidate(acceptanceMandate, workspaceProject);
  const finalHead = candidate.finalHead;
  const finalTree = candidate.finalTree;
  store.updateAssignment(acceptanceAssignment.id, {
    workspaceDigest: candidate.workspaceDigest,
    state: "DELIVERED",
  });
  store.updateTask(acceptedTicket.ticketId, {
    state: "DELIVERED",
    activeAssignmentId: null,
    failureReason: null,
  });
  const acceptanceLogPath = join(dir, "p1-verification.log");
  writeFileSync(acceptanceLogPath, "PASS\n");
  const acceptanceLogSha256 = sha256("PASS\n");
  const acceptanceCheckRun = {
    id: randomUUID(),
    ticketId: acceptedTicket.ticketId,
    assignmentId: acceptanceAssignment.id,
    finalHead,
    finalTree,
    commandId: "check",
    status: "PASS",
    exitCode: 0,
    logPath: acceptanceLogPath,
    logSha256: acceptanceLogSha256,
    startedAt: new Date().toISOString(),
    endedAt: new Date().toISOString(),
  };
  store.recordCheckRun(acceptanceCheckRun);
  store.recordEvidence({
    id: `ev-${acceptedTicket.ticketId}`,
    ticketId: acceptedTicket.ticketId,
    kind: "verification_log",
    path: acceptanceLogPath,
    sha256: acceptanceLogSha256,
    finalHead,
    finalTree,
    checkRunId: acceptanceCheckRun.id,
    valid: true,
    createdAt: new Date().toISOString(),
  });
  store.saveReviewReport({
    schemaVersion: "0.1",
    ticketId: acceptedTicket.ticketId,
    finalHead,
    finalTree,
    checkRunIds: [acceptanceCheckRun.id],
    overall: "PASS",
    acceptance: [{ id: "A1", status: "PASS", reason: "Raw check passed." }],
    issues: [],
  });
  store.recordDeliveryFact({
    ticketId: acceptedTicket.ticketId,
    kind: "delivered",
    finalHead,
    finalTree,
    sourceId: "p1-reliability-accepted-delivery",
    occurredAt: new Date().toISOString(),
  });
  acceptanceScenario = {
    itemId: acceptanceItemId,
    revision: acceptanceRevision,
    ticketId: acceptedTicket.ticketId,
    finalHead,
    finalTree,
  };
  const acceptancePath = `/api/assistant/work-items/${acceptanceItemId}/overall-acceptance`;
  const firstAcceptance = await client.post(acceptancePath, { revision: acceptanceRevision });
  const acceptedDetail = (await client.get(`/api/assistant/work-items/${acceptanceItemId}`)).json;
  const homeAccepted = (await client.get("/api/assistant/home?period=today")).json;
  acceptedCountBeforeCrash = homeAccepted.counts.accepted;
  acceptancePassesBeforeCrash = store.listWorkItemEvents({ itemId: acceptanceItemId, kind: "overall_acceptance_passed" }).length;
  check(
    "overall-acceptance-explicit-pass",
    firstAcceptance.status === 200
      && firstAcceptance.json?.execution?.passed === true
      && acceptedDetail?.item?.state === "ACCEPTED"
      && acceptedCountBeforeCrash >= 1
      && acceptancePassesBeforeCrash === 1,
    `passed=${firstAcceptance.json?.execution?.passed} state=${acceptedDetail?.item?.state} todayAccepted=${acceptedCountBeforeCrash}`,
  );

  // ---- Two different approvals for the same target/ticket remain distinct in the durable outbox.
  for (const suffix of ["alpha", "beta"]) {
    store.appendWorkItemEvent({
      itemId: stopItemSnapshot.id,
      revision: stopItemSnapshot.revision,
      kind: "ticket_state_changed",
      actor: "system",
      sourceKind: "approval",
      sourceId: `approval-hash-${suffix}`,
      payload: { to: "WAITING_USER", ticketId: ticketA.ticketId, approvalHash: `hash-${suffix}` },
    });
  }
  const approvalOutbox = store.listNotificationOutbox("QUEUED").filter((row) =>
    row.factId.includes("approval-hash-alpha") || row.factId.includes("approval-hash-beta"));
  queuedApprovalIds = approvalOutbox.map((row) => row.id);
  const alphaIntent = buildNotificationIntent({
    recipient: "Administrator", channel: "panel", targetItemId: stopItemSnapshot.id,
    targetTicketId: ticketA.ticketId, factId: "approval-hash-alpha", kind: "decision_needed",
  }).intent;
  const betaIntent = buildNotificationIntent({
    recipient: "Administrator", channel: "panel", targetItemId: stopItemSnapshot.id,
    targetTicketId: ticketA.ticketId, factId: "approval-hash-beta", kind: "decision_needed",
  }).intent;
  check(
    "pending-approvals-not-swallowed",
    approvalOutbox.length === 2
      && approvalOutbox.every((row) => row.kind === "decision_needed")
      && new Set(approvalOutbox.map((row) => row.dedupKey)).size === 2
      && alphaIntent?.dedupKey !== betaIntent?.dedupKey,
    `queued=${approvalOutbox.length} distinctKeys=${new Set(approvalOutbox.map((row) => row.dedupKey)).size}`,
  );
  const allQueuedBeforeCrash = store.listNotificationOutbox("QUEUED");
  const allQueuedBeforeCrashIds = allQueuedBeforeCrash.map((row) => row.id);

  // ---- Crash in the middle of a confirmed stop: the durable processing receipt survives and is
  // never upgraded to stopped by the restart path.
  const crashTicket = source.submit({
    projectId: "demo",
    requestText: "崩溃回执验收工单：停止请求中断后不得伪装为已停止。",
    actor: "Administrator",
    eventId: "p1-reliability-crash-ticket",
  });
  store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE ticket_id=?").run(crashTicket.ticketId);
  const crashMapping = store.db.prepare(
    "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
  ).get(crashTicket.ticketId);
  const crashAssignment = approveAndAssign(crashTicket.ticketId, "worker-3", "Crash");
  crashScenario = {
    itemId: crashMapping.item_id,
    revision: Number(crashMapping.revision),
    ticketId: crashTicket.ticketId,
    assignmentId: crashAssignment.id,
  };
  const crashPreview = (await client.get(`/api/assistant/work-items/${crashScenario.itemId}/stop-preview`)).json;
  const crashPayload = {
    revision: crashScenario.revision,
    mode: "stopIncludingInFlight",
    ticketIds: [crashTicket.ticketId],
    confirmToken: crashPreview.confirmToken,
  };
  crashScenario.payload = crashPayload;
  worker.control.holdTicket = crashTicket.ticketId;
  const crashRequest = client.post(
    `/api/assistant/work-items/${crashScenario.itemId}/stop`,
    crashPayload,
  ).catch((error) => ({ crashTransportError: error instanceof Error ? error.message : String(error) }));
  const held = await waitUntil(() =>
    workerEvents.some((event) => event.type === "stop-held" && event.ticketId === crashTicket.ticketId), 15000);
  const preKillConfirmation = store.latestStopConfirmation(crashScenario.itemId, crashScenario.revision);
  const preKillReceipt = preKillConfirmation
    ? store.latestStopReceiptForConfirmation(preKillConfirmation.id, crashTicket.ticketId)
    : null;
  check(
    "crash-request-reached-controlled-worker",
    held !== null
      && preKillReceipt?.result === "processing"
      && store.getTask(crashTicket.ticketId).state === "PREPARING",
    `held=${held !== null} receipt=${preKillReceipt?.result ?? "none"} task=${store.getTask(crashTicket.ticketId).state}`,
  );
  callsBeforeCrash = stopCalls.length;
  beforeCrashReceiptCounts = {
    stop: confirmationId ? store.listStopReceipts(confirmationId).length : 0,
    crash: preKillConfirmation ? store.listStopReceipts(preKillConfirmation.id).length : 0,
  };
  store.close();
  store = null;
  await stopServer({ force: true });
  await Promise.race([crashRequest, delay(3000, false, { ref: false })]);
  store = openStore();
  const postKillReceipts = preKillConfirmation ? store.listStopReceipts(preKillConfirmation.id) : [];
  check(
    "crash-processing-receipt-persisted",
    postKillReceipts.length === 1
      && postKillReceipts[0]?.result === "processing"
      && store.getTask(crashTicket.ticketId).state === "PREPARING",
    `receipts=${postKillReceipts.map((receipt) => receipt.result).join(">")} task=${store.getTask(crashTicket.ticketId).state}`,
  );
  const killedLease = store.db.prepare(
    "SELECT owner_id, expires_at FROM leases WHERE name='control-plane'",
  ).get();
  const leaseExpired = await waitUntil(() => {
    const row = store.db.prepare(
      "SELECT expires_at FROM leases WHERE name='control-plane'",
    ).get();
    return !row || Date.parse(row.expires_at) <= Date.now();
  }, 25000, 250);
  check(
    "crash-lease-fencing-expires-before-restart",
    Boolean(killedLease?.owner_id) && leaseExpired === true,
    `leaseExpiresAt=${killedLease?.expires_at ?? "none"} expired=${leaseExpired === true}`,
  );
  store.close();
  store = null;

  // ---- Restart on the same database and verify idempotency of every already-completed action.
  await startServer("restart");
  store = openStore();
  client = makeClient(origin);
  await client.login();
  const crashReceiptsAfterRestart = preKillConfirmation ? store.listStopReceipts(preKillConfirmation.id) : [];
  const crashTaskAfterRestart = store.getTask(crashTicket.ticketId);
  const crashRetry = await client.post(
    `/api/assistant/work-items/${crashScenario.itemId}/stop/retry`,
    crashPayload,
  );
  check(
    "crash-receipt-conservative-after-restart",
    crashTaskAfterRestart.state === "INTERRUPTED"
      && crashTaskAfterRestart.activeAssignmentId === null
      && crashReceiptsAfterRestart.length === 1
      && crashReceiptsAfterRestart[0]?.result === "processing"
      && crashRetry.status === 409
      && crashRetry.json?.error?.code === "STOP_NOT_RETRYABLE"
      && stopCalls.length === callsBeforeCrash,
    `task=${crashTaskAfterRestart.state} receipt=${crashReceiptsAfterRestart.map((receipt) => receipt.result).join(">")} retry=${crashRetry.status}/${crashRetry.json?.error?.code} workerCalls=${stopCalls.length}`,
  );

  const replayStop = await client.post(stopPath, finalStopPayload);
  const replayReceiptCount = confirmationId ? store.listStopReceipts(confirmationId).length : -1;
  check(
    "stop-replay-idempotent-after-restart",
    replayStop.status === 200
      && replayStop.json?.replayed === true
      && replayStop.json?.outcomes?.length === 2
      && replayStop.json.outcomes.every((outcome) => outcome.result === "stopped")
      && stopCalls.length === callsBeforeCrash
      && replayReceiptCount === beforeCrashReceiptCounts.stop,
    `replayed=${replayStop.json?.replayed} outcomes=${replayStop.json?.outcomes?.length} receipts=${replayReceiptCount} workerCalls=${stopCalls.length}`,
  );

  const replayAcceptance = await client.post(acceptancePath, { revision: acceptanceRevision });
  const passEventsAfterReplay = store.listWorkItemEvents({
    itemId: acceptanceItemId,
    kind: "overall_acceptance_passed",
  }).length;
  check(
    "overall-acceptance-replay-idempotent-after-restart",
    replayAcceptance.status === 200
      && replayAcceptance.json?.execution?.passed === true
      && passEventsAfterReplay === acceptancePassesBeforeCrash,
    `passed=${replayAcceptance.json?.execution?.passed} passEvents=${acceptancePassesBeforeCrash}->${passEventsAfterReplay}`,
  );

  const queuedAfterRestart = store.listNotificationOutbox("QUEUED");
  const queuedIdsAfterRestart = queuedAfterRestart.map((row) => row.id);
  const approvalIdsAfterRestart = queuedAfterRestart
    .filter((row) => queuedApprovalIds.includes(row.id))
    .map((row) => row.id);
  const preservedQueuedIds = allQueuedBeforeCrashIds.filter((id) => queuedIdsAfterRestart.includes(id));
  const addedQueued = queuedAfterRestart.filter((row) => !allQueuedBeforeCrashIds.includes(row.id));
  check(
    "notification-outbox-survives-restart",
    approvalIdsAfterRestart.length === queuedApprovalIds.length
      && queuedApprovalIds.every((id) => approvalIdsAfterRestart.includes(id))
      && preservedQueuedIds.length === allQueuedBeforeCrashIds.length
      && new Set(queuedAfterRestart.map((row) => row.dedupKey)).size === queuedAfterRestart.length,
    `queuedBefore=${allQueuedBeforeCrash.length} preserved=${preservedQueuedIds.length} added=${addedQueued.map((row) => row.kind).join(",") || "none"} approvals=${queuedApprovalIds.length}`,
  );

  // Controlled panel notifier: every queued channel message is delivered once, then replay sends nothing.
  const delivered = [];
  const panelAdapter = async (message) => {
    delivered.push({ id: message.id, factId: message.factId, kind: message.kind });
    return true;
  };
  const firstDispatch = await dispatchOutbox(store, { panel: panelAdapter });
  const firstDeliveredCount = delivered.length;
  const approvalDeliveries = delivered.filter((entry) =>
    entry.factId.includes("approval-hash-alpha") || entry.factId.includes("approval-hash-beta"));
  const secondDispatch = await dispatchOutbox(store, { panel: panelAdapter });
  check(
    "notification-idempotent-dispatch-and-approvals",
    firstDispatch.sent === queuedAfterRestart.length
      && firstDispatch.failed === 0
      && approvalDeliveries.length === 2
      && new Set(approvalDeliveries.map((entry) => entry.factId)).size === 2
      && secondDispatch.sent === 0
      && delivered.length === firstDeliveredCount,
    `sent=${firstDispatch.sent} approvals=${approvalDeliveries.map((entry) => entry.kind).join(",")} replaySent=${secondDispatch.sent}`,
  );

  // A later approval is a new fact and must not be suppressed by the earlier sent/read facts.
  store.appendWorkItemEvent({
    itemId: stopItemSnapshot.id,
    revision: stopItemSnapshot.revision,
    kind: "ticket_state_changed",
    actor: "system",
    sourceKind: "approval",
    sourceId: "approval-hash-gamma",
    payload: { to: "WAITING_USER", ticketId: ticketA.ticketId, approvalHash: "hash-gamma" },
  });
  const gammaQueued = store.listNotificationOutbox("QUEUED").filter((row) => row.factId.includes("approval-hash-gamma"));
  const gammaDispatch = await dispatchOutbox(store, { panel: panelAdapter });
  check(
    "new-approval-not-suppressed-by-old-sent-facts",
    gammaQueued.length === 1
      && gammaDispatch.sent === 1
      && delivered.filter((entry) => entry.factId.includes("approval-hash-gamma")).length === 1,
    `queued=${gammaQueued.length} sent=${gammaDispatch.sent}`,
  );

  // ---- Candidate invalidation removes ACCEPTED and rolls back today's accepted statistic.
  const postRestartHome = (await client.get("/api/assistant/home?period=today")).json;
  check(
    "restart-preserves-accepted-statistics",
    postRestartHome.counts.accepted === acceptedCountBeforeCrash,
    `before=${acceptedCountBeforeCrash} after=${postRestartHome.counts.accepted}`,
  );

  browser = await chromium.launch({ headless: true });
  const statsContext = await browser.newContext({ viewport: { width: 1360, height: 1000 } });
  const statsPage = await statsContext.newPage();
  statsPage.on("response", (response) => {
    if (!response.url().startsWith(origin)) return;
    network.push({
      actor: "browser-restart",
      method: response.request().method(),
      path: safePath(response.url()),
      status: response.status(),
    });
  });
  await statsPage.goto(origin, { waitUntil: "domcontentloaded" });
  if (await statsPage.locator("#secret").count()) {
    await statsPage.locator("#secret").fill(bootstrapSecret);
    await statsPage.getByRole("button", { name: "登录" }).click();
  }
  await statsPage.locator(".metric-row").waitFor({ timeout: 15000 });
  const acceptedButton = statsPage.locator(".metric-button").filter({ hasText: "已验收" });
  await waitUntil(async () => (await acceptedButton.locator("strong").textContent()) === String(acceptedCountBeforeCrash));
  const acceptedShownBefore = await acceptedButton.locator("strong").textContent();
  await statsPage.screenshot({
    path: join(EVIDENCE_DIR, "p1-home-accepted.png"),
    fullPage: true,
  });

  store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(acceptedTicket.ticketId);
  store.recordDeliveryFact({
    ticketId: acceptedTicket.ticketId,
    kind: "delivery_invalidated",
    finalHead,
    finalTree,
    sourceId: "p1-reliability-invalidation",
    occurredAt: new Date().toISOString(),
  });
  const invalidatedDetail = (await client.get(`/api/assistant/work-items/${acceptanceItemId}`)).json;
  const invalidatedHome = (await client.get("/api/assistant/home?period=today")).json;
  await statsPage.reload({ waitUntil: "domcontentloaded" });
  await statsPage.locator(".metric-row").waitFor({ timeout: 15000 });
  await waitUntil(async () => (await acceptedButton.locator("strong").textContent()) === String(acceptedCountBeforeCrash - 1));
  const acceptedShownAfter = await acceptedButton.locator("strong").textContent();
  await statsPage.screenshot({
    path: join(EVIDENCE_DIR, "p1-home-invalidated.png"),
    fullPage: true,
  });
  const failedAcceptance = await client.post(acceptancePath, { revision: acceptanceRevision });
  check(
    "candidate-invalidation-decrements-statistics",
    invalidatedDetail?.item?.state !== "ACCEPTED"
      && invalidatedDetail?.item?.blockers?.length > 0
      && invalidatedHome.counts.accepted === acceptedCountBeforeCrash - 1
      && acceptedShownBefore === String(acceptedCountBeforeCrash)
      && acceptedShownAfter === String(acceptedCountBeforeCrash - 1)
      && failedAcceptance.status === 200
      && failedAcceptance.json?.execution?.passed === false,
    `state=${invalidatedDetail?.item?.state} blockers=${invalidatedDetail?.item?.blockers?.length} uiAccepted=${acceptedShownBefore}->${acceptedShownAfter} rerunPassed=${failedAcceptance.json?.execution?.passed}`,
  );

  // Restore evidence and prove that only a fresh explicit overall acceptance returns ACCEPTED.
  store.db.prepare("UPDATE evidence SET valid=1 WHERE ticket_id=?").run(acceptedTicket.ticketId);
  store.recordDeliveryFact({
    ticketId: acceptedTicket.ticketId,
    kind: "delivered",
    finalHead,
    finalTree,
    sourceId: "p1-reliability-redelivery",
    occurredAt: new Date().toISOString(),
  });
  // Delivery invalidation made the previous review report unusable. A restored
  // candidate needs a fresh legal review report bound to the same final
  // commit/tree; the overall acceptance gate must not be weakened to skip it.
  store.saveReviewReport({
    schemaVersion: "0.1",
    ticketId: acceptedTicket.ticketId,
    finalHead,
    finalTree,
    checkRunIds: [acceptanceCheckRun.id],
    overall: "PASS",
    acceptance: [{ id: "A1", status: "PASS", reason: "Raw check passed." }],
    issues: [],
  });
  const recoveredAcceptance = await client.post(acceptancePath, { revision: acceptanceRevision });
  const recoveredHome = (await client.get("/api/assistant/home?period=today")).json;
  const outcomeHistory = store.listWorkItemEvents({ itemId: acceptanceItemId })
    .filter((event) => event.kind === "overall_acceptance_passed" || event.kind === "overall_acceptance_failed")
    .map((event) => event.kind);
  await statsPage.reload({ waitUntil: "domcontentloaded" });
  await statsPage.locator(".metric-row").waitFor({ timeout: 15000 });
  await waitUntil(async () => (await acceptedButton.locator("strong").textContent()) === String(acceptedCountBeforeCrash));
  await statsPage.screenshot({
    path: join(EVIDENCE_DIR, "p1-home-reaccepted.png"),
    fullPage: true,
  });
  check(
    "candidate-reverification-restores-statistics-with-history",
    recoveredAcceptance.status === 200
      && recoveredAcceptance.json?.execution?.passed === true
      && recoveredHome.counts.accepted === acceptedCountBeforeCrash
      && JSON.stringify(outcomeHistory) === JSON.stringify([
        "overall_acceptance_passed",
        "overall_acceptance_failed",
        "overall_acceptance_passed",
      ]),
    `passed=${recoveredAcceptance.json?.execution?.passed} reasons=${JSON.stringify(recoveredAcceptance.json?.execution?.reasons)} accepted=${recoveredHome.counts.accepted} history=${outcomeHistory.join(">")} evidenceValid=${store.listEvidence(acceptedTicket.ticketId).map((record) => record.valid).join(",")} reviewValid=${store.getReviewReport(acceptedTicket.ticketId) ? "yes" : "no"}`,
  );
  await browser.close();
  browser = null;

  const integrity = store.db.prepare("PRAGMA integrity_check").all();
  const foreignKeys = store.db.prepare("PRAGMA foreign_key_check").all();
  check(
    "database-integrity-after-recovery",
    Array.isArray(integrity) && integrity[0]?.integrity_check === "ok" && Array.isArray(foreignKeys) && foreignKeys.length === 0,
    `integrity=${integrity?.[0]?.integrity_check} foreignKeys=${foreignKeys?.length}`,
  );
} catch (error) {
  check("harness-setup", false, error instanceof Error ? error.message : String(error));
  console.error(error);
} finally {
  const failed = results.filter((result) => result.status !== "PASS").length;
  const passed = results.length - failed;
  const artifact = {
    schemaVersion: "1.0",
    runId: "p1-021",
    generatedAt: new Date().toISOString(),
    summary: { pass: passed, fail: failed, total: results.length },
    checks: results,
    screenshots: [
      "p1-stop-preview.png",
      "p1-stop-stale-refresh.png",
      "p1-stop-partial-receipt.png",
      "p1-stop-retry-complete.png",
      "p1-stop-receipt-after-reopen.png",
      "p1-home-accepted.png",
      "p1-home-invalidated.png",
      "p1-home-reaccepted.png",
    ].filter((name) => existsSync(join(EVIDENCE_DIR, name))),
  };
  writeFileSync(join(EVIDENCE_DIR, "p1-021-reliability-result.json"), JSON.stringify(artifact, null, 2));
  writeFileSync(join(EVIDENCE_DIR, "p1-021-network.json"), JSON.stringify(network, null, 2));
  await stopServer().catch(() => {});
  if (browser) await browser.close().catch(() => {});
  if (store) { try { store.close(); } catch { /* already closed */ } }
  await worker.close().catch(() => {});
  await closeHttp(upstream).catch(() => {});
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  console.log(`\n${passed}/${results.length} P1-021 reliability checks PASS`);
  process.exitCode = failed === 0 && results.length > 0 ? 0 : 1;
}
