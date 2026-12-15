#!/usr/bin/env node
// Gate S52: a daemon receives the minimum data, and cannot reach the control database, other Tickets or credentials.
import process from "node:process";
import { importProduct, printGate, runGate } from "./m4-gate-runner.mjs";

const result = await runGate("S52",
  "A remote assignment carries only what the job needs: no credentials, no other Tickets, no control database.",
  async ({ check, summarize }) => {
    const { assertAssignmentIsMinimal } = await importProduct("apps/server/dist/remote/fencing.js");
    const base = {
      id: "a1", ticketId: "T-1", mandateId: "m-1", leaseGeneration: 1, projectId: "p1",
      contractHash: "a".repeat(64), goal: "Fix the flaky test", allowedRoots: ["src"],
      acceptance: [{ id: "A1", text: "suite passes", required: true }],
      commands: [{ id: "check", label: "Check", args: ["--version"], timeoutMs: 30_000 }],
      budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 200_000 },
      issuedAt: "2026-11-26T10:00:00.000Z", expiresAt: "2026-11-26T11:00:00.000Z",
    };
    check("a compliant assignment passes", assertAssignmentIsMinimal(base).length === 0);
    const cases = [
      ["a token field", { authToken: "Bearer abcdefghijklmnop" }, /credential-bearing fields/],
      ["an app secret field", { appSecret: "shhh" }, /credential-bearing fields/],
      ["an absolute root", { allowedRoots: ["C:\\Users\\someone"] }, /relative project paths/],
      ["a parent traversal root", { allowedRoots: ["../secrets"] }, /relative project paths/],
      ["a home-relative root", { allowedRoots: ["~/work"] }, /relative project paths/],
      ["no roots at all", { allowedRoots: [] }, /declare the roots/],
      ["a budget above the platform ceiling", { budget: { activeMinutes: 30, repairRounds: 2, tokenLimit: 250_000 } }, /platform ceiling/],
      ["an unbounded command timeout", { commands: [{ id: "x", label: "X", args: [], timeoutMs: 900_000 }] }, /allowed timeout/],
      ["a missing contract binding", { contractHash: "" }, /Mandate and contract hash/],
      ["a smuggled private key in the goal", { goal: "do it\n-----BEGIN RSA PRIVATE KEY-----\nMIIB" }, /credential-shaped material/],
    ];
    for (const [label, override, pattern] of cases) {
      const problems = assertAssignmentIsMinimal({ ...base, ...override });
      check(`refuses ${label}`, problems.some((problem) => pattern.test(problem)), problems.join("; ") || "accepted");
    }
    summarize({ rejected: cases.length });
  }, { evidenceDir: process.env.PI_SUPERAGENT_M5_EVIDENCE_DIR, filePrefix: "m5" });

console.log(printGate("S52", result));
process.exitCode = result.exitCode;
