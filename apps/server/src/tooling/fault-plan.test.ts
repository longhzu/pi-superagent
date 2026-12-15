import { describe, expect, it } from "vitest";
import { checkRestartInvariants, parseToxiproxyConfig, type RestartSnapshot } from "./fault-plan.js";

const allowed = ["127.0.0.1"];
const config = (proxy: Record<string, unknown>) => ({ proxies: [proxy] });
const validProxy = {
  name: "plane-loopback",
  listen: "127.0.0.1:18710",
  upstream: "127.0.0.1:8710",
  toxics: [{ name: "latency", type: "latency", toxicity: 1, attributes: { latency: 800, jitter: 200 } }],
};

describe("parseToxiproxyConfig", () => {
  it("accepts a loopback proxy whose upstream is approved", () => {
    const { proxies, issues } = parseToxiproxyConfig(config(validProxy), { allowedUpstreamHosts: allowed });
    expect(issues).toHaveLength(0);
    expect(proxies[0]?.toxics[0]?.type).toBe("latency");
  });

  it("refuses a listener that is not loopback, so a harness cannot expose a port", () => {
    const { issues } = parseToxiproxyConfig(config({ ...validProxy, listen: "0.0.0.0:18710" }), { allowedUpstreamHosts: allowed });
    expect(issues.map((issue) => issue.code)).toContain("NON_LOOPBACK_LISTEN");
  });

  it("refuses an upstream that nobody approved, which is how a typo reaches production", () => {
    const { issues } = parseToxiproxyConfig(config({ ...validProxy, upstream: "10.20.30.12:8710" }), { allowedUpstreamHosts: allowed });
    expect(issues.map((issue) => issue.code)).toContain("UNAPPROVED_UPSTREAM");
  });

  it("refuses an unknown toxic type rather than applying something unvalidated", () => {
    const { issues } = parseToxiproxyConfig(
      config({ ...validProxy, toxics: [{ name: "t", type: "corrupt_v2", toxicity: 1 }] }),
      { allowedUpstreamHosts: allowed },
    );
    expect(issues.map((issue) => issue.code)).toContain("UNKNOWN_TOXIC_TYPE");
  });

  it.each([0, 1.5, -1])("refuses a toxicity outside (0, 1]: %p", (toxicity) => {
    const { issues } = parseToxiproxyConfig(
      config({ ...validProxy, toxics: [{ name: "t", type: "latency", toxicity }] }),
      { allowedUpstreamHosts: allowed },
    );
    expect(issues.map((issue) => issue.code)).toContain("BAD_TOXICITY");
  });

  it("refuses a proxy with no toxic, since injecting it would prove nothing", () => {
    const { issues } = parseToxiproxyConfig(config({ ...validProxy, toxics: [] }), { allowedUpstreamHosts: allowed });
    expect(issues.map((issue) => issue.code)).toContain("NO_TOXICS");
  });

  it("refuses an empty config instead of reporting a passing injection run", () => {
    const { issues } = parseToxiproxyConfig({ proxies: [] }, { allowedUpstreamHosts: allowed });
    expect(issues.map((issue) => issue.code)).toContain("NO_PROXIES");
  });
});

const snapshot = (overrides: Partial<RestartSnapshot> = {}): RestartSnapshot => ({
  tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "RUNNING" }],
  outbox: [{ id: "O-1", state: "DISPATCHED", settledCount: 1 }],
  budgetUsed: 1200,
  approvals: [{ id: "AP-1", digest: "a".repeat(64) }],
  evidenceCount: 7,
  evidenceHeadDigest: "b".repeat(64),
  ...overrides,
});

const failed = (checks: ReturnType<typeof checkRestartInvariants>, name: string): boolean =>
  checks.find((check) => check.name === name)?.passed === false;

describe("checkRestartInvariants", () => {
  it("passes when nothing changed across the restart", () => {
    const checks = checkRestartInvariants(snapshot(), snapshot());
    expect(checks.every((check) => check.passed)).toBe(true);
  });

  it("refuses to let a terminal ticket come back to life", () => {
    const after = snapshot({ tickets: [{ id: "T-1", state: "RUNNING" }, { id: "T-2", state: "RUNNING" }] });
    expect(failed(checkRestartInvariants(snapshot(), after), "no terminal ticket was resurrected")).toBe(true);
  });

  it.each(["FAILED", "INTERRUPTED", "CANCELLED", "BUDGET_EXHAUSTED", "BUDGET_UNMETERED"])("treats %s as terminal too", (state) => {
    const before = snapshot({ tickets: [{ id: "T-1", state }, { id: "T-2", state: "RUNNING" }] });
    const after = snapshot({ tickets: [{ id: "T-1", state: "RUNNING" }, { id: "T-2", state: "RUNNING" }] });
    expect(failed(checkRestartInvariants(before, after), "no terminal ticket was resurrected")).toBe(true);
  });

  it("allows in-flight work to move forward into a terminal state", () => {
    const after = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "DELIVERED" }] });
    const checks = checkRestartInvariants(snapshot(), after);
    expect(failed(checks, "no terminal ticket was resurrected")).toBe(false);
    expect(failed(checks, "no ticket stage was rewound by the restart")).toBe(false);
  });

  it("flags a running ticket that fell back into the queue, which means the run was lost", () => {
    const after = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "QUEUED" }] });
    expect(failed(checkRestartInvariants(snapshot(), after), "no ticket stage was rewound by the restart")).toBe(true);
  });

  it("permits a waiting ticket to re-enter running after a human answers", () => {
    const before = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "WAITING_USER" }] });
    const after = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "RUNNING" }] });
    expect(failed(checkRestartInvariants(before, after), "no ticket stage was rewound by the restart")).toBe(false);
  });

  it("refuses to certify recovery of a state it does not recognise", () => {
    const after = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "SYNTHETIC_UNKNOWN" }] });
    const checks = checkRestartInvariants(snapshot(), after);
    const check = checks.find((entry) => entry.name === "no ticket stage was rewound by the restart");
    expect(check?.passed).toBe(false);
    expect(check?.detail).toContain("Unrecognised state");
  });

  it("flags a ticket that disappeared entirely", () => {
    const after = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }] });
    const checks = checkRestartInvariants(snapshot(), after);
    expect(failed(checks, "no ticket was lost across the restart")).toBe(true);
    expect(checks.find((check) => check.name === "no ticket was lost across the restart")?.detail).toContain("T-2");
  });

  it("flags an outbox message that settled a second time", () => {
    const after = snapshot({ outbox: [{ id: "O-1", state: "DISPATCHED", settledCount: 2 }] });
    expect(failed(checkRestartInvariants(snapshot(), after), "no outbox message settled twice")).toBe(true);
  });

  it("flags a budget that ran backwards, which means usage was lost rather than recovered", () => {
    const after = snapshot({ budgetUsed: 900 });
    expect(failed(checkRestartInvariants(snapshot(), after), "budget never runs backwards across a restart")).toBe(true);
  });

  it("flags an approval whose digest changed while the process was down", () => {
    const after = snapshot({ approvals: [{ id: "AP-1", digest: "c".repeat(64) }] });
    expect(failed(checkRestartInvariants(snapshot(), after), "an approval still binds the bytes it approved")).toBe(true);
  });

  it("flags evidence that shrank", () => {
    const after = snapshot({ evidenceCount: 5 });
    expect(failed(checkRestartInvariants(snapshot(), after), "evidence only grows and its head survives")).toBe(true);
  });

  it("ignores a ticket that only exists after the restart", () => {
    const after = snapshot({ tickets: [{ id: "T-1", state: "DELIVERED" }, { id: "T-2", state: "RUNNING" }, { id: "T-3", state: "RUNNING" }] });
    expect(checkRestartInvariants(snapshot(), after).every((check) => check.passed)).toBe(true);
  });
});
