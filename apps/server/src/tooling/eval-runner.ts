// EvalRunner contract for gate S60.
//
// The shape follows the pinned pi donor at packages/evals (commit 8209929f), which pairs every expected
// run and refuses to score a pair whose other half is missing: an absent observation is BLOCKED, never a
// silent zero and never a pass. That rule is the reason this file exists separately from the harness -
// a benchmark report that quietly drops unfinished tasks reads as a success rate and is not one.

export const SWE_BENCH_PIN = "SWE-bench/SWE-bench@02e7a74f" as const;

export interface EvalVerification {
  readonly commandId: string;
  readonly args: readonly string[];
  readonly expectExitCode: number;
}

export interface EvalTaskRecord {
  readonly taskId: string;
  readonly repo: string;
  readonly baseCommit: string;
  readonly problemStatement: string;
  readonly verification: readonly EvalVerification[];
  readonly category: string;
  readonly provenance: string;
}

export type EvalOutcome = "scored" | "errored" | "blocked";

export interface EvalRunObservation {
  readonly taskId: string;
  readonly runNumber: number;
  readonly outcome: EvalOutcome;
  readonly success?: boolean;
  readonly humanInterventions?: number;
  readonly tokens?: number;
  readonly durationMs?: number;
  readonly reason?: string;
}

export interface TaskPlanIssue {
  readonly code: string;
  readonly detail: string;
}

const CREDENTIAL_KEY = /(token|secret|password|passwd|apikey|api_key|credential|privatekey|private_key|pat\b)/i;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Walks a value looking for anything credential-shaped; a task file must never carry a secret. */
function findCredentialKey(value: unknown, pathSoFar: string): string | null {
  if (Array.isArray(value)) {
    for (const [index, entry] of value.entries()) {
      const found = findCredentialKey(entry, `${pathSoFar}[${index}]`);
      if (found !== null) return found;
    }
    return null;
  }
  if (!isRecord(value)) return null;
  for (const [key, entry] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key)) return `${pathSoFar === "" ? "$" : pathSoFar}.${key}`;
    const found = findCredentialKey(entry, `${pathSoFar === "" ? "$" : pathSoFar}.${key}`);
    if (found !== null) return found;
  }
  return null;
}

/**
 * Ingests one SWE-bench instance record. Only the documented public fields are read; anything else is
 * rejected rather than carried into an assignment, because the benchmark file arrives from outside the
 * trust boundary and the runner must not become a channel for unknown payload.
 */
// The failure arm is a mutable array on purpose: Array.isArray cannot narrow a readonly array member of a
// union, and callers discriminate on exactly that to tell a parsed task from a list of problems.
export function parseSweBenchInstance(raw: unknown, provenance: string = SWE_BENCH_PIN): EvalTaskRecord | TaskPlanIssue[] {
  const issues: TaskPlanIssue[] = [];
  if (!isRecord(raw)) return [{ code: "NOT_AN_OBJECT", detail: "A task record must be a JSON object." }];
  const smuggled = findCredentialKey(raw, "");
  if (smuggled !== null) issues.push({ code: "CREDENTIAL_FIELD", detail: `Task record carries a credential-shaped key at ${smuggled}.` });

  const taskId = typeof raw.instance_id === "string" ? raw.instance_id : typeof raw.taskId === "string" ? raw.taskId : null;
  if (taskId === null || taskId.trim() === "") issues.push({ code: "MISSING_TASK_ID", detail: "instance_id or taskId is required." });
  const repo = typeof raw.repo === "string" ? raw.repo : null;
  if (repo === null || !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo)) {
    issues.push({ code: "BAD_REPO", detail: "repo must be an owner/name pair." });
  }
  const baseCommit = typeof raw.base_commit === "string" ? raw.base_commit : null;
  if (baseCommit === null || !/^[a-f0-9]{7,40}$/.test(baseCommit)) {
    issues.push({ code: "BAD_BASE_COMMIT", detail: "base_commit must be a hex commit prefix." });
  }
  const problemStatement = typeof raw.problem_statement === "string" ? raw.problem_statement : null;
  if (problemStatement === null || problemStatement.trim() === "") {
    issues.push({ code: "MISSING_PROBLEM", detail: "problem_statement must be non-empty." });
  }
  const failToPass = Array.isArray(raw.FAIL_TO_PASS) ? raw.FAIL_TO_PASS : [];
  if (failToPass.length === 0) issues.push({ code: "NO_VERIFICATION", detail: "FAIL_TO_PASS is empty, so success would be unmeasurable." });
  // A pytest node id legitimately contains "::", so only a leading slash, a parent traversal or a Windows
  // drive prefix makes an entry escape the repository. Rejecting any colon would reject every real instance.
  const escaping = failToPass.filter(
    (entry) => typeof entry !== "string" || entry.startsWith("/") || entry.includes("..") || /^[A-Za-z]:/.test(entry),
  );
  if (escaping.length > 0) issues.push({ code: "ABSOLUTE_VERIFICATION_PATH", detail: "A verification identifier must stay repo-relative." });
  if (issues.length > 0) return issues;

  return {
    taskId: taskId as string,
    repo: repo as string,
    baseCommit: baseCommit as string,
    problemStatement: (problemStatement as string).slice(0, 200_000),
    verification: failToPass.map((entry, index) => ({
      commandId: `ftp-${index + 1}`,
      args: ["-m", "pytest", entry as string],
      expectExitCode: 0,
    })),
    category: typeof raw.category === "string" ? raw.category : "unspecified",
    provenance,
  };
}

/** Parses a JSONL task file, returning either the tasks or every problem found, never a partial trust. */
export function parseTaskFile(text: string, provenance?: string): { tasks: EvalTaskRecord[]; issues: TaskPlanIssue[] } {
  const tasks: EvalTaskRecord[] = [];
  const issues: TaskPlanIssue[] = [];
  const lines = text.split(/\r?\n/).filter((line) => line.trim() !== "");
  for (const [index, line] of lines.entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      issues.push({ code: "UNPARSEABLE_LINE", detail: `Line ${index + 1}: ${error instanceof Error ? error.message : String(error)}` });
      continue;
    }
    const result = parseSweBenchInstance(parsed, provenance);
    if (Array.isArray(result)) issues.push(...result.map((issue) => ({ ...issue, detail: `Line ${index + 1}: ${issue.detail}` })));
    else tasks.push(result);
  }
  return { tasks, issues };
}

/**
 * Builds the run plan. Minimum task count is enforced here rather than in the caller because S60 is a
 * claim about twenty real tasks; a plan of three must not be able to produce a report that looks like it.
 */
export function buildTaskPlan(
  tasks: readonly EvalTaskRecord[],
  options: { runsPerTask?: number; minimumTasks?: number } = {},
): { plan: Array<{ taskId: string; runNumber: number }>; issues: TaskPlanIssue[] } {
  const runsPerTask = options.runsPerTask ?? 1;
  const minimumTasks = options.minimumTasks ?? 20;
  const issues: TaskPlanIssue[] = [];
  const ids = new Set<string>();
  for (const task of tasks) {
    if (ids.has(task.taskId)) issues.push({ code: "DUPLICATE_TASK_ID", detail: `Task ${task.taskId} appears more than once.` });
    ids.add(task.taskId);
  }
  if (!Number.isSafeInteger(runsPerTask) || runsPerTask < 1) issues.push({ code: "BAD_RUN_COUNT", detail: "runsPerTask must be a positive integer." });
  if (tasks.length < minimumTasks) {
    issues.push({
      code: "BELOW_MINIMUM_TASKS",
      detail: `${tasks.length} task(s) supplied but S60 requires at least ${minimumTasks}; the gate stays NOT_RUN rather than reporting a smaller population.`,
    });
  }
  // Ordered run-major so an interrupted execution leaves whole tasks unobserved instead of leaving every
  // task half-observed, which is the failure mode that makes a partial benchmark report look complete.
  const plan: Array<{ taskId: string; runNumber: number }> = [];
  for (let run = 1; run <= runsPerTask; run += 1) {
    for (const task of tasks) plan.push({ taskId: task.taskId, runNumber: run });
  }
  return { plan: issues.length > 0 ? [] : plan, issues };
}

/** Nearest-rank percentile on an unsorted sample; returns null for an empty sample rather than 0. */
export function percentile(values: readonly number[], quantile: number): number | null {
  if (values.length === 0) return null;
  if (!(quantile > 0 && quantile <= 1)) throw new RangeError("quantile must be in (0, 1].");
  const sorted = [...values].sort((left, right) => left - right);
  const rank = Math.ceil(quantile * sorted.length) - 1;
  return sorted[Math.max(0, Math.min(sorted.length - 1, rank))] ?? null;
}

export interface EvalSummary {
  readonly expectedRuns: number;
  readonly scoredRuns: number;
  readonly erroredRuns: number;
  readonly blockedRuns: number;
  readonly coverage: number;
  readonly successRate: number | null;
  readonly humanInterventionsPerTask: number | null;
  readonly totalTokens: number | null;
  readonly p50DurationMs: number | null;
  readonly p95DurationMs: number | null;
  readonly gateEligible: boolean;
  readonly reason: string;
}

/**
 * Success rate is computed over scored runs only, and the report says so with `coverage`. The pair of
 * numbers is what makes the figure honest: 90 percent over 4 scored runs out of 20 expected is not a
 * result, and a reader must be able to see that from the artifact alone.
 */
export function summarizeRuns(expected: readonly string[], observations: readonly EvalRunObservation[]): EvalSummary {
  const keyed = new Map<string, EvalRunObservation>();
  for (const observation of observations) keyed.set(`${observation.taskId}#${observation.runNumber}`, observation);
  const scored: EvalRunObservation[] = [];
  let errored = 0;
  let blocked = 0;
  for (const runKey of expected) {
    const observation = keyed.get(runKey);
    if (observation === undefined) blocked += 1;
    else if (observation.outcome === "errored") errored += 1;
    else if (observation.outcome === "blocked") blocked += 1;
    else scored.push(observation);
  }
  const durations = scored.map((entry) => entry.durationMs).filter((entry): entry is number => typeof entry === "number");
  const tokens = scored.map((entry) => entry.tokens).filter((entry): entry is number => typeof entry === "number");
  const interventions = scored.map((entry) => entry.humanInterventions).filter((entry): entry is number => typeof entry === "number");
  const passes = scored.filter((entry) => entry.success === true).length;
  const coverage = expected.length === 0 ? 0 : scored.length / expected.length;
  const gateEligible = expected.length >= 20 && scored.length === expected.length;
  // Every disqualifying condition is named. Reporting only the first one let a report that was both short
  // of population and incomplete read as though fixing the count alone would be enough.
  const reasons: string[] = [];
  if (expected.length < 20) reasons.push(`fewer than 20 runs were expected (${expected.length}), which cannot support the S60 claim`);
  if (scored.length !== expected.length) reasons.push(`${blocked + errored} of ${expected.length} runs did not produce a score, so no success rate may be read as the gate`);
  return {
    expectedRuns: expected.length,
    scoredRuns: scored.length,
    erroredRuns: errored,
    blockedRuns: blocked,
    coverage,
    successRate: scored.length === 0 ? null : passes / scored.length,
    humanInterventionsPerTask: interventions.length === 0 ? null : interventions.reduce((left, right) => left + right, 0) / interventions.length,
    totalTokens: tokens.length === 0 ? null : tokens.reduce((left, right) => left + right, 0),
    p50DurationMs: percentile(durations, 0.5),
    p95DurationMs: percentile(durations, 0.95),
    gateEligible,
    reason: gateEligible
      ? "Every expected run was scored, so the population matches the gate claim."
      : `S60 stays NOT_RUN: ${reasons.join("; ")}.`,
  };
}
