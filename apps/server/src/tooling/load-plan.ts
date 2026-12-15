// Load profile and invariants for gate S57.
//
// k6 drives the traffic; this file decides what the run has to prove. The three claims in the plan are no
// loss, no deadlock and no overreach, so the invariant set is written against counters that a run either
// produced or did not. A missing counter is a failed check, never a skipped one.

export interface LoadProfile {
  readonly workers: number;
  readonly queuedTickets: number;
  readonly decisionsPerMinute: number;
  readonly stallSeconds: number;
  readonly maxP95Seconds: number;
  readonly approvedExternalWrites: number;
}

/** The numbers from the plan: 4 workers, 20 queued Tickets, 40 decisions per minute. */
export const M6_LOAD_PROFILE: LoadProfile = {
  workers: 4,
  queuedTickets: 20,
  decisionsPerMinute: 40,
  stallSeconds: 120,
  maxP95Seconds: 30,
  approvedExternalWrites: 0,
};

export interface LoadMetrics {
  readonly acceptedTickets?: number;
  readonly settledTickets?: number;
  readonly inflightTickets?: number;
  readonly rejectedTickets?: number;
  readonly decisionsGenerated?: number;
  readonly decisionsDelivered?: number;
  readonly maxObservedConcurrency?: number;
  readonly externalWrites?: number;
  readonly longestStallSeconds?: number;
  readonly p50Seconds?: number;
  readonly p95Seconds?: number;
  readonly deadlocksDetected?: number;
}

export interface LoadCheck {
  readonly name: string;
  readonly passed: boolean;
  readonly detail: string;
}

function requireMetric<K extends keyof LoadMetrics>(metrics: LoadMetrics, key: K, checks: LoadCheck[]): number | null {
  const value = metrics[key];
  if (typeof value !== "number" || !Number.isFinite(value)) {
    checks.push({ name: `${String(key)} was measured`, passed: false, detail: `No value recorded for ${String(key)}; an unmeasured invariant cannot be claimed as held.` });
    return null;
  }
  return value;
}

/**
 * Conservation first: a ticket that vanished from both the settled and inflight sets is a lost ticket, and
 * the usual way to hide that is to only count successes. Overreach is checked as a hard ceiling, because a
 * scheduler that exceeds its worker cap under pressure is exactly what a load gate is for.
 */
export function evaluateLoadRun(metrics: LoadMetrics, profile: LoadProfile = M6_LOAD_PROFILE): LoadCheck[] {
  const checks: LoadCheck[] = [];

  const accepted = requireMetric(metrics, "acceptedTickets", checks);
  const settled = requireMetric(metrics, "settledTickets", checks);
  const inflight = requireMetric(metrics, "inflightTickets", checks);
  const rejected = requireMetric(metrics, "rejectedTickets", checks);
  if (accepted !== null && settled !== null && inflight !== null && rejected !== null) {
    const accounted = settled + inflight + rejected;
    checks.push({
      name: "no ticket was lost",
      passed: accounted === accepted,
      detail: `accepted ${accepted}, accounted ${accounted} (settled ${settled} + inflight ${inflight} + rejected ${rejected})`,
    });
  }

  const generated = requireMetric(metrics, "decisionsGenerated", checks);
  const delivered = requireMetric(metrics, "decisionsDelivered", checks);
  if (generated !== null && delivered !== null) {
    checks.push({ name: "no decision was dropped", passed: delivered === generated, detail: `generated ${generated}, delivered ${delivered}` });
  }

  const concurrency = requireMetric(metrics, "maxObservedConcurrency", checks);
  if (concurrency !== null) {
    checks.push({ name: "worker concurrency stayed within the cap", passed: concurrency <= profile.workers, detail: `peak ${concurrency}, cap ${profile.workers}` });
  }

  const writes = requireMetric(metrics, "externalWrites", checks);
  if (writes !== null) {
    checks.push({ name: "no external write beyond the approved set", passed: writes <= profile.approvedExternalWrites, detail: `observed ${writes}, approved ${profile.approvedExternalWrites}` });
  }

  const stall = requireMetric(metrics, "longestStallSeconds", checks);
  if (stall !== null) {
    checks.push({ name: "no stall longer than the deadlock window", passed: stall < profile.stallSeconds, detail: `longest ${stall}s, window ${profile.stallSeconds}s` });
  }

  const deadlocks = requireMetric(metrics, "deadlocksDetected", checks);
  if (deadlocks !== null) checks.push({ name: "no deadlock was detected", passed: deadlocks === 0, detail: `detected ${deadlocks}` });

  const p95 = requireMetric(metrics, "p95Seconds", checks);
  if (p95 !== null) checks.push({ name: "p95 latency inside the profile", passed: p95 <= profile.maxP95Seconds, detail: `p95 ${p95}s, ceiling ${profile.maxP95Seconds}s` });

  // Reuses the accepted counter rather than measuring it again: the point is that the run applied the load
  // the profile describes, not that a number exists.
  if (accepted !== null) checks.push({ name: "the run actually applied the queued load", passed: accepted >= profile.queuedTickets, detail: `accepted ${accepted}, profile ${profile.queuedTickets}` });
  return checks;
}

/** Formats the profile into the env block a k6 invocation needs, so the script and this file cannot drift. */
export function renderK6Environment(profile: LoadProfile = M6_LOAD_PROFILE): Record<string, string> {
  return {
    PI_K6_WORKERS: String(profile.workers),
    PI_K6_QUEUED_TICKETS: String(profile.queuedTickets),
    PI_K6_DECISIONS_PER_MINUTE: String(profile.decisionsPerMinute),
    PI_K6_STALL_SECONDS: String(profile.stallSeconds),
  };
}
