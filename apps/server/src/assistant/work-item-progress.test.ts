import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { computeWorkItemProgress, type WorkItemStepFact } from "./work-item-progress.js";

const step = (over: Partial<WorkItemStepFact>): WorkItemStepFact => ({
  stepId: "s", stepKey: "k", title: "step", latestTicketState: null,
  deliveredWithValidEvidence: false, hasValidReplacement: false, necessary: true, runningState: null,
  ...over,
});

describe("work-item progress", () => {
  it("counts only latest valid deliveries of necessary steps", () => {
    const progress = computeWorkItemProgress([
      step({ stepId: "1", title: "A", latestTicketState: "DELIVERED", deliveredWithValidEvidence: true }),
      step({ stepId: "2", title: "B", latestTicketState: "RUNNING", runningState: "RUNNING" }),
      step({ stepId: "3", title: "C", latestTicketState: null }),
      step({ stepId: "4", title: "D", latestTicketState: null }),
    ]);
    assert.equal(progress.done, 1);
    assert.equal(progress.total, 4);
    assert.equal(progress.currentAction, "正在执行「B」");
    assert.equal(progress.nextAction, "下一步：「B」");
  });

  it("ignores failed, skipped, cancelled and withdrawn attempts", () => {
    const progress = computeWorkItemProgress([
      step({ stepId: "1", title: "A", latestTicketState: "FAILED", deliveredWithValidEvidence: false }),
      step({ stepId: "2", title: "B", latestTicketState: "CANCELLED", deliveredWithValidEvidence: false }),
      step({ stepId: "3", title: "C", latestTicketState: "DELIVERED", deliveredWithValidEvidence: false }), // withdrawn evidence
    ]);
    assert.equal(progress.done, 0);
    assert.equal(progress.total, 3);
    assert.equal(progress.awaitingOverallAcceptance, false);
  });

  it("an old failed attempt never overrides the latest valid delivery", () => {
    // Backend hands the LATEST attempt state; a step whose latest is DELIVERED+valid counts even
    // though an earlier attempt failed.
    const progress = computeWorkItemProgress([
      step({ stepId: "1", title: "A", latestTicketState: "DELIVERED", deliveredWithValidEvidence: true }),
    ]);
    assert.equal(progress.done, 1);
    assert.equal(progress.total, 1);
    assert.equal(progress.awaitingOverallAcceptance, true);
    assert.equal(progress.currentAction, null);
    assert.equal(progress.nextAction, null);
  });

  it("excludes non-necessary steps from the denominator", () => {
    const progress = computeWorkItemProgress([
      step({ stepId: "1", title: "A", latestTicketState: "DELIVERED", deliveredWithValidEvidence: true }),
      step({ stepId: "2", title: "extra", latestTicketState: "FAILED", necessary: false }),
    ]);
    assert.equal(progress.done, 1);
    assert.equal(progress.total, 1);
  });

  it("no steps means null done/total, never zero", () => {
    const progress = computeWorkItemProgress([]);
    assert.equal(progress.done, null);
    assert.equal(progress.total, null);
    assert.equal(progress.currentAction, null);
    assert.equal(progress.nextAction, null);
  });

  it("shows the verifying step and parallel steps", () => {
    const progress = computeWorkItemProgress([
      step({ stepId: "1", title: "A", latestTicketState: "VERIFYING", runningState: "VERIFYING" }),
      step({ stepId: "2", title: "B", latestTicketState: "RUNNING", runningState: "RUNNING" }),
      step({ stepId: "3", title: "C", latestTicketState: "RUNNING", runningState: "RUNNING" }),
    ]);
    assert.equal(progress.verifyingStep, "A");
    assert.deepEqual(progress.parallelStepTitles, ["B", "C"]);
    assert.equal(progress.currentAction, "正在验证「A」");
  });

  it("steps done but overall acceptance missing is not complete", () => {
    const progress = computeWorkItemProgress([
      step({ stepId: "1", title: "A", latestTicketState: "DELIVERED", deliveredWithValidEvidence: true }),
      step({ stepId: "2", title: "B", latestTicketState: "DELIVERED", deliveredWithValidEvidence: true }),
    ]);
    assert.equal(progress.done, 2);
    assert.equal(progress.total, 2);
    assert.equal(progress.awaitingOverallAcceptance, true);
    assert.equal(progress.nextAction, null, "no next step until overall acceptance exists");
  });
});
