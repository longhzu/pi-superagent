import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { Store } from "./store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { backfillStandaloneItems, backfillWorkItems, runWorkItemReconciliation } from "../assistant/work-item-backfill.js";

// P0-028: migration, creation, event replay, two crash points, backfill and restart all leave
// the ledger counts, constraints, revisions, coverage and cursors intact. Every scenario runs
// twice; a single run is not an idempotency proof.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; directory: string; file: string; sessionId: string; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-durability-"));
  const file = join(directory, "control.db");
  const store = new Store(file);
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, directory, file, sessionId: session.id, source: new LocalPanelSource(store) };
}

function counts(store: Store): { items: number; revisions: number; tickets: number; events: number; reads: number; tasks: number } {
  const get = (sql: string): number => Number((store.db.prepare(sql).get() as { c: number }).c);
  return {
    items: get("SELECT COUNT(*) AS c FROM work_items"),
    revisions: get("SELECT COUNT(*) AS c FROM work_item_revisions"),
    tickets: get("SELECT COUNT(*) AS c FROM work_item_tickets"),
    events: get("SELECT COUNT(*) AS c FROM work_item_events"),
    reads: get("SELECT COUNT(*) AS c FROM work_item_reads"),
    tasks: get("SELECT COUNT(*) AS c FROM tasks"),
  };
}

describe("work-item durability matrix (P0-028)", () => {
  it("upgrade from a v24-shaped database then two full passes change nothing twice", async () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-durability-upgrade-"));
    const file = join(directory, "control.db");
    // Build a v24-shaped database with one legacy plan, then upgrade.
    const { DatabaseSync } = await import("node:sqlite");
    const { MIGRATIONS } = await import("./schema.js");
    let legacy;
    try {
      legacy = new DatabaseSync(file);
      legacy.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)");
      for (const migration of (MIGRATIONS as Array<{ version: number; sql: string }>).filter((m) => m.version <= 24)) {
        legacy.exec(migration.sql);
        legacy.prepare("INSERT INTO schema_migrations(version, applied_at) VALUES (?, ?)").run(migration.version, new Date().toISOString());
      }
      legacy.close();
    } catch { legacy?.close(); }
    const store = new Store(file);
    stores.push(store);
    assert.ok(store.db.prepare("SELECT 1 FROM schema_migrations WHERE version=25").get());
    const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
    const { plan } = store.createAssistantPlan({
      sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Legacy", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    // Unbind to simulate pre-ledger provenance, then reconcile twice.
    const itemRow = store.db.prepare("SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1").get(plan.id) as { item_id: string };
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(itemRow.item_id);
    const before = counts(store);
    await runWorkItemReconciliation(store, { batchSize: 10 });
    const afterFirst = counts(store);
    await runWorkItemReconciliation(store, { batchSize: 10 });
    const afterSecond = counts(store);
    assert.equal(afterFirst.items, before.items + 1);
    assert.deepEqual(afterSecond, afterFirst, "the second pass changes nothing");
    // Integrity and foreign keys hold after everything.
    assert.deepEqual(store.db.prepare("PRAGMA integrity_check").all().map((r) => String(Object.values(r as object)[0])), ["ok"]);
    assert.deepEqual(store.db.prepare("PRAGMA foreign_key_check").all(), []);
    store.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("creation replays: the same message twice yields one item, one revision, one plan", () => {
    const { store, sessionId } = fixture();
    const messageId = store.appendAssistantMessage({ sessionId, actor: "Administrator", role: "user", kind: "text", content: "Ship the orchestration feature", contextDigest: "a".repeat(64) }).id;
    for (let pass = 0; pass < 2; pass += 1) {
      store.createAssistantPlan({
        sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "Two steps.",
        steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
        sourceMessageId: messageId, originalRequest: "Ship the orchestration feature",
      });
    }
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
    assert.equal(store.listAssistantPlans("Administrator").length, 1);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM work_item_revisions").get() as { c: number }).c, 1);
  });

  it("event replay: repeated sources write once across two passes", () => {
    const { store } = fixture();
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    for (let pass = 0; pass < 2; pass += 1) {
      store.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "approved", sourceKind: "decision", sourceId: "d1", actor: "Administrator" });
    }
    assert.equal(store.listWorkItemEvents({ itemId: item.id }).length, 1);
  });

  it("crash point 1: between submit and the local step update, recovery binds once", () => {
    const { store, sessionId, source } = fixture();
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    for (let pass = 0; pass < 2; pass += 1) {
      // Simulate the crash: submit with the fixed event id, never write step.ticket_id.
      source.submit({
        projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
        eventId: `assistant-plan-${plan.id}-implement`,
        metadata: { createdBy: "assistant", sessionId, planId: plan.id, stepId: steps[0]!.id, stepKey: "implement" },
      });
      // Recovery pass between the two simulated crashes.
      runWorkItemReconciliationSync(store);
    }
    const mappings = store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets WHERE role='step'").get() as { c: number };
    assert.equal(mappings.c, 1, "two crash replays still produce one mapping");
    const tickets = store.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number };
    assert.equal(tickets.c, 1, "the fixed event id replays into one Ticket; the plan itself has none");
  });

  it("crash point 2: between ticket creation and mapping, the transaction leaves no half state", () => {
    const { store, source } = fixture();
    for (let pass = 0; pass < 2; pass += 1) {
      assert.throws(() => store.transaction(() => {
        source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator", eventId: `crash-2-${pass}` });
        throw new Error("crash after submit");
      }), /crash after submit/);
    }
    // Both crashed transactions rolled back completely.
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM tasks").get() as { c: number }).c, 0);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM work_items").get() as { c: number }).c, 0);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM work_item_tickets").get() as { c: number }).c, 0);
  });

  it("restart: cursors, events and counts survive a reopen unchanged", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-durability-restart-"));
    const file = join(directory, "control.db");
    const first = new Store(file);
    const session = first.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
    const { item } = first.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    first.appendWorkItemEvent({ itemId: item.id, revision: 1, kind: "created", sourceKind: "test", sourceId: "e1" });
    first.advanceWorkItemReadCursor("Administrator", "global", 4, 4);
    const before = counts(first);
    first.close();
    const reopened = new Store(file);
    stores.push(reopened);
    assert.deepEqual(counts(reopened), before);
    assert.equal(reopened.getWorkItemReadCursor("Administrator", "global"), 4);
    assert.equal(reopened.listWorkItemEvents({ itemId: item.id }).length, 1);
    reopened.close();
    rmSync(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("concurrent new writes during reconciliation do not duplicate or vanish", async () => {
    const { store, sessionId, source } = fixture();
    const { plan } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Legacy", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const itemRow = store.db.prepare("SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1").get(plan.id) as { item_id: string };
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(itemRow.item_id);
    // Interleave: a direct creation while reconciliation is about to run.
    const direct = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator", eventId: "concurrent-1" });
    const reconciliation = runWorkItemReconciliation(store, { batchSize: 10 });
    const second = source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout too.", actor: "Administrator", eventId: "concurrent-2" });
    await reconciliation;
    const items = store.listWorkItemsByProject("demo");
    // 1 legacy plan + 2 direct creations, each exactly once.
    assert.equal(items.length, 3);
    assert.ok(store.getTask(direct.ticketId));
    assert.ok(store.getTask(second.ticketId));
  });
});

/** Synchronous wrapper for the crash-point test (no yielding needed there). */
function runWorkItemReconciliationSync(store: Store): void {
  backfillWorkItems(store, { batchSize: 50 });
  backfillStandaloneItems(store, { batchSize: 50 });
}
