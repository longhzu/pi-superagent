import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { canonicalJson, sha256, type DaemonAssignment, type DaemonEvidenceSubmission } from "@superagent/contracts";
import { admitSubmission, assertAssignmentIsMinimal, submissionDigest, type FencingContext } from "./fencing.js";

function submission(overrides: Partial<DaemonEvidenceSubmission> = {}): DaemonEvidenceSubmission {
  const payload = {
    assignmentId: "a1",
    daemonId: "d1",
    leaseGeneration: 3,
    finalHead: "b".repeat(40),
    finalTree: "c".repeat(40),
    changedFiles: ["src/a.ts"],
    checkRuns: [{ commandId: "check", status: "PASS", exitCode: 0, logDigest: "d".repeat(64) }],
    report: { summary: "done", acceptance: [{ id: "A1", status: "PASS", reason: "check passed" }] },
    usage: { input: 100, output: 20, total: 120 },
    ...overrides,
  };
  // The digest follows the payload, so an override produces a self-consistent submission; the tampering
  // test below breaks that deliberately.
  const digestSource = { ...payload } as Partial<DaemonEvidenceSubmission>;
  delete digestSource.submissionDigest;
  delete digestSource.submittedAt;
  return {
    ...payload,
    submissionDigest: submissionDigest(digestSource as Parameters<typeof submissionDigest>[0]),
    submittedAt: "2026-11-26T10:00:00.000Z",
  } as DaemonEvidenceSubmission;
}

function context(overrides: Partial<FencingContext> = {}): FencingContext {
  return {
    currentLeaseGeneration: 3,
    assignmentExpiresAt: "2026-11-26T11:00:00.000Z",
    now: "2026-11-26T10:30:00.000Z",
    settledGenerations: [],
    settledSubmissionDigests: [],
    ...overrides,
  };
}

describe("admitSubmission fencing (S54)", () => {
  it("accepts the current generation with a self-consistent digest", () => {
    const verdict = admitSubmission(submission(), context());
    assert.equal(verdict.accept, true);
  });

  it("refuses an old generation from a node that came back late", () => {
    const verdict = admitSubmission(submission({ leaseGeneration: 2 }), context({ currentLeaseGeneration: 3 }));
    assert.equal(verdict.accept, false);
    assert.equal(verdict.accept === false && verdict.refuse, "STALE_GENERATION");
  });

  it("refuses a generation it has never issued, so a forged future lease cannot land", () => {
    const verdict = admitSubmission(submission({ leaseGeneration: 9 }), context({ currentLeaseGeneration: 3 }));
    assert.equal(verdict.accept, false);
    assert.match(verdict.reason, /ahead of the current/);
  });

  it("refuses a replay of an already settled generation", () => {
    const verdict = admitSubmission(submission(), context({ settledGenerations: [3] }));
    assert.equal(verdict.accept === false && verdict.refuse, "ALREADY_SETTLED");
  });

  it("refuses an expired assignment even when the generation still matches", () => {
    const verdict = admitSubmission(submission(), context({
      assignmentExpiresAt: "2026-11-26T10:00:00.000Z",
      now: "2026-11-26T10:30:00.000Z",
    }));
    assert.equal(verdict.accept === false && verdict.refuse, "EXPIRED");
  });

  it("refuses a submission whose digest does not describe its own bytes", () => {
    const honest = submission();
    // Same digest, different content: exactly what a replay with an edited result looks like.
    const tampered = { ...honest, finalHead: "f".repeat(40) };
    const verdict = admitSubmission(tampered, context());
    assert.equal(verdict.accept, false);
    assert.equal(verdict.accept === false && verdict.refuse, "DIGEST_CONFLICT");
  });

  it("refuses a byte-identical replay that was already recorded", () => {
    const item = submission();
    const verdict = admitSubmission(item, context({ settledSubmissionDigests: [item.submissionDigest] }));
    assert.equal(verdict.accept === false && verdict.refuse, "ALREADY_SETTLED");
  });

  it("refuses when no lease is live at all", () => {
    const verdict = admitSubmission(submission({ leaseGeneration: 1 }), context({ currentLeaseGeneration: 0 }));
    assert.equal(verdict.accept === false && verdict.refuse, "UNKNOWN_ASSIGNMENT");
  });

  it("binds a different result to a different digest, and re-derives identically", () => {
    const first = submission();
    const second = submission({ finalHead: "9".repeat(40) });
    assert.notEqual(first.submissionDigest, second.submissionDigest);
    // Recomputing from the payload alone must reproduce what the daemon sent.
    assert.equal(submissionDigest(second), second.submissionDigest);
  });
});

describe("minimum-data assignment policy (S52)", () => {
  function assignment(overrides: Partial<DaemonAssignment> = {}): DaemonAssignment {
    return {
      id: "a1",
      ticketId: "T-1",
      mandateId: "m-1",
      leaseGeneration: 3,
      projectId: "p1",
      contractHash: "a".repeat(64),
      goal: "Fix the flaky test",
      allowedRoots: ["src"],
      acceptance: [{ id: "A1", text: "suite passes", required: true }],
      commands: [{ id: "check", label: "Check", args: ["--version"], timeoutMs: 30_000 }],
      budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 200_000 },
      issuedAt: "2026-11-26T10:00:00.000Z",
      expiresAt: "2026-11-26T11:00:00.000Z",
      ...overrides,
    };
  }

  it("accepts a minimal assignment", () => {
    assert.deepEqual(assertAssignmentIsMinimal(assignment()), []);
  });

  it("refuses credential-bearing fields, absolute roots and over-budget work", () => {
    const withSecret = { ...assignment(), authToken: "Bearer supersecretvalue" } as unknown as DaemonAssignment;
    assert.match(assertAssignmentIsMinimal(withSecret).join("; "), /credential-bearing fields/);
    assert.match(assertAssignmentIsMinimal(assignment({ allowedRoots: ["C:\\Users"] })).join("; "), /relative project paths/);
    assert.match(assertAssignmentIsMinimal(assignment({ allowedRoots: ["../secrets"] })).join("; "), /relative project paths/);
    assert.match(assertAssignmentIsMinimal(assignment({ budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 300_000 } })).join("; "), /platform ceiling/);
    assert.match(assertAssignmentIsMinimal(assignment({ contractHash: "" })).join("; "), /Mandate and contract hash/);
    const smuggled = assignment({ goal: `work please ${sha256("x")} -----BEGIN PRIVATE KEY-----` });
    assert.match(assertAssignmentIsMinimal(smuggled).join("; "), /credential-shaped material/);
  });
});
