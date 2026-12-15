import type { DaemonEvidenceSubmission } from "@superagent/contracts";

// Offline reconciliation for M5 (gates S54, S55). Two rules govern it. A reconnecting node is reconciled
// before anything is replayed, so a result that already landed cannot land twice. And when the
// ControlPlane is unreachable, a daemon stops starting new work instead of inventing authority - the
// plane stays the only writer, so "keep working offline" is not an available mode.
export interface InflightEntry {
  assignmentId: string;
  daemonId: string;
  leaseGeneration: number;
  submission: DaemonEvidenceSubmission | null;
  /** True once the plane recorded the submission. */
  recorded: boolean;
}

export type ReconcileAction =
  | { kind: "REPLAY_PROTECTION"; assignmentId: string; reason: string }
  | { kind: "ACCEPT_PENDING"; assignmentId: string; reason: string }
  | { kind: "DISCARD_STALE"; assignmentId: string; reason: string }
  | { kind: "ESCALATE_CONFLICT"; assignmentId: string; reason: string }
  | { kind: "AWAIT_RESULT"; assignmentId: string; reason: string };

/**
 * Decides what to do with each inflight item when a daemon reconnects. The current generation per
 * assignment comes from the plane's own lease table, never from the daemon's claim.
 */
export function planReconnect(
  inflight: InflightEntry[],
  currentGenerations: Map<string, number>,
): ReconcileAction[] {
  const byAssignment = new Map<string, InflightEntry[]>();
  for (const entry of inflight) {
    byAssignment.set(entry.assignmentId, [...(byAssignment.get(entry.assignmentId) ?? []), entry]);
  }
  const actions: ReconcileAction[] = [];
  for (const [assignmentId, entries] of [...byAssignment.entries()].sort()) {
    const current = currentGenerations.get(assignmentId) ?? 0;
    const recorded = entries.filter((entry) => entry.recorded);
    const pending = entries.filter((entry) => !entry.recorded && entry.submission !== null);
    const distinctPending = new Set(pending.map((entry) => entry.submission?.submissionDigest));
    if (recorded.length > 0 && pending.length > 0) {
      actions.push({
        kind: "REPLAY_PROTECTION",
        assignmentId,
        reason: `${recorded.length} submission(s) already recorded; ${pending.length} replay(s) refused rather than re-applied.`,
      });
      continue;
    }
    if (recorded.length > 1) {
      actions.push({
        kind: "ESCALATE_CONFLICT",
        assignmentId,
        reason: `${recorded.length} different submissions were recorded; a human must decide.`,
      });
      continue;
    }
    const unrecordedWithResult = entries.filter((entry) => entry.submission !== null && !entry.recorded);
    for (const entry of unrecordedWithResult) {
      if (entry.leaseGeneration !== current) {
        actions.push({
          kind: "DISCARD_STALE",
          assignmentId,
          reason: `Submission carries generation ${entry.leaseGeneration} but generation ${current} is current.`,
        });
      } else if (distinctPending.size > 1) {
        actions.push({
          kind: "ESCALATE_CONFLICT",
          assignmentId,
          reason: `Two different results arrived for generation ${current}; the plane will not choose one silently.`,
        });
      } else {
        actions.push({
          kind: "ACCEPT_PENDING",
          assignmentId,
          reason: `Generation ${current} is current and nothing was recorded for it.`,
        });
      }
    }
    if (unrecordedWithResult.length === 0) {
      actions.push({ kind: "AWAIT_RESULT", assignmentId, reason: "No result has arrived for this assignment yet." });
    }
  }
  return actions;
}

/**
 * What a daemon may do while it cannot reach the plane. New work never starts; an in-flight turn is
 * finished locally so its evidence survives, but nothing external is written and no result is claimed.
 */
export function planeUnreachableDecision(input: {
  hasInFlightAssignment: boolean;
  outstandingExternalWrite: boolean;
}): { startNewWork: boolean; performExternalWrite: boolean; reason: string } {
  const reason = input.outstandingExternalWrite
    ? "ControlPlane unreachable with an outstanding external write: hold it for reconciliation before any retry."
    : input.hasInFlightAssignment
      ? "ControlPlane unreachable: finish the current turn locally, hold any external write, then reconcile."
      : "ControlPlane unreachable: idle. The plane is the only authority, so no work may start.";
  return {
    startNewWork: false,
    performExternalWrite: false,
    reason,
  };
}

/** Assignments whose lease lapsed while the plane was down must be re-issued, not resumed blindly. */
export function expiredWhileOffline(
  assignments: Array<{ id: string; expiresAt: string }>,
  now: string,
): string[] {
  const at = Date.parse(now);
  if (!Number.isFinite(at)) return [];
  return assignments
    .filter((assignment) => {
      const expiry = Date.parse(assignment.expiresAt);
      return !Number.isFinite(expiry) || expiry <= at;
    })
    .map((assignment) => assignment.id);
}
