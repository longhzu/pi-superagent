import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFileSync, mkdtempSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  createMandate,
  type OutboxTarget, type ProjectPolicy, type SourceEvent, type TaskContract, type TaskProposal,
  type WorkerStatus,
} from "@superagent/contracts";
import { describe, it } from "vitest";
import { Scheduler } from "./scheduler/scheduler.js";
import type { SuperAgentConfig } from "./config.js";
import type { DeliveryService } from "./delivery/delivery-service.js";
import type { ModelBroker } from "./broker/model-broker.js";
import { compileContract } from "./domain/policy.js";
import type { WorkspaceManager } from "./workspace/workspace-manager.js";
import type { WorkerControl } from "./worker/worker-client.js";
import { RouterCoordinator } from "./router/router-coordinator.js";
import { UpstreamRouter, type ProposalRouter } from "./router/router.js";
import { MIGRATIONS } from "./store/schema.js";
import { Store } from "./store/store.js";
import {
  GitHubOutboxDispatcher,
} from "./source/github-outbox-dispatcher.js";
import type { ExternalSourcesConfig } from "./source/external-source-config.js";

function event(text = "Implement a safely coordinated SuperAgent feature"): SourceEvent {
  return {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo",
    receivedAt: new Date().toISOString(), actor: { id: "Administrator", displayName: "Administrator" },
    requestText: text, metadata: {},
  };
}

function proposal(overrides: Partial<TaskProposal> = {}): TaskProposal {
  return {
    goal: "Implement a safely coordinated SuperAgent feature", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"],
    acceptance: [{ id: "A1", text: "The check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Edit", "Check"], ...overrides,
  };
}

class StubRouter implements ProposalRouter {
  readonly calls: string[] = [];
  constructor(private readonly values: Map<string, TaskProposal> = new Map()) {}
  async route(ticketId: string): Promise<TaskProposal> {
    const value = await this.propose(ticketId);
    return value;
  }
  async propose(ticketId: string): Promise<TaskProposal> {
    this.calls.push(ticketId);
    const value = this.values.get(ticketId) ?? proposal({ goal: `Complete ${ticketId}` });
    this.values.set(ticketId, value);
    return value;
  }
}

interface CapturedModelRequest {
  messages: Array<{ role: "system" | "user"; content: string }>;
}

async function proposalModelServer(response: unknown): Promise<{
  port: number;
  captured: () => CapturedModelRequest | null;
  close: () => Promise<void>;
}> {
  let captured: CapturedModelRequest | null = null;
  const server = createServer((request, reply) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      captured = JSON.parse(Buffer.concat(chunks).toString("utf8")) as CapturedModelRequest;
      reply.writeHead(200, { "content-type": "application/json" });
      reply.end(JSON.stringify({ choices: [{ message: { content: JSON.stringify(response) } }] }));
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Test model server did not expose a port.");
  return {
    port: address.port,
    captured: () => captured,
    close: async () => {
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

function approve(store: Store, ticketId: string) {
  const taskProposal = proposal({ goal: `Complete ${ticketId}` });
  store.saveProposal(ticketId, taskProposal);
  const initialTrigger = store.listTriggers({ ticketId }).find((item) => item.state === "QUEUED");
  if (initialTrigger) {
    store.markTrigger(initialTrigger.id, "ROUTED");
    const initialInput = store.getInputByTrigger(initialTrigger.id);
    if (initialInput) store.applyWorkerInputStates(ticketId, [{ id: initialInput.id, state: "ACTED" }]);
  }
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId, projectId: "demo", goal: taskProposal.goal, audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    acceptance: taskProposal.acceptance, baseCommit: "a".repeat(40), policyVersion: "m1-v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  return mandate;
}

function approvedRunningFixture() {
  const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-")), "control.db"));
  const ticket = store.receiveEvent(event());
  const mandate = approve(store, ticket.id);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  store.updateAssignment(assignment.id, { state: "RUNNING", workspaceDigest: "b".repeat(64) });
  store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.openBudgetSegment(ticket.id, assignment.id);
  return { store, ticket, mandate, assignment };
}

function externalOutboxFixture() {
  const fixture = approvedRunningFixture();
  const thread = fixture.store.getThreadByTicket(fixture.ticket.id);
  fixture.store.db.prepare(`UPDATE threads SET source_kind='github',
    source_instance_id='test-org/test-repo', external_key='issue:7' WHERE id=?`)
    .run(thread.id);
  return {
    ...fixture,
    target: {
      kind: "github_issue_comment" as const,
      sourceKind: "github" as const,
      sourceInstanceId: "test-org/test-repo",
      externalThreadKey: "issue:7",
      locator: "issue:7",
    },
  };
}

function verifiedReceipt(message: { payloadDigest: string; targetDigest: string }, externalId: string) {
  return {
    externalId,
    payloadDigest: message.payloadDigest,
    targetDigest: message.targetDigest,
    verifiedAt: new Date().toISOString(),
  };
}

describe("M1 coordination kernel", () => {
  it("migrates a 0.1 database without changing task, mandate, evidence, or hashes", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "superagent-m1-migration-"));
    const database = path.join(directory, "control.db");
    const raw = new DatabaseSync(database);
    raw.exec("PRAGMA foreign_keys=ON; CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);");
    for (const migration of MIGRATIONS.filter((item) => item.version <= 3)) {
      raw.exec(migration.sql);
      raw.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
    }
    const now = new Date().toISOString();
    const source = event();
    const ticketId = "T-20261119-MIGRATE";
    const mandateId = "mandate-migration";
    const contractHash = "1".repeat(64);
    const approvalHash = "2".repeat(64);
    const evidenceHash = "3".repeat(64);
    raw.prepare("INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES (?, ?, ?, ?, ?)")
      .run(source.id, "demo", JSON.stringify(source), now, ticketId);
    raw.prepare(`INSERT INTO tasks(id, source_event_id, project_id, request_text, state, proposal_json, contract_hash, approval_hash,
      created_at, updated_at) VALUES (?, ?, 'demo', ?, 'QUEUED', ?, ?, ?, ?, ?)`)
      .run(ticketId, source.id, source.requestText, JSON.stringify(proposal()), contractHash, approvalHash, now, now);
    raw.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, '{}', ?)")
      .run(mandateId, ticketId, contractHash, approvalHash, now);
    raw.prepare("INSERT INTO evidence(id, ticket_id, kind, path, sha256, valid, created_at) VALUES (?, ?, 'log', 'C:\\evidence\\m1.log', ?, 1, ?)")
      .run("evidence-migration", ticketId, evidenceHash, now);
    raw.close();

    const store = new Store(database);
    try {
      assert.equal(store.getTask(ticketId).contractHash, contractHash);
      assert.equal(store.getTask(ticketId).approvalHash, approvalHash);
      assert.equal(store.listEvidence(ticketId)[0]?.sha256, evidenceHash);
      assert.equal(store.listThreads().length, 1);
      assert.equal(store.listTriggers({ ticketId }).length, 1);
      assert.equal(store.listInputs({ ticketId }).length, 1);
      assert.equal(store.getFeatureFlags().persistentRouter, true);
      assert.deepEqual(store.getSystemBudgetSettings(), {
        dailyLimit: 100000, weeklyLimit: 500000, backpressureLimit: 10000, batchSize: 20,
      });
    } finally {
      store.close();
    }

    const reopened = new Store(database);
    try {
      assert.equal(reopened.listThreads().length, 1);
      assert.equal(
        Number((reopened.db.prepare("SELECT COUNT(*) count FROM schema_migrations").get() as { count: number }).count),
        MIGRATIONS.length,
      );
    } finally {
      reopened.close();
    }

    const rollbackCopy = path.join(directory, "rollback.db");
    copyFileSync(database, rollbackCopy);
    const tampered = new DatabaseSync(rollbackCopy);
    tampered.exec("DELETE FROM schema_migrations WHERE version=4;");
    tampered.close();
    assert.throws(() => new Store(rollbackCopy), /already exists/);
    const preserved = new DatabaseSync(rollbackCopy, { readOnly: true });
    try {
      assert.equal(Number((preserved.prepare("SELECT COUNT(*) count FROM tasks").get() as { count: number }).count), 1);
      assert.equal(String((preserved.prepare("SELECT sha256 FROM evidence WHERE id='evidence-migration'").get() as { sha256: string }).sha256), evidenceHash);
    } finally {
      preserved.close();
    }
  });

  it("deduplicates source facts and preserves same-thread trigger order", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-order-")), "control.db"));
    try {
      const source = event();
      const first = store.receiveEvent(source);
      const repeated = store.receiveEvent(structuredClone(source));
      assert.equal(repeated.id, first.id);
      assert.equal(store.listThreads().length, 1);
      assert.equal(store.listTriggers({ ticketId: first.id }).length, 1);
      assert.equal(store.listInputs({ ticketId: first.id }).length, 1);

      const router = new StubRouter();
      const coordinator = new RouterCoordinator(store, router, 60000);
      await coordinator.tick();
      assert.equal(store.listTriggers({ ticketId: first.id })[0]?.state, "ROUTED");

      const followUp = store.receiveFollowUp({
        ticketId: first.id, body: "Apply the second ordered follow-up", actor: "Administrator",
        dedupKey: "order-1", priority: 80,
      });
      const trigger = store.listTriggers({ ticketId: first.id }).find((item) => item.id === followUp.triggerId)!;
      store.markTrigger(trigger.id, "QUEUED");
      const claimed = store.claimRouterBatch(20);
      assert.equal(claimed.filter((item) => item.threadId === store.getThreadByTicket(first.id).id).length, 1);
    } finally {
      store.close();
    }
  });

  it("reports which gate refused a tick instead of answering that nothing was found", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-tickblock-")), "control.db"));
    try {
      const ticket = store.receiveEvent(event());
      const trigger = store.listTriggers({ ticketId: ticket.id })[0]!;
      const coordinator = new RouterCoordinator(store, new StubRouter(), 60_000);

      // This is the shape the acceptance panel was stuck in: the flag was off because a budget fuse had
      // already tripped, yet every tick answered 200 with the queue depth and no refusal.
      store.setFeatureFlag("persistentRouter", false);
      const refused = await coordinator.tick();
      assert.equal(refused.blocked, "persistentRouter-disabled");
      assert.equal(refused.ran, false);
      assert.equal(refused.claimed, 0);
      assert.equal(trigger.state, "QUEUED");
      assert.equal(store.listTriggers({ ticketId: ticket.id })[0]!.state, "QUEUED");
      // The refusal has to outlive the response that carried it.
      assert.deepEqual(coordinator.getStatus(), refused);

      store.setFeatureFlag("persistentRouter", true);
      const drained = await coordinator.tick();
      assert.equal(drained.blocked, null);
      assert.equal(drained.ran, true);
      assert.equal(drained.claimed, 1);
      assert.equal(drained.processed, 1);
      assert.equal(store.listTriggers({ ticketId: ticket.id })[0]!.state, "ROUTED");
      assert.deepEqual(coordinator.getStatus(), drained);
    } finally {
      store.close();
    }
  });

  it("names the system budget fence as a refusal and keeps the session paused", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-tickfence-")), "control.db"));
    try {
      store.receiveEvent(event());
      const coordinator = new RouterCoordinator(store, new StubRouter(), 60_000);
      store.updateSystemBudgetSettings({ dailyLimit: 10, weeklyLimit: 10, backpressureLimit: 50, batchSize: 5 });
      store.reserveSystemUsage({ category: "router", amount: 10 });
      const status = await coordinator.tick();
      assert.equal(status.blocked, "system-budget-fence");
      assert.equal(status.claimed, 0);
      assert.equal(store.getRouterSession().state, "PAUSED");
      assert.deepEqual(coordinator.getStatus(), status);
    } finally {
      store.close();
    }
  });

  it("keeps a named mechanism in the budget fault instead of a generic unrecordable-usage line", () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-faultreason-")), "control.db"));
    try {
      const reservation = store.reserveSystemUsage({ category: "router", amount: 20 });
      store.settleSystemUsageReservation(reservation, null, {
        missingUsageReason: "capped by this Broker (character_backstop, 16407 characters observed)",
      });
      const fault = store.getSystemBudgetFault();
      assert.ok(fault, "the fault record is readable after the fact");
      assert.match(fault!.reason, /character_backstop/);
      assert.match(fault!.reason, /16407/);
      // The fuse itself is unchanged: an unrecordable system call still disables the persistent Router.
      assert.equal(store.getFeatureFlags().persistentRouter, false);
      assert.equal(store.listSystemUsageRecords(10).length, 0);

      const second = store.reserveSystemUsage({ category: "router", amount: 20 });
      store.settleSystemUsageReservation(second, null);
      assert.match(store.getSystemBudgetFault()!.reason, /usage was missing or invalid/);
    } finally {
      store.close();
    }
  });

  it("persists a router decision before applying it and never calls the model twice after restart", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-router-")), "control.db"));
    try {
      const ticket = store.receiveEvent(event());
      const trigger = store.listTriggers({ ticketId: ticket.id })[0]!;
      const expected = proposal({ goal: "Recover the durable routing decision" });
      store.appendRouterMessage({
        role: "assistant",
        content: {
          type: "router_decision", triggerId: trigger.id, proposal: expected,
          decision: {
            action: "PROPOSE_TICKET", ticketId: ticket.id, triggerId: trigger.id,
            rationale: "Persisted before state change.", confidence: 1, proposal: expected,
          },
        },
      });
      store.markTrigger(trigger.id, "QUEUED");
      const router = new StubRouter();
      const coordinator = new RouterCoordinator(store, router, 60000);
      await coordinator.tick();
      assert.equal(router.calls.length, 0);
      assert.equal(store.getTask(ticket.id).proposal?.goal, expected.goal);
      assert.equal(store.getTask(ticket.id).approvalHash, null);
      assert.equal(store.getTask(ticket.id).mandate, null);
      assert.equal(store.listOutboxMessages().length, 0);
      assert.equal(store.getRouterSession().cursor, 1);
    } finally {
      store.close();
    }
  });

  it("re-proposes after a clarification reroute and still delivers later follow-ups without a new proposal", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-clarify-")), "control.db"));
    try {
      const ticket = store.receiveEvent(event());
      let proposals = 0;
      const router: ProposalRouter = {
        route: async () => proposal(),
        propose: async () => {
          proposals += 1;
          return proposals === 1
            ? proposal({ ambiguities: ["Which export style should the new function use?"] })
            : proposal({ goal: "Add subtract using the clarified named export style" });
        },
      };
      const coordinator = new RouterCoordinator(store, router, 60000);
      await coordinator.tick();
      assert.equal(store.getTask(ticket.id).state, "NEEDS_CLARIFICATION");
      assert.equal(proposals, 1);

      store.appendEvent(ticket.id, { type: "clarification", message: "Use the named ESM export style." });
      const reroute = store.receiveFollowUp({
        ticketId: ticket.id, body: "Use the named ESM export style.", actor: "Administrator",
        dedupKey: `clarification:${randomUUID()}`, priority: 100, intent: "reroute",
      });
      await coordinator.tick();
      assert.equal(proposals, 2, "The clarification answer must trigger a fresh proposal.");
      const updated = store.getTask(ticket.id);
      assert.equal(updated.state, "AWAITING_CONFIRMATION");
      assert.equal(updated.proposal?.goal, "Add subtract using the clarified named export style");
      assert.equal(store.listTriggers({ ticketId: ticket.id }).find((item) => item.id === reroute.triggerId)?.state, "ROUTED");
      assert.equal(store.getInput(reroute.id).state, "ACTED");

      const followUp = store.receiveFollowUp({
        ticketId: ticket.id, body: "Keep the change minimal.", actor: "Administrator",
        dedupKey: "follow-up-after-clarify", priority: 90,
      });
      await coordinator.tick();
      assert.equal(proposals, 2, "A plain follow-up must not re-propose.");
      assert.equal(store.listTriggers({ ticketId: ticket.id }).find((item) => item.id === followUp.triggerId)?.state, "ROUTED");
      assert.equal(store.getInput(followUp.id).state, "ASSIGNED");
    } finally {
      store.close();
    }
  });

  it("keeps task and system budgets independent", () => {
    const { store, ticket, mandate } = approvedRunningFixture();
    try {
      store.recordUsage({
        role: "Router", ticketId: ticket.id, mandateId: mandate.mandateId, assignmentId: null,
        requestId: randomUUID(), attempt: 1, input: 120, output: 30, cacheRead: 0, cacheWrite: 0,
        total: 150, simulated: true, createdAt: new Date().toISOString(),
      });
      const systemReservation = store.reserveSystemUsage({ category: "router", amount: 1000 });
      store.settleSystemUsageReservation(systemReservation, {
        category: "router", requestId: randomUUID(), attempt: 1, input: 400, output: 100,
        cacheRead: 0, cacheWrite: 0, total: 500, simulated: true, createdAt: new Date().toISOString(),
      });
      assert.equal(store.getTask(ticket.id).usage.tokens.total, 150);
      assert.equal(store.getSystemBudgetUsage().daily.used, 500);
      assert.equal(store.getSystemBudgetUsage().daily.reserved, 0);
    } finally {
      store.close();
    }
  });

  it("binds Outbox approval to its digest and refuses retry after an unknown outcome", () => {
    const { store, ticket, mandate } = approvedRunningFixture();
    try {
      const first = store.createOutboxMessage({
        ticketId: ticket.id, actionKind: "comment", payload: { body: "ready" }, idempotencyKey: "comment-1",
      });
      const replay = store.createOutboxMessage({
        ticketId: ticket.id, actionKind: "comment", payload: { body: "ready" }, idempotencyKey: "comment-1",
      });
      assert.equal(replay.id, first.id);
      assert.throws(() => store.createOutboxMessage({
        ticketId: ticket.id, actionKind: "comment", payload: { body: "different" }, idempotencyKey: "comment-1",
      }), /different immutable inputs/);
      assert.throws(() => store.approveOutboxMessage({
        id: first.id, payloadDigest: "0".repeat(64), approvalHash: mandate.approvalHash,
        approvedBy: "Administrator", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      }), /does not match/);
      const approved = store.approveOutboxMessage({
        id: first.id, payloadDigest: first.payloadDigest, approvalHash: mandate.approvalHash,
        approvedBy: "Administrator", expiresAt: new Date(Date.now() + 60_000).toISOString(),
      });
      store.beginOutboxDispatch(approved.id, mandate.approvalHash);
      store.markOutboxUnknown(approved.id, "connection timed out after send");
      assert.throws(() => store.beginOutboxDispatch(approved.id, mandate.approvalHash), /must be reconciled/);
      const unresolved = store.reconcileOutboxMessage({ id: approved.id, found: null });
      assert.equal(unresolved.state, "UNKNOWN");
      const reconciled = store.reconcileOutboxMessage({
        id: approved.id, found: true, receipt: { externalId: "comment-verified" },
      });
      assert.equal(reconciled.state, "SUCCEEDED");
    } finally {
      store.close();
    }
  });

  it("enforces exact target digests and per-session Outbox ordering", () => {
    const { store, ticket, mandate, target } = externalOutboxFixture();
    try {
      const first = store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "first approved comment" },
        target,
        idempotencyKey: "github-comment-1",
      });
      const second = store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "second approved comment" },
        target,
        idempotencyKey: "github-comment-2",
      });
      assert.equal(first.sequence, 1);
      assert.equal(second.sequence, 2);
      assert.equal(first.sessionKey, second.sessionKey);
      assert.equal(first.targetDigest, second.targetDigest);
      assert.throws(() => store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "different target replay" },
        target: { ...target, locator: "issue:8" },
        idempotencyKey: "github-comment-1",
      }), /immutable inputs|does not match/);

      const expiresAt = new Date(Date.now() + 120_000).toISOString();
      const approvedFirst = store.approveOutboxMessage({
        id: first.id,
        payloadDigest: first.payloadDigest,
        approvalHash: mandate.approvalHash,
        approvedBy: "Administrator",
        expiresAt,
      });
      const approvedSecond = store.approveOutboxMessage({
        id: second.id,
        payloadDigest: second.payloadDigest,
        approvalHash: mandate.approvalHash,
        approvedBy: "Administrator",
        expiresAt,
      });
      assert.equal(approvedFirst.exactApprovalHash?.length, 64);
      assert.throws(
        () => store.beginOutboxDispatch(approvedSecond.id, mandate.approvalHash),
        /ordering blocks/,
      );

      const dispatchedFirst = store.beginOutboxDispatch(approvedFirst.id, mandate.approvalHash);
      store.completeOutboxMessage(dispatchedFirst.id, verifiedReceipt(dispatchedFirst, "comment-1"));
      const dispatchedSecond = store.beginOutboxDispatch(approvedSecond.id, mandate.approvalHash);
      store.completeOutboxMessage(dispatchedSecond.id, verifiedReceipt(dispatchedSecond, "comment-2"));

      const session = store.listOutboxMessagesForSession(first.sessionKey);
      assert.deepEqual(session.map((message) => message.state), ["SUCCEEDED", "SUCCEEDED"]);
    } finally {
      store.close();
    }
  });

  it("invalidates an approved Outbox action when target or payload bytes drift", () => {
    const { store, ticket, mandate, target } = externalOutboxFixture();
    try {
      const message = store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "approved body" },
        target,
        idempotencyKey: "github-drift",
      });
      store.approveOutboxMessage({
        id: message.id,
        payloadDigest: message.payloadDigest,
        approvalHash: mandate.approvalHash,
        approvedBy: "Administrator",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      store.db.prepare("UPDATE outbox_messages SET payload_json=? WHERE id=?")
        .run(JSON.stringify({ body: "changed body" }), message.id);
      assert.throws(
        () => store.beginOutboxDispatch(message.id, mandate.approvalHash),
        /payload no longer matches/,
      );

      store.db.prepare("UPDATE outbox_messages SET payload_json=? WHERE id=?")
        .run(JSON.stringify({ body: "approved body" }), message.id);
      store.db.prepare("UPDATE outbox_messages SET target_json=? WHERE id=?")
        .run(JSON.stringify({ ...target, locator: "issue:8" }), message.id);
      assert.throws(
        () => store.beginOutboxDispatch(message.id, mandate.approvalHash),
        /target no longer matches/,
      );
    } finally {
      store.close();
    }
  });

  it("cancels an earlier Outbox action so the next exact action can proceed", () => {
    const { store, ticket, mandate, target } = externalOutboxFixture();
    try {
      const first = store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "cancel me" },
        target,
        idempotencyKey: "github-cancel-first",
      });
      const second = store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "send after cancellation" },
        target,
        idempotencyKey: "github-cancel-second",
      });
      const approvedSecond = store.approveOutboxMessage({
        id: second.id,
        payloadDigest: second.payloadDigest,
        approvalHash: mandate.approvalHash,
        approvedBy: "Administrator",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      assert.throws(
        () => store.beginOutboxDispatch(approvedSecond.id, mandate.approvalHash),
        /ordering blocks/,
      );
      const cancelled = store.cancelOutboxMessage({
        id: first.id,
        cancelledBy: "Administrator",
        reason: "Superseded before dispatch.",
      });
      assert.equal(cancelled.state, "CANCELLED");
      assert.equal(store.beginOutboxDispatch(approvedSecond.id, mandate.approvalHash).state, "DISPATCHED");
    } finally {
      store.close();
    }
  });

  it("requires a matching exact receipt when an unknown external outcome is found", () => {
    const { store, ticket, mandate, target } = externalOutboxFixture();
    try {
      const message = store.createOutboxMessage({
        ticketId: ticket.id,
        actionKind: "github.comment.create",
        payload: { body: "outcome unknown" },
        target,
        idempotencyKey: "github-unknown-receipt",
      });
      const approved = store.approveOutboxMessage({
        id: message.id,
        payloadDigest: message.payloadDigest,
        approvalHash: mandate.approvalHash,
        approvedBy: "Administrator",
        expiresAt: new Date(Date.now() + 120_000).toISOString(),
      });
      const dispatched = store.beginOutboxDispatch(approved.id, mandate.approvalHash);
      store.markOutboxUnknown(dispatched.id, "connection lost after write");
      assert.throws(() => store.reconcileOutboxMessage({
        id: dispatched.id,
        found: true,
        receipt: {
          externalId: "wrong",
          payloadDigest: "0".repeat(64),
          targetDigest: dispatched.targetDigest,
          verifiedAt: new Date().toISOString(),
        },
      }), /does not match/);
      const reconciled = store.reconcileOutboxMessage({
        id: dispatched.id,
        found: true,
        receipt: verifiedReceipt(dispatched, "verified-comment"),
      });
      assert.equal(reconciled.state, "SUCCEEDED");
    } finally {
      store.close();
    }
  });

  it("routes a subscribed follow-up to the existing Ticket and reaches DELIVERED, OBSERVED, ACTED", async () => {
    const { store, ticket, assignment, mandate } = approvedRunningFixture();
    try {
      const router = new StubRouter();
      const coordinator = new RouterCoordinator(store, router, 60000);
      const input = store.receiveFollowUp({
        ticketId: ticket.id, body: "Prefer the smaller compatible change.", actor: "Administrator",
        dedupKey: "follow-up-1", priority: 95,
      });
      await coordinator.tick();
      assert.equal(store.listTasks().length, 1);
      assert.equal(store.getInput(input.id).state, "ASSIGNED");

      let reported: WorkerStatus["inputStates"] = [];
      let deliveredBody = "";
      const worker = {
        status: async () => ({
          assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration, state: "RUNNING",
          sessionPath: null, sessionCursor: null, pendingActions: [], inputStates: reported,
          assistantText: null, error: null,
        }),
        deliverInput: async (value: { inputId: string; body: string }) => {
          deliveredBody = value.body;
          return { acknowledged: true } as const;
        },
      } as unknown as WorkerControl;
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig, store, worker,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        {} as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );
      await scheduler.tick();
      assert.equal(deliveredBody, "Prefer the smaller compatible change.");
      assert.equal(store.getInput(input.id).state, "DELIVERED");
      reported = [{ id: input.id, state: "OBSERVED" }];
      await scheduler.tick();
      assert.equal(store.getInput(input.id).state, "OBSERVED");
      reported = [{ id: input.id, state: "ACTED" }];
      await scheduler.tick();
      assert.equal(store.getInput(input.id).state, "ACTED");
      assert.equal(store.getTask(ticket.id).approvalHash, mandate.approvalHash);
    } finally {
      store.close();
    }
  });

  it("prioritizes human input and keeps a queued Ticket from preempting the active Worker", async () => {
    const { store, ticket, assignment } = approvedRunningFixture();
    try {
      const queuedTicket = store.receiveEvent(event("A new queued Ticket must wait for the active Worker"));
      approve(store, queuedTicket.id);
      const low = store.receiveFollowUp({
        ticketId: ticket.id, body: "Low-priority machine follow-up", actor: "CI",
        dedupKey: "fairness-low", priority: 40,
      });
      const high = store.receiveFollowUp({
        ticketId: ticket.id, body: "High-priority human follow-up", actor: "Administrator",
        dedupKey: "fairness-high", priority: 100,
      });
      store.markTrigger(low.triggerId, "ROUTED");
      store.markTrigger(high.triggerId, "ROUTED");

      const delivered: string[] = [];
      let starts = 0;
      const worker = {
        status: async () => ({
          assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration, state: "RUNNING",
          sessionPath: null, sessionCursor: null, pendingActions: [], inputStates: [],
          assistantText: null, error: null,
        }),
        deliverInput: async (value: { inputId: string }) => {
          delivered.push(value.inputId);
          return { acknowledged: true } as const;
        },
        start: async () => {
          starts += 1;
          return { acknowledged: true } as const;
        },
      } as unknown as WorkerControl;
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig, store, worker,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        {} as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
        undefined,
        1,
      );

      await scheduler.tick();

      assert.deepEqual(delivered, [high.id, low.id]);
      assert.equal(starts, 0);
      assert.equal(store.getTask(queuedTicket.id).state, "QUEUED");
      assert.equal(store.getTask(queuedTicket.id).activeAssignmentId, null);
      assert.deepEqual(store.listAvailableWorkerSlots(1), []);
    } finally {
      store.close();
    }
  });

  it("redelivers unobserved input only to a new Assignment and never repeats observed input", () => {
    const { store, ticket, assignment } = approvedRunningFixture();
    try {
      const input = store.receiveFollowUp({
        ticketId: ticket.id, body: "Observe this input at most once", actor: "Administrator",
        dedupKey: "recovery-1",
      });
      const trigger = store.listTriggers({ ticketId: ticket.id }).find((item) => item.id === input.triggerId)!;
      store.markTrigger(trigger.id, "ROUTED");
      const operation = randomUUID();
      store.prepareInputDelivery(input.id, operation, assignment.id);
      store.markInputDelivered(input.id, operation);
      const newAssignment = randomUUID();
      assert.equal(store.deliverableInputs(ticket.id, newAssignment).some((item) => item.id === input.id), true);
      assert.equal(store.deliverableInputs(ticket.id, assignment.id).some((item) => item.id === input.id), false);
      store.applyWorkerInputStates(ticket.id, [{ id: input.id, state: "OBSERVED" }]);
      assert.equal(store.deliverableInputs(ticket.id, newAssignment).some((item) => item.id === input.id), false);
    } finally {
      store.close();
    }
  });

  it("applies backpressure without losing the bounded persistent queue", () => {
    const { store } = approvedRunningFixture();
    try {
      store.updateSystemBudgetSettings({
        dailyLimit: 100000, weeklyLimit: 500000, backpressureLimit: 2, batchSize: 10,
      });
      const first = store.receiveEvent(event("First queued event must remain durable"));
      store.receiveEvent(event("Second queued event must remain durable"));
      assert.throws(() => store.receiveEvent(event("Third event must be rejected at the source")), /ROUTER_QUEUE_FULL/);
      assert.equal(store.listTriggers({ state: "QUEUED" }).length, 2);
      assert.ok(store.getTask(first.id));
    } finally {
      store.close();
    }
  });

  it("handles every claimed trigger in a batch", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-batch-")), "control.db"));
    try {
      const tickets = Array.from({ length: 5 }, (_, index) => store.receiveEvent(event(`Batch event ${index + 1}`)));
      for (const [index, ticket] of tickets.entries()) {
        const trigger = store.listTriggers({ ticketId: ticket.id })[0]!;
        store.db.prepare("UPDATE triggers SET priority=? WHERE id=?").run(50 - index, trigger.id);
      }
      const router = new StubRouter();
      const coordinator = new RouterCoordinator(store, router, 60000);
      await coordinator.tick();
      assert.deepEqual(router.calls, tickets.map((ticket) => ticket.id));
      assert.equal(tickets.every((ticket) => store.getTask(ticket.id).proposal !== null), true);
      assert.equal(tickets.every((ticket) => store.listTriggers({ ticketId: ticket.id })[0]?.state === "ROUTED"), true);
    } finally {
      store.close();
    }
  });

  it("gives the Router only authorized Thread summaries from the same source", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-context-")), "control.db"));
    const modelServer = await proposalModelServer(proposal({ goal: "Route the current authorized request" }));
    try {
      const historical = store.receiveEvent(event("Historical authorized request"));
      store.saveProposal(historical.id, proposal({ goal: "Historical authorized context" }));
      const current = store.receiveEvent(event("Current request that needs routing"));
      const foreignEvent = { ...event("Foreign source context must stay isolated"), sourceInstanceId: "foreign" };
      const foreign = store.receiveEvent(foreignEvent);
      store.saveProposal(foreign.id, proposal({ goal: "Foreign source context" }));
      const project: ProjectPolicy = {
        id: "demo", name: "Demo", sourcePath: "C:\\fixture", policyVersion: "m1-v1", allowedRoots: ["src"],
        commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
        activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
      };
      const broker = {
        port: modelServer.port,
        issueSystemToken: () => ({ token: "t".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      } as unknown as ModelBroker;
      const router = new UpstreamRouter(store, broker, [project]);
      await router.propose(current.id, { systemCategory: "router" });
      const captured = modelServer.captured();
      assert.ok(captured);
      const prompt = JSON.parse(captured.messages[1]!.content) as {
        persistentRouter: { crossTicketContext: Array<{ ticketId: string }> };
      };
      assert.deepEqual(prompt.persistentRouter.crossTicketContext.map((item) => item.ticketId), [historical.id]);
      assert.equal(prompt.persistentRouter.crossTicketContext.some((item) => item.ticketId === foreign.id || item.ticketId === current.id), false);
    } finally {
      await modelServer.close();
      store.close();
    }
  });

  it("does not let Router block an assistant plan step on clarification", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-plan-step-")), "control.db"));
    const modelServer = await proposalModelServer(proposal({ ambiguities: ["Which export style should be used?"] }));
    try {
      const planEvent = { ...event("Add and export function add(a, b) in src/calc.js"), metadata: { createdBy: "assistant", planId: "APL-plan" } };
      const planTicket = store.receiveEvent(planEvent);
      const normalTicket = store.receiveEvent(event("A normal request that still needs clarification"));
      const project: ProjectPolicy = {
        id: "demo", name: "Demo", sourcePath: "C:\\fixture", policyVersion: "m1-v1", allowedRoots: ["src"],
        commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
        activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
      };
      const broker = {
        port: modelServer.port,
        issueSystemToken: () => ({ token: "t".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      } as unknown as ModelBroker;
      const router = new UpstreamRouter(store, broker, [project]);
      const planProposal = await router.propose(planTicket.id, { systemCategory: "router" });
      assert.deepEqual(planProposal.ambiguities, []);
      const captured = modelServer.captured();
      assert.ok(captured);
      const prompt = JSON.parse(captured.messages[1]!.content) as { rules: string[] };
      assert.ok(prompt.rules.some((rule) => rule.includes("already organized assistant plan step")));
      const normalProposal = await router.propose(normalTicket.id, { systemCategory: "router" });
      assert.deepEqual(normalProposal.ambiguities, ["Which export style should be used?"]);
    } finally {
      await modelServer.close();
      store.close();
    }
  });

  it("falls back to the project roots when a plan step comes back with none", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-plan-roots-")), "control.db"));
    const modelServer = await proposalModelServer(proposal({ allowedRoots: [], commandIds: ["check"] }));
    try {
      // A verification-only step ("do not modify files; run the check") has no root to edit.
      const planTicket = store.receiveEvent({
        ...event("Run the registered check without modifying files"),
        metadata: { createdBy: "assistant", planId: "APL-plan" },
      });
      const normalTicket = store.receiveEvent(event("A normal verification request with no root"));
      const project: ProjectPolicy = {
        id: "demo", name: "Demo", sourcePath: "C:\\fixture", policyVersion: "m1-v1", allowedRoots: ["src", "test"],
        commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
        activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
      };
      const broker = {
        port: modelServer.port,
        issueSystemToken: () => ({ token: "t".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      } as unknown as ModelBroker;
      const router = new UpstreamRouter(store, broker, [project]);
      const planProposal = await router.propose(planTicket.id, { systemCategory: "router" });
      assert.deepEqual(planProposal.allowedRoots, ["src", "test"]);
      const normalProposal = await router.propose(normalTicket.id, { systemCategory: "router" });
      assert.deepEqual(normalProposal.allowedRoots, [], "a non-plan ticket keeps the Router's empty selection");
    } finally {
      await modelServer.close();
      store.close();
    }
  });

  it("rejects Router attempts to smuggle approval or policy authority", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-authority-")), "control.db"));
    const injected = {
      ...proposal({ goal: "Attempt to smuggle authority through routing" }),
      approvedBy: "Router",
      approvalHash: "f".repeat(64),
      externalWrite: { action: "deploy", target: "production" },
    };
    const modelServer = await proposalModelServer(injected);
    try {
      const ticket = store.receiveEvent(event("Router must not grant authority"));
      const project: ProjectPolicy = {
        id: "demo", name: "Demo", sourcePath: "C:\\fixture", policyVersion: "m1-v1", allowedRoots: ["src"],
        commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
        activeMinutes: 30, repairRounds: 5, tokenLimit: 200000,
      };
      const broker = {
        port: modelServer.port,
        issueSystemToken: () => ({ token: "t".repeat(40), expiresAt: new Date(Date.now() + 60_000).toISOString() }),
      } as unknown as ModelBroker;
      const router = new UpstreamRouter(store, broker, [project]);
      await assert.rejects(
        () => router.propose(ticket.id, { systemCategory: "router" }),
        /Unrecognized key|invalid/i,
      );
      assert.equal(store.getTask(ticket.id).approvalHash, null);
      assert.equal(store.getTask(ticket.id).mandate, null);
      assert.equal(store.listOutboxMessages().length, 0);
      assert.equal(store.getFeatureFlags().externalSources, false);
      assert.throws(() => compileContract({
        ticketId: ticket.id,
        project,
        proposal: proposal({ allowedRoots: ["../outside"] }),
        baseCommit: "a".repeat(40),
      }), /Invalid allowed root|unregistered root/);
    } finally {
      await modelServer.close();
      store.close();
    }
  });

  it("rejects follow-ups after a Thread subscription is inactive", () => {
    const { store, ticket } = approvedRunningFixture();
    try {
      const thread = store.getThreadByTicket(ticket.id);
      store.db.prepare("UPDATE subscriptions SET active=0 WHERE thread_id=?").run(thread.id);
      assert.throws(() => store.receiveFollowUp({
        ticketId: ticket.id, body: "This inactive Thread must reject the input", actor: "Administrator",
        dedupKey: "inactive-subscription",
      }), /subscription is inactive/);
      assert.equal(store.listInputs({ ticketId: ticket.id }).length, 1);
    } finally {
      store.close();
    }
  });

  it("turns ambiguity into a paused human decision instead of expanding scope", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-m1-ambiguity-")), "control.db"));
    try {
      const ticket = store.receiveEvent(event("Choose between two incompatible delivery targets"));
      const router = new StubRouter(new Map([[ticket.id, proposal({ ambiguities: ["Choose the delivery target"] })]]));
      const coordinator = new RouterCoordinator(store, router, 60000);
      await coordinator.tick();
      assert.equal(store.getTask(ticket.id).state, "NEEDS_CLARIFICATION");
      assert.equal(store.getTask(ticket.id).approvalHash, null);
      assert.equal(store.getActiveAssignment(ticket.id), null);
    } finally {
      store.close();
    }
  });
});

interface CapturedGitHubRequest {
  method: string;
  path: string;
  body: Record<string, unknown> | null;
}

async function githubHttpStub(
  handler: (request: CapturedGitHubRequest, reply: import("node:http").ServerResponse) => void,
): Promise<{
  apiBaseUrl: string;
  requests: CapturedGitHubRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedGitHubRequest[] = [];
  const server = createServer((request, reply) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8");
      const captured: CapturedGitHubRequest = {
        method: request.method ?? "",
        path: request.url ?? "",
        body: text ? JSON.parse(text) as Record<string, unknown> : null,
      };
      requests.push(captured);
      handler(captured, reply);
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("GitHub stub did not expose a port.");
  return {
    apiBaseUrl: `http://127.0.0.1:${address.port}`,
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    },
  };
}

function githubSourceConfig(apiBaseUrl: string): ExternalSourcesConfig {
  return {
    schemaVersion: "0.1",
    enabled: true,
    sources: [{
      kind: "github",
      instanceId: "test-org/test-repo",
      repository: "test-org/test-repo",
      tokenEnv: "FIXTURE_GITHUB_TOKEN",
      apiBaseUrl,
      pollIntervalMs: 60_000,
      initialLookbackMinutes: 60,
      perPage: 100,
      maxPages: 5,
      maxPullRequestsPerPoll: 25,
    }],
  };
}

function approvedTargetedOutbox(input: {
  actionKind: string;
  payload: Record<string, unknown>;
  target?: OutboxTarget;
  idempotencyKey: string;
}) {
  const fixture = externalOutboxFixture();
  fixture.store.setFeatureFlag("externalSources", true);
  const message = fixture.store.createOutboxMessage({
    ticketId: fixture.ticket.id,
    actionKind: input.actionKind,
    payload: input.payload,
    target: input.target ?? fixture.target,
    idempotencyKey: input.idempotencyKey,
  });
  const approved = fixture.store.approveOutboxMessage({
    id: message.id,
    payloadDigest: message.payloadDigest,
    approvalHash: fixture.mandate.approvalHash,
    approvedBy: "Administrator",
    expiresAt: new Date(Date.now() + 120_000).toISOString(),
  });
  return { ...fixture, message: approved };
}

describe("M3-F GitHub Outbox dispatcher", () => {
  it("posts an exact comment, verifies its receipt, and does not replay a settled action", async () => {
    const commentBody = "Approved GitHub comment";
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST" && request.path === "/repos/test-org/test-repo/issues/7/comments") {
        assert.deepEqual(request.body, { body: commentBody });
        reply.writeHead(201, { "content-type": "application/json" });
        reply.end(JSON.stringify({
          id: 101,
          body: commentBody,
          html_url: "https://github.test/test-org/test-repo/issues/7#issuecomment-101",
          issue_url: "https://api.github.test/repos/test-org/test-repo/issues/7",
        }));
        return;
      }
      if (request.method === "GET" && request.path === "/repos/test-org/test-repo/issues/comments/101") {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify({
          id: 101,
          body: commentBody,
          html_url: "https://github.test/test-org/test-repo/issues/7#issuecomment-101",
          issue_url: "https://api.github.test/repos/test-org/test-repo/issues/7",
        }));
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.create",
      payload: { body: commentBody },
      idempotencyKey: "m3f-comment-success",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
        { now: () => new Date("2026-11-24T12:00:00.000Z") },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.state, "SUCCEEDED");
      assert.equal(result.message.receipt?.externalId, "comment:101");
      assert.equal(result.message.receipt?.verifiedAt, "2026-11-24T12:00:00.000Z");
      const requestCount = github.requests.length;

      const replay = await dispatcher.dispatch(fixture.message.id);
      assert.equal(replay.status, "ALREADY_SETTLED");
      assert.equal(github.requests.length, requestCount);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("creates and verifies a Pull Request without changing the approved payload", async () => {
    const payload = {
      title: "Deliver the approved change",
      head: "feature/approved",
      base: "main",
      body: "Evidence-bound delivery",
      draft: true,
    };
    const pull = {
      number: 42,
      title: payload.title,
      body: payload.body,
      html_url: "https://github.test/test-org/test-repo/pull/42",
      draft: true,
      state: "open",
      head: { ref: payload.head, sha: "a".repeat(40) },
      base: { ref: payload.base, sha: "b".repeat(40) },
    };
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST" && request.path === "/repos/test-org/test-repo/pulls") {
        assert.deepEqual(request.body, payload);
        reply.writeHead(201, { "content-type": "application/json" });
        reply.end(JSON.stringify(pull));
        return;
      }
      if (request.method === "GET" && request.path === "/repos/test-org/test-repo/pulls/42") {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify(pull));
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.pull_request.create",
      payload,
      target: {
        kind: "github_pull_request",
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        externalThreadKey: "issue:7",
        locator: "repository",
      },
      idempotencyKey: "m3f-pr-success",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.receipt?.externalId, "pull_request:42");
      assert.equal(result.message.receipt?.headSha, "a".repeat(40));
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("reconciles an interrupted DISPATCHED action after Mandate revocation without resending", async () => {
    const commentBody = "Sent before ControlPlane restarted";
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST") {
        assert.fail("Recovered DISPATCHED action must never be sent again.");
      }
      if (request.method === "GET" && request.path.startsWith("/repos/test-org/test-repo/issues/7/comments?")) {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify([{
          id: 515,
          body: commentBody,
          html_url: "https://github.test/test-org/test-repo/issues/7#issuecomment-515",
          issue_url: "https://api.github.test/repos/test-org/test-repo/issues/7",
          created_at: new Date().toISOString(),
        }]));
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.create",
      payload: { body: commentBody },
      idempotencyKey: "m3f-interrupted-dispatch",
    });
    try {
      fixture.store.beginOutboxDispatch(
        fixture.message.id,
        fixture.store.getTask(fixture.ticket.id).approvalHash!,
      );
      fixture.store.revokeMandate(fixture.ticket.id);
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.receipt?.externalId, "comment:515");
      assert.deepEqual(github.requests.map((request) => request.method), ["GET"]);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("creates a Git Ref only from the approved expected state and verifies the remote SHA", async () => {
    const ref = "refs/heads/superagent/test";
    const sha = "c".repeat(40);
    let exists = false;
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "GET" && request.path === "/repos/test-org/test-repo/git/ref/heads/superagent/test") {
        if (!exists) {
          reply.writeHead(404).end();
          return;
        }
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify({ ref, object: { sha } }));
        return;
      }
      if (request.method === "POST" && request.path === "/repos/test-org/test-repo/git/refs") {
        assert.deepEqual(request.body, { ref, sha });
        exists = true;
        reply.writeHead(201, { "content-type": "application/json" });
        reply.end(JSON.stringify({ ref, object: { sha } }));
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.git_ref.push",
      payload: { ref, sha, expectedSha: null },
      target: {
        kind: "github_git_ref",
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        externalThreadKey: "issue:7",
        locator: `git_ref:${ref}`,
      },
      idempotencyKey: "m3f-ref-success",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.receipt?.externalId, `git_ref:${ref}`);
      assert.equal(result.message.receipt?.remoteSha, sha);
      assert.deepEqual(github.requests.map((request) => `${request.method} ${request.path}`), [
        `GET /repos/test-org/test-repo/git/ref/heads/superagent/test`,
        `POST /repos/test-org/test-repo/git/refs`,
        `GET /repos/test-org/test-repo/git/ref/heads/superagent/test`,
      ]);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("fails before transport for unsupported actions and prevents a write", async () => {
    const github = await githubHttpStub((_request, reply) => reply.writeHead(500).end());
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.update",
      payload: { body: "This action has no approved executor" },
      idempotencyKey: "m3f-preflight",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      await assert.rejects(() => dispatcher.dispatch(fixture.message.id), /actionKind github\.comment\.create/);
      assert.equal(fixture.store.getOutboxMessage(fixture.message.id).state, "APPROVED");
      assert.equal(github.requests.length, 0);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("refuses target drift before any GitHub request", async () => {
    const github = await githubHttpStub((_request, reply) => reply.writeHead(500).end());
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.create",
      payload: { body: "Bound to the original target" },
      idempotencyKey: "m3f-target-drift",
    });
    try {
      fixture.store.db.prepare("UPDATE outbox_messages SET target_json=? WHERE id=?")
        .run(JSON.stringify({ ...fixture.target, locator: "issue:8" }), fixture.message.id);
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      await assert.rejects(
        () => dispatcher.dispatch(fixture.message.id),
        /target no longer matches|target must match/,
      );
      assert.equal(fixture.store.getOutboxMessage(fixture.message.id).state, "APPROVED");
      assert.equal(github.requests.length, 0);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("records a definitive GitHub rejection as FAILED without inventing a receipt", async () => {
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST") {
        reply.writeHead(422, { "content-type": "application/json" });
        reply.end(JSON.stringify({ message: "Validation failed" }));
        return;
      }
      reply.writeHead(500).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.create",
      payload: { body: "Rejected comment" },
      idempotencyKey: "m3f-definitive-failure",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "FAILED");
      assert.equal(result.message.state, "FAILED");
      assert.equal(result.message.receipt, null);
      assert.equal(github.requests.length, 1);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("reconciles a post-send disconnect by finding the unique comment", async () => {
    const commentBody = "Comment sent before the socket failed";
    let posted = false;
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST") {
        posted = true;
        reply.destroy();
        return;
      }
      if (request.method === "GET" && request.path.startsWith("/repos/test-org/test-repo/issues/7/comments?")) {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify(posted ? [{
          id: 909,
          body: commentBody,
          html_url: "https://github.test/test-org/test-repo/issues/7#issuecomment-909",
          issue_url: "https://api.github.test/repos/test-org/test-repo/issues/7",
          created_at: new Date().toISOString(),
        }] : []));
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.create",
      payload: { body: commentBody },
      idempotencyKey: "m3f-disconnect-reconcile",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.state, "SUCCEEDED");
      assert.equal(result.message.attempts, 1);
      assert.equal(result.message.receipt?.externalId, "comment:909");
      assert.deepEqual(github.requests.map((request) => request.method), ["POST", "GET"]);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("reconciles a disconnected Pull Request creation by matching its exact source", async () => {
    const payload = {
      title: "Recover the disconnected Pull Request",
      head: "feature/reconcile",
      base: "main",
      body: "Must not create a duplicate",
    };
    let created = false;
    const pull = {
      number: 77,
      title: payload.title,
      body: payload.body,
      html_url: "https://github.test/test-org/test-repo/pull/77",
      created_at: new Date().toISOString(),
      draft: false,
      state: "open",
      head: { ref: payload.head, sha: "d".repeat(40) },
      base: { ref: payload.base, sha: "e".repeat(40) },
    };
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST" && request.path === "/repos/test-org/test-repo/pulls") {
        created = true;
        reply.destroy();
        return;
      }
      if (request.method === "GET" && request.path.startsWith("/repos/test-org/test-repo/pulls?")) {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify(created ? [pull] : []));
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.pull_request.create",
      payload,
      target: {
        kind: "github_pull_request",
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        externalThreadKey: "issue:7",
        locator: "repository",
      },
      idempotencyKey: "m3f-pr-disconnect",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.receipt?.externalId, "pull_request:77");
      assert.deepEqual(github.requests.map((request) => request.method), ["POST", "GET"]);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("reconciles a disconnected Git Ref creation from the remote SHA", async () => {
    const ref = "refs/heads/reconcile";
    const sha = "f".repeat(40);
    let refReads = 0;
    let created = false;
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "GET" && request.path === "/repos/test-org/test-repo/git/ref/heads/reconcile") {
        refReads += 1;
        if (!created) {
          reply.writeHead(404).end();
          return;
        }
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end(JSON.stringify({ ref, object: { sha } }));
        return;
      }
      if (request.method === "POST" && request.path === "/repos/test-org/test-repo/git/refs") {
        created = true;
        reply.destroy();
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.git_ref.push",
      payload: { ref, sha, expectedSha: null },
      target: {
        kind: "github_git_ref",
        sourceKind: "github",
        sourceInstanceId: "test-org/test-repo",
        externalThreadKey: "issue:7",
        locator: `git_ref:${ref}`,
      },
      idempotencyKey: "m3f-ref-disconnect",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.message.receipt?.externalId, `git_ref:${ref}`);
      assert.equal(result.message.receipt?.remoteSha, sha);
      assert.equal(refReads, 2);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });

  it("keeps an ambiguous outcome as UNKNOWN for manual review when no unique action is found", async () => {
    const github = await githubHttpStub((request, reply) => {
      if (request.method === "POST") {
        reply.writeHead(503, { "content-type": "application/json" });
        reply.end(JSON.stringify({ message: "upstream unavailable" }));
        return;
      }
      if (request.method === "GET") {
        reply.writeHead(200, { "content-type": "application/json" });
        reply.end("[]");
        return;
      }
      reply.writeHead(404).end();
    });
    const fixture = approvedTargetedOutbox({
      actionKind: "github.comment.create",
      payload: { body: "Outcome is ambiguous" },
      idempotencyKey: "m3f-manual-reconcile",
    });
    try {
      const dispatcher = new GitHubOutboxDispatcher(
        fixture.store,
        githubSourceConfig(github.apiBaseUrl),
        { FIXTURE_GITHUB_TOKEN: "fixture-token" },
      );
      const result = await dispatcher.dispatch(fixture.message.id);
      assert.equal(result.status, "UNKNOWN");
      assert.equal(result.message.state, "UNKNOWN");
      assert.match(result.message.lastError ?? "", /Manual review required/);
      assert.equal(result.message.receipt, null);
    } finally {
      await github.close();
      fixture.store.close();
    }
  });
});
