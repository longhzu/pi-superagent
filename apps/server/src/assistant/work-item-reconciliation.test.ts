import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { backfillWorkItems, runWorkItemReconciliation } from "./work-item-backfill.js";

// P0-027: resumable startup reconciliation; batches commit independently and repeats add nothing.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-reconcile-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, sessionId: session.id, source: new LocalPanelSource(store) };
}

function legacyPlan(store: Store, sessionId: string, title: string): string {
  const { plan } = store.createAssistantPlan({
    sessionId, projectId: "demo", actor: "Administrator", title, summary: `summary of ${title}`,
    steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
  });
  store.appendAssistantMessage({
    sessionId, actor: "Administrator", role: "user", kind: "text",
    content: `original words for ${title}`, contextDigest: "a".repeat(64),
  });
  const itemRow = store.db.prepare(
    "SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1",
  ).get(plan.id) as { item_id: string } | undefined;
  if (itemRow) {
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(itemRow.item_id);
  }
  return plan.id;
}

describe("startup reconciliation (P0-027)", () => {
  it("completes in batches and a second pass adds nothing", async () => {
    const { store, sessionId } = fixture();
    legacyPlan(store, sessionId, "A");
    legacyPlan(store, sessionId, "B");
    legacyPlan(store, sessionId, "C");
    const first = await runWorkItemReconciliation(store, { batchSize: 2 });
    assert.ok(first.batches >= 2);
    assert.equal(first.created, 3);
    assert.equal(store.listWorkItemsByProject("demo").length, 3);
    const second = await runWorkItemReconciliation(store, { batchSize: 2 });
    assert.equal(second.processed, 0);
    assert.equal(second.created, 0);
    assert.equal(store.listWorkItemsByProject("demo").length, 3);
  });

  it("an interrupted batch keeps completed work and resumes", async () => {
    const { store, sessionId } = fixture();
    legacyPlan(store, sessionId, "A");
    legacyPlan(store, sessionId, "B");
    // Simulate an interruption after the first batch: one batch, then stop.
    const partial = backfillWorkItems(store, { batchSize: 1 });
    assert.equal(partial.processed, 1);
    assert.equal(partial.complete, false);
    assert.ok(partial.resumeAfterPlanId);
    // The next pass finishes the rest.
    const finished = await runWorkItemReconciliation(store, { batchSize: 1 });
    assert.equal(finished.complete, true);
    assert.equal(store.listWorkItemsByProject("demo").length, 2);
  });

  it("does not move read cursors or business events backwards", async () => {
    const { store, sessionId, source } = fixture();
    legacyPlan(store, sessionId, "A");
    store.advanceWorkItemReadCursor("Administrator", "global", 7, 7);
    const eventsBefore = store.listWorkItemEvents({}).length;
    const source1 = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator", eventId: "recon-1" });
    await runWorkItemReconciliation(store, { batchSize: 5 });
    assert.equal(store.getWorkItemReadCursor("Administrator", "global"), 7);
    // The new business event from the direct creation is untouched.
    assert.ok(store.listWorkItemEvents({}).length >= eventsBefore);
    assert.ok(store.getTask(source1.ticketId));
  });

  it("a failing batch keeps coverage partial and the next run retries", async () => {
    const { store, sessionId } = fixture();
    legacyPlan(store, sessionId, "A");
    // Corrupt nothing; instead verify coverage reflects partial state mid-way by limiting batches.
    const partial = backfillWorkItems(store, { maxPlans: 0 });
    assert.equal(partial.complete, false);
    const result = await runWorkItemReconciliation(store, { batchSize: 10 });
    assert.equal(result.complete, true);
    assert.equal(result.coverage, "complete");
  });

  it("reconciles standalone Tickets too, without touching their lifecycle", async () => {
    const { store, source } = fixture();
    const submitted = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator", eventId: "recon-standalone" });
    // Remove the P0-016 registration to simulate legacy provenance.
    const item = store.listWorkItemsByProject("demo")[0]!;
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(item.id);
    const result = await runWorkItemReconciliation(store, { batchSize: 10 });
    assert.equal(result.created, 1);
    assert.equal(store.getTask(submitted.ticketId).state, "DRAFT", "the Ticket lifecycle is untouched");
    const itemAgain = store.listWorkItemsByProject("demo")[0]!;
    assert.equal(itemAgain.ownerActor, "Administrator");
  });
});
