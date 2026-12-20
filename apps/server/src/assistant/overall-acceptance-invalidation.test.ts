import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { projectWorkItem } from "./work-item-projector.js";
import { executeOverallAcceptance } from "./overall-acceptance.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-acc-invalid-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedDeliveredItem(store: Store, source: LocalPanelSource, eventId: string, projectId = "demo") {
  const reg = store.registerWorkItem({
    projectId, originKind: "manual", originKey: `k-${eventId}`, title: `t-${eventId}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ticket = source.submit({ projectId, requestText: `Request ${eventId} with enough length`, actor: "Administrator", eventId });
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step', step_id=? WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, `step-${eventId}`, ticket.ticketId);
  store.updateTask(ticket.ticketId, { state: "DELIVERED", activeAssignmentId: null });
  store.recordEvidence({
    id: `ev-${eventId}`, ticketId: ticket.ticketId, kind: "verification_log", path: "v.log", sha256: "c".repeat(64),
    finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: new Date().toISOString(),
  });
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId: ticket.ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
    checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
  });
  return { itemId: reg.item.id, revision: revision.revision, ticketId: ticket.ticketId };
}

describe("overall acceptance invalidation and re-verification (P1-016)", () => {
  it("an invalidated evidence blocks the derived acceptance and records a failed fact", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedDeliveredItem(store, source, "a");
    executeOverallAcceptance(store, itemId, revision);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    // Invalidate the evidence after the pass.
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    const blocked = projectWorkItem(store, itemId, 0)!;
    assert.notEqual(blocked.state, "ACCEPTED", "invalidation blocks ACCEPTED");
    assert.ok(blocked.blockers.length > 0, "the blocked state is visible");
    // Re-executing records a failed fact, not a silent old pass.
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, false);
    assert.ok(store.listWorkItemEvents({ itemId, kind: "overall_acceptance_failed" }).length >= 1);
  });

  it("re-verification after recovery passes again without deleting the original history", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedDeliveredItem(store, source, "a");
    executeOverallAcceptance(store, itemId, revision);
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    assert.notEqual(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    // Recover the evidence and re-verify.
    store.db.prepare("UPDATE evidence SET valid=1 WHERE ticket_id=?").run(ticketId);
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, true);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    // The original evidence history is preserved (not deleted by the invalidation).
    assert.ok(store.listEvidence(ticketId).length >= 1);
  });

  it("re-verification is not a new goal: the revision and item stay the same", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedDeliveredItem(store, source, "a");
    executeOverallAcceptance(store, itemId, revision);
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    executeOverallAcceptance(store, itemId, revision);
    const items = store.listWorkItemsByProject("demo").filter((i) => i.id === itemId);
    assert.equal(items.length, 1, "re-verification does not create a new goal");
    assert.equal(store.latestWorkItemRevision(itemId)!.revision, revision);
  });

  it("an invalidation does not block unrelated projects", () => {
    const { store, source } = fixture();
    const a = seedDeliveredItem(store, source, "a", "demo");
    const b = seedDeliveredItem(store, source, "b", "other");
    executeOverallAcceptance(store, a.itemId, a.revision);
    executeOverallAcceptance(store, b.itemId, b.revision);
    // Invalidate only project demo's evidence.
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(a.ticketId);
    assert.equal(projectWorkItem(store, a.itemId, 0)!.state !== "ACCEPTED", true, "demo is blocked");
    assert.equal(projectWorkItem(store, b.itemId, 0)!.state, "ACCEPTED", "other stays accepted");
  });
});
