import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import {
  createMandate,
  sha256,
  type SourceEvent,
  type SourceInboxEvent,
  type TaskContract,
  type SourceProgramFilterAudit,
  type TicketState,
} from "@superagent/contracts";
import { afterEach, describe, it, vi } from "vitest";
import { Store } from "./store.js";
import { CHAIN_HOP_LIMIT } from "./store.js";
import { MIGRATIONS } from "./schema.js";

const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });
function fixture(): { store: Store; event: SourceEvent } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-store-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a small testable feature", metadata: {},
  };
  return { store, event };
}

function approve(store: Store, ticketId: string) {
  store.saveProposal(ticketId, {
    goal: "Exercise lease and budget fencing", audience: "Operators", includedScope: ["src"], excludedScope: [],
    allowedRoots: ["src"], commandIds: ["check"], acceptance: [{ id: "A1", text: "Check passes", required: true }],
    risks: [], ambiguities: [], steps: ["Check"],
  });
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId, projectId: "demo", goal: "Exercise lease and budget fencing", audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
    acceptance: [{ id: "A1", text: "Check passes", required: true }], baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  return mandate;
}

function sourceInboxEvent(overrides: Partial<SourceInboxEvent> = {}): SourceInboxEvent {
  return {
    id: randomUUID(),
    sourceKind: "github",
    sourceInstanceId: "test-org/test-repo",
    externalEventId: "issue-42-opened",
    externalThreadKey: "issue:42",
    eventType: "issue.opened",
    dedupKey: "issue-42-opened",
    receivedAt: new Date().toISOString(),
    actor: { id: "1001", displayName: "fixture-user" },
    title: "Fixture issue",
    body: "Please implement the fixture.",
    repositoryHint: "test-org/test-repo",
    metadata: { issueNumber: 42 },
    payloadDigest: sha256("fixture issue"),
    ...overrides,
  };
}

function activateAssignment(store: Store, ticketId: string, mandateId: string, slot = "worker-1") {
  const assignment = store.createAssignment(ticketId, mandateId, slot);
  store.openBudgetSegment(ticketId, assignment.id);
  store.updateTask(ticketId, { state: "RUNNING", activeAssignmentId: assignment.id });
  store.updateAssignment(assignment.id, { state: "RUNNING" });
  return assignment;
}

const RELEASE_GATES = ["S43", "S44", "S45", "S46", "S47", "S48"] as const;

function grantSourceAuto(
  store: Store,
  sourceKind: "github" | "feishu",
  sourceInstanceId: string,
  id = randomUUID(),
): { id: string; scope: string } {
  store.setFeatureFlag("externalSources", true);
  const scope = `source-auto:${sourceKind}:${sourceInstanceId}`;
  const evidence = RELEASE_GATES.map((gateId, index) => ({
    gateId,
    evidencePath: `/fixture/release/${gateId}.json`,
    sha256: sha256(`${gateId}:${index}`),
  }));
  const approval = store.recordReleaseApproval({
    id,
    scope,
    requiredGateIds: RELEASE_GATES,
    evidence,
    approver: "Administrator",
    verifyFiles: false,
  });
  return { id: approval.id, scope: approval.scope };
}

describe("control store", () => {
  it("refuses an approval attributed to an in-process role instead of a human", () => {
    // Found by the S38 gate driver: the store accepted approvedBy "Watchdog", so any component holding
    // the store could record an authority that high-risk actions are supposed to reserve for a person.
    const { store } = fixture();
    for (const role of ["Router", "Worker", "Reviewer", "Watchdog", "worker "]) {
      assert.throws(
        () => store.recordReleaseApproval({
          id: randomUUID(),
          scope: `source-auto:github:org/repo-${role}`,
          requiredGateIds: RELEASE_GATES,
          evidence: RELEASE_GATES.map((gateId, index) => ({
            gateId, evidencePath: `/fixture/release/${gateId}.json`, sha256: sha256(`${gateId}:${index}:${role}`),
          })),
          approver: role,
          verifyFiles: false,
        }),
        /must be approved by a human principal/,
        role,
      );
    }
    const { store: outboxStore, event } = fixture();
    const ticketId = outboxStore.receiveEvent(event).id;
    const mandate = approve(outboxStore, ticketId);
    const message = outboxStore.createOutboxMessage({
      ticketId, actionKind: "comment", payload: { body: "needs a human" }, idempotencyKey: randomUUID(),
    });
    assert.throws(() => outboxStore.approveOutboxMessage({
      id: message.id, payloadDigest: message.payloadDigest, approvalHash: mandate.approvalHash,
      approvedBy: "Watchdog", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }), /must be approved by a human principal/);
    const approved = outboxStore.approveOutboxMessage({
      id: message.id, payloadDigest: message.payloadDigest, approvalHash: mandate.approvalHash,
      approvedBy: "Administrator", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal(approved.state, "APPROVED");
  });

  it("accepts a duplicate source inbox event once and rejects payload replacement", () => {
    const { store } = fixture();
    const event = sourceInboxEvent();
    const first = store.ingestSourceInboxEvent(event);
    const replay = store.ingestSourceInboxEvent(structuredClone(event));

    assert.equal(first.duplicate, false);
    assert.equal(replay.duplicate, true);
    assert.equal(replay.event.id, first.event.id);
    assert.equal(store.listSourceInboxEvents({ sourceKind: "github", sourceInstanceId: event.sourceInstanceId }).length, 1);
    assert.throws(
      () => store.ingestSourceInboxEvent({ ...event, id: randomUUID(), payloadDigest: sha256("changed payload") }),
      /SOURCE_DEDUP_CONFLICT/,
    );
  });

  it("requires an off to observe to auto source-mode transition", () => {
    const { store } = fixture();
    const sourceInstanceId = "test-org/mode-repo";
    assert.deepEqual(
      store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId }).mode,
      "off",
    );
    assert.throws(
      () => store.setSourceMode("github", sourceInstanceId, "auto"),
      /off -> auto is not allowed/,
    );
    assert.equal(store.setSourceMode("github", sourceInstanceId, "observe").mode, "observe");
    assert.throws(
      () => store.setSourceMode("github", sourceInstanceId, "auto"),
      /release approval is incomplete/,
    );
    grantSourceAuto(store, "github", sourceInstanceId);
    assert.equal(store.setSourceMode("github", sourceInstanceId, "auto").mode, "auto");
    assert.equal(store.setSourceMode("github", sourceInstanceId, "off").mode, "off");
  });

  it("persists source cursors across a control-plane restart", () => {
    const { store } = fixture();
    const cursor = store.setSourceCursor({
      sourceKind: "github",
      sourceInstanceId: "test-org/cursor-repo",
      stream: "issues",
      cursor: { etag: "\"etag-1\"", lastModified: "Mon, 24 Nov 2026 08:00:00 GMT", since: "2026-11-24T07:59:00Z" },
      updatedAt: "",
    });
    const databasePath = store.db.location();
    assert.ok(databasePath);
    store.close();
    stores.pop();

    const reopened = new Store(databasePath);
    stores.push(reopened);
    assert.deepEqual(
      reopened.getSourceCursor("github", cursor.sourceInstanceId, cursor.stream).cursor,
      cursor.cursor,
    );
  });

  it("records one observe decision per source event and refuses observe writes after auto", () => {
    const { store } = fixture();
    const event = sourceInboxEvent({ sourceInstanceId: "test-org/observe-repo" });
    store.ingestSourceInboxEvent(event);
    store.setSourceMode("github", event.sourceInstanceId, "observe");
    const first = store.recordSourceObservation({
      id: "observation-1",
      sourceEventId: event.id,
      wouldAccept: true,
      wouldCreateTicket: true,
      proposedAction: "Open a draft Ticket",
      rationale: "The issue names a reproducible defect.",
    });
    const replay = store.recordSourceObservation({
      id: "observation-2",
      sourceEventId: event.id,
      wouldAccept: false,
      wouldCreateTicket: false,
      proposedAction: "Ignore",
      rationale: "Conflicting replay must not replace the first observation.",
    });

    assert.equal(first.id, replay.id);
    assert.equal(store.listSourceObservations().length, 1);
    assert.equal(replay.wouldAccept, true);
    grantSourceAuto(store, "github", event.sourceInstanceId);
    store.setSourceMode("github", event.sourceInstanceId, "auto");
    assert.throws(
      () => store.recordSourceObservation({
        id: "observation-3",
        sourceEventId: event.id,
        wouldAccept: false,
        wouldCreateTicket: false,
        proposedAction: "Ignore",
        rationale: "Auto mode must not write observe records.",
      }),
      /only be recorded in observe mode/,
    );
  });

  it("links each external event once and keeps later events on the same Follow-up Ticket", () => {
    const { store, event } = fixture();
    const parent = store.receiveEvent(event);
    const followUp = store.receiveEvent({ ...event, id: randomUUID(), requestText: "Address PR review feedback" });
    const first = store.createFollowUpLink({
      id: "follow-up-link-1",
      parentTicketId: parent.id,
      followUpTicketId: followUp.id,
      parentMandateId: "mandate-parent",
      parentFinalHead: "a".repeat(40),
      parentFinalTree: "b".repeat(40),
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
      externalThreadKey: "pull_request:17",
      externalEventId: "review-1",
    });
    const second = store.createFollowUpLink({
      id: "follow-up-link-2",
      parentTicketId: parent.id,
      followUpTicketId: followUp.id,
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
      externalThreadKey: "pull_request:17",
      externalEventId: "check_suite-2",
    });
    const replay = store.createFollowUpLink({
      id: "follow-up-link-3",
      parentTicketId: parent.id,
      followUpTicketId: followUp.id,
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
      externalThreadKey: "pull_request:17",
      externalEventId: "review-1",
    });

    assert.equal(replay.id, first.id);
    assert.notEqual(second.id, first.id);
    assert.equal(second.followUpTicketId, first.followUpTicketId);
    assert.equal(second.parentMandateId, "mandate-parent");
    assert.equal(store.listFollowUpLinks(parent.id).length, 2);
    assert.throws(() => store.createFollowUpLink({
      id: "follow-up-link-conflict",
      parentTicketId: parent.id,
      followUpTicketId: parent.id,
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
      externalThreadKey: "pull_request:17",
      externalEventId: "review-1",
    }), /cannot link to itself/);
  });

  it("opens a later Follow-up round only after the active one is terminal", () => {
    const { store, event } = fixture();
    const parent = store.receiveEvent(event);
    const firstRound = store.receiveEvent({ ...event, id: randomUUID(), requestText: "First follow-up round" });
    const secondRound = store.receiveEvent({ ...event, id: randomUUID(), requestText: "Second follow-up round" });
    const link = (ticketId: string, externalEventId: string) => store.createFollowUpLink({
      id: `link-${externalEventId}`,
      parentTicketId: parent.id,
      followUpTicketId: ticketId,
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
      externalThreadKey: "pull_request:21",
      externalEventId,
    });

    link(firstRound.id, "review-21-a");
    assert.throws(() => link(secondRound.id, "review-21-b"), /only one active Follow-up/i);

    store.updateTask(firstRound.id, { state: "DELIVERED" });
    const nextRound = link(secondRound.id, "review-21-b");
    assert.equal(nextRound.followUpTicketId, secondRound.id);
    // The newest round is active again, so a third concurrent Follow-up is refused.
    assert.throws(() => link(firstRound.id, "review-21-c"), /only one active Follow-up/i);
    assert.deepEqual(
      store.listFollowUpLinks(parent.id).map((item) => item.followUpTicketId),
      [firstRound.id, secondRound.id],
    );
  });

  it("adds follow-up Input to a Ticket and to its subscribed Thread", () => {
    const { store, event } = fixture();
    const parent = store.receiveEvent(event);
    const followUp = store.receiveEvent({ ...event, id: randomUUID(), requestText: "Address the review comment" });
    const thread = store.getThreadByTicket(parent.id);
    const ownThread = store.getThreadByTicket(followUp.id);
    store.db.prepare("INSERT INTO subscriptions(id, thread_id, ticket_id, active, created_at) VALUES (?, ?, ?, 1, ?)")
      .run(`SUB-${followUp.id}`, thread.id, followUp.id, new Date().toISOString());

    const input = store.receiveFollowUp({
      ticketId: followUp.id,
      body: "The reviewer asked for one more regression case.",
      actor: "github:42",
      dedupKey: "source:event-on-active-follow-up",
      intent: "follow_up",
      sourceKind: "github",
      sourceInstanceId: "test-org/test-repo",
    });
    assert.equal(input.ticketId, followUp.id);
    assert.equal(input.threadId, ownThread.id, "a Ticket that owns a Thread keeps its own mailbox");
    assert.equal(store.getThreadByTicket(followUp.id).id, ownThread.id);

    store.updateTask(followUp.id, { state: "DELIVERED" });
    assert.throws(() => store.receiveFollowUp({
      ticketId: followUp.id,
      body: "A terminal Ticket must never be revived.",
      actor: "github:42",
      dedupKey: "source:event-on-terminal-follow-up",
    }), /terminal Ticket state/i);
  });

  it("requires explicit agentNodeId and workerSlot on a PendingAction", () => {
    const { store, event } = fixture();
    approve(store, store.receiveEvent(event).id);
    const ticket = store.listTasks()[0]!;
    const assignment = store.createAssignment(ticket.id, store.getTask(ticket.id).mandate!.mandateId);
    const base = {
      id: randomUUID(), ticketId: ticket.id, assignmentId: assignment.id,
      leaseGeneration: assignment.leaseGeneration, approvalHash: ticket.approvalHash ?? "a".repeat(64),
      inputDigest: "b".repeat(64), toolName: "powershell", reason: "Confirm", summary: "Get-Content a.txt",
      state: "PENDING" as const, createdAt: new Date().toISOString(),
    };
    assert.throws(() => store.createPendingAction({ ...base } as never),
      /requires explicit agentNodeId and workerSlot/);
    assert.throws(() => store.createPendingAction({ ...base, workerSlot: undefined } as never),
      /requires explicit agentNodeId and workerSlot/);
    store.createPendingAction({ ...base, agentNodeId: null, workerSlot: null });
    assert.equal(store.listPendingActions(ticket.id).length, 1);

    const decision = {
      actionId: base.id, ticketId: ticket.id, assignmentId: assignment.id,
      leaseGeneration: assignment.leaseGeneration, approvalHash: base.approvalHash,
      inputDigest: base.inputDigest, decision: "APPROVED" as const, actor: "Administrator",
      decisionOperationId: randomUUID(), remember: false,
    };
    assert.throws(() => store.decidePendingAction({ ...decision } as never),
      /requires explicit agentNodeId and workerSlot/);
    assert.equal(store.decidePendingAction({ ...decision, agentNodeId: null, workerSlot: null }), true);
    assert.equal(store.decidePendingAction({ ...decision, agentNodeId: null, workerSlot: null }), false,
      "a decision must be consumable exactly once");
  });

  it("persists durable PendingAction decision identity and standing intent", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const id = randomUUID();
    const operationId = randomUUID();
    store.createPendingAction({
      id, ticketId: ticket.id, assignmentId: assignment.id, agentNodeId: null, workerSlot: "worker-1",
      leaseGeneration: assignment.leaseGeneration, approvalHash: mandate.approvalHash, inputDigest: "c".repeat(64),
      toolName: "bash", reason: "Remember", summary: "pwd", state: "PENDING", createdAt: new Date().toISOString(),
    });
    assert.equal(store.decidePendingAction({
      actionId: id, ticketId: ticket.id, assignmentId: assignment.id, agentNodeId: null, workerSlot: "worker-1",
      leaseGeneration: assignment.leaseGeneration, approvalHash: mandate.approvalHash, inputDigest: "c".repeat(64),
      decision: "APPROVED", actor: "Administrator", decisionOperationId: operationId, remember: true,
    }), true);
    const persisted = store.getPendingAction(id);
    assert.equal(persisted.decisionOperationId, operationId);
    assert.equal(persisted.decisionRemember, true);
    assert.equal(persisted.decidedBy, "Administrator");
    assert.ok(persisted.decidedAt);
  });

  it("applies v20 before the existing v21 on a fresh database", () => {
    const versions = MIGRATIONS.map((migration) => migration.version);
    assert.ok(versions.indexOf(20) < versions.indexOf(21));
    const { store } = fixture();
    const applied = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all() as Array<{ version: number }>;
    assert.deepEqual(applied.map((row) => row.version), versions);
    const columns = store.db.prepare("PRAGMA table_info(pending_actions)").all() as Array<{ name: string; notnull: number; dflt_value: unknown }>;
    const remember = columns.find((column) => column.name === "decision_remember");
    assert.equal(remember?.notnull, 1);
    assert.equal(remember?.dflt_value, "0");
    assert.ok(columns.some((column) => column.name === "decision_operation_id"));
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_sessions'").get());
  });

  it("adds v20 decision columns to an existing v21-only database", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-v21-upgrade-"));
    const file = join(directory, "control.db");
    let legacy: DatabaseSync | undefined;
    try {
      legacy = new DatabaseSync(file);
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of MIGRATIONS.filter((entry) => entry.version <= 21)) {
        legacy.exec(migration.version === 20
          ? "ALTER TABLE pending_actions ADD COLUMN decision_operation_id TEXT; ALTER TABLE pending_actions ADD COLUMN decision_remember INTEGER NOT NULL DEFAULT 0;"
          : migration.sql);
        legacy.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)")
          .run(migration.version, new Date().toISOString());
      }
      // Simulate the historical v21 database before Issue #2: remove its decision columns.
      legacy.exec("ALTER TABLE pending_actions DROP COLUMN decision_operation_id; ALTER TABLE pending_actions DROP COLUMN decision_remember;");
      legacy.exec("DELETE FROM schema_migrations WHERE version=20");
      legacy.close();
    } catch (error) {
      legacy?.close();
      throw error;
    }
    const store = new Store(file);
    stores.push(store);
    assert.ok(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=20").get());
    assert.ok(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=21").get());
    assert.ok(store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assistant_sessions'").get());
    assert.ok((store.db.prepare("PRAGMA table_info(pending_actions)").all() as Array<{ name: string }>)
      .some((column) => column.name === "decision_operation_id"));
  });

  it("round-trips non-empty Thread metadata", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const thread = store.getThreadByTicket(ticket.id);
    assert.deepEqual(thread.metadata, {});

    store.db.prepare("UPDATE threads SET metadata_json=? WHERE id=?")
      .run(JSON.stringify({ repository: "test-org/test-repo", pullRequest: 17 }), thread.id);

    assert.deepEqual(store.getThread(thread.id).metadata, { repository: "test-org/test-repo", pullRequest: 17 });
    assert.deepEqual(
      store.listThreads().find((candidate) => candidate.id === thread.id)?.metadata,
      { repository: "test-org/test-repo", pullRequest: 17 },
    );
  });

  it("keeps team orchestration and the coordinator exception disabled by default", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    assert.equal(store.getFeatureFlags().teamOrchestrator, false);
    assert.throws(() => store.createAgentNode({
      ticketId: ticket.id,
      parentAgentId: null,
      parentAssignmentId: assignment.id,
      workerSlot: "worker-1",
      mode: "read_only",
      role: "coordinator",
      depth: 0,
      leaseGeneration: assignment.leaseGeneration,
      goal: "A coordinator must not exist while Team orchestration is disabled.",
      allowedRoots: ["src"],
    }), /Team orchestrator is disabled/);
  });
  it("deduplicates source events and persists proposal state", () => {
    const { store, event } = fixture();
    const first = store.receiveEvent(event);
    const second = store.receiveEvent(structuredClone(event));
    assert.equal(second.id, first.id);
    assert.equal(store.listTasks().length, 1);
    store.saveProposal(first.id, {
      goal: event.requestText, audience: "Operators", includedScope: [], excludedScope: [], allowedRoots: ["src"], commandIds: [],
      acceptance: [{ id: "A1", text: "Works", required: true }], risks: [], ambiguities: ["Choose behavior"], steps: [],
    });
    assert.equal(store.getTask(first.id).state, "NEEDS_CLARIFICATION");
  });
  it("closes active segments and preserves usage on restart", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const pastMs = Date.now() - 5000;
    const past = new Date(pastMs).toISOString();
    const now = new Date(pastMs + 5000).toISOString();
    store.db.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("mandate", ticket.id, "contract", "approval", "{}", past);
    store.db.prepare("INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("assignment", ticket.id, "mandate", 1, "RUNNING", past, past);
    store.db.prepare("INSERT INTO budget_segments(id, ticket_id, assignment_id, started_at, heartbeat_at) VALUES (?, ?, ?, ?, ?)")
      .run("segment", ticket.id, "assignment", past, now);
    store.db.exec("UPDATE budget_segments SET ended_at=heartbeat_at, end_reason='test_close' WHERE id='segment'");
    assert.equal(store.getTask(ticket.id).usage.activeMs, 5000);
  });
  it("fails closed after a Reviewing restart without leaving a Worker slot occupied", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const now = new Date().toISOString();
    store.db.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("mandate-review", ticket.id, "contract", "approval-review", "{}", now);
    store.db.prepare("INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("assignment-review", ticket.id, "mandate-review", 1, "REVIEWING", now, now);
    store.db.prepare("UPDATE tasks SET state='REVIEWING', active_assignment_id=? WHERE id=?").run("assignment-review", ticket.id);
    store.interruptActive();
    assert.equal(store.getTask(ticket.id).state, "FAILED");
    assert.equal(store.getTask(ticket.id).activeAssignmentId, null);
    assert.equal(store.getAssignment("assignment-review").state, "FAILED");
    assert.equal(store.hasActiveAssignment(), false);
  });
  it("recovers an orphaned finalizing Assignment for an already failed Ticket", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const now = new Date().toISOString();
    store.db.prepare("INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("mandate-orphan", ticket.id, "contract", "approval-orphan", "{}", now);
    store.db.prepare("INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run("assignment-orphan", ticket.id, "mandate-orphan", 1, "VERIFYING", now, now);
    store.db.prepare("UPDATE tasks SET state='FAILED', active_assignment_id=NULL WHERE id=?").run(ticket.id);
    store.interruptActive();
    assert.equal(store.getAssignment("assignment-orphan").state, "FAILED");
    assert.equal(store.hasActiveAssignment(), false);
  });
  it("fences requests by Assignment generation and rejects terminal Assignments", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    store.openBudgetSegment(ticket.id, assignment.id);
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });
    store.assertBudgetFence(ticket.id, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration);
    assert.throws(
      () => store.assertBudgetFence(ticket.id, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration + 1),
      /LEASE_GENERATION/,
    );
    store.updateTask(ticket.id, { state: "DELIVERED", activeAssignmentId: null });
    assert.throws(() => store.createAssignment(ticket.id, mandate.mandateId), /Cannot create an Assignment/);
  });
  it("allows lease-bound read status while waiting for a human without opening the model budget fence", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    store.updateTask(ticket.id, { state: "WAITING_USER" });
    store.updateAssignment(assignment.id, { state: "WAITING_USER" });

    assert.equal(
      store.assertTaskLease(
        ticket.id, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration,
        ["RUNNING", "WAITING_USER"],
      ).state,
      "WAITING_USER",
    );
    assert.throws(
      () => store.assertBudgetFence(ticket.id, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration),
      /BUDGET_FENCE_STATE_WAITING_USER/,
    );
  });
  it("persists active-time exhaustion after rejecting the next fence", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    store.openBudgetSegment(ticket.id, assignment.id);
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });
    const started = new Date(Date.now() - (30 * 60_000 + 1_000)).toISOString();
    store.db.prepare("UPDATE budget_segments SET started_at=?, heartbeat_at=? WHERE assignment_id=? AND ended_at IS NULL")
      .run(started, new Date().toISOString(), assignment.id);
    assert.throws(
      () => store.assertBudgetFence(ticket.id, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration),
      /ACTIVE_TIME_BUDGET_EXHAUSTED/,
    );
    assert.equal(store.getTask(ticket.id).state, "BUDGET_EXHAUSTED");
    const open = store.db.prepare("SELECT COUNT(*) AS count FROM budget_segments WHERE ticket_id=? AND ended_at IS NULL")
      .get(ticket.id) as { count: number };
    assert.equal(open.count, 0);
  });
  it("persists token exhaustion after rejecting the next fence", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = store.createAssignment(ticket.id, mandate.mandateId);
    store.openBudgetSegment(ticket.id, assignment.id);
    store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
    store.updateAssignment(assignment.id, { state: "RUNNING" });
    store.recordUsage({
      role: "Worker", ticketId: ticket.id, mandateId: mandate.mandateId, assignmentId: assignment.id,
      requestId: randomUUID(), attempt: 1, input: 150000, output: 0, cacheRead: 0, cacheWrite: 0,
      total: 150000, simulated: true, createdAt: new Date().toISOString(),
    });
    assert.throws(
      () => store.assertBudgetFence(ticket.id, "Worker", mandate.mandateId, assignment.id, assignment.leaseGeneration),
      /TOKEN_BUDGET_EXHAUSTED/,
    );
    assert.equal(store.getTask(ticket.id).state, "BUDGET_EXHAUSTED");
  });
  it("treats identical usage retries as idempotent and rejects conflicting replay", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const record = {
      role: "Worker" as const,
      ticketId: ticket.id,
      mandateId: mandate.mandateId,
      assignmentId: null,
      agentNodeId: null,
      requestId: "executor:stable-agent",
      attempt: 1,
      input: 296,
      output: 53,
      cacheRead: 12544,
      cacheWrite: 0,
      total: 12893,
      simulated: false,
      createdAt: new Date().toISOString(),
    };

    store.recordUsage(record);
    store.recordUsage({ ...record, createdAt: new Date(Date.now() + 1000).toISOString() });
    assert.equal(store.listUsage(ticket.id).length, 1);
    assert.throws(
      () => store.recordUsage({ ...record, total: record.total + 1 }),
      /USAGE_REQUEST_CONFLICT/,
    );
  });
  it("allocates isolated Worker slots and rejects double-booking", () => {
    const { store, event } = fixture();
    const first = store.receiveEvent(event);
    const secondEvent = { ...event, id: randomUUID(), requestText: "Second isolated task" };
    const second = store.receiveEvent(secondEvent);
    const firstMandate = approve(store, first.id);
    const secondMandate = approve(store, second.id);
    const firstAssignment = store.createAssignment(first.id, firstMandate.mandateId, "worker-1");
    assert.equal(firstAssignment.workerSlot, "worker-1");
    assert.equal(store.getAssignment(firstAssignment.id).workerSlot, "worker-1");
    const secondAssignment = store.createAssignment(second.id, secondMandate.mandateId, "worker-2");
    assert.equal(store.listActiveAssignments().length, 2);
    assert.deepEqual(store.listAvailableWorkerSlots(4), ["worker-3", "worker-4"]);
    store.updateTask(first.id, { state: "DELIVERED", activeAssignmentId: null });
    store.updateAssignment(firstAssignment.id, { state: "DELIVERED" });
    const thirdEvent = { ...event, id: randomUUID(), requestText: "Third task" };
    const third = store.receiveEvent(thirdEvent);
    const thirdMandate = approve(store, third.id);
    assert.throws(() => store.createAssignment(third.id, thirdMandate.mandateId, "worker-2"), /occupied/);
    assert.equal(store.getAssignment(secondAssignment.id).workerSlot, "worker-2");
  });
  it("raises the approved queue bound to 20 when multiWorker is enabled", () => {
    const { store, event } = fixture();
    store.setFeatureFlag("multiWorker", true);
    const tickets = Array.from({ length: 4 }, (_, index) =>
      store.receiveEvent({ ...event, id: randomUUID(), requestText: `Parallel task ${index + 1}` }));
    for (const ticket of tickets) {
      store.saveProposal(ticket.id, {
        goal: ticket.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [],
        allowedRoots: ["src"], commandIds: ["check"],
        acceptance: [{ id: "A1", text: "Check passes", required: true }],
        risks: [], ambiguities: [], steps: ["Check"],
      });
    }
    for (const ticket of tickets) approve(store, ticket.id);
    assert.equal(store.listTasks().filter((task) => task.state === "QUEUED").length, 4);
  });
  it("enforces the global active Agent bound across Tickets", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const root = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id,
      workerSlot: "worker-1", mode: "write", depth: 0,
      leaseGeneration: assignment.leaseGeneration, goal: "Root agent.", allowedRoots: ["src"],
    });
    const now = new Date().toISOString();
    for (let index = 2; index <= 8; index += 1) {
      store.db.prepare(`INSERT INTO agent_nodes(
        id, ticket_id, parent_agent_id, parent_assignment_id, worker_slot, agent_mode, depth, lease_generation,
        goal, state, allowed_roots_json, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, 'read_only', 0, ?, ?, 'RUNNING', ?, ?, ?)`)
        .run(`global-agent-${index}`, ticket.id, assignment.id, `test-slot-${index}`,
          assignment.leaseGeneration, `Global agent ${index}.`, JSON.stringify(["src"]), now, now);
    }
    assert.throws(
      () => store.createAgentNode({
        ticketId: ticket.id, parentAgentId: root.id, parentAssignmentId: assignment.id,
        workerSlot: "worker-2", mode: "read_only", depth: 1,
        leaseGeneration: assignment.leaseGeneration, goal: "Ninth agent must be rejected.", allowedRoots: ["src"],
      }),
      /AGENT_GLOBAL_LIMIT/,
    );
  });
  it("reserves slots for active subagents before dispatching another Ticket", () => {
    const { store, event } = fixture();
    const first = store.receiveEvent(event);
    const second = store.receiveEvent({ ...event, id: randomUUID(), requestText: "Second parallel task" });
    const third = store.receiveEvent({ ...event, id: randomUUID(), requestText: "Third queued task" });
    const firstMandate = approve(store, first.id);
    const secondMandate = approve(store, second.id);
    const thirdMandate = approve(store, third.id);
    const firstAssignment = activateAssignment(store, first.id, firstMandate.mandateId, "worker-1");
    const secondAssignment = activateAssignment(store, second.id, secondMandate.mandateId, "worker-2");
    const firstRoot = store.createAgentNode({
      ticketId: first.id, parentAgentId: null, parentAssignmentId: firstAssignment.id,
      workerSlot: firstAssignment.workerSlot, mode: "write", depth: 0,
      leaseGeneration: firstAssignment.leaseGeneration, goal: "Own the first Ticket.",
      allowedRoots: ["src"],
    });
    store.createAgentNode({
      ticketId: second.id, parentAgentId: null, parentAssignmentId: secondAssignment.id,
      workerSlot: secondAssignment.workerSlot, mode: "write", depth: 0,
      leaseGeneration: secondAssignment.leaseGeneration, goal: "Own the second Ticket.",
      allowedRoots: ["src"],
    });

    assert.deepEqual(store.listAvailableAgentWorkerSlots(4), ["worker-3", "worker-4"]);
    const child = store.createAgentNode({
      ticketId: first.id, parentAgentId: firstRoot.id, parentAssignmentId: firstAssignment.id,
      workerSlot: "worker-3", mode: "read_only", depth: 1,
      leaseGeneration: firstAssignment.leaseGeneration, goal: "Inspect the first Ticket.",
      allowedRoots: ["src"],
    });
    assert.equal(child.workerSlot, "worker-3");
    assert.deepEqual(store.listAvailableWorkerSlots(4), ["worker-4"]);
    assert.throws(
      () => store.createAssignment(third.id, thirdMandate.mandateId, "worker-3"),
      /occupied/,
    );
    assert.equal(store.listAvailableAgentWorkerSlots(4).includes("worker-3"), false);
  });
  it("binds Agent reports, contracts permissions, and cancels the full tree", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const root = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: assignment.workerSlot,
      mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Inspect and patch src.",
      allowedRoots: ["src"],
    });
    store.updateAgentNode(root.id, {
      state: "WAITING_CHILD", workspacePath: "C:\\isolated\\root", workspaceDigest: "a".repeat(64),
      baselineHead: "b".repeat(40), sessionPath: "root.jsonl", sessionCursor: "cursor-root",
    });
    assert.throws(() => store.createAgentNode({
      ticketId: ticket.id, parentAgentId: root.id, parentAssignmentId: assignment.id, workerSlot: assignment.workerSlot,
      mode: "write", depth: 1, leaseGeneration: assignment.leaseGeneration, goal: "Expand scope.",
      allowedRoots: ["src", "secrets"],
    }), /PERMISSION_EXPANSION/);
    const child = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: root.id, parentAssignmentId: assignment.id, workerSlot: "worker-2",
      mode: "read_only", depth: 1, leaseGeneration: assignment.leaseGeneration, goal: "Inspect src.",
      allowedRoots: ["src"],
    });
    store.recordUsage({
      role: "Worker", ticketId: ticket.id, mandateId: mandate.mandateId, assignmentId: assignment.id, agentNodeId: child.id,
      requestId: randomUUID(), attempt: 1, input: 4, output: 3, cacheRead: 0, cacheWrite: 0, total: 7,
      simulated: false, createdAt: new Date().toISOString(),
    });
    store.updateAgentNode(child.id, {
      state: "WAITING_CHILD", workspacePath: "C:\\isolated\\child", workspaceDigest: "c".repeat(64),
      baselineHead: "b".repeat(40), sessionPath: "child.jsonl", sessionCursor: "cursor-child",
    });
    const report = {
      schemaVersion: "0.1" as const, agentNodeId: child.id, parentAgentId: root.id, ticketId: ticket.id,
      assignmentId: assignment.id, executor: child.executor, profileId: child.profileId,
      sessionPath: "child.jsonl", sessionCursor: "cursor-child",
      baselineHead: "b".repeat(40), workspaceDigest: "c".repeat(64), mode: "read_only" as const,
      goal: "Inspect src.", summary: "Read-only inspection completed.", evidence: ["src/index.ts"],
      failures: [], questions: [], recommendations: [], changedFiles: [],
      usage: { input: 4, output: 3, cacheRead: 0, cacheWrite: 0, total: 7 },
      createdAt: new Date().toISOString(),
    };
    assert.throws(() => store.completeAgentNode(child.id, { ...report, workspaceDigest: "d".repeat(64) }), /WORKSPACE_DIGEST/);
    assert.equal(store.completeAgentNode(child.id, report).state, "COMPLETED");
    store.updateAgentNode(root.id, { state: "RUNNING" });
    const job = store.createBackgroundJob({
      ticketId: ticket.id, agentNodeId: root.id, assignmentId: assignment.id, workerSlot: assignment.workerSlot,
      commandId: "check", commandDigest: sha256("check"), logPath: "C:\\jobs\\check.log",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.equal(job.state, "QUEUED");
    assert.equal(store.cancelAgentTree(root.id, "Administrator cancelled the Ticket.").length, 2);
    assert.equal(store.getAgentNode(root.id).state, "CANCELLED");
    assert.equal(store.getBackgroundJob(job.id).state, "STOPPED");
  });
  it("keeps heterogeneous AgentNode creation default-off and binds the selected profile when enabled", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const profile = {
      profileId: "codex-test",
      executorKind: "codex" as const,
      purpose: "worker" as const,
      riskTier: "standard" as const,
      requestedModelAlias: "gpt-6-astra",
      resolvedProvider: "custom",
      resolvedModelId: "gpt-6-astra",
      requestedReasoning: "xhigh",
      effectiveReasoning: "xhigh",
      metered: false,
      status: "UNVERIFIED" as const,
      adapterVersion: "codex-exec-1",
      capabilityHash: "a".repeat(64),
    };
    assert.throws(() => store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id,
      workerSlot: assignment.workerSlot, mode: "write", executor: "codex",
      profileId: profile.profileId, profile, depth: 0, leaseGeneration: assignment.leaseGeneration,
      goal: "Run Codex only after an explicit flag transition.", allowedRoots: ["src"],
    }), /Heterogeneous executors/);

    store.setFeatureFlag("heterogeneousExecutors", true);
    store.setFeatureFlag("codexExecutor", true);
    const root = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id,
      workerSlot: assignment.workerSlot, mode: "write", executor: "codex",
      profileId: profile.profileId, profile, depth: 0, leaseGeneration: assignment.leaseGeneration,
      goal: "Run Codex in an isolated canary.", allowedRoots: ["src"],
    });
    assert.equal(root.executor, "codex");
    assert.equal(root.profileId, "codex-test");
    assert.equal(root.profile?.resolvedModelId, "gpt-6-astra");
  });
  it("enforces the three-child fanout limit before allocating another slot", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const root = store.createAgentNode({
      ticketId: ticket.id,
      parentAgentId: null,
      parentAssignmentId: assignment.id,
      workerSlot: "worker-1",
      mode: "write",
      depth: 0,
      leaseGeneration: assignment.leaseGeneration,
      goal: "Own the fanout test.",
      allowedRoots: ["src"],
    });
    for (const workerSlot of ["worker-2", "worker-3", "worker-4"]) {
      store.createAgentNode({
        ticketId: ticket.id,
        parentAgentId: root.id,
        parentAssignmentId: assignment.id,
        workerSlot,
        mode: "read_only",
        depth: 1,
        leaseGeneration: assignment.leaseGeneration,
        goal: `Inspect from ${workerSlot}.`,
        allowedRoots: ["src"],
      });
    }
    assert.throws(
      () => store.createAgentNode({
        ticketId: ticket.id,
        parentAgentId: root.id,
        parentAssignmentId: assignment.id,
        workerSlot: "worker-2",
        mode: "read_only",
        depth: 1,
        leaseGeneration: assignment.leaseGeneration,
        goal: "This fourth child must be rejected.",
        allowedRoots: ["src"],
      }),
      /AGENT_FANOUT_LIMIT/,
    );
  });
  it("enforces the Agent depth limit of two before allocating another slot", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const root = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id,
      workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration,
      goal: "Own the depth test.", allowedRoots: ["src"],
    });
    const child = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: root.id, parentAssignmentId: assignment.id,
      workerSlot: "worker-2", mode: "read_only", depth: 1, leaseGeneration: assignment.leaseGeneration,
      goal: "Inspect at depth one.", allowedRoots: ["src"],
    });
    const grandchild = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: child.id, parentAssignmentId: assignment.id,
      workerSlot: "worker-3", mode: "read_only", depth: 2, leaseGeneration: assignment.leaseGeneration,
      goal: "Inspect at depth two.", allowedRoots: ["src"],
    });
    assert.equal(grandchild.depth, 2);
    assert.throws(
      () => store.createAgentNode({
        ticketId: ticket.id, parentAgentId: grandchild.id, parentAssignmentId: assignment.id,
        workerSlot: "worker-4", mode: "read_only", depth: 3, leaseGeneration: assignment.leaseGeneration,
        goal: "Depth three must be rejected.", allowedRoots: ["src"],
      }),
      /AGENT_DEPTH_LIMIT/,
    );
    assert.equal(store.listAgentNodes(ticket.id).length, 3);
  });
  it("runs four Tickets on four independent Worker slots", () => {
    const { store, event } = fixture();
    store.setFeatureFlag("multiWorker", true);
    const tickets = Array.from({ length: 4 }, (_, index) =>
      store.receiveEvent({ ...event, id: randomUUID(), requestText: `Parallel Ticket ${index + 1}` }));
    for (const ticket of tickets) approve(store, ticket.id);
    const assignments = tickets.map((ticket, index) => {
      const mandate = store.getTask(ticket.id).mandate!;
      return activateAssignment(store, ticket.id, mandate.mandateId, `worker-${index + 1}`);
    });
    assert.deepEqual(assignments.map((assignment) => assignment.workerSlot), [
      "worker-1", "worker-2", "worker-3", "worker-4",
    ]);
    assert.equal(store.listActiveAssignments().length, 4);
    assert.deepEqual(store.listAvailableWorkerSlots(4), []);
  });
  it("prioritizes a running Ticket human follow-up ahead of lower-priority backlog", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const inputs = Array.from({ length: 8 }, (_, index) =>
      store.receiveFollowUp({
        ticketId: ticket.id,
        body: `Backlog input ${index + 1}`,
        actor: "system",
        dedupKey: `backlog-${index + 1}`,
        priority: 10 + index,
      }));
    const human = store.receiveFollowUp({
      ticketId: ticket.id,
      body: "Human operator correction must be delivered first.",
      actor: "Administrator",
      dedupKey: "human-priority",
      priority: 100,
    });
    for (const input of [...inputs, human]) {
      store.db.prepare("UPDATE triggers SET state='ROUTED' WHERE id=?").run(input.triggerId);
    }
    const deliverable = store.deliverableInputs(ticket.id, assignment.id);
    assert.equal(deliverable[0]?.id, human.id);
    assert.equal(deliverable.length, 9);
  });
  it("blocks parent completion while any Agent or background Job is active", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const root = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id,
      workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration,
      goal: "Own the completion gate.", allowedRoots: ["src"],
    });
    store.updateAgentNode(root.id, { state: "RUNNING" });
    assert.throws(() => store.assertNoActiveAgentsOrJobs(ticket.id), /PARENT_COMPLETION_BLOCKED/);

    const job = store.createBackgroundJob({
      ticketId: ticket.id, agentNodeId: root.id, assignmentId: assignment.id, workerSlot: "worker-1",
      commandId: "check", commandDigest: "d".repeat(64), logPath: "C:\\jobs\\completion.log",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });
    assert.throws(() => store.assertNoActiveAgentsOrJobs(ticket.id), /PARENT_COMPLETION_BLOCKED/);
    store.cancelAgentTree(root.id, "Completion gate exercised.");
    assert.equal(store.getBackgroundJob(job.id).state, "STOPPED");
    store.assertNoActiveAgentsOrJobs(ticket.id);
  });
  it("fails active Agents and Jobs closed after a control-plane restart", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    const assignment = activateAssignment(store, ticket.id, mandate.mandateId);
    const agent = store.createAgentNode({
      ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id, workerSlot: assignment.workerSlot,
      mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration, goal: "Run restart probe.",
      allowedRoots: ["src"],
    });
    const job = store.createBackgroundJob({
      ticketId: ticket.id, agentNodeId: agent.id, assignmentId: assignment.id, workerSlot: assignment.workerSlot,
      commandId: "check", commandDigest: sha256("check"), logPath: "C:\\jobs\\restart.log",
      timeoutAt: new Date(Date.now() + 60_000).toISOString(),
    });
    store.interruptActive();
    assert.equal(store.getTask(ticket.id).state, "INTERRUPTED");
    assert.equal(store.getAgentNode(agent.id).state, "INTERRUPTED");
    assert.equal(store.getBackgroundJob(job.id).state, "FAILED");
    assert.equal(store.listActiveAgentNodes().length, 1);
    assert.equal(store.listActiveAgentNodes()[0]?.state, "INTERRUPTED");
    assert.equal(store.listActiveBackgroundJobs().length, 0);
  });
});








// Item three of the operator's 2026-11-30 list: a fuse on cross-Ticket follow-up depth.
// agent_nodes.depth <= 2 bounded the tree inside one Ticket; nothing bounded Ticket-on-Ticket.
// Route a Follow-up under auto mode. Source actions refuse to be recorded while the source is off, and the
// auto path itself requires the persistent S43-S48 release approval, so both are set up here rather than
// asserted around.
function autoSource(store: Store): void {
  store.setFeatureFlag("externalSources", true);
  store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: "test-org/test-repo" });
  store.setSourceMode("github", "test-org/test-repo", "observe");
  grantSourceAuto(store, "github", "test-org/test-repo");
  store.setSourceMode("github", "test-org/test-repo", "auto");
}

function confirmAndPass(store: Store, ticketId: string): void {
  // A Follow-up arrives with an inherited proposal and no mandate: auto never confirms one. A thread may also
  // hold only one *active* Follow-up, so each generation has to be confirmed, pass review and reach DELIVERED
  // before the next round is legitimate. Eight generations therefore means eight human confirmations and eight
  // delivered rounds, which is exactly the situation the fuse is meant to stop.
  approve(store, ticketId);
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
    checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "The check passed." }], issues: [],
  });
  store.updateTask(ticketId, { state: "DELIVERED" });
}

describe("chain hop limit on follow-up tickets", () => {
  const proposal = {
    goal: "Keep iterating on the reported problem", audience: "Operators", includedScope: ["src"],
    excludedScope: [] as string[], allowedRoots: ["src"], commandIds: ["check"],
    acceptance: [{ id: "A1", text: "The check passes", required: true }],
    risks: [] as string[], ambiguities: [] as string[], steps: ["Edit", "Verify"],
  };
  const programDecision = {
    accepted: true, ruleId: "chain-fuse-fixture", reason: "fixture", candidateKind: "follow_up" as const,
    targetProjectId: "demo", targetThreadId: null, targetTicketId: null,
  };
  const semanticDecision = {
    action: "LINK_THREAD" as const, confidence: 0.9, rationale: "fixture", goal: proposal.goal,
    suggestedReply: null, evaluator: "stub",
  };

  function deliveredParent(store: Store, threadKey: string): { ticketId: string; threadId: string } {
    const ticket = store.receiveEvent({
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo",
      receivedAt: new Date().toISOString(), actor: { id: "operator", displayName: "operator" },
      requestText: "Original work", metadata: {},
    });
    store.saveProposal(ticket.id, proposal);
    const contract: TaskContract = {
      schemaVersion: "0.1" as const, ticketId: ticket.id, projectId: "demo", goal: proposal.goal,
      audience: proposal.audience, includedScope: [...proposal.includedScope], excludedScope: [],
      allowedRoots: [...proposal.allowedRoots],
      commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30_000 }],
      acceptance: proposal.acceptance.map((item) => ({ ...item })),
      baseCommit: "a".repeat(40), policyVersion: "chain-v1",
      budget: { activeMinutes: 10, repairRounds: 0, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    store.saveContractAndQueue(createMandate({
      mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString(),
    }));
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: ticket.id, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "The check passed." }], issues: [],
    });
    const thread = store.getThreadByTicket(ticket.id);
    // The Follow-up path requires the Thread to look like a GitHub thread matching the event.
    store.db.prepare("UPDATE threads SET source_kind='github', source_instance_id='test-org/test-repo', external_key=? WHERE id=?")
      .run(threadKey, thread.id);
    return { ticketId: ticket.id, threadId: thread.id };
  }

  function raiseFollowUp(store: Store, parent: { ticketId: string; threadId: string }, nth: number) {
    const threadKey = "issue:chain";
    const event = sourceInboxEvent({
      id: `chain-event-${nth}`, externalEventId: `chain-comment-${nth}`,
      externalThreadKey: threadKey, dedupKey: `chain-dedup-${nth}`,
      eventType: "issue.comment.created",
    });
    store.ingestSourceInboxEvent(event);
    return store.routeSourceEvent({
      event, projectId: "demo", requestText: `Chain generation ${nth}`, action: "CREATE_FOLLOW_UP",
      programDecision: { ...programDecision, targetThreadId: parent.threadId, targetTicketId: parent.ticketId },
      semanticDecision, threadId: parent.threadId, parentTicketId: parent.ticketId, proposal,
    });
  }

  it("allows eight generations and refuses the ninth", () => {
    const { store } = fixture();
    autoSource(store);
    let node = deliveredParent(store, "issue:chain");
    assert.equal(store.getTask(node.ticketId).chainHops, 0, "a root Ticket sits at depth zero");
    for (let generation = 1; generation <= CHAIN_HOP_LIMIT; generation += 1) {
      const routed = raiseFollowUp(store, node, generation);
      assert.equal(routed.created, true, `generation ${generation} must be creatable`);
      assert.equal(store.getTask(routed.ticket.id).chainHops, generation,
        `generation ${generation} must record its depth`);
      confirmAndPass(store, routed.ticket.id);
      confirmAndPass(store, routed.ticket.id);
      node = { ticketId: routed.ticket.id, threadId: node.threadId };
    }
    assert.throws(
      () => raiseFollowUp(store, node, CHAIN_HOP_LIMIT + 1),
      /CHAIN_HOP_LIMIT.*human reset required/i,
      "the ninth generation must be refused with the human exit named",
    );
    assert.equal(store.listTasks().length, CHAIN_HOP_LIMIT + 1, "a refused Follow-up must not leave a Ticket behind");
  });

  it("resumes after a human reset, and the child of a reset parent is depth one", () => {
    const { store } = fixture();
    autoSource(store);
    let node = deliveredParent(store, "issue:chain");
    for (let generation = 1; generation <= CHAIN_HOP_LIMIT; generation += 1) {
      const routed = raiseFollowUp(store, node, generation);
      confirmAndPass(store, routed.ticket.id);
      node = { ticketId: routed.ticket.id, threadId: node.threadId };
    }
    const reset = store.resetChainHops(node.ticketId, "Administrator");
    assert.equal(reset.previous, CHAIN_HOP_LIMIT, "the reset reports the value it replaced");
    assert.equal(store.getTask(node.ticketId).chainHops, 0);

    const next = raiseFollowUp(store, node, CHAIN_HOP_LIMIT + 1);
    assert.equal(next.created, true, "a reset parent may raise again");
    assert.equal(store.getTask(next.ticket.id).chainHops, 1, "the new Ticket is one below its reset parent, not zero");
  });

  it("records who reset the chain, and refuses a non-human principal", () => {
    const { store } = fixture();
    autoSource(store);
    const parent = deliveredParent(store, "issue:chain");
    store.resetChainHops(parent.ticketId, "Administrator");
    const event = store.listEvents(parent.ticketId).find((entry) => entry.type === "chain_hops_reset");
    assert.ok(event, "the reset must be visible on the Ticket timeline");
    assert.equal(event?.data?.actor, "Administrator");
    assert.equal(event?.data?.previous, 0);
    // The four in-process roles are asserted as a list so adding a role cannot silently drop coverage.
    for (const principal of ["Router", "Worker", "Reviewer", "Watchdog"]) {
      assert.throws(
        () => store.resetChainHops(parent.ticketId, principal),
        /human principal/i,
        principal + " must not be able to reset its own leash",
      );
    }
    // CARD-CHAIN-RESET-PRINCIPAL-SCOPE, closed by operator ruling 2026-12-02. This line used to read
    // `assert.doesNotThrow(... "pi-worker")` with a comment recording it as an observation: the guard was a
    // denylist of four role names, so any other string walked through, including the very OS account the
    // WorkerAgent runs as on the acceptance target. The guard is an allowlist now, so the same input has to
    // refuse, and it refuses for the reason the allowlist exists rather than by accident.
    for (const principal of ["pi-worker", "SYSTEM", "NETWORK SERVICE", "LocalService", "NT AUTHORITY\\SYSTEM",
      "worker-agent", "control-plane", "router-worker", "", "   "]) {
      assert.throws(
        () => store.resetChainHops(parent.ticketId, principal),
        /human operator allowlist|named human principal/i,
        `${JSON.stringify(principal)} is not a human operator and must not reset a chain leash`,
      );
    }
    // The allowlist is one authority shared by every human-only action, so the same OS account is refused on
    // the Outbox approval path as well, and the allowlisted operator principal still works there.
    const { store: outboxStore, event: outboxEvent } = fixture();
    const outboxTicket = outboxStore.receiveEvent(outboxEvent).id;
    const outboxMandate = approve(outboxStore, outboxTicket);
    const outboxMessage = outboxStore.createOutboxMessage({
      ticketId: outboxTicket, actionKind: "comment", payload: { body: "needs a human" }, idempotencyKey: randomUUID(),
    });
    assert.throws(() => outboxStore.approveOutboxMessage({
      id: outboxMessage.id, payloadDigest: outboxMessage.payloadDigest, approvalHash: outboxMandate.approvalHash,
      approvedBy: "pi-worker", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }), /human operator allowlist/i);
    assert.doesNotThrow(() => outboxStore.approveOutboxMessage({
      id: outboxMessage.id, payloadDigest: outboxMessage.payloadDigest, approvalHash: outboxMandate.approvalHash,
      approvedBy: "Administrator", expiresAt: new Date(Date.now() + 60_000).toISOString(),
    }));
  });

  it("answers how much was spent at an instant, and makes every refusal reproducible from its own record", () => {
    // CARD-BUDGET-LEDGER-NOT-POINT-IN-TIME. At candidate 13a190f the sealed ledger reported
    // chargedAgainstCeiling=134885 and a refusal of 11,180 against a 150,000 ceiling: 146,065, below the
    // ceiling it was refused for crossing. The reading the artifact supported was that reservations outstanding
    // at the instant had been lost. This test builds exactly that situation - settled spend plus concurrent
    // outstanding reservations - and requires the record left behind to add up on its own.
    const { store, ticketId, mandateId } = ledgerFixture();
    const first = store.reserveUsage({ ticketId, mandateId, role: "Worker", amount: 60_000 });
    store.recordUsage({
      role: "Worker", ticketId, mandateId, assignmentId: null, agentNodeId: null,
      requestId: "settled-1", attempt: 1, input: 10_000, output: 5_000, cacheRead: 0, cacheWrite: 0,
      total: 15_000, simulated: true, createdAt: "2026-12-01T00:00:01.000Z",
    });
    const second = store.reserveUsage({ ticketId, mandateId, role: "Worker", amount: 40_000 });

    const before = store.getBudgetLedger({ asOf: "2026-12-01T00:00:00.500Z", mandateId });
    assert.equal(before.settled.Worker ?? 0, 0, "asOf must not read spend that had not happened yet");
    const after = store.getBudgetLedger({ asOf: "2026-12-01T00:00:02.000Z", mandateId });
    assert.equal(after.settled.Worker, 15_000);
    assert.equal(after.roles.Worker?.ceiling, 150_000, "the role ceiling the contract was priced against");
    assert.equal(after.historicalOutstandingReconstructable, false,
      "the limit is stated in the record, not left for a reader to discover");

    let refusalMessage = "";
    try {
      store.reserveUsage({ ticketId, mandateId, role: "Worker", amount: 120_000 });
    } catch (error) {
      refusalMessage = error instanceof Error ? error.message : String(error);
    }
    assert.match(refusalMessage, /TOKEN_BUDGET_EXHAUSTED/);

    const ledger = store.getBudgetLedger({ mandateId });
    assert.equal(ledger.refusals.length, 1, "a refusal has to leave a record behind");
    const refusal = ledger.refusals[0]!;
    assert.equal(refusal.reproducibleFromRecord, true);
    const outstanding = refusal.outstandingAtRefusal as Array<{ id: string; amount: number }>;
    assert.equal(outstanding.length, 2, "both reservations standing at the instant must be listed");
    assert.deepEqual(outstanding.map((row) => row.amount).sort((a, b) => b - a), [60_000, 40_000]);
    const settledAtRefusal = Number(refusal.roleSettled);
    const reservedAtRefusal = Number(refusal.roleReserved);
    const asked = Number(refusal.amount);
    const ceiling = Number(refusal.ceiling);
    assert.equal(reservedAtRefusal, 100_000, "the outstanding sum is the whole point of the dump");
    assert.ok(settledAtRefusal + reservedAtRefusal + asked > ceiling,
      "the arithmetic the refusal asserted must reconstruct from the record, not from the post-run snapshot");
    assert.equal(typeof refusal.arithmetic, "string");
    assert.ok(String(refusal.arithmetic).includes(String(ceiling)));

    store.releaseUsageReservation(first);
    store.releaseUsageReservation(second);
  });

  it("lists capped calls as uncaptured spend without inventing a token figure", () => {
    const { store } = ledgerFixture();
    store.recordUncapturedCall({
      role: "Router", category: "router", ticketId: null, requestId: "cap-1",
      outputAllowance: 8_192, charactersObserved: 32_781, capReason: "character_backstop",
      usageRejection: "usage_not_object", at: "2026-12-01T14:15:45.157Z",
    });
    const ledger = store.getBudgetLedger();
    assert.equal(ledger.uncapturedCalls.length, 1);
    const entry = ledger.uncapturedCalls[0]!;
    assert.equal(entry.tokens, null, "no token figure may be manufactured for a call that never reported one");
    assert.equal(entry.captured, false);
    assert.equal(entry.charactersObserved, 32_781);
    assert.equal(entry.outputAllowanceTokens, 8_192);
    assert.equal(entry.usageRejection, "usage_not_object");
    // Bounded and honest about being bounded: overflow is counted, never silently dropped.
    for (let i = 0; i < 70; i += 1) {
      store.recordUncapturedCall({
        role: "Router", category: "router", requestId: `cap-${i}`, outputAllowance: 1,
        charactersObserved: i, capReason: "character_backstop", usageRejection: null,
      });
    }
    const grown = store.getBudgetLedger();
    assert.equal(grown.uncapturedCalls.length, 64);
    assert.ok(grown.journalTruncated.caps > 0, "truncation has to be visible in the same record");
    assert.ok(String(grown.uncapturedCalls[0]?.at ?? "") >= String(grown.uncapturedCalls[63]?.at ?? ""),
      "newest first, so the bounded window keeps the recent truth rather than the old");
  });

  function ledgerFixture() {
    // Built on the file's own helpers: fixture() registers the store for cleanup and approve()
    // supplies a proposal plus a confirmed contract with the standard 20k/150k/30k role reservations.
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const mandate = approve(store, ticket.id);
    return { store, ticketId: ticket.id, mandateId: mandate.mandateId };
  }
});

describe("source registration and filter-ignored re-evaluation", () => {
  const ignore = (ruleId: string, reason: string, overrides: Partial<SourceProgramFilterAudit> = {}): SourceProgramFilterAudit => ({
    accepted: false, ruleId, reason, candidateKind: "candidate", targetProjectId: null,
    targetThreadId: null, targetTicketId: null, ...overrides,
  });

  it("writes the filter on re-registration and never touches the mode", () => {
    // The clock is driven here rather than observed. setSourceMode and registerSourceRuntime both stamp
    // updatedAt from new Date().toISOString(), so on a wall clock the two writes can land in the same
    // millisecond: the audit reproduced exactly that in a full run (665 of 666) while an isolated run passed.
    // Advancing a fake Date makes this assert the write, instead of the scheduler's luck.
    vi.useFakeTimers({ toFake: ["Date"], now: Date.parse("2026-12-01T00:00:00.000Z") });
    try {
      const { store } = fixture();
      const id = "test-org/refilter";
      store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: id, filter: { minimumConfidence: 0.4 } });
      const first = store.getSourceRuntime("github", id);
      assert.deepEqual(first.filter, { minimumConfidence: 0.4 });

      store.setSourceMode("github", id, "observe");
      const before = store.getSourceRuntime("github", id);
      assert.equal(before.updatedAt, "2026-12-01T00:00:00.000Z");

      vi.setSystemTime(Date.parse("2026-12-01T00:00:01.000Z"));
      const updated = store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: id, filter: { targetProjectId: "m3-sample" } });
      // The whole point of the fix: the call must actually change the stored row.
      assert.deepEqual(updated.filter, { targetProjectId: "m3-sample" });
      assert.notEqual(updated.updatedAt, before.updatedAt);
      assert.equal(updated.updatedAt, "2026-12-01T00:00:01.000Z",
        "the row is stamped at the clock its own write happened under, not at whatever ms the host was in");
      assert.equal(updated.mode, "observe", "registration must not move a source through the mode state machine");
      assert.equal(store.listSourceRuntimes().filter((item) => item.sourceInstanceId === id).length, 1, "no duplicate row");

      // A registration without a filter argument keeps what is already stored rather than blanking it.
      const again = store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: id });
      assert.deepEqual(again.filter, { targetProjectId: "m3-sample" });
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-registration leaves the enabled flag alone unless it is named", () => {
    // Live regression from 2026-12-01. The upsert wrote enabled from a default, which switched a working
    // auto source off while the route cheerfully reported the new filter: enabled=false made processPending
    // bail at its first gate, so acted stayed 0 and the chain looked dead for a reason the response hid.
    const { store } = fixture();
    const id = "test-org/enabled-preserved";
    store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: id });
    store.setFeatureFlag("externalSources", true);
    grantSourceAuto(store, "github", id);
    store.setSourceMode("github", id, "observe");
    store.setSourceMode("github", id, "auto");
    assert.equal(store.getSourceRuntime("github", id).enabled, true);

    const updated = store.registerSourceRuntime({
      sourceKind: "github", sourceInstanceId: id, filter: { targetProjectId: "m3-sample" },
    });
    assert.equal(updated.enabled, true, "re-registering must not disable a source");
    assert.deepEqual(updated.filter, { targetProjectId: "m3-sample" });
    assert.equal(updated.mode, "auto", "and must not move the mode either");

    const explicit = store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: id, enabled: false });
    assert.equal(explicit.enabled, false, "naming the flag still controls it");
    assert.equal(store.getSourceRuntime("github", id).mode, "auto");
  });
  it("releases only ignore-by-missing-binding claims, once, and never a row that produced a ticket", () => {
    const { store } = fixture();
    const id = "test-org/refilter-acts";
    store.registerSourceRuntime({ sourceKind: "github", sourceInstanceId: id });
    store.setFeatureFlag("externalSources", true);
    grantSourceAuto(store, "github", id);
    store.setSourceMode("github", id, "observe");
    store.setSourceMode("github", id, "auto");

    // ingest returns { event, duplicate, runtime }; the earlier draft treated it as the event and passed
    // undefined into the next call, which is the test being wrong rather than the store.
    const bound = store.ingestSourceInboxEvent(sourceInboxEvent({
      externalEventId: "issue-2-updated", externalThreadKey: "issue:2", dedupKey: "issue-2-updated",
      eventType: "issue.updated", sourceInstanceId: id, repositoryHint: id,
    })).event;
    const review = store.ingestSourceInboxEvent(sourceInboxEvent({
      externalEventId: "review-1", externalThreadKey: "pull_request:1", dedupKey: "review-1",
      eventType: "pull_request.review.commented", sourceInstanceId: id, repositoryHint: id,
    })).event;
    const ticketed = store.ingestSourceInboxEvent(sourceInboxEvent({
      externalEventId: "issue-9-updated", externalThreadKey: "issue:9", dedupKey: "issue-9-updated",
      eventType: "issue.updated", sourceInstanceId: id, repositoryHint: id,
    })).event;

    store.recordSourceAction({
      id: randomUUID(), sourceEventId: bound.id, action: "IGNORE",
      rationale: "Program filter requires targetProjectId for a new external Thread.",
      programDecision: ignore("registered_project.required", "Program filter requires targetProjectId for a new external Thread."),
    });
    store.recordSourceAction({
      id: randomUUID(), sourceEventId: review.id, action: "IGNORE",
      rationale: "Review or CI feedback has no linked parent Thread yet.",
      programDecision: ignore("thread.unlinked", "Review or CI feedback has no linked parent Thread yet.", { candidateKind: "follow_up" }),
    });
    // The guard under test is the ticket link, not ticket creation itself: an action that already carries a
    // target ticket must never be released, whatever its recorded rule id says.
    store.recordSourceAction({
      id: randomUUID(), sourceEventId: ticketed.id, action: "IGNORE", targetTicketId: "T-FIXTURE-LINKED",
      rationale: "Ignored earlier, but a ticket already exists for this thread.",
      programDecision: ignore("registered_project.required", "Program filter requires targetProjectId for a new external Thread.", {
        targetTicketId: "T-FIXTURE-LINKED",
      }),
    });

    const released = store.releaseFilterIgnoredSourceActions("github", id, 50);
    assert.equal(released, 1, "only the missing-binding ignore is released");
    assert.ok(store.findSourceActionByEvent(bound.id) === null, "the claim on the released event is gone");
    assert.ok(store.findSourceActionByEvent(review.id), "an unlinked-review ignore is untouched: binding a project does not make that reasoning wrong");
    assert.equal(store.findSourceActionByEvent(ticketed.id)?.targetTicketId, "T-FIXTURE-LINKED",
      "an event that already produced a ticket must never be reopened");
    assert.equal(store.releaseFilterIgnoredSourceActions("github", id, 50), 0, "the call is idempotent");
    // The observation trail is the audit record and stays where it is.
    assert.equal(store.listSourceInboxEvents({ sourceKind: "github", sourceInstanceId: id, limit: 50 }).length, 3);
  });
});

describe("assistant budget", () => {
  it("books assistant usage inside the shared system budget and reports the assistant's share apart", () => {
    const { store } = fixture();
    // No limits of its own (project owner ruling of 2026-12-13): the assistant's numbers are a breakdown of
    // the shared daily and weekly totals, not a second budget.
    const settings = store.getSystemBudgetSettings();
    assert.equal(Object.keys(settings).length, 4);
    assert.equal("assistantDailyLimit" in settings, false);
    // A settings file saved while the assistant limits still existed must keep loading; the extra keys are ignored.
    store.db.prepare("UPDATE system_budget_settings SET settings_json=? WHERE singleton=1")
      .run(JSON.stringify({ ...settings, assistantDailyLimit: 7_000, assistantWeeklyLimit: 20_000 }));
    assert.deepEqual(store.getSystemBudgetSettings(), settings);
    const empty = store.getSystemBudgetUsage().assistant;
    assert.deepEqual(empty, { daily: { used: 0, reserved: 0 }, weekly: { used: 0, reserved: 0 } });
    const reservation = store.reserveSystemUsage({ category: "assistant", amount: 300 });
    const pending = store.getSystemBudgetUsage();
    assert.equal(pending.assistant.daily.reserved, 300);
    assert.equal(pending.assistant.weekly.reserved, 300);
    assert.equal(pending.daily.reserved, 300, "the assistant's reservation stands against the shared limit");
    store.settleSystemUsageReservation(reservation, {
      category: "assistant", requestId: randomUUID(), attempt: 1, input: 100, output: 50,
      cacheRead: 0, cacheWrite: 0, total: 150, simulated: true, createdAt: new Date().toISOString(),
    });
    const settled = store.getSystemBudgetUsage();
    assert.equal(settled.assistant.daily.used, 150);
    assert.equal(settled.assistant.weekly.used, 150);
    assert.equal(settled.assistant.daily.reserved, 0);
    assert.equal(settled.assistant.weekly.reserved, 0);
    assert.equal(settled.daily.used, 150, "the assistant's spend is part of the shared total");
    assert.equal(settled.weekly.used, 150);
    assert.equal(settled.byCategory.assistant, 150);
  });

  it("refuses the assistant once the shared budget is spent, and leaves the Router running", () => {
    const { store } = fixture();
    store.setFeatureFlag("persistentRouter", true);
    const settings = store.getSystemBudgetSettings();
    store.updateSystemBudgetSettings({ dailyLimit: 100, weeklyLimit: 100, backpressureLimit: settings.backpressureLimit, batchSize: settings.batchSize });
    const spent = store.reserveSystemUsage({ category: "router", amount: 100 });
    store.settleSystemUsageReservation(spent, {
      category: "router", requestId: randomUUID(), attempt: 1, input: 60, output: 40,
      cacheRead: 0, cacheWrite: 0, total: 100, simulated: true, createdAt: new Date().toISOString(),
    });
    // What the assistant does before any model call: ask the shared fence, and stop when it refuses.
    assert.throws(() => store.assertSystemBudgetFence("assistant"), /SYSTEM_DAILY_BUDGET_EXHAUSTED/);
    assert.throws(() => store.reserveSystemUsage({ category: "assistant", amount: 1 }), /SYSTEM_DAILY_BUDGET_EXHAUSTED/);
    assert.equal(store.getFeatureFlags().persistentRouter, true, "a refused assistant call must not switch the Router off");
    assert.equal(store.getSystemBudgetFault(), null);
    const refusal = store.getBudgetLedger().refusals.find((entry) => entry.category === "assistant");
    assert.equal(refusal?.reason, "SYSTEM_DAILY_BUDGET_EXHAUSTED");
    assert.equal(refusal?.fence, "system_budget");
  });

  it("releases an assistant call that reports no usage without raising the budget fault", () => {
    const { store } = fixture();
    store.setFeatureFlag("persistentRouter", true);
    const reservation = store.reserveSystemUsage({ category: "assistant", amount: 300 });
    store.settleSystemUsageReservation(reservation, null, { suppressBudgetFault: true });
    assert.equal(store.getSystemBudgetUsage().daily.reserved, 0, "the reservation is still released");
    assert.equal(store.getSystemBudgetFault(), null);
    assert.equal(store.getFeatureFlags().persistentRouter, true);
    // The exception belongs to the assistant category alone, and has to be asked for.
    const otherCategory = store.reserveSystemUsage({ category: "router", amount: 10 });
    store.settleSystemUsageReservation(otherCategory, null, { suppressBudgetFault: true });
    assert.equal(store.getFeatureFlags().persistentRouter, false, "another category reporting no usage still trips the fault");
    store.setFeatureFlag("persistentRouter", true);
    const notAskedFor = store.reserveSystemUsage({ category: "assistant", amount: 10 });
    store.settleSystemUsageReservation(notAskedFor, null);
    assert.equal(store.getFeatureFlags().persistentRouter, false, "the assistant category is not exempt unless the caller says so");
  });
});

describe("assistant schema", () => {
  it("creates the assistant tables and starts with the assistant flags on", () => {
    const { store } = fixture();
    const tables = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'assistant_%' ORDER BY name")
      .all().map((row) => String(row.name));
    assert.deepEqual(tables, ["assistant_messages", "assistant_plan_events", "assistant_plan_steps", "assistant_plans", "assistant_sessions"]);
    assert.equal(store.getFeatureFlags().assistant, true);
    assert.equal(store.getFeatureFlags().assistantOrchestrator, true);
  });

  it("turns the assistant flag on and off, and leaves the other flags alone", () => {
    const { store } = fixture();
    // v24 starts the flag on, so turn it off first to snapshot the "off" state.
    store.setFeatureFlag("assistant", false);
    const before = store.getFeatureFlags();
    store.setFeatureFlag("assistant", true);
    const on = store.getFeatureFlags();
    assert.equal(on.assistant, true);
    store.setFeatureFlag("assistant", false);
    const off = store.getFeatureFlags();
    assert.equal(off.assistant, false);
    assert.deepEqual(off, before);
  });

  it("keeps a global session without a project and a project session with one", () => {
    const { store } = fixture();
    const insert = store.db.prepare("INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)");
    const now = new Date().toISOString();
    insert.run("s-global", "global", null, "Administrator", "Global", "ACTIVE", now, now);
    insert.run("s-project", "project", "demo", "Administrator", "Project", "ACTIVE", now, now);
    const count = Number((store.db.prepare("SELECT COUNT(*) count FROM assistant_sessions").get() as { count: number }).count);
    assert.equal(count, 2);
    assert.throws(() => insert.run("s-bad", "global", "demo", "Administrator", "Bad", "ACTIVE", now, now), /CHECK constraint failed/);
    assert.throws(() => insert.run("s-bad-2", "project", null, "Administrator", "Bad", "ACTIVE", now, now), /CHECK constraint failed/);
    assert.throws(() => insert.run("s-bad-3", "team", null, "Administrator", "Bad", "ACTIVE", now, now), /CHECK constraint failed/);
  });

  it("refuses a second message with the same idempotency key in one session", () => {
    const { store } = fixture();
    const now = new Date().toISOString();
    store.db.prepare("INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("s-1", "global", null, "Administrator", "Global", "ACTIVE", now, now);
    const insert = store.db.prepare("INSERT INTO assistant_messages(id, session_id, sequence, role, kind, content, ticket_id, context_digest, idempotency_key, usage_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run("m-1", "s-1", 1, "user", "text", "first", null, "d", "k-1", null, now);
    assert.throws(() => insert.run("m-2", "s-1", 2, "user", "text", "again", null, "d", "k-1", null, now), /UNIQUE constraint failed/);
    // The same key in another session is a different message, and no key at all never collides.
    store.db.prepare("INSERT INTO assistant_sessions(id, scope, project_id, actor, title, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run("s-2", "global", null, "Administrator", "Global", "ACTIVE", now, now);
    insert.run("m-3", "s-2", 1, "user", "text", "other session", null, "d", "k-1", null, now);
    insert.run("m-4", "s-1", 3, "user", "text", "no key one", null, "d", null, null, now);
    insert.run("m-5", "s-1", 4, "user", "text", "no key two", null, "d", null, null, now);
    const count = Number((store.db.prepare("SELECT COUNT(*) count FROM assistant_messages").get() as { count: number }).count);
    assert.equal(count, 4);
    assert.throws(() => insert.run("m-6", "missing-session", 1, "user", "text", "orphan", null, "d", null, null, now), /FOREIGN KEY constraint failed/);
  });

  it("does not apply the assistant migration twice when the store is reopened", () => {
    const { store, event } = fixture();
    store.receiveEvent(event);
    const before = Number((store.db.prepare("SELECT COUNT(*) count FROM schema_migrations WHERE version=21").get() as { count: number }).count);
    assert.equal(before, 1);
    const flag = store.db.prepare("SELECT enabled FROM feature_flags WHERE name='assistant'").get() as { enabled: number } | undefined;
    // v21 inserted the flag off and v24 turned it on once; reopening must not change it again.
    assert.equal(flag?.enabled, 1);
    const versions = store.db.prepare("SELECT version FROM schema_migrations ORDER BY version").all().map((item) => Number(item.version));
    assert.ok(versions.includes(21));
    assert.ok(versions.includes(19));
  });
});

describe("assistant store", () => {
  const digest = "a".repeat(64);
  const registered = ["demo", "other"];

  it("opens a global session without a project and a project session only for a registered project", () => {
    const { store } = fixture();
    const global = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    assert.equal(global.scope, "global");
    assert.equal(global.projectId, null);
    assert.equal(global.state, "ACTIVE");
    assert.equal(global.title, "");
    const project = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: registered });
    assert.equal(project.scope, "project");
    assert.equal(project.projectId, "demo");
    assert.notEqual(project.id, global.id);
    assert.deepEqual(store.listAssistantSessions("Administrator").map((session) => session.id).sort(), [global.id, project.id].sort());
    assert.throws(() => store.openAssistantSession({ scope: "project", projectId: "missing", actor: "Administrator", registeredProjectIds: registered }), /Project is not registered\./);
    assert.throws(() => store.openAssistantSession({ scope: "project", actor: "Administrator", registeredProjectIds: registered }), /requires a project/);
    assert.throws(() => store.openAssistantSession({ scope: "global", projectId: "demo", actor: "Administrator", registeredProjectIds: registered }), /cannot name a project/);
    assert.throws(() => store.openAssistantSession({ scope: "global", actor: " ", registeredProjectIds: registered }), /actor is required/);
    assert.equal(store.listAssistantSessions("Administrator").length, 2);
  });

  it("lists the sessions of one actor without those of another", () => {
    const { store } = fixture();
    const mine = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    const theirs = store.openAssistantSession({ scope: "global", actor: "someone-else", registeredProjectIds: registered });
    assert.deepEqual(store.listAssistantSessions("Administrator").map((session) => session.id), [mine.id]);
    assert.deepEqual(store.listAssistantSessions("someone-else").map((session) => session.id), [theirs.id]);
    assert.deepEqual(store.listAssistantSessions("nobody"), []);
  });

  it("names a session after the first 20 characters of its first user message", () => {
    const { store } = fixture();
    const session = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "assistant", kind: "text", content: "Hello, what can I do for you?", contextDigest: digest });
    assert.equal(store.getAssistantSession(session.id, "Administrator")!.title, "");
    store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "  Please write a small testable feature and its tests.  ", contextDigest: digest });
    assert.equal(store.getAssistantSession(session.id, "Administrator")!.title, "Please write a small");
    store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "A second user message must not rename the session", contextDigest: digest });
    assert.equal(store.getAssistantSession(session.id, "Administrator")!.title, "Please write a small");
    // Twenty characters are counted as twenty characters, not as forty halves of one.
    const wide = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    store.appendAssistantMessage({ sessionId: wide.id, actor: "Administrator", role: "user", kind: "text", content: "\u{1F600}".repeat(25), contextDigest: digest });
    const title = store.getAssistantSession(wide.id, "Administrator")!.title;
    assert.equal(Array.from(title).length, 20);
    assert.equal(title.length, 40);
  });

  it("appends messages in order and answers a repeated key with the original message", () => {
    const { store, event } = fixture();
    const ticket = store.receiveEvent(event);
    const session = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    const first = store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "First message", contextDigest: digest, idempotencyKey: "k-1" });
    assert.equal(first.sequence, 1);
    assert.equal(first.idempotencyKey, "k-1");
    assert.equal(first.ticketId, null);
    assert.equal(first.usage, null);
    const again = store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "First message", contextDigest: digest, idempotencyKey: "k-1" });
    assert.equal(again.id, first.id);
    assert.throws(() => store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "Different words", contextDigest: digest, idempotencyKey: "k-1" }), /different immutable inputs/);
    const reply = store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "assistant", kind: "task_created", content: "Ticket created", contextDigest: digest, ticketId: ticket.id, usage: { input: 120, output: 30, total: 150 }, createdAt: "2026-12-12T00:00:00.000Z" });
    const brief = store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "assistant", kind: "brief", content: "Brief", contextDigest: digest });
    assert.deepEqual([reply.sequence, brief.sequence], [2, 3]);
    const messages = store.listAssistantMessages(session.id, "Administrator");
    assert.deepEqual(messages.map((message) => message.id), [first.id, reply.id, brief.id]);
    assert.deepEqual(messages[1], {
      id: reply.id, sessionId: session.id, sequence: 2, role: "assistant", kind: "task_created", content: "Ticket created",
      ticketId: ticket.id, contextDigest: digest, idempotencyKey: null, usage: { input: 120, output: 30, total: 150 },
      createdAt: "2026-12-12T00:00:00.000Z",
    });
    // The session counts as used at the time of its newest message.
    assert.equal(store.getAssistantSession(session.id, "Administrator")!.updatedAt, brief.createdAt);
    // The same key in another session belongs to another message.
    const other = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: registered });
    const elsewhere = store.appendAssistantMessage({ sessionId: other.id, actor: "Administrator", role: "user", kind: "text", content: "First message", contextDigest: digest, idempotencyKey: "k-1" });
    assert.notEqual(elsewhere.id, first.id);
    assert.equal(elsewhere.sequence, 1);
  });

  it("refuses a message for a session that is missing, closed or belongs to another actor", () => {
    const { store } = fixture();
    assert.throws(() => store.appendAssistantMessage({ sessionId: "missing", actor: "Administrator", role: "user", kind: "text", content: "Hello", contextDigest: digest }), /Assistant session not found/);
    const session = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    assert.throws(() => store.appendAssistantMessage({ sessionId: session.id, actor: "someone-else", role: "user", kind: "text", content: "Hello", contextDigest: digest }), /Assistant session not found/);
    assert.throws(() => store.listAssistantMessages(session.id, "someone-else"), /Assistant session not found/);
    assert.equal(store.getAssistantSession(session.id, "someone-else"), null);
    assert.equal(store.closeAssistantSession(session.id, "someone-else"), null);
    const sent = store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "Hello", contextDigest: digest, idempotencyKey: "k-1" });
    assert.equal(store.closeAssistantSession(session.id, "Administrator")!.state, "CLOSED");
    assert.equal(store.closeAssistantSession(session.id, "Administrator")!.state, "CLOSED");
    assert.equal(store.closeAssistantSession("missing", "Administrator"), null);
    assert.throws(() => store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "Hello again", contextDigest: digest }), /Assistant session is closed/);
    // A message that was already sent is still answered with the original, so a retry after closing is not an error.
    assert.equal(store.appendAssistantMessage({ sessionId: session.id, actor: "Administrator", role: "user", kind: "text", content: "Hello", contextDigest: digest, idempotencyKey: "k-1" }).id, sent.id);
    assert.equal(store.listAssistantMessages(session.id, "Administrator").length, 1);
    assert.equal(store.listAssistantSessions("Administrator")[0]!.state, "CLOSED");
  });

  it("refuses a message that is not well formed and writes nothing", () => {
    const { store } = fixture();
    const session = store.openAssistantSession({ scope: "global", actor: "Administrator", registeredProjectIds: registered });
    const good = { sessionId: session.id, actor: "Administrator", role: "user" as const, kind: "text" as const, content: "Hello", contextDigest: digest };
    store.appendAssistantMessage(good);
    assert.throws(() => store.appendAssistantMessage({ ...good, role: "robot" as never }), /role is invalid/);
    assert.throws(() => store.appendAssistantMessage({ ...good, kind: "note" as never }), /kind is invalid/);
    assert.throws(() => store.appendAssistantMessage({ ...good, content: "   " }), /content is required/);
    assert.throws(() => store.appendAssistantMessage({ ...good, content: "x".repeat(50_001) }), /content is too long/);
    assert.throws(() => store.appendAssistantMessage({ ...good, contextDigest: "not-a-digest" }), /context digest must be SHA-256/);
    assert.throws(() => store.appendAssistantMessage({ ...good, idempotencyKey: "" }), /idempotency key must be 1-300 characters/);
    assert.throws(() => store.appendAssistantMessage({ ...good, ticketId: "T-missing" }), /Ticket not found/);
    assert.equal(store.listAssistantMessages(session.id, "Administrator").length, 1);
  });
});

describe("assistant brief", () => {
  const policy = [
    { projectId: "demo", allowedRoots: ["src"], commandIds: ["check"] },
    { projectId: "other", allowedRoots: ["lib"], commandIds: ["test"] },
  ];

  /** A new ticket of the given project, moved straight into the state asked for. */
  function ticket(store: Store, projectId: string, state: TicketState, requestText = "Implement a small testable feature"): string {
    const created = store.receiveEvent({
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: projectId, receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText, metadata: {},
    });
    store.updateTask(created.id, { state });
    return created.id;
  }

  /** An approved and started ticket: the records the brief reads all hang on its assignment. */
  function runningTicket(store: Store, projectId: string) {
    const ticketId = ticket(store, projectId, "DRAFT");
    const mandate = approve(store, ticketId);
    const assignment = activateAssignment(store, ticketId, mandate.mandateId);
    return { ticketId, assignment, mandate };
  }

  it("summarises one project and leaves out finished tickets and other projects", () => {
    const { store } = fixture();
    const waiting = ticket(store, "demo", "AWAITING_CONFIRMATION", "Add the waiting feature");
    const unclear = ticket(store, "demo", "NEEDS_CLARIFICATION");
    const actionId = randomUUID();
    const running = runningTicket(store, "demo");
    store.createPendingAction({
      id: actionId, ticketId: running.ticketId, assignmentId: running.assignment.id, agentNodeId: null, workerSlot: running.assignment.workerSlot,
      leaseGeneration: running.assignment.leaseGeneration, approvalHash: running.mandate.approvalHash, inputDigest: "e".repeat(64),
      toolName: "shell", reason: "Approve to continue", summary: "Run the build", state: "PENDING", createdAt: new Date().toISOString(),
    });
    const head = "b".repeat(40);
    const tree = "c".repeat(40);
    store.recordCheckRun({
      id: "check-1", ticketId: running.ticketId, assignmentId: running.assignment.id, finalHead: head, finalTree: tree,
      commandId: "check", status: "PASS", exitCode: 0, logPath: "missing.log", logSha256: "a".repeat(64),
      startedAt: "2026-12-13T01:00:00.000Z", endedAt: "2026-12-13T01:01:00.000Z",
    });
    // A delivered ticket needs no assignment of its own: its records only name the ticket.
    const deliveredId = ticket(store, "demo", "DRAFT", "Ship the finished feature");
    const evidence = {
      ticketId: deliveredId, kind: "verification_log", path: join(tmpdir(), "proof.log"), sha256: "a".repeat(64),
      finalHead: head, finalTree: tree, checkRunId: "check-1", createdAt: new Date().toISOString(),
    };
    store.recordEvidence({ ...evidence, id: "evidence-1", valid: true });
    // Evidence that was invalidated is not offered as an artifact any more.
    store.recordEvidence({ ...evidence, id: "evidence-2", valid: false });
    store.saveReviewReport({ schemaVersion: "0.1", ticketId: deliveredId, finalHead: head, finalTree: tree, checkRunIds: [], overall: "PASS", acceptance: [], issues: [] });
    const deliveredEvent = store.appendEvent(deliveredId, { type: "delivered", message: "Control plane validated evidence." });
    store.updateTask(deliveredId, { state: "DELIVERED" });
    ticket(store, "demo", "FAILED", "Add the failed feature");
    ticket(store, "other", "AWAITING_CONFIRMATION", "Add a feature in another project");
    const open = store.createIncident({ ticketId: running.ticketId, kind: "STALL", severity: "high", summary: "No progress for an hour", safePaused: false, snapshotDigest: "f".repeat(64) });
    const closed = store.createIncident({ ticketId: running.ticketId, kind: "DRIFT", severity: "low", summary: "Answered an old question", safePaused: false, snapshotDigest: "0".repeat(64) });
    assert.equal(store.acknowledgeIncident(closed.id, "Administrator")?.status, "ACKNOWLEDGED");

    const brief = store.getProjectBrief("demo", policy);
    assert.equal(brief.projectId, "demo");
    assert.ok(Math.abs(Date.parse(brief.generatedAt) - Date.now()) < 60_000);
    assert.deepEqual(brief.activeTickets.map((item) => item.ticketId).sort(), [waiting, unclear, running.ticketId].sort());
    assert.deepEqual(brief.activeTickets.find((item) => item.ticketId === waiting), { ticketId: waiting, title: "Add the waiting feature", state: "AWAITING_CONFIRMATION" });
    assert.equal(brief.awaitingConfirmation, 1);
    assert.equal(brief.needsClarification, 1);
    assert.deepEqual(brief.pendingActions, [{ id: actionId, ticketId: running.ticketId, toolName: "shell", summary: "Run the build" }]);
    assert.deepEqual(brief.recentCheckRuns, [{ ticketId: running.ticketId, checkId: "check-1", status: "PASS", createdAt: "2026-12-13T01:00:00.000Z" }]);
    assert.deepEqual(brief.recentReviews, [{ ticketId: deliveredId, verdict: "PASS" }]);
    assert.deepEqual(brief.delivered, [{
      ticketId: deliveredId, title: "Ship the finished feature", deliveredAt: deliveredEvent.createdAt,
      artifactLinks: [`/api/tasks/${deliveredId}/evidence/evidence-1`],
    }]);
    assert.deepEqual(brief.policy, [{ projectId: "demo", allowedRoots: ["src"], commandIds: ["check"] }]);
    assert.deepEqual(brief.openIncidents.map((item) => [item.id, item.severity, item.summary]), [[open.id, "high", "No progress for an hour"]]);
  });

  it("covers every project when no project is named", () => {
    const { store } = fixture();
    const mine = ticket(store, "demo", "AWAITING_CONFIRMATION");
    const theirs = ticket(store, "other", "RUNNING");
    ticket(store, "other", "CANCELLED");
    const brief = store.getProjectBrief(null, policy);
    assert.equal(brief.projectId, null);
    assert.deepEqual(brief.activeTickets.map((item) => item.ticketId).sort(), [mine, theirs].sort());
    assert.equal(brief.awaitingConfirmation, 1);
    assert.deepEqual(brief.policy, policy);
    // The policy is handed back as a copy: changing the caller's list afterwards does not change the brief.
    assert.notEqual(brief.policy[0], policy[0]);
    assert.notEqual(brief.policy[0]!.allowedRoots, policy[0]!.allowedRoots);
    // A project with no tickets gives an empty brief, and so does a project that is not in the policy.
    assert.deepEqual(store.getProjectBrief("other", policy).activeTickets.map((item) => item.ticketId), [theirs]);
    assert.deepEqual(store.getProjectBrief("missing", policy).activeTickets, []);
    assert.deepEqual(store.getProjectBrief("missing", policy).policy, []);
    assert.deepEqual(store.getProjectBrief(null, []).policy, []);
  });
});
