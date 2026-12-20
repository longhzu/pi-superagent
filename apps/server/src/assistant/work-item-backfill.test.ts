import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { backfillWorkItems } from "./work-item-backfill.js";

// P0-023: resumable, idempotent backfill of legacy plans into work items.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-backfill-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, sessionId: session.id };
}

/** Removes the P0-014 registration of a plan so it looks like a pre-ledger legacy plan. */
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

function legacyPlan(store: Store, sessionId: string, title: string, opts: { projectId?: string; userMessage?: boolean } = {}): string {
  const projectId = opts.projectId ?? "demo";
  const { plan } = store.createAssistantPlan({
    sessionId, projectId, actor: "Administrator", title, summary: `summary of ${title}`,
    steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
  });
  if (opts.userMessage !== false) {
    store.appendAssistantMessage({
      sessionId, actor: "Administrator", role: "user", kind: "text",
      content: `original words for ${title}`, contextDigest: "a".repeat(64),
    });
  }
  unbindPlan(store, plan.id);
  return plan.id;
}

describe("work-item backfill (P0-023)", () => {
  it("creates one item and revision per eligible plan, with the provable original text", () => {
    const { store, sessionId } = fixture();
    const planId = legacyPlan(store, sessionId, "Ship it");
    const report = backfillWorkItems(store);
    assert.equal(report.processed, 1);
    assert.equal(report.created, 1);
    assert.equal(report.historySummary, 0, "the session has exactly one provable user message");
    assert.equal(report.complete, true);
    const items = store.listWorkItemsByProject("demo");
    assert.equal(items.length, 1);
    const item = items[0]!;
    assert.equal(item.originKind, "assistant_plan");
    assert.equal(item.originKey, planId);
    assert.equal(item.originalRequest, "original words for Ship it");
    const revision = store.latestWorkItemRevision(item.id)!;
    assert.equal(revision.planId, planId);
    assert.equal(revision.revision, 1);
  });

  it("marks an unprovable plan as a history summary instead of inventing words", () => {
    // A session with no user message at all.
    const directory = mkdtempSync(join(tmpdir(), "superagent-backfill-summary-"));
    const store = new Store(join(directory, "control.db"));
    stores.push(store);
    const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
    const { plan } = store.createAssistantPlan({
      sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Legacy", summary: "model summary",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    unbindPlan(store, plan.id);
    const report = backfillWorkItems(store);
    assert.equal(report.created, 1);
    assert.equal(report.historySummary, 1);
    const item = store.listWorkItemsByProject("demo")[0]!;
    assert.equal(item.originalRequest, null, "the model summary must not become the original request");
    const events = store.listWorkItemEvents({ itemId: item.id, kind: "history_summary" });
    assert.equal(events.length, 1);
  });

  it("is idempotent: a full repeat changes nothing", () => {
    const { store, sessionId } = fixture();
    legacyPlan(store, sessionId, "Ship it");
    const first = backfillWorkItems(store);
    assert.equal(first.created, 1);
    const second = backfillWorkItems(store);
    assert.equal(second.processed, 0);
    assert.equal(second.created, 0);
    assert.equal(second.existing, 0);
    assert.equal(second.complete, true);
    assert.equal(store.listWorkItemsByProject("demo").length, 1);
  });

  it("resumes in batches from the breakpoint", () => {
    const { store, sessionId } = fixture();
    legacyPlan(store, sessionId, "A");
    legacyPlan(store, sessionId, "B");
    legacyPlan(store, sessionId, "C");
    const first = backfillWorkItems(store, { batchSize: 2 });
    assert.equal(first.processed, 2);
    assert.equal(first.complete, false);
    assert.ok(first.resumeAfterPlanId);
    const second = backfillWorkItems(store, { batchSize: 2 });
    assert.equal(second.processed, 1);
    assert.equal(second.complete, true);
    assert.equal(store.listWorkItemsByProject("demo").length, 3);
  });

  it("leaves old tables, plan status, steps and events unchanged", () => {
    const { store, sessionId } = fixture();
    const { plan, steps } = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "Keep me", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    unbindPlan(store, plan.id);
    const plansBefore = (store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plans").get() as { c: number }).c;
    const stepsBefore = (store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plan_steps").get() as { c: number }).c;
    const eventsBefore = (store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plan_events").get() as { c: number }).c;
    backfillWorkItems(store);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plans").get() as { c: number }).c, plansBefore);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plan_steps").get() as { c: number }).c, stepsBefore);
    assert.equal((store.db.prepare("SELECT COUNT(*) AS c FROM assistant_plan_events").get() as { c: number }).c, eventsBefore);
    assert.equal(store.getAssistantPlan(plan.id)?.status, "ACTIVE");
    assert.equal(store.listAssistantPlanSteps(plan.id).length, steps.length);
  });

  it("does not merge plans by title similarity", () => {
    const { store, sessionId } = fixture();
    legacyPlan(store, sessionId, "Ship it");
    legacyPlan(store, sessionId, "Ship it");
    const report = backfillWorkItems(store);
    assert.equal(report.created, 2, "two plans with the same title stay two items");
    assert.equal(store.listWorkItemsByProject("demo").length, 2);
  });
});
