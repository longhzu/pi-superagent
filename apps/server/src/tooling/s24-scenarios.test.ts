import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  BASIS_ADJUDICATION_STATE,
  basesProducing,
  basisMismatch,
  classifyCrashState,
  expectationFor,
  gradeScenarioRun,
  sharedRecoveryInvariants,
  validateExpectationTables,
  type RecoveryFacts,
  type S24CrashObservation,
} from "./s24-scenarios.js";

// The producer sources below live beside this module's own package, so the path is derived from the file rather
// than from the working directory, which differs between `npm test` and a direct vitest invocation.
const serverRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const facts = (overrides: Partial<RecoveryFacts> = {}): RecoveryFacts => ({
  mergeEventCount: 1,
  usageCountBefore: 4,
  usageCountAfter: 4,
  usageTotalBefore: 152_972,
  usageTotalAfter: 152_972,
  operationsCountBefore: 9,
  operationsCountAfter: 9,
  auditSha256Before: "a".repeat(64),
  auditSha256After: "a".repeat(64),
  simulatedUsageCount: 0,
  rootAdjudicationBasis: "restart_sweep_still_running",
  terminalRewriteAttempted: false,
  ...overrides,
});

describe("classifying what the crash actually left", () => {
  it("names the mid-flight case that the old single assertion covered", () => {
    const observed: S24CrashObservation = { rootState: "WAITING_CHILD", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: null };
    expect(classifyCrashState(observed).scenario).toBe("A_root_unfinished_at_crash");
  });

  // The false failure of 2026-11-29: same root field as the case above, but the child had settled and merged, so
  // grading it as A demanded the sweep fail a node that was correct to finish.
  it("separates a settled tree from a root that was genuinely still waiting", () => {
    const settled: S24CrashObservation = {
      rootState: "WAITING_CHILD", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: null,
      mergeEventCount: 1, pendingChildren: 0,
    };
    const classified = classifyCrashState(settled);
    expect(classified.scenario).toBe("D_children_settled_while_root_waited");
    expect(classified.reason).toContain("1 merge(s) recorded");

    // Same fields but nothing merged yet: still A. The new row must not swallow the case A exists for.
    expect(classifyCrashState({ ...settled, mergeEventCount: 0 }).scenario).toBe("A_root_unfinished_at_crash");
    expect(classifyCrashState({ ...settled, pendingChildren: 1 }).scenario).toBe("A_root_unfinished_at_crash");
    expect(classifyCrashState({ ...settled, childState: "RUNNING" }).scenario).toBe("A_root_unfinished_at_crash");
    // Unrecorded counts must not be read as "settled", or the new row becomes the default.
    expect(classifyCrashState({ rootState: "WAITING_CHILD", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: null }).scenario)
      .toBe("A_root_unfinished_at_crash");
  });

  it("grades a settled tree as complete-and-advancing, and refuses a parked Ticket", () => {
    const expectation = expectationFor("D_children_settled_while_root_waited");
    expect(expectation.expectedRootState).toBe("COMPLETED");
    expect(expectation.expectedTicketStates).not.toContain("INTERRUPTED");
    expect(expectation.expectedRootBases).toContain("late_verified_report_after_restart");

    const observed: S24CrashObservation = {
      rootState: "WAITING_CHILD", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: null,
      mergeEventCount: 1, pendingChildren: 0,
    };
    const advanced = gradeScenarioRun(
      observed,
      { rootState: "COMPLETED", rootAdjudicationBasis: "late_verified_report_after_restart", ticketState: "VERIFYING", sweepIncludedRoot: false },
      facts({ rootAdjudicationBasis: "late_verified_report_after_restart" }),
    );
    expect(advanced.scenario).toBe("D_children_settled_while_root_waited");
    expect(advanced.satisfied).toBe(true);

    // The failure this row was written for, in the form it actually took on 2026-11-30: the root was failed and
    // the Ticket was left parked. Both branches require the Ticket to move, so this is refused with a reason that
    // names which half broke.
    const rewritten = gradeScenarioRun(
      observed,
      { rootState: "FAILED", rootAdjudicationBasis: "restart_sweep_still_running", ticketState: "INTERRUPTED", sweepIncludedRoot: true },
      facts({ rootAdjudicationBasis: "restart_sweep_still_running" }),
    );
    expect(rewritten.satisfied).toBe(false);
    expect(rewritten.scenarioFailures.join(" ")).toContain("INTERRUPTED rather than FAILED");

    // The lawful second branch, which is what the real run produced: nothing verifiable arrived, so the root was
    // failed honestly and the Ticket was closed rather than parked.
    const failedClean = gradeScenarioRun(
      observed,
      { rootState: "FAILED", rootAdjudicationBasis: "restart_sweep_still_running", ticketState: "FAILED", sweepIncludedRoot: true },
      facts({ rootAdjudicationBasis: "restart_sweep_still_running" }),
    );
    expect(failedClean.satisfied).toBe(true);
    expect(failedClean.reason).toContain("nothing verifiable arrived");

    // A completed root with a basis that writes some other state is still refused, so the branch is not "anything".
    const wrongBasis = gradeScenarioRun(
      observed,
      { rootState: "COMPLETED", rootAdjudicationBasis: "worker_failed", ticketState: "VERIFYING", sweepIncludedRoot: false },
      facts({ rootAdjudicationBasis: "worker_failed" }),
    );
    expect(wrongBasis.satisfied).toBe(false);
    expect(wrongBasis.scenarioFailures.join(" ")).toContain("is not one of");
  });

  it("names the completed-root case that the old assertion reported as a product failure", () => {
    const observed: S24CrashObservation = { rootState: "COMPLETED", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: "verified_agent_report" };
    const result = classifyCrashState(observed);
    expect(result.scenario).toBe("B_root_completed_at_crash");
    expect(result.reason).toContain("verified_agent_report");
  });

  it("refuses to grade an unrecognised root state", () => {
    const result = classifyCrashState({ rootState: "PAUSED", childState: null, ticketState: "RUNNING", rootAdjudicationBasis: null });
    expect(result.scenario).toBeNull();
    expect(result.reason).toContain("must not be graded");
  });
});

describe("per-scenario expectations", () => {
  it("scenario A accepts either honest cause and forbids a Ticket left paused", () => {
    const expectation = expectationFor("A_root_unfinished_at_crash");
    expect(expectation.expectedRootState).toBe("FAILED");
    expect(expectation.rootMustBeReconciledBySweep).toBe(true);
    // The crash kills the worker in the same operation, so worker_failed is a correct verdict. Grading it as
    // a product failure was the exam's error, corrected by the operator on 2026-11-28.
    expect(expectation.expectedRootBases).toContain("worker_failed");
    expect(expectation.expectedRootBases).toContain("restart_sweep_still_running");
    // The other half of that ruling: a fully adjudicated tree must be closed, not parked.
    expect(expectation.expectedTicketStates).toEqual(["FAILED"]);
    expect(expectation.expectedTicketStates).not.toContain("INTERRUPTED");
  });

  it("scenario C also closes the paused Ticket as FAILED", () => {
    const expectation = expectationFor("C_root_failed_at_crash");
    expect(expectation.expectedTicketStates).toEqual(["FAILED"]);
    expect(expectation.expectedRootBases.length).toBeGreaterThan(0);
  });

  it("grades a terminal root with no recorded basis as a failure rather than a pass", () => {
    // This is the rule the previous single-field expectation could not express: with expectedRootBasis null,
    // an unrecorded verdict used to be accepted.
    const observed: S24CrashObservation = { rootState: "WAITING_CHILD", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: null };
    const graded = gradeScenarioRun(
      observed,
      { rootState: "FAILED", rootAdjudicationBasis: null, ticketState: "FAILED", sweepIncludedRoot: true },
      facts({ rootAdjudicationBasis: null }),
    );
    expect(graded.satisfied).toBe(false);
    expect(graded.scenarioFailures.join(" ")).toContain("no adjudication basis recorded");
  });

  it("scenario B expects the completed root to be left alone and the ticket to reach finalization", () => {
    const expectation = expectationFor("B_root_completed_at_crash");
    expect(expectation.expectedRootState).toBe("COMPLETED");
    expect(expectation.rootMustBeReconciledBySweep).toBe(false);
    expect(expectation.expectedTicketStates).toContain("VERIFYING");
    // The pre-restart expectation must not have been silently deleted along with the old assertion.
    expect(expectation.expectedTicketStates).toContain("INTERRUPTED");
    expect(expectation.expectedRootBases).toEqual(["verified_agent_report"]);
  });
});

describe("shared invariants hold in every branch", () => {
  it("passes on a clean recovery", () => {
    expect(sharedRecoveryInvariants(facts()).every((entry) => entry.passed)).toBe(true);
  });

  it("catches a second merge", () => {
    const issues = sharedRecoveryInvariants(facts({ mergeEventCount: 2 }));
    expect(issues.find((entry) => entry.name === "child changes merged exactly once")?.passed).toBe(false);
  });

  it("catches replayed usage", () => {
    const issues = sharedRecoveryInvariants(facts({ usageCountAfter: 5, usageTotalAfter: 160_000 }));
    expect(issues.filter((entry) => !entry.passed).map((entry) => entry.name)).toContain("no model usage was replayed");
  });

  it("catches simulated usage presented as real", () => {
    const issues = sharedRecoveryInvariants(facts({ simulatedUsageCount: 1 }));
    expect(issues.find((entry) => entry.name === "every recorded usage is real")?.passed).toBe(false);
  });

  it("catches a terminal verdict with no recorded basis", () => {
    const issues = sharedRecoveryInvariants(facts({ rootAdjudicationBasis: null }));
    expect(issues.find((entry) => entry.name === "a terminal verdict carries a recorded basis")?.passed).toBe(false);
  });

  it("catches two paths claiming the same verdict", () => {
    const issues = sharedRecoveryInvariants(facts({ terminalRewriteAttempted: true }));
    expect(issues.find((entry) => entry.name === "no second adjudication rewrote the first")?.passed).toBe(false);
  });

  it("catches a changed upstream audit file", () => {
    const issues = sharedRecoveryInvariants(facts({ auditSha256After: "b".repeat(64) }));
    expect(issues.find((entry) => entry.name.includes("audit file"))?.passed).toBe(false);
  });
});

describe("grading a whole run", () => {
  const crashedMidFlight: S24CrashObservation = { rootState: "RUNNING", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: null };
  const crashedAfterCompletion: S24CrashObservation = { rootState: "COMPLETED", childState: "COMPLETED", ticketState: "RUNNING", rootAdjudicationBasis: "verified_agent_report" };

  it("satisfies scenario A when the sweep failed the root", () => {
    const result = gradeScenarioRun(
      crashedMidFlight,
      { rootState: "FAILED", rootAdjudicationBasis: "restart_sweep_still_running", ticketState: "FAILED", sweepIncludedRoot: true },
      facts(),
    );
    expect(result.scenario).toBe("A_root_unfinished_at_crash");
    expect(result.satisfied).toBe(true);
  });

  it("no longer satisfies scenario A when the Ticket is left paused", () => {
    // This test exists so the rule change is visible rather than assumed: an interrupted Ticket under a
    // fully adjudicated root is the limbo the operator ordered closed, so the old passing shape now fails.
    const result = gradeScenarioRun(
      crashedMidFlight,
      { rootState: "FAILED", rootAdjudicationBasis: "worker_failed", ticketState: "INTERRUPTED", sweepIncludedRoot: true },
      facts({ rootAdjudicationBasis: "worker_failed" }),
    );
    expect(result.satisfied).toBe(false);
    expect(result.scenarioFailures.join(" ")).toContain("ticket ended INTERRUPTED");
  });

  it("accepts worker_failed as an honest scenario A verdict when the crash killed the worker", () => {
    const result = gradeScenarioRun(
      crashedMidFlight,
      { rootState: "FAILED", rootAdjudicationBasis: "worker_failed", ticketState: "FAILED", sweepIncludedRoot: true },
      facts({ rootAdjudicationBasis: "worker_failed" }),
    );
    expect(result.satisfied).toBe(true);
  });

  it("satisfies scenario B, which the old harness reported as a failure", () => {
    const result = gradeScenarioRun(
      crashedAfterCompletion,
      { rootState: "COMPLETED", rootAdjudicationBasis: "verified_agent_report", ticketState: "VERIFYING", sweepIncludedRoot: false },
      facts({ rootAdjudicationBasis: "verified_agent_report" }),
    );
    expect(result.scenario).toBe("B_root_completed_at_crash");
    expect(result.scenarioFailures).toEqual([]);
    expect(result.satisfied).toBe(true);
  });

  it("still fails scenario B when the ticket ends in a state the tree contradicts", () => {
    const result = gradeScenarioRun(
      crashedAfterCompletion,
      { rootState: "COMPLETED", rootAdjudicationBasis: "verified_agent_report", ticketState: "DELIVERED", sweepIncludedRoot: false },
      facts({ rootAdjudicationBasis: "verified_agent_report" }),
    );
    expect(result.satisfied).toBe(false);
    expect(result.scenarioFailures.join(" ")).toContain("ticket ended DELIVERED");
  });

  it("does not let scenario B hide a replayed merge", () => {
    const result = gradeScenarioRun(
      crashedAfterCompletion,
      { rootState: "COMPLETED", rootAdjudicationBasis: "verified_agent_report", ticketState: "VERIFYING", sweepIncludedRoot: false },
      facts({ mergeEventCount: 2, rootAdjudicationBasis: "verified_agent_report" }),
    );
    expect(result.satisfied).toBe(false);
    expect(result.sharedFailures.map((entry) => entry.name)).toContain("child changes merged exactly once");
  });

  it("accepts a FAILED Ticket in scenario B only for the interrupted-finalization contract", () => {
    // Measured, not invented: the 2026-11-28 scenario B run ended exactly here. The root had completed from a
    // verified report, recovery advanced the Ticket into finalization, and the crash had interrupted that
    // in-flight finalization, so the plane invalidated the evidence and refused to replay anything.
    const lawful = gradeScenarioRun(
      crashedAfterCompletion,
      {
        rootState: "COMPLETED",
        rootAdjudicationBasis: "verified_agent_report",
        ticketState: "FAILED",
        sweepIncludedRoot: false,
        failureReason: "Finalization was interrupted; evidence was invalidated and no verification or review operation was replayed.",
      },
      facts({ rootAdjudicationBasis: "verified_agent_report" }),
    );
    expect(lawful.satisfied).toBe(true);

    // Same states, different reason. Without this half the rule would wave through any post-crash FAILED.
    const unlawful = gradeScenarioRun(
      crashedAfterCompletion,
      {
        rootState: "COMPLETED",
        rootAdjudicationBasis: "verified_agent_report",
        ticketState: "FAILED",
        sweepIncludedRoot: false,
        failureReason: "Reviewer report could not be parsed.",
      },
      facts({ rootAdjudicationBasis: "verified_agent_report" }),
    );
    expect(unlawful.satisfied).toBe(false);
    expect(unlawful.scenarioFailures.join(" ")).toContain("without the interrupted-finalization contract");
  });

  it("grades nothing when the scenario could not be assigned", () => {
    const result = gradeScenarioRun(
      { rootState: "CANCELLED", childState: null, ticketState: "RUNNING", rootAdjudicationBasis: null },
      { rootState: "CANCELLED", rootAdjudicationBasis: null, ticketState: "CANCELLED", sweepIncludedRoot: false },
      facts(),
    );
    expect(result.scenario).toBeNull();
    expect(result.satisfied).toBe(false);
  });

  it("reports a wrong basis rather than accepting any terminal state", () => {
    const result = gradeScenarioRun(
      crashedMidFlight,
      { rootState: "FAILED", rootAdjudicationBasis: "verified_agent_report", ticketState: "INTERRUPTED", sweepIncludedRoot: true },
      facts({ rootAdjudicationBasis: "verified_agent_report" }),
    );
    expect(result.scenarioFailures.join(" ")).toContain("basis is verified_agent_report");
  });
});

// CARD-S24-C-BASIS-MISMATCH. The table used to allow a basis in scenario C that the product can never produce
// there, and nothing in the suite could notice, because the only check was "is this string in the list". These
// cases tie the table to the call sites that write the bases, so the next dead or widened entry fails a test
// instead of surfacing as an unsatisfiable gate.
describe("the expectation table against the code that has to satisfy it", () => {
  const productSources = [
    ["store", join(serverRoot, "store", "store.ts")],
    ["scheduler", join(serverRoot, "scheduler", "scheduler.ts")],
    ["supervisor", join(serverRoot, "agents", "agent-supervisor.ts")],
  ] as const;

  const read = (file: string) => readFileSync(file, "utf8");

  it("contains no entry that its own scenario can never produce", () => {
    expect(validateExpectationTables()).toEqual([]);
  });

  it("drops the cancellation basis from the FAILED row, and says why it was never valid", () => {
    expect(expectationFor("C_root_failed_at_crash").expectedRootBases).not.toContain("cancelled_by_administrator");
    // The basis itself is still real, it just belongs to a state this table does not grade.
    expect(BASIS_ADJUDICATION_STATE.cancelled_by_administrator).toBe("CANCELLED");
    expect(basisMismatch("cancelled_by_administrator", "FAILED")).toContain("writes CANCELLED");
    expect(basisMismatch("cancelled_by_administrator", "CANCELLED")).toBeNull();
  });

  it("invents no basis: every entry appears at a real adjudication call site", () => {
    const all = productSources.map(([, file]) => read(file)).join("\n");
    for (const basis of Object.keys(BASIS_ADJUDICATION_STATE)) {
      expect(all, `${basis} is named by the table but appears in no producer source`).toContain(`"${basis}"`);
    }
  });

  it("keeps the recorded state honest at each call site", () => {
    const store = read(join(serverRoot, "store", "store.ts"));
    // The cancellation is the one place a basis is written alongside an explicit terminal state in the same
    // call. If it ever stops saying CANCELLED, the table's entry for it has to change with it.
    const cancelCall = /adjudicateAgentTerminal\(\s*node,\s*"([A-Z_]+)",\s*"cancelled_by_administrator"/.exec(store);
    expect(cancelCall, "the cancellation call site changed shape; re-read the table against it").not.toBeNull();
    expect(cancelCall?.[1]).toBe(BASIS_ADJUDICATION_STATE.cancelled_by_administrator);

    const supervisor = read(join(serverRoot, "agents", "agent-supervisor.ts"));
    // failAgentNode can only ever write FAILED, so any basis passed to it must be recorded as FAILED here.
    for (const match of supervisor.matchAll(/failAgentNode\([^;]*?"([a-z_]+)"/g)) {
      const basis = match[1] as string;
      if (BASIS_ADJUDICATION_STATE[basis] !== undefined) {
        expect(BASIS_ADJUDICATION_STATE[basis], `${basis} is passed to failAgentNode but the table says ${BASIS_ADJUDICATION_STATE[basis]}`).toBe("FAILED");
      }
    }
  });

  it("lists exactly the FAILED-capable bases that a mid-flight crash can honestly end with", () => {
    expect(basesProducing("FAILED")).toEqual([
      "dispatch_failed", "restart_sweep_still_running", "worker_failed", "worker_reported_failure",
    ]);
    expect(basesProducing("CANCELLED")).toEqual(["cancelled_by_administrator"]);
    expect(basesProducing("COMPLETED")).toEqual(["late_verified_report_after_restart", "verified_agent_report"]);
  });

  it("still refuses to grade a CANCELLED tree as one of its scenarios", () => {
    // The removal must not turn into an implicit allowance. A CANCELLED root has no row here, by design.
    const observed: S24CrashObservation = { rootState: "CANCELLED", childState: null, ticketState: "CANCELLED", rootAdjudicationBasis: "cancelled_by_administrator" };
    expect(classifyCrashState(observed).scenario).toBeNull();
  });
});
