import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Store } from "./store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";

// P0-020: only explicit, persisted decisions record participation with the real actor.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; ticketId: string; itemId: string; assignmentId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-participation-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const source = new LocalPanelSource(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
  const { plan, steps } = store.createAssistantPlan({
    sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.",
    steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
  });
  const submitted = source.submit({
    projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
    eventId: `assistant-plan-${plan.id}-implement`,
    metadata: { createdBy: "assistant", sessionId: session.id, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
  });
  const mapping = store.db.prepare("SELECT item_id FROM work_item_tickets WHERE ticket_id=?").get(submitted.ticketId) as { item_id: string };
  // pending_actions.assignment_id references assignments, which reference mandates.
  const mandateId = randomUUID();
  store.db.prepare(`INSERT INTO mandates(id, ticket_id, contract_hash, approval_hash, mandate_json, created_at)
    VALUES (?, ?, ?, ?, '{}', datetime('now'))`).run(mandateId, submitted.ticketId, "b".repeat(64), "c".repeat(64));
  const assignmentId = randomUUID();
  store.db.prepare(`INSERT INTO assignments(id, ticket_id, mandate_id, lease_generation, worker_slot, state, created_at, updated_at)
    VALUES (?, ?, ?, 1, 'worker-1', 'RUNNING', datetime('now'), datetime('now'))`).run(assignmentId, submitted.ticketId, mandateId);
  return { store, ticketId: submitted.ticketId, itemId: mapping.item_id, assignmentId };
}

describe("participation events (P0-020)", () => {
  it("records the real actor when a pending-action decision is persisted", () => {
    const { store, ticketId, itemId, assignmentId } = fixture();
    const actionId = randomUUID();
    store.db.prepare(`INSERT INTO pending_actions(id, ticket_id, assignment_id, agent_node_id, worker_slot, lease_generation, approval_hash, input_digest, tool_name, reason, summary, state, created_at)
      VALUES (?, ?, ?, NULL, 'worker-1', 1, ?, ?, 'bash', 'Needs approval.', 'pwd', 'PENDING', datetime('now'))`)
      .run(actionId, ticketId, assignmentId, "a".repeat(64), "1".repeat(64));
    const operationId = randomUUID();
    const changed = store.decidePendingAction({
      actionId, ticketId, assignmentId, agentNodeId: null, workerSlot: "worker-1", leaseGeneration: 1,
      approvalHash: "a".repeat(64), inputDigest: "1".repeat(64),
      decision: "APPROVED", actor: "real-operator", decisionOperationId: operationId, remember: false,
    });
    assert.equal(changed, true);
    const events = store.listWorkItemEvents({ itemId, kind: "participated" });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor, "real-operator");
    assert.deepEqual(events[0]!.payload, { decision: "APPROVED", remember: false, actionId });
  });

  it("a replayed decision does not duplicate participation", () => {
    const { store, ticketId, itemId, assignmentId } = fixture();
    const actionId = randomUUID();
    store.db.prepare(`INSERT INTO pending_actions(id, ticket_id, assignment_id, agent_node_id, worker_slot, lease_generation, approval_hash, input_digest, tool_name, reason, summary, state, created_at)
      VALUES (?, ?, ?, NULL, 'worker-1', 1, ?, ?, 'bash', 'Needs approval.', 'pwd', 'PENDING', datetime('now'))`)
      .run(actionId, ticketId, assignmentId, "a".repeat(64), "1".repeat(64));
    const operationId = randomUUID();
    const input = {
      actionId, ticketId, assignmentId, agentNodeId: null, workerSlot: "worker-1", leaseGeneration: 1,
      approvalHash: "a".repeat(64), inputDigest: "1".repeat(64),
      decision: "APPROVED" as const, actor: "real-operator", decisionOperationId: operationId, remember: false,
    };
    assert.equal(store.decidePendingAction(input), true);
    // The row is no longer PENDING: the replay changes nothing and adds nothing.
    assert.equal(store.decidePendingAction(input), false);
    assert.equal(store.listWorkItemEvents({ itemId, kind: "participated" }).length, 1);
  });

  it("a denied decision is recorded with the real actor too", () => {
    const { store, ticketId, itemId, assignmentId } = fixture();
    const actionId = randomUUID();
    store.db.prepare(`INSERT INTO pending_actions(id, ticket_id, assignment_id, agent_node_id, worker_slot, lease_generation, approval_hash, input_digest, tool_name, reason, summary, state, created_at)
      VALUES (?, ?, ?, NULL, 'worker-1', 1, ?, ?, 'bash', 'Needs approval.', 'pwd', 'PENDING', datetime('now'))`)
      .run(actionId, ticketId, assignmentId, "a".repeat(64), "1".repeat(64));
    store.decidePendingAction({
      actionId, ticketId, assignmentId, agentNodeId: null, workerSlot: "worker-1", leaseGeneration: 1,
      approvalHash: "a".repeat(64), inputDigest: "1".repeat(64),
      decision: "DENIED", actor: "reviewer-2", decisionOperationId: randomUUID(), remember: false,
    });
    const events = store.listWorkItemEvents({ itemId, kind: "participated" });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor, "reviewer-2");
    assert.equal(events[0]!.payload?.decision, "DENIED");
  });

  it("recordParticipation on a truly unmapped ticket records nothing", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-unmapped-part-"));
    const store = new Store(join(directory, "control.db"));
    stores.push(store);
    // A task inserted directly, without the receiveEvent ledger path: no item, no mapping.
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES ('S-up','demo','{}',?, 'T-up')`).run(now);
    store.db.prepare(`INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at) VALUES ('T-up','S-up','demo','unmapped ticket','DRAFT', ?, ?)`).run(now, now);
    const recorded = store.recordParticipation({
      ticketId: "T-up", actor: "Administrator", kind: "participated", sourceId: "test:1",
    });
    assert.equal(recorded, false);
    assert.equal(store.listWorkItemEvents({}).length, 0);
  });

  it("recordParticipation is idempotent by source id", () => {
    const { store, ticketId, itemId } = fixture();
    assert.equal(store.recordParticipation({ ticketId, actor: "Administrator", kind: "participated", sourceId: "clarify:T:1" }), true);
    assert.equal(store.recordParticipation({ ticketId, actor: "Administrator", kind: "participated", sourceId: "clarify:T:1" }), true);
    assert.equal(store.listWorkItemEvents({ itemId, kind: "participated" }).length, 1);
  });
});
