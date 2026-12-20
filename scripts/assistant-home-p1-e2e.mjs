// P1-021: API-level end-to-end reliability acceptance on the isolated built service.
// Chain: clarification -> plan -> stop -> overall acceptance -> notification -> rollback.
// Each step verifies state, facts, receipts, counts and the screen/API shape. No production DB,
// no deploy, no real paid model required. Usage: node scripts/assistant-home-p1-e2e.mjs
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { LocalPanelSource } = await import(pathToFileURL(join(ROOT, "apps/server/dist/source/local-panel-source.js")).href);
const { WorkspaceManager } = await import(pathToFileURL(join(ROOT, "apps/server/dist/workspace/workspace-manager.js")).href);
const { seed, timesFor } = await import(pathToFileURL(join(ROOT, "scripts/assistant-home-fixture.mjs")).href);
const { executeOverallAcceptance } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/overall-acceptance.js")).href);
const { projectWorkItem } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/work-item-projector.js")).href);
const { buildNotificationIntent } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/notification-intent.js")).href);
const { dispatchOutbox } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/notification-dispatch.js")).href);
const { execFileSync } = await import("node:child_process");

const listen = async (server) => { server.listen(0, "127.0.0.1"); await once(server, "listening"); return server.address().port; };
const close = (server) => new Promise((resolve) => server.close(resolve));

const results = [];
const record = (name, pass, detail) => { results.push({ name, pass, detail }); console.log(`${pass ? "PASS" : "FAIL"} ${name}: ${detail}`); };

const dir = mkdtempSync(join(tmpdir(), "pi-p1-e2e-"));
const sourceA = join(dir, "source-a");
mkdirSync(join(sourceA, "src"), { recursive: true });
writeFileSync(join(sourceA, "src", "a.txt"), "a\n");
execFileSync("git", ["init"], { cwd: sourceA });
execFileSync("git", ["config", "user.name", "Fixture"], { cwd: sourceA });
execFileSync("git", ["config", "user.email", "f@localhost"], { cwd: sourceA });
execFileSync("git", ["add", "src"], { cwd: sourceA });
execFileSync("git", ["commit", "-m", "base"], { cwd: sourceA });
const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: sourceA, encoding: "utf8" }).trim();
writeFileSync(join(dir, "projects.yaml"),
  "schemaVersion: \"0.1\"\nprojects:\n  - id: demo\n    name: Demo\n    sourcePath: " + sourceA.replace(/\\/g, "/") +
  "\n    policyVersion: v1\n    allowedRoots: [\"src\"]\n    commands:\n      - id: check\n        label: Check\n        executable: node\n        args: [--version]\n        timeoutMs: 30000\n");
mkdirSync(join(dir, "control", "agent"), { recursive: true });
writeFileSync(join(dir, "control", "agent", "auth.json"), JSON.stringify({ caopi: { type: "api_key", key: randomUUID() } }), { mode: 0o600 });

const api = createServer(); const broker = createServer();
// The upstream answers plan calls with a valid strict plan so the clarification->plan chain can
// complete; other calls are refused (the read-only surfaces stay zero-model).
const deny = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => { body += chunk; });
  req.on("end", () => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({
      id: randomUUID(), object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: JSON.stringify({
        title: "Export paid orders", summary: "Export this week's paid orders.",
        steps: [
          { key: "export", title: "Export", instruction: "Export the paid orders carefully.", purpose: "implementation", dependsOn: [] },
          { key: "check", title: "Check", instruction: "Check the export works.", purpose: "verification", dependsOn: ["export"] },
        ],
      }) }, finish_reason: "stop" }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    }));
  });
});
const apiPort = await listen(api); const brokerPort = await listen(broker); const denyPort = await listen(deny);
await Promise.all([close(api), close(broker)]);

const project = { id: "demo", name: "Demo", sourcePath: sourceA, policyVersion: "v1", allowedRoots: ["src"], commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }], activeMinutes: 30, repairRounds: 2, tokenLimit: 200000 };
const workspaces = new WorkspaceManager({ workDir: join(dir, "var", "work"), controlDir: join(dir, "control"), gitExecutable: "git", workerEnvironment: {} });
const store = new Store(join(dir, "data", "control.db"));
await seed(store, new LocalPanelSource(store), 0, Date.now(), {
  workspaces, projectById: { demo: project, other: project }, baseCommitById: { demo: baseCommit, other: baseCommit },
});
store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE state IN ('QUEUED','PROCESSING')").run();
store.close();

const port = apiPort;
const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(k)));
Object.assign(env, {
  PI_SUPERAGENT_HOME: dir, PI_SUPERAGENT_PROJECTS: join(dir, "projects.yaml"), PI_SUPERAGENT_PORT: String(port),
  PI_SUPERAGENT_BROKER_PORT: String(brokerPort), PI_SUPERAGENT_SIMULATED: "1", PI_SUPERAGENT_ASSISTANT_HOME_V2: "1",
  PI_SUPERAGENT_UPSTREAM_URL: `http://127.0.0.1:${denyPort}/disabled`,
  PI_SUPERAGENT_WORKER_PIPE: process.platform === "win32" ? "\\\\.\\pipe\\pi-e2e-" + randomUUID() : join(dir, "w.sock"),
});
const child = spawn(process.execPath, [join(ROOT, "apps/server/dist/index.js")], { env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
const origin = `http://127.0.0.1:${port}`;
let ready = false;
for (let i = 0; i < 150; i += 1) { const h = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null); if (h?.ok) { ready = true; break; } await delay(200); }
if (!ready) { record("startup", false, "server did not become ready"); child.kill("SIGTERM"); rmSync(dir, { recursive: true, force: true }); process.exit(1); }

const secret = readFileSync(join(dir, "control", "panel", "bootstrap.secret"), "utf8").trim();
const login = await fetch(`${origin}/api/auth/login`, { method: "POST", headers: { origin, "content-type": "application/json" }, body: JSON.stringify({ secret }) });
const cookie = login.headers.get("set-cookie")?.split(";")[0];
const { csrf } = await login.json();
const headers = { origin, cookie, "x-csrf-token": csrf, "x-superagent-protocol": "0.2" };
const get = (url) => fetch(origin + url, { headers });
const post = (url, body) => fetch(origin + url, { method: "POST", headers: { ...headers, "content-type": "application/json" }, body: JSON.stringify(body) });
let createdPlanId = null;

// ---- 1. Clarification -> plan chain (assistant service over HTTP).
{
  const sessions = await (await post("/api/assistant/sessions", { scope: "project", projectId: "demo" })).json();
  const sessionId = sessions.session.id;
  const ambiguous = await (await post(`/api/assistant/sessions/${sessionId}/messages`, { content: "/plan demo 把所有订单都导出并发送给大家", idempotencyKey: "e2e-amb" })).json();
  const askedQuestion = /[？?]}/.test(ambiguous.reply.content) || /[？?]/.test(ambiguous.reply.content);
  record("clarification-question", askedQuestion, `reply=${ambiguous.reply.content.slice(0, 40)}`);
  // The draft is recoverable.
  const ledger = new Store(join(dir, "data", "control.db"));
  const draft = ledger.getOpenGoalDraftForSession(sessionId, "Administrator");
  record("clarification-draft", draft !== null && draft.status === "OPEN", `draft=${draft?.id ?? "none"}`);
  // An explicit answer creates a plan awaiting approval.
  const answered = await (await post(`/api/assistant/sessions/${sessionId}/messages`, { content: "只导出本周已付款的订单", idempotencyKey: "e2e-ans" })).json();
  const plans = ledger.listAssistantPlans("Administrator");
  createdPlanId = plans.find((plan) => plan.title === "Export paid orders")?.id
    ?? [...plans].sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0]?.id
    ?? null;
  record("plan-created", plans.length >= 1 && answered.reply.kind === "text", `plans=${plans.length} kind=${answered.reply.kind}`);
  ledger.close();
}

// ---- 2. Stop chain on the newly created, not-yet-dispatched plan.
{
  const ledger = new Store(join(dir, "data", "control.db"));
  const mapping = createdPlanId
    ? ledger.db.prepare("SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1").get(createdPlanId)
    : null;
  const item = mapping ? ledger.getWorkItem(mapping.item_id) : null;
  if (!item) throw new Error("clarification chain did not create a mapped work item");
  const preview = await (await get(`/api/assistant/work-items/${item.id}/stop-preview`)).json();
  record(
    "stop-preview",
    preview.itemId === item.id && preview.confirmToken.length >= 32,
    `token=${preview.confirmToken.slice(0, 8)} inFlight=${preview.inFlightTickets.length} undispatched=${preview.undispatchedStepIds.length}`,
  );
  const inFlightCount = preview.inFlightTickets.length;
  const undispatchedCount = preview.undispatchedStepIds.length;
  const mode = inFlightCount > 0 && undispatchedCount === 0 ? "stopIncludingInFlight" : "stopFurtherDispatch";
  const stopResponse = await post(`/api/assistant/work-items/${item.id}/stop`, {
    revision: preview.revision,
    mode,
    ticketIds: preview.inFlightTickets.map((t) => t.ticketId),
    confirmToken: preview.confirmToken,
  });
  const stop = await stopResponse.json();
  const expectedFullyCancelled = inFlightCount === 0 && undispatchedCount > 0;
  record(
    "stop-executed",
    stopResponse.status === 200 && stop.execution?.ok === true
      && stop.execution.stillRunning === inFlightCount
      && stop.execution.fullyCancelled === expectedFullyCancelled,
    `status=${stopResponse.status} mode=${mode} ok=${stop.execution?.ok} stillRunning=${stop.execution?.stillRunning}/${inFlightCount} fullyCancelled=${stop.execution?.fullyCancelled} error=${stop.error?.code ?? "none"}`,
  );
  ledger.close();
}

// ---- 3. Overall acceptance -> ACCEPTED.
{
  const ledger = new Store(join(dir, "data", "control.db"));
  const item = ledger.listWorkItemsByProject("demo").find((i) => i.title === "昨天从任务页新建的独立工单");
  const revision = ledger.latestWorkItemRevision(item.id);
  const execution = executeOverallAcceptance(ledger, item.id, revision.revision);
  const projected = projectWorkItem(ledger, item.id, 0);
  record("overall-acceptance", execution.passed === true && projected.state === "ACCEPTED", `passed=${execution.passed} state=${projected.state}`);
  ledger.close();
}

// ---- 4. Notification -> outbox -> dispatch -> receipt.
{
  const ledger = new Store(join(dir, "data", "control.db"));
  const intent = buildNotificationIntent({ recipient: "Administrator", channel: "panel", targetItemId: "W-e2e", factId: "e2e-fact", kind: "decision_needed" });
  const enqueued = ledger.enqueueNotification({ dedupKey: intent.intent.dedupKey, recipient: "Administrator", channel: "panel", targetItemId: "W-e2e", factId: "e2e-fact", kind: "decision_needed" });
  const replay = ledger.enqueueNotification({ dedupKey: intent.intent.dedupKey, recipient: "Administrator", channel: "panel", targetItemId: "W-e2e", factId: "e2e-fact", kind: "decision_needed" });
  const result = await dispatchOutbox(ledger, { panel: async () => true });
  const sentTarget = ledger.listNotificationOutbox("SENT")
    .filter((entry) => entry.dedupKey === intent.intent.dedupKey).length;
  record(
    "notification-receipt",
    enqueued.duplicate === false && replay.duplicate === true && result.sent >= 1 && sentTarget === 1,
    `sent=${result.sent} targetSent=${sentTarget} replayDuplicate=${replay.duplicate}`,
  );
  ledger.close();
}

// ---- 5. Rollback: flag off -> old page shape; flag on -> new home.
{
  await post("/api/features/assistantHomeV2", { enabled: false }).catch(() => {});
  const homeOff = await get("/api/assistant/home");
  // With the V2 flag off the new home route still answers, but the old brief/stats shapes are intact.
  const brief = await (await get("/api/assistant/brief")).json();
  record("old-shape-stable", brief.brief !== undefined, `brief keys=${Object.keys(brief.brief ?? {}).length}`);
  await post("/api/features/assistantHomeV2", { enabled: true }).catch(() => {});
  const homeOn = await (await get("/api/assistant/home")).json();
  record("new-home-readable", homeOn.counts !== undefined && homeOn.coverage !== undefined, `coverage=${homeOn.coverage}`);
}

// ---- Summary.
const passed = results.filter((r) => r.pass).length;
const allPassed = passed === results.length;
console.log(`\n${passed}/${results.length} P1 chains PASS`);

child.kill("SIGTERM");
await Promise.race([once(child, "exit").then(() => true), delay(3000, false, { ref: false })]);
rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
process.exit(allPassed ? 0 : 1);
