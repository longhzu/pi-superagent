import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { TICKET_STATES, type TicketState } from "@superagent/contracts";
import { resolveWorkItemStatus, type WorkItemFacts } from "./work-item-status.js";

// P0-006: exhaustive truth table over every TicketState and every priority combination.
const base: WorkItemFacts = {
  ticketStates: [], pendingDecisionCount: 0, awaitingOverallAcceptance: false,
  evidenceInvalidated: false, hasValidReplacement: false, cancelled: false,
  runningAfterCancel: 0, acceptanceComplete: false,
};
const facts = (over: Partial<WorkItemFacts>): WorkItemFacts => ({ ...base, ...over });

describe("work-item status resolution", () => {
  it("classifies every known TicketState without silently passing", () => {
    for (const state of TICKET_STATES) {
      const result = resolveWorkItemStatus(facts({ ticketStates: [state as TicketState] }));
      assert.ok(["ACCEPTED", "CANCELLED", "NEEDS_YOU", "BLOCKED", "ACTIVE", "QUEUED"].includes(result.state),
        `${state} must map to a known state, got ${result.state}`);
      if (state === "DELIVERED") {
        // Delivered alone is not acceptance: overall acceptance is still missing -> strict.
        assert.equal(result.state, "BLOCKED");
        assert.ok(result.blockers.includes("待整体验收") || result.blockers.includes("待核实"),
          `DELIVERED without overall acceptance must not pass, got ${JSON.stringify(result)}`);
      }
      if (state === "NEEDS_CLARIFICATION" || state === "AWAITING_CONFIRMATION" || state === "WAITING_USER") {
        assert.equal(result.state, "NEEDS_YOU");
      }
      if (["PREPARING", "RUNNING", "VERIFYING", "REVIEWING", "WAITING_REVIEW", "WAITING_INPUT", "WAITING_TRIGGER"].includes(state)) {
        assert.equal(result.state, "ACTIVE");
      }
      if (["FAILED", "PARTIAL", "PAUSED", "INTERRUPTED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"].includes(state)) {
        assert.equal(result.state, "BLOCKED");
      }
      if (state === "DRAFT" || state === "QUEUED") {
        assert.equal(result.state, "QUEUED");
      }
      if (state === "CANCELLED") {
        // A cancelled ticket alone: cancelled flag drives CANCELLED; without it the ticket is not
        // an explicit item cancellation, so it lands on the strict side.
        assert.ok(result.state === "CANCELLED" || result.state === "BLOCKED");
      }
    }
  });

  it("applies the priority order ACCEPTED > CANCELLED > NEEDS_YOU > BLOCKED > ACTIVE > QUEUED", () => {
    // ACCEPTED beats everything else.
    const accepted = resolveWorkItemStatus(facts({
      ticketStates: ["DELIVERED", "NEEDS_CLARIFICATION"], acceptanceComplete: true,
    }));
    assert.equal(accepted.state, "ACCEPTED");
    // CANCELLED beats NEEDS_YOU when cancelled with in-flight items.
    const cancelled = resolveWorkItemStatus(facts({
      cancelled: true, runningAfterCancel: 2, pendingDecisionCount: 1,
    }));
    assert.equal(cancelled.state, "CANCELLED");
    assert.equal(cancelled.runningCount, 2);
    assert.match(cancelled.note ?? "", /仍有 2 项在执行/);
    // NEEDS_YOU beats BLOCKED.
    const needsYou = resolveWorkItemStatus(facts({
      ticketStates: ["FAILED", "NEEDS_CLARIFICATION"], pendingDecisionCount: 1,
    }));
    assert.equal(needsYou.state, "NEEDS_YOU");
    // NEEDS_YOU beats ACTIVE.
    assert.equal(resolveWorkItemStatus(facts({ ticketStates: ["RUNNING", "WAITING_USER"], pendingDecisionCount: 1 })).state, "NEEDS_YOU");
    // BLOCKED beats ACTIVE.
    assert.equal(resolveWorkItemStatus(facts({ ticketStates: ["RUNNING", "FAILED"] })).state, "BLOCKED");
    // ACTIVE beats QUEUED.
    assert.equal(resolveWorkItemStatus(facts({ ticketStates: ["QUEUED", "RUNNING"] })).state, "ACTIVE");
  });

  it("keeps a valid replacement from re-blocking, and an unknown state strict", () => {
    const replaced = resolveWorkItemStatus(facts({ ticketStates: ["FAILED"], hasValidReplacement: true, awaitingOverallAcceptance: true }));
    assert.equal(replaced.state, "BLOCKED");
    assert.deepEqual(replaced.blockers, ["待整体验收"], "a replaced failure must not stay a blocker");
    assert.equal(replaced.phase, "待整体验收");
    // Unknown state: strict BLOCKED, never a silent pass.
    const unknown = resolveWorkItemStatus(facts({ ticketStates: ["SOMETHING_NEW" as TicketState] }));
    assert.equal(unknown.state, "BLOCKED");
    assert.ok(unknown.blockers.some((b) => b.includes("待核实")));
  });

  it("reports the overall-acceptance gap without calling it complete", () => {
    const result = resolveWorkItemStatus(facts({ ticketStates: ["DELIVERED"], awaitingOverallAcceptance: true }));
    assert.equal(result.state, "BLOCKED");
    assert.ok(result.blockers.includes("待整体验收"));
    assert.notEqual(result.phase, "已验收");
  });

  it("cancelled with in-flight keeps the running count visible", () => {
    const result = resolveWorkItemStatus(facts({ cancelled: true, runningAfterCancel: 1, ticketStates: ["RUNNING"] }));
    assert.equal(result.state, "CANCELLED");
    assert.equal(result.runningCount, 1);
    assert.match(result.note ?? "", /仍有 1 项在执行/);
  });

  it("empty facts are QUEUED, never ACCEPTED", () => {
    const result = resolveWorkItemStatus(facts({}));
    assert.equal(result.state, "QUEUED");
  });
});
