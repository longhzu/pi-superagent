import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { stringify } from "yaml";
import { CONTROL_PROTOCOL_VERSION, createMandate, type AssistantMessage, type AssistantSession, type ProjectBrief, type ProjectPolicy, type TaskProposal } from "@superagent/contracts";
import { describe, it } from "vitest";
import { loadConfig } from "./config.js";
import { Store } from "./store/store.js";
import { PanelAuth } from "./security/auth.js";
import { buildApp } from "./app.js";
import type { ProposalRouter } from "./router/router.js";
import type { Scheduler } from "./scheduler/scheduler.js";
import type { SharedMemoryLike } from "./memory/shared-memory.js";

async function fixture(env: NodeJS.ProcessEnv = {}) {
  const root = mkdtempSync(path.join(tmpdir(), "superagent-app-"));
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
    commands: [{ id: "check", label: "Node", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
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
      risks: [], ambiguities: [], steps: ["Edit", "Verify"],
    };
    store.saveProposal(ticketId, proposal);
    return proposal;
  } };
  const scheduler = { cancel: async () => {}, answerPendingAction: async () => {} } as unknown as Scheduler;
  const app = await buildApp({ config, store, auth, router, scheduler });
  const login = await app.inject({ method: "POST", url: "/api/auth/login", headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" }, payload: { secret: readFileSync(path.join(config.controlDir, "bootstrap.secret"), "utf8").trim() } });
  const setCookie = login.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(";", 1)[0]!;
  const csrf = login.json().csrf as string;
  const headers = { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", cookie, "x-csrf-token": csrf, "x-superagent-protocol": CONTROL_PROTOCOL_VERSION };
  const post = (url: string, body: unknown) => app.inject({ method: "POST", url, headers, payload: body as Record<string, unknown> });
  const get = (url: string) => app.inject({ method: "GET", url, headers });
  const postLegacy = (url: string, body: unknown) => app.inject({
    method: "POST", url,
    headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", cookie, "x-csrf-token": csrf },
    payload: body as Record<string, unknown>,
  });
  return { app, config, store, post, postLegacy, get, headers };
}

describe("assistant home v2 flag precedence", () => {
  it("is off by default, needs the server variable, and loses to the assistant master flag", async () => {
    const off = await fixture();
    try {
      const overview = await off.get("/api/overview");
      assert.equal(overview.statusCode, 200);
      assert.equal(overview.json().assistantHomeV2, false, "unset means the old page");
    } finally { await off.app.close(); }

    const on = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "1" });
    try {
      assert.equal(on.config.assistantHomeV2, true);
      const overview = await on.get("/api/overview");
      assert.equal(overview.json().assistantHomeV2, true, "variable 1 with the assistant flag on enables the new page");
      on.store.setFeatureFlag("assistant", false);
      const masterOff = await on.get("/api/overview");
      assert.equal(masterOff.json().assistantHomeV2, false, "the assistant master flag has priority");
    } finally { await on.app.close(); }

    const zero = await fixture({ PI_SUPERAGENT_ASSISTANT_HOME_V2: "0" });
    try {
      const overview = await zero.get("/api/overview");
      assert.equal(overview.json().assistantHomeV2, false, "explicit 0 keeps the old page");
    } finally { await zero.app.close(); }
  });
});

describe("panel security headers", () => {
  it("sets a restrictive same-origin CSP without allowing inline or third-party scripts", async () => {
    const instance = await fixture();
    try {
      const response = await instance.app.inject({
        method: "GET",
        url: "/api/health",
        headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" },
      });
      assert.equal(response.statusCode, 200);
      const csp = String(response.headers["content-security-policy"] ?? "");
      assert.match(csp, /default-src 'self'/);
      assert.match(csp, /script-src 'self'/);
      assert.match(csp, /object-src 'none'/);
      assert.match(csp, /frame-ancestors 'none'/);
      assert.doesNotMatch(csp, /script-src[^;]*(?:unsafe-inline|unsafe-eval|https?:|\*)/);
    } finally {
      await instance.app.close();
    }
  });
});

describe("direct task creation registers a verifiable source (P0-016)", () => {
  it("registers one standalone item, reuses retries and refuses conflicting keys", async () => {
    const { app, store, post } = await fixture();
    try {
      const first = await post("/api/tasks", { projectId: "demo", requestText: "Prevent duplicate orders in checkout", idempotencyKey: "key-1" });
      assert.equal(first.statusCode, 202, first.body);
      const ticketId = first.json().ticket.id as string;
      const retry = await post("/api/tasks", { projectId: "demo", requestText: "Prevent duplicate orders in checkout", idempotencyKey: "key-1" });
      assert.equal(retry.statusCode, 202);
      assert.equal(retry.json().ticket.id, ticketId, "a retry reuses the first Ticket");
      const conflict = await post("/api/tasks", { projectId: "demo", requestText: "A completely different goal", idempotencyKey: "key-1" });
      assert.equal(conflict.statusCode, 409, conflict.body);
      const items = store.listWorkItemsByProject("demo");
      assert.equal(items.length, 1, "exactly one work item for the idempotent creation");
      assert.equal(items[0]!.ownerActor, "Administrator");
      assert.equal(items[0]!.originKind, "source_event");
      assert.equal(items[0]!.originalRequest, "Prevent duplicate orders in checkout");
      // The old task response shape is unchanged.
      assert.equal(typeof first.json().ticket, "object");
    } finally { await app.close(); }
  });
});

describe("explicit participation on real decisions (P0-020)", () => {
  it("records the session actor when an approval succeeds and not when it is refused", async () => {
    const { app, store, post } = await fixture();
    try {
      // A plan-step Ticket so the mapped item exists.
      const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
      const { plan, steps } = store.createAssistantPlan({
        sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "One step.",
        steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
      });
      const { LocalPanelSource } = await import("./source/local-panel-source.js");
      const source = new LocalPanelSource(store);
      const submitted = source.submit({
        projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
        eventId: `assistant-plan-${plan.id}-implement`,
        metadata: { createdBy: "assistant", sessionId: session.id, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
      });
      const ticketId = submitted.ticketId;
      const item = (store.db.prepare("SELECT item_id FROM work_item_tickets WHERE ticket_id=?").get(ticketId) as { item_id: string }).item_id;
      // Approve the mapped Ticket through the real route.
      const proposal: TaskProposal = {
        goal: "Exercise participation", audience: "Operators", includedScope: ["src"], excludedScope: [],
        allowedRoots: ["src"], commandIds: ["check"],
        acceptance: [{ id: "A1", text: "Check passes", required: true }],
        risks: [], ambiguities: [], steps: ["Implement"],
      };
      store.saveProposal(ticketId, proposal);
      store.updateTask(ticketId, { state: "AWAITING_CONFIRMATION" });
      const approved = await post(`/api/tasks/${ticketId}/approve`, proposal);
      assert.equal(approved.statusCode, 200, approved.body);
      const events = store.listWorkItemEvents({ itemId: item, kind: "participated" });
      assert.equal(events.length, 1);
      assert.equal(events[0]!.actor, "Administrator");
      // A refused decision (wrong state) records nothing new.
      store.updateTask(ticketId, { state: "QUEUED" });
      const refused = await post(`/api/tasks/${ticketId}/approve`, proposal);
      assert.ok(refused.statusCode >= 400);
      assert.equal(store.listWorkItemEvents({ itemId: item, kind: "participated" }).length, 1);
    } finally { await app.close(); }
  });
});

describe("Local Panel workflow", () => {
  it("exposes incidents and a machine view that S49 and S50 were missing entirely", async () => {
    // Before this, scripts/m5-s49-50-53-56.mjs could only report "no such surface exists in apps/web yet".
    // These two reads are the half of the Panel those gates need; the write side deliberately reuses the
    // already-audited approval, cancel and reconcile routes rather than opening a second control surface.
    const { store, get } = await fixture();
    // Incidents and AgentNodes hang off a Ticket by foreign key, so the fixture has to create one the same way
    // the scheduler tests do. My first attempt passed an invented ticket id and hit the constraint.
    const ticket = store.receiveEvent({
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" },
      requestText: "Surface watchdog incidents and machine slots in the Panel", metadata: {},
    });
    const incident = store.createIncident({
      ticketId: ticket.id, kind: "STALL", severity: "high", summary: "Assignment made no progress",
      safePaused: false, snapshotDigest: "a".repeat(64),
    });

    const listed = await get("/api/incidents");
    assert.equal(listed.statusCode, 200);
    const incidents = listed.json().incidents as Array<Record<string, unknown>>;
    assert.ok(incidents.some((entry) => entry.id === incident.id), "the incident the watchdog would surface must reach the Panel");

    const filtered = await get("/api/incidents?status=OPEN&limit=1");
    assert.equal(filtered.statusCode, 200);
    assert.ok((filtered.json().incidents as unknown[]).length <= 1, "the limit must be honoured rather than fetched and discarded");

    const machines = await get("/api/machines");
    assert.equal(machines.statusCode, 200);
    const view = machines.json();
    assert.equal(view.local.role, "control-plane");
    assert.ok(typeof view.local.hostname === "string" && view.local.hostname.length > 0);
    assert.equal(view.local.boundHost, "127.0.0.1", "the machine view must not hide a non-loopback bind");
    assert.equal(view.daemonEnrolmentEnabled, false, "with no registry wired the Panel must say so rather than imply a fleet");
    assert.deepEqual(view.daemons, []);
    assert.ok(Array.isArray(view.slots) && view.slots.length > 0);
    assert.ok(view.slots.every((slot: { busy: boolean }) => slot.busy === false), "no AgentNode exists yet, so no slot may read as busy");
  });

  it("marks a Worker slot busy only while an AgentNode is live on it", async () => {
    const { config, store, post, get } = await fixture();
    // Driven through the real Panel route rather than hand-seeded rows: an AgentNode hangs off a Mandate and an
    // Assignment, and both my earlier attempts (a made-up assignment id, then a hand-built Mandate on a DRAFT
    // Ticket) were rejected by the store's own invariants. Using the app flow tests the same thing without
    // bypassing them.
    const createdTask = await post("/api/tasks", {
      projectId: "demo", requestText: "Occupy a worker slot and release it when the AgentNode terminates",
    });
    assert.equal(createdTask.statusCode, 202, createdTask.body);
    const ticketId = createdTask.json().ticket.id as string;
    await new Promise((resolve) => setImmediate(resolve));
    const approved = await post(`/api/tasks/${ticketId}/approve`, store.getTask(ticketId).proposal);
    assert.equal(approved.statusCode, 200, approved.body);
    const slot = `worker-${config.workerSlots}`;
    const assignment = store.createAssignment(ticketId, store.getTask(ticketId).mandate!.mandateId, slot);
    const agent = store.createAgentNode({
      ticketId, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: slot,
      mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Hold a slot", allowedRoots: ["src"],
    });
    store.updateAgentNode(agent.id, { state: "RUNNING" });
    const busy = (await get("/api/machines")).json().slots.find((entry: { slot: string }) => entry.slot === slot);
    assert.equal(busy.busy, true);
    assert.equal(busy.agentNodeId, agent.id);

    // Terminal must not read as held: the previous code listed every state including COMPLETED, which would
    // have shown an occupied slot long after the work finished.
    store.failAgentNode(agent.id, "done", "worker_reported_failure");
    const freed = (await get("/api/machines")).json().slots.find((entry: { slot: string }) => entry.slot === slot);
    assert.equal(freed.busy, false, "a terminal AgentNode must release its slot in the Panel view");
  });

  it("rejects a legacy mutating client before any partial operation", async () => {
    const { app, store, postLegacy } = await fixture();
    try {
      const response = await postLegacy("/api/tasks", { projectId: "demo", requestText: "Legacy client must not create a task" });
      assert.equal(response.statusCode, 426);
      assert.equal(store.listTasks().length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("requires human confirmation and enforces three queued tickets transactionally", async () => {
    const { app, store, post } = await fixture();
    try {
      for (let index = 0; index < 4; index += 1) {
        const created = await post("/api/tasks", { projectId: "demo", requestText: `Implement scoped feature number ${index}` });
        assert.equal(created.statusCode, 202);
        const id = created.json().ticket.id as string;
        await new Promise((resolve) => setImmediate(resolve));
        assert.equal(store.getTask(id).state, "AWAITING_CONFIRMATION");
        const approved = await post(`/api/tasks/${id}/approve`, store.getTask(id).proposal);
        assert.equal(approved.statusCode, index < 3 ? 200 : 400, approved.body);
        if (index < 3) assert.equal(store.getTask(id).approvalHash?.length, 64);
      }
      assert.equal(store.listTasks().filter((task) => task.state === "QUEUED").length, 3);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("registers an external Source and uses persistent release approvals for auto", async () => {
    const { app, config, store, post, get } = await fixture();
    try {
      const registered = await post("/api/sources/register", {
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
      });
      assert.equal(registered.statusCode, 201, registered.body);
      assert.equal(registered.json().setting.mode, "off");
      assert.equal(store.getFeatureFlags().externalSources, false);

      const auto = await post("/api/sources/mode", {
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        mode: "auto",
      });
      assert.equal(auto.statusCode, 409, auto.body);
      assert.match(auto.json().message, /release approval is incomplete/);
      assert.deepEqual(auto.json().missingGateIds, ["S43", "S44", "S45", "S46", "S47", "S48"]);

      const observe = await post("/api/sources/mode", {
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        mode: "observe",
      });
      assert.equal(observe.statusCode, 200, observe.body);
      assert.equal(observe.json().setting.mode, "observe");

      const gateIds = ["S43", "S44", "S45", "S46", "S47", "S48"];
      mkdirSync(path.join(config.evidenceDir, "release"), { recursive: true });
      const evidence = gateIds.map((gateId) => {
        const evidencePath = `release/${gateId}.json`;
        const body = JSON.stringify({ gateId, result: "PASS", host: "test" });
        writeFileSync(path.join(config.evidenceDir, evidencePath), body);
        return { gateId, evidencePath, sha256: createHash("sha256").update(body).digest("hex") };
      });
      const prematureAuto = await post("/api/sources/mode", {
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        mode: "auto",
      });
      assert.equal(prematureAuto.statusCode, 409, prematureAuto.body);

      const approval = await post("/api/release-approvals", {
        id: "release-test-auto",
        scope: "source-auto:github:test-org/test-repo",
        requiredGateIds: gateIds,
        evidence,
      });
      assert.equal(approval.statusCode, 201, approval.body);
      const afterApprovalAuto = await post("/api/sources/mode", {
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        mode: "auto",
      });
      assert.equal(afterApprovalAuto.statusCode, 409, afterApprovalAuto.body);
      assert.match(afterApprovalAuto.json().message, /externalSources Feature Flag is disabled/);

      const enabled = await post("/api/features/externalSources", { enabled: true });
      assert.equal(enabled.statusCode, 200, enabled.body);
      const releasedAuto = await post("/api/sources/mode", {
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        mode: "auto",
      });
      assert.equal(releasedAuto.statusCode, 200, releasedAuto.body);
      assert.equal(releasedAuto.json().setting.mode, "auto");

      const revoked = await post("/api/release-approvals/release-test-auto/revoke", {
        reason: "Revocation must stop auto without manual mode changes.",
      });
      assert.equal(revoked.statusCode, 200, revoked.body);
      const reverted = await get("/api/sources");
      assert.equal(reverted.statusCode, 200, reverted.body);
      assert.equal(reverted.json().settings[0]?.mode, "observe");
      assert.equal(reverted.json().runtime.featureFlagEnabled, true);
      assert.deepEqual(
        reverted.json().autoGates["github:test-org/test-repo"]?.missingGateIds,
        ["S43", "S44", "S45", "S46", "S47", "S48"],
      );

      const sources = await get("/api/sources");
      assert.equal(sources.statusCode, 200, sources.body);
      assert.equal(sources.json().runtime.configuredEnabled, false);
      assert.equal(sources.json().settings.length, 1);
      assert.equal(sources.json().events.length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("audits a Panel incident acknowledgement on the Ticket timeline", async () => {
    // S50 is "operable from the Panel with full audit", so the test asserts the event, not just the row.
    // store.acknowledgeIncident records actor and time on the incident but writes no event by design, because
    // the Watchdog's own automated path must stay read-only; the audited trail is the route's job.
    const { store, post, get } = await fixture();
    const createdTask = await post("/api/tasks", {
      projectId: "demo", requestText: "Acknowledge a watchdog incident through the Panel route",
    });
    const ticketId = createdTask.json().ticket.id as string;
    const incident = store.createIncident({
      ticketId, kind: "LOOP", severity: "medium", summary: "Repair loop without progress",
      safePaused: false, snapshotDigest: "b".repeat(64),
    });

    const acknowledged = await post(`/api/incidents/${incident.id}/acknowledge`, {});
    assert.equal(acknowledged.statusCode, 200, acknowledged.body);
    assert.equal(acknowledged.json().incident.status, "ACKNOWLEDGED");

    const events = (await get(`/api/tasks/${ticketId}/events`)).json().events as Array<{ type: string; data?: Record<string, unknown> }>;
    const audit = events.find((entry) => entry.type === "incident_acknowledged");
    assert.ok(audit, "an operator action must appear in the Ticket event timeline");
    assert.equal(audit?.data?.incidentId, incident.id);
    assert.equal(audit?.data?.kind, "LOOP");

    // Repeating it must not forge a second decision on the same incident.
    const again = await post(`/api/incidents/${incident.id}/acknowledge`, {});
    assert.equal(again.statusCode, 200);
    const after = (await get(`/api/tasks/${ticketId}/events`)).json().events as Array<{ type: string }>;
    assert.equal(after.filter((entry) => entry.type === "incident_acknowledged").length, 1,
      "acknowledging twice must not write two audit events for one decision");

    const missing = await post("/api/incidents/INC-nope/acknowledge", {});
    assert.equal(missing.statusCode, 404);
  });

  it("exposes exact-target Outbox creation, lookup, cancellation, receipts, failure, and reconciliation", async () => {
    const { app, store, post, get } = await fixture();
    try {
      const createdTask = await post("/api/tasks", {
        projectId: "demo",
        requestText: "Exercise the controlled external action lifecycle",
      });
      assert.equal(createdTask.statusCode, 202, createdTask.body);
      const ticketId = createdTask.json().ticket.id as string;
      await new Promise((resolve) => setImmediate(resolve));
      const approvedTask = await post(`/api/tasks/${ticketId}/approve`, store.getTask(ticketId).proposal);
      assert.equal(approvedTask.statusCode, 200, approvedTask.body);

      const thread = store.getThreadByTicket(ticketId);
      store.db.prepare(`UPDATE threads SET source_kind='github',
        source_instance_id='test-org/test-repo', external_key='issue:7' WHERE id=?`)
        .run(thread.id);
      const target = {
        kind: "github_issue_comment",
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        externalThreadKey: "issue:7",
        locator: "issue:7",
      };
      const create = async (suffix: string) => {
        const response = await post("/api/outbox", {
          ticketId,
          actionKind: "github.comment.create",
          payload: { body: `API lifecycle ${suffix}` },
          target,
          idempotencyKey: `api-outbox-${suffix}`,
        });
        assert.equal(response.statusCode, 201, response.body);
        return response.json().message as {
          id: string;
          payloadDigest: string;
          targetDigest: string;
        };
      };
      const approve = async (message: { id: string; payloadDigest: string }) => {
        const response = await post(`/api/outbox/${message.id}/approve`, {
          payloadDigest: message.payloadDigest,
          approvalHash: store.getTask(ticketId).approvalHash,
          expiresAt: new Date(Date.now() + 120_000).toISOString(),
        });
        assert.equal(response.statusCode, 200, response.body);
        return response.json().message as { id: string; state: string };
      };

      const cancelledMessage = await create("cancel");
      const lookup = await get(`/api/outbox/${cancelledMessage.id}`);
      assert.equal(lookup.statusCode, 200, lookup.body);
      assert.equal(lookup.json().message.target.locator, "issue:7");
      const cancelled = await post(`/api/outbox/${cancelledMessage.id}/cancel`, {
        reason: "Cancelled before release.",
      });
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      assert.equal(cancelled.json().message.state, "CANCELLED");

      const succeededMessage = await create("success");
      await approve(succeededMessage);
      store.beginOutboxDispatch(succeededMessage.id, store.getTask(ticketId).approvalHash!);
      const completed = await post(`/api/outbox/${succeededMessage.id}/complete`, {
        externalId: "comment:api-1",
        payloadDigest: succeededMessage.payloadDigest,
        targetDigest: succeededMessage.targetDigest,
        verifiedAt: new Date().toISOString(),
      });
      assert.equal(completed.statusCode, 200, completed.body);
      assert.equal(completed.json().message.state, "SUCCEEDED");

      const failedMessage = await create("fail");
      await approve(failedMessage);
      store.beginOutboxDispatch(failedMessage.id, store.getTask(ticketId).approvalHash!);
      const failed = await post(`/api/outbox/${failedMessage.id}/fail`, {
        reason: "GitHub rejected the approved request.",
      });
      assert.equal(failed.statusCode, 200, failed.body);
      assert.equal(failed.json().message.state, "FAILED");

      const unknownMessage = await create("reconcile");
      await approve(unknownMessage);
      store.beginOutboxDispatch(unknownMessage.id, store.getTask(ticketId).approvalHash!);
      store.markOutboxUnknown(unknownMessage.id, "Connection closed after write.");
      const reconciled = await post(`/api/outbox/${unknownMessage.id}/reconcile`, {
        found: true,
        receipt: {
          externalId: "comment:api-2",
          payloadDigest: unknownMessage.payloadDigest,
          targetDigest: unknownMessage.targetDigest,
          verifiedAt: new Date().toISOString(),
        },
      });
      assert.equal(reconciled.statusCode, 200, reconciled.body);
      assert.equal(reconciled.json().message.state, "SUCCEEDED");
    } finally {
      await app.close();
      store.close();
    }
  });
});

// The source-auto release is the one approval that keeps working after it is given, so the path that grants it
// has to be a human action in the Panel and nothing else. These cases cover the grant, the double-grant, and the
// two ways a staged proposal can be untrustworthy.
describe("release approval proposals granted from the Panel", () => {
  const gates = ["S43", "S44", "S45", "S46", "S47", "S48"];

  async function stage(options: { escape?: boolean; tamper?: boolean; withWhat?: boolean; unknownKey?: boolean } = {}) {
    const { app, config, store, get, post } = await fixture();
    mkdirSync(config.evidenceDir, { recursive: true });
    const evidence = gates.map((gateId) => {
      const name = `${gateId.toLowerCase()}-evidence.json`;
      writeFileSync(path.join(config.evidenceDir, name), JSON.stringify({ gateId, verdict: "PASS" }));
      return { gateId, evidencePath: name, sha256: "" };
    });
    for (const item of evidence) {
      item.sha256 = createHash("sha256").update(readFileSync(path.join(config.evidenceDir, item.evidencePath))).digest("hex");
    }
    // The staged proposal in the acceptance evidence directory carries a per-row `what` note, and the grant
    // route re-parses that payload through the same schema. These fixtures are built to match those bytes
    // rather than a convenient subset, because the real thing could not be approved at all.
    if (options.withWhat) {
      for (const item of evidence) Object.assign(item, { what: `${item.gateId} evidence from the real acceptance run; path and digest per the report` });
    }
    if (options.unknownKey) {
      for (const item of evidence) Object.assign(item, { what2: "nobody declared this" });
    }
    if (options.escape) {
      const outside = path.join(config.dataDir, "outside-evidence.json");
      writeFileSync(outside, "not inside the evidence directory");
      evidence[0] = { ...evidence[0]!, evidencePath: path.relative(config.evidenceDir, outside), sha256: createHash("sha256").update(readFileSync(outside)).digest("hex") };
    }
    if (options.tamper) {
      writeFileSync(path.join(config.evidenceDir, gates[0]!.toLowerCase() + "-evidence.json"), JSON.stringify({ gateId: "S43", verdict: "FAIL" }));
    }
    const proposalId = `prop-${randomUUID().slice(0, 8)}`;
    writeFileSync(path.join(config.evidenceDir, `release-proposal-${proposalId}.json`), JSON.stringify({
      proposalId,
      note: "覆盖 S43-S48 的 source-auto 放行，由验收脚本在 prepare 阶段生成",
      payload: {
        id: `release-${proposalId}`,
        scope: "source-auto:github:example-org/superagent-test-repo",
        requiredGateIds: gates,
        evidence,
      },
    }));
    return { app, config, store, get, post, proposalId };
  }

  it("grants a staged proposal whose evidence rows carry the what note, and stores only the digested fields", async () => {
    const { app, get, post, store, proposalId } = await stage({ withWhat: true });
    const twin = await stage();
    try {
      const listed = await get("/api/release-approvals/proposals");
      const entry = listed.json().proposals.find((item: { id: string }) => item.id === proposalId);
      assert.ok(entry, "a proposal carrying notes must still be listed");
      assert.equal(entry.payload.evidence[0].what.length > 0, true);
      assert.equal(store.listReleaseApprovals().length, 0, "listing must not authorise anything");

      const granted = await post(`/api/release-approvals/proposals/${proposalId}/grant`, {});
      assert.equal(granted.statusCode, 201, `the what note must not block a grant: ${granted.body}`);
      const approval = granted.json().approval;
      assert.equal(approval.evidence.length, gates.length);
      assert.equal(approval.evidence.every((item: Record<string, unknown>) =>
        Object.keys(item).every((key) => ["gateId", "evidencePath", "sha256"].includes(key))), true,
        `the note must not reach the stored record: ${JSON.stringify(approval.evidence[0])}`);

      // Same shape with and without the note: the digest is computed over three fields, never over prose.
      const twinGranted = await twin.post(`/api/release-approvals/proposals/${twin.proposalId}/grant`, {});
      assert.equal(twinGranted.statusCode, 201, twinGranted.body);
      const shapeOf = (item: Record<string, unknown>) => Object.keys(item).sort().join(",");
      assert.equal(shapeOf(approval.evidence[0]), shapeOf(twinGranted.json().approval.evidence[0]),
        "the stored evidence shape must not depend on whether a note was present");
      assert.equal(approval.requiredGateIds.length, twinGranted.json().approval.requiredGateIds.length);
    } finally {
      await app.close();
      await twin.app.close();
    }
  });

  // Admitting one documented field must not turn the strict schema off.
  it("still refuses an undeclared key, on the grant route and on the manual route", async () => {
    const { app, post, store, proposalId } = await stage({ withWhat: true, unknownKey: true });
    try {
      const granted = await post(`/api/release-approvals/proposals/${proposalId}/grant`, {});
      assert.notEqual(granted.statusCode, 201, `an undeclared key slipped through: ${granted.body}`);
      assert.equal(store.listReleaseApprovals().length, 0, "a refused grant records nothing");

      const direct = await post("/api/release-approvals", {
        id: "release-direct-unknown",
        scope: "source-auto:github:example-org/superagent-test-repo",
        requiredGateIds: gates,
        evidence: [{ gateId: "S43", evidencePath: "s43-evidence.json", sha256: "a".repeat(64), what2: "nope" }],
      });
      assert.notEqual(direct.statusCode, 201, "the manual route must stay as strict as the grant route");
    } finally {
      await app.close();
    }
  });

  it("lists a staged proposal and grants it only when the person clicks", async () => {
    const { app, config, get, post, store, proposalId } = await stage();
    try {
      const listed = await get("/api/release-approvals/proposals");
      assert.equal(listed.statusCode, 200, listed.body);
      const entry = listed.json().proposals.find((item: { id: string }) => item.id === proposalId);
      assert.ok(entry, `proposal ${proposalId} was not listed: ${JSON.stringify(listed.json().proposals?.map((p: { id: string }) => p.id))}`);
      assert.equal(entry.alreadyGranted, false);
      assert.equal(entry.problem, null);
      assert.deepEqual(entry.payload.requiredGateIds, gates);
      assert.equal(store.listReleaseApprovals().length, 0, "listing must not authorise anything");

      const granted = await post(`/api/release-approvals/proposals/${proposalId}/grant`, {});
      assert.equal(granted.statusCode, 201, granted.body);
      assert.equal(granted.json().approval.approver, "Administrator", "the approver has to be the Panel session principal");
      assert.deepEqual(granted.json().approval.requiredGateIds, gates);
      assert.equal(/^[a-f0-9]{64}$/.test(granted.json().approval.approvalDigest), true);

      const after = await get("/api/release-approvals/proposals");
      assert.equal(after.json().proposals.find((item: { id: string }) => item.id === proposalId), undefined,
        "a granted proposal must stop being offered");
      const renamed = readdirSync(config.evidenceDir).filter((name) => name.startsWith(`release-proposal-${proposalId}.json.granted-`));
      assert.equal(renamed.length, 1, `the proposal file must be kept, renamed: ${renamed.join(",")}`);

      const again = await post(`/api/release-approvals/proposals/${proposalId}/grant`, {});
      assert.equal(again.statusCode, 404, "a second grant of the same proposal is not a thing");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a proposal whose evidence bytes changed after staging", async () => {
    const { app, config, get, post, store, proposalId } = await stage({ tamper: true });
    try {
      const granted = await post(`/api/release-approvals/proposals/${proposalId}/grant`, {});
      assert.equal(granted.statusCode, 400, `expected a digest mismatch refusal, got ${granted.statusCode}: ${granted.body}`);
      assert.match(granted.body, /digest mismatch/i);
      assert.equal(store.listReleaseApprovals().length, 0, "a refused grant must leave no approval behind");
      const still = await get("/api/release-approvals/proposals");
      assert.ok(still.json().proposals.some((item: { id: string }) => item.id === proposalId),
        "the refused proposal stays available for the human to look at");
      assert.equal(existsSync(path.join(config.evidenceDir, `release-proposal-${proposalId}.json`)), true,
        "a refused proposal must not be deleted or renamed");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses evidence that points outside the evidence directory", async () => {
    const { app, post, store, proposalId } = await stage({ escape: true });
    try {
      const granted = await post(`/api/release-approvals/proposals/${proposalId}/grant`, {});
      assert.equal(granted.statusCode, 400, `expected a containment refusal, got ${granted.statusCode}: ${granted.body}`);
      assert.equal(store.listReleaseApprovals().length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a grant from a caller with no Panel session at all", async () => {
    // The whole point of putting this in the Panel is that the approver is a person with a session. A script
    // hitting the route without one must be turned away before any of the grant logic runs.
    const { app, store, proposalId } = await stage();
    try {
      const anonymous = await app.inject({
        method: "POST",
        url: `/api/release-approvals/proposals/${proposalId}/grant`,
        headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", "x-superagent-protocol": CONTROL_PROTOCOL_VERSION },
        payload: {},
      });
      assert.equal(anonymous.statusCode, 401, `expected an unauthenticated refusal, got ${anonymous.statusCode}: ${anonymous.body}`);
      assert.equal(store.listReleaseApprovals().length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });
});

// Item one of the operator's 2026-11-30 list: one read-only endpoint that answers "why is this Ticket here".
// The assertions compare against direct queries rather than against numbers I typed, so the route cannot drift
// from the ledger it summarises.
describe("the why trace endpoint", () => {
  it("agrees with the store on events, usage, mandates and the parent chain", async () => {
    const { app, store, post, get } = await fixture();
    try {
      const created = await post("/api/tasks", { projectId: "demo", requestText: "Trace why for this ticket" });
      const ticketId = created.json().ticket.id as string;
      for (const label of ["first", "second", "third"]) {
        store.appendEvent(ticketId, { type: "acceptance_driver_check", level: "info", message: `why trace probe ${label}`, data: { label } });
      }
      store.recordUsage({
        role: "Worker", ticketId, mandateId: null, assignmentId: null, agentNodeId: null,
        requestId: `why-${randomUUID()}`, attempt: 1, input: 11, output: 22, cacheRead: 0, cacheWrite: 0,
        total: 33, simulated: true, createdAt: new Date().toISOString(),
      });

      const why = await get(`/api/tasks/${ticketId}/why`);
      assert.equal(why.statusCode, 200, why.body);
      const trace = why.json().why;
      assert.equal(trace.ticketId, ticketId);
      assert.equal(trace.events.length, store.listEvents(ticketId).length, "the trace must carry exactly the persisted events");
      assert.ok(trace.events.length >= 3, `expected the three appended events, saw ${trace.events.length}`);
      assert.equal(trace.usage.length, store.listUsage(ticketId).length);
      assert.equal(trace.usage.reduce((sum: number, item: { total: number }) => sum + item.total, 0), 33);
      assert.equal(trace.chain.length, 0, "a fresh ticket has no parent");
      assert.equal(trace.chainTruncated, false);
      // The fixture routes a proposal, and this ticket has not been approved, so no mandate row exists yet.
      assert.deepEqual(trace.mandates, []);
      assert.equal(trace.sourceEvent?.id !== undefined, true, "a Panel-submitted ticket still carries its source event");
      assert.equal(trace.sourceEventError, null);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("walks the parent chain upward and records the mandate that was revoked", async () => {
    const { app, store, post, get } = await fixture();
    try {
      const parent = await post("/api/tasks", { projectId: "demo", requestText: "Parent ticket for the chain" });
      const parentId = parent.json().ticket.id as string;
      const child = await post("/api/tasks", { projectId: "demo", requestText: "Child ticket for the chain" });
      const childId = child.json().ticket.id as string;
      store.createFollowUpLink({
        id: randomUUID(), parentTicketId: parentId, followUpTicketId: childId,
        sourceKind: "github", sourceInstanceId: "owner/repo", externalThreadKey: "issue:7",
        externalEventId: `comment-${randomUUID()}`,
      });
      const mandate = createMandate({
        mandateId: randomUUID(),
        contract: {
          schemaVersion: "0.1", ticketId: parentId, projectId: "demo", goal: "Parent goal", audience: "Operators",
          includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
          commands: [{ id: "check", label: "Node", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
          acceptance: [{ id: "A1", text: "Command passes", required: true }],
          baseCommit: "a".repeat(40), policyVersion: "v1",
          budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
          model: { provider: "upstream", name: "fixture-model" }, remoteWrite: false, productionAccess: false,
        },
        confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
      });
      store.saveContractAndQueue(mandate);
      store.revokeMandate(parentId);

      const trace = (await get(`/api/tasks/${childId}/why`)).json().why;
      assert.equal(trace.chain.length, 1, `expected one parent hop, saw ${JSON.stringify(trace.chain)}`);
      assert.equal(trace.chain[0].ticketId, childId);
      assert.equal(trace.chain[0].parentTicketId, parentId);
      assert.equal(trace.mandates.length, 0, "the mandate belongs to the parent, not the child");

      const parentTrace = (await get(`/api/tasks/${parentId}/why`)).json().why;
      assert.equal(parentTrace.mandates.length, 1);
      assert.equal(parentTrace.mandates[0].id, mandate.mandateId);
      assert.equal(typeof parentTrace.mandates[0].approvalHash, "string");
      assert.notEqual(parentTrace.mandates[0].revokedAt, null, "the revocation has to be visible in the trace");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses to invent a chain when the link graph contains a cycle", async () => {
    // Two tickets linked in both directions must not send the walk round forever; the cap is reported, not hidden.
    const { app, store, post, get } = await fixture();
    try {
      const a = (await post("/api/tasks", { projectId: "demo", requestText: "Cycle node A" })).json().ticket.id as string;
      const b = (await post("/api/tasks", { projectId: "demo", requestText: "Cycle node B" })).json().ticket.id as string;
      store.createFollowUpLink({
        id: randomUUID(), parentTicketId: b, followUpTicketId: a,
        sourceKind: "github", sourceInstanceId: "owner/repo", externalThreadKey: "issue:9",
        externalEventId: `comment-${randomUUID()}`,
      });
      store.createFollowUpLink({
        id: randomUUID(), parentTicketId: a, followUpTicketId: b,
        sourceKind: "github", sourceInstanceId: "owner/repo", externalThreadKey: "issue:10",
        externalEventId: `comment-${randomUUID()}`,
      });
      const trace = (await get(`/api/tasks/${a}/why`)).json().why;
      assert.equal(trace.chainTruncated, true, `a cycle must be reported as truncated: ${JSON.stringify(trace.chain)}`);
      assert.ok(trace.chain.length <= 20, "the walk must stay inside its cap");
    } finally {
      await app.close();
      store.close();
    }
  });
});

describe("source registration route tells the truth about writes", () => {
  it("creates with 201 and updates an existing source with 200, returning the stored filter", async () => {
    const { app, post, store } = await fixture();
    const instanceId = "test-org/register-route";
    try {
      const created = await post("/api/sources/register", {
        sourceKind: "github", sourceInstanceId: instanceId, filter: { minimumConfidence: 0.5 },
      });
      assert.equal(created.statusCode, 201, created.body);
      assert.equal(created.json().setting.filter.minimumConfidence, 0.5);
      assert.equal(created.json().reevaluated, 0);

      const updated = await post("/api/sources/register", {
        sourceKind: "github", sourceInstanceId: instanceId, filter: { targetProjectId: "demo" },
      });
      // Before the fix this answered 201 while writing nothing, so a caller could not tell a real binding
      // from a no-op. Status and body now report what actually happened.
      assert.equal(updated.statusCode, 200, updated.body);
      assert.deepEqual(updated.json().setting.filter, { targetProjectId: "demo" });
      assert.equal(store.getSourceRuntime("github", instanceId).filter.targetProjectId, "demo");

      const untouched = await post("/api/sources/register", { sourceKind: "github", sourceInstanceId: instanceId });
      assert.equal(untouched.statusCode, 200, untouched.body);
      assert.deepEqual(untouched.json().setting.filter, { targetProjectId: "demo" },
        "omitting the filter must not erase the binding");
      assert.equal(store.listSourceRuntimes().filter((item) => item.sourceInstanceId === instanceId).length, 1);
    } finally {
      await app.close();
    }
  });
});


/** One service call as the route made it: the method name and the arguments the route passed. */
interface AssistantCall { method: string; args: Record<string, unknown> }

/**
 * A stand-in for the assistant service. It uses the real store methods, so "unknown session" and "unregistered
 * project" are refused by the same code the real service will call. Each call is recorded so a test can assert
 * what the route passed in. The registered project ids are deliberately hard-coded to the one project that
 * fixture() registers ("demo").
 */
function stubAssistantService(store: Store) {
  const calls: AssistantCall[] = [];
  const contextDigest = "a".repeat(64);
  const service = {
    listSessions(actor: string): AssistantSession[] {
      calls.push({ method: "listSessions", args: { actor } });
      return store.listAssistantSessions(actor);
    },
    openSession(input: { scope: AssistantSession["scope"]; projectId?: string; actor: string }): AssistantSession {
      calls.push({ method: "openSession", args: { ...input } });
      return store.openAssistantSession({ ...input, registeredProjectIds: ["demo"] });
    },
    getMessages(sessionId: string, actor: string): AssistantMessage[] {
      calls.push({ method: "getMessages", args: { sessionId, actor } });
      return store.listAssistantMessages(sessionId, actor);
    },
    brief(projectId?: string): ProjectBrief {
      calls.push({ method: "brief", args: { projectId: projectId ?? null } });
      // Shape only. What a brief contains is the service's business and is tested in assistant-service.test.ts.
      return {
        projectId: projectId ?? null, generatedAt: new Date().toISOString(),
        activeTickets: [], awaitingConfirmation: 0, needsClarification: 0, pendingActions: [],
        recentCheckRuns: [], recentReviews: [], delivered: [], policy: [], openIncidents: [],
      };
    },
    async postMessage(input: { sessionId: string; actor: string; content: string; idempotencyKey?: string }) {
      calls.push({ method: "postMessage", args: { ...input } });
      const user = store.appendAssistantMessage({
        sessionId: input.sessionId, actor: input.actor, role: "user", kind: "text", content: input.content,
        contextDigest, ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      });
      // Mirrors AssistantService: the user record is replayed by the store, but an existing assistant reply is
      // returned without appending a duplicate answer.
      const replayed = input.idempotencyKey
        ? store.listAssistantMessages(input.sessionId, input.actor).find((item) =>
          item.role === "assistant" && item.contextDigest === contextDigest)
        : undefined;
      const reply = replayed ?? store.appendAssistantMessage({
        sessionId: input.sessionId, actor: input.actor, role: "assistant", kind: "text", content: "stub reply", contextDigest,
      });
      return { user, reply, replayed: replayed !== undefined };
    },
  };
  return { service, calls };
}

/** fixture() plus an assistant service wired into a second app over the same store. */
async function assistantFixture(options: { sharedMemory?: SharedMemoryLike } = {}) {
  const base = await fixture();
  await base.app.close();
  const { service, calls } = stubAssistantService(base.store);
  const auth = new PanelAuth(path.join(base.config.controlDir, "bootstrap.secret"), "Administrator");
  const router: ProposalRouter = { route: async () => { throw new Error("The assistant route tests do not route tickets."); } };
  const app = await buildApp({
    config: base.config, store: base.store, auth, router, scheduler: {} as Scheduler,
    assistant: service,
    ...(options.sharedMemory ? { sharedMemory: options.sharedMemory } : {}),
  });
  const login = await app.inject({
    method: "POST", url: "/api/auth/login",
    headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317" },
    payload: { secret: readFileSync(path.join(base.config.controlDir, "bootstrap.secret"), "utf8").trim() },
  });
  assert.equal(login.statusCode, 200, login.body);
  const setCookie = login.headers["set-cookie"];
  const cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie)?.split(";", 1)[0]!;
  const headers = {
    host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", cookie,
    "x-csrf-token": login.json().csrf as string, "x-superagent-protocol": CONTROL_PROTOCOL_VERSION,
  };
  const post = (url: string, body: unknown) => app.inject({ method: "POST", url, headers, payload: body as Record<string, unknown> });
  const get = (url: string) => app.inject({ method: "GET", url, headers });
  return { app, config: base.config, store: base.store, post, get, headers, calls };
}

describe("assistant routes", () => {
  it("refuses the five assistant routes with 400 while the assistant flag is off, and answers the ledger", async () => {
    // The flags are read from the store on each request. v24 starts them on; an operator can still turn them off.
    const { app, store, post, get, calls } = await assistantFixture();
    try {
      assert.equal(store.getFeatureFlags().assistant, true);
      store.setFeatureFlag("assistant", false);
      store.setFeatureFlag("assistantOrchestrator", false);
      assert.equal(store.getFeatureFlags().assistant, false);
      const refused = [
        await get("/api/assistant/sessions"),
        await post("/api/assistant/sessions", { scope: "global" }),
        await get("/api/assistant/sessions/ASM-none/messages"),
        await post("/api/assistant/sessions/ASM-none/messages", { content: "hello there" }),
        await get("/api/assistant/brief"),
      ];
      for (const response of refused) {
        assert.equal(response.statusCode, 400, response.body);
        assert.equal(response.json().error, "request_rejected");
        assert.match(response.json().message, /Assistant Feature Flag is disabled/);
      }
      assert.deepEqual(calls, [], "a refused request must not reach the service at all");
      assert.equal(store.listAssistantSessions("Administrator").length, 0);
      // The ledger is the exception: it is read-only and not behind the flag.
      const ledger = await get("/api/assistant/ledger");
      assert.equal(ledger.statusCode, 200, ledger.body);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses the assistant routes when no assistant service is wired", async () => {
    // Covers a caller that builds the app without a service (the acceptance scripts do), even with the flag on.
    const { app, store, get } = await fixture();
    try {
      store.setFeatureFlag("assistant", true);
      const listed = await get("/api/assistant/sessions");
      assert.equal(listed.statusCode, 400, listed.body);
      assert.match(listed.json().message, /Assistant runtime is unavailable/);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("requires a Panel session for the assistant routes", async () => {
    const { app, store } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const anonymous = await app.inject({
        method: "GET", url: "/api/assistant/sessions",
        headers: { host: "127.0.0.1:4317", origin: "http://127.0.0.1:4317", "x-superagent-protocol": CONTROL_PROTOCOL_VERSION },
      });
      assert.equal(anonymous.statusCode, 401, `expected 401, got ${anonymous.statusCode}: ${anonymous.body}`);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("lets the Settings page switch the assistant and orchestrator flags, and turning the assistant off fails closed", async () => {
    const { app, store, post, get } = await assistantFixture();
    try {
      assert.equal(store.getFeatureFlags().assistant, true);
      assert.equal(store.getFeatureFlags().assistantOrchestrator, true);
      const off = await post("/api/features/assistant", { enabled: false });
      assert.equal(off.statusCode, 200, off.body);
      assert.equal(off.json().features.assistant, false);
      const refused = await get("/api/assistant/sessions");
      assert.equal(refused.statusCode, 400, refused.body);
      assert.match(refused.json().message, /Assistant Feature Flag is disabled/);
      const planOff = await post("/api/features/assistantOrchestrator", { enabled: false });
      assert.equal(planOff.statusCode, 200, planOff.body);
      assert.equal(planOff.json().features.assistantOrchestrator, false);
      const backOn = await post("/api/features/assistant", { enabled: true });
      assert.equal(backOn.statusCode, 200, backOn.body);
      assert.equal((await get("/api/assistant/sessions")).statusCode, 200);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("lists no sessions for a fresh installation, and passes the session actor to the service", async () => {
    const { app, store, get, calls } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const listed = await get("/api/assistant/sessions");
      assert.equal(listed.statusCode, 200, listed.body);
      assert.deepEqual(listed.json().sessions, []);
      assert.equal(calls.length, 1);
      assert.equal(calls[0]?.method, "listSessions");
      // The actor comes from the Panel session. A body field could claim to be someone else; the session cannot.
      assert.equal(calls[0]?.args.actor, "Administrator");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("creates a global session, which has no project", async () => {
    const { app, store, post, get, calls } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      // The web client sends null for a global session; the route normalizes it to an omitted project id.
      const created = await post("/api/assistant/sessions", { scope: "global", projectId: null });
      assert.equal(created.statusCode, 201, created.body);
      const session = created.json().session as AssistantSession;
      assert.match(session.id, /^ASM-/);
      assert.equal(session.scope, "global");
      assert.equal(session.projectId, null);
      assert.equal(session.state, "ACTIVE");
      assert.equal(session.actor, "Administrator");
      assert.deepEqual(calls, [{ method: "openSession", args: { scope: "global", actor: "Administrator" } }],
        "a global session must be opened without a project id");

      const stored = store.listAssistantSessions("Administrator");
      assert.deepEqual(stored.map((item) => item.id), [session.id]);
      const listed = await get("/api/assistant/sessions");
      assert.equal((listed.json().sessions as AssistantSession[]).map((item) => item.id).join(","), session.id);
      const messages = await get(`/api/assistant/sessions/${session.id}/messages`);
      assert.equal(messages.statusCode, 200, messages.body);
      assert.deepEqual(messages.json().messages, []);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("creates a project session for a registered project", async () => {
    const { app, store, post } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      // "demo" is the one project fixture() writes into config/projects.yaml (lines 27-32).
      const created = await post("/api/assistant/sessions", { scope: "project", projectId: "demo" });
      assert.equal(created.statusCode, 201, created.body);
      const session = created.json().session as AssistantSession;
      assert.equal(session.scope, "project");
      assert.equal(session.projectId, "demo");
      assert.equal(store.getAssistantSession(session.id, "Administrator")?.projectId, "demo");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a project session for a project that is not registered", async () => {
    const { app, store, post } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const refused = await post("/api/assistant/sessions", { scope: "project", projectId: "not-registered" });
      assert.equal(refused.statusCode, 400, refused.body);
      assert.match(refused.json().message, /Project is not registered/);
      assert.equal(store.listAssistantSessions("Administrator").length, 0, "a refused session must not be stored");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a malformed session request before the service is called", async () => {
    const { app, store, post, calls } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const unknownScope = await post("/api/assistant/sessions", { scope: "team" });
      assert.equal(unknownScope.statusCode, 400, unknownScope.body);
      const blankProject = await post("/api/assistant/sessions", { scope: "project", projectId: "" });
      assert.equal(blankProject.statusCode, 400, blankProject.body);
      assert.deepEqual(calls, [], "a body the schema refuses must not reach the service");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a project session that names no project", async () => {
    // This one passes the route's schema (the key is optional) and is refused by the service, because the store
    // requires a project for a "project" session.
    const { app, store, post } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const missing = await post("/api/assistant/sessions", { scope: "project" });
      assert.equal(missing.statusCode, 400, missing.body);
      assert.match(missing.json().message, /requires a project/);
      assert.equal(store.listAssistantSessions("Administrator").length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("posts a message to a session and reads it back", async () => {
    const { app, store, post, get, calls } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const session = (await post("/api/assistant/sessions", { scope: "global" })).json().session as AssistantSession;
      const idempotencyKey = `app-test-${randomUUID()}`;
      const sent = await post(`/api/assistant/sessions/${session.id}/messages`, { content: "What is in flight?", idempotencyKey });
      assert.equal(sent.statusCode, 200, sent.body);
      const message = sent.json().message as AssistantMessage;
      assert.equal(message.sessionId, session.id);
      assert.equal(message.role, "user");
      assert.equal(message.content, "What is in flight?");
      assert.equal(message.idempotencyKey, idempotencyKey);
      assert.equal(sent.json().reply.content, "stub reply");

      const read = await get(`/api/assistant/sessions/${session.id}/messages`);
      assert.deepEqual((read.json().messages as AssistantMessage[]).map((item) => item.role), ["user", "assistant"]);
      const passed = calls.find((call) => call.method === "postMessage");
      assert.deepEqual(passed?.args, { sessionId: session.id, actor: "Administrator", content: "What is in flight?", idempotencyKey });

      // The same key sent again returns the first message and writes nothing: the store owns that rule, and the
      // route must not bypass it.
      const again = await post(`/api/assistant/sessions/${session.id}/messages`, { content: "What is in flight?", idempotencyKey });
      assert.equal(again.statusCode, 200, again.body);
      assert.equal(again.json().message.id, message.id);
      assert.equal(again.json().reply.id, sent.json().reply.id);
      assert.equal(store.listAssistantMessages(session.id, "Administrator").length, 2);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a message for an unknown session", async () => {
    const { app, store, post } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const unknown = await post("/api/assistant/sessions/ASM-none/messages", { content: "hello there" });
      assert.equal(unknown.statusCode, 400, unknown.body);
      assert.match(unknown.json().message, /Assistant session not found/);
      assert.equal(store.listAssistantSessions("Administrator").length, 0);

      // Unknown to this actor is the same as nonexistent: the store looks a session up by id AND actor.
      const otherActor = store.openAssistantSession({ scope: "global", actor: "someone-else", registeredProjectIds: ["demo"] });
      const foreign = await post(`/api/assistant/sessions/${otherActor.id}/messages`, { content: "hello there" });
      assert.equal(foreign.statusCode, 400, foreign.body);
      assert.match(foreign.json().message, /Assistant session not found/);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("refuses a message with no content", async () => {
    const { app, store, post, calls } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const session = (await post("/api/assistant/sessions", { scope: "global" })).json().session as AssistantSession;
      // Whitespace only: the route's schema trims before `min(1)`, so this is refused before the service runs.
      const blank = await post(`/api/assistant/sessions/${session.id}/messages`, { content: "   " });
      assert.equal(blank.statusCode, 400, blank.body);
      const empty = await post(`/api/assistant/sessions/${session.id}/messages`, { content: "" });
      assert.equal(empty.statusCode, 400, empty.body);
      assert.equal(calls.filter((call) => call.method === "postMessage").length, 0);
      assert.equal(store.listAssistantMessages(session.id, "Administrator").length, 0);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("returns the brief for one project and for all projects", async () => {
    const { app, store, get, calls } = await assistantFixture();
    try {
      store.setFeatureFlag("assistant", true);
      const one = await get("/api/assistant/brief?projectId=demo");
      assert.equal(one.statusCode, 200, one.body);
      assert.equal(one.json().brief.projectId, "demo");
      const all = await get("/api/assistant/brief");
      assert.equal(all.statusCode, 200, all.body);
      assert.equal(all.json().brief.projectId, null);
      const asked = calls.filter((call) => call.method === "brief").map((call) => call.args.projectId);
      assert.deepEqual(asked, ["demo", null], "the project id goes through as given, and as nothing when absent");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("returns the budget refusal and uncaptured-call records, with the assistant flag on or off", async () => {
    // The ledger route is read-only and is not behind the assistant flag: an operator most needs the refusal
    // records right after switching the assistant off.
    const { app, store, get } = await assistantFixture();
    try {
      const empty = await get("/api/assistant/ledger");
      assert.equal(empty.statusCode, 200, empty.body);
      assert.deepEqual(empty.json(), { refusals: [], uncapturedCalls: [], journalTruncated: { refusals: 0, caps: 0 } });

      // A refusal, produced through the store's own path: lower the daily limit, spend it, ask for more.
      const settings = store.getSystemBudgetSettings();
      store.updateSystemBudgetSettings({ ...settings, dailyLimit: 100, weeklyLimit: 100 });
      const spent = store.reserveSystemUsage({ category: "router", amount: 100 });
      store.settleSystemUsageReservation(spent, {
        category: "router", requestId: randomUUID(), attempt: 1, input: 60, output: 40,
        cacheRead: 0, cacheWrite: 0, total: 100, simulated: true, createdAt: new Date().toISOString(),
      });
      assert.throws(() => store.reserveSystemUsage({ category: "router", amount: 1 }), /SYSTEM_DAILY_BUDGET_EXHAUSTED/);
      // A capped call, recorded the way the broker records it.
      store.recordUncapturedCall({
        role: "Router", category: "router", requestId: randomUUID(), outputAllowance: 2048,
        charactersObserved: 9000, capReason: "character_backstop", usageRejection: null,
      });

      // Turn the assistant off here: the ledger must still answer while the flag is off.
      store.setFeatureFlag("assistant", false);
      assert.equal(store.getFeatureFlags().assistant, false);
      const ledger = await get("/api/assistant/ledger");
      assert.equal(ledger.statusCode, 200, ledger.body);
      const body = ledger.json() as { refusals: Array<Record<string, unknown>>; uncapturedCalls: Array<Record<string, unknown>>; journalTruncated: unknown };
      assert.equal(body.refusals.length, 1);
      assert.equal(body.uncapturedCalls.length, 1);
      assert.equal(body.refusals[0]?.reason, "SYSTEM_DAILY_BUDGET_EXHAUSTED");
      assert.equal(body.refusals[0]?.category, "router");
      assert.equal(body.uncapturedCalls[0]?.capReason, "character_backstop");
      assert.deepEqual(body.journalTruncated, { refusals: 1, caps: 1 });
      assert.equal(store.listSystemUsageRecords().length, 1, "reading the ledger must write nothing");
    } finally {
      await app.close();
      store.close();
    }
  });

  it("gates the plan routes on both flags, keeps stats behind the assistant flag, and scopes plans to their owner", async () => {
    const { app, store, get, post } = await assistantFixture();
    try {
      // v24 starts both flags on; this test walks the gates from the off state.
      store.setFeatureFlag("assistant", false);
      store.setFeatureFlag("assistantOrchestrator", false);
      const session = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: ["demo"] });
      const created = store.createAssistantPlan({
        sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Route plan", summary: "Two steps.",
        steps: [
          { stepKey: "implement", title: "Implement", instruction: "Implement the requested change in the codebase.", purpose: "implementation", dependsOn: [] },
          { stepKey: "verify", title: "Verify", instruction: "Run the checks and report the outcome clearly.", purpose: "verification", dependsOn: ["implement"] },
        ],
      });

      const refusedBoth = await get("/api/assistant/plans");
      assert.equal(refusedBoth.statusCode, 400, refusedBoth.body);
      assert.match(refusedBoth.json().message, /Assistant Feature Flag is disabled/);

      store.setFeatureFlag("assistant", true);
      for (const response of [
        await get("/api/assistant/plans"),
        await get(`/api/assistant/plans/${created.plan.id}`),
        await post(`/api/assistant/plans/${created.plan.id}/cancel`, {}),
      ]) {
        assert.equal(response.statusCode, 400, response.body);
        assert.match(response.json().message, /Assistant orchestrator Feature Flag is disabled/);
      }
      const statsWithoutOrchestrator = await get("/api/assistant/stats?projectId=demo");
      assert.equal(statsWithoutOrchestrator.statusCode, 200, statsWithoutOrchestrator.body);
      assert.equal(statsWithoutOrchestrator.json().stats.plans.active, 1);

      store.setFeatureFlag("assistantOrchestrator", true);
      const listed = await get("/api/assistant/plans?projectId=demo");
      assert.equal(listed.statusCode, 200, listed.body);
      assert.equal(listed.json().plans.length, 1);
      assert.equal(listed.json().plans[0].id, created.plan.id);
      assert.deepEqual(listed.json().plans[0].steps.map((step: { stepKey: string }) => step.stepKey), ["implement", "verify"]);
      assert.equal((await get("/api/assistant/plans?projectId=other")).json().plans.length, 0);

      const detail = await get(`/api/assistant/plans/${created.plan.id}`);
      assert.equal(detail.statusCode, 200, detail.body);
      assert.equal(detail.json().plan.id, created.plan.id);
      assert.equal(detail.json().steps.length, 2);
      assert.equal(detail.json().events[0].type, "plan_created");

      // Another actor's plan is a 404, not a 403 that would confirm the id exists.
      const foreignSession = store.openAssistantSession({ scope: "global", actor: "someone-else", registeredProjectIds: ["demo"] });
      const foreignCreated = store.createAssistantPlan({
        sessionId: foreignSession.id, projectId: "demo", actor: "someone-else", title: "Theirs", summary: "",
        steps: [{ stepKey: "one", title: "One", instruction: "Do one clearly scoped piece of work well.", purpose: "analysis", dependsOn: [] }],
      });
      assert.equal((await get(`/api/assistant/plans/${foreignCreated.plan.id}`)).statusCode, 404);

      const cancelled = await post(`/api/assistant/plans/${created.plan.id}/cancel`, {});
      assert.equal(cancelled.statusCode, 200, cancelled.body);
      assert.equal(cancelled.json().plan.status, "CANCELLED");
      assert.equal(cancelled.json().skippedSteps, 2);
      assert.deepEqual(cancelled.json().steps.map((step: { status: string }) => step.status), ["SKIPPED", "SKIPPED"]);
      const foreignCancel = await post(`/api/assistant/plans/${foreignCreated.plan.id}/cancel`, {});
      assert.equal(foreignCancel.statusCode, 400, foreignCancel.body);
      assert.match(foreignCancel.json().message, /Assistant plan not found/);
    } finally {
      await app.close();
      store.close();
    }
  });

  it("reports the shared memory provider on the memory health route, wired or not", async () => {
    const unwired = await assistantFixture();
    try {
      const body = (await unwired.get("/api/memory/health")).json();
      assert.equal(body.memory.provider, "none");
      assert.equal(body.shared.provider, "hindsight-shared");
      assert.equal(body.shared.available, false);
      assert.match(body.shared.reason, /No shared semantic memory is wired/);
    } finally {
      await unwired.app.close();
      unwired.store.close();
    }

    const sharedMemory: SharedMemoryLike = {
      async retain() { return { record: null, available: false, reason: null }; },
      async recall() { return { records: [], available: false, reason: null }; },
      async health() { return { provider: "hindsight-shared", available: true, reason: null, observedAt: new Date().toISOString() }; },
    };
    const wired = await assistantFixture({ sharedMemory });
    try {
      const body = (await wired.get("/api/memory/health")).json();
      assert.equal(body.shared.provider, "hindsight-shared");
      assert.equal(body.shared.available, true);
      assert.equal(body.shared.reason, null);
    } finally {
      await wired.app.close();
      wired.store.close();
    }
  });
});
