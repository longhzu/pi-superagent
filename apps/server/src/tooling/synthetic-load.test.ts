import { describe, expect, it } from "vitest";
import {
  checkSyntheticInvariants,
  compareScheduling,
  findDshBaseline,
  simulateScheduling,
  SYNTHETIC_WORKLOAD,
  type SyntheticWorkload,
} from "./synthetic-load.js";

const workload = (overrides: Partial<SyntheticWorkload> = {}): SyntheticWorkload => ({
  ...SYNTHETIC_WORKLOAD,
  ...overrides,
  simulated: true,
});

describe("the synthetic model", () => {
  it("is conserved: every accepted ticket is either settled or still queued", () => {
    const metrics = simulateScheduling(workload());
    expect(metrics.accepted).toBe(metrics.settled + metrics.stillQueued);
    expect(checkSyntheticInvariants(metrics)).toHaveLength(0);
  });

  it("settles a burst when the turn budget covers it, and does not when it does not", () => {
    expect(simulateScheduling(workload()).settled).toBe(20);
    const starved = simulateScheduling(workload(), { turnBudget: 2 });
    expect(starved.settled).toBe(8);
    expect(starved.stillQueued).toBe(12);
    expect(starved.accepted).toBe(starved.settled + starved.stillQueued);
  });

  it("admits by priority then arrival", () => {
    const metrics = simulateScheduling(workload());
    expect(metrics.admissionOrderPreserved).toBe(true);
  });

  it("counts starvation as a measured wait, not an adjective", () => {
    // With 4 workers and two turns, eight tickets are admitted: four at turn 0 and four at turn 1, so the
    // longest wait is exactly one turn and only the turn-1 batch counts against a threshold of zero.
    const metrics = simulateScheduling(workload(), { turnBudget: 2, starvationAfterTurns: 0 });
    expect(metrics.longestStarvationTurns).toBe(1);
    expect(metrics.starvationRuns).toBe(4);
    const generous = simulateScheduling(workload(), { turnBudget: 2, starvationAfterTurns: 1 });
    expect(generous.starvationRuns).toBe(0);
  });

  it("refuses an unlabelled workload instead of running it as if it were real", () => {
    expect(() => simulateScheduling({ ...workload(), simulated: false as unknown as true })).toThrow(/must declare simulated: true/);
  });

  it("refuses a workload with no workers", () => {
    expect(() => simulateScheduling(workload({ workers: 0 }))).toThrow(/at least one worker/);
  });

  it("distributes load across the declared worker count", () => {
    const metrics = simulateScheduling(workload({ workers: 5 }));
    expect(metrics.perWorkerLoad).toHaveLength(5);
    expect(metrics.perWorkerLoad.reduce((left, right) => left + right, 0)).toBe(metrics.settled);
  });
});

describe("baseline discovery", () => {
  it("reports absence rather than inventing a reference figure", () => {
    const texts = new Map([["README.md", "A quiet prototype with no load section at all."]]);
    const result = findDshBaseline(texts);
    expect(result.baseline).toBeNull();
    expect(result.observations.join(" ")).toContain("no synthetic-load scenario is declared");
  });

  it("distinguishes a declared scenario with no numbers from a file that never mentions load", () => {
    const result = findDshBaseline(new Map([["docs/synthetic-load.md", "We discuss queue behaviour qualitatively."]]));
    expect(result.baseline).toBeNull();
    expect(result.observations.join(" ")).toContain("declares no scheduling figures");
  });

  it("stops at prose when scheduling figures are not machine-readable", () => {
    const result = findDshBaseline(new Map([["docs/benchmark.md", "queue depth reached 12 and throughput was 40 tasks/min"]]));
    expect(result.baseline?.metrics.accepted).toBe(0);
    expect(result.observations.join(" ")).toContain("a human has to transcribe them");
  });
});

describe("comparison honesty", () => {
  const ours = simulateScheduling(workload());

  it("refuses to compare an unlabelled side", () => {
    const result = compareScheduling({ ...ours, simulated: false }, ours);
    expect(result.comparable).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("UNLABELLED_SYNTHETIC");
  });

  it("refuses task-outcome fields instead of quietly ignoring them", () => {
    const result = compareScheduling({ ...ours, successRate: 0.9 }, ours);
    expect(result.comparable).toBe(false);
    expect(result.issues.map((issue) => issue.code)).toContain("NON_SCHEDULING_FIELDS");
  });

  it("refuses a malformed metrics side", () => {
    expect(compareScheduling(null, ours).issues.map((issue) => issue.code)).toContain("NOT_AN_OBJECT");
  });

  it("reports scheduling differences and nothing else", () => {
    const result = compareScheduling(ours, { ...ours, settled: 12, stillQueued: 8, admissionOrderPreserved: false });
    expect(result.comparable).toBe(true);
    expect(result.diffs.some((line) => line.startsWith("settled:"))).toBe(true);
    expect(result.diffs.some((line) => line.startsWith("admissionOrderPreserved:"))).toBe(true);
    expect(result.diffs.every((line) => !/success|token/i.test(line))).toBe(true);
  });

  it("agrees with itself, which is what makes a diff meaningful", () => {
    const result = compareScheduling(ours, ours);
    expect(result.comparable).toBe(true);
    expect(result.diffs).toHaveLength(0);
  });
});

describe("invariants", () => {
  it("fails closed when a counter was never measured", () => {
    const issues = checkSyntheticInvariants({ accepted: 20, simulated: true });
    expect(issues.map((issue) => issue.code)).toContain("MISSING_METRIC");
  });

  it("catches a broken conservation identity", () => {
    const issues = checkSyntheticInvariants({
      accepted: 20, settled: 17, stillQueued: 2, starvationRuns: 0, longestStarvationTurns: 0,
      admissionOrderPreserved: true, decisionsProcessed: 40, perWorkerLoad: [5, 5, 5, 4], simulated: true,
    });
    expect(issues.map((issue) => issue.code)).toContain("CONSERVATION");
  });

  it("catches a lost admission order", () => {
    const issues = checkSyntheticInvariants({ ...simulateScheduling(workload()), admissionOrderPreserved: false });
    expect(issues.map((issue) => issue.code)).toContain("ORDER");
  });

  it("refuses a non-object", () => {
    expect(checkSyntheticInvariants("nonsense").map((issue) => issue.code)).toContain("NOT_AN_OBJECT");
  });
});
