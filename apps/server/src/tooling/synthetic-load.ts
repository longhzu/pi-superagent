// Gate S61: reproduce a synthetic load and compare scheduling behaviour only.
//
// Two honesty rules are encoded here instead of left to the reader. First, a synthetic run is synthetic: an
// artifact that does not declare `simulated: true` is refused before any comparison, because the cheapest way
// to fake a load result is to lose the label. Second, this gate is about scheduling - ordering, queue depth,
// starvation, conservation - so a metrics object carrying task-outcome fields is refused outright rather than
// filtered, since quietly dropping a field is how a benchmark claim smuggles itself into a scheduling claim.

export interface SyntheticWorkload {
  readonly id: string;
  readonly workers: number;
  readonly arrivals: readonly { readonly ticketId: string; readonly priority: number; readonly arrivalIndex: number }[];
  readonly decisionEvents: number;
  readonly simulated: true;
}

export interface SchedulingMetrics {
  readonly accepted: number;
  readonly settled: number;
  readonly stillQueued: number;
  readonly starvationRuns: number;
  readonly longestStarvationTurns: number;
  readonly admissionOrderPreserved: boolean;
  readonly decisionsProcessed: number;
  readonly perWorkerLoad: readonly number[];
  readonly simulated: true;
}

export interface BaselineSpec {
  readonly source: string;
  readonly metrics: SchedulingMetrics;
}

export interface ComparisonIssue {
  readonly code: string;
  readonly detail: string;
}

/** Sized from the M2 load profile: 4 workers, 20 queued Tickets, 40 decision events. */
export const SYNTHETIC_WORKLOAD: SyntheticWorkload = {
  id: "psa-s61-synthetic",
  workers: 4,
  arrivals: Array.from({ length: 20 }, (_, index) => ({
    // Priorities interleave so starvation is measurable rather than assumed away.
    ticketId: `T-${index + 1}`,
    priority: (index % 3) + 1,
    arrivalIndex: index,
  })),
  decisionEvents: 40,
  simulated: true,
};

export const SCHEDULING_METRIC_KEYS: readonly string[] = [
  "accepted", "settled", "stillQueued", "starvationRuns", "longestStarvationTurns",
  "admissionOrderPreserved", "decisionsProcessed", "perWorkerLoad", "simulated",
];

const byPriorityThenArrival = (workload: SyntheticWorkload) =>
  [...workload.arrivals].sort((left, right) => right.priority - left.priority || left.arrivalIndex - right.arrivalIndex);

/**
 * A discrete admission model small enough to check by eye: all tickets are present at the start, each free
 * worker takes the highest-priority waiting ticket for exactly one turn, and the run lasts `turnBudget`
 * turns. Conservation then holds by construction rather than by assertion luck, and starvation is a counted
 * wait rather than an adjective.
 */
export function simulateScheduling(
  workload: SyntheticWorkload,
  options: { turnBudget?: number; starvationAfterTurns?: number } = {},
): SchedulingMetrics {
  if (workload.simulated !== true) throw new Error("A synthetic workload must declare simulated: true.");
  if (!Number.isInteger(workload.workers) || workload.workers < 1) throw new Error("A synthetic workload needs at least one worker.");
  const turnBudget = options.turnBudget ?? Math.ceil(workload.arrivals.length / workload.workers) + 1;
  const starvationAfter = options.starvationAfterTurns ?? 2;
  const waiting = byPriorityThenArrival(workload);
  const admitted: string[] = [];
  const waits: number[] = [];
  const perWorkerLoad: number[] = Array.from({ length: workload.workers }, () => 0);
  for (let turn = 0; turn < turnBudget && waiting.length > 0; turn += 1) {
    for (let worker = 0; worker < workload.workers && waiting.length > 0; worker += 1) {
      const next = waiting.shift();
      if (next === undefined) break;
      admitted.push(next.ticketId);
      perWorkerLoad[worker] = (perWorkerLoad[worker] ?? 0) + 1;
      waits.push(turn);
    }
  }
  const expectedAdmission = byPriorityThenArrival(workload).slice(0, admitted.length).map((entry) => entry.ticketId);
  return {
    accepted: workload.arrivals.length,
    settled: admitted.length,
    stillQueued: workload.arrivals.length - admitted.length,
    starvationRuns: waits.filter((wait) => wait > starvationAfter).length,
    longestStarvationTurns: waits.length === 0 ? 0 : Math.max(...waits),
    admissionOrderPreserved: admitted.join(",") === expectedAdmission.join(","),
    decisionsProcessed: workload.decisionEvents,
    perWorkerLoad,
    simulated: true,
  };
}

/**
 * Looks for a declared synthetic-load baseline in a donor tree. A comparison needs numbers from the other
 * side, so absence is reported as absence with what was searched; nothing here invents a reference figure.
 */
export function findDshBaseline(texts: ReadonlyMap<string, string>): { baseline: BaselineSpec | null; observations: string[] } {
  const names = [...texts.keys()];
  const loadSpecs = names.filter((name) => /synthetic|load[-_]?profile|benchmark/i.test(name));
  const numericClaims: string[] = [];
  for (const [name, text] of texts) {
    const lines = text.split(/\r?\n/);
    for (let index = 0; index < lines.length; index += 1) {
      const line = lines[index] ?? "";
      if (/queue depth|starvation|admission order|decisions per minute|throughput|tasks\/min/i.test(line) && /\d/.test(line)) {
        numericClaims.push(`${name}:${index + 1}`);
      }
    }
  }
  const observations = [
    `donor files searched: ${names.length}`,
    `files whose name suggests a load spec: ${loadSpecs.length}${loadSpecs.length > 0 ? ` (${loadSpecs.slice(0, 6).join(", ")})` : ""}`,
    `lines carrying scheduling figures: ${numericClaims.length}${numericClaims.length > 0 ? ` (${numericClaims.slice(0, 6).join(", ")})` : ""}`,
  ];
  if (loadSpecs.length === 0) return { baseline: null, observations: [...observations, "no synthetic-load scenario is declared in the donor tree"] };
  if (numericClaims.length === 0) return { baseline: null, observations: [...observations, "the donor declares no scheduling figures, so there is nothing to compare against"] };
  return {
    baseline: {
      source: loadSpecs[0] ?? "unknown",
      metrics: { accepted: 0, settled: 0, stillQueued: 0, starvationRuns: 0, longestStarvationTurns: 0, admissionOrderPreserved: false, decisionsProcessed: 0, perWorkerLoad: [], simulated: true },
    },
    observations: [...observations, "candidate lines were found but are prose, not a machine-readable metrics object; a human has to transcribe them before any comparison is honest"],
  };
}

export interface ComparisonResult {
  readonly issues: readonly ComparisonIssue[];
  readonly diffs: readonly string[];
  readonly comparable: boolean;
}

/** Compares scheduling behaviour only. A non-scheduling field is a refusal, not a filter. */
export function compareScheduling(ours: unknown, theirs: unknown): ComparisonResult {
  const issues: ComparisonIssue[] = [];
  for (const [side, value] of [["ours", ours], ["theirs", theirs]] as const) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      issues.push({ code: "NOT_AN_OBJECT", detail: `${side} is not a metrics object.` });
      continue;
    }
    const record = value as Record<string, unknown>;
    if (record.simulated !== true) issues.push({ code: "UNLABELLED_SYNTHETIC", detail: `${side} does not declare simulated: true, so it cannot be compared as synthetic load.` });
    const extra = Object.keys(record).filter((key) => !SCHEDULING_METRIC_KEYS.includes(key));
    if (extra.length > 0) {
      issues.push({ code: "NON_SCHEDULING_FIELDS", detail: `${side} carries non-scheduling field(s) ${extra.slice(0, 6).join(", ")}; S61 compares scheduling behaviour only and will not silently drop them.` });
    }
  }
  if (issues.length > 0) return { issues, diffs: [], comparable: false };
  const left = ours as SchedulingMetrics;
  const right = theirs as SchedulingMetrics;
  const diffs: string[] = [];
  for (const key of ["accepted", "settled", "stillQueued", "starvationRuns", "longestStarvationTurns", "decisionsProcessed"] as const) {
    if (left[key] !== right[key]) diffs.push(`${key}: ours ${left[key]}, theirs ${right[key]}`);
  }
  if (left.admissionOrderPreserved !== right.admissionOrderPreserved) diffs.push(`admissionOrderPreserved: ours ${left.admissionOrderPreserved}, theirs ${right.admissionOrderPreserved}`);
  return { issues, diffs, comparable: true };
}

/** What our own run must hold regardless of any comparison. */
export function checkSyntheticInvariants(metrics: unknown): ComparisonIssue[] {
  if (metrics === null || typeof metrics !== "object" || Array.isArray(metrics)) {
    return [{ code: "NOT_AN_OBJECT", detail: "No metrics object was produced." }];
  }
  const record = metrics as Record<string, unknown>;
  for (const key of ["accepted", "settled", "stillQueued", "starvationRuns", "decisionsProcessed"]) {
    if (typeof record[key] !== "number") return [{ code: "MISSING_METRIC", detail: `${key} was not measured, so the invariant cannot be claimed.` }];
  }
  const typed = record as unknown as SchedulingMetrics;
  const issues: ComparisonIssue[] = [];
  if (typed.accepted !== typed.settled + typed.stillQueued) {
    issues.push({ code: "CONSERVATION", detail: `accepted ${typed.accepted} != settled ${typed.settled} + queued ${typed.stillQueued}.` });
  }
  if (typed.admissionOrderPreserved !== true) issues.push({ code: "ORDER", detail: "Priority-then-arrival admission order was not preserved." });
  if (!Array.isArray(typed.perWorkerLoad) || typed.perWorkerLoad.length === 0) issues.push({ code: "NO_WORKERS", detail: "No per-worker load was recorded." });
  if (typed.simulated !== true) issues.push({ code: "UNLABELLED_SYNTHETIC", detail: "A synthetic run must be labelled simulated." });
  return issues;
}
