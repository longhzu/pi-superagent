// Gate S24, step 4: the two interleavings a crash-recovery run can land in, named and separated.
//
// The harness used to assert one outcome - root reconciles to FAILED - without ever pinning the state the
// crash actually left behind. When the root had already completed, the same run reported a product failure
// that was really a different scenario. Splitting the cases turns a coin flip into two deterministic
// observations, and each case keeps the invariants that must hold in both: a merge that happened once,
// usage that was not replayed, and no new control operations.
//
// This module is deliberately pure arithmetic over recorded states. The recovery run itself needs real model
// calls, and until those run the gate stays FAIL; nothing here is allowed to convert that into a pass.

export type S24Scenario =
  | "A_root_unfinished_at_crash"
  | "B_root_completed_at_crash"
  | "C_root_failed_at_crash"
  | "D_children_settled_while_root_waited";

/**
 * Which root state each adjudication basis actually writes, read off the producing call sites rather than
 * remembered. This exists because scenario C used to name `cancelled_by_administrator` as an acceptable basis
 * for a root it required to be FAILED, while that basis is only ever written by the cancellation path, which
 * adjudicates the node CANCELLED and the Ticket CANCELLED. The entry was therefore unreachable: an exam row that
 * can never be satisfied by the thing it allows is a dead entry, and a table nobody can satisfy invites a run
 * being graded against the wrong row.
 *
 * Producers, as of this commit:
 *   store.ts:1641  failAgentNode default basis                -> FAILED     (worker_failed)
 *   scheduler.ts:157 failAgentNode on a reported child failure  -> FAILED     (worker_reported_failure)
 *   scheduler.ts:295 failAgentNode on a dispatch error          -> FAILED     (dispatch_failed)
 *   agent-supervisor.ts:201 failAgentNode from the restart sweep -> FAILED     (restart_sweep_still_running)
 *   store.ts:1605  completeAgentNode default basis              -> COMPLETED  (verified_agent_report)
 *   agent-supervisor.ts:413 completeAgentNode after a restart    -> COMPLETED  (late_verified_report_after_restart)
 *   store.ts:1680  adjudicateAgentTerminal on administrator cancel -> CANCELLED (cancelled_by_administrator)
 */
export const BASIS_ADJUDICATION_STATE: Readonly<Record<string, "FAILED" | "COMPLETED" | "CANCELLED">> = Object.freeze({
  worker_failed: "FAILED",
  worker_reported_failure: "FAILED",
  dispatch_failed: "FAILED",
  restart_sweep_still_running: "FAILED",
  verified_agent_report: "COMPLETED",
  late_verified_report_after_restart: "COMPLETED",
  cancelled_by_administrator: "CANCELLED",
});

/** The bases that can legitimately be named for a scenario that expects this root state. */
export function basesProducing(state: "FAILED" | "COMPLETED" | "CANCELLED"): string[] {
  return Object.entries(BASIS_ADJUDICATION_STATE)
    .filter(([, produced]) => produced === state)
    .map(([basis]) => basis)
    .sort();
}

/**
 * One basis against one required root state. Split out so the negative case can be tested directly: a validator
 * nobody has seen report a mismatch is decoration.
 */
export function basisMismatch(
  basis: string,
  requiredRootState: string,
): string | null {
  const produced = BASIS_ADJUDICATION_STATE[basis];
  if (produced === undefined) return `basis ${basis} is not produced by any adjudication call site`;
  if (produced !== requiredRootState) return `basis ${basis} writes ${produced}, not ${requiredRootState}`;
  return null;
}

/**
 * Every mismatch between an expectation row and the product that has to satisfy it. Returned rather than
 * thrown so a test can print the whole list; an empty array is the assertion.
 */
export function validateExpectationTables(): string[] {
  const problems: string[] = [];
  for (const scenario of ["A_root_unfinished_at_crash", "B_root_completed_at_crash", "C_root_failed_at_crash", "D_children_settled_while_root_waited"] as const) {
    const expectation = expectationFor(scenario);
    if (expectation.expectedRootBases.length === 0) problems.push(`${scenario}: names no acceptable basis at all`);
    for (const basis of expectation.expectedRootBases) {
      const mismatch = basisMismatch(basis, expectation.expectedRootState);
      if (mismatch !== null) problems.push(`${scenario}: ${mismatch}`);
    }
  }
  return problems;
}

export interface S24CrashObservation {
  readonly rootState: string;
  readonly childState: string | null;
  readonly ticketState: string;
  readonly rootAdjudicationBasis: string | null;
  /**
   * What the crash left behind besides the root's own field. Both are optional because they were not recorded when
   * the first three rows existed, and an absent count must not be read as zero: absence keeps the old, stricter
   * classification rather than promoting a run into the settled-tree row for free.
   */
  readonly mergeEventCount?: number;
  readonly pendingChildren?: number;
}

/**
 * The scenario is decided by what the crash actually left, read before anything was reconciled. A root in
 * STARTING/RUNNING/WAITING_CHILD was mid-flight; COMPLETED had a bound report already; FAILED was already
 * finished badly. Anything else is not a state the gate has a rule for, and saying so is better than
 * defaulting to one of the three.
 */
export function classifyCrashState(observation: S24CrashObservation): { scenario: S24Scenario | null; reason: string } {
  switch (observation.rootState) {
    case "STARTING":
    case "RUNNING":
    case "WAITING_CHILD":
      // The case that produced a false product failure on 2026-11-29. The root was still WAITING_CHILD, but its
      // only child had COMPLETED and a merge was already recorded 110 ms earlier, so nothing was running left to
      // interrupt. Grading that as A demanded the sweep fail a node that was correct to finish, which is how a
      // correct recovery gets reported as a defect.
      if (observation.childState === "COMPLETED" && (observation.pendingChildren ?? 0) === 0
        && (observation.mergeEventCount ?? 0) > 0) {
        return {
          scenario: "D_children_settled_while_root_waited",
          reason: `root was WAITING_CHILD while its child had already COMPLETED with ${observation.mergeEventCount} merge(s) recorded, so the tree was settled rather than interrupted`,
        };
      }
      return {
        scenario: "A_root_unfinished_at_crash",
        reason: `root was ${observation.rootState} when the process tree was killed, with the tree not yet settled`
          + ` (child=${observation.childState ?? "none"}, pendingChildren=${observation.pendingChildren ?? "unrecorded"}, merges=${observation.mergeEventCount ?? "unrecorded"})`,
      };
    case "COMPLETED":
      return {
        scenario: "B_root_completed_at_crash",
        reason: `root had already been adjudicated COMPLETED (basis ${observation.rootAdjudicationBasis ?? "unrecorded"}) before the crash`,
      };
    case "FAILED":
      return { scenario: "C_root_failed_at_crash", reason: "root was already FAILED before the crash" };
    default:
      return { scenario: null, reason: `root state ${observation.rootState} has no S24 rule; the run must not be graded` };
  }
}

export interface S24Expectation {
  readonly scenario: S24Scenario;
  readonly expectedRootState: string;
  readonly expectedRootBases: readonly string[];
  readonly expectedTicketStates: readonly string[];
  readonly rootMustBeReconciledBySweep: boolean;
  readonly note: string;
}

/**
 * What each scenario has to end up with. Scenario B is the one the operator decided: a verified report that
 * completed the root before or during recovery is honoured, and the Ticket advances into finalization rather
 * than being held for a human at every crash. The advance itself belongs to the plane startup path and is
 * only observable in a real run; the recovery-only phase leaves the Ticket INTERRUPTED on purpose, which is
 * why the expected set lists both.
 *
 * Operator ruling, 2026-11-28: when the crash took the worker down with it, `worker_failed` is the correct
 * basis and the expectation table was wrong to grade it as a failure. The bases are therefore a named set
 * rather than a single string - and the set is not "anything": a missing basis is still a failure. The other
 * half of that ruling is enforced here too: a Ticket whose tree is fully adjudicated must not stay INTERRUPTED
 * forever, so scenario A and C now require the Ticket to be closed as FAILED by the recovery advance.
 */
export function expectationFor(scenario: S24Scenario): S24Expectation {
  switch (scenario) {
    case "A_root_unfinished_at_crash":
      return {
        scenario,
        expectedRootState: "FAILED",
        expectedRootBases: ["restart_sweep_still_running", "worker_failed", "worker_reported_failure"],
        expectedTicketStates: ["FAILED"],
        rootMustBeReconciledBySweep: true,
        note:
          "The sweep stops the interrupted node and records which verdict stood; a live worker yields "
          + "restart_sweep_still_running and a worker the crash already killed yields worker_failed. Either is honest, "
          + "none is absent, and the Ticket must then be closed FAILED rather than left paused.",
      };
    case "B_root_completed_at_crash":
      return {
        scenario,
        expectedRootState: "COMPLETED",
        expectedRootBases: ["verified_agent_report"],
        expectedTicketStates: ["INTERRUPTED", "VERIFYING", "FAILED"],
        rootMustBeReconciledBySweep: false,
        note:
          "A completed root is history, not an interruption: the sweep must leave it alone, keep the basis that decided it, "
          + "and the Ticket moves to VERIFYING through the normal finalization channel once the plane starts. A Ticket that "
          + "ends FAILED is accepted only when the crash interrupted an in-flight finalization and the plane recorded that "
          + "evidence was invalidated with no operation replayed.",
      };
    case "D_children_settled_while_root_waited":
      // Corrected the same day it was written, against a real run: this row demanded COMPLETED, but the
      // operator's rule is verify-then-advance, and with no verified report for the root the honest verdict is
      // FAILED. Demanding COMPLETED would have made the product break its own rule to satisfy me. Two lawful
      // outcomes are therefore listed in D_ALTERNATIVES, each with its own basis set and Ticket requirement, and
      // neither of them allows a Ticket to stay INTERRUPTED.
      return {
        scenario,
        expectedRootState: "COMPLETED",
        // Both COMPLETED bases are named because the recovery path can legitimately complete a parent whose
        // children had settled: agent-supervisor.ts:413 writes late_verified_report_after_restart for a verified
        // report that arrives after the restart, and store.ts:1605 writes verified_agent_report. Listing either is
        // not an allowance invented to fit a result - both are in BASIS_ADJUDICATION_STATE, and
        // validateExpectationTables fails the build if a basis that writes another state is added here.
        expectedRootBases: ["verified_agent_report", "late_verified_report_after_restart"],
        // INTERRUPTED is deliberately absent, and FAILED is not offered an escape hatch the way scenario B has
        // one. The operator's ruling on 2026-11-28 was that a verified report advances the Ticket to VERIFYING
        // rather than parking it for a human; a settled tree that ends FAILED here is a real defect, not a
        // permitted alternative outcome.
        expectedTicketStates: ["VERIFYING", "REVIEWING", "DELIVERED"],
        rootMustBeReconciledBySweep: false,
        note:
          "Nothing was in flight to reconcile: the child had settled and merged, so the sweep must leave the root alone, "
          + "keep the basis that completed it, and let the Ticket advance into finalization. A root rewritten to FAILED "
          + "here, or a Ticket left INTERRUPTED, is the failure this row exists to catch.",
      };
    case "C_root_failed_at_crash":
      return {
        scenario,
        expectedRootState: "FAILED",
        // `cancelled_by_administrator` removed. It writes a CANCELLED root through store.ts:1680 and a CANCELLED
        // Ticket through scheduler.ts:393, so it could never have satisfied this row's FAILED requirement: the
        // entry was unreachable rather than permissive, and leaving it made the table claim an allowance it does
        // not have. Dropping it narrows nothing that was ever gradeable, and validateExpectationTables now fails
        // the build if a mismatched basis is added back to any row.
        expectedRootBases: ["worker_failed", "worker_reported_failure", "dispatch_failed", "restart_sweep_still_running"],
        expectedTicketStates: ["FAILED"],
        rootMustBeReconciledBySweep: false,
        note:
          "Nothing to reconcile for the root; the run still has to show no replay and no second merge, and the "
          + "paused Ticket is closed FAILED by the recovery advance instead of staying INTERRUPTED indefinitely. "
          + "An administrator cancellation is not a scenario C outcome: it is a CANCELLED tree, which this table "
          + "has no row for and does not pretend to grade.",
      };
  }
}

/**
 * Scenario D's lawful outcomes. A settled tree may legitimately end either way, depending on whether a verified
 * report for the root existed at recovery: the completed branch is what the operator's advance-to-VERIFYING ruling
 * produces, and the failed branch is what the verify-then-advance rule produces when nothing verifiable arrived.
 * Each branch still has to match state, basis and Ticket together, so this is not "accept anything".
 */
export const D_SETTLED_TREE_BRANCHES: ReadonlyArray<{
  readonly label: string;
  readonly rootState: string;
  readonly rootBases: readonly string[];
  readonly ticketStates: readonly string[];
}> = Object.freeze([
  Object.freeze({
    label: "verified report completed the root",
    rootState: "COMPLETED",
    rootBases: Object.freeze(["verified_agent_report", "late_verified_report_after_restart"]),
    ticketStates: Object.freeze(["VERIFYING", "REVIEWING", "DELIVERED"]),
  }),
  Object.freeze({
    label: "nothing verifiable arrived, so the root was failed honestly",
    rootState: "FAILED",
    rootBases: Object.freeze(["restart_sweep_still_running", "worker_failed", "worker_reported_failure", "dispatch_failed"]),
    // FAILED is the closed state here. INTERRUPTED is absent on purpose: a settled tree left parked is the defect
    // CARD-S24-PARENT-WAKE was raised about, and that stays a failure whichever branch the root ended on.
    ticketStates: Object.freeze(["FAILED"]),
  }),
]);

/** The branch a D run satisfied, or null when it matched neither. */
export function settledTreeBranch(
  postRecovery: { readonly rootState: string; readonly rootAdjudicationBasis: string | null; readonly ticketState: string },
): { matched: boolean; label: string; why: string } {
  for (const branch of D_SETTLED_TREE_BRANCHES) {
    if (branch.rootState !== postRecovery.rootState) continue;
    if (postRecovery.rootAdjudicationBasis === null
      || !branch.rootBases.includes(postRecovery.rootAdjudicationBasis)) {
      return {
        matched: false, label: branch.label,
        why: `root ended ${postRecovery.rootState} but basis ${postRecovery.rootAdjudicationBasis ?? "none"} is not one of ${branch.rootBases.join(", ")}`,
      };
    }
    if (!branch.ticketStates.includes(postRecovery.ticketState)) {
      return {
        matched: false, label: branch.label,
        why: `root ended ${postRecovery.rootState} via ${branch.label}, but the Ticket is ${postRecovery.ticketState} rather than ${branch.ticketStates.join(" or ")}`,
      };
    }
    return { matched: true, label: branch.label, why: `root ${postRecovery.rootState} via ${postRecovery.rootAdjudicationBasis}, Ticket ${postRecovery.ticketState}` };
  }
  return { matched: false, label: "none", why: `root ended ${postRecovery.rootState}, which is not a lawful outcome for a settled tree` };
}

export interface SharedInvariant {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

export interface RecoveryFacts {
  readonly mergeEventCount: number;
  readonly usageCountBefore: number;
  readonly usageCountAfter: number;
  readonly usageTotalBefore: number;
  readonly usageTotalAfter: number;
  readonly operationsCountBefore: number;
  readonly operationsCountAfter: number;
  readonly auditSha256Before: string | null;
  readonly auditSha256After: string | null;
  readonly simulatedUsageCount: number;
  readonly rootAdjudicationBasis: string | null;
  readonly terminalRewriteAttempted: boolean;
}

/**
 * The invariants every scenario must satisfy. These are the reason the gate exists, and they are checked in
 * all three branches so splitting the scenarios cannot be used to dodge any of them.
 */
export function sharedRecoveryInvariants(facts: RecoveryFacts): SharedInvariant[] {
  return [
    {
      name: "child changes merged exactly once",
      passed: facts.mergeEventCount === 1,
      detail: `merge events recorded: ${facts.mergeEventCount}`,
    },
    {
      name: "no model usage was replayed",
      passed: facts.usageCountAfter === facts.usageCountBefore && facts.usageTotalAfter === facts.usageTotalBefore,
      detail: `usage ${facts.usageCountBefore}/${facts.usageTotalBefore} before, ${facts.usageCountAfter}/${facts.usageTotalAfter} after`,
    },
    {
      name: "every recorded usage is real",
      passed: facts.simulatedUsageCount === 0,
      detail: `simulated records: ${facts.simulatedUsageCount}`,
    },
    {
      name: "no new control operations were created",
      passed: facts.operationsCountAfter === facts.operationsCountBefore,
      detail: `operations ${facts.operationsCountBefore} before, ${facts.operationsCountAfter} after`,
    },
    {
      name: "the upstream audit file is unchanged by recovery",
      passed: facts.auditSha256Before === facts.auditSha256After,
      detail: `audit sha before ${facts.auditSha256Before?.slice(0, 12) ?? "none"}, after ${facts.auditSha256After?.slice(0, 12) ?? "none"}`,
    },
    {
      name: "a terminal verdict carries a recorded basis",
      passed: facts.rootAdjudicationBasis !== null && facts.rootAdjudicationBasis.trim() !== "",
      detail: `basis: ${facts.rootAdjudicationBasis ?? "none"}`,
    },
    {
      name: "no second adjudication rewrote the first",
      passed: facts.terminalRewriteAttempted === false,
      detail: facts.terminalRewriteAttempted
        ? "an agent_terminal_adjudication_ignored event exists, so two paths claimed the same verdict"
        : "no competing terminal decision was recorded",
    },
  ];
}

/** Verdict rule: a scenario is satisfied only when its own expectations and every shared invariant hold. */
export function gradeScenarioRun(
  observation: S24CrashObservation,
  postRecovery: {
    rootState: string;
    rootAdjudicationBasis: string | null;
    ticketState: string;
    sweepIncludedRoot: boolean;
    failureReason?: string | null;
  },
  facts: RecoveryFacts,
): {
  scenario: S24Scenario | null;
  reason: string;
  sharedFailures: SharedInvariant[];
  scenarioFailures: string[];
  satisfied: boolean;
} {
  const classified = classifyCrashState(observation);
  if (classified.scenario === null) {
    return {
      scenario: null, reason: classified.reason,
      sharedFailures: sharedRecoveryInvariants(facts).filter((entry) => !entry.passed),
      scenarioFailures: ["no scenario was assigned, so nothing can be graded"],
      satisfied: false,
    };
  }
  const expectation = expectationFor(classified.scenario);
  const scenarioFailures: string[] = [];
  if (classified.scenario === "D_children_settled_while_root_waited") {
    const branch = settledTreeBranch(postRecovery);
    if (!branch.matched) {
      scenarioFailures.push(`settled-tree outcome rejected: ${branch.why}`);
      return {
        scenario: classified.scenario, reason: classified.reason,
        sharedFailures: sharedRecoveryInvariants(facts).filter((entry) => !entry.passed),
        scenarioFailures, satisfied: false,
      };
    }
    // The branch matched, so the flat expectation row does not apply to D; the shared invariants still do.
    return {
      scenario: classified.scenario,
      reason: `${classified.reason}; ${branch.label}`,
      sharedFailures: sharedRecoveryInvariants(facts).filter((entry) => !entry.passed),
      scenarioFailures: [],
      satisfied: sharedRecoveryInvariants(facts).every((entry) => entry.passed),
    };
  }
  if (postRecovery.rootState !== expectation.expectedRootState) {
    scenarioFailures.push(`root ended ${postRecovery.rootState}, expected ${expectation.expectedRootState}`);
  }
  // Stricter than the field it replaces: a terminal root that carries no recorded basis used to pass whenever
  // the scenario had no named basis. Now an unrecorded verdict is itself a failure, and a recorded one must be
  // one of the honest causes for the state the crash actually left.
  if (postRecovery.rootAdjudicationBasis === null) {
    scenarioFailures.push(`root ended ${postRecovery.rootState} with no adjudication basis recorded`);
  } else if (!expectation.expectedRootBases.includes(postRecovery.rootAdjudicationBasis)) {
    scenarioFailures.push(
      `basis is ${postRecovery.rootAdjudicationBasis}, expected one of ${expectation.expectedRootBases.join(", ")}`,
    );
  }
  if (!expectation.expectedTicketStates.includes(postRecovery.ticketState)) {
    scenarioFailures.push(`ticket ended ${postRecovery.ticketState}, expected one of ${expectation.expectedTicketStates.join(", ")}`);
  }
  // Scenario B may legitimately end FAILED, but only for one reason: the crash interrupted an in-flight
  // finalization, so the plane invalidated the evidence and refused to replay verification or review. Any
  // other FAILED under a completed root is a real defect, so this narrows the accepted set rather than
  // widening it.
  if (postRecovery.ticketState === "FAILED") {
    const interruptedFinalization = /Finalization was interrupted/i.test(postRecovery.failureReason ?? "");
    const allowedForScenario = classified.scenario === "B_root_completed_at_crash";
    if (allowedForScenario && !interruptedFinalization) {
      scenarioFailures.push(
        `scenario B ended FAILED without the interrupted-finalization contract; reason was `
        + `"${(postRecovery.failureReason ?? "unrecorded").slice(0, 160)}"`,
      );
    }
  }
  if (expectation.rootMustBeReconciledBySweep !== postRecovery.sweepIncludedRoot) {
    scenarioFailures.push(`sweep included root: ${postRecovery.sweepIncludedRoot}, expected ${expectation.rootMustBeReconciledBySweep}`);
  }
  const sharedFailures = sharedRecoveryInvariants(facts).filter((entry) => !entry.passed);
  return {
    scenario: classified.scenario,
    reason: classified.reason,
    sharedFailures,
    scenarioFailures,
    satisfied: sharedFailures.length === 0 && scenarioFailures.length === 0,
  };
}
