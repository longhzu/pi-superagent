// Gate S24, step 3 regressions: one terminal adjudication per AgentNode, a verified late report advances
// the Ticket through the normal finalization channel, and resume cannot re-queue a tree that already merged.
// Everything here runs against stub workers, brokers and delivery: no model is called, no real upstream.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, type AgentReport, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import type { SuperAgentConfig } from "../config.js";
import type { ModelBroker } from "../broker/model-broker.js";
import type { DeliveryService } from "../delivery/delivery-service.js";
import { Store } from "../store/store.js";
import type { WorkerControl } from "../worker/worker-client.js";
import type { WorkspaceManager } from "../workspace/workspace-manager.js";
import { Scheduler } from "./scheduler.js";

interface Harness {
  store: Store;
  scheduler: Scheduler;
  ticketId: string;
  mandate: ReturnType<typeof createMandate>;
  assignmentId: string;
  begun: string[];
}

function harness(options: { beginFails?: boolean } = {}): Harness {
  const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-s24-")), "control.db"));
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Recover a finished tree after restart", metadata: {},
  };
  const ticket = store.receiveEvent(event);
  const proposal = {
    goal: event.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: ["check"],
    acceptance: [{ id: "A1", text: "Check passes", required: true }], risks: [], ambiguities: [], steps: ["Edit", "Check"],
  };
  store.saveProposal(ticket.id, proposal);
  const contract: TaskContract = {
    schemaVersion: "0.1", ticketId: ticket.id, projectId: "demo", goal: proposal.goal, audience: "Operators",
    includedScope: ["src"], excludedScope: [], allowedRoots: ["src"],
    commands: [{ id: "check", label: "Check", executable: "node", args: ["--test"], timeoutMs: 30_000 }],
    acceptance: proposal.acceptance, baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200_000, roleReservations: { Router: 20_000, Worker: 150_000, Reviewer: 30_000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
  store.saveContractAndQueue(mandate);
  const assignment = store.createAssignment(ticket.id, mandate.mandateId);
  store.updateAssignment(assignment.id, { workspaceDigest: "d".repeat(64) });
  store.updateTask(ticket.id, { workspacePath: path.join(tmpdir(), ticket.id, "workspace") });
  const begun: string[] = [];
  const delivery = {
    auditDelivered: async () => {},
    begin: async (ticketId: string) => {
      if (options.beginFails) throw new Error("verification commands failed");
      begun.push(ticketId);
      // DeliveryService.begin is what actually moves a Ticket to VERIFYING; the stub mirrors that so the
      // assertions are about the scheduler handing over, not about the stub.
      store.updateTask(ticketId, { state: "VERIFYING" });
    },
    complete: async () => {},
  } as unknown as DeliveryService;
  const scheduler = new Scheduler(
    { projects: [] } as unknown as SuperAgentConfig,
    store,
    { stop: async () => ({ acknowledged: true }), status: async () => ({ state: "RUNNING" }) } as unknown as WorkerControl,
    { revokeTicket: () => {} } as unknown as ModelBroker,
    {} as WorkspaceManager,
    delivery,
  );
  return { store, scheduler, ticketId: ticket.id, mandate, assignmentId: assignment.id, begun };
}

function interruptedTree(h: Harness, rootState: "COMPLETED" | "FAILED", merge: boolean): string {
  const root = h.store.createAgentNode({
    ticketId: h.ticketId, parentAgentId: null, parentAssignmentId: h.assignmentId, workerSlot: "worker-1",
    mode: "write", depth: 0, leaseGeneration: 1, goal: h.mandate.contract.goal, allowedRoots: h.mandate.contract.allowedRoots,
  });
  // The bindings a verified report has to match. Without these the Store's own checks reject the report,
  // which is the behaviour condition 1 asks for - so they are set deliberately rather than worked around.
  h.store.updateAgentNode(root.id, {
    state: "RUNNING",
    workspacePath: path.join(tmpdir(), h.ticketId, "workspace"),
    workspaceDigest: "e".repeat(64),
    baselineHead: h.mandate.contract.baseCommit,
    sessionPath: path.join(tmpdir(), h.ticketId, "session.jsonl"),
    sessionCursor: "42",
  });
  h.store.updateTask(h.ticketId, { state: "RUNNING", activeAssignmentId: h.assignmentId });
  // The crash path: the node is interrupted and the Ticket loses its assignment pointer.
  h.store.interruptActive();
  if (rootState === "COMPLETED") {
    const node = h.store.getAgentNode(root.id);
    const report = {
      schemaVersion: "0.1", agentNodeId: node.id, parentAgentId: null, ticketId: node.ticketId,
      assignmentId: node.parentAssignmentId, executor: node.executor, profileId: node.profileId,
      sessionPath: node.sessionPath, sessionCursor: node.sessionCursor, baselineHead: node.baselineHead,
      workspaceDigest: node.workspaceDigest ?? "", mode: node.mode, goal: node.goal,
      summary: "Work finished before the crash.", evidence: [], failures: [], questions: [], recommendations: [],
      // usage has to equal the node's recorded accounting, which is an object of totals, not a list.
      changedFiles: ["src/a.ts"], usage: h.store.getAgentNodeUsage(h.ticketId, node.id), createdAt: new Date().toISOString(),
      ...(merge ? { merge: {
        baselineDigest: "a".repeat(64), childWorkspaceDigest: "b".repeat(64), parentBeforeDigest: "c".repeat(64),
        parentAfterDigest: node.workspaceDigest ?? "d".repeat(64), changedFiles: ["src/a.ts"], deletedFiles: [],
      } } : {}),
    } as unknown as AgentReport;
    h.store.completeAgentNode(node.id, report, "late_verified_report_after_restart");
  } else {
    h.store.failAgentNode(root.id, "stopped without replay", "restart_sweep_still_running");
  }
  return root.id;
}

function completedWithoutRecoverableAssignment(h: Harness): string {
  const root = h.store.createAgentNode({
    ticketId: h.ticketId, parentAgentId: null, parentAssignmentId: h.assignmentId, workerSlot: "worker-1",
    mode: "read_only", depth: 0, leaseGeneration: 1, goal: h.mandate.contract.goal, allowedRoots: h.mandate.contract.allowedRoots,
  });
  h.store.updateAgentNode(root.id, {
    state: "RUNNING", workspaceDigest: "e".repeat(64), baselineHead: h.mandate.contract.baseCommit,
    sessionPath: path.join(tmpdir(), h.ticketId, "session.jsonl"), sessionCursor: "42",
  });
  h.store.updateTask(h.ticketId, { state: "RUNNING", activeAssignmentId: h.assignmentId });
  h.store.interruptActive();
  const node = h.store.getAgentNode(root.id);
  h.store.completeAgentNode(node.id, {
    schemaVersion: "0.1", agentNodeId: node.id, parentAgentId: null, ticketId: node.ticketId,
    assignmentId: node.parentAssignmentId, executor: node.executor, profileId: node.profileId,
    sessionPath: node.sessionPath, sessionCursor: node.sessionCursor, baselineHead: node.baselineHead,
    workspaceDigest: node.workspaceDigest ?? "", mode: node.mode, goal: node.goal,
    summary: "Finished, but the assignment lost its digest.", evidence: [], failures: [], questions: [],
    recommendations: [], changedFiles: [], usage: h.store.getAgentNodeUsage(h.ticketId, node.id),
    createdAt: new Date().toISOString(),
  } as unknown as AgentReport, "late_verified_report_after_restart");
  h.store.db.prepare("UPDATE assignments SET workspace_digest = NULL WHERE id=?").run(h.assignmentId);
  // interruptActive() already left the Ticket INTERRUPTED with no active assignment; nothing to re-set.
  return root.id;
}

describe("one terminal adjudication per AgentNode", () => {
  it("records who decided and refuses to rewrite the verdict", () => {
    const h = harness();
    const rootId = interruptedTree(h, "COMPLETED", true);
    const node = h.store.getAgentNode(rootId);
    assert.equal(node.state, "COMPLETED");
    assert.equal(node.adjudicationBasis, "late_verified_report_after_restart");
    assert.notEqual(node.adjudicatedAt, null);

    // The restart sweep now believes the node is still running and tries to fail it. It must not win.
    h.store.failAgentNode(rootId, "Interrupted AgentNode was still running", "restart_sweep_still_running");
    const after = h.store.getAgentNode(rootId);
    assert.equal(after.state, "COMPLETED", "a second decision may not overwrite the first");
    assert.equal(after.adjudicationBasis, "late_verified_report_after_restart", "the basis stays the one that decided");
    const ignored = h.store.listEvents(h.ticketId).filter((event) => event.type === "agent_terminal_adjudication_ignored");
    assert.equal(ignored.length, 1, "the refused decision is recorded rather than silently dropped");
    assert.equal(ignored[0]?.data?.attemptedBasis, "restart_sweep_still_running");
  });

  it("leaves a pre-migration terminal row without an invented basis", () => {
    const h = harness();
    const root = h.store.createAgentNode({
      ticketId: h.ticketId, parentAgentId: null, parentAssignmentId: h.assignmentId, workerSlot: "worker-1",
      mode: "read_only", depth: 0, leaseGeneration: 1, goal: h.mandate.contract.goal, allowedRoots: h.mandate.contract.allowedRoots,
    });
    h.store.updateAgentNode(root.id, { state: "RUNNING" });
    h.store.db.prepare("UPDATE agent_nodes SET state='FAILED', adjudicated_at=NULL, adjudication_basis=NULL WHERE id=?").run(root.id);
    const legacy = h.store.getAgentNode(root.id);
    assert.equal(legacy.state, "FAILED");
    assert.equal(legacy.adjudicatedAt ?? null, null);
    // A late attempt against a row whose basis was never recorded is still refused, and says so.
    assert.throws(() => h.store.completeAgentNode(root.id, {} as unknown as AgentReport), /AGENT_REPORT_TERMINAL/);
  });

  it("will not adjudicate COMPLETED without a basis", () => {
    const h = harness();
    const root = h.store.createAgentNode({
      ticketId: h.ticketId, parentAgentId: null, parentAssignmentId: h.assignmentId, workerSlot: "worker-1",
      mode: "read_only", depth: 0, leaseGeneration: 1, goal: h.mandate.contract.goal, allowedRoots: h.mandate.contract.allowedRoots,
    });
    h.store.updateAgentNode(root.id, { state: "RUNNING" });
    assert.throws(() => h.store.failAgentNode(root.id, "x", "   "), /non-empty basis/);
    assert.equal(h.store.getAgentNode(root.id).state, "RUNNING", "a refused adjudication changed nothing");
  });
});

describe("a verified late report advances the Ticket", () => {
  it("hands finalization to the existing delivery channel instead of leaving the pair contradictory", async () => {
    const h = harness();
    const rootId = interruptedTree(h, "COMPLETED", true);
    assert.equal(h.store.getTask(h.ticketId).state, "INTERRUPTED");
    const advanced = await h.scheduler.finalizeAdjudicatedRoot(h.ticketId, h.store.getTask(h.ticketId).activeAssignmentId);
    assert.equal(advanced, h.assignmentId);
    assert.deepEqual(h.begun, [h.ticketId], "delivery.begin is the only channel that may set VERIFYING");
    assert.equal(h.store.getTask(h.ticketId).state, "VERIFYING");
    const started = h.store.listEvents(h.ticketId).filter((event) => event.type === "late_report_finalization_started");
    assert.equal(started.length, 1);
    assert.equal(started[0]?.data?.agentNodeId, rootId);
    assert.equal(started[0]?.data?.adjudicationBasis, "late_verified_report_after_restart");
  });

  it("does not advance when the root failed, and does not touch the tree", async () => {
    const h = harness();
    interruptedTree(h, "FAILED", false);
    assert.equal(await h.scheduler.finalizeAdjudicatedRoot(h.ticketId, null), null);
    assert.equal(h.begun.length, 0);
    assert.equal(h.store.getTask(h.ticketId).state, "INTERRUPTED");
  });

  it("defers rather than invents an assignment when none can be recovered", async () => {
    const h = harness();
    // The root really completed and really holds a bound report; only the recoverable assignment is gone.
    completedWithoutRecoverableAssignment(h);
    assert.equal(await h.scheduler.finalizeAdjudicatedRoot(h.ticketId, null), null);
    assert.equal(h.begun.length, 0);
    const deferred = h.store.listEvents(h.ticketId).filter((event) => event.type === "finalization_deferred_no_assignment");
    assert.equal(deferred.length, 1, "the refusal to guess is itself recorded");
    assert.equal(h.store.getTask(h.ticketId).state, "INTERRUPTED", "deferring must not move the Ticket anywhere");
  });

  it("is reached from the startup sweep, which is the only place INTERRUPTED tickets are looked at", async () => {
    const h = harness();
    interruptedTree(h, "COMPLETED", true);
    const outcomes = await h.scheduler.advanceInterruptedAfterRecovery();
    assert.deepEqual(outcomes, [{ ticketId: h.ticketId, advanced: true }]);
    assert.equal(h.store.getTask(h.ticketId).state, "VERIFYING");
  });
});

describe("resume cannot re-queue a merged tree", () => {
  it("finalizes instead of creating a second Assignment", async () => {
    const h = harness();
    interruptedTree(h, "COMPLETED", true);
    const assignmentsBefore = h.store.db.prepare("SELECT COUNT(*) AS n FROM assignments").get() as { n: number };
    await h.scheduler.resume(h.ticketId);
    const assignmentsAfter = h.store.db.prepare("SELECT COUNT(*) AS n FROM assignments").get() as { n: number };
    assert.equal(assignmentsAfter.n, assignmentsBefore.n, "resume must not dispatch over an already merged tree");
    assert.equal(h.store.getTask(h.ticketId).state, "VERIFYING");
    assert.deepEqual(h.begun, [h.ticketId]);
  });

  it("refuses outright when the tree merged but the root did not complete", async () => {
    const h = harness();
    const rootId = interruptedTree(h, "COMPLETED", true);
    // The report stays: it is the merge record inside it that makes a second dispatch dangerous. Clearing it
    // would have tested nothing, because the guard could no longer see that anything had merged.
    h.store.db.prepare("UPDATE agent_nodes SET state='FAILED' WHERE id=?").run(rootId);
    await assert.rejects(() => h.scheduler.resume(h.ticketId), /RESUME_REFUSED/);
    assert.equal(h.begun.length, 0);
    assert.equal(h.store.getTask(h.ticketId).state, "INTERRUPTED", "a refusal changes no state");
  });

  it("still resumes normally when nothing was merged", async () => {
    const h = harness();
    const root = h.store.createAgentNode({
      ticketId: h.ticketId, parentAgentId: null, parentAssignmentId: h.assignmentId, workerSlot: "worker-1",
      mode: "read_only", depth: 0, leaseGeneration: 1, goal: h.mandate.contract.goal, allowedRoots: h.mandate.contract.allowedRoots,
    });
    h.store.updateAgentNode(root.id, { state: "RUNNING" });
    h.store.updateTask(h.ticketId, { state: "RUNNING", activeAssignmentId: h.assignmentId });
    h.store.interruptActive();
    assert.equal(h.store.hasMergedAgentChanges(h.ticketId), false);
    await h.scheduler.resume(h.ticketId);
    assert.equal(h.store.getTask(h.ticketId).state, "QUEUED");
  });

  it("reports the failure of finalization instead of pretending the Ticket advanced", async () => {
    const h = harness({ beginFails: true });
    interruptedTree(h, "COMPLETED", true);
    await assert.rejects(() => h.scheduler.resume(h.ticketId));
    assert.notEqual(h.store.getTask(h.ticketId).state, "VERIFYING", "a failed finalization is not a success");
  });
});
