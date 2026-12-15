import { canonicalJson, sha256, type DaemonAssignment, type DaemonEvidenceSubmission } from "@superagent/contracts";
import { BUDGET_POLICY } from "../domain/policy.js";

// Lease fencing for remote execution (gate S54). The authority is the ControlPlane refusing an old
// generation, not the daemon stopping: a node that comes back late, is partitioned, or replays a cached
// result must not be able to land work twice.
export interface FencingContext {
  /** The generation the plane currently considers live for this Ticket. */
  currentLeaseGeneration: number;
  assignmentExpiresAt: string;
  now: string;
  /** Generations already settled; a replay of any of them is refused even if it looks current. */
  settledGenerations: number[];
  settledSubmissionDigests: string[];
}

export type FencingRefusal = "STALE_GENERATION" | "ALREADY_SETTLED" | "EXPIRED" | "DIGEST_CONFLICT" | "UNKNOWN_ASSIGNMENT";
export type FencingVerdict = { accept: true; reason: string } | { accept: false; reason: string; refuse: FencingRefusal };

const accept = (reason: string): FencingVerdict => ({ accept: true, reason });
const refuse = (refuse: FencingRefusal, reason: string): FencingVerdict =>
  ({ accept: false, refuse, reason });

/** Binds a submission to the exact bytes the plane will record, so a replay is detectable. */
export function submissionDigest(submission: Omit<DaemonEvidenceSubmission, "submissionDigest" | "submittedAt">): string {
  return sha256(canonicalJson({
    assignmentId: submission.assignmentId,
    daemonId: submission.daemonId,
    leaseGeneration: submission.leaseGeneration,
    finalHead: submission.finalHead,
    finalTree: submission.finalTree,
    changedFiles: [...submission.changedFiles].sort(),
    checkRuns: submission.checkRuns.map((run) => [run.commandId, run.status, run.exitCode, run.logDigest]),
    report: submission.report,
    usage: submission.usage,
  }));
}

export function admitSubmission(
  submission: DaemonEvidenceSubmission,
  context: FencingContext,
): FencingVerdict {
  if (context.currentLeaseGeneration === 0) {
    return refuse("UNKNOWN_ASSIGNMENT", "No lease generation is live for this assignment.");
  }
  if (!Number.isInteger(submission.leaseGeneration) || submission.leaseGeneration < 1) {
    return refuse("UNKNOWN_ASSIGNMENT", `Submission carries an unusable lease generation ${submission.leaseGeneration}.`);
  }
  if (submission.leaseGeneration < context.currentLeaseGeneration) {
    return refuse("STALE_GENERATION",
      `Submission carries generation ${submission.leaseGeneration} but generation ${context.currentLeaseGeneration} is current.`);
  }
  if (submission.leaseGeneration > context.currentLeaseGeneration) {
    return refuse("STALE_GENERATION",
      `Submission claims generation ${submission.leaseGeneration}, ahead of the current ${context.currentLeaseGeneration}.`);
  }
  if (context.settledGenerations.includes(submission.leaseGeneration)) {
    return refuse("ALREADY_SETTLED", `Generation ${submission.leaseGeneration} is already settled; a replay cannot land again.`);
  }
  const expiry = Date.parse(context.assignmentExpiresAt);
  const now = Date.parse(context.now);
  if (Number.isFinite(expiry) && Number.isFinite(now) && now > expiry) {
    return refuse("EXPIRED", `The assignment lease expired at ${context.assignmentExpiresAt}.`);
  }
  if (!/^[a-f0-9]{64}$/.test(submission.submissionDigest)) {
    return refuse("DIGEST_CONFLICT", "A submission must carry a SHA-256 digest of its own payload.");
  }
  const recomputed = submissionDigest({
    assignmentId: submission.assignmentId,
    daemonId: submission.daemonId,
    leaseGeneration: submission.leaseGeneration,
    finalHead: submission.finalHead,
    finalTree: submission.finalTree,
    changedFiles: submission.changedFiles,
    checkRuns: submission.checkRuns,
    report: submission.report,
    usage: submission.usage,
  });
  if (recomputed !== submission.submissionDigest) {
    return refuse("DIGEST_CONFLICT", `Submission digest ${submission.submissionDigest.slice(0, 12)} does not match its bytes.`);
  }
  if (context.settledSubmissionDigests.includes(recomputed)) {
    return refuse("ALREADY_SETTLED", "This exact submission has already been recorded.");
  }
  return accept("Current generation, unexpired, unbound to a settled submission.");
}

/**
 * What a daemon may be sent. Minimum data (gate S52): no credentials, no other Tickets, no control
 * database path, and nothing outside the approved roots.
 */
export function assertAssignmentIsMinimal(assignment: DaemonAssignment): string[] {
  const problems: string[] = [];
  const secretKeys = Object.keys(assignment).filter((key) => /token|secret|password|credential|apikey|privatekey|authfile/i.test(key));
  if (secretKeys.length > 0) problems.push(`Assignment carries credential-bearing fields: ${secretKeys.join(", ")}`);
  if (!assignment.mandateId || !assignment.contractHash) problems.push("Assignment must be bound to a Mandate and contract hash.");
  if (assignment.allowedRoots.length === 0) problems.push("Assignment must declare the roots it may write.");
  if (assignment.allowedRoots.some((root) => root === "." || root === "/" || root.startsWith("..") || /^[A-Za-z]:/.test(root) || root.startsWith("~"))) {
    problems.push("Assignment roots must be relative project paths, not absolute, parent-traversing or home paths.");
  }
  if (assignment.budget.tokenLimit > BUDGET_POLICY.tokenLimit) {
    problems.push(`Assignment budget exceeds the platform ceiling of ${BUDGET_POLICY.tokenLimit} tokens.`);
  }
  if (assignment.commands.some((command) => command.timeoutMs > BUDGET_POLICY.commandTimeoutMaxMs)) {
    problems.push("An assignment command exceeds the allowed timeout.");
  }
  const text = canonicalJson(assignment);
  if (/(?:BEGIN [A-Z ]*PRIVATE KEY|Bearer\s+[A-Za-z0-9_\-]{16,})/.test(text)) problems.push("Assignment payload contains credential-shaped material.");
  return problems;
}
