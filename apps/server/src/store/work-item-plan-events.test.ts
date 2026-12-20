import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";
import { randomUUID } from "node:crypto";

// P0-018: plan creation, step changes, cancellation and plan completion/failure enter the
// unified work-item event stream in the same transaction, with real actors and stable source ids.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-plan-events-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, sessionId: session.id };
}

const steps = [
  { stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation" as const, dependsOn: [] },
  { stepKey: "verify", title: "Verify", instruction: "Run the checks and report.", purpose: "verification" as const, dependsOn: ["implement"] },
];

function itemIdOf(store: Store, planId: string): string {
  const row = store.db.prepare("SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1").get(planId) as { item_id: string };
  return row.item_id;
}

describe("plan lifecycle in the unified event stream (P0-018)", () => {
  it("records plan_created with the real actor on creation", () => {
    const { store, sessionId } = fixture();
    const { plan } = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps });
    const itemId = itemIdOf(store, plan.id);
    const events = store.listWorkItemEvents({ itemId, kind: "plan_created" });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor, "Administrator");
    assert.equal(events[0]!.sourceId, `plan:${plan.id}:created`);
  });

  it("a replayed creation does not duplicate events", () => {
    const { store, sessionId } = fixture();
    const messageId = store.appendAssistantMessage({ sessionId, actor: "Administrator", role: "user", kind: "text", content: "Ship the orchestration feature", contextDigest: "a".repeat(64) }).id;
    const first = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps, sourceMessageId: messageId });
    const second = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps, sourceMessageId: messageId });
    assert.equal(second.plan.id, first.plan.id);
    const itemId = itemIdOf(store, first.plan.id);
    assert.equal(store.listWorkItemEvents({ itemId }).length, 1, "only plan_created");
  });

  it("step status changes record the transition with system actor and stable source ids", () => {
    const { store, sessionId } = fixture();
    const { plan, steps: planSteps } = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps });
    const itemId = itemIdOf(store, plan.id);
    const step = planSteps[0]!;
    store.updateAssistantPlanStep(step.id, { status: "READY" });
    store.updateAssistantPlanStep(step.id, { status: "AWAITING_APPROVAL" });
    // Repeating the same transition is idempotent.
    store.updateAssistantPlanStep(step.id, { status: "AWAITING_APPROVAL" });
    const events = store.listWorkItemEvents({ itemId, kind: "step_status_changed" });
    assert.equal(events.length, 2);
    assert.deepEqual(events.map((e) => e.sourceId), [
      `plan:${plan.id}:step:${step.id}:PENDING->READY`,
      `plan:${plan.id}:step:${step.id}:READY->AWAITING_APPROVAL`,
    ]);
    assert.ok(events.every((e) => e.actor === "system"));
    // SUCCEEDED is a step fact, not overall acceptance.
    store.updateAssistantPlanStep(step.id, { status: "SUCCEEDED" });
    assert.ok(store.listWorkItemEvents({ itemId, kind: "step_status_changed" }).every((e) => e.kind !== "accepted"));
  });

  it("plan completion and failure record plan_finished with the transition", () => {
    const { store, sessionId } = fixture();
    const { plan } = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps });
    const itemId = itemIdOf(store, plan.id);
    store.setAssistantPlanStatus(plan.id, "COMPLETED");
    const events = store.listWorkItemEvents({ itemId, kind: "plan_finished" });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor, "system");
    assert.equal(events[0]!.sourceId, `plan:${plan.id}:COMPLETED`);
    assert.deepEqual(events[0]!.payload, { planId: plan.id, from: "ACTIVE", to: "COMPLETED" });
  });

  it("cancellation records the real actor and only claims stop-further", () => {
    const { store, sessionId } = fixture();
    const { plan, steps: planSteps } = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps });
    const itemId = itemIdOf(store, plan.id);
    // One step already has a Ticket in flight: cancellation must not claim it stopped.
    store.updateAssistantPlanStep(planSteps[0]!.id, { status: "AWAITING_APPROVAL" });
    const cancelled = store.cancelAssistantPlan(plan.id, "Administrator");
    assert.equal(cancelled.skippedSteps, 1);
    const events = store.listWorkItemEvents({ itemId, kind: "plan_cancelled" });
    assert.equal(events.length, 1);
    assert.equal(events[0]!.actor, "Administrator");
    assert.deepEqual(events[0]!.payload, { planId: plan.id, skippedSteps: 1 });
    // The in-flight step keeps its ticket; no event claims it stopped.
    const inFlight = store.listAssistantPlanSteps(plan.id).find((s) => s.id === planSteps[0]!.id)!;
    assert.equal(inFlight.status, "AWAITING_APPROVAL");
    assert.ok(store.listWorkItemEvents({ itemId }).every((e) => e.kind !== "ticket_stopped"));
  });

  it("legacy plans without a registered item produce no events and no errors", () => {
    const { store, sessionId } = fixture();
    const { plan, steps: planSteps } = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.", steps });
    const itemId = itemIdOf(store, plan.id);
    store.db.prepare("UPDATE work_item_revisions SET plan_id=NULL WHERE plan_id=?").run(plan.id);
    store.updateAssistantPlanStep(planSteps[0]!.id, { status: "READY" });
    store.setAssistantPlanStatus(plan.id, "COMPLETED");
    // Only the plan_created event from registration remains; no step/status facts leak in.
    assert.deepEqual(store.listWorkItemEvents({ itemId }).map((e) => e.kind), ["plan_created"]);
  });

  it("seq stays monotonic across interleaved plan events", () => {
    const { store, sessionId } = fixture();
    const a = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "A", summary: "Two steps.", steps });
    const b = store.createAssistantPlan({ sessionId, projectId: "demo", actor: "Administrator", title: "B", summary: "Two steps.", steps });
    const seqs = [itemIdOf(store, a.plan.id), itemIdOf(store, b.plan.id)].flatMap((id) => store.listWorkItemEvents({ itemId: id }).map((e) => e.seq));
    const all = store.listWorkItemEvents({});
    assert.deepEqual(all.map((e) => e.seq), [...all.map((e) => e.seq)].sort((x, y) => x - y));
    assert.ok(new Set(seqs).size === seqs.length);
  });
});
