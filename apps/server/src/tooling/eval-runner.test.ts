import { describe, expect, it } from "vitest";
import {
  buildTaskPlan,
  parseSweBenchInstance,
  parseTaskFile,
  percentile,
  summarizeRuns,
  type EvalRunObservation,
  type EvalTaskRecord,
} from "./eval-runner.js";

const validRecord = {
  instance_id: "sympy__sympy-20322",
  repo: "sympy/sympy",
  base_commit: "2faacc8a9b91026ae47b88c7fbca9b17820dc2a4",
  problem_statement: "Matrix power returns wrong shape for exponent 0",
  FAIL_TO_PASS: ["sympy/matrices/tests/test_matrices.py::test_matrix_pow_zero"],
  category: "bug",
};

const task = (taskId: string): EvalTaskRecord => ({
  taskId,
  repo: "sympy/sympy",
  baseCommit: "2faacc8",
  problemStatement: "statement",
  verification: [{ commandId: "ftp-1", args: ["-c", "pass"], expectExitCode: 0 }],
  category: "bug",
  provenance: "fixture",
});

describe("SWE-bench instance ingestion", () => {
  it("accepts a documented instance record and derives relative verification", () => {
    const result = parseSweBenchInstance(validRecord);
    expect(Array.isArray(result)).toBe(false);
    const record = result as EvalTaskRecord;
    expect(record.taskId).toBe("sympy__sympy-20322");
    expect(record.verification).toHaveLength(1);
    expect(record.provenance).toContain("SWE-bench");
  });

  it("refuses a record carrying a credential-shaped key instead of passing it through", () => {
    const issues = parseSweBenchInstance({ ...validRecord, github_token: "ghp_x" }) as { code: string }[];
    expect(issues.map((issue) => issue.code)).toContain("CREDENTIAL_FIELD");
  });

  it("refuses a secret nested inside metadata, not only at the top level", () => {
    const issues = parseSweBenchInstance({ ...validRecord, meta: { hints: [{ api_key: "k" }] } }) as { code: string }[];
    expect(issues.map((issue) => issue.code)).toContain("CREDENTIAL_FIELD");
  });

  it("refuses an instance with no FAIL_TO_PASS, because success would be unmeasurable", () => {
    const issues = parseSweBenchInstance({ ...validRecord, FAIL_TO_PASS: [] }) as { code: string }[];
    expect(issues.map((issue) => issue.code)).toContain("NO_VERIFICATION");
  });

  it("refuses an absolute or traversing verification path", () => {
    const issues = parseSweBenchInstance({ ...validRecord, FAIL_TO_PASS: ["../../etc/passwd::test"] }) as { code: string }[];
    expect(issues.map((issue) => issue.code)).toContain("ABSOLUTE_VERIFICATION_PATH");
  });

  it("refuses a non-hex base commit", () => {
    const issues = parseSweBenchInstance({ ...validRecord, base_commit: "not-a-commit" }) as { code: string }[];
    expect(issues.map((issue) => issue.code)).toContain("BAD_BASE_COMMIT");
  });
});

describe("task file parsing", () => {
  it("collects every problem with its line number instead of stopping at the first", () => {
    const text = [JSON.stringify(validRecord), "{ not json", JSON.stringify({ ...validRecord, instance_id: "" })].join("\n");
    const { tasks, issues } = parseTaskFile(text);
    expect(tasks).toHaveLength(1);
    expect(issues.some((issue) => issue.code === "UNPARSEABLE_LINE" && issue.detail.includes("Line 2"))).toBe(true);
    expect(issues.some((issue) => issue.code === "MISSING_TASK_ID" && issue.detail.includes("Line 3"))).toBe(true);
  });

  it("ignores blank lines rather than reporting them as failures", () => {
    const { tasks, issues } = parseTaskFile(`${JSON.stringify(validRecord)}\n\n\n`);
    expect(tasks).toHaveLength(1);
    expect(issues).toHaveLength(0);
  });
});

describe("run planning", () => {
  it("refuses to plan a population smaller than the S60 claim", () => {
    const { plan, issues } = buildTaskPlan([task("a"), task("b")], { minimumTasks: 20 });
    expect(plan).toHaveLength(0);
    expect(issues.map((issue) => issue.code)).toContain("BELOW_MINIMUM_TASKS");
  });

  it("refuses a duplicate task id", () => {
    const { issues } = buildTaskPlan([task("a"), task("a")], { minimumTasks: 1 });
    expect(issues.map((issue) => issue.code)).toContain("DUPLICATE_TASK_ID");
  });

  it("plans run-major so an interrupted run leaves whole tasks unobserved", () => {
    const { plan } = buildTaskPlan([task("a"), task("b"), task("c")], { runsPerTask: 2, minimumTasks: 2 });
    expect(plan.slice(0, 3)).toEqual([
      { taskId: "a", runNumber: 1 },
      { taskId: "b", runNumber: 1 },
      { taskId: "c", runNumber: 1 },
    ]);
    expect(plan).toHaveLength(6);
  });
});

describe("percentiles", () => {
  it("returns null for an empty sample instead of zero", () => {
    expect(percentile([], 0.95)).toBeNull();
  });

  it("computes nearest-rank p50 and p95", () => {
    const values = [10, 20, 30, 40, 50, 60, 70, 80, 90, 100];
    expect(percentile(values, 0.5)).toBe(50);
    expect(percentile(values, 0.95)).toBe(100);
  });

  it("rejects an out-of-range quantile", () => {
    expect(() => percentile([1], 0)).toThrow(RangeError);
  });
});

describe("run summarisation", () => {
  const expected = ["a#1", "b#1", "c#1", "d#1"];
  const expected20 = Array.from({ length: 20 }, (_, index) => `t${index + 1}#1`);
  const scored = (taskId: string, success: boolean): EvalRunObservation => ({
    taskId,
    runNumber: 1,
    outcome: "scored",
    success,
    tokens: 1000,
    durationMs: 5000,
    humanInterventions: success ? 0 : 1,
  });

  it("counts a missing observation as blocked, never as a failure that inflates confidence", () => {
    const summary = summarizeRuns(expected, [scored("a", true), scored("b", true)]);
    expect(summary.blockedRuns).toBe(2);
    expect(summary.scoredRuns).toBe(2);
    expect(summary.coverage).toBeCloseTo(0.5);
    expect(summary.gateEligible).toBe(false);
    expect(summary.reason).toContain("did not produce a score");
  });

  it("reports success over scored runs and keeps the coverage visible next to it", () => {
    const summary = summarizeRuns(expected, [scored("a", true), scored("b", true), scored("c", false), scored("d", true)]);
    expect(summary.successRate).toBeCloseTo(0.75);
    expect(summary.humanInterventionsPerTask).toBeCloseTo(0.25);
    expect(summary.totalTokens).toBe(4000);
    // Four runs is a measurement, not the twenty-run claim S60 makes, so eligibility stays off.
    expect(summary.gateEligible).toBe(false);
  });

  it("grants eligibility only at twenty fully scored runs", () => {
    const all = expected20.map((key) => scored(key.split("#")[0] as string, true));
    const summary = summarizeRuns(expected20, all);
    expect(summary.gateEligible).toBe(true);
    expect(summary.reason).toContain("population matches the gate claim");
  });

  it("refuses a success rate when nothing was scored", () => {
    const summary = summarizeRuns(expected, [{ taskId: "a", runNumber: 1, outcome: "errored", reason: "crash" }]);
    expect(summary.successRate).toBeNull();
    expect(summary.erroredRuns).toBe(1);
  });

  it("will not call a sub-20 population gate eligible even when fully scored", () => {
    const summary = summarizeRuns(["a#1", "b#1"], [scored("a", true), scored("b", true)]);
    expect(summary.gateEligible).toBe(false);
    expect(summary.reason).toContain("cannot support the S60 claim");
  });
});
