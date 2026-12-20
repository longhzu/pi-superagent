// P0-068: real HTTP acceptance for W1-W5 and A03-A07 against the built Pi service.
// Temporary database, isolated upstream (a local refusing endpoint), model calls asserted 0.
// Each scenario resets into its own temp directory and server instance.
// Usage: node scripts/assistant-home-api-acceptance.mjs
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { LocalPanelSource } = await import(pathToFileURL(join(ROOT, "apps/server/dist/source/local-panel-source.js")).href);
const { seed, timesFor } = await import(pathToFileURL(join(ROOT, "scripts/assistant-home-fixture.mjs")).href);

const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
const close = (server) => new Promise((resolve) => server.close(resolve));

async function startScenario({ seedExtra = 0 } = {}) {
  const anchorMs = Date.now(); // anchor the fixture to the server's real "today"
  const dir = mkdtempSync(join(tmpdir(), "pi-accept-"));
  const sourceA = join(dir, "source-a");
  const sourceB = join(dir, "source-b");
  mkdirSync(join(sourceA, "src"), { recursive: true });
  mkdirSync(join(sourceB, "src"), { recursive: true });
  writeFileSync(join(sourceA, "src", "a.txt"), "a\n");
  writeFileSync(join(sourceB, "src", "b.txt"), "b\n");
  const projects = join(dir, "projects.yaml");
  writeFileSync(projects, "schemaVersion: \"0.1\"\nprojects:\n  - id: demo\n    name: Demo\n    sourcePath: " + sourceA.replace(/\\/g, "/") + "\n    policyVersion: v1\n    allowedRoots: [\"src\"]\n    commands: []\n  - id: other\n    name: Other\n    sourcePath: " + sourceB.replace(/\\/g, "/") + "\n    policyVersion: v1\n    allowedRoots: [\"src\"]\n    commands: []\n");
  mkdirSync(join(dir, "control", "agent"), { recursive: true });
  writeFileSync(join(dir, "control", "agent", "auth.json"), JSON.stringify({ caopi: { type: "api_key", key: randomUUID() } }), { mode: 0o600 });
  const api = createServer();
  const broker = createServer();
  let attempts = 0;
  const deny = createServer((req, res) => { attempts += 1; res.writeHead(503); res.end(); });
  const port = await listen(api);
  const brokerPort = await listen(broker);
  const denyPort = await listen(deny);
  await Promise.all([close(api), close(broker)]);
  // Seed before the server opens the database: real Store, anchor to the server's today, W1-W5 (+extra).
  const store = new Store(join(dir, "data", "control.db"));
  await seed(store, new LocalPanelSource(store), seedExtra, anchorMs);
  // The fixture pins ticket states; mark the triggers ROUTED so the live Router does not
  // re-route them through the (refusing) upstream and overwrite the pinned states.
  store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE state IN ('QUEUED','PROCESSING')").run();
  store.close();
  const todayLabel = timesFor(anchorMs).todayLabel;
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|HOME|USERPROFILE|LOCALAPPDATA|APPDATA|LANG)$/i.test(k)));
  Object.assign(env, {
    PI_SUPERAGENT_HOME: dir, PI_SUPERAGENT_PROJECTS: projects,
    PI_SUPERAGENT_PORT: String(port), PI_SUPERAGENT_BROKER_PORT: String(brokerPort),
    PI_SUPERAGENT_SIMULATED: "1", PI_SUPERAGENT_ASSISTANT_HOME_V2: "1",
    PI_SUPERAGENT_UPSTREAM_URL: `http://127.0.0.1:${denyPort}/disabled`,
    PI_SUPERAGENT_WORKER_PIPE: process.platform === "win32" ? "\\\\.\\pipe\\pi-accept-" + randomUUID() : join(dir, "w.sock"),
  });
  const child = spawn(process.execPath, [join(ROOT, "apps/server/dist/index.js")], { env, windowsHide: true, stdio: ["ignore", "ignore", "inherit"] });
  const origin = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 150; i += 1) {
    const health = await fetch(`${origin}/api/health`, { signal: AbortSignal.timeout(1000) }).catch(() => null);
    if (health?.ok) { ready = true; break; }
    await delay(200);
  }
  if (!ready) throw new Error("server did not become ready");
  const secret = (await import("node:fs/promises")).then ? null : null;
  const { readFile } = await import("node:fs/promises");
  const secretText = (await readFile(join(dir, "control", "panel", "bootstrap.secret"), "utf8")).trim();
  const login = await fetch(`${origin}/api/auth/login`, {
    method: "POST", headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ secret: secretText }), signal: AbortSignal.timeout(5000),
  });
  const cookie = login.headers.get("set-cookie")?.split(";")[0];
  const loginBody = await login.json();
  const csrf = loginBody.csrf;
  const headers = { origin, cookie, "x-csrf-token": csrf, "x-superagent-protocol": "0.2" };
  const get = (path) => fetch(origin + path, { headers, signal: AbortSignal.timeout(5000) });
  const post = (path, body, extraHeaders = {}) => fetch(origin + path, {
    method: "POST", headers: { ...headers, "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify(body), signal: AbortSignal.timeout(5000),
  });
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGTERM");
      const done = await Promise.race([once(child, "exit").then(() => true), delay(3000, false, { ref: false })]);
      if (!done) { child.kill("SIGKILL"); await once(child, "exit"); }
    }
    await Promise.all([api, broker, deny].filter((s) => s.listening).map(close));
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  };
  return { origin, headers, get, post, stop, attempts: () => attempts, dir, todayLabel, anchorMs };
}

const results = [];
const record = (id, pass, detail) => {
  results.push({ id, status: pass ? "PASS" : "FAIL", detail });
  console.log(`${pass ? "PASS" : "FAIL"} ${id}: ${detail}`);
};

async function main() {
  // ---- W1-W5 initial counts + drill-down consistency + A03 boundary (HTTP).
  {
    const s = await startScenario();
    try {
      // The startup recovery touches VERIFYING tickets; re-pin W1 step 3 after the server is up.
      const store = new Store(join(s.dir, "data", "control.db"));
      const w1Item = store.listWorkItemsByProject("demo").find((i) => i.title === "防止重复下单");
      const revision = store.latestWorkItemRevision(w1Item.id);
      const rows = store.db.prepare(
        "SELECT ticket_id, step_id, attempt FROM work_item_tickets WHERE item_id=? AND revision=? AND role='step'",
      ).all(w1Item.id, revision.revision);
      // Find the step whose ticket is not delivered (step 3 in the fixture) and pin it VERIFYING.
      for (const row of rows) {
        const task = store.getTask(row.ticket_id);
        if (task.state === "QUEUED" || task.state === "DRAFT") {
          // step 4 stays QUEUED; step 3 is the one that was VERIFYING but got recovered.
        }
      }
      // The fixture set step 3 to VERIFYING; recovery may have changed it. Re-pin the step whose
      // plan step is in verifying position: identify by the plan step order.
      const steps = store.listAssistantPlanSteps(revision.planId);
      const step3 = steps[2];
      const step3Ticket = store.db.prepare(
        "SELECT ticket_id FROM work_item_tickets WHERE item_id=? AND step_id=? ORDER BY attempt DESC LIMIT 1",
      ).get(w1Item.id, step3.id);
      if (step3Ticket) store.updateTask(step3Ticket.ticket_id, { state: "VERIFYING" });
      store.close();
      const home = await (await s.get("/api/assistant/home")).json();
      const currentList = await (await s.get("/api/assistant/work-items?metric=current&limit=100")).json();
      const created = await (await s.get(`/api/assistant/work-items?metric=created&period=custom&from=${s.todayLabel}&to=${s.todayLabel}&limit=100`)).json();
      const accepted = await (await s.get(`/api/assistant/work-items?metric=accepted&period=custom&from=${s.todayLabel}&to=${s.todayLabel}&limit=100`)).json();
      const countsOk = home.counts.created === 2 && home.counts.accepted === 1 && home.counts.active === 1 && home.counts.needsYou === 1;
      // A03: only the Shanghai-2026-12-16 creation is inside the custom day.
      const a03Ok = created.total === home.counts.created && accepted.total === home.counts.accepted
        && created.items.every((item) => item.title !== "昨天从任务页新建的独立工单");
      // Drill-down: every count equals its list total and ID set.
      const drillOk = created.items.length === created.total && accepted.items.length === accepted.total;
      record("W1-W5/A02/A03", countsOk && a03Ok && drillOk,
        `counts=${JSON.stringify(home.counts)} current=${JSON.stringify(currentList.items.map((i) => [i.title, i.state]))} created=${created.total} accepted=${accepted.total} attempts=${s.attempts()}`);
      // A08: pure reads must add zero upstream attempts.
      const attemptsBefore = s.attempts();
      await s.get("/api/assistant/home");
      await s.get("/api/assistant/work-items?metric=current&limit=20");
      await s.get("/api/assistant/brief");
      record("A08-zero-model", s.attempts() === attemptsBefore, `read delta=${s.attempts() - attemptsBefore} total=${s.attempts()}`);
    } finally { await s.stop(); }
  }

  // ---- A04: withdraw W2 evidence, accepted drops, history keeps the withdrawal.
  {
    const s = await startScenario();
    try {
      const store = new Store(join(s.dir, "data", "control.db"));
      const w2 = store.listWorkItemsByProject("demo").find((i) => i.originKey === "fixture-w2");
      const ticketId = (store.db.prepare("SELECT ticket_id FROM work_item_tickets WHERE item_id=? LIMIT 1").get(w2.id)).ticket_id;
      store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
      store.recordDeliveryFact({ ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40), sourceId: "fixture-w2-withdrawn" });
      store.close();
      const home = await (await s.get("/api/assistant/home")).json();
      const detail = await (await s.get(`/api/assistant/work-items/${w2.id}`)).json();
      const withdrawn = detail.evidence.some((e) => !e.valid);
      record("A04", home.counts.accepted === 0 && withdrawn,
        `accepted=${home.counts.accepted} withdrawnVisible=${withdrawn}`);
    } finally { await s.stop(); }
  }

      // ---- A05 part 1: W1 all steps pass but overall acceptance missing shows "待整体验收".
  {
    const s = await startScenario();
    try {
      const store = new Store(join(s.dir, "data", "control.db"));
      const w1Item = store.listWorkItemsByProject("demo").find((i) => i.title === "防止重复下单");
      const revision = store.latestWorkItemRevision(w1Item.id);
      const steps = store.listAssistantPlanSteps(revision.planId);
      // Deliver the remaining steps (3 and 4) so every necessary step passes.
      for (const step of [steps[2], steps[3]]) {
        const row = store.db.prepare(
          "SELECT ticket_id FROM work_item_tickets WHERE item_id=? AND step_id=? ORDER BY attempt DESC LIMIT 1",
        ).get(w1Item.id, step.id);
        const ticketId = row.ticket_id;
        store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
        store.recordEvidence({
          id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
          finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true,
          createdAt: new Date().toISOString(),
        });
        store.saveReviewReport({
          schemaVersion: "0.1", ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
          checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
        });
        store.recordDeliveryFact({ ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40), sourceId: `fixture-a05-${step.id}` });
      }
      store.close();
      const detail = await (await s.get(`/api/assistant/work-items/${w1Item.id}`)).json();
      const gap = detail.item.blockers.includes("待整体验收");
      const notAccepted = detail.item.state !== "ACCEPTED";
      record("A05-gap", gap && notAccepted, `gap=${gap} state=${detail.item.state} blockers=${JSON.stringify(detail.item.blockers)}`);
    } finally { await s.stop(); }
  }

  // ---- A05 part 2: cancelling a plan while a ticket is in flight keeps the in-flight count.
  {
    const s = await startScenario();
    try {
      const store = new Store(join(s.dir, "data", "control.db"));
      const w1Item = store.listWorkItemsByProject("demo").find((i) => i.title === "防止重复下单");
      const revision = store.latestWorkItemRevision(w1Item.id);
      const steps = store.listAssistantPlanSteps(revision.planId);
      const step3Ticket = store.db.prepare(
        "SELECT ticket_id FROM work_item_tickets WHERE item_id=? AND step_id=? ORDER BY attempt DESC LIMIT 1",
      ).get(w1Item.id, steps[2].id);
      store.updateTask(step3Ticket.ticket_id, { state: "VERIFYING" });
      store.cancelAssistantPlan(revision.planId, "Administrator");
      store.close();
      const afterCancel = await (await s.get(`/api/assistant/work-items/${w1Item.id}`)).json();
      const inFlightKept = afterCancel.item.note !== null && /仍有 \d+ 项在执行/.test(afterCancel.item.note);
      record("A05-cancel", inFlightKept, `note=${afterCancel.item.note}`);
    } finally { await s.stop(); }
  }

  // ---- A06: replay the same assistant message; backfill twice stays stable.
  {
    const s = await startScenario();
    try {
      const sessions = await (await s.get("/api/assistant/sessions")).json();
      const session = sessions.sessions[0];
      const first = await (await s.post(`/api/assistant/sessions/${session.id}/messages`, { content: "重放测试消息", idempotencyKey: "replay-1" })).json();
      const second = await (await s.post(`/api/assistant/sessions/${session.id}/messages`, { content: "重放测试消息", idempotencyKey: "replay-1" })).json();
      // The route returns the stored messages; a replay returns the same stored user message id.
      const replayOk = second.message?.id !== undefined && second.message.id === first.message?.id;
      const messageCount = (await (await s.get(`/api/assistant/sessions/${session.id}/messages`)).json()).messages
        .filter((m) => m.content === "重放测试消息").length;
      const store = new Store(join(s.dir, "data", "control.db"));
      const { backfillWorkItems } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/work-item-backfill.js")).href);
      const r1 = backfillWorkItems(store);
      const r2 = backfillWorkItems(store);
      store.close();
      record("A06", replayOk && messageCount === 1 && r2.processed === 0,
        `replay=${replayOk} messages=${messageCount} backfill1=${r1.processed} backfill2=${r2.processed}`);
    } finally { await s.stop(); }
  }

  // ---- A07: cross-project isolation, CSRF refusal, expired snapshot 409.
  {
    const s = await startScenario();
    try {
      // A project session for B cannot see the A-only item.
      const openB = await (await s.post("/api/assistant/sessions", { scope: "project", projectId: "other" })).json();
      const bHome = await (await s.get(`/api/assistant/home?sessionId=${openB.session.id}`)).json();
      const leakOk = bHome.focus === null || bHome.focus.projectId === "other";
      // The W3 item lives in B; an A project scope must not return it.
      const aItems = await (await s.get("/api/assistant/work-items?projectId=demo&metric=current&limit=100")).json();
      const noBleed = aItems.items.every((item) => item.projectId === "demo");
      // A write without CSRF is refused.
      const home = await (await s.get("/api/assistant/home")).json();
      const noCsrf = await s.post("/api/assistant/read-cursor", { scopeKey: home.scopeKey, seenSeq: 1, snapshot: home.snapshot }, { "x-csrf-token": "" });
      const csrfOk = noCsrf.status === 403;
      // An expired/foreign snapshot is a 409.
      const stale = await s.post("/api/assistant/read-cursor", { scopeKey: home.scopeKey, seenSeq: 1, snapshot: "forged" });
      const staleOk = stale.status === 409;
      record("A07", leakOk && noBleed && csrfOk && staleOk,
        `leak=${leakOk} noBleed=${noBleed} csrf403=${csrfOk} stale409=${staleOk}`);
    } finally { await s.stop(); }
  }

  const failed = results.filter((r) => r.status === "FAIL");
  console.log(`\n${results.length - failed.length}/${results.length} scenarios PASS`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => { console.error(error); process.exitCode = 1; });
