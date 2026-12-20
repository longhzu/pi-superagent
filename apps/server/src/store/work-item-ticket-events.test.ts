import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import type { TicketState } from "@superagent/contracts";

// P0-019: every mapped Ticket state change writes an explaining work-item event in the same
// transaction; rebuilding the trail twice yields identical events.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; ticketId: string; itemId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-ticket-events-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const source = new LocalPanelSource(store);
  // A plan-step ticket: create a plan, then dispatch one step through the real path.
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
  return { store, ticketId: submitted.ticketId, itemId: mapping.item_id };
}

const TRANSITIONS: TicketState[] = [
  "RUNNING", "VERIFYING", "WAITING_REVIEW", "REVIEWING", "PAUSED", "FAILED",
  "CANCELLED", "INTERRUPTED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED", "DELIVERED",
  "WAITING_INPUT", "WAITING_TRIGGER",
];

describe("ticket state events in the unified stream (P0-019)", () => {
  it("writes an explaining event for every mapped state transition", () => {
    const { store, ticketId, itemId } = fixture();
    let previous = "DRAFT";
    for (const state of TRANSITIONS) {
      store.updateTask(ticketId, { state });
      const events = store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" });
      const last = events[events.length - 1]!;
      assert.deepEqual(last.payload, { ticketId, from: previous, to: state });
      assert.equal(last.actor, "system");
      previous = state;
    }
    assert.equal(store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" }).length, TRANSITIONS.length);
  });

  it("waiting conditions are facts, not user todos", () => {
    const { store, ticketId, itemId } = fixture();
    store.updateTask(ticketId, { state: "WAITING_INPUT" });
    store.updateTask(ticketId, { state: "WAITING_TRIGGER" });
    const events = store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" });
    assert.equal(events.length, 2);
    assert.ok(events.every((e) => e.actor === "system"), "no user actor is invented for waiting states");
  });

  it("a no-op state write adds nothing", () => {
    const { store, ticketId, itemId } = fixture();
    store.updateTask(ticketId, { state: "DRAFT" }); // same as current
    assert.equal(store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" }).length, 0);
  });

  it("rebuilding the trail twice yields identical events for the same transitions", () => {
    const { store, ticketId, itemId } = fixture();
    for (const state of ["RUNNING", "DELIVERED"] as TicketState[]) store.updateTask(ticketId, { state });
    const first = store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" });
    assert.deepEqual(first.map((e) => e.sourceId), [
      `task:${ticketId}:DRAFT->RUNNING`, `task:${ticketId}:RUNNING->DELIVERED`,
    ]);
    // A second reconciliation pass over the same transitions: the repeated RUNNING->DELIVERED
    // source id is already present, so it must not duplicate.
    store.updateTask(ticketId, { state: "RUNNING" }); // DELIVERED->RUNNING is a new fact
    store.updateTask(ticketId, { state: "DELIVERED" }); // RUNNING->DELIVERED already exists
    const replayed = store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" })
      .filter((e) => e.sourceId === `task:${ticketId}:RUNNING->DELIVERED`);
    assert.equal(replayed.length, 1, "the repeated transition stays a single event");
    const sourceIds = store.listWorkItemEvents({ itemId }).map((e) => e.sourceId);
    assert.equal(new Set(sourceIds).size, sourceIds.length, "no duplicate source ids ever");
  });

  it("a ticket without any mapping produces no work-item events", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-unmapped-"));
    const store = new Store(join(directory, "control.db"));
    stores.push(store);
    // A task inserted directly, without the receiveEvent ledger path: no item, no mapping.
    const now = new Date().toISOString();
    store.db.prepare(`INSERT INTO source_events(id, project_id, event_json, received_at, task_id) VALUES ('S-u','demo','{}',?, 'T-u')`).run(now);
    store.db.prepare(`INSERT INTO tasks(id, source_event_id, project_id, request_text, state, created_at, updated_at) VALUES ('T-u','S-u','demo','unmapped ticket','DRAFT', ?, ?)`).run(now, now);
    store.updateTask("T-u", { state: "RUNNING" });
    const mapped = store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets WHERE ticket_id='T-u'").get() as { c: number };
    assert.equal(mapped.c, 0, "the ticket has no ledger mapping");
    assert.equal(store.listWorkItemEvents({}).length, 0);
    // A standalone (receiveEvent) ticket IS mapped since P0-021, so its state changes do record.
    const source = new LocalPanelSource(store);
    const submitted = source.submit({ projectId: "demo", requestText: "A standalone ticket via the real path.", actor: "Administrator" });
    store.updateTask(submitted.ticketId, { state: "RUNNING" });
    assert.ok(store.listWorkItemEvents({}).some((e) => e.kind === "ticket_state_changed"));
  });

  it("the state change and its event commit together or roll back together", () => {
    const { store, ticketId, itemId } = fixture();
    assert.throws(() => store.transaction(() => {
      store.updateTask(ticketId, { state: "RUNNING" });
      throw new Error("boom");
    }), /boom/);
    assert.equal(store.getTask(ticketId).state, "DRAFT");
    assert.equal(store.listWorkItemEvents({ itemId, kind: "ticket_state_changed" }).length, 0);
  });
});
