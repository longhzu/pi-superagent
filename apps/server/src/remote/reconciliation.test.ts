import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { canonicalJson, sha256, type DaemonEvidenceSubmission } from "@superagent/contracts";
import { expiredWhileOffline, planReconnect, planeUnreachableDecision } from "./reconciliation.js";

function submit(overrides: Partial<DaemonEvidenceSubmission> = {}): DaemonEvidenceSubmission {
  const payload = {
    assignmentId: overrides.assignmentId ?? "a1",
    daemonId: "d1",
    leaseGeneration: overrides.leaseGeneration ?? 3,
    finalHead: "b".repeat(40),
    finalTree: "c".repeat(40),
    changedFiles: ["src/a.ts"],
    checkRuns: [],
    report: { summary: "s", acceptance: [] },
    usage: { input: 1, output: 1, total: 2 },
    // Overrides must reach the payload before hashing, otherwise two "different" results share a digest
    // and the conflict test proves nothing.
    ...overrides,
  };
  const digested = { ...payload } as Partial<DaemonEvidenceSubmission>;
  delete digested.submissionDigest;
  delete digested.submittedAt;
  return { ...payload, submissionDigest: sha256(canonicalJson(digested)), submittedAt: "2026-11-26T10:00:00.000Z" } as DaemonEvidenceSubmission;
}

describe("planReconnect (S54, S55)", () => {
  it("refuses to re-apply a submission that was already recorded", () => {
    const actions = planReconnect([
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 3, submission: submit(), recorded: true },
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 3, submission: submit(), recorded: false },
    ], new Map([["a1", 3]]));
    assert.deepEqual(actions.map((action) => action.kind), ["REPLAY_PROTECTION"]);
  });

  it("accepts a pending result that arrived while the plane was down", () => {
    const actions = planReconnect([
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 3, submission: submit(), recorded: false },
    ], new Map([["a1", 3]]));
    assert.deepEqual(actions.map((action) => action.kind), ["ACCEPT_PENDING"]);
  });

  it("discards a result from a lease generation the plane has moved past", () => {
    const actions = planReconnect([
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 2, submission: submit({ leaseGeneration: 2 }), recorded: false },
    ], new Map([["a1", 3]]));
    assert.deepEqual(actions.map((action) => action.kind), ["DISCARD_STALE"]);
  });

  it("escalates rather than choosing between two different results for one generation", () => {
    const actions = planReconnect([
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 3, submission: submit(), recorded: false },
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 3, submission: submit({ finalHead: "9".repeat(40) }), recorded: false },
    ], new Map([["a1", 3]]));
    const kinds = actions.map((action) => action.kind);
    assert.ok(kinds.includes("ESCALATE_CONFLICT"), JSON.stringify(actions));
    assert.equal(kinds.includes("ACCEPT_PENDING"), false, "a conflicted assignment must not be auto-accepted");
  });

  it("waits when nothing has come back yet, and never claims a result", () => {
    const actions = planReconnect([
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 3, submission: null, recorded: false },
    ], new Map([["a1", 3]]));
    assert.deepEqual(actions.map((action) => action.kind), ["AWAIT_RESULT"]);
  });

  it("treats an assignment with no live generation as stale", () => {
    const actions = planReconnect([
      { assignmentId: "a1", daemonId: "d1", leaseGeneration: 1, submission: submit({ leaseGeneration: 1 }), recorded: false },
    ], new Map());
    assert.deepEqual(actions.map((action) => action.kind), ["DISCARD_STALE"]);
  });
});

describe("planeUnreachableDecision (S55)", () => {
  it("never starts new work or writes externally while the plane is unreachable", () => {
    for (const hasInFlightAssignment of [true, false]) {
      for (const outstandingExternalWrite of [true, false]) {
        const decision = planeUnreachableDecision({ hasInFlightAssignment, outstandingExternalWrite });
        assert.equal(decision.startNewWork, false);
        assert.equal(decision.performExternalWrite, false);
        assert.ok(decision.reason.length > 10);
      }
    }
  });

  it("prioritises the outstanding write warning over the idle notice", () => {
    const decision = planeUnreachableDecision({ hasInFlightAssignment: true, outstandingExternalWrite: true });
    assert.match(decision.reason, /outstanding external write/);
  });
});

describe("expiredWhileOffline", () => {
  it("lists lapsed and unparseable expiries so they are re-issued, not resumed", () => {
    const ids = expiredWhileOffline([
      { id: "live", expiresAt: "2026-11-26T12:00:00.000Z" },
      { id: "lapsed", expiresAt: "2026-11-26T09:00:00.000Z" },
      { id: "broken", expiresAt: "not a date" },
    ], "2026-11-26T10:00:00.000Z");
    assert.deepEqual(ids, ["lapsed", "broken"]);
  });

  it("returns nothing for an unparseable clock instead of expiring the world", () => {
    assert.deepEqual(expiredWhileOffline([{ id: "a", expiresAt: "2026-11-26T12:00:00.000Z" }], "nonsense"), []);
  });
});
