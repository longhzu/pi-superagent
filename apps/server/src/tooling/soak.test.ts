import { describe, expect, it } from "vitest";
import { evaluateSoak, planSoak, SOAK_PROFILES, type SoakSample } from "./soak.js";

const start = "2026-11-26T00:00:00.000Z";
const codes = (plan: ReturnType<typeof planSoak>): string[] => (plan.ok ? [] : plan.issues.map((issue) => issue.code));

describe("planSoak", () => {
  it("refuses to compress a 24-hour profile into a shorter run", () => {
    const plan = planSoak({ profileId: "24h", startAt: start, minutes: 120, operatorApproval: "operator" });
    expect(plan.ok).toBe(false);
    expect(codes(plan)).toContain("COMPRESSION_REFUSED");
  });

  it("refuses to start without a named operator approval", () => {
    const missing = planSoak({ profileId: "24h", startAt: start });
    expect(codes(missing)).toContain("NOT_APPROVED");
    const blank = planSoak({ profileId: "24h", startAt: start, operatorApproval: "   " });
    expect(codes(blank)).toContain("NOT_APPROVED");
  });

  it("rejects an unknown profile name instead of inventing a duration", () => {
    const plan = planSoak({ profileId: "1h", startAt: start, operatorApproval: "operator" });
    expect(codes(plan)).toContain("UNKNOWN_PROFILE");
  });

  it("rejects a start time that is not parseable", () => {
    const plan = planSoak({ profileId: "24h", startAt: "next Tuesday", operatorApproval: "operator" });
    expect(codes(plan)).toContain("BAD_START");
  });

  it("rejects sampling so sparse the window could hide a stall", () => {
    const plan = planSoak({ profileId: "24h", startAt: start, intervalMinutes: 240, operatorApproval: "operator" });
    expect(codes(plan)).toContain("BAD_INTERVAL");
  });

  it("lays out checkpoints that cover the whole minimum window", () => {
    const plan = planSoak({ profileId: "24h", startAt: start, operatorApproval: "operator" });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.checkpoints[0]).toBe(start);
    expect(new Date(plan.checkpoints[plan.checkpoints.length - 1] as string).getTime() - new Date(start).getTime()).toBe(24 * 60 * 60_000);
    expect(plan.checkpoints).toHaveLength(97);
    expect(plan.profile.requiredSignals).toContain("evidenceChainValid");
  });

  it("keeps the 7-day profile at seven days", () => {
    expect(SOAK_PROFILES["7d"].minimumMinutes).toBe(10_080);
    const plan = planSoak({ profileId: "7d", startAt: start, minutes: 1440, operatorApproval: "operator" });
    expect(codes(plan)).toContain("COMPRESSION_REFUSED");
  });
});

const sample = (overrides: Partial<SoakSample> & { at: string }): SoakSample => ({
  rssMb: 300,
  threads: 12,
  orphanProcesses: 0,
  ticketsByState: { RUNNING: 1 },
  stuckTickets: 0,
  evidenceChainValid: true,
  externalWrites: 0,
  ...overrides,
});

describe("evaluateSoak", () => {
  it("reports insufficient samples instead of a clean verdict", () => {
    const verdict = evaluateSoak([sample({ at: start }), sample({ at: "2026-11-26T01:00:00.000Z" })], 1440);
    expect(verdict.sufficientSamples).toBe(false);
    expect(verdict.reasons.some((reason) => reason.includes("would be a guess"))).toBe(true);
  });

  it("flags sustained resident-memory growth above the threshold", () => {
    const samples = Array.from({ length: 25 }, (_, hour) => sample({ at: new Date(Date.parse(start) + hour * 3_600_000).toISOString(), rssMb: 300 + hour * 120 }));
    const verdict = evaluateSoak(samples, 1440);
    expect(verdict.leakSuspected).toBe(true);
    expect(verdict.growthMbPerHour).toBeCloseTo(120);
  });

  it("treats a flat profile as no leak", () => {
    const samples = Array.from({ length: 25 }, (_, hour) => sample({ at: new Date(Date.parse(start) + hour * 3_600_000).toISOString(), rssMb: 300 }));
    const verdict = evaluateSoak(samples, 1440);
    expect(verdict.leakSuspected).toBe(false);
    expect(verdict.sufficientSamples).toBe(true);
    expect(verdict.reasons).toHaveLength(0);
  });

  it("counts an orphaned worker as a leak even when memory is flat", () => {
    const samples = Array.from({ length: 25 }, (_, hour) => sample({ at: new Date(Date.parse(start) + hour * 3_600_000).toISOString(), orphanProcesses: hour > 10 ? 2 : 0 }));
    expect(evaluateSoak(samples, 1440).leakSuspected).toBe(true);
  });

  it("hard-fails the window if the evidence chain stops validating at any sample", () => {
    const samples = Array.from({ length: 25 }, (_, hour) => sample({ at: new Date(Date.parse(start) + hour * 3_600_000).toISOString(), evidenceChainValid: hour !== 12 }));
    expect(evaluateSoak(samples, 1440).evidenceBroken).toBe(true);
  });

  it("detects a stuck run that never clears by the end of the window", () => {
    const samples = Array.from({ length: 25 }, (_, hour) => sample({ at: new Date(Date.parse(start) + hour * 3_600_000).toISOString(), stuckTickets: hour >= 20 ? 3 : 0 }));
    const verdict = evaluateSoak(samples, 1440);
    expect(verdict.stallSuspected).toBe(true);
    expect(verdict.longestStuckMinutes).toBeGreaterThanOrEqual(30);
  });
});
