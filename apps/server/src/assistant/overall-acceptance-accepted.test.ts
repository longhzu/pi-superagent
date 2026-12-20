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
  const directory = mkdtempSync(join(tmpdir(), "pi-acc-accepted-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedDeliveredItem(store: Store, source: LocalPanelSource, eventId: string) {
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${eventId}`, title: `t-${eventId}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ticket = source.submit({ projectId: "demo", requestText: `Request ${eventId} with enough length`, actor: "Administrator", eventId });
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

describe("overall acceptance derives ACCEPTED (P1-015)", () => {
  it("a passed overall acceptance derives the single ACCEPTED state", () => {
    const { store, source } = fixture();
    const { itemId, revision } = seedDeliveredItem(store, source, "a");
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, true);
    const projected = projectWorkItem(store, itemId, 0)!;
    assert.equal(projected.state, "ACCEPTED", `expected ACCEPTED, got ${projected.state}`);
  });

  it("a bare DELIVERED without evidence or review is not ACCEPTED", () => {
    const { store, source } = fixture();
    const reg = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-bare", title: "bare", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const revision = store.latestWorkItemRevision(reg.item.id)!;
    const ticket = source.submit({ projectId: "demo", requestText: "A bare request with enough length", actor: "Administrator", eventId: "bare" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
      .run(reg.item.id, revision.revision, ticket.ticketId);
    // Only the state is DELIVERED; no evidence, no review report.
    store.updateTask(ticket.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    assert.notEqual(projectWorkItem(store, reg.item.id, 0)!.state, "ACCEPTED", "a bare DELIVERED is not ACCEPTED");
  });

  it("an invalidation after a pass requires re-verification and is no longer ACCEPTED", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedDeliveredItem(store, source, "a");
    executeOverallAcceptance(store, itemId, revision);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    // Invalidate the evidence after the pass.
    store.recordDeliveryFact({
      ticketId, kind: "delivery_invalidated", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: "invalidate-after-pass",
    });
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    assert.notEqual(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED", "invalidation removes ACCEPTED");
    const failed = executeOverallAcceptance(store, itemId, revision);
    assert.equal(failed.passed, false);
    // Restoring the old facts cannot silently resurrect the old pass; re-running acceptance is a
    // new explicit conclusion and never erases the intervening failure.
    store.db.prepare("UPDATE evidence SET valid=1 WHERE ticket_id=?").run(ticketId);
    store.recordDeliveryFact({
      ticketId, kind: "delivered", finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      sourceId: "replace-after-pass",
    });
    assert.notEqual(
      projectWorkItem(store, itemId, 0)!.state,
      "ACCEPTED",
      JSON.stringify(store.listWorkItemEvents({ itemId }).map((event) => ({
        seq: event.seq, kind: event.kind, payload: event.payload,
      }))),
    );
    const recovered = executeOverallAcceptance(store, itemId, revision);
    assert.equal(recovered.passed, true);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    const outcomes = store.listWorkItemEvents({ itemId })
      .filter((event) => event.kind === "overall_acceptance_passed" || event.kind === "overall_acceptance_failed")
      .map((event) => event.kind);
    assert.deepEqual(outcomes, [
      "overall_acceptance_passed", "overall_acceptance_failed", "overall_acceptance_passed",
    ]);
  });

  it("a replay of the overall acceptance is idempotent", () => {
    const { store, source } = fixture();
    const { itemId, revision } = seedDeliveredItem(store, source, "a");
    executeOverallAcceptance(store, itemId, revision);
    const afterFirst = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_passed" }).length;
    executeOverallAcceptance(store, itemId, revision);
    const afterSecond = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_passed" }).length;
    assert.equal(afterFirst, afterSecond, "the unique source id makes a replay append nothing");
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
  });

  it("does not resurrect an old pass when the later failure lies beyond 100 item events", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedDeliveredItem(store, source, "long-history");
    executeOverallAcceptance(store, itemId, revision);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    for (let index = 0; index < 120; index += 1) {
      store.appendWorkItemEvent({
        itemId, revision, kind: "diagnostic_progress", actor: "system",
        sourceKind: "test", sourceId: `history-${index}`,
      });
    }
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    assert.equal(executeOverallAcceptance(store, itemId, revision).passed, false);
    // Restoring the underlying facts must not skip over the intervening failed conclusion.
    store.db.prepare("UPDATE evidence SET valid=1 WHERE ticket_id=?").run(ticketId);
    assert.notEqual(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
    assert.equal(executeOverallAcceptance(store, itemId, revision).passed, true);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
  });

  it("a step item with all steps delivered but no overall acceptance is not ACCEPTED", () => {
    const { store, source } = fixture();
    const reg = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k-steps", title: "steps", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const revision = store.latestWorkItemRevision(reg.item.id)!;
    // One step ticket, delivered with valid evidence and review, but no overall_acceptance fact.
    const ticket = source.submit({ projectId: "demo", requestText: "A step request with enough length", actor: "Administrator", eventId: "steps" });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step', step_id='s1' WHERE ticket_id=?")
      .run(reg.item.id, revision.revision, ticket.ticketId);
    store.updateTask(ticket.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: "ev-steps", ticketId: ticket.ticketId, kind: "verification_log", path: "v.log", sha256: "c".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: new Date().toISOString(),
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: ticket.ticketId, finalHead: "a".repeat(40), finalTree: "b".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });
    // A step item needs the overall_acceptance fact; the delivered step alone is not ACCEPTED.
    assert.notEqual(projectWorkItem(store, reg.item.id, 0)!.state, "ACCEPTED", "a step item needs overall acceptance");
    // After the overall acceptance passes, it becomes ACCEPTED.
    executeOverallAcceptance(store, reg.item.id, revision.revision);
    assert.equal(projectWorkItem(store, reg.item.id, 0)!.state, "ACCEPTED");
  });

  it("a ticket added after the frozen pass blocks ACCEPTED until overall acceptance runs again", () => {
    const { store, source } = fixture();
    const { itemId, revision } = seedDeliveredItem(store, source, "first");
    executeOverallAcceptance(store, itemId, revision);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");

    const second = source.submit({
      projectId: "demo", requestText: "A newly added necessary step with enough length",
      actor: "Administrator", eventId: "second-step",
    });
    store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step', step_id='second' WHERE ticket_id=?")
      .run(itemId, revision, second.ticketId);
    store.updateTask(second.ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: "ev-second", ticketId: second.ticketId, kind: "verification_log", path: "v2.log", sha256: "d".repeat(64),
      finalHead: "e".repeat(40), finalTree: "f".repeat(40), checkRunId: null, valid: true,
      createdAt: new Date().toISOString(),
    });
    store.saveReviewReport({
      schemaVersion: "0.1", ticketId: second.ticketId, finalHead: "e".repeat(40), finalTree: "f".repeat(40),
      checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
    });

    assert.notEqual(
      projectWorkItem(store, itemId, 0)!.state,
      "ACCEPTED",
      "the old frozen candidate set cannot hide a new delivered step",
    );
    const rerun = executeOverallAcceptance(store, itemId, revision);
    assert.equal(rerun.passed, true);
    assert.equal(projectWorkItem(store, itemId, 0)!.state, "ACCEPTED");
  });
});
