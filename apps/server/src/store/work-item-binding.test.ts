import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Store } from "./store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";

// P0-015: a plan-step Ticket created through the real receiveEvent path is atomically bound to
// its work item revision and step; replays and crashes never duplicate the mapping.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string; planId: string; stepId: string; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-plan-binding-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  const { plan, steps } = store.createAssistantPlan({
    sessionId: session.id, projectId: "demo", actor: "Administrator",
    title: "Ship it", summary: "Two steps.",
    steps: [
      { stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] },
      { stepKey: "verify", title: "Verify", instruction: "Run the checks and report.", purpose: "verification", dependsOn: ["implement"] },
    ],
  });
  return { store, sessionId: session.id, planId: plan.id, stepId: steps[0]!.id, source: new LocalPanelSource(store) };
}

const eventFor = (fx: ReturnType<typeof fixture>, eventId: string, over: Record<string, unknown> = {}) => ({
  id: eventId, sourceKind: "local_panel" as const, sourceInstanceId: "demo", receivedAt: new Date().toISOString(),
  actor: { id: "Administrator", displayName: "Administrator" },
  requestText: "Do the implementation work for the plan step.", metadata: { createdBy: "assistant", planId: fx.planId, stepId: fx.stepId, ...over },
});

describe("plan-step ticket binding (P0-015)", () => {
  it("binds a dispatched step Ticket to the item revision in one transaction", () => {
    const fx = fixture();
    const ticket = fx.store.receiveEvent(eventFor(fx, "assistant-plan-x-implement"));
    const mapping = fx.store.db.prepare("SELECT * FROM work_item_tickets WHERE ticket_id=?").get(ticket.id) as
      { item_id: string; revision: number; step_id: string; role: string; attempt: number } | undefined;
    assert.ok(mapping, "the mapping must exist immediately");
    assert.equal(mapping!.step_id, fx.stepId);
    assert.equal(mapping!.role, "step");
    assert.equal(mapping!.attempt, 1);
    const item = fx.store.listWorkItemsByProject("demo")[0]!;
    assert.equal(mapping!.item_id, item.id);
    // The event exists exactly once.
    const events = fx.store.db.prepare("SELECT COUNT(*) AS c FROM work_item_events WHERE source_kind='plan_step'").get() as { c: number };
    assert.equal(events.c, 1);
  });

  it("a replay of the same event returns the same Ticket and one mapping", () => {
    const fx = fixture();
    const first = fx.store.receiveEvent(eventFor(fx, "assistant-plan-x-implement"));
    const second = fx.store.receiveEvent(eventFor(fx, "assistant-plan-x-implement"));
    assert.equal(second.id, first.id);
    const count = fx.store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get() as { c: number };
    assert.equal(count.c, 1);
    const events = fx.store.db.prepare("SELECT COUNT(*) AS c FROM work_item_events WHERE kind='ticket_bound'").get() as { c: number };
    assert.equal(events.c, 1);
  });

  it("crash between submit and local update: the retry recovers the same mapping", () => {
    // Simulates the orchestrator crashing after source.submit but before updateAssistantPlanStep:
    // the fixed event id means the retry gets the same Ticket back, and the mapping already exists.
    const fx = fixture();
    const source = fx.source;
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: "assistant-plan-x-implement",
      metadata: { createdBy: "assistant", sessionId: "any", planId: fx.planId, stepId: fx.stepId },
    });
    // "Crash": no step.ticket_id was written. Retry through the same fixed event id.
    const retried = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: "assistant-plan-x-implement",
      metadata: { createdBy: "assistant", sessionId: "any", planId: fx.planId, stepId: fx.stepId },
    });
    assert.equal(retried.ticketId, submitted.ticketId);
    const count = fx.store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get() as { c: number };
    assert.equal(count.c, 1);
  });

  it("refuses forged plan or step context instead of guessing", () => {
    const fx = fixture();
    assert.throws(() => fx.store.receiveEvent(eventFor(fx, "ev-1", { planId: "APL-missing" })), /plan not found/i);
    assert.throws(() => fx.store.receiveEvent(eventFor(fx, "ev-2", { stepId: "APS-missing" })), /step not found/i);
    assert.throws(() => fx.store.receiveEvent({
      ...eventFor(fx, "ev-3"), sourceInstanceId: "other",
    }), /belongs to project/);
    const count = fx.store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get() as { c: number };
    assert.equal(count.c, 0, "refusals leave no mappings");
  });

  it("two steps of the same plan get separate mappings", () => {
    const fx = fixture();
    const secondStep = fx.store.listAssistantPlanSteps(fx.planId)[1]!;
    fx.store.receiveEvent(eventFor(fx, "ev-a"));
    fx.store.receiveEvent(eventFor(fx, "ev-b", { stepId: secondStep.id }));
    const rows = fx.store.db.prepare("SELECT step_id, attempt FROM work_item_tickets ORDER BY step_id").all() as Array<{ step_id: string; attempt: number }>;
    assert.equal(rows.length, 2);
    assert.ok(rows.every((row) => row.attempt === 1));
  });

  it("a legacy plan without a registered item leaves the mapping empty instead of guessing", () => {
    const fx = fixture();
    // Remove the revision binding to simulate a pre-P0-014 plan.
    fx.store.db.prepare("UPDATE work_item_revisions SET plan_id=NULL WHERE plan_id=?").run(fx.planId);
    const ticket = fx.store.receiveEvent(eventFor(fx, "ev-legacy"));
    assert.equal(fx.store.getTask(ticket.id).state, "DRAFT");
    const count = fx.store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get() as { c: number };
    assert.equal(count.c, 0);
  });
});
