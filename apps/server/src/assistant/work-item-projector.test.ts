import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { afterEach, describe, it } from "vitest";
import { Store } from "../store/store.js";
import { LocalPanelSource } from "../source/local-panel-source.js";
import { projectWorkItem } from "./work-item-projector.js";
import { executeOverallAcceptance } from "./overall-acceptance.js";

// P0-031/032: state, blockers, counts, progress and safe action/evidence text from one batched read.
const stores: Store[] = [];
afterEach(() => { while (stores.length) stores.pop()?.close(); });

function planFixture(steps: number = 1): { store: Store; itemId: string; ticketIds: string[]; stepIds: string[] } {
  const directory = mkdtempSync(join(tmpdir(), "superagent-projector-"));
  const store = new Store(join(directory, "control.db"));
  stores.push(store);
  const session = store.openAssistantSession({ scope: "project", projectId: "demo", actor: "Administrator", registeredProjectIds: ["demo"] });
  const planSteps = Array.from({ length: steps }, (_, index) => ({
    stepKey: `s${index}`, title: `Step ${index + 1}`, instruction: `Do the work of step ${index + 1}.`,
    purpose: "implementation" as const, dependsOn: index === 0 ? [] : [`s${index - 1}`],
  }));
  const { plan, steps: created } = store.createAssistantPlan({
    sessionId: session.id, projectId: "demo", actor: "Administrator", title: "Ship it", summary: "plan", steps: planSteps,
  });
  const item = store.listWorkItemsByProject("demo")[0]!;
  const source = new LocalPanelSource(store);
  const ticketIds: string[] = [];
  created.forEach((step, index) => {
    const submitted = source.submit({
      projectId: "demo", requestText: `Do the work of step ${index + 1}.`, actor: "Administrator",
      eventId: `assistant-plan-${plan.id}-${step.stepKey}`,
      metadata: { createdBy: "assistant", sessionId: session.id, planId: plan.id, stepId: step.id, stepKey: step.stepKey },
    });
    store.updateAssistantPlanStep(step.id, { ticketId: submitted.ticketId });
    ticketIds.push(submitted.ticketId);
  });
  return { store, itemId: item.id, ticketIds, stepIds: created.map((s) => s.id) };
}

function markDelivered(store: Store, ticketId: string, itemId: string): void {
  const head = "a".repeat(40);
  const tree = "b".repeat(40);
  store.updateTask(ticketId, { state: "DELIVERED", activeAssignmentId: null });
  store.recordEvidence({
    id: randomUUID(), ticketId, kind: "verification_log", path: "v.log", sha256: "a".repeat(64),
    finalHead: head, finalTree: tree, checkRunId: null, valid: true, createdAt: new Date().toISOString(),
  });
  store.saveReviewReport({
    schemaVersion: "0.1", ticketId, finalHead: head, finalTree: tree,
    checkRunIds: [], overall: "PASS", acceptance: [{ id: "A1", status: "PASS", reason: "ok" }], issues: [],
  });
  store.recordDeliveryFact({ ticketId, kind: "delivered", finalHead: head, finalTree: tree, sourceId: `delivery:${ticketId}:${head}:${tree}` });
  void itemId;
}

describe("work-item projection (P0-031/032)", () => {
  it("projects a running plan as ACTIVE with the real current action", () => {
    const { store, itemId, ticketIds } = planFixture(2);
    store.updateTask(ticketIds[0]!, { state: "RUNNING" });
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.state, "ACTIVE");
    assert.equal(projected.done, 0);
    assert.equal(projected.total, 2);
    assert.match(projected.currentAction ?? "", /正在执行「Step 1」/);
    assert.equal(projected.nextActor, "system");
  });

  it("shows the verifying step and parallel steps", () => {
    const { store, itemId, ticketIds } = planFixture(3);
    store.updateTask(ticketIds[0]!, { state: "VERIFYING" });
    store.updateTask(ticketIds[1]!, { state: "RUNNING" });
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.phase, "正在验证");
    assert.match(projected.currentAction ?? "", /正在验证「Step 1」/);
    assert.ok(projected.runningCount >= 1);
  });

  it("failed steps without replacement are BLOCKED with visible blockers", () => {
    const { store, itemId, ticketIds } = planFixture(1);
    store.updateTask(ticketIds[0]!, { state: "FAILED" });
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.state, "BLOCKED");
    assert.ok(projected.blockers.length > 0);
  });

  it("all steps delivered without overall acceptance reports the gap, not completion", () => {
    const { store, itemId, ticketIds } = planFixture(2);
    for (const ticketId of ticketIds) markDelivered(store, ticketId, itemId);
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.done, 2);
    assert.equal(projected.total, 2);
    assert.equal(projected.awaitingOverallAcceptance, true);
    assert.notEqual(projected.state, "ACCEPTED");
    assert.ok(projected.blockers.includes("待整体验收"));
  });

  it("overall acceptance present turns the item ACCEPTED", () => {
    const { store, itemId, ticketIds } = planFixture(1);
    markDelivered(store, ticketIds[0]!, itemId);
    const revision = store.latestWorkItemRevision(itemId)!.revision;
    const execution = executeOverallAcceptance(store, itemId, revision);
    assert.equal(execution.passed, true);
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.state, "ACCEPTED");
    assert.equal(projected.awaitingOverallAcceptance, false);
  });

  it("cancelled with in-flight items keeps the running count and the honest note", () => {
    const { store, itemId, ticketIds } = planFixture(1);
    store.updateTask(ticketIds[0]!, { state: "RUNNING" });
    store.db.prepare("INSERT INTO work_item_events(item_id, revision, actor, kind, occurred_at, source_kind, source_id) VALUES (?, 1, 'Administrator', 'plan_cancelled', datetime('now'), 'plan', 'plan:x:cancelled')").run(itemId);
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.state, "CANCELLED");
    assert.equal(projected.runningCount, 1);
    assert.match(projected.note ?? "", /仍有 1 项在执行/);
  });

  it("an item without steps has null done/total, never 0", () => {
    const directory = mkdtempSync(join(tmpdir(), "superagent-projector-nosteps-"));
    const store = new Store(join(directory, "control.db"));
    stores.push(store);
    const { item } = store.registerWorkItem({
      projectId: "demo", originKind: "manual", originKey: "k1", title: "t", goal: "g", acceptance: [], ownerActor: "Administrator",
    });
    const projected = projectWorkItem(store, item.id)!;
    assert.equal(projected.done, null);
    assert.equal(projected.total, null);
    assert.equal(projected.state, "QUEUED");
  });

  it("waiting conditions are not auto-counted as user todos", () => {
    const { store, itemId, ticketIds } = planFixture(1);
    store.updateTask(ticketIds[0]!, { state: "WAITING_INPUT" });
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.pendingDecisionCount, 0);
    assert.equal(projected.state, "ACTIVE");
    // An explicit real decision count is honoured, never guessed.
    const withDecision = projectWorkItem(store, itemId, 1)!;
    assert.equal(withDecision.pendingDecisionCount, 1);
    assert.equal(withDecision.state, "NEEDS_YOU");
  });

  it("evidence references are safe and contain no absolute paths", () => {
    const { store, itemId, ticketIds } = planFixture(1);
    markDelivered(store, ticketIds[0]!, itemId);
    const projected = projectWorkItem(store, itemId)!;
    for (const ref of projected.evidenceRefs) {
      assert.ok(!ref.includes("C:\\"));
      assert.ok(!ref.includes("/home/"));
      assert.ok(ref.startsWith(itemId));
    }
  });

  it("reports the newest fact on a long-lived item instead of the end of an oldest-first page", () => {
    const { store, itemId } = planFixture(1);
    const newestAt = "2026-12-16T08:00:00.000Z";
    for (let index = 0; index < 205; index += 1) {
      store.appendWorkItemEvent({
        itemId, revision: 1, kind: `progress_${index}`, actor: "system",
        sourceKind: "test", sourceId: `progress-${index}`,
        occurredAt: index === 204 ? newestAt : "2026-12-16T07:00:00.000Z",
      });
    }
    const projected = projectWorkItem(store, itemId)!;
    assert.equal(projected.lastFact, "progress_204");
    assert.equal(projected.factAt, newestAt);
  });

  it("an unknown ticket state is strict, never a silent pass", () => {
    const { store, itemId, ticketIds } = planFixture(1);
    store.db.prepare("UPDATE tasks SET state='SOME_FUTURE_STATE' WHERE id=?").run(ticketIds[0]!);
    const projected = projectWorkItem(store, itemId)!;
    assert.ok(["BLOCKED", "QUEUED"].includes(projected.state));
    assert.notEqual(projected.state, "ACCEPTED");
  });

  it("an unknown item returns null", () => {
    const { store } = planFixture(1);
    assert.equal(projectWorkItem(store, "W-missing"), null);
  });
});
