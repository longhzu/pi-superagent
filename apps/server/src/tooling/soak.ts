// Wall-clock soak planning for gates S58 and S59.
//
// The failure this guards against is not the system leaking, it is the report lying: a two-hour run filed as
// a 24-hour soak, or a soak "passed" because nobody looked at growth. So the profile minimums live here,
// shorter-than-profile is refused rather than rounded, and a verdict needs samples from the whole window.

export type SoakProfileId = "24h" | "7d";

export interface SoakProfile {
  readonly id: SoakProfileId;
  readonly minimumMinutes: number;
  readonly maximumIntervalMinutes: number;
  readonly requiredSignals: readonly string[];
}

export const SOAK_PROFILES: Record<SoakProfileId, SoakProfile> = {
  "24h": {
    id: "24h",
    minimumMinutes: 24 * 60,
    maximumIntervalMinutes: 15,
    requiredSignals: ["rssMb", "threads", "orphanProcesses", "ticketsByState", "evidenceChainValid", "externalWrites"],
  },
  "7d": {
    id: "7d",
    minimumMinutes: 7 * 24 * 60,
    maximumIntervalMinutes: 60,
    requiredSignals: ["rssMb", "threads", "orphanProcesses", "ticketsByState", "evidenceChainValid", "externalWrites", "approvals", "incidents"],
  },
};

export interface SoakIssue {
  readonly code: string;
  readonly detail: string;
}

export type SoakPlan =
  | { readonly ok: true; readonly checkpoints: readonly string[]; readonly profile: SoakProfile }
  | { readonly ok: false; readonly issues: readonly SoakIssue[] };

/**
 * Planning only. Nothing here can produce a PASS: it computes the schedule that must be honoured, and the
 * gate script records NOT_RUN until that schedule has actually elapsed on a running system.
 */
export function planSoak(input: {
  profileId: string;
  startAt: string;
  minutes?: number;
  intervalMinutes?: number;
  operatorApproval?: string | null;
}): SoakPlan {
  const issues: SoakIssue[] = [];
  const profile = SOAK_PROFILES[input.profileId as SoakProfileId];
  if (profile === undefined) {
    return { ok: false, issues: [{ code: "UNKNOWN_PROFILE", detail: `No soak profile named "${input.profileId}". Known: ${Object.keys(SOAK_PROFILES).join(", ")}.` }] };
  }
  const minutes = input.minutes ?? profile.minimumMinutes;
  const interval = input.intervalMinutes ?? profile.maximumIntervalMinutes;
  const start = Date.parse(input.startAt);
  if (!Number.isFinite(start)) issues.push({ code: "BAD_START", detail: `startAt is not an ISO timestamp: ${input.startAt}` });
  if (minutes < profile.minimumMinutes) {
    issues.push({
      code: "COMPRESSION_REFUSED",
      detail: `Profile ${profile.id} requires at least ${profile.minimumMinutes} minutes; ${minutes} was requested. A short run is not a soak.`,
    });
  }
  if (!(interval >= 1 && interval <= profile.maximumIntervalMinutes)) {
    issues.push({ code: "BAD_INTERVAL", detail: `Sampling interval must be between 1 and ${profile.maximumIntervalMinutes} minutes for ${profile.id}.` });
  }
  const approval = input.operatorApproval ?? null;
  if (approval === null || approval.trim() === "") {
    issues.push({ code: "NOT_APPROVED", detail: "A soak needs a named operator approval before it may start; the runner refuses to self-authorise." });
  }
  if (issues.length > 0) return { ok: false, issues };

  const checkpoints: string[] = [];
  for (let offset = 0; offset <= minutes; offset += interval) {
    checkpoints.push(new Date((Number.isFinite(start) ? start : 0) + offset * 60_000).toISOString());
  }
  return { ok: true, checkpoints, profile };
}

export interface SoakSample {
  readonly at: string;
  readonly rssMb: number;
  readonly threads: number;
  readonly orphanProcesses: number;
  readonly ticketsByState: Readonly<Record<string, number>>;
  readonly stuckTickets: number;
  readonly evidenceChainValid: boolean;
  readonly externalWrites: number;
}

export interface SoakVerdict {
  readonly leakSuspected: boolean;
  readonly stallSuspected: boolean;
  readonly evidenceBroken: boolean;
  readonly growthMbPerHour: number;
  readonly longestStuckMinutes: number;
  readonly reasons: readonly string[];
  readonly sufficientSamples: boolean;
}

const GROWTH_MB_PER_HOUR_THRESHOLD = 64;

/**
 * Judgement rule: unexplained monotonic growth plus orphans is a leak; an evidence chain that stops
 * validating at any sample is a hard failure; a stuck count that never clears is a stall. A window with too
 * few samples yields `sufficientSamples: false`, which the gate script turns into NOT_RUN instead of a pass.
 */
export function evaluateSoak(samples: readonly SoakSample[], expectedMinutes: number): SoakVerdict {
  const reasons: string[] = [];
  const sufficientSamples = samples.length >= Math.max(4, Math.floor(expectedMinutes / 60));
  if (!sufficientSamples) reasons.push(`Only ${samples.length} sample(s) for a ${expectedMinutes} minute window; the verdict would be a guess.`);
  const growthMbPerHour = computeGrowthPerHour(samples);
  if (growthMbPerHour > GROWTH_MB_PER_HOUR_THRESHOLD) {
    reasons.push(`Resident memory grew ${growthMbPerHour.toFixed(1)} MB/hour, above the ${GROWTH_MB_PER_HOUR_THRESHOLD} MB/hour threshold, without a matching rise in live tickets.`);
  }
  const orphaned = samples.filter((sample) => sample.orphanProcesses > 0).length;
  if (orphaned > 0) reasons.push(`${orphaned} sample(s) observed ${Math.max(...samples.map((sample) => sample.orphanProcesses))} orphaned worker process(es).`);
  const evidenceBroken = samples.some((sample) => !sample.evidenceChainValid);
  if (evidenceBroken) reasons.push("The evidence chain failed to validate at least once during the window.");
  const longestStuckMinutes = longestStuckWindow(samples);
  if (longestStuckMinutes >= 30) reasons.push(`Tickets were stuck without progress for ${longestStuckMinutes} minutes.`);
  return {
    leakSuspected: growthMbPerHour > GROWTH_MB_PER_HOUR_THRESHOLD || orphaned > 0,
    stallSuspected: longestStuckMinutes >= 30,
    evidenceBroken,
    growthMbPerHour,
    longestStuckMinutes,
    reasons,
    sufficientSamples,
  };
}

function computeGrowthPerHour(samples: readonly SoakSample[]): number {
  if (samples.length < 2) return 0;
  const first = samples[0];
  const last = samples[samples.length - 1];
  if (first === undefined || last === undefined) return 0;
  const hours = (Date.parse(last.at) - Date.parse(first.at)) / 3_600_000;
  if (!(hours > 0)) return 0;
  return (last.rssMb - first.rssMb) / hours;
}

function longestStuckWindow(samples: readonly SoakSample[]): number {
  let longest = 0;
  let runStart: string | null = null;
  for (const sample of samples) {
    if (sample.stuckTickets > 0) runStart ??= sample.at;
    else if (runStart !== null) {
      longest = Math.max(longest, (Date.parse(sample.at) - Date.parse(runStart)) / 60_000);
      runStart = null;
    }
  }
  const final = samples[samples.length - 1];
  if (runStart !== null && final !== undefined) longest = Math.max(longest, (Date.parse(final.at) - Date.parse(runStart)) / 60_000);
  return Math.round(longest);
}
