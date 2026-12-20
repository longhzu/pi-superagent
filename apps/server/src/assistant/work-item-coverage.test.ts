import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { backfillStandaloneItems, backfillWorkItems, readBackfillCoverage } from "./work-item-backfill.js";

// P0-026: isolation list and coverage marker; nothing is silently dropped.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function fixture(): { store: Store; sessionId: string; source: LocalPanelSource } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-coverage-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo", "other"] });
  return { store, sessionId: session.id, source: new LocalPanelSource(store) };
}

describe("backfill coverage and quarantine (P0-026)", () => {
  it("reports complete coverage when everything is safely attributed", () => {
    const { store } = fixture();
    store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g",
      acceptance: [], ownerActor: "Administrator",
    });
    const coverage = readBackfillCoverage(store);
    assert.equal(coverage.coverage, "complete");
    assert.deepEqual(coverage.quarantined, []);
    assert.deepEqual(coverage.countsByProject, [{ projectId: "demo", items: 1 }]);
  });

  it("quarantines an ownerless item without dropping it", () => {
    const { store } = fixture();
    // A record with no proven owner (e.g. registered by an unprovable path).
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at)
      VALUES ('W-orphan', 'demo', NULL, 'manual', 'k-orphan', 'unattributed', datetime('now'))`).run();
    const coverage = readBackfillCoverage(store);
    assert.equal(coverage.coverage, "partial");
    assert.ok(coverage.quarantined.some((q) => q.kind === "missing_reference" && q.internalReason.includes("W-orphan")));
    // The row survives; only the summary is safe.
    assert.ok(store.getWorkItem("W-orphan"));
    assert.ok(coverage.quarantined.every((q) => !q.publicSummary.includes("unattributed")));
  });

  it("quarantines a step Ticket whose claim conflicts with its mapped item", () => {
    const { store, sessionId, source } = fixture();
    // Plan A dispatches a Ticket that maps to A's item.
    const planA = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "A", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const submitted = source.submit({
      projectId: "demo", requestText: "Do the implementation work for the plan step.", actor: "Administrator",
      eventId: `assistant-plan-${planA.plan.id}-implement`,
      metadata: { createdBy: "assistant", sessionId, planId: planA.plan.id, stepId: planA.steps[0]!.id, stepKey: "implement" },
    });
    // Plan B's step column also claims the same Ticket: one Ticket, two claims.
    const planB = store.createAssistantPlan({
      sessionId, projectId: "demo", actor: "Administrator", title: "B", summary: "s",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    store.updateAssistantPlanStep(planB.steps[0]!.id, { ticketId: submitted.ticketId });
    // B keeps its registered item/revision; only the step claim conflicts with the mapping.
    const coverage = readBackfillCoverage(store);
    assert.equal(coverage.coverage, "partial");
    assert.ok(coverage.quarantined.some((q) => q.kind === "multi_ticket_item" && q.internalReason.includes(submitted.ticketId)));
    // Nothing was dropped: both claims remain visible internally.
    assert.ok(store.db.prepare("SELECT 1 FROM assistant_plan_steps WHERE id=?").get(planB.steps[0]!.id));
  });

  it("keeps coverage partial while unmapped legacy tasks remain, and counts visible projects", () => {
    const { store, source } = fixture();
    source.submit({ projectId: "demo", requestText: "Prevent duplicate orders in checkout.", actor: "Administrator", eventId: "cov-1" });
    // Remove the P0-016 registration to simulate an un-backfilled legacy task.
    const item = store.listWorkItemsByProject("demo")[0]!;
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(item.id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(item.id);
    const coverage = readBackfillCoverage(store);
    assert.equal(coverage.coverage, "partial");
    // After the standalone backfill, coverage completes.
    const report = backfillStandaloneItems(store);
    assert.equal(report.created, 1);
    assert.equal(readBackfillCoverage(store).coverage, "complete");
  });

  it("history summaries keep coverage partial", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-coverage-summary-"));
    const store = new Store(join(directory, "control.db"));
    stores.push(store);
    const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
    const { plan } = store.createAssistantPlan({
      sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Legacy", summary: "model summary",
      steps: [{ stepKey: "implement", title: "Implement", instruction: "Do the implementation work.", purpose: "implementation", dependsOn: [] }],
    });
    const itemRow = store.db.prepare("SELECT item_id FROM work_item_revisions WHERE plan_id=? ORDER BY revision DESC LIMIT 1").get(plan.id) as { item_id: string };
    store.db.prepare("DELETE FROM work_item_events WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_tickets WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_item_revisions WHERE item_id=?").run(itemRow.item_id);
    store.db.prepare("DELETE FROM work_items WHERE id=?").run(itemRow.item_id);
    const backfill = backfillWorkItems(store);
    assert.equal(backfill.historySummary, 1);
    assert.equal(readBackfillCoverage(store).coverage, "partial");
  });

  it("quarantine reasons never leak another project's titles", () => {
    const { store } = fixture();
    store.db.prepare(`INSERT INTO work_items(id, project_id, owner_actor, origin_kind, origin_key, title, created_at)
      VALUES ('W-secret', 'other', NULL, 'manual', 'k-secret', 'Top secret other-project title', datetime('now'))`).run();
    const coverage = readBackfillCoverage(store);
    const serialized = JSON.stringify(coverage.quarantined.map((q) => q.publicSummary));
    assert.ok(!serialized.includes("Top secret"));
    // Internal reasons keep the id for audit only.
    assert.ok(coverage.quarantined.some((q) => q.internalReason.includes("W-secret")));
  });
});
