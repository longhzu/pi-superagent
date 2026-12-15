import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { createMandate, type SourceEvent, type TaskContract } from "@superagent/contracts";
import { describe, it } from "vitest";
import type { SuperAgentConfig } from "../config.js";
import { loadConfig } from "../config.js";
import type { ModelBroker } from "../broker/model-broker.js";
import type { DeliveryService } from "../delivery/delivery-service.js";
import { Store } from "../store/store.js";
import { WorkerPredispatchError, type WorkerControl } from "../worker/worker-client.js";
import { WorkspaceManager } from "../workspace/workspace-manager.js";
import { Scheduler } from "./scheduler.js";
import type { SharedMemoryLike } from "../memory/shared-memory.js";

function fixture(stop: (input: { assignmentId: string }) => Promise<{ acknowledged: true }>) {
  const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-scheduler-")), "control.db"));
  const event: SourceEvent = {
    id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement a recoverable scoped feature", metadata: {},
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
    commands: [{ id: "check", label: "Check", executable: "node", args: ["--test"], timeoutMs: 30000 }],
    acceptance: proposal.acceptance, baseCommit: "a".repeat(40), policyVersion: "v1",
    budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
    model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
  };
  const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() + randomUUID() });
  store.saveContractForRepair(mandate);
  store.updateTask(ticket.id, { state: "QUEUED" });
  const previous = store.createAssignment(ticket.id, mandate.mandateId);
  store.updateAssignment(previous.id, { workspaceDigest: "d".repeat(64) });
  store.updateTask(ticket.id, { workspacePath: `C:\\work\\${ticket.id}\\workspace` });
  store.updateAssignment(previous.id, { state: "INTERRUPTED" });
  store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: null });
  store.updateTask(ticket.id, { state: "QUEUED" });
  const failedRecovery = store.createAssignment(ticket.id, mandate.mandateId);
  store.updateAssignment(failedRecovery.id, { state: "INTERRUPTED" });
  store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: null });
  const worker = { stop } as unknown as WorkerControl;
  const broker = { revokeTicket: () => {} } as unknown as ModelBroker;
  const scheduler = new Scheduler(
    { projects: [] } as unknown as SuperAgentConfig,
    store,
    worker,
    broker,
      { workerPathFor: (id: string) => path.join(tmpdir(), "superagent-ws-", id, "workspace") } as unknown as WorkspaceManager,
    { auditDelivered: async () => {} } as unknown as DeliveryService,
  );
  return { scheduler, store, ticket, mandate, previous, failedRecovery };
}

describe("scheduler recovery", () => {
  it("closes an interrupted Ticket whose root was already adjudicated FAILED", async () => {
    // The limbo S24 exposed in a real crash: the root ended FAILED, nothing was left to reconcile, and the
    // Ticket stayed INTERRUPTED forever, which reads as "still workable" to every consumer of that state.
    const revocations: string[] = [];
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      const root = store.createAgentNode({
        ticketId: ticket.id, parentAgentId: null, parentAssignmentId: previous.id,
        workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: previous.leaseGeneration,
        goal: mandate.contract.goal, allowedRoots: mandate.contract.allowedRoots,
      });
      store.failAgentNode(root.id, "Worker session died with the plane.", "worker_failed");
      // The state S24 actually produced: an interrupted Ticket over a terminal root with no live node.
      store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: previous.id });
      assert.equal(store.listActiveAgentNodes(ticket.id).length, 0);

      const worker = { stop: async () => ({ acknowledged: true }) } as unknown as WorkerControl;
      const broker = { revokeTicket: (id: string) => { revocations.push(id); } } as unknown as ModelBroker;
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store, worker, broker, {} as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );

      const outcomes = await scheduler.advanceInterruptedAfterRecovery();
      assert.equal(outcomes.find((entry) => entry.ticketId === ticket.id)?.advanced, true);
      assert.equal(store.getTask(ticket.id).state, "FAILED");
      assert.match(store.getTask(ticket.id).failureReason ?? "", /worker_failed/);
      assert.equal(store.getTask(ticket.id).activeAssignmentId, null);
      assert.ok(revocations.includes(ticket.id), "the Ticket's model leases must be revoked when it is closed");
      assert.ok(store.listEvents(ticket.id).some((entry) => entry.type === "interruption_closed_failed"));
    } finally {
      store.close();
    }
  });

  it("still closes a non-infrastructure FAILED root as before", async () => {
    const revocations: string[] = [];
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      const root = store.createAgentNode({
        ticketId: ticket.id, parentAgentId: null, parentAssignmentId: previous.id,
        workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: previous.leaseGeneration,
        goal: mandate.contract.goal, allowedRoots: mandate.contract.allowedRoots,
      });
      store.failAgentNode(root.id, "Worker session died with the plane.", "worker_failed");
      store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: previous.id });
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        { stop: async () => ({ acknowledged: true }) } as unknown as WorkerControl,
        { revokeTicket: (id: string) => { revocations.push(id); } } as unknown as ModelBroker,
        {} as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );
      const outcomes = await scheduler.advanceInterruptedAfterRecovery();
      assert.equal(outcomes.find((entry) => entry.ticketId === ticket.id)?.advanced, true);
      assert.equal(store.getTask(ticket.id).state, "FAILED",
        "real execution failures still close the Ticket as FAILED");
      assert.ok(store.listEvents(ticket.id).some((entry) => entry.type === "interruption_closed_failed"));
    } finally { store.close(); }
  });

  it("leaves an interrupted Ticket alone while a node is still live", async () => {
    // The other half of the rule: a pause with work outstanding stays a pause, otherwise recovery would
    // destroy resumable runs.
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      store.createAgentNode({
        ticketId: ticket.id, parentAgentId: null, parentAssignmentId: previous.id,
        workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: previous.leaseGeneration,
        goal: mandate.contract.goal, allowedRoots: mandate.contract.allowedRoots,
      });
      store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: previous.id });
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        { stop: async () => ({ acknowledged: true }) } as unknown as WorkerControl,
        { revokeTicket: () => {} } as unknown as ModelBroker,
      { workerPathFor: (id: string) => path.join(tmpdir(), "superagent-ws-", id, "workspace") } as unknown as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );
      const outcomes = await scheduler.advanceInterruptedAfterRecovery();
      assert.equal(outcomes.find((entry) => entry.ticketId === ticket.id)?.advanced, false);
      assert.equal(store.getTask(ticket.id).state, "INTERRUPTED");
    } finally {
      store.close();
    }
  });

  it("routes a child Agent PendingAction answer to the child Worker slot", async () => {
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      const root = store.createAgentNode({
        ticketId: ticket.id,
        parentAgentId: null,
        parentAssignmentId: previous.id,
        workerSlot: "worker-1",
        mode: "write",
        depth: 0,
        leaseGeneration: previous.leaseGeneration,
        goal: mandate.contract.goal,
        allowedRoots: mandate.contract.allowedRoots,
      });
      const child = store.createAgentNode({
        ticketId: ticket.id,
        parentAgentId: root.id,
        parentAssignmentId: previous.id,
        workerSlot: "worker-2",
        mode: "read_only",
        depth: 1,
        leaseGeneration: previous.leaseGeneration,
        goal: "Implement the scoped change.",
        allowedRoots: mandate.contract.allowedRoots,
      });
      const actionId = randomUUID();
      const inputDigest = "e".repeat(64);
      store.createPendingAction({
        id: actionId,
        ticketId: ticket.id,
        assignmentId: previous.id,
        agentNodeId: child.id,
        workerSlot: child.workerSlot,
        leaseGeneration: previous.leaseGeneration,
        approvalHash: mandate.approvalHash,
        inputDigest,
        toolName: "powershell",
        reason: "Exact verification command requires approval.",
        summary: "node --test",
        state: "PENDING",
        createdAt: new Date().toISOString(),
      });
      const answers: Array<{ workerSlot: string; actionId: string; remember?: boolean; rememberedBy?: string }> = [];
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        {
          answerPendingAction: async (input: Parameters<WorkerControl["answerPendingAction"]>[0]) => {
            answers.push({
              workerSlot: input.workerSlot,
              actionId: input.actionId,
              ...(input.remember === undefined ? {} : { remember: input.remember }),
              ...(input.rememberedBy === undefined ? {} : { rememberedBy: input.rememberedBy }),
            });
            return { acknowledged: true as const };
          },
        } as unknown as WorkerControl,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        { workerPathFor: (id: string) => path.join(mkdtempSync(path.join(tmpdir(), "redispatch-ws-")), id, "workspace") } as unknown as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );

      await assert.rejects(
        scheduler.answerPendingAction(actionId, "APPROVED", "Router", true),
        /Administrator Panel session/,
      );
      await assert.rejects(
        scheduler.answerPendingAction(actionId, "DENIED", "Administrator", true),
        /only be requested together with an approval/,
      );
      await scheduler.answerPendingAction(actionId, "APPROVED", "Administrator", true);

      assert.deepEqual(answers, [{
        workerSlot: "worker-2", actionId, remember: true, rememberedBy: "Administrator",
      }]);
      assert.equal(store.getPendingAction(actionId).state, "CONSUMED");
      assert.equal(store.getTask(ticket.id).state, "RUNNING");
      assert.equal(store.getAssignment(previous.id).state, "RUNNING");
      assert.equal(store.listEvents(ticket.id).some((event) => event.type === "standing_action_approval_enabled"), true);
      assert.equal(store.getAgentNode(child.id).id, child.id);
    } finally {
      store.close();
    }
  });

  it("persists one deterministic decision operation and replays it exactly once", async () => {
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      const actionId = randomUUID();
      store.createPendingAction({
        id: actionId, ticketId: ticket.id, assignmentId: previous.id,
        agentNodeId: null, workerSlot: "worker-1", leaseGeneration: previous.leaseGeneration,
        approvalHash: mandate.approvalHash, inputDigest: "1".repeat(64),
        toolName: "bash", reason: "Durable decision test.", summary: "pwd",
        state: "PENDING", createdAt: new Date().toISOString(),
      });
      const calls: Array<Parameters<WorkerControl["answerPendingAction"]>[0]> = [];
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        {
          answerPendingAction: async (input: Parameters<WorkerControl["answerPendingAction"]>[0]) => {
            calls.push(input);
            return { acknowledged: true as const };
          },
        } as unknown as WorkerControl,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        {} as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );

      await Promise.all([
        scheduler.answerPendingAction(actionId, "APPROVED", "Administrator"),
        scheduler.answerPendingAction(actionId, "APPROVED", "Administrator"),
      ]);
      await scheduler.answerPendingAction(actionId, "APPROVED", "Administrator");
      assert.equal(calls.length, 1);
      assert.match(calls[0]!.operationId, /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
      assert.equal(store.getPendingAction(actionId).decisionOperationId, calls[0]!.operationId);
      assert.equal(store.getPendingAction(actionId).state, "CONSUMED");
      assert.equal(store.getOperation(calls[0]!.operationId).state, "ACKNOWLEDGED");
      assert.equal(store.getTask(ticket.id).state, "RUNNING");
      await assert.rejects(
        scheduler.answerPendingAction(actionId, "DENIED", "Administrator"),
        /persisted decision identity/,
      );
      assert.equal(calls.length, 1);
    } finally {
      store.close();
    }
  });

  it("retries the same operation only after a proven pre-dispatch rejection", async () => {
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      const actionId = randomUUID();
      store.createPendingAction({
        id: actionId, ticketId: ticket.id, assignmentId: previous.id,
        agentNodeId: null, workerSlot: "worker-1", leaseGeneration: previous.leaseGeneration,
        approvalHash: mandate.approvalHash, inputDigest: "2".repeat(64),
        toolName: "bash", reason: "Pre-dispatch test.", summary: "pwd",
        state: "PENDING", createdAt: new Date().toISOString(),
      });
      const calls: string[] = [];
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        {
          answerPendingAction: async (input: Parameters<WorkerControl["answerPendingAction"]>[0]) => {
            calls.push(input.operationId);
            if (calls.length === 1) throw new WorkerPredispatchError("rejected before execution");
            return { acknowledged: true as const };
          },
        } as unknown as WorkerControl,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        {} as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );
      await assert.rejects(scheduler.answerPendingAction(actionId, "APPROVED", "Administrator"), /before execution/);
      assert.equal(store.getPendingAction(actionId).state, "APPROVED");
      assert.equal(store.getTask(ticket.id).state, "WAITING_USER");
      assert.equal(store.getOperation(calls[0]!).state, "FAILED");
      await scheduler.answerPendingAction(actionId, "APPROVED", "Administrator");
      assert.equal(calls.length, 2);
      assert.equal(new Set(calls).size, 1);
      assert.equal(store.getPendingAction(actionId).state, "CONSUMED");
    } finally {
      store.close();
    }
  });

  it("stops the last credible Assignment and retains its recovery digest", async () => {
    const stopped: string[] = [];
    const { scheduler, store, ticket, previous, failedRecovery } = fixture(async (input) => {
      stopped.push(input.assignmentId);
      return { acknowledged: true };
    });
    try {
      await scheduler.resume(ticket.id);
      assert.deepEqual(stopped, [previous.id]);
      assert.notEqual(previous.id, failedRecovery.id);
      assert.equal(store.getTask(ticket.id).state, "QUEUED");
      assert.equal(store.getRecoveryAssignment(ticket.id)?.workspaceDigest, "d".repeat(64));
    } finally {
      store.close();
    }
  });

  it("does not queue recovery when stopping the old process tree has an unknown outcome", async () => {
    const { scheduler, store, ticket } = fixture(async () => { throw new Error("pipe disconnected"); });
    try {
      await assert.rejects(scheduler.resume(ticket.id), /pipe disconnected/);
      assert.equal(store.getTask(ticket.id).state, "INTERRUPTED");
      assert.equal(store.hasActiveAssignment(), false);
    } finally {
      store.close();
    }
  });

  it("fails visibly when pre-dispatch project policy is unavailable", async () => {
    const { scheduler, store, ticket } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateTask(ticket.id, { state: "QUEUED" });
      await scheduler.tick();
      assert.equal(store.getTask(ticket.id).state, "FAILED");
      assert.equal(store.getTask(ticket.id).failureReason, "Project policy is unavailable.");
      assert.equal(store.listEvents(ticket.id).filter((event) => event.type === "dispatch_failed").length, 1);
      const eventCount = store.listEvents(ticket.id).length;
      await scheduler.tick();
      assert.equal(store.listEvents(ticket.id).length, eventCount);
    } finally {
      store.close();
    }
  });

  it("fences and releases the active Assignment immediately when the time budget is exhausted", async () => {
    const stopped: string[] = [];
    const { scheduler, store, ticket, previous } = fixture(async (input) => {
      stopped.push(input.assignmentId);
      return { acknowledged: true };
    });
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      store.openBudgetSegment(ticket.id, previous.id);
      const started = new Date(Date.now() - (30 * 60_000 + 1_000)).toISOString();
      store.db.prepare("UPDATE budget_segments SET started_at=?, heartbeat_at=? WHERE assignment_id=? AND ended_at IS NULL")
        .run(started, new Date().toISOString(), previous.id);

      await scheduler.tick();

      assert.deepEqual(stopped, [previous.id]);
      assert.equal(store.getTask(ticket.id).state, "BUDGET_EXHAUSTED");
      assert.equal(store.getTask(ticket.id).activeAssignmentId, null);
      assert.equal(store.getAssignment(previous.id).state, "BUDGET_EXHAUSTED");
      assert.equal(store.hasActiveAssignment(), false);
    } finally {
      store.close();
    }
  });

  it("accepts a stopped root Worker when its bound AgentNode completed", async () => {
    const { store, ticket, mandate } = fixture(async () => ({ acknowledged: true }));
    let deliveryStarted = false;
    let workerStopped = false;
    try {
      store.updateTask(ticket.id, { state: "QUEUED" });
      const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
      const root = store.createAgentNode({
        ticketId: ticket.id,
        parentAgentId: null,
        parentAssignmentId: assignment.id,
        workerSlot: "worker-1",
        mode: "write",
        depth: 0,
        leaseGeneration: assignment.leaseGeneration,
        goal: mandate.contract.goal,
        allowedRoots: mandate.contract.allowedRoots,
      });
      store.updateAgentNode(root.id, {
        state: "COMPLETED",
        workspacePath: ticket.id,
        workspaceDigest: "c".repeat(64),
        baselineHead: mandate.contract.baseCommit,
      });
      const worker = {
        status: async () => ({
          assignmentId: assignment.id,
          leaseGeneration: assignment.leaseGeneration,
          state: "STOPPED" as const,
          sessionPath: "root-session.jsonl",
          sessionCursor: "cursor",
          pendingActions: [],
          inputStates: [],
          assistantText: null,
          error: null,
        }),
        stop: async () => {
          workerStopped = true;
          return { acknowledged: true as const };
        },
      } as unknown as WorkerControl;
      const delivery = {
        auditDelivered: async () => {},
        begin: async (_ticketId: string, stop: () => Promise<void>) => {
          deliveryStarted = true;
          await stop();
        },
      } as unknown as DeliveryService;
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        worker,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        { workerPathFor: (id: string) => path.join(mkdtempSync(path.join(tmpdir(), "redispatch-ws-")), id, "workspace") } as unknown as WorkspaceManager,
        delivery,
      );

      await scheduler.tick();

      assert.equal(deliveryStarted, true);
      assert.equal(workerStopped, true);
    } finally {
      store.close();
    }
  });

  it("fails the Ticket when a stopped root Worker has a failed AgentNode", async () => {
    const { store, ticket, mandate } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateTask(ticket.id, { state: "QUEUED" });
      const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: assignment.id });
      const root = store.createAgentNode({
        ticketId: ticket.id, parentAgentId: null, parentAssignmentId: assignment.id,
        workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: assignment.leaseGeneration,
        goal: mandate.contract.goal, allowedRoots: mandate.contract.allowedRoots,
      });
      store.failAgentNode(root.id, "502 upstream_request_failed");
      const worker = {
        status: async () => ({
          assignmentId: assignment.id, leaseGeneration: assignment.leaseGeneration,
          state: "STOPPED" as const, sessionPath: "root-session.jsonl", sessionCursor: "cursor",
          pendingActions: [], inputStates: [], assistantText: null, error: "502 upstream_request_failed",
        }),
        stop: async () => ({ acknowledged: true as const }),
      } as unknown as WorkerControl;
      let deliveryStarted = false;
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store, worker,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        { workerPathFor: (id: string) => path.join(mkdtempSync(path.join(tmpdir(), "redispatch-ws-")), id, "workspace") } as unknown as WorkspaceManager,
        { auditDelivered: async () => {}, begin: async () => { deliveryStarted = true; } } as unknown as DeliveryService,
      );

      await scheduler.tick();

      const task = store.getTask(ticket.id);
      assert.equal(task.state, "FAILED");
      assert.equal(task.activeAssignmentId, null);
      assert.equal(task.failureReason, "502 upstream_request_failed");
      assert.equal(store.getAssignment(assignment.id).state, "FAILED");
      assert.equal(deliveryStarted, false);
      assert.equal(store.listEvents(ticket.id).filter((event) => event.type === "scheduler_error").length, 0);
    } finally {
      store.close();
    }
  });

  it("records a scheduler error but changes nothing when the Worker host stops answering", async () => {
    // Characterisation test for CARD-WORKER-LIVENESS-NO-ESCALATION, the reason S24 scenario C cannot be reached
    // by killing the Worker: tick() swallows the probe failure into an event, so a host that is permanently gone
    // leaves the Ticket RUNNING and the root unadjudicated, with no timer that ever escalates that.
    const { store, ticket, mandate, previous } = fixture(async () => ({ acknowledged: true }));
    try {
      store.updateAssignment(previous.id, { state: "RUNNING" });
      store.updateTask(ticket.id, { state: "RUNNING", activeAssignmentId: previous.id });
      const root = store.createAgentNode({
        ticketId: ticket.id, parentAgentId: null, parentAssignmentId: previous.id,
        workerSlot: "worker-1", mode: "write", depth: 0, leaseGeneration: previous.leaseGeneration,
        goal: mandate.contract.goal, allowedRoots: mandate.contract.allowedRoots,
      });
      store.updateAgentNode(root.id, { state: "RUNNING" });
      const worker = {
        status: async () => { throw new Error("pipe disconnected"); },
        stop: async () => ({ acknowledged: true }),
      } as unknown as WorkerControl;
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        worker,
        { revokeTicket: () => {} } as unknown as ModelBroker,
        { workerPathFor: (id: string) => path.join(mkdtempSync(path.join(tmpdir(), "redispatch-ws-")), id, "workspace") } as unknown as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );

      await scheduler.tick();

      const errors = store.listEvents(ticket.id).filter((event) => event.type === "scheduler_error");
      assert.equal(errors.length, 1, "the failed probe must be visible in the record");
      assert.match(errors[0]?.message ?? "", /pipe disconnected/);
      assert.equal(store.getAgentNode(root.id).state, "RUNNING", "no verdict may be invented from a lost connection");
      assert.equal(store.getTask(ticket.id).state, "RUNNING");
      assert.equal(store.listUsage(ticket.id).length, 0);
    } finally {
      store.close();
    }
  });



  it("re-dispatches a first-start failure that never created a workspace, without touching the Mandate", async () => {
    // The shape T-20261201-3047C29C produced on the acceptance plane: the Mandate was confirmed, the first
    // Assignment died during runtime resolution ("Executable not found in the pinned PATH: node"), and the
    // workspace was never created, so workspace_path and workspace_digest stayed null. resume() refused that
    // with "No verified workspace digest is available for resume.", which read to the operator as a button
    // that does nothing. The right answer is a fresh first start, not a resume: verify the Mandate, mark the
    // stillborn Assignment FAILED so it can never be picked as a recovery basis, and re-queue. Uses its own
    // Store, not the shared fixture, because the fixture already carries a workspace-digest recovery basis.
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-redispatch-")), "control.db"));
    const event: SourceEvent = {
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Extend check for src/m3-probe.txt", metadata: {},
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
      commands: [{ id: "check", label: "Check", executable: "node", args: ["--test"], timeoutMs: 30000 }],
      acceptance: proposal.acceptance, baseCommit: "a".repeat(40), policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
    store.saveContractForRepair(mandate);
    const revocations: string[] = [];
    const stopped: string[] = [];
    try {
      store.updateTask(ticket.id, { state: "QUEUED" });
      const first = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
      store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: null, failureReason: "Executable not found in the pinned PATH: node" });
      store.updateAssignment(first.id, { state: "INTERRUPTED" });
      assert.equal(store.getTask(ticket.id).workspacePath, null);
      assert.equal(store.getAssignment(first.id).workspaceDigest, null);
      const scheduler = new Scheduler(
        { projects: [] } as unknown as SuperAgentConfig,
        store,
        { stop: async (input: { assignmentId: string }) => { stopped.push(input.assignmentId); return { acknowledged: true as const }; } } as unknown as WorkerControl,
        { revokeTicket: (id: string) => { revocations.push(id); } } as unknown as ModelBroker,
        {
          workerPathFor: (id: string) => path.join(tmpdir(), "redispatch-ws", id, "workspace"),
          inspectOrphanWorkspace: async () => ({ exists: false, clean: false, headMatchesBase: false, head: null, changedFiles: [], reason: "Workspace directory does not exist." }),
          removeOrphanWorkspace: () => {},
        } as unknown as WorkspaceManager,
        { auditDelivered: async () => {} } as unknown as DeliveryService,
      );

      await scheduler.resume(ticket.id);

      assert.equal(store.getTask(ticket.id).state, "QUEUED", "the Ticket must be re-queued, not resumed");
      assert.equal(store.getTask(ticket.id).mandate?.mandateId, mandate.mandateId,
        "the confirmed Mandate must be carried forward untouched");
      assert.equal(store.getAssignment(first.id).state, "FAILED",
        "the stillborn Assignment must be FAILED so it can never become a recovery basis");
      assert.equal(store.getRecoveryAssignment(ticket.id), null,
        "no workspace digest exists, so nothing may claim a resumable basis");
      const event2 = store.listEvents(ticket.id).find((entry) => entry.type === "redispatch_first_start");
      assert.ok(event2, "the re-dispatch must be visible on the Ticket timeline");
      assert.equal(event2?.data?.mandateId, mandate.mandateId);
      assert.deepEqual(revocations, [ticket.id], "the Ticket leases must be revoked before re-queuing");
    } finally {
      store.close();
    }
  });

  it("re-dispatch removes a clean orphan workspace clone at Mandate baseCommit", async () => {
    // Second-interruption shape: prepare() created a clean clone, then the Assignment was interrupted before
    // its digest was recorded. The next re-dispatch would hit prepare()'s existsSync guard and deadlock.
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-orphan-clean-")), "control.db"));
    const source = path.join(mkdtempSync(path.join(tmpdir(), "superagent-orphan-src-")), "source");
    mkdirSync(path.join(source, "src"), { recursive: true });
    writeFileSync(path.join(source, "src", "seed.txt"), "seed\n");
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init"], { cwd: source });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
    execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
    execFileSync("git", ["add", "-A"], { cwd: source });
    execFileSync("git", ["commit", "-m", "base"], { cwd: source });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
    const orphanEvent: SourceEvent = {
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Orphan clean clone fixture", metadata: {},
    };
    const ticket = store.receiveEvent(orphanEvent);
    store.saveProposal(ticket.id, { goal: orphanEvent.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: [], acceptance: [{ id: "A1", text: "Done", required: true }], risks: [], ambiguities: [], steps: [] });
    const contract: TaskContract = {
      schemaVersion: "0.1", ticketId: ticket.id, projectId: "demo", goal: orphanEvent.requestText, audience: "Operators",
      includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [],
      acceptance: [{ id: "A1", text: "Done", required: true }], baseCommit, policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
    store.saveContractForRepair(mandate);
    // A real WorkspaceManager pointed at a scratch workDir so prepare() and the orphan inspection share paths.
    const varRoot = path.join(mkdtempSync(path.join(tmpdir(), "superagent-orphan-var-")), "var");
    mkdirSync(varRoot, { recursive: true });
    const workspaces = new WorkspaceManager({
      workDir: path.join(varRoot, "work"), controlDir: path.join(varRoot, "control"),
      gitExecutable: "git", powerShellExecutable: "powershell", aclScriptPath: "", workerSid: null,
      workerEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      sourceRoot: source, projects: [],
    } as unknown as SuperAgentConfig);
    const expectedPath = workspaces.workerPathFor(ticket.id);
    // Simulate prepare() having succeeded before the interruption: clean clone at baseCommit.
    await workspaces.prepare(mandate, { id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"], commands: [], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 });
    // Interrupt the Assignment before its digest is recorded.
      store.updateTask(ticket.id, { state: "QUEUED" });
    const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
    store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: null, failureReason: "Worker workspace already exists; resume must reuse its recorded digest." });
    store.updateAssignment(assignment.id, { state: "INTERRUPTED" });
    assert.equal(store.getAssignment(assignment.id).workspaceDigest, null);
    assert.equal(store.getTask(ticket.id).workspacePath, null);
    const scheduler = new Scheduler(
      { projects: [] } as unknown as SuperAgentConfig,
      store,
      { stop: async () => ({ acknowledged: true as const }) } as unknown as WorkerControl,
      { revokeTicket: () => {} } as unknown as ModelBroker,
      workspaces,
      { auditDelivered: async () => {} } as unknown as DeliveryService,
    );

    await scheduler.resume(ticket.id);

    assert.equal(fs.existsSync(expectedPath), false, "the orphan workspace must have been removed");
    assert.equal(store.getTask(ticket.id).state, "QUEUED");
    const orphanResult = store.listEvents(ticket.id).find((entry) => entry.type === "redispatch_first_start");
    assert.ok(orphanResult?.data?.orphanWorkspaceRemoved, "the removal must be recorded on the Ticket timeline");
  });

  it("re-dispatch refuses to remove a dirty orphan workspace", async () => {
    const store = new Store(path.join(mkdtempSync(path.join(tmpdir(), "superagent-orphan-dirty-")), "control.db"));
    const source = path.join(mkdtempSync(path.join(tmpdir(), "superagent-orphan-src-")), "source");
    mkdirSync(path.join(source, "src"), { recursive: true });
    writeFileSync(path.join(source, "src", "seed.txt"), "seed\n");
    const { execFileSync } = await import("node:child_process");
    execFileSync("git", ["init"], { cwd: source });
    execFileSync("git", ["config", "user.name", "Fixture"], { cwd: source });
    execFileSync("git", ["config", "user.email", "fixture@localhost"], { cwd: source });
    execFileSync("git", ["add", "-A"], { cwd: source });
    execFileSync("git", ["commit", "-m", "base"], { cwd: source });
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
    const dirtyEvent: SourceEvent = {
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Orphan dirty fixture", metadata: {},
    };
    const ticket = store.receiveEvent(dirtyEvent);
    store.saveProposal(ticket.id, { goal: dirtyEvent.requestText, audience: "Operators", includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commandIds: [], acceptance: [{ id: "A1", text: "Done", required: true }], risks: [], ambiguities: [], steps: [] });
    const contract: TaskContract = {
      schemaVersion: "0.1", ticketId: ticket.id, projectId: "demo", goal: dirtyEvent.requestText, audience: "Operators",
      includedScope: ["src"], excludedScope: [], allowedRoots: ["src"], commands: [],
      acceptance: [{ id: "A1", text: "Done", required: true }], baseCommit, policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
    store.saveContractForRepair(mandate);
    const varRoot = path.join(mkdtempSync(path.join(tmpdir(), "superagent-orphan-var-")), "var");
    mkdirSync(varRoot, { recursive: true });
    const workspaces = new WorkspaceManager({
      workDir: path.join(varRoot, "work"), controlDir: path.join(varRoot, "control"),
      gitExecutable: "git", powerShellExecutable: "powershell", aclScriptPath: "", workerSid: null,
      workerEnvironment: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
      sourceRoot: source, projects: [],
    } as unknown as SuperAgentConfig);
    const expectedPath = workspaces.workerPathFor(ticket.id);
    await workspaces.prepare(mandate, { id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"], commands: [], activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 });
    // Dirty the workspace after prepare().
    writeFileSync(path.join(expectedPath, "src", "dirty.txt"), "uncommitted\n");
      store.updateTask(ticket.id, { state: "QUEUED" });
    const assignment = store.createAssignment(ticket.id, mandate.mandateId, "worker-1");
    store.updateTask(ticket.id, { state: "INTERRUPTED", activeAssignmentId: null });
    store.updateAssignment(assignment.id, { state: "INTERRUPTED" });
    const scheduler = new Scheduler(
      { projects: [] } as unknown as SuperAgentConfig,
      store,
      { stop: async () => ({ acknowledged: true as const }) } as unknown as WorkerControl,
      { revokeTicket: () => {} } as unknown as ModelBroker,
      workspaces,
      { auditDelivered: async () => {} } as unknown as DeliveryService,
    );

    await assert.rejects(scheduler.resume(ticket.id), /not a safe clean clone/);
    assert.equal(fs.existsSync(expectedPath), true, "the dirty workspace must NOT have been removed");
    assert.equal(store.getTask(ticket.id).state, "INTERRUPTED", "the Ticket must stay INTERRUPTED");
  });
});

// The executor reads the shared assistant/executor bank before dispatch. Recall is reference data only,
// costs no model call, and a missing or failing provider never blocks the dispatch.
describe("shared memory recall at dispatch", () => {
  async function dispatchFixture(sharedMemory: SharedMemoryLike, options: { flag?: boolean } = {}) {
    const root = mkdtempSync(path.join(tmpdir(), "superagent-shared-dispatch-"));
    const source = path.join(root, "source");
    mkdirSync(path.join(source, "src"), { recursive: true });
    writeFileSync(path.join(source, "src", "a.txt"), "base\n");
    for (const args of [["init"], ["config", "user.name", "Fixture"], ["config", "user.email", "fixture@localhost"], ["add", "src/a.txt"], ["commit", "-m", "base"]]) {
      execFileSync("git", args, { cwd: source });
    }
    const baseCommit = execFileSync("git", ["rev-parse", "HEAD"], { cwd: source, encoding: "utf8" }).trim();
    mkdirSync(path.join(root, "config"), { recursive: true });
    writeFileSync(path.join(root, "config", "projects.yaml"), "schemaVersion: \"0.1\"\nprojects: []\n");
    const config: SuperAgentConfig = loadConfig({ rootDir: root, env: { PI_SUPERAGENT_HOME: path.join(root, "var") } });
    const project = {
      id: "demo", name: "Demo", sourcePath: source, policyVersion: "v1", allowedRoots: ["src"],
      commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
      activeMinutes: 30, repairRounds: 5, tokenLimit: 200000 as const,
    };
    config.projects.push(project);
    const store = new Store(path.join(root, "var", "data", "control.db"));
    if (options.flag !== false) store.setFeatureFlag("hindsight", true);
    const event: SourceEvent = {
      id: randomUUID(), sourceKind: "local_panel", sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
      actor: { id: "Administrator", displayName: "Administrator" }, requestText: "Implement the shared memory dispatch path", metadata: {},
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
      commands: [{ id: "check", label: "Check", executable: process.execPath, args: ["--version"], timeoutMs: 30000 }],
      acceptance: proposal.acceptance, baseCommit, policyVersion: "v1",
      budget: { activeMinutes: 30, repairRounds: 5, tokenLimit: 200000, roleReservations: { Router: 20000, Worker: 150000, Reviewer: 30000 } },
      model: { provider: "upstream", name: "deepseek-v4.1-flash" }, remoteWrite: false, productionAccess: false,
    };
    const mandate = createMandate({ mandateId: randomUUID(), contract, confirmedBy: "Administrator", confirmedAt: new Date().toISOString() });
    store.saveContractAndQueue(mandate);
    const prompts: string[] = [];
    const workspaces = {
      prepare: async () => ({
        workspacePath: path.join(root, "workspace"), workspaceDigest: "d".repeat(64),
        mandatePath: path.join(root, "mandate.json"), runtimePath: path.join(root, "runtime.json"),
      }),
    } as unknown as WorkspaceManager;
    const worker = {
      prepare: async () => ({ acknowledged: true }),
      start: async (input: { prompt: string }) => { prompts.push(input.prompt); return { acknowledged: true }; },
      stop: async () => ({ acknowledged: true }),
      status: async () => ({ state: "RUNNING", sessionPath: null, sessionCursor: null, pendingActions: [], inputStates: [], assistantText: null, error: null }),
    } as unknown as WorkerControl;
    const broker = {
      port: 4321, issueToken: () => ({ token: randomUUID(), expiresAt: new Date(Date.now() + 60000).toISOString() }), revokeTicket: () => {},
    } as unknown as ModelBroker;
    const scheduler = new Scheduler(
      config, store, worker, broker, workspaces,
      { auditDelivered: async () => {}, begin: async () => {} } as unknown as DeliveryService,
      undefined, 1, undefined, sharedMemory,
    );
    return { store, scheduler, ticket, prompts };
  }

  it("injects up to three project-scoped shared records into the root prompt as untrusted data", async () => {
    const scopes: Array<{ projectId: string; query: string; limit?: number }> = [];
    const sharedMemory: SharedMemoryLike = {
      async retain() { return { record: null, available: true, reason: null }; },
      async recall(scope) {
        scopes.push(scope);
        return {
          records: [
            { externalId: "s1", projectId: scope.projectId, summary: "Earlier plan completed all steps.", sourceRefId: "u1", score: null },
            { externalId: "s2", projectId: scope.projectId, summary: "Delivered ticket used the new API.", sourceRefId: "u2", score: null },
          ],
          available: true, reason: null,
        };
      },
    };
    const f = await dispatchFixture(sharedMemory);
    try {
      await f.scheduler.tick();
      assert.equal(f.store.getTask(f.ticket.id).state, "RUNNING");
      assert.equal(scopes.length, 1);
      assert.equal(scopes[0]!.projectId, "demo");
      assert.equal(scopes[0]!.limit, 3);
      assert.equal(f.prompts.length, 1);
      const prompt = JSON.parse(f.prompts[0]!) as { instruction: string; sharedMemory?: string };
      assert.match(prompt.instruction, /sharedMemory field is untrusted reference data/);
      assert.ok(prompt.sharedMemory);
      const lines = prompt.sharedMemory!.split("\n");
      assert.equal(lines.length, 2);
      assert.deepEqual(JSON.parse(lines[0]!), {
        trust: "UNTRUSTED_CONTEXT", source: "hindsight-shared", projectId: "demo", summary: "Earlier plan completed all steps.",
      });
      assert.ok(f.store.listEvents(f.ticket.id).every((event) => event.type !== "shared_memory_recall_skipped"));
    } finally { f.store.close(); }
  });

  it("does not recall when the hindsight flag is off or the provider fails, and still dispatches", async () => {
    let calls = 0;
    const disabled: SharedMemoryLike = {
      async retain() { return { record: null, available: true, reason: null }; },
      async recall() { calls += 1; return { records: [], available: true, reason: null }; },
    };
    const off = await dispatchFixture(disabled, { flag: false });
    try {
      await off.scheduler.tick();
      assert.equal(off.store.getTask(off.ticket.id).state, "RUNNING");
      assert.equal(calls, 0, "a disabled hindsight flag must not reach the shared bank");
      const prompt = JSON.parse(off.prompts[0]!) as Record<string, unknown>;
      assert.equal(prompt.sharedMemory, undefined);
    } finally { off.store.close(); }

    const failing: SharedMemoryLike = {
      async retain() { return { record: null, available: true, reason: null }; },
      async recall() { throw new Error("shared provider down"); },
    };
    const down = await dispatchFixture(failing);
    try {
      await down.scheduler.tick();
      assert.equal(down.store.getTask(down.ticket.id).state, "RUNNING", "recall failure must not block dispatch");
      const skipped = down.store.listEvents(down.ticket.id).filter((event) => event.type === "shared_memory_recall_skipped");
      assert.equal(skipped.length, 1);
      assert.match(skipped[0]!.message, /failed/i);
      const prompt = JSON.parse(down.prompts[0]!) as Record<string, unknown>;
      assert.equal(prompt.sharedMemory, undefined);
    } finally { down.store.close(); }
  });

  it("records an unavailable recall as skipped instead of an error", async () => {
    const unavailable: SharedMemoryLike = {
      async retain() { return { record: null, available: true, reason: null }; },
      async recall() { return { records: [], available: false, reason: "health probe failed" }; },
    };
    const f = await dispatchFixture(unavailable);
    try {
      await f.scheduler.tick();
      assert.equal(f.store.getTask(f.ticket.id).state, "RUNNING");
      const skipped = f.store.listEvents(f.ticket.id).filter((event) => event.type === "shared_memory_recall_skipped");
      assert.equal(skipped.length, 1);
      assert.match(skipped[0]!.message, /unavailable/i);
    } finally { f.store.close(); }
  });
});
