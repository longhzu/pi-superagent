import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { stringify } from "yaml";
import { afterEach, describe, it } from "vitest";
import type { ProjectPolicy, TaskProposal } from "@superagent/contracts";
import { CONTROL_PROTOCOL_VERSION } from "@superagent/contracts";
import type { AssistantMessage, AssistantSession, ProjectBrief } from "@superagent/contracts";
import { loadConfig } from "./config.js";
import { Store } from "./store/store.js";
import { PanelAuth } from "./security/auth.js";
import { buildApp } from "./app.js";
import type { ProposalRouter } from "./router/router.js";
import type { Scheduler } from "./scheduler/scheduler.js";

// P0-044..048: the new assistant-home routes and their single guard.
const apps: Array<{ close: () => Promise<unknown> }> = [];
afterEach(async () => { while (apps.length) await apps.pop()!.close(); });

async function fixture(env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-home-api-"));
  const source = path.join(root, "source");
  mkdirSync(path.join(source, "src"), { recursive: true });
  writeFileSync(path.join(source, "src", "a.txt"), "base\n");
  execFileSync("git", ["init"], { cwd: source });
  execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
  execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
  execFileSync("git", ["add", "src/a.txt"], { cwd: source });
  execFileSync("git", ["commit", "-m", "base"], { cwd: source });
  const project: ProjectPolicy = {
    id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"],
    commands: [{ id: "check", label: "Node", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
  };
  mkdirSync(path.join(root, "config"), { recursive: true });
  writeFileSync(path.join(root, "config", "projects.yaml"), stringify({ schemaVersion: "0.1", projects: [project] }));
  const config = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var"), ...env } });
  const store = new Store(path.join(config.dataDir, "control.db"));
  const auth = new PanelAuth(path.join(config.controlDir, "bootstrap.secret"), "Administrator");
  const router: ProposalRouter = { route: async (ticketId) => {
    const proposal: TaskProposal = {
      goal: "Implement a narrowly scoped feature", audience: "Operators", includedScope: ["src"], excludedScope: [],
      allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Command passes", required: true }],
      risks: [], ambiguities: [], steps: ["Check"],
    };
    store.saveProposal(ticketId, proposal);
    return proposal;
  } };
  const cancelControl = {
    calls: [] as string[],
    failure: null as Error | null,
    transition: true,
  };
  const scheduler = {
    cancel: async (ticketId: string) => {
      cancelControl.calls.push(ticketId);
      if (cancelControl.failure) throw cancelControl.failure;
      if (cancelControl.transition) store.updateTask(ticketId, { state: "CANCELLED" });
    },
    answerPendingAction: async () => {},
  } as unknown as Scheduler;
  // A stub assistant runtime so the legacy routes answer with their real shapes.
  const assistant = {
    listSessions(actor: string): AssistantSession[] { return store.listAssistantSessions(actor); },
    openSession(input: { scope: AssistantSession["scope"]; projectId?: string; actor: string }): AssistantSession {
      return store.openAssistantSession({
        scope: input.scope, actor: input.actor,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        registeredProjectIds: config.projects.map((project) => project.id),
      });
    },
    getMessages(sessionId: string, actor: string): AssistantMessage[] { return store.listAssistantMessages(sessionId, actor); },
    brief(projectId?: string): ProjectBrief {
      return {
        projectId: projectId ?? null, generatedAt: new Date().toISOString(),
        activeTickets: [], awaitingConfirmation: 0, needsClarification: 0, pendingActions: [],
        recentCheckRuns: [], recentReviews: [], delivered: [], policy: [], openIncidents: [],
      };
    },
    async postMessage(input: { sessionId: string; actor: string; content: string; idempotencyKey?: string }) {
      const user = store.appendAssistantMessage({
        sessionId: input.sessionId, actor: input.actor, role: "user", kind: "text", content: input.content,
        contextDigest: "b".repeat(64),
      });
      const reply = store.appendAssistantMessage({
        sessionId: input.sessionId, actor: input.actor, role: "assistant", kind: "text", content: "stub reply",
        contextDigest: "b".repeat(64),
      });
      return { user, reply, replayed: false };
    },
  };
  const app = await buildApp({ config, store, auth, router, scheduler, assistant: assistant as never });
  apps.push(app);
  const login = await app.inject({
    method: "POST", url: "/api/auth/login",
    headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" },
    payload: { secret: readFileSync(path.join(config.controlDir, "bootstrap.secret"), "utf8").trim() },
  });
  const cookie = (Array.isArray(login.headers["set-cookie"]) ? login.headers["set-cookie"][0] : login.headers["set-cookie"])!.split(";", 1)[0]!;
  const csrf = login.json().csrf as string;
  const headers = { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", cookie, "x-csrf-token": csrf, "x-superagent-protocol": CONTROL_PROTOCOL_VERSION };
  const get = (url: string, extra: Record<string, string> = {}) => app.inject({ method: "GET", url, headers: { ...headers, ...extra } });
  const post = (url: string, body: unknown, extra: Record<string, string> = {}) => app.inject({
    method: "POST", url, headers: { ...headers, ...extra }, payload: body as Record<string, unknown>,
  });
  return { app, config, store, get, post, headers, cookie, csrf, cancelControl, source };
}

describe("old assistant surfaces keep their shape (P0-051)", () => {
  it("the legacy brief, stats and sessions shapes are unchanged by the new routes", async () => {
    const { get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const sessions = await get("/api/assistant/sessions");
    assert.equal(sessions.statusCode, 200);
    assert.ok(Array.isArray(sessions.json().sessions));
    const brief = await get("/api/assistant/brief");
    assert.equal(brief.statusCode, 200);
    const briefBody = brief.json().brief;
    for (const key of ["activeTickets", "awaitingConfirmation", "needsClarification", "pendingActions", "delivered", "policy", "openIncidents"]) {
      assert.ok(key in briefBody, `brief.${key} must still exist`);
    }
    const stats = await get("/api/assistant/stats");
    assert.equal(stats.statusCode, 200);
    const statsBody = stats.json().stats;
    for (const key of ["tickets", "plans", "assistant", "byProject"]) {
      assert.ok(key in statsBody, `stats.${key} must still exist`);
    }
    assert.ok("total" in statsBody.tickets && "active" in statsBody.tickets && "delivered" in statsBody.tickets);
    // The old wording stays "工单" statistics: the new home adds, never renames.
    const home = await get("/api/assistant/home");
    assert.equal(home.statusCode, 200);
    assert.ok("counts" in home.json());
    void post;
  });

  it("the assistant master flag off still fails closed for the new routes", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    store.setFeatureFlag("assistant", false);
    assert.equal((await get("/api/assistant/home")).statusCode, 403);
    assert.equal((await get("/api/assistant/work-items")).statusCode, 403);
    assert.equal((await get("/api/assistant/work-items/W-x")).statusCode, 403);
    // The ledger stays readable by design.
    assert.equal((await get("/api/assistant/ledger")).statusCode, 200);
  });
});

describe("assistant-home routes and guard (P0-044..048)", () => {
  it("refuses unauthenticated requests with 401", async () => {
    const { app } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const response = await app.inject({ method: "GET", url: "/api/assistant/home", headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", "x-superagent-protocol": CONTROL_PROTOCOL_VERSION } });
    assert.equal(response.statusCode, 401);
  });

  it("refuses with 403 when the assistant master flag is off, even with the v2 switch on", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    store.setFeatureFlag("assistant", false);
    const response = await get("/api/assistant/home");
    assert.equal(response.statusCode, 403);
    assert.equal(response.json().error.code, "FEATURE_DISABLED");
  });

  it("the new home does not exist while the v2 switch is off", async () => {
    const { get } = await fixture(); // default off
    const response = await get("/api/assistant/home");
    assert.equal(response.statusCode, 404);
  });

  it("answers an honest empty home and never writes business rows", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const before = (store.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c;
    const response = await get("/api/assistant/home");
    assert.equal(response.statusCode, 200);
    const home = response.json();
    assert.equal(home.focus, null);
    assert.equal(home.counts.created, 0);
    assert.equal(home.counts.active, 0);
    assert.equal(home.timezone, "Asia/Shanghai");
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c, before, "no business writes");
  });

  it("rejects invalid list parameters with 400 and a stable code", async () => {
    const { get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const response = await get("/api/assistant/work-items?limit=0");
    assert.equal(response.statusCode, 400);
    assert.equal(response.json().error.code, "INVALID_ARGUMENT");
  });

  it("drills a home count into the same list set", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "Prevent duplicates",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const home = await get("/api/assistant/home");
    assert.equal(home.json().counts.created, 1);
    const list = await get("/api/assistant/work-items?metric=created&period=today");
    assert.equal(list.statusCode, 200);
    assert.equal(list.json().total, 1);
    assert.equal(list.json().items.length, 1);
  });

  it("treats an out-of-scope item id exactly like a missing one", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const found = await get(`/api/assistant/work-items/${item.id}`);
    assert.equal(found.statusCode, 200);
    const missing = await get("/api/assistant/work-items/W-missing");
    assert.equal(missing.statusCode, 404);
    assert.equal(missing.json().error.code, "NOT_FOUND");
  });

  it("GET does not require CSRF but the read-cursor write does", async () => {
    const { get, post, headers } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const home = await get("/api/assistant/home", { "x-csrf-token": "" });
    assert.equal(home.statusCode, 200, "GET without a CSRF token still works");
    const homeResponse = home.json();
    const noCsrf = await post("/api/assistant/read-cursor", { scopeKey: "global", seenSeq: 1, snapshot: homeResponse.snapshot }, { "x-csrf-token": "" });
    assert.equal(noCsrf.statusCode, 403, "the write refuses without CSRF");
  });

  it("read-cursor raises only the actor's own scope and is idempotent", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    // One business event exists, so the displayed watermark is 1.
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "created", actor: "Administrator", sourceKind: "test", sourceId: "e1" });
    const home = (await get("/api/assistant/home")).json();
    const first = await post("/api/assistant/read-cursor", { scopeKey: home.scopeKey, seenSeq: 1, snapshot: home.snapshot });
    assert.equal(first.statusCode, 200);
    assert.equal(first.json().seenSeq, 1);
    // A smaller seq never moves it back.
    const second = await post("/api/assistant/read-cursor", { scopeKey: home.scopeKey, seenSeq: 0, snapshot: home.snapshot });
    assert.equal(second.json().seenSeq, 1);
    assert.equal(store.getWorkItemReadCursor("Administrator", home.scopeKey), 1);
    // Another actor's scope is untouched.
    assert.equal(store.getWorkItemReadCursor("someone-else", home.scopeKey), 0);
  });

  it("a stale snapshot on read-cursor is a 409 and leaves the cursor unchanged", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const home = (await get("/api/assistant/home")).json();
    // A snapshot issued under a different period is foreign.
    const response = await post("/api/assistant/read-cursor", { scopeKey: home.scopeKey, seenSeq: 3, snapshot: "forged-token" });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, "SNAPSHOT_STALE");
    assert.equal(store.getWorkItemReadCursor("Administrator", home.scopeKey), 0);
  });

  it("read-cursor accepts signed non-today and project snapshots but never crosses their scope", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-scope", title: "Scoped work",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({
      itemId: item.id, revision: 1, kind: "created", actor: "Administrator",
      sourceKind: "test", sourceId: "e-scope",
    });
    const week = (await get("/api/assistant/home?period=week")).json();
    const weekSaved = await post("/api/assistant/read-cursor", {
      scopeKey: week.scopeKey, seenSeq: week.seenSeq, snapshot: week.snapshot,
    });
    assert.equal(weekSaved.statusCode, 200, weekSaved.body);
    assert.equal(weekSaved.json().seenSeq, 1);

    const projectHome = (await get("/api/assistant/home?projectId=demo")).json();
    assert.equal(projectHome.scopeKey, "project:demo");
    const wrongScope = await post("/api/assistant/read-cursor", {
      scopeKey: "global", seenSeq: 1, snapshot: projectHome.snapshot,
    });
    assert.equal(wrongScope.statusCode, 409);
    // Reading the project home records its initial seen position. The rejected global write
    // neither redirects that snapshot to global nor changes the project cursor.
    assert.equal(store.getWorkItemReadCursor("Administrator", "project:demo"), 1);
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 1);
    const later = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-scope-later", title: "Later scoped work",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({
      itemId: later.item.id, revision: 1, kind: "created", actor: "Administrator",
      sourceKind: "test", sourceId: "e-scope-later",
    });
    const freshProjectHome = (await get("/api/assistant/home?projectId=demo")).json();
    const projectSaved = await post("/api/assistant/read-cursor", {
      scopeKey: "project:demo", seenSeq: 2, snapshot: freshProjectHome.snapshot,
    });
    assert.equal(projectSaved.statusCode, 200, projectSaved.body);
    assert.equal(projectSaved.json().scopeKey, "project:demo");
    assert.equal(store.getWorkItemReadCursor("Administrator", "project:demo"), 2);
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 1);
  });

  it("read-cursor rejects list-purpose tokens and snapshots made stale by a newer fact", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const list = (await get("/api/assistant/work-items?metric=created&period=today")).json();
    const listToken = await post("/api/assistant/read-cursor", {
      scopeKey: "global", seenSeq: 1, snapshot: list.snapshot,
    });
    assert.equal(listToken.statusCode, 409);
    assert.equal(listToken.json().error.code, "SNAPSHOT_STALE");

    const home = (await get("/api/assistant/home")).json();
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-after-snapshot", title: "New fact",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({
      itemId: item.id, revision: 1, kind: "created", actor: "Administrator",
      sourceKind: "test", sourceId: "e-after-snapshot",
    });
    const stale = await post("/api/assistant/read-cursor", {
      scopeKey: home.scopeKey, seenSeq: home.seenSeq, snapshot: home.snapshot,
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(store.getWorkItemReadCursor("Administrator", home.scopeKey), home.seenSeq);
  });

  it("a stale list snapshot maps to 409 rather than an unavailable 503", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const first = (await get("/api/assistant/work-items?metric=created&period=today")).json();
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-list-stale", title: "New list fact",
      goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({
      itemId: item.id, revision: 1, kind: "created", actor: "Administrator",
      sourceKind: "test", sourceId: "e-list-stale",
    });
    const stale = await get(
      `/api/assistant/work-items?metric=created&period=today&snapshot=${encodeURIComponent(first.snapshot)}`,
    );
    assert.equal(stale.statusCode, 409, stale.body);
    assert.equal(stale.json().error.code, "SNAPSHOT_STALE");
  });

  it("wrong Origin or Host is refused by the existing global hooks", async () => {
    const { app, headers, store } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    // The transport check guards writes; the existing hook design keeps GETs session-only.
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-origin", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "created", actor: "Administrator", sourceKind: "test", sourceId: "e-origin" });
    const home = (await app.inject({ method: "GET", url: "/api/assistant/home", headers })).json();
    const badOrigin = await app.inject({
      method: "POST", url: "/api/assistant/read-cursor",
      headers: { ...headers, origin: "http://evil.example" },
      payload: { scopeKey: home.scopeKey, seenSeq: 1, snapshot: home.snapshot },
    });
    assert.equal(badOrigin.statusCode, 403);
    assert.equal(badOrigin.json().error, "origin_or_host_rejected");
    const badHost = await app.inject({
      method: "POST", url: "/api/assistant/read-cursor",
      headers: { ...headers, host: "127.0.0.1:9999" },
      payload: { scopeKey: home.scopeKey, seenSeq: 1, snapshot: home.snapshot },
    });
    assert.equal(badHost.statusCode, 403);
  });
});

describe("stop preview and stop routes (P1-011)", () => {
  function seedItemWithInFlightTicket(store: Store) {
    const reg = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-stop", title: "防止重复下单", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const revision = store.latestWorkItemRevision(reg.item.id)!;
    const ticketId = "T-STOP-1";
    store.db.prepare(
      `INSERT INTO source_events(id, project_id, event_json, received_at, task_id)
       VALUES (?, 'demo', '{}', datetime('now'), ?)`,
    ).run(`src-${ticketId}`, ticketId);
    store.db.prepare(
      `INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at)
       VALUES (?, ?, 'demo', ?, 'RUNNING', datetime('now'), datetime('now'))`,
    ).run(ticketId, `src-${ticketId}`, "Stop the in-flight ticket");
    store.db.prepare(
      "INSERT INTO work_item_tickets(ticket_id, item_id, revision, role, attempt, created_at) VALUES (?, ?, ?, 'standalone', 1, datetime('now'))",
    ).run(ticketId, reg.item.id, revision.revision);
    return { itemId: reg.item.id, revision: revision.revision, ticketId };
  }

  it("GET returns the server-computed stop preview", async () => {
    const { store, get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, ticketId } = seedItemWithInFlightTicket(store);
    const response = await get(`/api/assistant/work-items/${itemId}/stop-preview`);
    assert.equal(response.statusCode, 200);
    const preview = response.json();
    assert.equal(preview.itemId, itemId);
    assert.equal(preview.inFlightTickets.length, 1);
    assert.equal(preview.inFlightTickets[0].ticketId, ticketId);
    assert.ok(preview.confirmToken.length >= 32);
    assert.equal(preview.canConfirm, true);
  });

  it("GET returns 404 for an unknown item", async () => {
    const { get } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const response = await get("/api/assistant/work-items/W-missing/stop-preview");
    assert.equal(response.statusCode, 404);
  });

  it("POST confirms the stop and returns the execution and receipts", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const response = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    });
    assert.equal(response.statusCode, 200);
    const body = response.json();
    assert.equal(body.execution.ok, true);
    assert.equal(body.execution.stillRunning, 0);
    assert.equal(body.execution.fullyCancelled, true);
    assert.deepEqual(body.outcomes, [{ ticketId, result: "stopped", note: null }]);
    assert.deepEqual(cancelControl.calls, [ticketId], "the real Scheduler.cancel path was called");
    assert.equal(store.getTask(ticketId).state, "CANCELLED");
    // Both the durable processing receipt and the final proof are retained in order.
    const receipts = store.listStopReceipts(store.latestStopConfirmation(itemId, revision)!.id);
    assert.deepEqual(receipts.map((receipt) => receipt.result), ["processing", "stopped"]);
    assert.ok(receipts.every((receipt) => receipt.ticketId === ticketId));
  });

  it("does not create a fresh confirmation for a stale token or changed set", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    const count = () => (store.db.prepare("SELECT COUNT(*) AS c FROM stop_confirmations").get() as { c: number }).c;
    const before = count();
    const listed = await get(`/api/assistant/work-items/${itemId}/stop-preview`);
    const preview = listed.json();
    const response = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: "f".repeat(64),
    });
    assert.equal(response.statusCode, 409);
    assert.equal(response.json().error.code, "STOP_CONFIRMATION_STALE");
    assert.equal(response.json().preview.confirmToken, preview.confirmToken);
    assert.equal(count(), before, "a stale token never creates a confirmation");
    assert.equal(cancelControl.calls.length, 0);

    // Re-preview, then simulate another active Ticket appearing before confirmation.
    const changed = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision, mode: "stopIncludingInFlight", ticketIds: [], confirmToken: preview.confirmToken,
    });
    assert.equal(changed.statusCode, 409);
    assert.equal(count(), before);
    assert.equal(cancelControl.calls.length, 0);
  });

  it("replays an unchanged confirmation without calling Scheduler.cancel twice", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const payload = {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    };
    const first = await post(`/api/assistant/work-items/${itemId}/stop`, payload);
    const second = await post(`/api/assistant/work-items/${itemId}/stop`, payload);
    assert.equal(first.statusCode, 200);
    assert.equal(second.statusCode, 200);
    assert.equal(second.json().replayed, true);
    assert.equal(second.json().execution.stillRunning, 0);
    assert.equal(second.json().execution.fullyCancelled, true);
    assert.deepEqual(second.json().outcomes, [{ ticketId, result: "stopped", note: null }]);
    assert.deepEqual(cancelControl.calls, [ticketId]);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM stop_confirmations").get() as { c: number }).c, 1);
  });

  it("never reports stopped when the worker stop path fails", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    cancelControl.failure = new Error("worker timeout");
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const response = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().outcomes[0].result, "failed");
    assert.equal(response.json().execution.stillRunning, 1);
    assert.equal(response.json().execution.fullyCancelled, false);
    assert.equal(store.getTask(ticketId).state, "RUNNING");
    const receipt = store.latestStopReceiptForConfirmation(
      store.latestStopConfirmation(itemId, revision)!.id, ticketId,
    );
    assert.equal(receipt?.result, "failed");
  });

  it("returns processing when cancellation resolves without a persisted CANCELLED state", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    cancelControl.transition = false;
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const response = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    });
    assert.equal(response.statusCode, 200);
    assert.equal(response.json().outcomes[0].result, "processing");
    assert.equal(response.json().execution.stillRunning, 1);
    assert.equal(response.json().execution.fullyCancelled, false);
    assert.equal(store.getTask(ticketId).state, "RUNNING");
  });

  it("explicitly retries only a confirmed failed stop and refuses processing replays", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    cancelControl.failure = new Error("worker still shutting down");
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const payload = {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    };
    const initial = await post(`/api/assistant/work-items/${itemId}/stop`, payload);
    assert.equal(initial.statusCode, 200);
    assert.equal(initial.json().outcomes[0].result, "failed");

    cancelControl.failure = null;
    const retried = await post(`/api/assistant/work-items/${itemId}/stop/retry`, payload);
    assert.equal(retried.statusCode, 200, retried.body);
    assert.deepEqual(retried.json().outcomes, [{ ticketId, result: "stopped", note: null }]);
    assert.deepEqual(retried.json().retryableBefore, [ticketId]);
    assert.deepEqual(cancelControl.calls, [ticketId, ticketId]);
    assert.equal(store.getTask(ticketId).state, "CANCELLED");

    const replay = await post(`/api/assistant/work-items/${itemId}/stop/retry`, payload);
    assert.equal(replay.statusCode, 409);
    assert.equal(replay.json().error.code, "STOP_NOT_RETRYABLE");
    assert.deepEqual(cancelControl.calls, [ticketId, ticketId], "a stopped Ticket is never retried again");
  });

  it("never retries a durable processing receipt or a request without a confirmation", async () => {
    const { store, get, post, cancelControl } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId, revision, ticketId } = seedItemWithInFlightTicket(store);
    cancelControl.transition = false;
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const payload = {
      revision, mode: "stopIncludingInFlight", ticketIds: [ticketId], confirmToken: preview.confirmToken,
    };
    assert.equal((await post(`/api/assistant/work-items/${itemId}/stop`, payload)).json().outcomes[0].result, "processing");
    const processingRetry = await post(`/api/assistant/work-items/${itemId}/stop/retry`, payload);
    assert.equal(processingRetry.statusCode, 409);
    assert.equal(processingRetry.json().error.code, "STOP_NOT_RETRYABLE");
    assert.deepEqual(cancelControl.calls, [ticketId], "processing may already have produced an external side effect");

    const unknown = await post(`/api/assistant/work-items/${itemId}/stop/retry`, {
      ...payload, confirmToken: "a".repeat(64),
    });
    assert.equal(unknown.statusCode, 404);
    assert.equal(unknown.json().error.code, "STOP_CONFIRMATION_NOT_FOUND");
  });

  it("POST refuses an unknown mode with 400", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId } = seedItemWithInFlightTicket(store);
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const response = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision: preview.revision, mode: "stopEverything", ticketIds: [], confirmToken: preview.confirmToken,
    });
    assert.equal(response.statusCode, 400);
  });

  it("the stop POST requires CSRF like every other write", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const { itemId } = seedItemWithInFlightTicket(store);
    const preview = (await get(`/api/assistant/work-items/${itemId}/stop-preview`)).json();
    const response = await post(`/api/assistant/work-items/${itemId}/stop`, {
      revision: preview.revision, mode: "stopFurtherDispatch", ticketIds: [], confirmToken: preview.confirmToken,
    }, { "x-csrf-token": "" });
    assert.equal(response.statusCode, 403);
  });
});

describe("production review loop (P2-003..012)", () => {
  it("registers an authoritative candidate, imports and relocates annotations, saves a draft and submits once", async () => {
    const { store, source, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const git = (args: string[]) => execFileSync("git", args, { cwd: source, encoding: "utf8" }).trim();
    const baseCommit = git(["rev-parse", "HEAD"]);
    writeFileSync(path.join(source, "src", "b.txt"), "added\n");
    git(["add", "src/b.txt"]);
    git(["commit", "-m", "candidate one"]);
    const finalHead = git(["rev-parse", "HEAD"]);
    const finalTree = git(["rev-parse", "HEAD^{tree}"]);

    const ticket = store.receiveEvent({
      id: "review-source-1",
      sourceKind: "local_panel",
      sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" },
      requestText: "Review the delivered change with a human-confirmed annotation",
      metadata: {},
    });
    const mapping = store.db.prepare(
      "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
    ).get(ticket.id) as { item_id: string; revision: number };
    store.updateTask(ticket.id, {
      state: "REVIEWING", baseCommit, workspacePath: null,
    });
    store.appendEvent(ticket.id, {
      type: "review_dispatched",
      message: "Review candidate frozen for the P2 integration test.",
      data: { finalHead, finalTree },
    });

    const created = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    });
    assert.equal(created.statusCode, 201, created.body);
    const session = created.json().session;
    assert.equal(session.finalHead, finalHead);
    assert.equal(created.json().duplicate, false);

    const replayed = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    });
    assert.equal(replayed.statusCode, 200);
    assert.equal(replayed.json().session.id, session.id);
    assert.equal(replayed.json().duplicate, true);

    const context = await get(`/api/assistant/work-items/${mapping.item_id}/review`);
    assert.equal(context.statusCode, 200);
    assert.equal(context.json().session.id, session.id);
    assert.ok(context.json().manualOpen?.steps.length, "the manual-open fallback is available");
    assert.equal(context.json().session.workspaceId.includes(source), false,
      "the browser DTO never exposes an absolute host path");

    const draft = {
      noteId: "N-1", version: 1, file: "src/b.txt", lineRange: { start: 1, end: 1 },
      body: "Keep this API check explicit", source: "arca-manual", createdAt: new Date().toISOString(),
    };
    const imported = await post(`/api/assistant/work-items/${mapping.item_id}/review-annotations`, {
      sessionId: session.id, draft,
    });
    assert.equal(imported.statusCode, 201, imported.body);
    assert.equal(imported.json().import.ok, true);
    const importedAgain = await post(`/api/assistant/work-items/${mapping.item_id}/review-annotations`, {
      sessionId: session.id, draft,
    });
    assert.equal(importedAgain.statusCode, 200);
    assert.equal(importedAgain.json().import.duplicate, true);

    const entriesBefore = store.listInputs({ ticketId: ticket.id }).length;
    const saved = await post("/api/assistant/feedback-draft", {
      itemId: mapping.item_id,
      sessionId: session.id,
      candidate: finalHead,
      entries: [{
        noteId: "N-1", version: 1, body: "Keep this API check explicit",
        source: "arca-manual", included: true, staleReason: null,
      }],
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().draft.entries.length, 1);
    assert.equal(store.listInputs({ ticketId: ticket.id }).length, entriesBefore,
      "saving a draft never writes a Worker input");

    const submitted = await post(`/api/assistant/work-items/${mapping.item_id}/feedback-submit`, {
      revision: mapping.revision,
      ticketId: ticket.id,
      reviewSessionId: session.id,
      candidate: finalHead,
      entries: saved.json().draft.entries,
    });
    assert.equal(submitted.statusCode, 200, submitted.body);
    assert.equal(submitted.json().result.ok, true);
    assert.equal(store.listInputs({ ticketId: ticket.id }).length, entriesBefore + 1);
    const replayedSubmit = await post(`/api/assistant/work-items/${mapping.item_id}/feedback-submit`, {
      revision: mapping.revision,
      ticketId: ticket.id,
      reviewSessionId: session.id,
      candidate: finalHead,
      entries: saved.json().draft.entries,
    });
    assert.equal(replayedSubmit.statusCode, 200, replayedSubmit.body);
    assert.equal(replayedSubmit.json().result.duplicate, true);
    assert.equal(store.listInputs({ ticketId: ticket.id }).length, entriesBefore + 1);

    writeFileSync(path.join(source, "src", "b.txt"), "intro\nadded\n");
    git(["add", "src/b.txt"]);
    git(["commit", "-m", "candidate moved context"]);
    const nextHead = git(["rev-parse", "HEAD"]);
    const nextTree = git(["rev-parse", "HEAD^{tree}"]);
    store.appendEvent(ticket.id, {
      type: "review_dispatched",
      message: "A new candidate makes the old review session stale.",
      data: { finalHead: nextHead, finalTree: nextTree },
    });
    const nextSessionResponse = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    });
    assert.equal(nextSessionResponse.statusCode, 201);
    const nextSession = nextSessionResponse.json().session;
    assert.notEqual(nextSession.id, session.id);
    const staleContext = await get(
      `/api/assistant/work-items/${mapping.item_id}/review?sessionId=${encodeURIComponent(nextSession.id)}`,
    );
    assert.equal(staleContext.statusCode, 200);
    const staleAnnotation = staleContext.json().annotations.find((entry: { noteId: string }) => entry.noteId === "N-1");
    assert.ok(staleAnnotation);
    assert.equal(staleAnnotation.staleReason, "content_shifted");
    assert.equal(staleAnnotation.relocation.relocatedLineStart, 2);

    const relocated = await post(
      `/api/assistant/work-items/${mapping.item_id}/review-annotations/${staleAnnotation.id}/relocate`,
      { sessionId: nextSession.id },
    );
    assert.equal(relocated.statusCode, 200, relocated.body);
    assert.equal(relocated.json().noteId, "N-1");
    assert.equal(relocated.json().version, 2);
    const currentContext = await get(
      `/api/assistant/work-items/${mapping.item_id}/review?sessionId=${encodeURIComponent(nextSession.id)}`,
    );
    assert.equal(currentContext.json().annotations.find((entry: { noteId: string }) => entry.noteId === "N-1").staleReason, null);
    assert.equal(currentContext.json().annotations.find((entry: { noteId: string }) => entry.noteId === "N-1").lineStart, 2);

    const audit = await get(`/api/assistant/work-items/${mapping.item_id}/review-audit?limit=2`);
    assert.equal(audit.statusCode, 200);
    assert.equal(audit.json().entries.length, 2);
    assert.ok(audit.json().nextCursor);
    const invalidCursor = await get(
      `/api/assistant/work-items/${mapping.item_id}/review-audit?afterKey=not-a-real-cursor`,
    );
    assert.equal(invalidCursor.statusCode, 409);
    assert.equal(invalidCursor.json().error.code, "REVIEW_AUDIT_CURSOR_INVALID");
  });

  it("persists a staged, unstaged and untracked candidate and rejects every old-session write after the workspace changes", async () => {
    const { store, config, source, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    mkdirSync(config.workDir, { recursive: true });
    const workspace = path.join(config.workDir, "review-uncommitted-workspace");
    execFileSync("git", ["clone", "--quiet", source, workspace]);
    const git = (args: string[]) => execFileSync("git", args, { cwd: workspace, encoding: "utf8" }).trim();
    const baseCommit = git(["rev-parse", "HEAD"]);
    const baseTree = git(["rev-parse", "HEAD^{tree}"]);

    const ticket = store.receiveEvent({
      id: "review-uncommitted-source",
      sourceKind: "local_panel",
      sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" },
      requestText: "Review staged, unstaged and untracked work",
      metadata: {},
    });
    const mapping = store.db.prepare(
      "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
    ).get(ticket.id) as { item_id: string; revision: number };
    store.updateTask(ticket.id, { state: "REVIEWING", baseCommit, workspacePath: workspace });

    writeFileSync(path.join(workspace, "src", "staged.txt"), "staged\n");
    git(["add", "src/staged.txt"]);
    writeFileSync(path.join(workspace, "src", "a.txt"), "base\nunstaged\n");
    writeFileSync(path.join(workspace, "src", "untracked.txt"), "untracked one\n");
    // Repository configuration must not be able to make the untracked file disappear from a
    // review candidate, even though ordinary `git status` would hide it.
    git(["config", "status.showUntrackedFiles", "no"]);

    const created = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    });
    assert.equal(created.statusCode, 201, created.body);
    const session = created.json().session;
    assert.equal(session.candidateKind, "uncommitted");
    assert.equal(session.finalHead, baseCommit);
    assert.equal(session.finalTree, null);
    assert.equal(session.baseTree, baseTree);
    assert.match(session.candidateKey, /^[a-f0-9]{64}$/);
    assert.equal(session.workspaceFingerprint, session.candidateKey);
    assert.deepEqual(session.files, ["src/a.txt", "src/staged.txt", "src/untracked.txt"]);

    const replayed = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    });
    assert.equal(replayed.statusCode, 200, replayed.body);
    assert.equal(replayed.json().duplicate, true);
    assert.equal(replayed.json().session.id, session.id);

    const context = await get(`/api/assistant/work-items/${mapping.item_id}/review`);
    assert.equal(context.statusCode, 200, context.body);
    assert.equal(context.json().session.status, "current");
    assert.equal(context.json().description.candidateKind, "uncommitted");
    assert.equal(context.json().description.finalHead, baseCommit);
    assert.equal(context.json().description.workspaceFingerprint, session.candidateKey);
    assert.ok(context.json().manualOpen?.steps.length);

    const draft = {
      noteId: "N-dirty-1", version: 1, file: "src/untracked.txt",
      lineRange: { start: 1, end: 1 }, body: "Clarify this new file",
      source: "arca-manual", createdAt: new Date().toISOString(),
    };
    const imported = await post(`/api/assistant/work-items/${mapping.item_id}/review-annotations`, {
      sessionId: session.id, draft,
    });
    assert.equal(imported.statusCode, 201, imported.body);
    assert.equal(
      (store.db.prepare("SELECT candidate FROM annotation_imports WHERE note_id=?").get("N-dirty-1") as { candidate: string }).candidate,
      session.candidateKey,
      "annotation provenance binds the workspace fingerprint rather than the unchanged HEAD",
    );

    const entries = [{
      noteId: "N-dirty-1", version: 1, body: "Clarify this new file",
      source: "arca-manual", included: true, staleReason: null,
    }];
    const saved = await post("/api/assistant/feedback-draft", {
      itemId: mapping.item_id, sessionId: session.id, candidate: session.candidateKey, entries,
    });
    assert.equal(saved.statusCode, 200, saved.body);
    assert.equal(saved.json().draft.candidate, session.candidateKey);
    const inputsBefore = store.listInputs({ ticketId: ticket.id }).length;
    const submitPayload = {
      revision: mapping.revision, ticketId: ticket.id, reviewSessionId: session.id,
      candidate: session.candidateKey, entries: saved.json().draft.entries,
    };
    const submitted = await post(`/api/assistant/work-items/${mapping.item_id}/feedback-submit`, submitPayload);
    assert.equal(submitted.statusCode, 200, submitted.body);
    assert.equal(submitted.json().result.ok, true);
    assert.equal(store.listInputs({ ticketId: ticket.id }).length, inputsBefore + 1);

    writeFileSync(path.join(workspace, "src", "untracked.txt"), "untracked two\n");

    const staleContext = await get(
      `/api/assistant/work-items/${mapping.item_id}/review?sessionId=${encodeURIComponent(session.id)}`,
    );
    assert.equal(staleContext.statusCode, 200, staleContext.body);
    assert.equal(staleContext.json().session.status, "stale");
    assert.equal(staleContext.json().manualOpen, null);
    assert.equal(staleContext.json().annotations.find((entry: { noteId: string }) => entry.noteId === "N-dirty-1").staleReason, "candidate_changed");

    const lateImport = await post(`/api/assistant/work-items/${mapping.item_id}/review-annotations`, {
      sessionId: session.id,
      draft: { ...draft, noteId: "N-dirty-2", body: "This must not bind to the changed workspace" },
    });
    assert.equal(lateImport.statusCode, 409, lateImport.body);
    assert.equal(lateImport.json().error.reason, "review_session_stale");
    const lateDraft = await post("/api/assistant/feedback-draft", {
      itemId: mapping.item_id, sessionId: session.id, candidate: session.candidateKey, entries,
    });
    assert.equal(lateDraft.statusCode, 409, lateDraft.body);
    assert.equal(lateDraft.json().error.reason, "review_session_stale");
    const lateSubmit = await post(`/api/assistant/work-items/${mapping.item_id}/feedback-submit`, submitPayload);
    assert.equal(lateSubmit.statusCode, 409, lateSubmit.body);
    assert.equal(lateSubmit.json().error.reason, "review_session_stale");
    assert.equal(store.listInputs({ ticketId: ticket.id }).length, inputsBefore + 1,
      "a changed workspace cannot replay a previously accepted confirmation");

    const next = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    });
    assert.equal(next.statusCode, 201, next.body);
    assert.notEqual(next.json().session.id, session.id);
    assert.notEqual(next.json().session.candidateKey, session.candidateKey);
    assert.equal(store.getReviewSession(session.id)!.status, "stale");
    assert.equal(next.json().session.status, "current");

    const afterRegistration = await get(`/api/assistant/work-items/${mapping.item_id}/review`);
    assert.equal(afterRegistration.statusCode, 200, afterRegistration.body);
    assert.equal(afterRegistration.json().session.id, next.json().session.id);
  });

  it("requires auth, CSRF and current item scope for every review write", async () => {
    const { app, store, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const ticket = store.receiveEvent({
      id: "review-source-auth", sourceKind: "local_panel", sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" },
      requestText: "Review request for authentication checks", metadata: {},
    });
    const mapping = store.db.prepare(
      "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
    ).get(ticket.id) as { item_id: string; revision: number };
    const unauthenticated = await app.inject({
      method: "GET",
      url: `/api/assistant/work-items/${mapping.item_id}/review`,
      headers: {
        host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317",
        "x-superagent-protocol": CONTROL_PROTOCOL_VERSION,
      },
    });
    assert.equal(unauthenticated.statusCode, 401);
    const noCsrf = await post(`/api/assistant/work-items/${mapping.item_id}/review-sessions`, {
      ticketId: ticket.id,
    }, { "x-csrf-token": "" });
    assert.equal(noCsrf.statusCode, 403);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM review_sessions").get() as { c: number }).c, 0);
  });
});

describe("overall acceptance HTTP command (P1-014..021)", () => {
  function seedDeliveredStep(store: Store, suffix: string) {
    const ticket = store.receiveEvent({
      id: `accept-source-${suffix}`,
      sourceKind: "local_panel",
      sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" },
      requestText: `Deliver an acceptance candidate ${suffix} for the HTTP command`,
      metadata: {},
    });
    const mapping = store.db.prepare(
      "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=?",
    ).get(ticket.id) as { item_id: string; revision: number };
    store.db.prepare(
      "UPDATE work_item_tickets SET role='step', step_id=? WHERE ticket_id=?",
    ).run(`step-${suffix}`, ticket.id);
    store.updateTask(ticket.id, { state: "DELIVERED", activeAssignmentId: null });
    const finalHead = createHash("sha256").update(`head-${suffix}`).digest("hex").slice(0, 40);
    const finalTree = createHash("sha256").update(`tree-${suffix}`).digest("hex").slice(0, 40);
    store.recordEvidence({
      id: `evidence-${suffix}`,
      ticketId: ticket.id,
      kind: "verification_log",
      path: `verification-${suffix}.log`,
      sha256: "c".repeat(64),
      finalHead,
      finalTree,
      checkRunId: null,
      valid: true,
      createdAt: new Date().toISOString(),
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: ticket.id, finalHead, finalTree,
      checkRunIds: [], overall: "PASS",
      acceptance: [{ id: "A1", status: "PASS", reason: "verified" }], issues: [],
    });
    store.recordDeliveryFact({
      ticketId: ticket.id, kind: "delivered", finalHead, finalTree,
      sourceId: `delivery:${ticket.id}:${finalHead}:${finalTree}`,
    });
    return { ...mapping, ticketId: ticket.id, finalHead, finalTree };
  }

  it("GET never executes acceptance; POST freezes the latest revision, passes once and enqueues one notice", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const seeded = seedDeliveredStep(store, "pass");
    const before = await get(`/api/assistant/work-items/${seeded.item_id}`);
    assert.equal(before.statusCode, 200);
    assert.notEqual(before.json().item.state, "ACCEPTED");
    assert.equal(store.listWorkItemEvents({ itemId: seeded.item_id, kind: "overall_acceptance_passed" }).length, 0,
      "opening details never runs acceptance");

    const passed = await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    });
    assert.equal(passed.statusCode, 200, passed.body);
    assert.equal(passed.json().execution.passed, true);
    assert.ok(passed.json().execution.freezeId);
    const replay = await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    });
    assert.equal(replay.statusCode, 200);
    assert.equal(store.listWorkItemEvents({ itemId: seeded.item_id, kind: "overall_acceptance_passed" }).length, 1,
      "a replay writes no second conclusion");
    const accepted = await get(`/api/assistant/work-items/${seeded.item_id}`);
    assert.equal(accepted.json().item.state, "ACCEPTED");
    const notices = store.listNotificationOutbox().filter((notice) =>
      notice.kind === "accepted" && notice.recipient === "Administrator");
    assert.equal(notices.length, 1, "the real acceptance fact enters the notification outbox exactly once");

    // A newer confirmed revision makes the old revision stale for the HTTP command.
    store.db.prepare(
      `INSERT INTO work_item_revisions(item_id, revision, plan_id, goal, acceptance_json, created_at, change_reason)
       VALUES (?, 2, NULL, 'Updated goal', '[]', ?, 'user edit')`,
    ).run(seeded.item_id, new Date().toISOString());
    const stale = await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    });
    assert.equal(stale.statusCode, 409);
    assert.equal(stale.json().error.code, "SNAPSHOT_STALE");
  });

  it("a failed re-check, invalidation or newly added step cannot retain an old ACCEPTED state", async () => {
    const { store, get, post } = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    const seeded = seedDeliveredStep(store, "history");
    assert.equal((await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    })).json().execution.passed, true);
    assert.equal((await get(`/api/assistant/work-items/${seeded.item_id}`)).json().item.state, "ACCEPTED");

    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(seeded.ticketId);
    store.recordDeliveryFact({
      ticketId: seeded.ticketId,
      kind: "delivery_invalidated",
      finalHead: seeded.finalHead,
      finalTree: seeded.finalTree,
      sourceId: `invalidate:${seeded.ticketId}`,
    });
    assert.notEqual((await get(`/api/assistant/work-items/${seeded.item_id}`)).json().item.state, "ACCEPTED");
    const failed = await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    });
    assert.equal(failed.statusCode, 200);
    assert.equal(failed.json().execution.passed, false);
    assert.ok(failed.json().execution.missingRequired.length > 0);
    const outcomes = store.listWorkItemEvents({ itemId: seeded.item_id })
      .filter((event) => event.kind === "overall_acceptance_passed" || event.kind === "overall_acceptance_failed")
      .map((event) => event.kind);
    assert.deepEqual(outcomes, ["overall_acceptance_passed", "overall_acceptance_failed"]);
    assert.ok(store.listNotificationOutbox().some((notice) => notice.kind === "acceptance_failed"));

    // Restore the old facts, pass explicitly, then add a new required step. The old freeze cannot
    // hide that new candidate until another explicit acceptance run.
    store.db.prepare("UPDATE evidence SET valid=1 WHERE ticket_id=?").run(seeded.ticketId);
    store.recordDeliveryFact({
      ticketId: seeded.ticketId, kind: "delivered", finalHead: seeded.finalHead, finalTree: seeded.finalTree,
      sourceId: `redeliver:${seeded.ticketId}`,
    });
    assert.equal((await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    })).json().execution.passed, true);
    assert.equal((await get(`/api/assistant/work-items/${seeded.item_id}`)).json().item.state, "ACCEPTED");

    const second = seedDeliveredStep(store, "second");
    // Move the new Ticket into the existing item/revision as a second required step.
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=? WHERE ticket_id=?")
      .run(seeded.item_id, seeded.revision, second.ticketId);
    // Remove the auto-registered orphan item from the second receiveEvent path; the mapping is now explicit.
    assert.notEqual((await get(`/api/assistant/work-items/${seeded.item_id}`)).json().item.state, "ACCEPTED",
      "a newly added step invalidates the prior overall pass until re-run");
    const rerun = await post(`/api/assistant/work-items/${seeded.item_id}/overall-acceptance`, {
      revision: seeded.revision,
    });
    assert.equal(rerun.statusCode, 200);
    assert.equal(rerun.json().execution.passed, true);
    assert.equal((await get(`/api/assistant/work-items/${seeded.item_id}`)).json().item.state, "ACCEPTED");
  });
});
