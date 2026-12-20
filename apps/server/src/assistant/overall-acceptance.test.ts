import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { buildOverallAcceptanceSpec, evaluateOverallAcceptance, executeOverallAcceptance } from "./overall-acceptance.js";

const cleanups: Array<() => void> = [];
afterEach(() => { while (cleanups.length) cleanups.pop()!(); });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "pi-overall-acc-"));
  const store = new Store(join(directory, "control.db"));
  cleanups.push(() => { store.close(); rmSync(directory, { recursive: true, force: true }); });
  return { store, source: new LocalPanelSource(store) };
}

function seedItemWithStep(store: Store, source: LocalPanelSource, eventId: string) {
  const reg = store.registerWorkItem({
    projectId: "demo", originKind: "manual", originKey: `k-${eventId}`, title: `t-${eventId}`, goal: "g", acceptance: [], ownerActor: "Administrator",
  });
  const revision = store.latestWorkItemRevision(reg.item.id)!;
  const ticket = source.submit({ projectId: "demo", requestText: `Request ${eventId} with enough length`, actor: "Administrator", eventId });
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='step', step_id=? WHERE ticket_id=?")
    .run(reg.item.id, revision.revision, `step-${eventId}`, ticket.ticketId);
  return { itemId: reg.item.id, revision: revision.revision, ticketId: ticket.ticketId };
}

function deliver(store: Store, ticketId: string, head = "a".repeat(40), tree = "b".repeat(40)) {
  store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
  store.recordEvidence({
    id: `ev-${ticketId}`, ticketId, kind: "verification_log", path: "v.log", sha256: "c".repeat(64),
    finalHead: head, finalTree: tree, checkRunId: null, valid: true, createdAt: new Date().toISOString(),
  });
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId, finalHead: head, finalTree: tree,
    checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
  });
}

describe("overall acceptance contract (P1-012)", () => {
  it("a single DELIVERED ticket is not combined pass without review and evidence", () => {
    const { store, source } = fixture();
    const { itemId, ticketId } = seedItemWithStep(store, source, "a");
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    const spec = buildOverallAcceptanceSpec(store, itemId);
    assert.equal(spec.complete, true);
    const result = evaluateOverallAcceptance(store, spec);
    assert.equal(result.passed, false);
    assert.ok(result.missingRequired.length > 0, "required candidates are missing");
  });

  it("all steps delivered with valid evidence and review pass", () => {
    const { store, source } = fixture();
    const { itemId, ticketId } = seedItemWithStep(store, source, "a");
    deliver(store, ticketId);
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const result = evaluateOverallAcceptance(store, spec);
    assert.equal(result.passed, true, `expected pass, got ${JSON.stringify(result)}`);
  });

  it("a missing required artefact yields a clear reason", () => {
    const { store, source } = fixture();
    const { itemId, ticketId } = seedItemWithStep(store, source, "a");
    // Deliver without a review report: the review candidate is missing.
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    store.recordEvidence({
      id: "ev-x", ticketId, kind: "verification_log", path: "v.log", sha256: "c".repeat(64),
      finalHead: "a".repeat(40), finalTree: "b".repeat(40), checkRunId: null, valid: true, createdAt: new Date().toISOString(),
    });
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const result = evaluateOverallAcceptance(store, spec);
    assert.equal(result.passed, false);
    assert.ok(result.reasons.some((r) => r.includes("review:")), "the missing review is named");
  });

  it("an invalidated ticket does not pass even when the plan was completed", () => {
    const { store, source } = fixture();
    const { itemId, ticketId } = seedItemWithStep(store, source, "a");
    deliver(store, ticketId);
    // Invalidate the evidence: the step candidate no longer passes.
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const result = evaluateOverallAcceptance(store, spec);
    assert.equal(result.passed, false);
  });

  it("an item with no revision yields a non-complete spec and no executable acceptance", () => {
    const { store } = fixture();
    const spec = buildOverallAcceptanceSpec(store, "W-missing");
    assert.equal(spec.complete, false);
    const result = evaluateOverallAcceptance(store, spec);
    assert.equal(result.passed, false);
    assert.ok(result.reasons.some((r) => r.includes("无法列全")));
  });

  it("the candidate set enumerates steps, review and evidence", () => {
    const { store, source } = fixture();
    const { itemId } = seedItemWithStep(store, source, "a");
    const spec = buildOverallAcceptanceSpec(store, itemId);
    const kinds = new Set(spec.candidates.map((c) => c.kind));
    assert.ok(kinds.has("step"), "a step candidate exists");
    assert.ok(kinds.has("review"), "a review candidate exists");
    assert.ok(kinds.has("evidence"), "an evidence candidate exists");
    assert.ok(spec.candidates.every((c) => c.required), "all enumerated candidates are required");
  });
});

describe("execute overall acceptance (P1-014)", () => {
  it("all candidates pass yields a passed execution and an overall_acceptance_passed fact", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithStep(store, source, "a");
    deliver(store, ticketId);
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, true, `expected pass, got ${JSON.stringify(execution)}`);
    assert.equal(execution.incomplete, false);
    const facts = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_passed" });
    assert.equal(facts.length, 1);
  });

  it("any failure yields clear reasons and an overall_acceptance_failed fact", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithStep(store, source, "a");
    store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, false);
    assert.ok(execution.reasons.length > 0);
    assert.ok(execution.missingRequired.length > 0);
    const facts = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_failed" });
    assert.equal(facts.length, 1);
  });

  it("a replay reuses the same source id and appends nothing new", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithStep(store, source, "a");
    deliver(store, ticketId);
    executeOverallAcceptance(store, itemId, revision);
    const afterFirst = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_passed" }).length;
    executeOverallAcceptance(store, itemId, revision);
    const afterSecond = store.listWorkItemEvents({ itemId, kind: "overall_acceptance_passed" }).length;
    assert.equal(afterFirst, afterSecond, "the unique source id makes a replay append nothing");
  });

  it("a post-freeze invalidation surfaces as a failed execution", () => {
    const { store, source } = fixture();
    const { itemId, revision, ticketId } = seedItemWithStep(store, source, "a");
    deliver(store, ticketId);
    // Freeze first with a passing set.
    executeOverallAcceptance(store, itemId, revision);
    // Then invalidate the evidence; a new execution must fail.
    store.db.prepare("UPDATE evidence SET valid=0 WHERE ticket_id=?").run(ticketId);
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, false, "invalidation after the freeze is reflected");
  });
});
