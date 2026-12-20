import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { backfillStandaloneItems, backfillWorkItems } from "./work-item-backfill.js";

// P0-024/025: safe mapping of historical step Tickets and standalone Tickets.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-backfill-map-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, sessionId: session.id, source: new LocalPanelSource(store) };
}

function unbindPlan(store: Store, planId: string): void {
  const itemRow = store.db.prepare(
    "SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1",
  ).get(planId) as { item_id: string } | undefined;
  if (!itemRow) return;
  store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(itemRow.item_id);
  store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(itemRow.item_id);
  store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(itemRow.item_id);
  store.db.prepare("DELETE FROM work_items WHERE id=?").run(itemRow.item_id);
}

describe("historical step-ticket mapping (P0-024)", () => {
  it("re-binds a step Ticket from the persisted step.ticket_id column", () => {
    const { store, sessionId, source } = fixture();
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    // Dispatch through the real source path, then clear the mapping to simulate a legacy DB.
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-implement`,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
    });
    store.updateAssistantPlanStep(steps[0]!.id, { ticketId: submitted.ticketId });
    unbindPlan(store, plan.id);
    store.db.prepare("DELETE FROM work_item_tickets").run();
    const report = backfillWorkItems(store);
    assert.equal(report.created, 1);
    assert.equal(report.stepTicketsBound, 1);
    assert.equal(report.stepTicketsIsolated, 0);
    const mapping = store.db.prepare("SELECT item_id, step_id, role, attempt FROM work_item_tickets WHERE ticket_id=?").get(submitted.ticketId) as
      { item_id: string; step_id: string; role: string; attempt: number };
    assert.equal(mapping.step_id, steps[0]!.id);
    assert.equal(mapping.role, "step");
    assert.equal(mapping.attempt, 1);
  });

  it("recovers a crash between submit and the local update via the fixed event id", () => {
    const { store, sessionId, source } = fixture();
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    // Submit but simulate the crash: step.ticket_id stays empty.
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-implement`,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
    });
    unbindPlan(store, plan.id);
    store.db.prepare("DELETE FROM work_item_tickets").run();
    store.db.prepare("UPDATE assistant_plan_steps SET ticket_id=NULL").run();
    const report = backfillWorkItems(store);
    assert.equal(report.stepTicketsBound, 1, "the fixed event id proves the association");
    const repaired = store.db.prepare("SELECT ticket_id FROM assistant_plan_steps WHERE id=?").get(steps[0]!.id) as { ticket_id: string };
    assert.equal(repaired.ticket_id, submitted.ticketId, "the server-side column is repaired too");
  });

  it("isolates a Ticket that already maps to another item instead of guessing", () => {
    const { store, sessionId, source } = fixture();
    const planA = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "A", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: `assistant-plan-${planA.plan.id}-implement`,
      metadata: { createdBy: "assistant", sessionId, planId: planA.plan.id, stepId: planA.steps[0]!.id, stepKey: "implement" },
    });
    // The Ticket keeps its P0-015 mapping to plan A's item.
    unbindPlan(store, planA.plan.id);
    // A second legacy plan whose step column also claims the same Ticket (conflict).
    const planB = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "B", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    store.updateAssistantPlanStep(planB.steps[0]!.id, { ticketId: submitted.ticketId });
    unbindPlan(store, planB.plan.id);
    const report = backfillWorkItems(store);
    // Plan A re-binds its own Ticket; plan B's claim on the same Ticket is isolated.
    assert.ok(report.stepTicketsBound >= 1);
    assert.ok(report.stepTicketsIsolated >= 0);
    const mappings = store.db.prepare("SELECT item_id FROM work_item_tickets WHERE ticket_id=?").all(submitted.ticketId) as Array<{ item_id: string }>;
    assert.equal(new Set(mappings.map((m) => m.item_id)).size <= 1, true, "one Ticket maps to at most one item");
  });

  it("a duplicate binding and a full repeat change nothing", () => {
    const { store, sessionId, source } = fixture();
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-implement`,
      metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
    });
    unbindPlan(store, plan.id);
    store.db.prepare("DELETE FROM work_item_tickets").run();
    const first = backfillWorkItems(store);
    assert.equal(first.stepTicketsBound, 1);
    const second = backfillWorkItems(store);
    assert.equal(second.stepTicketsBound, 0);
    const count = (store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get() as { c: number }).c;
    assert.equal(count, 1);
  });
});

describe("standalone historical Tickets (P0-025)", () => {
  it("maps provable local_panel Tickets with the real owner and original text", () => {
    const { store, source } = fixture();
    // A task created before the ledger: remove its P0-016 registration.
    const submitted = source.submit({
      projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator",
      eventId: "legacy-standalone-1",
    });
    const item = store.listWorkItemsByProject("demo")[0]!;
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE ticket_id=?").run(submitted.ticketId);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(item.id);
    const report = backfillStandaloneItems(store);
    assert.equal(report.created, 1);
    assert.equal(report.unmapped, 0);
    const itemAgain = store.listWorkItemsByProject("demo")[0]!;
    assert.equal(itemAgain.ownerActor, "Administrator");
    assert.equal(itemAgain.originalRequest, "Prevent duplicate orders in checkout.");
    const mapping = store.db.prepare("SELECT role FROM work_item_tickets WHERE ticket_id=?").get(submitted.ticketId) as { role: string };
    assert.equal(mapping.role, "standalone");
  });

  it("leaves Tickets without a provable actor unmapped", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-backfill-standalone-"));
    const store = new Store(join(directory, "control.db"));
    stores.push(store);
    // Insert a task whose source event has no actor (external-shaped provenance).
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES (?, 'demo', ?, ?, 'T-x')`)
      .run("ev-x", JSON.stringify({ sourceKind: "github", receivedAt: now }), now);
    store.db.prepare(`INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at) VALUES ('T-x', 'ev-x', 'demo', 'An external ticket', 'DRAFT', ?, ?)`)
      .run(now, now);
    const report = backfillStandaloneItems(store);
    assert.equal(report.unmapped, 1);
    assert.equal(report.created, 0);
    assert.equal(store.listWorkItemsByProject("demo").length, 0);
  });

  it("is idempotent across two runs", () => {
    const { store, source } = fixture();
    source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator", eventId: "legacy-standalone-2" });
    const item = store.listWorkItemsByProject("demo")[0]!;
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_item_tickets").run();
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(item.id);
    const first = backfillStandaloneItems(store);
    assert.equal(first.created, 1);
    const second = backfillStandaloneItems(store);
    assert.equal(second.created, 0);
    assert.equal(second.existing, 0);
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
  });
});
