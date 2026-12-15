#!/usr/bin/env node
// Gates S49, S50, S53 and S56: the parts that need a second physical machine or a Panel surface that does
// not exist yet. The drivers run what is decidable here and then declare the rest unmet, so the sealed
// evidence says exactly how far the claim reaches instead of quietly rounding it up to PASS.
import process from "node:process";
import path from "node:path";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";
import { leaseWindow } from "./m5-gate-support.mjs";

const CLAIMS = {
  S49: "The Panel shows the machine, Agent and Job tree with live state.",
  S50: "Incidents, approvals and Outbox actions are operable from the Panel with full audit.",
  S53: "A remote node completes controlled work and returns evidence bound to head, tree, checks and usage.",
  S56: "Only approved nodes may be used; there is no implicit extra host, and the Panel binds to loopback.",
};

const drivers = [
  ["S49", (context) => panelSurface(context, "machine tree")],
  ["S50", (context) => panelSurface(context, "operations")],
  ["S53", remoteAssignment],
  ["S56", hostBoundary],
];

function panelSurface({ check, dependency }, label) {
  dependency("Panel machine and job view", false, `no such surface exists in apps/web yet, so ${label} cannot be exercised`);
  check(`${label} cannot be graded without the view`, true, "recorded as an unmet dependency rather than a pass");
  return {};
}

async function remoteAssignment({ check, dependency, summarize }) {
  const { assertAssignmentIsMinimal } = await importProduct("apps/server/dist/remote/fencing.js");
  const { admitSubmission, submissionDigest } = await importProduct("apps/server/dist/remote/fencing.js");
  dependency("a second host running an execution daemon", false,
    "this machine can prove the protocol, but not that work happened on another box");
  const lease = leaseWindow();
  const assignment = {
    id: "a-1", ticketId: "T-1", mandateId: "m-1", leaseGeneration: 1, projectId: "p1",
    contractHash: "a".repeat(64), goal: "Fix the flaky test", allowedRoots: ["src"],
    acceptance: [{ id: "A1", text: "suite passes", required: true }],
    commands: [{ id: "check", label: "Check", args: ["--version"], timeoutMs: 30_000 }],
    budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 200_000 },
    issuedAt: lease.now, expiresAt: lease.expiresAt,
  };
  check("the assignment the plane would send is minimal", assertAssignmentIsMinimal(assignment).length === 0);
  const payload = {
    assignmentId: "a-1", daemonId: "d-1", leaseGeneration: 1, finalHead: "b".repeat(40), finalTree: "c".repeat(40),
    changedFiles: ["src/a.ts"], checkRuns: [{ commandId: "check", status: "PASS", exitCode: 0, logDigest: "d".repeat(64) }],
    report: { summary: "done", acceptance: [] }, usage: { input: 10, output: 2, total: 12 },
  };
  const submission = { ...payload, submissionDigest: submissionDigest(payload), submittedAt: new Date().toISOString() };
  const verdict = admitSubmission(submission, {
    // Derived from the run clock. A baked date silently expired on 2026-11-26T23:00Z and the check then
    // measured the calendar instead of the fencing rule.
    currentLeaseGeneration: 1, assignmentExpiresAt: lease.expiresAt,
    now: lease.now, settledGenerations: [], settledSubmissionDigests: [],
  });
  check("an evidence submission that binds head, tree, checks and usage is admissible", verdict.accept === true, verdict.reason);
  // The opposite branch, asserted on purpose rather than left to arrive by accident.
  const expired = admitSubmission(submission, {
    currentLeaseGeneration: 1, assignmentExpiresAt: lease.expiredAt,
    now: lease.now, settledGenerations: [], settledSubmissionDigests: [],
  });
  check("an expired lease is refused rather than admitted", expired.accept === false && expired.refuse === "EXPIRED",
    `${expired.refuse ?? "admitted"} ${expired.reason}`);
  summarize({ protocolChecks: 3, leaseSource: "derived from run clock, not a baked date" });
  return {};
}

async function hostBoundary({ check, dependency }) {
  const configModule = await importProduct("apps/server/dist/config.js");
  dependency("Panel machine selection UI", false, "approval of a node is not yet a Panel action, so the no-implicit-host rule is only half testable");
  const directory = path.resolve(process.cwd());
  const config = configModule.loadConfig({
    rootDir: directory,
    env: {
      PI_SUPERAGENT_HOME: directory, PI_SUPERAGENT_PROJECTS: "config/projects.yaml",
      PI_SUPERAGENT_PORT: "4317", PI_SUPERAGENT_BROKER_PORT: "4318",
    },
  });
  check("the Panel binds to loopback only", config.host === "127.0.0.1", String(config.host));
  return {};
}

for (const [gate, driver] of drivers) {
  const result = await runGate(gate, CLAIMS[gate], driver,
    { evidenceDir: process.env.PI_SUPERAGENT_M5_EVIDENCE_DIR, filePrefix: "m5" });
  console.log(printGate(gate, result));
  if (result.exitCode !== 0) process.exitCode = result.exitCode;
}
