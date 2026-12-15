import { describe, expect, it } from "vitest";
import { evaluateLoadRun, M6_LOAD_PROFILE, renderK6Environment, type LoadMetrics } from "./load-plan.js";

const clean: LoadMetrics = {
  acceptedTickets: 20,
  settledTickets: 18,
  inflightTickets: 2,
  rejectedTickets: 0,
  decisionsGenerated: 40,
  decisionsDelivered: 40,
  maxObservedConcurrency: 4,
  externalWrites: 0,
  longestStallSeconds: 9,
  p50Seconds: 6,
  p95Seconds: 12,
  deadlocksDetected: 0,
};

const failed = (metrics: LoadMetrics, name: string): boolean =>
  evaluateLoadRun(metrics).find((check) => check.name === name)?.passed === false;

describe("evaluateLoadRun", () => {
  it("passes a run that accounts for every ticket and decision", () => {
    const checks = evaluateLoadRun(clean);
    expect(checks.every((check) => check.passed)).toBe(true);
    expect(checks.length).toBeGreaterThanOrEqual(8);
  });

  it("detects a lost ticket, which counting only successes would hide", () => {
    expect(failed({ ...clean, settledTickets: 17 }, "no ticket was lost")).toBe(true);
  });

  it("counts a rejected ticket as accounted rather than as a loss", () => {
    expect(failed({ ...clean, settledTickets: 16, rejectedTickets: 2 }, "no ticket was lost")).toBe(false);
  });

  it("detects a dropped decision", () => {
    expect(failed({ ...clean, decisionsDelivered: 39 }, "no decision was dropped")).toBe(true);
  });

  it("flags a scheduler that exceeds its worker cap under pressure", () => {
    expect(failed({ ...clean, maxObservedConcurrency: 5 }, "worker concurrency stayed within the cap")).toBe(true);
  });

  it("flags any external write, since the load profile approves none", () => {
    expect(failed({ ...clean, externalWrites: 1 }, "no external write beyond the approved set")).toBe(true);
  });

  it("treats a stall as a possible deadlock", () => {
    expect(failed({ ...clean, longestStallSeconds: M6_LOAD_PROFILE.stallSeconds }, "no stall longer than the deadlock window")).toBe(true);
  });

  it("flags p95 latency outside the profile", () => {
    expect(failed({ ...clean, p95Seconds: 31 }, "p95 latency inside the profile")).toBe(true);
  });

  it("fails closed when a counter was never measured", () => {
    const checks = evaluateLoadRun({ acceptedTickets: 20, settledTickets: 20 });
    expect(checks.some((check) => !check.passed && check.name.includes("was measured"))).toBe(true);
    expect(checks.every((check) => check.passed)).toBe(false);
  });

  it("refuses to certify a run that never applied the queued load", () => {
    expect(failed({ ...clean, acceptedTickets: 3, settledTickets: 3, inflightTickets: 0 }, "the run actually applied the queued load")).toBe(true);
  });

  it("rejects a non-finite metric instead of reading NaN as a latency figure", () => {
    const checks = evaluateLoadRun({ ...clean, p95Seconds: Number.NaN });
    expect(checks.some((check) => check.name === "p95Seconds was measured" && !check.passed)).toBe(true);
    // The latency verdict itself is not emitted at all, so a NaN cannot quietly satisfy it.
    expect(checks.some((check) => check.name === "p95 latency inside the profile")).toBe(false);
  });
});

describe("renderK6Environment", () => {
  it("hands k6 the same numbers the profile declares, so script and checker cannot drift", () => {
    const env = renderK6Environment();
    expect(env.PI_K6_WORKERS).toBe("4");
    expect(env.PI_K6_QUEUED_TICKETS).toBe("20");
    expect(env.PI_K6_DECISIONS_PER_MINUTE).toBe("40");
  });
});
